#ifndef HEX_IDA_WEBS_COMMON_HPP
#define HEX_IDA_WEBS_COMMON_HPP

#include <stdint.h>
#include "hex_ida_webs.hpp"
#include "decomp_arena.hpp"

namespace hex_webs {

using hex_decomp::AVec;
using hex_decomp::Str;
using hex_decomp::StrBuf;
using hex_decomp::VolatileArena;
using hex_decomp::bytes_eq;
using hex_decomp::is_digit;
using hex_decomp::is_hex;
static inline bool is_ident_char(char c) { return hex_decomp::is_word(c); }
using hex_decomp::is_ident_start;
using hex_decomp::is_ws;
using hex_decomp::str_c;

static constexpr uint32_t kNoId = 0xFFFFFFFFu;
static constexpr uint32_t kMaxCfgNodes = 4000u;
static constexpr uint32_t kMaxBuildDepth = 96u;

enum NodeKind : uint8_t {
  NK_EXIT = 0,
  NK_ENTRY = 1,
  NK_LABEL = 2,
  NK_GOTO = 3,
  NK_COND = 4,
  NK_FOR = 5,
  NK_STMT = 6,
};

enum DefKind : uint8_t {
  DK_NONE = 0,
  DK_PLAIN = 1,
  DK_UPDATE = 2,
  DK_BLOCK = 3,
};

enum CopyFlags : uint8_t {
  CF_NONE = 0,
  CF_COPY_U32 = 1u << 0,
  CF_COPY_IDENT_CAST = 1u << 1,
  CF_COPY_LOW32_ONLY = 1u << 2,
};

struct LiveRec {
  uint32_t orig_idx;
  Str      code;
  uint16_t indent;
  uint8_t  is_decl;
  uint8_t  has_cmt;
};

struct IdentOcc {
  Str      name;
  uint32_t at;
};

struct UseRef {
  uint32_t vid;        // index in var_table (during classify: pre-final var_id)
  int32_t  at;         // byte offset in code, or -1 for synthetic update use
  int32_t  def_id;     // assigned during web construction
  uint8_t  is_update;
};

struct CfgNode {
  uint32_t id;
  int32_t  live_idx;          // index into live[], -1 for ENTRY/EXIT
  NodeKind kind;
  DefKind  def_kind;
  uint8_t  copy_flags;
  uint8_t  reserved;
  AVec<uint32_t> succ;
  uint32_t def_vid;           // kNoId if no single def
  int32_t  def_at;            // -1 if none
  Str      rhs;
  uint32_t copy_src_vid;      // kNoId if none
  Str      copy_extern_src;
  AVec<UseRef> uses;
};

struct GotoEdge {
  uint32_t node_id;
  Str      target;
};

struct LabelEntry {
  Str      name;
  uint32_t node_id;
};

struct VarInfo {
  Str      name;
  Str      decl_type;         // raw declared type (e.g. "uint64")
  Str      decl_canon;        // canonType(decl_type), e.g. "u64"
  int32_t  decl_live_idx;     // index in live[], -1 if none
  Str      decl_param_init;   // pid if scalar param init
  Str      decl_ptr_param_init; // pid if ((uint64)(uintptr_t)pid)
  uint8_t  tracked;
  uint8_t  split_var;
  uint8_t  decl_is_param_init;
  uint8_t  is_u32_or_narrow;
  uint8_t  is_stack_slot;
  uint8_t  canon_is_narrow;   // NARROW_INT_TYPES
  uint8_t  int_width;         // 0, 8, 16, 32, 64
  uint8_t  reserved;
};

struct StrHashSet {
  Str*     keys;
  uint32_t cap; // power of 2
  uint32_t len;

  void init(VolatileArena& arena, uint32_t init_cap);
  bool has(Str s) const;
  bool insert(VolatileArena& arena, Str s);
};

struct StrIdMap {
  Str*      keys;
  uint32_t* vals;
  uint32_t  cap; // power of 2
  uint32_t  len;

  void init(VolatileArena& arena, uint32_t init_cap);
  uint32_t find(Str s) const; // kNoId if absent
  bool insert(VolatileArena& arena, Str s, uint32_t val);
};

struct WebsCtx {
  VolatileArena arena;
  AVec<LiveRec> live;

  // Variables (populated in declaration order)
  AVec<VarInfo> vars;
  StrIdMap      var_map{};

  // Candidates, param names, extern writes, taken names
  StrHashSet    cand_set{};
  AVec<Str>     cand_list{};
  StrHashSet    param_names{};
  StrHashSet    extern_writes{};
  StrHashSet    taken_set{};

  // CFG
  AVec<CfgNode>    nodes;
  AVec<LabelEntry> labels;
  StrIdMap         label_map{};
  AVec<GotoEdge>   gotos;
  AVec<uint32_t>   orphans;  // first node of each run after a jump or return

  uint32_t body_indent = 0u;
  uint32_t decl_end = 0u;
  bool     has_any_call_or_store = false;
  bool     bailed = false;

  uint32_t find_var(Str name) const { return var_map.find(name); }
  uint32_t add_var(Str name);
};

// --- Regex-free matchers & predicates (in ida_webs_cfg.cpp) ---
Str      norm_type(VolatileArena& arena, Str t);
Str      canon_type(VolatileArena& arena, Str t);
bool     is_narrow_int_canon(Str ct);
uint8_t  int_width_of_canon(Str ct);
bool     is_u32_or_narrow_type_str(Str t);
bool     is_c_non_var_ident(Str s);
bool     is_plain_ident(Str s);
bool     is_stack_local_name(Str s, Str* out_hex);
bool     is_pure_simd_call(Str name);
bool     has_general_call(Str rhs);

bool     match_scalar_decl(Str code, Str* out_type, Str* out_name, Str* out_init);
bool     match_array_decl(Str code);
bool     match_cpp_scoped_decl(Str code);
bool     match_plain_copy(Str code, Str* out_dst, Str* out_src);
bool     match_u32_copy(Str code, Str* out_dst, Str* out_src);
bool     match_cast_copy(Str code, Str* out_dst, Str* out_cast, Str* out_src);

bool     match_label_stmt(Str code, Str* out_lbl);
bool     match_goto_stmt(Str code, Str* out_lbl);
bool     match_if_goto(Str code, Str* out_lbl);
bool     match_if_break(Str code);
bool     match_if_cont(Str code);
bool     match_if_ret(Str code);
bool     match_switch_head(Str code);
bool     match_case_goto(Str code, Str* out_lbl);
bool     match_case_ret(Str code);
bool     match_case_break(Str code);
bool     match_default_goto(Str code, Str* out_lbl);
bool     match_default_ret(Str code);
bool     match_default_break(Str code);
bool     match_for_head(Str code, Str* out_inner);
bool     match_for_decl_init(Str init_trimmed);
bool     split_for_header(Str inner, Str out_parts[3]);
bool     match_ptr_param_init(Str expr, Str* out_pid);
bool     is_abi_param_or_sp(Str s);
bool     is_synth_arg_name(Str s);
Str      extract_param_init_ident(Str expr);

void     idents_in(VolatileArena& arena, Str code, AVec<IdentOcc>& out);
Str      mask_logical_and(VolatileArena& arena, Str s);
bool     has_opaque_write(Str code_no_and, Str v);
bool     has_non_assign_opaque(Str code_no_and, Str v);
bool     has_addr_of(Str code_no_and, Str v);

bool     is_u32_rhs(Str rhs, uint32_t depth = 0u);
bool     is_low32_cast_before(Str before);
bool     is_uintptr_cast_before(Str before);
bool     is_explicit_int_cast_before(Str before);
bool     is_use_wrapped_by_cast(Str code, uint32_t at, uint32_t len, uint8_t cast_kind);
// cast_kind: 0 = LOW32, 1 = UINTPTR, 2 = EXPLICIT_INT
bool     is_u32_ring_wrapped_use(Str code, uint32_t at);
bool     is_low32_masked_use(Str code, uint32_t at, uint32_t len);
bool     is_narrow_store_rhs_use(Str code, uint32_t at, uint32_t len);
bool     is_use_safe_as_u32(Str code, uint32_t at, uint32_t len);
bool     is_pure_dead_def(const CfgNode& n);
bool     is_narrow_deref_load_rhs(Str rhs);
bool     has_uint32_cr_decl(Str rhs);
bool     has_deref_before_uintptr(Str code, uint32_t at, uint32_t len);
bool     is_zero_eq_compare_use(Str code, uint32_t at, uint32_t len);
bool     is_bare_call_arg_use(Str code, uint32_t at, uint32_t len);
bool     is_array_elem_store_stmt(Str code);

// --- CFG builder entry (in ida_webs_cfg.cpp) ---
bool     build_webs_cfg(WebsCtx& ctx);

}  // namespace hex_webs

#endif // HEX_IDA_WEBS_COMMON_HPP
