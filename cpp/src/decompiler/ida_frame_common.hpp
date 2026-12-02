#ifndef HEX_IDA_FRAME_COMMON_HPP
#define HEX_IDA_FRAME_COMMON_HPP

#include <stdint.h>
#include "decomp_arena.hpp"
#include "hex_ida_frame.hpp"

namespace hex_frame {

using hex_decomp::AVec;
using hex_decomp::Str;
using hex_decomp::StrBuf;
using hex_decomp::VolatileArena;
using hex_decomp::bytes_eq;
using hex_decomp::is_digit;
using hex_decomp::is_hex;
using hex_decomp::str_c;
static inline bool is_ident_char(char c) { return hex_decomp::is_word(c); }
using hex_decomp::is_ident_start;
using hex_decomp::is_ws;

static constexpr uint32_t kNoId = 0xFFFFFFFFu;
static constexpr int64_t  kInfPos = 0x3FFFFFFFFFFFFFFFLL;
static constexpr int64_t  kInfNeg = -0x3FFFFFFFFFFFFFFFLL;

// Open-addressed string hash set on VolatileArena
struct StrHashSet {
  Str*     keys = nullptr;
  uint32_t cap = 0u;
  uint32_t count = 0u;

  bool init(VolatileArena& a, uint32_t init_cap) {
    uint32_t c = 16u;
    while (c < init_cap) c <<= 1;
    keys = a.alloc_zero<Str>(c);
    if (!keys) return false;
    cap = c;
    count = 0u;
    return true;
  }

  static uint32_t hash_str(Str s) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0u; i < s.n; ++i) {
      h ^= static_cast<uint8_t>(s.p[i]);
      h *= 16777619u;
    }
    return h;
  }

  bool grow(VolatileArena& a) {
    uint32_t nc = (cap == 0u) ? 32u : (cap << 1);
    Str* nk = a.alloc_zero<Str>(nc);
    if (!nk) return false;
    uint32_t mask = nc - 1u;
    for (uint32_t i = 0u; i < cap; ++i) {
      if (keys[i].p) {
        uint32_t idx = hash_str(keys[i]) & mask;
        while (nk[idx].p) idx = (idx + 1u) & mask;
        nk[idx] = keys[i];
      }
    }
    keys = nk;
    cap = nc;
    return true;
  }

  bool has(Str s) const {
    if (cap == 0u || s.empty()) return false;
    uint32_t mask = cap - 1u;
    uint32_t idx = hash_str(s) & mask;
    while (keys[idx].p) {
      if (keys[idx].eq(s)) return true;
      idx = (idx + 1u) & mask;
    }
    return false;
  }

  bool insert(VolatileArena& a, Str s) {
    if (s.empty()) return true;
    if (cap == 0u || (count + 1u) * 10u >= cap * 7u) {
      if (!grow(a)) return false;
    }
    uint32_t mask = cap - 1u;
    uint32_t idx = hash_str(s) & mask;
    while (keys[idx].p) {
      if (keys[idx].eq(s)) return true;
      idx = (idx + 1u) & mask;
    }
    keys[idx] = s;
    ++count;
    return true;
  }
};

struct WorkRec {
  uint32_t orig_idx;      // index in args->recs[]
  Str      code;          // current code string
  Str      orig_code;     // snapshot before Step 2.4 for rollback / change detect
  uint16_t indent;
  uint8_t  is_decl_flag;  // r.kind === 'decl'
  uint8_t  removed;       // 1 if removed during promote
  uint8_t  folded_removed;// 1 if removed in Step 2.5 / 2.6 / 3 Stage A
  uint8_t  frame_adjust;  // 1 if sp -= C or sp += C
};

struct FpInfo {
  bool     valid = false;
  int64_t  key = 0;       // (fp_off) - delta[def_idx]
  int32_t  def_idx = -1;  // index in recs[]
};

struct DerefMatch {
  uint32_t start;
  uint32_t end;
  bool     has_amp;
  Str      type;
  int64_t  off;
};

struct AddrMatch {
  uint32_t start;
  uint32_t end;
  int64_t  off;
};

struct Access {
  uint32_t rec_idx;    // index in recs[]
  uint32_t at;
  uint32_t len;
  Str      type;
  uint32_t w;
  int64_t  key;
  bool     is_store;
  Str      slot_type;  // filled in Step 5
};

struct Escape {
  int64_t  key;
  int64_t  hi;         // kInfPos if unbounded
  bool     bounded;
  bool     byte_oriented;
  uint32_t void_mem_size;
};

struct IndirectAcc {
  uint32_t w;
  Str      type;
};

struct SlotInfo {
  int64_t        key;
  uint32_t       w;
  bool           ok;
  AVec<Str>      types;      // unique types in first-seen order
  AVec<uint32_t> acc_idxs;   // indices into accesses[]
  Str            chosen_name;
  Str            chosen_type;
  Str            dwarf_name; // optional DWARF variable name
  Str            dwarf_type; // optional DWARF C type string
  bool           dwarf_is_signed = false;
};

enum class SubRegionKind : uint8_t {
  ARRAY  = 0u,  // T name[count] = {0};
  SCALAR = 1u,  // T name = 0;
  STRUCT = 2u,  // struct { ... } name = {0};
  RAW    = 3u,  // uint8_t name[size] = {0};
};

struct StructField {
  int64_t  rel_off;   // offset relative to SubRegion::lo
  uint32_t w;         // byte width
  Str      type;      // C field type
  Str      name;      // C field name (e.g. "f0", "f8")
};

struct SubRegion {
  int64_t           lo = 0;
  int64_t           hi = 0;
  int64_t           size = 0;
  uint32_t          w = 0u;
  int64_t           count = 0;
  Str               elem_type{};
  Str               name{};
  SubRegionKind     kind = SubRegionKind::ARRAY;
  bool              is_byref = true;
  bool              from_dwarf = false;
  Str               dwarf_name{};
  AVec<StructField> fields{};
};

struct TypedInfo {
  bool     valid = false;
  Str      elem_type;
  uint32_t w = 0u;
  int64_t  count = 0;
  int64_t  lo = 0;
  int64_t  size = 0;
  bool     mixed = false;
};

struct ByteCallResult {
  bool    matched = false;
  bool    is_void_mem = false;
  Str     size_expr = {nullptr, 0u};
};

struct BoundedCallResult {
  bool     matched = false;
  uint32_t size = 0u;
  bool     byte_oriented = false;
  bool     void_mem = false;
  Str      fn_name = {nullptr, 0u};
};

// --- Helper prototypes in ida_frame_match.cpp ---
bool     parse_frame_num(Str s, int64_t* out_val);
Str      format_hex_off(VolatileArena& a, int64_t n);
Str      format_i64_dec(VolatileArena& a, int64_t n);
Str      format_deref(VolatileArena& a, Str type, Str base, int64_t off);
bool     sum_offset_chain(Str chain, int64_t* out_sum);
uint32_t type_width_of(Str t);
bool     is_float_type(Str t);
bool     is_callee_saved_reg(Str name);
bool     is_plain_ident(Str s);
bool     has_ident_word(Str code, Str ident);
bool     is_ctrl_or_label(Str code);
bool     is_unstructured(Str code);
bool     is_def_re(Str code, Str var);
bool     match_def_assign(Str code, Str var, Str* out_rhs);
bool     match_def_val(Str code, Str var, Str* out_val);
bool     has_mut_re(Str code, Str var);
bool     has_below_expr(Str code, Str var);
bool     match_assign_stmt(Str code, Str* out_dst, Str* out_rhs);
bool     match_simple_copy(Str rhs, Str* out_ident);
bool     match_add_expr(Str rhs, Str* out_lhs, Str* out_rest);
bool     match_call_stmt(Str code, Str* out_dst, Str* out_fn, Str* out_raw_args);
bool     has_call_expr(Str s);
bool     split_call_args(VolatileArena& a, Str raw, AVec<Str>* out_args);
Str      strip_casts_and_parens(Str expr);
bool     parse_const_size(Str expr, uint32_t* out_sz);
bool     resolve_const_size(Str expr, const AVec<WorkRec>& recs, uint32_t call_idx, uint16_t stop_indent, uint32_t* out_sz);
bool     has_compound_after(Str after);
bool     has_inc_before(Str before);
bool     has_store_after(Str after);
bool     match_sp_adj(Str code, char* out_sign, int64_t* out_c);
bool     has_sp_mut_outside_deref(VolatileArena& a, Str code);
bool     is_sp_self_add_sub(Str code);
bool     match_fp_def(Str code, Str* out_name, int64_t* out_off);
bool     is_reload_re(Str code);
bool     is_pop_re(Str code);
bool     has_return_stmt(Str code);
bool     is_return_prefix(Str code);
bool     match_deref_at(Str code, uint32_t pos, Str base, DerefMatch* out);
bool     match_addr_at(Str code, uint32_t pos, Str base, AddrMatch* out);
bool     match_exact_base_arg(Str expr, Str base);
bool     match_dyn_deref(Str code, Str base, Str* out_type, Str* out_rest);
bool     matches_scaled_idx(Str expr, uint32_t w);
bool     has_byte_cast_on(Str code, Str ident);
ByteCallResult classify_direct_byte_call_arg(VolatileArena& a, Str code, Str ident);
bool     is_reg_live_after_work(const AVec<WorkRec>& recs, uint32_t from, Str reg);
bool     is_reg_dead_after_in_block(const AVec<WorkRec>& recs, uint32_t from, Str reg, uint16_t stop_indent, uint32_t body_indent, int32_t def_idx);
bool     is_safe_post_inc_neg_deref(const AVec<WorkRec>& recs, uint32_t rec_idx, Str reg, int64_t neg_off);
bool     match_deref_cast_global_at(Str code, uint32_t pos, Str* out_type, Str* out_rest, uint32_t* out_end);
bool     match_neg_const_deref_at(Str code, uint32_t pos, Str* out_var, int64_t* out_neg_off, uint32_t* out_end);
bool     is_void_mem_fn(Str fn);
bool     is_byte_oriented_fn(Str fn);
uint32_t parse_scanf_arg_size(Str fmt_expr, uint32_t out_arg_offset);
uint32_t get_bounded_call_arg_size(VolatileArena& a, Str fn_name, const AVec<Str>& args, uint32_t arg_idx, bool ret_dead,
                                   const AVec<WorkRec>& recs, uint32_t call_idx, uint16_t stop_indent);

// Arg matcher callback type for match_bounded_call
// returns: 0 = none, 1 = exact, 2 = partial
typedef uint8_t (*ArgMatchFn)(Str arg, void* udata);
BoundedCallResult match_bounded_call(VolatileArena& a, const WorkRec& call_rec, uint32_t call_idx,
                                     const AVec<WorkRec>& recs, uint32_t body_indent,
                                     ArgMatchFn match_fn, void* udata);

// Check if code is a stack-frame decl or sp init
bool     is_stack_frame_decl(Str code);
bool     is_sp_init_decl(Str code);
bool     is_fp_restore_line(Str code, Str fp_name);
bool     is_fp_entry_save_line(Str code, Str fp_name);
bool     match_target_assign_base(Str code, Str base, Str* out_target);
bool     match_nested_base_off(VolatileArena& a, Str code, bool has_x29, Str* out_rewritten);
bool     match_reg_eq_base_chain(Str code, bool has_x29, Str* out_reg, Str* out_base, int64_t* out_off);
bool     match_reg_eq_reg_chain(Str code, Str reg, int64_t* out_off);

}  // namespace hex_frame

#endif // HEX_IDA_FRAME_COMMON_HPP
