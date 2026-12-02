#ifndef HEX_IDA_POINTERS_COMMON_HPP
#define HEX_IDA_POINTERS_COMMON_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_ida_pointers.hpp"
#include "decompiler/decomp_arena.hpp"

namespace hex_pointers {

using hex_decomp::AVec;
using hex_decomp::Str;
using hex_decomp::StrBuf;
using hex_decomp::VolatileArena;
using hex_decomp::bytes_copy;
using hex_decomp::bytes_eq;
using hex_decomp::bytes_zero;
using hex_decomp::is_alpha;
using hex_decomp::is_digit;
using hex_decomp::is_hex;
using hex_decomp::is_ident_start;
using hex_decomp::is_word;
using hex_decomp::is_ws;
using hex_decomp::str_c;

static inline bool is_ident_char(char c) { return is_word(c); }

enum LibcArgKind : uint8_t {
  LIBC_NONE  = 0u,
  LIBC_CHAR  = 1u,
  LIBC_VOID  = 2u,
  LIBC_CVOID = 3u,
};

enum CanonElem : uint8_t {
  CANON_NONE = 0u,
  CANON_U8   = 1u,
  CANON_U16  = 2u,
  CANON_U32  = 3u,
  CANON_U64  = 4u,
  CANON_U128 = 5u,
  CANON_S32  = 6u,
  CANON_S64  = 7u,
  CANON_S16  = 8u,
};

enum OffsetKind : uint8_t {
  OFF_DEREF = 0u,
  OFF_CAST  = 1u,
  OFF_LIBC  = 2u,
  OFF_STEP  = 3u,
  OFF_COPY  = 4u,
};

enum PtrSourceKind : uint8_t {
  PSRC_NONE    = 0u,
  PSRC_NULL    = 1u,
  PSRC_CAST    = 2u,
  PSRC_ALLOC   = 3u,
  PSRC_CHARRET = 4u,
  PSRC_MEMLOAD = 5u,
  PSRC_COPY    = 6u,
  PSRC_ADDR    = 7u,
};

enum DeclKind : uint8_t {
  DECL_NONE   = 0u,
  DECL_ARRAY  = 1u,
  DECL_PTR    = 2u,
  DECL_SCALAR = 3u,
};

struct Term {
  char sign; // '+' or '-'
  Str  expr;
};

struct OffsetEntry {
  Term*      terms;
  uint32_t   term_count;
  Str        deref_elem; // empty if null
  OffsetKind kind;
};

struct DividedOffsets {
  Str      text;
  bool     is_zero;
  uint32_t term_count;
  char     lead_sign;
  Term*    parts;
  uint32_t part_count;
};

struct DerefCastSpan {
  bool     is_deref;
  uint32_t start;
  uint32_t end;
  uint32_t op_start;
  uint32_t op_end;
  Str      raw_type;
  Str      elem;
  bool     is_const;
  Str      operand;
  bool     parenthesized;
};

static const uint32_t MAX_LIBC_SPEC_ARGS = 32u;

struct LibcCallArg {
  uint32_t index;
  uint32_t start;
  uint32_t end;
  Str      text;
};

struct LibcCall {
  Str          fn;
  uint8_t      spec[MAX_LIBC_SPEC_ARGS];
  uint32_t     open;
  uint32_t     close;
  LibcCallArg* args;
  uint32_t     arg_count;
  Str          arg_str;
};

struct SigParam {
  Str name;
  Str type;
  Str raw;
};

struct ParsedSig {
  Str       ret;
  Str       name;
  SigParam* params;
  uint32_t  param_count;
  uint32_t  open;
  uint32_t  close;
};

struct LocalDecl {
  DeclKind kind;
  Str      type;
  Str      name;
  bool     has_init;
  Str      init;
};

struct MultiDeclItem {
  Str  name;
  bool has_init;
  Str  init;
};

struct VarTypeEntry {
  Str name;
  Str type;
};

struct ExistingPtr {
  Str  name;
  Str  elem;
  bool is_const;
  bool is_array;
};

struct Candidate {
  Str      name;
  bool     is_param;
  int32_t  param_index;
  int32_t  decl_idx;
  Str      orig_type;
  bool     has_init;
  Str      init;
};

struct StrCount {
  Str      key;
  uint32_t count;
};

struct CandInfo {
  AVec<StrCount>    deref_types;
  AVec<StrCount>    cast_types;
  uint32_t          libc_char_count;
  uint32_t          libc_void_count;
  AVec<Str>         existing_links;
  AVec<uint32_t>    links;          // candidate indices
  AVec<uint32_t>    disq_back_links;// candidate indices
  AVec<OffsetEntry> offsets;
  bool              has_deref;
  bool              has_step;
  bool              has_non_zero_offset;
  bool              has_return;
  bool              has_mem_load_assign;
  bool              has_byte_sub;
  uint32_t          total_uses;
};

struct PromotedInfo {
  Str      name;
  Str      elem;
  uint64_t size; // 0 if is_void
  bool     is_void;
  uint32_t comp_id;
  bool     active;
};

struct PtrSource {
  PtrSourceKind kind;
  Str           elem;
  Str           expr;
  Str           base;
  Term*         offset_terms;
  uint32_t      offset_count;
};

struct TextEdit {
  uint32_t start;
  uint32_t end;
  Str      text;
};

struct GlobalCtx {
  const HexPtrRewriteArgs* args;
  VolatileArena*           a;
  Str*                     codes;       // current code per rec (length rec_count)
  uint8_t*                 changed;     // 1 if rec code changed
  bool                     any_change;
  uint32_t                 sig_idx;
  uint32_t                 open_idx;
  uint32_t                 close_idx;
  uint32_t*                body_indices;
  uint32_t                 body_count;
  uint8_t*                 is_decl_rec; // length rec_count
  ParsedSig                sig;
  AVec<VarTypeEntry>       var_types;
  AVec<Candidate>          candidates;
  AVec<ExistingPtr>        existing_ptrs;
  uint8_t*                 disqualified; // length candidates.len
  CandInfo*                infos;        // length candidates.len
  AVec<DerefCastSpan>*     rec_spans;    // length rec_count (indexed by rec idx)
  AVec<LibcCall>*          rec_libc;     // length rec_count
  AVec<PromotedInfo>       promoted;
  AVec<ExistingPtr>        all_ptrs;
  uint8_t*                 is_multi_decl_rec; // length rec_count (1 if multi-declarator int64 line)
};

static inline bool is_reexecutable(const GlobalCtx& ctx) {
  return ctx.args && (ctx.args->flags & HEX_PTR_OPT_REEXECUTABLE) != 0u;
}

static inline bool wants_infer_structs(const GlobalCtx& ctx) {
  return ctx.args && (ctx.args->flags & HEX_PTR_OPT_INFER_STRUCTS) != 0u;
}

// ── Lookup helpers (defined in ida_pointers_parse.cpp) ──────────────────
uint32_t elem_size_of(Str elem);
uint32_t deref_int_width_of(Str elem);
CanonElem canon_elem_of(Str elem);
bool is_keyword(Str s);
bool is_alloc_func(Str s);
bool is_char_ptr_ret_func(Str s);
int32_t printf_fmt_arg_idx(Str fn);
uint16_t lookup_libc_ptr_mask(Str fn); // 0 if not in LIBC_PTR_ARGS; 2 bits per arg 0..5

bool is_int64_type(Str t);
bool is_signed32_type(Str t);
bool is_unsigned32_type(Str t);
bool is_int_ret_type(Str t);
bool is_byte_elem(Str t);

// ── String & syntax helpers (ida_pointers_parse.cpp) ────────────────────
Str norm_type(VolatileArena& a, Str t);
Str elem_type(VolatileArena& a, Str t);
bool same_elem_type(VolatileArena& a, Str a_ty, Str b_ty);
bool same_deref_width(VolatileArena& a, Str a_ty, Str b_ty);
bool find_sig_param_parens(Str code, uint32_t& out_open, uint32_t& out_close);
bool is_std_member_name(Str fn_name);
int32_t match_paren(Str s, uint32_t open);
bool split_top(VolatileArena& a, Str s, char sep, AVec<Str>& out);
Str strip_outer_parens(Str s);
bool parse_int_literal(Str s, uint64_t& out_val);
bool find_ident_positions(VolatileArena& a, Str code, Str name, AVec<uint32_t>& out);
bool contains_ident(Str code, Str name);
bool is_simple_atom(Str s);
bool is_unary_expr(Str s);

// ── Signature & declaration parsing (ida_pointers_parse.cpp) ────────────
bool find_function_span(const HexPtrRewriteArgs* args, const Str* codes,
                        uint32_t& out_sig, uint32_t& out_open, uint32_t& out_close);
bool parse_signature(VolatileArena& a, Str code, ParsedSig& out);
bool parse_local_decl(VolatileArena& a, Str code, LocalDecl& out);
bool parse_multi_local_decl(VolatileArena& a, Str code, Str& out_type, AVec<MultiDeclItem>& out_items);
Str c11_elem_type(Str elem);

// ── Additive expression & divisibility algebra (ida_pointers_parse.cpp) ─
bool split_additive_terms(VolatileArena& a, Str raw_expr, AVec<Term>& out);
bool has_lower_prec_than_mul(Str s);
bool split_top_binary_op(Str raw_expr, const char* op, Str& out_lhs, Str& out_rhs);
Str lookup_var_type(const AVec<VarTypeEntry>& var_types, Str name);
void set_var_type(VolatileArena& a, AVec<VarTypeEntry>& var_types, Str name, Str type);
int32_t find_existing_ptr(const AVec<ExistingPtr>& ptrs, Str name);
void set_existing_ptr(VolatileArena& a, AVec<ExistingPtr>& ptrs, Str name, Str elem, bool is_const, bool is_array);
int32_t find_candidate(const AVec<Candidate>& cands, Str name);
int32_t find_promoted(const AVec<PromotedInfo>& prom, Str name);

bool is_safe_64_or_signed_expr(VolatileArena& a, Str expr, const AVec<VarTypeEntry>& var_types, int depth = 0);
bool is_safe_any_int_expr(VolatileArena& a, Str expr, const AVec<VarTypeEntry>& var_types);
Str strip_redundant_u64_cast(Str expr, const AVec<VarTypeEntry>& var_types);
bool needs_parens_in_add(Str expr);
bool divide_term_by_size(VolatileArena& a, Str raw_term, uint64_t D,
                         const AVec<VarTypeEntry>& var_types, Str& out_expr, bool& out_is_zero);
bool divide_offsets_by_size(VolatileArena& a, const Term* offset_terms, uint32_t count, uint64_t D,
                            const AVec<VarTypeEntry>& var_types, DividedOffsets& out);
Str format_ptr_add(VolatileArena& a, Str base, const DividedOffsets& divided);
Str unwrap_u64_cast(Str expr);
bool decompose_addr_expr(VolatileArena& a, Str addr_expr, Str X, AVec<Term>& out_offsets);

// ── Occurrence & call scanners (ida_pointers_parse.cpp) ─────────────────
bool match_u64_cast_prefix(Str s, uint32_t& out_len);
bool match_deref_type(Str s, uint32_t& out_len);
bool match_cast_ptr_type(Str s, uint32_t& out_len);
bool match_simple_ptr_cast(Str s, Str& out_type, Str& out_rhs);
bool find_deref_and_cast_spans(VolatileArena& a, Str code, AVec<DerefCastSpan>& out);
bool find_libc_calls(VolatileArena& a, Str code, const HexPtrRewriteArgs* args,
                     uint32_t rec_idx, AVec<LibcCall>& out);
bool is_simple_pointer_source_rhs(VolatileArena& a, Str rhs,
                                  const AVec<ExistingPtr>& existing_ptrs,
                                  const AVec<Candidate>& candidates,
                                  PtrSource& out);

// ── Pattern helpers shared by analyze & rewrite ─────────────────────────
bool match_step_stmt(Str code, Str X, char& out_op, Str& out_rhs);
bool match_inc_dec_stmt(Str code, Str X);
bool match_assign_stmt(Str code, Str X, Str& out_rhs);
bool match_any_assign_stmt(Str code, Str& out_lhs, Str& out_rhs);
bool match_return_ident(Str code, Str& out_ident);
bool match_mem_store_stmt(Str code, Str& out_lhs, Str& out_rhs);
void collect_null_and_cond_matches(VolatileArena& a, Str code, Str X,
                                   AVec<uint32_t>& out_positions, bool include_map_fail);
void collect_ptr_cmp_matches(VolatileArena& a, Str code, Str X,
                             AVec<uint32_t>& out_at, AVec<Str>& out_other);
void collect_ptr_sub_matches(VolatileArena& a, Str code, Str X,
                             AVec<uint32_t>& out_at, AVec<Str>& out_other);
void collect_char_call_sub_matches(VolatileArena& a, Str code, Str X, AVec<uint32_t>& out_at);
bool has_addr_of(Str code, Str name);
bool has_bracket_ident(Str text, Str name);
bool has_plus_pair(Str text, Str a_name, Str b_name);
bool match_lit64_suffix(Str s);

// ── Analysis & fallback phases (ida_pointers_analyze.cpp) ───────────────
void run_candidate_analysis(GlobalCtx& ctx);
void run_component_promotion(GlobalCtx& ctx);
void run_base_index_conflict_resolution(GlobalCtx& ctx);
Str  compute_promoted_ret_elem(GlobalCtx& ctx);
void run_pairwise_collision_guard(GlobalCtx& ctx);
void run_fallback_struct_ptrs(GlobalCtx& ctx);
void run_void_ptr_retyping(GlobalCtx& ctx);
void run_inferred_struct_recovery(GlobalCtx& ctx, StrBuf& out_typedefs);

// ── Rewrite helpers (ida_pointers_rewrite.cpp) ──────────────────────────
void set_rec_code(GlobalCtx& ctx, uint32_t idx, Str new_code);
Str apply_edits(VolatileArena& a, Str orig, AVec<TextEdit>& edits);
bool try_rewrite_direct_copy_rhs(VolatileArena& a, Str rhs, const PromotedInfo& P,
                                 const AVec<PromotedInfo>& promoted,
                                 const AVec<ExistingPtr>& existing_ptrs,
                                 const AVec<VarTypeEntry>& var_types, Str& out);
Str wrap_assigned_rhs(VolatileArena& a, Str rhs, const PromotedInfo& P,
                      const AVec<PromotedInfo>& promoted,
                      const AVec<ExistingPtr>& existing_ptrs);
Str rewrite_assigned_rhs(VolatileArena& a, Str rhs, const PromotedInfo& P,
                         const AVec<PromotedInfo>& promoted,
                         const AVec<ExistingPtr>& existing_ptrs,
                         const AVec<VarTypeEntry>& var_types);
Str rewrite_derefs_and_casts_in_line(VolatileArena& a, Str code,
                                     const AVec<PromotedInfo>& promoted,
                                     const AVec<VarTypeEntry>& var_types);
Str rewrite_existing_ptr_derefs_in_line(VolatileArena& a, Str code,
                                        const AVec<ExistingPtr>& existing_ptrs,
                                        const AVec<VarTypeEntry>& var_types);
Str rewrite_libc_args_in_line(VolatileArena& a, Str code,
                              const AVec<PromotedInfo>& promoted,
                              const AVec<VarTypeEntry>& var_types);
Str drop_redundant_libc_casts(VolatileArena& a, Str code,
                              const AVec<ExistingPtr>& all_ptrs,
                              bool reexecutable = false);
Str rewrite_recursive_calls(VolatileArena& a, Str code, const ParsedSig& sig,
                            const AVec<PromotedInfo>& promoted,
                            const AVec<VarTypeEntry>& var_types);
void run_uniform_byte_array_promotion(GlobalCtx& ctx);

} // namespace hex_pointers

#endif // HEX_IDA_POINTERS_COMMON_HPP
