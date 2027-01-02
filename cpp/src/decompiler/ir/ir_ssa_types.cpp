#include "ir_ssa_types.hpp"
#include "ir_types_internal.hpp"

#include "../../abi/arm64_abi_classifier.hpp"
#include "../../../include/hex_core/types.hpp"

namespace hex {
namespace decompiler {
namespace ir {

namespace {

using detail::add_i32_checked;
using detail::cstr_len_bounded;
using detail::deref_pointer_type;
using detail::format_ssa_name;
using detail::is_float_like;
using detail::is_pointer_like;
using detail::record_env_conflict;
using detail::type_specificity;

// Implicit names for GP entry params x0..x7 ("a1".."a8"), matching the
// parameter naming used by TypeEnv::add_abi_func_sig.
static constexpr uint32_t kImplicitParamRegs = 8u;
static const char kImplicitParamNames[kImplicitParamRegs][3] = {
    {'a', '1', '\0'}, {'a', '2', '\0'}, {'a', '3', '\0'}, {'a', '4', '\0'},
    {'a', '5', '\0'}, {'a', '6', '\0'}, {'a', '7', '\0'}, {'a', '8', '\0'},
};

static constexpr char kImplicitVecParamNames[kImplicitParamRegs][4] = {
    "fa1", "fa2", "fa3", "fa4", "fa5", "fa6", "fa7", "fa8",
};

inline bool is_scalar_int(const IrType& t) {
  return t.kind == TypeKind::INT_N || t.kind == TypeKind::UINT_N;
}

// Float type for an FP scalar of `bits` (16/32 -> FLOAT, 64 -> DOUBLE).
// Any other width yields UNKNOWN (G9: no invented types for vector lanes).
inline IrType fp_type_for_bits(uint32_t bits) {
  if (bits == 64u) return IrType::float64();
  if (bits == 32u) return IrType::float32(32u);
  if (bits == 16u) return IrType::float32(16u);
  return IrType::unknown();
}

inline uint32_t subview_bits(uint8_t sub) {
  switch (sub) {
    case VEC_SUB_B: return 8u;
    case VEC_SUB_H: return 16u;
    case VEC_SUB_S: return 32u;
    case VEC_SUB_D: return 64u;
    case VEC_SUB_Q: return 128u;
    default: return 0u;
  }
}

// Scalar FP width of an FP op: explicit subview first, else the op width.
inline uint32_t fp_op_bits(const IrInst& ins) {
  const uint32_t sb = subview_bits(ins.vec_subview);
  return sb != 0u ? sb : static_cast<uint32_t>(ins.width);
}

inline bool is_int_bits(uint64_t bits) {
  return bits == 8u || bits == 16u || bits == 32u || bits == 64u;
}

// Memory value type from access size + IrMemFlags (mirrors infer_mem_value_type
// of the Resident solver: VEC for 128-bit, FLOAT/DOUBLE for FP, INT_N when
// signed, UINT_N otherwise).
inline IrType ssa_mem_value_type(const IrInst& ins) {
  uint32_t bits = static_cast<uint32_t>(ins.mem_bytes) * 8u;
  if (bits == 0u) bits = ins.width;
  if (bits == 0u) return IrType::unknown();
  if (bits == 128u) return IrType::vec(128u);
  if ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) {
    return fp_type_for_bits(bits);
  }
  if (!is_int_bits(bits)) return IrType::unknown();
  if ((ins.mem_flags & IR_MEM_SIGNED) != 0u) {
    return IrType::int_n(static_cast<uint16_t>(bits));
  }
  return IrType::uint_n(static_cast<uint16_t>(bits));
}

// Width-only 64-bit integer evidence (e.g. an `ldr xN` result). A pointer is
// also a 64-bit memory word, so pointer-like evidence absorbs it silently
// instead of reporting a conflict.
inline bool is_weak_u64(const IrType& t, TypeSource src) {
  return src == TypeSource::INFERRED && t.kind == TypeKind::UINT_N && t.bit_width == 64u &&
         t.name_len == 0u && t.til_tid == TIL_TYPE_UNKNOWN;
}

inline bool is_pointer_or_func(const IrType& t) {
  return is_pointer_like(t) || t.kind == TypeKind::FUNC;
}

// Architectural lower bound from a concrete GP producer, not a guessed type.
inline uint8_t direct_gp_prod_width(const IrInst& arg) {
  if (arg.reg_class != REG_CLASS_GP) return 0u;
  switch (arg.op) {
    case OP_PARAM:
    case OP_PHI:
    case OP_COPY:
    case OP_CONST:
      return 0u;
    case OP_MEM_LOAD:
    case OP_LOAD:
    case OP_ATOMIC_LOAD:
      return arg.mem_bytes ? static_cast<uint8_t>(arg.mem_bytes * 8u) : arg.width;
    default:
      return arg.width;
  }
}

struct SsaSolverCtx {
  const SsaFunction* fn;
  TypeEnv* env;
  const TypePropConfig* config;

  uint32_t value_count;  // == fn->num_insts

  hex::Arena* result_arena;
  hex::Arena* scratch_arena;
  IrTypeMap* out_map;
  uint32_t* type_ids;   // [value_count] on result_arena
  TypeSource* sources;  // [value_count] on result_arena
  const uint32_t* gp_prod_width;  // [value_count] concrete/PHI width floors on scratch_arena
  uint32_t* hash_buckets;
  uint32_t hash_cap;
  bool oom;

  inline const IrType& type_at(uint32_t v) const {
    const uint32_t tid = type_ids[v];
    return out_map->type_chunks[tid >> IrTypeMap::kChunkShift][tid & (IrTypeMap::kChunkSize - 1u)];
  }

  static inline uint64_t hash_ir_type(const IrType& t) {
    uint64_t h = 14695981039346656037ULL;
    auto mix = [&](uint64_t x) {
      h ^= x;
      h *= 1099511628211ULL;
    };
    mix(static_cast<uint64_t>(t.kind));
    mix(static_cast<uint64_t>(t.ptr_depth));
    mix(static_cast<uint64_t>(t.is_const));
    mix(static_cast<uint64_t>(t.bit_width));
    mix(static_cast<uint64_t>(t.til_tid));
    mix(static_cast<uint64_t>(static_cast<uint32_t>(t.struct_offset)));
    mix(static_cast<uint64_t>(t.name_len));
    for (uint16_t i = 0u; i < t.name_len && i < HEX_USER_CTX_TYPE_CAP; ++i) {
      mix(static_cast<uint64_t>(static_cast<uint8_t>(t.name[i])));
    }
    return h;
  }

  bool rehash_types(uint32_t new_cap) {
    uint32_t* nb = scratch_arena->alloc<uint32_t>(new_cap);
    if (!nb) { oom = true; return false; }
    for (uint32_t i = 0u; i < new_cap; ++i) nb[i] = kNoVal;
    const uint32_t mask = new_cap - 1u;
    for (uint32_t tid = 0u; tid < out_map->unique_count; ++tid) {
      const IrType& t = out_map->type_chunks[tid >> IrTypeMap::kChunkShift][tid & (IrTypeMap::kChunkSize - 1u)];
      uint32_t slot = static_cast<uint32_t>(hash_ir_type(t)) & mask;
      while (nb[slot] != kNoVal) slot = (slot + 1u) & mask;
      nb[slot] = tid;
    }
    hash_buckets = nb;
    hash_cap = new_cap;
    return true;
  }

  uint32_t intern_type(const IrType& t) {
    if (t.is_unknown()) return 0u;
    if (static_cast<uint64_t>(out_map->unique_count) * 10u >= static_cast<uint64_t>(hash_cap) * 7u) {
      if (hash_cap > UINT32_MAX / 2u) { oom = true; return kNoVal; }
      if (!rehash_types(hash_cap * 2u)) return kNoVal;
    }
    const uint32_t mask = hash_cap - 1u;
    uint32_t slot = static_cast<uint32_t>(hash_ir_type(t)) & mask;
    while (hash_buckets[slot] != kNoVal) {
      const uint32_t tid = hash_buckets[slot];
      const IrType& existing = out_map->type_chunks[tid >> IrTypeMap::kChunkShift][tid & (IrTypeMap::kChunkSize - 1u)];
      if (existing.equals(t)) return tid;
      slot = (slot + 1u) & mask;
    }
    const uint32_t tid = out_map->unique_count;
    const uint32_t cidx = tid >> IrTypeMap::kChunkShift;
    if (cidx >= out_map->chunk_cap) {
      // Interning retains intermediate types across refinement; the number
      // of distinct types is not bounded by the number of SSA values.
      const uint32_t old_cap = out_map->chunk_cap;
      const uint32_t max_cap = (UINT32_MAX >> IrTypeMap::kChunkShift) + 1u;
      if (old_cap >= max_cap) { oom = true; return kNoVal; }
      const uint32_t new_cap = old_cap > max_cap / 2u ? max_cap : old_cap * 2u;
      IrType** grown = result_arena->alloc<IrType*>(new_cap);
      if (!grown) { oom = true; return kNoVal; }
      hex::mem_copy(grown, out_map->type_chunks, sizeof(IrType*) * old_cap);
      for (uint32_t c = old_cap; c < new_cap; ++c) grown[c] = nullptr;
      out_map->type_chunks = grown;
      out_map->chunk_cap = new_cap;
    }
    if (out_map->type_chunks[cidx] == nullptr) {
      out_map->type_chunks[cidx] = result_arena->alloc<IrType>(IrTypeMap::kChunkSize);
      if (out_map->type_chunks[cidx] == nullptr) { oom = true; return kNoVal; }
    }
    out_map->type_chunks[cidx][tid & (IrTypeMap::kChunkSize - 1u)] = t;
    out_map->unique_count = tid + 1u;
    hash_buckets[slot] = tid;
    return tid;
  }

  const char** val_names;   // [value_count]
  uint32_t* val_name_lens;  // [value_count]
  uint8_t* is_const_val;    // [value_count]
  int64_t* const_val;       // [value_count]

  uint32_t* worklist;    // [value_count + 1]
  uint8_t* in_worklist;  // [value_count]
  uint32_t wl_head;
  uint32_t wl_tail;
  uint32_t wl_cap;

  // CSR adjacency: for each value v, all live insts (incl. PHIs) that use v.
  uint32_t* use_off;  // [value_count + 1]
  uint32_t* use_ids;  // [total_uses]
  uint32_t* wider_read_cache;  // [value_count], reuses use_deg after CSR construction

  uint32_t* inst_call_meta;  // [value_count] call_sites index or kNoVal
  const uint8_t* in_call_snap;  // [value_count] optional call snapshot/arg presence mask (null => unknown/conservative when calls exist)
  const uint8_t* flag_term_kind;  // [value_count] bit 0=signed TERM_COND_FLAG, bit 1=unsigned, bit 2=other term
  bool has_any_call_snap;

  // Entry GP registers have one SSA parameter each; cache the proof so
  // multiple conversions of one argument do not repeatedly walk its uses.
  uint8_t w_only_param[kNumGpRegs]{};
  uint32_t work_budget;
  uint32_t max_iterations;
  TypePropStats stats;

  inline bool value_in_call_snap(uint32_t v) const {
    if (!has_any_call_snap) return false;
    if (!in_call_snap) return true;
    return v < value_count && in_call_snap[v] != 0u;
  }

  inline bool valid_val(uint32_t v) const {
    return v != kNoVal && v < value_count && fn->insts[v].dead == 0u;
  }

  bool only_explicit_w_fp_reads(uint32_t v) {
    const IrInst& param = fn->insts[v];
    if (param.op != OP_PARAM || param.block != 0u || param.reg_class != REG_CLASS_GP ||
        param.imm >= kNumGpRegs || param.slot != reg_slot_gp(static_cast<uint8_t>(param.imm))) {
      return false;
    }
    uint8_t& cached = w_only_param[param.imm];
    if (cached != 0u) return cached == 2u;
    cached = 1u;
    // Call snapshots and external ABI argument metadata may carry this
    // value without listing it among the instruction's explicit operands.
    if (fn->num_call_snaps != 0u || (config && config->call_site_count != 0u)) return false;
    if (fn->terms) {
      for (uint32_t b = 0u; b < fn->num_blocks; ++b) {
        const BlockTerm& term = fn->terms[b];
        if (term.val == v && !(term.op == TERM_RET && !fn->has_ret_val)) return false;
      }
    }
    for (uint32_t i = use_off[v]; i < use_off[v + 1u]; ++i) {
      const IrInst& use = fn->insts[use_ids[i]];
      const bool numeric = use.op == OP_FP_SCVTF || use.op == OP_FP_UCVTF;
      const bool bit_move = use.op == OP_FP_MOV && use.subop == FP_MOV_FROM_GP && use.width == 32u;
      if ((!numeric && !bit_move) || use.imm != 32u || use.src0 != v) return false;
    }
    cached = 2u;
    return true;
  }

  bool scan_value_read_wider(uint32_t v, uint32_t bits, bool phi_neutral) const {
    if (!valid_val(v)) return false;
    if (fn->terms) for (uint32_t b = 0; b < fn->num_blocks; ++b)
      if (fn->terms[b].val == v && (fn->terms[b].op != TERM_RET || fn->has_ret_val)) return true;
    return inst_reads_wider(v, bits, phi_neutral);
  }

  // Instruction reads only: block terminators (including RET) are not counted.
  bool inst_reads_wider(uint32_t v, uint32_t bits, bool phi_neutral) const {
    if (!valid_val(v)) return false;
    for (uint32_t i = use_off[v]; i < use_off[v + 1u]; ++i) {
      const IrInst& u = fn->insts[use_ids[i]];
      switch (u.op) {
        case OP_ZEXT: case OP_SEXT:
        case OP_FP_SCVTF: case OP_FP_UCVTF:
          // The source width is imm, not the floating-point result width.
          if (u.imm > bits) return true;
          break;
        case OP_PHI:
          if (phi_neutral) break;
          return true;
        case OP_CALL: case OP_ICALL: case OP_TAILCALL:
          return true;
        case OP_LOAD: case OP_MEM_LOAD: case OP_MEM_STORE:
        case OP_ATOMIC_LOAD: case OP_ATOMIC_STORE: case OP_ATOMIC_RMW: case OP_ATOMIC_CAS:
          if (u.src0 == v || (u.mem_bytes ? u.mem_bytes * 8u : u.width) > bits) return true;
          break;
        default:
          if (u.width > bits) return true;
          break;
      }
    }
    return false;
  }

  bool value_read_wider(uint32_t v, uint32_t bits, bool phi_neutral = false) const {
    if (!valid_val(v)) return false;
    // The SSA graph and its CSR uses stay fixed throughout type propagation.
    // Cache each common width and both PHI policies independently; unusual
    // widths retain the original query. Two bits per result: 0=unknown,
    // 1=false, 2=true.
    const uint32_t bucket = bits == 8u ? 0u : bits == 16u ? 1u : bits == 32u ? 2u : bits == 64u ? 3u : 4u;
    if (bucket == 4u) return scan_value_read_wider(v, bits, phi_neutral);
    const uint32_t shift = 2u * (bucket + (phi_neutral ? 4u : 0u));
    uint32_t& cache = wider_read_cache[v];
    const uint32_t cached = (cache >> shift) & 3u;
    if (cached != 0u) return cached == 2u;
    const bool result = scan_value_read_wider(v, bits, phi_neutral);
    cache |= (result ? 2u : 1u) << shift;
    return result;
  }

  inline bool is_const(uint32_t v) const {
    return valid_val(v) && is_const_val[v] != 0u;
  }

  void get_symbol_name(uint32_t v, char* fallback_buf, uint32_t fallback_cap,
                       const char** out_ptr, uint32_t* out_len) const {
    if (v < value_count && val_names[v] != nullptr && val_name_lens[v] > 0u) {
      *out_ptr = val_names[v];
      *out_len = val_name_lens[v];
      return;
    }
    const uint32_t n = format_ssa_name(v, fallback_buf, fallback_cap);
    *out_ptr = fallback_buf;
    *out_len = n;
  }

  void enqueue(uint32_t v) {
    if (!valid_val(v) || in_worklist[v] != 0u) return;
    in_worklist[v] = 1u;
    worklist[wl_tail] = v;
    wl_tail = (wl_tail + 1u) % wl_cap;
  }

  bool pop(uint32_t* out_v) {
    if (wl_head == wl_tail) return false;
    const uint32_t v = worklist[wl_head];
    wl_head = (wl_head + 1u) % wl_cap;
    in_worklist[v] = 0u;
    *out_v = v;
    return true;
  }

  void conflict(uint32_t v, TypeSource win_src, const IrType& win_ty,
                TypeSource lose_src, const IrType& lose_ty) {
    char tmp_name[HEX_USER_CTX_IDENT_CAP];
    const char* sym = nullptr;
    uint32_t sym_len = 0u;
    get_symbol_name(v, tmp_name, sizeof(tmp_name), &sym, &sym_len);
    record_env_conflict(*env, v, sym, sym_len, win_src, win_ty, lose_src, lose_ty);
  }

  // Same merge semantics as the Resident solver's SolverCtx::constrain, plus the
  // weak-u64 absorption rule (see is_weak_u64).
  bool constrain(uint32_t v, const IrType& cand_ty, TypeSource cand_src) {
    if (!valid_val(v) || oom) return false;
    if (cand_ty.is_unknown() || cand_src == TypeSource::NONE) return false;

    // Normalize inferred PHI constraints before the first type is installed.
    // Otherwise an equally ranked narrow seed cannot later be widened by
    // constrain(). Explicit user/ABI/TIL evidence retains its original rank.
    if (cand_src == TypeSource::INFERRED && fn->insts[v].op == OP_PHI &&
        fn->insts[v].reg_class == REG_CLASS_GP && is_scalar_int(cand_ty) &&
        cand_ty.bit_width < gp_prod_width[v]) {
      IrType widened = cand_ty;
      widened.bit_width = static_cast<uint16_t>(gp_prod_width[v]);
      return constrain(v, widened, cand_src);
    }

    const IrType cur_ty = type_at(v);
    TypeSource& cur_src = sources[v];

    if (cur_ty.is_unknown() || cur_src == TypeSource::NONE) {
      const uint32_t tid = intern_type(cand_ty);
      if (tid == kNoVal) return false;
      type_ids[v] = tid;
      cur_src = cand_src;
      enqueue(v);
      return true;
    }

    if (is_pointer_or_func(cand_ty) && is_weak_u64(cur_ty, cur_src)) {
      const uint32_t tid = intern_type(cand_ty);
      if (tid == kNoVal) return false;
      type_ids[v] = tid;
      cur_src = cand_src;
      enqueue(v);
      return true;
    }
    if (is_pointer_or_func(cur_ty) && is_weak_u64(cand_ty, cand_src)) {
      return false;
    }

    const bool compatible = cur_ty.compatible_with(cand_ty);
    const uint8_t cur_rank = static_cast<uint8_t>(cur_src);
    const uint8_t cand_rank = static_cast<uint8_t>(cand_src);

    if (cand_rank > cur_rank) {
      if (!compatible) conflict(v, cand_src, cand_ty, cur_src, cur_ty);
      const IrType next_ty = compatible ? join_ir_types(cand_ty, cur_ty, nullptr) : cand_ty;
      const bool changed = !cur_ty.equals(next_ty) || cur_src != cand_src;
      if (!cur_ty.equals(next_ty)) {
        const uint32_t tid = intern_type(next_ty);
        if (tid == kNoVal) return false;
        type_ids[v] = tid;
      }
      cur_src = cand_src;
      if (changed) enqueue(v);
      return changed;
    }

    if (!compatible) {
      conflict(v, cur_src, cur_ty, cand_src, cand_ty);
      return false;
    }

    // Lower or equal precedence: compatible refinement only when strictly more specific.
    const IrType joined = join_ir_types(cur_ty, cand_ty, nullptr);
    if (!cur_ty.equals(joined) && type_specificity(joined) > type_specificity(cur_ty)) {
      const uint32_t tid = intern_type(joined);
      if (tid == kNoVal) return false;
      type_ids[v] = tid;
      enqueue(v);
      return true;
    }
    return false;
  }

  // Integer types only flow across an op whose width matches theirs.
  inline bool width_ok(const IrType& t, const IrInst& ins) const {
    return !is_scalar_int(t) || t.bit_width == ins.width;
  }

  // Guard PR2-INFERRED-NARROW (PR #10061 Devin Bug #1 + Kilo CRITICAL):
  // Never propagate an inferred narrower scalar integer type into a wider GP value
  // that another live consumer reads at full width or carries into a call snapshot.
  // Failing inputs:
  //   1) `cmp w0, w1; csel x0, x1, x2, lt; ret` (x1=0x100000001 truncated via join_pair)
  //   2) `cmp w0, w1; add w2, w0, w2; csel x0, x2, x3, lt; ret` (x2 truncated via propagate_generic_bin)
  // Regression: cpp/tests/test_ir_decompile_e2e_native.cpp (test_pr2_review_regressions).
  inline bool can_constrain_inferred_int(uint32_t target, const IrType& t) const {
    if (!is_scalar_int(t) || !valid_val(target)) return true;
    const IrInst& tins = fn->insts[target];
    if (t.bit_width < tins.width &&
        (value_read_wider(target, t.bit_width) || value_in_call_snap(target))) {
      return false;
    }
    return true;
  }

  // Bidirectional join between `a` and `b` (copy-like), skipping constants.
  void join_pair(uint32_t a, uint32_t b, const IrInst& ins) {
    if (!valid_val(a) || !valid_val(b)) return;
    const IrType ta = type_at(a);
    const IrType tb = type_at(b);
    if (!ta.is_unknown() && !is_const(b) && width_ok(ta, ins) && can_constrain_inferred_int(b, ta)) {
      constrain(b, ta, TypeSource::INFERRED);
    }
    if (!tb.is_unknown() && !is_const(a) && width_ok(tb, ins) && can_constrain_inferred_int(a, tb)) {
      constrain(a, tb, TypeSource::INFERRED);
    }
  }

  void constrain_pointer(uint32_t v) {
    if (valid_val(v) && !is_pointer_like(type_at(v))) {
      constrain(v, IrType::ptr(1u), TypeSource::INFERRED);
    }
  }

  void get_base_struct_info(
      uint32_t base_v,
      const char** out_struct_name,
      uint32_t* out_struct_len,
      int32_t* out_base_offset,
      TilTypeId* out_tid) const {
    *out_struct_name = nullptr;
    *out_struct_len = 0u;
    *out_base_offset = 0;
    *out_tid = TIL_TYPE_UNKNOWN;
    if (!valid_val(base_v)) return;

    const IrType& bt = type_at(base_v);
    if (bt.kind == TypeKind::STRUCT_OFFSET) {
      *out_base_offset = bt.struct_offset;
      *out_tid = bt.til_tid;
      if (bt.name_len > 0u) {
        *out_struct_name = bt.name;
        *out_struct_len = bt.name_len;
      }
    } else if (bt.kind == TypeKind::PTR) {
      *out_tid = bt.til_tid;
      if (bt.name_len > 0u) {
        *out_struct_name = bt.name;
        *out_struct_len = bt.name_len;
      }
    }

    if (*out_struct_name == nullptr && env->user_ctx != nullptr &&
        val_names[base_v] != nullptr && val_name_lens[base_v] > 0u) {
      const char* u_struct =
          env->user_ctx->lookup_var_struct(val_names[base_v], val_name_lens[base_v]);
      if (u_struct != nullptr) {
        *out_struct_name = u_struct;
        *out_struct_len = cstr_len_bounded(u_struct, HEX_USER_CTX_SYMBOL_CAP);
      }
    }
  }

  bool lookup_user_struct_field(
      uint32_t base_v,
      const char* struct_name,
      uint32_t struct_len,
      int32_t total_offset,
      IrType* out_field_ty,
      uint16_t* out_field_bits,
      uint32_t* out_size = nullptr) const {
    if (out_field_ty != nullptr) *out_field_ty = IrType::unknown();
    if (out_field_bits != nullptr) *out_field_bits = 0u;
    if (env->user_ctx == nullptr || total_offset < 0) return false;

    const StructFieldEntry* sf = nullptr;
    if (valid_val(base_v) && val_names[base_v] != nullptr && val_name_lens[base_v] > 0u) {
      sf = env->user_ctx->lookup_struct_field(
          val_names[base_v], val_name_lens[base_v], static_cast<uint32_t>(total_offset));
    }
    if (sf == nullptr && struct_name != nullptr && struct_len > 0u) {
      sf = env->user_ctx->lookup_struct_field_by_struct(
          struct_name, struct_len, static_cast<uint32_t>(total_offset));
    }
    if (sf == nullptr) return false;
    if (out_size) *out_size = sf->size_bytes;

    if (out_field_bits != nullptr) {
      *out_field_bits = static_cast<uint16_t>(sf->size_bytes * 8u);
    }
    if (sf->type_len > 0u) {
      const IrType parsed = parse_c_type(sf->field_type, sf->type_len);
      if (!parsed.is_unknown()) {
        if (out_field_ty != nullptr) *out_field_ty = parsed;
        return true;
      }
    }
    if (out_field_ty != nullptr) {
      *out_field_ty = IrType::struct_offset_type(
          sf->struct_name,
          sf->struct_len,
          total_offset,
          static_cast<uint16_t>(sf->size_bytes * 8u),
          TIL_TYPE_UNKNOWN);
    }
    return true;
  }

  // Split an address value into (base, constant byte offset) when it is
  // OP_ADD/OP_SUB of a value and an OP_CONST; otherwise (addr, 0).
  void decompose_addr(uint32_t addr, uint32_t* out_base, int64_t* out_off) const {
    *out_base = addr;
    *out_off = 0;
    if (!valid_val(addr)) return;
    const IrInst& d = fn->insts[addr];
    if (d.op != OP_ADD && d.op != OP_SUB) return;
    if (valid_val(d.src0) && is_const(d.src1) && !is_const(d.src0)) {
      if (d.op == OP_SUB && const_val[d.src1] == INT64_MIN) return;
      *out_base = d.src0;
      *out_off = (d.op == OP_ADD) ? const_val[d.src1] : -const_val[d.src1];
    } else if (d.op == OP_ADD && valid_val(d.src1) && is_const(d.src0) && !is_const(d.src1)) {
      *out_base = d.src1;
      *out_off = const_val[d.src0];
    }
  }

  // Shared explicit comparison sign evidence. Equality-only comparisons
  // are neutral; contradictory or other flag consumers cannot establish a
  // sign for the source. The latter is also a veto in early spill inference.
  uint8_t comparison_sign(uint32_t iid) const {
    const IrInst& ins = fn->insts[iid];
    if (ins.op != OP_FLAG_SUB || ins.reg_class != REG_CLASS_FLAGS ||
        (ins.width != 32u && ins.width != 64u) ||
        (flag_term_kind == nullptr && fn->terms != nullptr && fn->num_blocks != 0u)) return 0u;
    uint8_t mask = 0u;
    auto classify = [&](uint8_t raw) {
      const uint8_t cc = raw & 0xfu;
      if (cc >= 0xau && cc <= 0xdu) mask |= 1u;
      else if (cc == 0x2u || cc == 0x3u || cc == 0x8u || cc == 0x9u) mask |= 2u;
      else if (cc != 0x0u && cc != 0x1u) mask |= 4u;
    };
    for (uint32_t u = use_off[iid]; u < use_off[iid + 1u]; ++u) {
      const IrInst& use = fn->insts[use_ids[u]];
      if ((use.op == OP_SELECT || use.op == OP_FP_SELECT) && use.src0 == iid) classify(use.subop);
      else mask |= 4u;
    }
    if (flag_term_kind) mask |= flag_term_kind[iid];
    return mask;
  }

  // REG-GP-SPILL-SIGN: raw STR W / LDR W do not establish unsignedness.
  // When a private entry spill is reloaded and used as a signed/unsigned
  // arithmetic operand, preserve that evidence before the width-only memory
  // seed wins the equal-ranked lattice join. Resolve only a bounded chain of
  // exact, nonvolatile SP-relative stores; abort on overlap, unknown memory
  // versions, wider consumers, contradictory sign evidence or explicit types.
  // See arm64-signature-recovery.test.mjs, guarded quotient/remainder fixtures.
  void seed_entry_spill_signs() {
    // REG-SPILL-FLAG-EVIDENCE: without the optional terminator-use table,
    // comparison_sign cannot distinguish B.LO from an equality-only consumer.
    // Do not seed a signed spill from SDIV while its conflicting use is unknown.
    if (fn->terms && fn->num_blocks && !flag_term_kind) return;
    if (value_count > 1024u || work_budget < value_count * 2u + 1024u ||
        has_any_call_snap || (config && config->call_site_count)) return;
    auto frame_offset = [&](uint32_t v, int32_t& off) -> bool {
      off = 0;
      for (uint32_t step = 0u; step < 8u && valid_val(v); ++step) {
        const IrInst& x = fn->insts[v];
        if (x.op == OP_PARAM && x.block == 0u && x.slot == kSlotSP) return true;
        if (x.width != 64u) return false;
        if (x.op == OP_COPY) { v = x.src0; continue; }
        uint32_t next = v;
        int64_t delta = 0;
        decompose_addr(v, &next, &delta);
        if (next == v || !add_i32_checked(off, delta, &off)) return false;
        v = next;
      }
      return false;
    };
    auto entry_param = [&](uint32_t v) -> bool {
      if (!valid_val(v)) return false;
      const IrInst& p = fn->insts[v];
      return p.op == OP_PARAM && p.block == 0u && p.reg_class == REG_CLASS_GP &&
             p.slot < kImplicitParamRegs && p.imm == p.slot;
    };
    auto origin = [&](uint32_t v, uint8_t width, bool& spill, bool signed_load = false) -> uint32_t {
      spill = false;
      for (uint32_t step = 0u; step < 8u && valid_val(v); ++step) {
        if (entry_param(v)) return v;
        const IrInst& x = fn->insts[v];
        if (x.op != OP_COPY) break;
        if (x.reg_class != REG_CLASS_GP ||
            (x.width != width && !(x.width == 64u && width == 32u) &&
              !(width < 32u && (x.width == 32u || x.width == 64u)))) return kNoVal;
        v = x.src0;
      }
      if (entry_param(v)) return v;
      if (!valid_val(v)) return kNoVal;
      const IrInst& ld = fn->insts[v];
      const uint8_t bytes = width / 8u;
      // REG-NARROW-SIGNED-SPILL: STRB/H W0 followed by LDRSB/SH (or
      // LDRB/H and SXTB/H) supplies sign evidence for the incoming 8/16
      // low bits, not the extended 32/64-bit load result. Preserve all
      // existing exact-size and no-clobber requirements.
      const bool narrow = width == 8u || width == 16u;
      const bool signed_read = ld.mem_flags == IR_MEM_SIGNED;
      if (ld.op != OP_MEM_LOAD || ld.reg_class != REG_CLASS_GP ||
          (ld.width != width && !(narrow && (ld.width == 32u || ld.width == 64u))) ||
          ld.mem_bytes != bytes || ld.call_arg_flags ||
          (signed_load ? (!narrow || !signed_read) :
                         (!(narrow && signed_read) &&
                          (ld.mem_flags != IR_MEM_NONE || ld.is_signed_hint)))) return kNoVal;
      int32_t target = 0;
      if (!frame_offset(ld.src0, target) || target >= 0 ||
          static_cast<int64_t>(target) + bytes > 0) return kNoVal;
      uint32_t mem = ld.mem_token;
      for (uint32_t step = 0u; step < 16u && valid_val(mem); ++step) {
        const IrInst& st = fn->insts[mem];
        if (st.op != OP_MEM_STORE || st.mem_flags != IR_MEM_NONE ||
            st.call_arg_flags || !st.mem_bytes) return kNoVal;
        int32_t offset = 0;
        if (!frame_offset(st.src0, offset)) return kNoVal;
        const int64_t end = static_cast<int64_t>(offset) + st.mem_bytes;
        const int64_t target_end = static_cast<int64_t>(target) + bytes;
        if (offset == target && st.mem_bytes == bytes && entry_param(st.src1) &&
            st.block == 0u) {
          spill = true;
          return st.src1;
        }
        if (offset < target_end && target < end) return kNoVal;
        mem = st.mem_token;
      }
      return kNoVal;
    };
    uint8_t signs[kImplicitParamRegs]{};
    uint8_t widths[kImplicitParamRegs]{};
    bool has_spill[kImplicitParamRegs]{};
    uint32_t ids[kImplicitParamRegs]{};
    uint32_t attempts = 0u;
    auto note = [&](uint32_t v, uint8_t width, uint8_t sign, bool signed_load = false) {
      if (!sign || !is_int_bits(width)) return;
      if (++attempts > 128u) return;
      bool via_spill = false;
      const uint32_t p = origin(v, width, via_spill, signed_load);
      if (p == kNoVal) return;
      const uint32_t slot = fn->insts[p].slot;
      if (widths[slot] && widths[slot] != width) signs[slot] |= 4u;
      widths[slot] = width;
      signs[slot] |= sign;
      ids[slot] = p;
      has_spill[slot] |= via_spill;
    };
    for (uint32_t i = 0u; i < value_count && attempts <= 128u; ++i) {
      const IrInst& ins = fn->insts[i];
      if (ins.dead) continue;
      if (ins.op == OP_SDIV || ins.op == OP_UDIV) {
        const uint8_t sign = ins.op == OP_SDIV ? 1u : 2u;
        note(ins.src0, ins.width, sign);
        note(ins.src1, ins.width, sign);
      } else if (ins.op == OP_FLAG_SUB) {
        const uint8_t sign = comparison_sign(i);
        note(ins.src0, ins.width, sign);
        note(ins.src1, ins.width, sign);
      } else if (ins.op == OP_ASR || ins.op == OP_LSR) {
        note(ins.src0, ins.width, ins.op == OP_ASR ? 1u : 2u);
      } else if (ins.op == OP_SEXT || ins.op == OP_ZEXT ||
                 ins.op == OP_FP_SCVTF || ins.op == OP_FP_UCVTF) {
        if (is_int_bits(ins.imm)) {
          const bool sgn = ins.op == OP_SEXT || ins.op == OP_FP_SCVTF;
          // An explicit unsigned conversion of a narrow incoming value
          // is not sufficient to replace its existing inferred type.
          // It does veto a new signed seed from another consumer.
          note(ins.src0, static_cast<uint8_t>(ins.imm),
               sgn ? 1u : (ins.imm < 32u ? 4u : 2u));
        }
      } else if (ins.op == OP_MEM_LOAD && (ins.mem_bytes == 1u || ins.mem_bytes == 2u)) {
        const uint8_t width = static_cast<uint8_t>(ins.mem_bytes * 8u);
        if (ins.mem_flags == IR_MEM_SIGNED) {
          note(i, width, 1u, true);
        } else if (ins.mem_flags == IR_MEM_NONE && !ins.is_signed_hint) {
          // A raw narrow load used directly is competing evidence, even
          // if another load of the same entry spill is sign-extended.
          // Raw LDRB followed only by SXTB is one signed interpretation,
          // not two conflicting interpretations.
          bool only_sext = use_off[i] != use_off[i + 1u];
          for (uint32_t k = use_off[i]; k < use_off[i+1u] && only_sext; ++k) {
            const auto& u = fn->insts[use_ids[k]];
            only_sext = u.op == OP_SEXT && u.src0 == i && u.imm == width;
          }
          if (only_sext && fn->terms) {
            for (uint32_t b = 0u; b < fn->num_blocks; ++b)
              if (fn->terms[b].val == i) { only_sext = false; break; }
          }
          if (!only_sext) note(i, width, 4u);
        }
      }
    }
    if (attempts > 128u) return;  // No partial consensus on truncated input.
    // REG-SPILL-POINTER-ROLE (test_ir_decompile_e2e_native): GCC's
    // intptr_t copy=(intptr_t)p; *p + copy/divisor uses p in two roles. A
    // spill-derived integer seed must not pre-empt structural pointer evidence
    // at the same rank. Walk actual address operands, not all values of a
    // function that happens to touch memory; preserve unrelated scalar inputs.
    bool needs_address_check = false;
    for (uint32_t r = 0u; r < kImplicitParamRegs; ++r)
      needs_address_check |= has_spill[r] && (signs[r] == 1u || signs[r] == 2u);
    if (!needs_address_check) return;
    // Reuse exact spill provenance; copies, merged values and address arithmetic
    // may have different SSA ids. Collect only an exclusion, never a pointer
    // type. Abstain on a truncated graph. No allocation or recursion.
    uint32_t pending[128];
    uint32_t pending_count = 0u;
    uint8_t visited[1024]{};
    auto add_address = [&](uint32_t v) -> bool {
      if (!valid_val(v) || visited[v]) return true;
      if (pending_count == 128u) return false;
      visited[v] = 1u;
      pending[pending_count++] = v;
      return true;
    };
    for (uint32_t i = 0u; i < value_count; ++i) {
      const IrInst& u = fn->insts[i];
      if (u.dead) continue;
      switch (u.op) {
        case OP_LOAD: case OP_MEM_LOAD: case OP_MEM_STORE:
        case OP_ATOMIC_LOAD: case OP_ATOMIC_STORE: case OP_ATOMIC_RMW: case OP_ATOMIC_CAS:
        case OP_ICALL:
          if (!add_address(u.src0)) return;
          break;
        default: break;
      }
    }
    for (uint32_t j = 0u; j < pending_count; ++j) {
      const uint32_t v = pending[j];
      const IrInst& u = fn->insts[v];
      bool spill = false;
      const uint32_t p = origin(v, 64u, spill);
      if (p != kNoVal) { signs[fn->insts[p].slot] |= 4u; continue; }
      if (u.reg_class != REG_CLASS_GP || u.width != 64u) continue;
      if (u.op == OP_COPY) {
        if (!add_address(u.src0)) return;
      } else if (u.op == OP_ADD || u.op == OP_SUB) {
        if (!add_address(u.src0) || !add_address(u.src1)) return;
      } else if (u.op == OP_SELECT) {
        if (!add_address(u.src1) || !add_address(u.src2)) return;
      } else if (u.op == OP_PHI) {
        if (u.phi_off > fn->num_phi_args || u.phi_cnt > fn->num_phi_args - u.phi_off ||
            u.phi_cnt > 128u) return;
        for (uint32_t k = 0u; k < u.phi_cnt; ++k)
          if (!add_address(fn->phi_args[u.phi_off + k].val)) return;
      }
    }
    for (uint32_t r = 0u; r < kImplicitParamRegs; ++r) {
      if (!has_spill[r] || (signs[r] != 1u && signs[r] != 2u)) continue;
      const uint32_t p = ids[r];
      if (sources[p] > TypeSource::INFERRED || !type_at(p).is_unknown()) continue;
      const IrType t = signs[r] == 1u ? IrType::int_n(widths[r]) : IrType::uint_n(widths[r]);
      if (can_constrain_inferred_int(p, t)) constrain(p, t, TypeSource::INFERRED);
    }
  }

  // Memory access: `addr` is the address value, `val` the loaded (dst) or stored
  // value, `is_store` selects Resident LOAD vs STORE value rules.
  void propagate_mem(const IrInst& ins, uint32_t addr, uint32_t val, bool is_store) {
    uint32_t base = kNoVal;
    int64_t extra_off = 0;
    decompose_addr(addr, &base, &extra_off);
    constrain_pointer(base);

    const char* sname = nullptr;
    uint32_t slen = 0u;
    int32_t base_off = 0;
    TilTypeId tid = TIL_TYPE_UNKNOWN;
    get_base_struct_info(base, &sname, &slen, &base_off, &tid);

    int32_t total_off = 0;
    const bool valid_off = add_i32_checked(base_off, extra_off, &total_off);

    IrType field_ty = IrType::unknown();
    uint32_t size = 0u;
    if (valid_off &&
        lookup_user_struct_field(base, sname, slen, total_off, &field_ty, nullptr, &size) &&
        user_field_matches_access(field_ty, size, ins.mem_bytes, ins.mem_flags & IR_MEM_FP_SIMD)) {
      // #10090: STR W1,[X0,#16] cannot narrow X1 if it is also returned
      // at full width. Use the same input guards as an unannotated store.
      if (is_store && valid_val(val) && field_ty.bit_width < fn->insts[val].width &&
          (value_read_wider(val, field_ty.bit_width) || value_in_call_snap(val))) return;
      if (valid_val(val) && !field_ty.is_unknown()) {
        constrain(val, field_ty, TypeSource::USER_CONTEXT);
      }
      return;
    }
    if (!valid_val(val)) return;
    // PR #10194 D4-R8-001. LDR W0,[X0,#16] through int ** reads a
    // word. Only a full pointer at the base has the declared pointee
    // type (test_ir_ssa_types_native.cpp, test_pointer_load_width_and_offset).
    const bool direct_pointer = valid_val(base) && extra_off == 0 && ins.mem_bytes == 8u &&
                                !(ins.mem_flags & IR_MEM_FP_SIMD);
    const IrType deref_ty = direct_pointer ? deref_pointer_type(type_at(base)) : IrType::unknown();
    if (!deref_ty.is_unknown()) {
      constrain(val, deref_ty, TypeSource::INFERRED);
    } else if (!is_store || type_at(val).is_unknown()) {
      const IrType access_ty = ssa_mem_value_type(ins);
      const IrInst& source = fn->insts[val];
      // A narrow store consumes only low bits. When another use reads
      // the wider incoming GP register (OP_PARAM or OP_CALLEE_SAVED), that
      // store cannot determine the incoming register's width (PR #10061 Devin review:
      // `strb w19, [x0]; mov x0, x19; ret` with x19=0x1234 expected 0x1234, got 0x34).
      // ARM64-ABI-R2-C01: a 64-bit copy of x1 can itself be returned.
      // A STRB must not reduce that copy from 0x1234 to 0x34
      // (test_ir_ssa_types_native.cpp, test_narrow_store_of_copy).
      // REG-NARROW-STORE-COMPUTED (#10223): the same holds for a computed value.
      // `sub w9,w1,#255; strh w9,[x0]; lsr w10,w9,#16` printed a uint16_t whose
      // high half was then always 0 (test_narrow_store_of_computed_value).
      if (is_store && is_scalar_int(access_ty) && access_ty.bit_width < source.width &&
          source.reg_class == REG_CLASS_GP &&
          (value_read_wider(val, access_ty.bit_width) || value_in_call_snap(val))) {
        return;
      }
      constrain(val, access_ty, TypeSource::INFERRED);
    }
  }

  void propagate_add_sub(uint32_t iid, const IrInst& ins) {
    const uint32_t dst = iid;
    const uint32_t a0 = ins.src0;
    const uint32_t a1 = ins.src1;
    const bool is_add = ins.op == OP_ADD;

    const bool a0_ptr = valid_val(a0) && is_pointer_like(type_at(a0));
    const bool a1_ptr = is_add && valid_val(a1) && is_pointer_like(type_at(a1));

    uint32_t base_v = kNoVal;
    int64_t delta = 0;
    if (a0_ptr && is_const(a1)) {
      if (!is_add && const_val[a1] == INT64_MIN) {
        // Avoid signed overflow UB on -INT64_MIN.
      } else {
        base_v = a0;
        delta = is_add ? const_val[a1] : -const_val[a1];
      }
    } else if (a1_ptr && is_const(a0)) {
      base_v = a1;
      delta = const_val[a0];
    }

    if (base_v != kNoVal) {
      // ADRP page + low 12 bits: the address of a global, not a struct field.
      const IrInst& bdef = fn->insts[base_v];
      if (bdef.op == OP_ADDR_GLOBAL && bdef.subop == 1u && type_at(base_v).kind == TypeKind::PTR &&
          type_at(base_v).name_len == 0u) {
        constrain(dst, IrType::ptr(1u), TypeSource::INFERRED);
        return;
      }
      const char* sname = nullptr;
      uint32_t slen = 0u;
      int32_t base_off = 0;
      TilTypeId tid = TIL_TYPE_UNKNOWN;
      get_base_struct_info(base_v, &sname, &slen, &base_off, &tid);

      int32_t total_off = 0;
      if (add_i32_checked(base_off, delta, &total_off)) {
        uint16_t field_bits = 0u;
        IrType field_ty = IrType::unknown();
        lookup_user_struct_field(base_v, sname, slen, total_off, &field_ty, &field_bits);
        if (field_bits == 0u && !field_ty.is_unknown()) {
          field_bits = field_ty.bit_width;
        }
        const IrType so_ty = IrType::struct_offset_type(sname, slen, total_off, field_bits, tid);
        if (constrain(dst, so_ty, TypeSource::INFERRED)) {
          ++stats.struct_offsets_inferred;
        }
      }
      return;
    }

    // Backward: STRUCT_OFFSET dst with a constant operand => other operand is a pointer.
    if (valid_val(dst) && type_at(dst).kind == TypeKind::STRUCT_OFFSET) {
      const IrType& dt = type_at(dst);
      const IrType pty =
          IrType::ptr(1u, dt.name_len > 0u ? dt.name : nullptr, dt.name_len, dt.til_tid);
      if (valid_val(a0) && is_const(a1) && !is_pointer_like(type_at(a0))) {
        constrain(a0, pty, TypeSource::INFERRED);
      } else if (is_add && valid_val(a1) && is_const(a0) && !is_pointer_like(type_at(a1))) {
        constrain(a1, pty, TypeSource::INFERRED);
      }
      return;
    }

    propagate_generic_bin(dst, a0, a1, ins);
  }

  // General bidirectional scalar/float/vec propagation (Resident BIN fallback).
  void propagate_generic_bin(uint32_t dst, uint32_t a0, uint32_t a1, const IrInst& ins) {
    const bool dst_known = valid_val(dst) && !type_at(dst).is_unknown();
    const bool a0_known = valid_val(a0) && !type_at(a0).is_unknown();
    const bool a1_known = valid_val(a1) && !type_at(a1).is_unknown();

    if (a0_known && !is_pointer_like(type_at(a0)) && width_ok(type_at(a0), ins)) {
      const IrType t = type_at(a0);
      if (can_constrain_inferred_int(dst, t)) constrain(dst, t, TypeSource::INFERRED);
      if (!is_const(a1) && can_constrain_inferred_int(a1, t)) constrain(a1, t, TypeSource::INFERRED);
    }
    if (a1_known && !is_pointer_like(type_at(a1)) && width_ok(type_at(a1), ins)) {
      const IrType t = type_at(a1);
      if (can_constrain_inferred_int(dst, t)) constrain(dst, t, TypeSource::INFERRED);
      if (!is_const(a0) && can_constrain_inferred_int(a0, t)) constrain(a0, t, TypeSource::INFERRED);
    }
    if (dst_known && !is_pointer_like(type_at(dst)) && width_ok(type_at(dst), ins)) {
      const IrType t = type_at(dst);
      if (!is_const(a0) && can_constrain_inferred_int(a0, t)) constrain(a0, t, TypeSource::INFERRED);
      if (!is_const(a1) && can_constrain_inferred_int(a1, t)) constrain(a1, t, TypeSource::INFERRED);
    }
  }

  void propagate_fp_arith(uint32_t dst, const IrInst& ins) {
    const IrType fty = fp_type_for_bits(fp_op_bits(ins));
    if (fty.is_unknown()) return;
    constrain(dst, fty, TypeSource::INFERRED);
    if (valid_val(ins.src0)) constrain(ins.src0, fty, TypeSource::INFERRED);
    if (valid_val(ins.src1)) constrain(ins.src1, fty, TypeSource::INFERRED);
    if (valid_val(ins.src2)) constrain(ins.src2, fty, TypeSource::INFERRED);
  }

  void propagate_phi(uint32_t iid) {
    const IrInst& phi = fn->insts[iid];
    // REG-SSA-MEM-PHI (test_memory_phi_does_not_merge_call_results):
    // a call defines both X0 and the next memory token. Joining the
    // memory effects of malloc and free must not infer a void* return
    // for free. Only value PHIs can constrain their incoming types.
    if (phi.reg_class == REG_CLASS_MEM) return;
    const uint32_t dst = iid;
    const uint32_t off = phi.phi_off;
    const uint32_t cnt = phi.phi_cnt;
    if (off + cnt > fn->num_phi_args || off + cnt < off) return;

    IrType joined_ty = IrType::unknown();
    TypeSource joined_src = TypeSource::NONE;
    for (uint32_t k = 0u; k < cnt; ++k) {
      const uint32_t iv = fn->phi_args[off + k].val;
      if (!valid_val(iv) || iv == dst) continue;
      if (type_at(iv).is_unknown() || sources[iv] == TypeSource::NONE) continue;
      if (joined_ty.is_unknown()) {
        joined_ty = type_at(iv);
        joined_src = sources[iv];
        continue;
      }
      if (is_pointer_or_func(type_at(iv)) && is_weak_u64(joined_ty, joined_src)) {
        joined_ty = type_at(iv);
        joined_src = sources[iv];
        continue;
      }
      if (is_pointer_or_func(joined_ty) && is_weak_u64(type_at(iv), sources[iv])) continue;

      bool has_conflict = false;
      const uint8_t cur_rank = static_cast<uint8_t>(joined_src);
      const uint8_t cand_rank = static_cast<uint8_t>(sources[iv]);
      const IrType next = join_ir_types(joined_ty, type_at(iv), &has_conflict);
      if (!has_conflict) {
        joined_ty = next;
        if (cand_rank > cur_rank) joined_src = sources[iv];
      } else if (cand_rank > cur_rank) {
        conflict(dst, sources[iv], type_at(iv), joined_src, joined_ty);
        joined_ty = type_at(iv);
        joined_src = sources[iv];
      } else {
        conflict(dst, joined_src, joined_ty, sources[iv], type_at(iv));
      }
    }

    // HEX-AUD-012: Compute minimum GP width required by any concrete value-producing
    // incoming arm (e.g. 64-bit OP_ADD/OP_SUB/OP_MEM_LOAD) so a narrow sibling
    // (e.g. 32-bit ldr w0) never truncates a 64-bit computed PHI web or its inputs.
    // Untyped OP_PARAM arms without wider reads remain eligible for PHI narrowing
    // per test_phi_join_and_bidirectional_propagation Case A.
    // Failing input: aud012_diamond(arr, 0x100000000ULL, 0ULL, 5ULL) expected 0x100000005ULL,
    // got 5ULL due to 32-bit truncation of add x0, x1, x3.
    // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 2 aud012_diamond).
    auto concrete_gp_prod_width = [&](uint32_t iv) -> uint8_t {
      return static_cast<uint8_t>(gp_prod_width[iv]);
    };

    uint8_t min_gp_width = 0u;
    if (phi.reg_class == REG_CLASS_GP) {
      for (uint32_t k = 0u; k < cnt; ++k) {
        const uint32_t iv = fn->phi_args[off + k].val;
        if (!valid_val(iv) || iv == dst || is_const(iv)) continue;
        const uint8_t pw = concrete_gp_prod_width(iv);
        if (pw > min_gp_width) {
          min_gp_width = pw;
        }
      }
    }

    if (!joined_ty.is_unknown()) {
      if (phi.reg_class == REG_CLASS_GP && is_scalar_int(joined_ty) &&
          min_gp_width > 0u && joined_ty.bit_width < min_gp_width) {
        joined_ty.bit_width = min_gp_width;
      }
      constrain(dst, joined_ty, TypeSource::INFERRED);
    }

    if (!type_at(dst).is_unknown()) {
      for (uint32_t k = 0u; k < cnt; ++k) {
        const uint32_t iv = fn->phi_args[off + k].val;
        if (!valid_val(iv) || iv == dst || is_const(iv)) continue;
        const IrInst& arg = fn->insts[iv];
        // A narrow sibling of a PHI is not evidence for an entry register that
        // other uses read at full width, nor for a concrete wider GP producer
        // (e.g. 64-bit OP_ADD).
        if (arg.reg_class == REG_CLASS_GP && is_scalar_int(type_at(dst))) {
          if ((arg.op == OP_PARAM || arg.op == OP_CALLEE_SAVED) &&
              type_at(dst).bit_width < arg.width &&
              (value_read_wider(iv, type_at(dst).bit_width, true) || value_in_call_snap(iv))) {
            continue;
          }
          const uint8_t pw = concrete_gp_prod_width(iv);
          if (pw > 0u && type_at(dst).bit_width < pw) {
            continue;
          }
        }
        constrain(iv, type_at(dst), TypeSource::INFERRED);
      }
    }
  }

  static bool neon_all_vec_inputs_are_q128(uint8_t subop) {
    switch (subop) {
      case IR_NEON_ADD:
      case IR_NEON_SUB:
      case IR_NEON_AND:
      case IR_NEON_ORR:
      case IR_NEON_EOR:
      case IR_NEON_FADD:
      case IR_NEON_FMUL:
      case IR_NEON_BIC:
      case IR_NEON_ORN:
      case IR_NEON_BSL:
      case IR_NEON_BIT:
      case IR_NEON_BIF:
      case IR_NEON_USHL:
      case IR_NEON_CMEQ:
      case IR_NEON_CMHI:
      case IR_NEON_CMHS:
      case IR_NEON_CMGT:
      case IR_NEON_CMGE:
      case IR_NEON_UZP1:
      case IR_NEON_UZP2:
      case IR_NEON_ZIP1:
      case IR_NEON_ZIP2:
      case IR_NEON_TRN1:
      case IR_NEON_TRN2:
      case IR_NEON_EXT:
      case IR_NEON_ORR_IMM:
      case IR_NEON_BIC_IMM:
      case IR_NEON_MVN:
      case IR_NEON_NEG:
      case IR_NEON_ABS:
      case IR_NEON_CNT:
      case IR_NEON_REV64:
      case IR_NEON_REV32:
      case IR_NEON_REV16:
      case IR_NEON_CMEQ_ZERO:
      case IR_NEON_CMLT_ZERO:
      case IR_NEON_CMGT_ZERO:
      case IR_NEON_CMGE_ZERO:
      case IR_NEON_SHL_IMM:
      case IR_NEON_USHR_IMM:
      case IR_NEON_SSHR_IMM:
      case IR_NEON_FSUB:
      case IR_NEON_FDIV:
      case IR_NEON_FMAX:
      case IR_NEON_FMIN:
      case IR_NEON_FMAXNM:
      case IR_NEON_FMINNM:
      case IR_NEON_FCMEQ:
      case IR_NEON_FCMGT:
      case IR_NEON_FCMGE:
      case IR_NEON_FACGT:
      case IR_NEON_FACGE:
      case IR_NEON_FMLA:
      case IR_NEON_FMLS:
      case IR_NEON_FP_UNOP:
        return true;
      default:
        return false;
    }
  }

  void propagate_inst(uint32_t iid) {
    if (!valid_val(iid)) return;
    const IrInst& ins = fn->insts[iid];
    const uint32_t dst = iid;
    const uint32_t a0 = ins.src0;
    const uint32_t a1 = ins.src1;
    const uint32_t a2 = ins.src2;

    switch (ins.op) {
      case OP_PHI:
        propagate_phi(iid);
        break;

      case OP_COPY:
        join_pair(dst, a0, ins);
        break;

      case OP_ADD:
      case OP_SUB:
        propagate_add_sub(iid, ins);
        break;

      case OP_MULH: {
        const IrType word = ins.subop == 2u ? IrType::int_n(64u) : IrType::uint_n(64u);
        constrain(dst, IrType::uint_n(64u), TypeSource::INFERRED);
        if (!is_const(a0)) constrain(a0, word, TypeSource::INFERRED);
        if (!is_const(a1)) constrain(a1, word, TypeSource::INFERRED);
        break;
      }
      case OP_FLAG_CCMP:
        // Its operands and result are packed NZCV, not ordinary arithmetic data.
        break;
      case OP_MUL:
      case OP_AND:
      case OP_OR:
      case OP_XOR:
      case OP_SHL:
      case OP_ROR:
        propagate_generic_bin(dst, a0, a1, ins);
        break;

      case OP_ASR: {
        const IrType sty = IrType::int_n(ins.width);
        constrain(dst, sty, TypeSource::INFERRED);
        if (valid_val(a0) && can_constrain_inferred_int(a0, sty)) {
          constrain(a0, sty, TypeSource::INFERRED);
        }
        break;
      }

      case OP_LSR: {
        const IrType uty = IrType::uint_n(ins.width);
        constrain(dst, uty, TypeSource::INFERRED);
        if (valid_val(a0) && can_constrain_inferred_int(a0, uty)) {
          constrain(a0, uty, TypeSource::INFERRED);
        }
        break;
      }

      case OP_UDIV:
      case OP_SDIV: {
        const IrType ty = (ins.op == OP_UDIV) ? IrType::uint_n(ins.width) : IrType::int_n(ins.width);
        constrain(dst, ty, TypeSource::INFERRED);
        // A 32-bit W-register division reads only the low 32 bits of its
        // operands; do not narrow a 64-bit operand that another use reads wider.
        if (!is_const(a0) && valid_val(a0) && can_constrain_inferred_int(a0, ty)) {
          constrain(a0, ty, TypeSource::INFERRED);
        }
        if (!is_const(a1) && valid_val(a1) && can_constrain_inferred_int(a1, ty)) {
          constrain(a1, ty, TypeSource::INFERRED);
        }
        break;
      }

      case OP_NEG: {
        const IrType sty = IrType::int_n(ins.width);
        constrain(dst, sty, TypeSource::INFERRED);
        // PR #10014 review: NEG W of a call result that a later SCVTF S, X
        // reads at 64 bits must not narrow the shared carrier to int32_t
        // (input 0x100000000 must convert to 4294967296.0f, not 0.0f).
        if (valid_val(a0) && can_constrain_inferred_int(a0, sty)) {
          constrain(a0, sty, TypeSource::INFERRED);
        }
        break;
      }

      case OP_NOT:
        join_pair(dst, a0, ins);
        break;

      case OP_SEXT:
      case OP_ZEXT: {
        const bool sgn = ins.op == OP_SEXT;
        if (is_int_bits(ins.width)) {
          constrain(dst, sgn ? IrType::int_n(ins.width) : IrType::uint_n(ins.width),
                    TypeSource::INFERRED);
        }
        if (is_int_bits(ins.imm)) {
          const uint16_t sb = static_cast<uint16_t>(ins.imm);
          const IrType st = sgn ? IrType::int_n(sb) : IrType::uint_n(sb);
          if (can_constrain_inferred_int(a0, st)) {
            constrain(a0, st, TypeSource::INFERRED);
          }
        }
        break;
      }

      case OP_FLAG_SUB: {
        // Compare / carry-flag arithmetic: operands share a type. The NZCV result is not typed.
        join_pair(a0, a1, ins);
        // Guard PR2-CMP-SIGN: infer signedness from unanimous signed (GE/LT/GT/LE: 0xA..0xD)
        // or unsigned (HS/LO/HI/LS: 0x2,0x3,0x8,0x9) consumers of OP_FLAG_SUB.
        // Never narrow a wider value read at full width or carried in a call snapshot.
        const uint8_t sign = comparison_sign(iid);
        if (sign == 1u || sign == 2u) {
          const IrType cmp_ty = sign == 1u ? IrType::int_n(ins.width) : IrType::uint_n(ins.width);
          auto constrain_cmp_op = [&](uint32_t op) {
            if (!valid_val(op) || is_const(op)) return;
            const IrInst& oins = fn->insts[op];
            if (oins.reg_class != REG_CLASS_GP) return;
            const IrType& cur_t = type_at(op);
            if (is_pointer_or_func(cur_t) || cur_t.kind == TypeKind::FLOAT) return;
            if (ins.width < oins.width && (value_read_wider(op, ins.width) || value_in_call_snap(op))) {
              return;
            }
            constrain(op, cmp_ty, TypeSource::INFERRED);
          };
          constrain_cmp_op(a0);
          constrain_cmp_op(a1);
        }
        break;
      }
      case OP_FLAG_ADD:
      case OP_FLAG_ADC:
      case OP_FLAG_SBC:
        // Compare / carry-flag arithmetic: operands share a type. The NZCV result is not typed.
        join_pair(a0, a1, ins);
        break;

      case OP_SELECT:
        // src0 = flags; src1 / src2 = selected values.
        join_pair(dst, a1, ins);
        join_pair(dst, a2, ins);
        join_pair(a1, a2, ins);
        break;

      case OP_LOAD:
      case OP_MEM_LOAD:
        propagate_mem(ins, a0, dst, false);
        break;

      case OP_MEM_STORE:
        propagate_mem(ins, a0, a1, true);
        break;

      case OP_ATOMIC_LOAD:
      case OP_ATOMIC_STORE:
      case OP_ATOMIC_RMW:
      case OP_ATOMIC_CAS:
        constrain_pointer(a0);
        break;

      case OP_ADDR_GLOBAL:
        constrain(dst, IrType::ptr(1u), TypeSource::INFERRED);
        break;

      case OP_ICALL:
        if (valid_val(a0) && !is_pointer_like(type_at(a0))) {
          constrain(a0, IrType::func(), TypeSource::INFERRED);
        }
        break;

      case OP_TAILCALL:
        if (ins.subop == 1u && valid_val(a0) && !is_pointer_like(type_at(a0))) {
          constrain(a0, IrType::func(), TypeSource::INFERRED);
        }
        break;

      case OP_FP_ADD:
      case OP_FP_SUB:
      case OP_FP_MUL:
      case OP_FP_DIV:
      case OP_FP_MADD:
      case OP_FP_MSUB:
      case OP_FP_NEG:
      case OP_FP_ABS:
      case OP_FP_SQRT:
      case OP_FP_MAX:
      case OP_FP_MIN:
      case OP_FP_MAXNM:
      case OP_FP_MINNM:
      case OP_FP_RINT:
        propagate_fp_arith(dst, ins);
        break;

      case OP_FP_CVT: {
        constrain(dst, fp_type_for_bits(fp_op_bits(ins)), TypeSource::INFERRED);
        const uint32_t sb = subview_bits(ins.subop) != 0u ? subview_bits(ins.subop)
                                                          : static_cast<uint32_t>(ins.imm);
        constrain(a0, fp_type_for_bits(sb), TypeSource::INFERRED);
        break;
      }

      case OP_FP_SCVTF:
      case OP_FP_UCVTF: {
        constrain(dst, fp_type_for_bits(fp_op_bits(ins)), TypeSource::INFERRED);
        // The conversion's numeric interpretation applies to this read,
        // not to a different-width SSA carrier. In particular SCVTF ..., Wn
        // must not narrow the shared Xn value needed by FMOV ..., Xn.
        if (valid_val(a0) && is_int_bits(ins.imm) &&
            (fn->insts[a0].width == ins.imm ||
             (ins.imm == 32u && only_explicit_w_fp_reads(a0)))) {
          const uint16_t gb = static_cast<uint16_t>(ins.imm);
          constrain(a0, ins.op == OP_FP_SCVTF ? IrType::int_n(gb) : IrType::uint_n(gb),
                    TypeSource::INFERRED);
        }
        break;
      }

      case OP_FP_FCVTZS:
      case OP_FP_FCVTZU: {
        if (is_int_bits(ins.width)) {
          constrain(dst, ins.op == OP_FP_FCVTZS ? IrType::int_n(ins.width) : IrType::uint_n(ins.width),
                    TypeSource::INFERRED);
        }
        const uint32_t fb = subview_bits(ins.vec_subview) != 0u ? subview_bits(ins.vec_subview)
                                                                : static_cast<uint32_t>(ins.imm);
        constrain(a0, fp_type_for_bits(fb), TypeSource::INFERRED);
        break;
      }

      case OP_FP_MOV: {
        const IrType fty = fp_type_for_bits(subview_bits(ins.vec_subview));
        if (ins.subop == FP_MOV_IMM) {
          constrain(dst, fty, TypeSource::INFERRED);
        } else if (ins.subop == FP_MOV_REG) {
          constrain(dst, fty, TypeSource::INFERRED);
          constrain(a0, fty, TypeSource::INFERRED);
        } else if (ins.subop == FP_MOV_FROM_GP) {
          constrain(dst, fty, TypeSource::INFERRED);  // bit move: GP source stays untyped
        } else if (ins.subop == FP_MOV_TO_GP) {
          constrain(a0, fty, TypeSource::INFERRED);   // bit move: GP result stays untyped
        }
        break;
      }

      case OP_FP_CMP: {
        const IrType fty = fp_type_for_bits(fp_op_bits(ins));
        constrain(a0, fty, TypeSource::INFERRED);
        constrain(a1, fty, TypeSource::INFERRED);
        break;
      }

      case OP_FP_SELECT: {
        constrain(dst, fp_type_for_bits(fp_op_bits(ins)), TypeSource::INFERRED);
        join_pair(dst, a1, ins);
        join_pair(dst, a2, ins);
        break;
      }

      case OP_NEON_INTRINSIC: {
        if (ins.reg_class == REG_CLASS_VEC && ins.width == 128u) {
          const IrType q128 = IrType::vec(128u);
          constrain(dst, q128, TypeSource::INFERRED);
          auto constrain_q_vec_op = [&](uint32_t op) {
            if (valid_val(op) && fn->insts[op].reg_class == REG_CLASS_VEC &&
                fn->insts[op].width == 128u) {
              constrain(op, q128, TypeSource::INFERRED);
            }
          };
          if (neon_all_vec_inputs_are_q128(ins.subop)) {
            constrain_q_vec_op(a0);
            constrain_q_vec_op(a1);
            constrain_q_vec_op(a2);
          } else if (ins.subop == IR_NEON_LANE_INS_ELEM || ins.subop == IR_NEON_LANE_INS_GEN) {
            // src0 is the read-modify-write 128-bit destination vector Vd.
            constrain_q_vec_op(a0);
          }
        }
        break;
      }

      case OP_CALL_CLOBBER:
        // A register value the call does not preserve. CLOBBER_FULL is a fresh
        // unknown value. CLOBBER_KEEP_LO64 (v8..v15): reads of <= 64 bits already
        // bypass it to src1 in the SSA builder, so it is only read as the full
        // 128-bit q view, whose upper half is unknown. Neither the pre-call value
        // (src1) nor the call's return type (src0) flows into it.
        break;

      default:
        // G9: NOP / PARAM / CALLEE_SAVED / CONST / CALL (seeded) / SWITCH /
        // CLZ / RBIT / REV / EXTR / BFM / FLAG_TST / intrinsics / TRAP and any
        // op unknown to this solver produce no type.
        break;
    }
  }
};

inline hex::abi::TypeDesc til_type_to_abi_desc(HexTypeId hid, const IrType& ty) {
  hex::abi::TypeDesc td{};
  if (hid == 0u || hex_type_is_none(hid) != 0u) return td;
  const TilTypeId base_tid = hex_type_base_til(hid);
  const uint8_t ptr_depth = hex_type_ptr_depth(hid);
  if (ptr_depth == 0u && base_tid == TIL_TYPE_VOID) {
    td.is_void = true;
    return td;
  }
  if (ty.kind == TypeKind::PTR || ty.kind == TypeKind::FUNC || ptr_depth > 0u) {
    td.is_pointer = hex::abi::TriBool::TRUE_VAL;
    td.bits = 64u;
    td.bytes = 8u;
    td.type_name = "void*";
    td.returns_value = true;
    return td;
  }
  if (ty.kind == TypeKind::STRUCT_OFFSET && ty.struct_offset == 0 && ty.bit_width > 0u) {
    td.is_pointer = hex::abi::TriBool::FALSE_VAL;
    td.is_aggregate = hex::abi::TriBool::TRUE_VAL;
    td.bits = ty.bit_width;
    td.bytes = (ty.bit_width + 7u) / 8u;
    td.returns_value = true;
    return td;
  }
  if (ty.kind == TypeKind::FLOAT) {
    const uint32_t b = (ty.bit_width == 16u) ? 16u : 32u;
    td.bits = b;
    td.bytes = b / 8u;
    td.type_name = (b == 16u) ? "__fp16" : "float";
    td.returns_value = true;
    return td;
  }
  if (ty.kind == TypeKind::DOUBLE) {
    td.bits = 64u;
    td.bytes = 8u;
    td.type_name = "double";
    td.returns_value = true;
    return td;
  }
  if (ty.kind == TypeKind::VEC) {
    const uint32_t b = (ty.bit_width != 0u) ? ty.bit_width : 128u;
    td.is_vector = hex::abi::TriBool::TRUE_VAL;
    td.bits = b;
    td.bytes = b / 8u;
    td.returns_value = true;
    return td;
  }
  if (ty.kind == TypeKind::INT_N || ty.kind == TypeKind::UINT_N) {
    const uint32_t b = (ty.bit_width != 0u) ? ty.bit_width : 64u;
    td.bits = b;
    td.bytes = (b + 7u) / 8u;
    td.is_signed = (ty.kind == TypeKind::INT_N) ? hex::abi::TriBool::TRUE_VAL
                                               : hex::abi::TriBool::FALSE_VAL;
    td.returns_value = true;
    return td;
  }
  return td;
}

const SsaCallRegSnapshot* find_call_snap(const SsaFunction& fn, uint32_t call_id) {
  for (uint32_t c = 0u; c < fn.num_call_snaps; ++c) {
    if (fn.call_snaps[c].call_inst == call_id) return &fn.call_snaps[c];
  }
  return nullptr;
}

uint32_t snap_reg_val(const SsaCallRegSnapshot* snap, hex::abi::RegRef reg) {
  if (!snap || !reg.valid()) return kNoVal;
  if (reg.bank == hex::abi::RegBank::GP) {
    return (reg.index < kCallSnapGpRegs) ? snap->gp[reg.index] : kNoVal;
  }
  if (reg.bank == hex::abi::RegBank::FP) {
    return (reg.index < kCallSnapVecRegs) ? snap->vec[reg.index] : kNoVal;
  }
  return kNoVal;
}

uint32_t find_call_ret_val(const SsaFunction& fn, uint32_t call_id, hex::abi::RegRef reg) {
  if (call_id == kNoVal || call_id >= fn.num_insts || !reg.valid()) return kNoVal;
  if (reg.bank == hex::abi::RegBank::GP && reg.index == 0u) return call_id;
  if (reg.bank != hex::abi::RegBank::GP && reg.bank != hex::abi::RegBank::FP) return kNoVal;
  const uint8_t want_class = (reg.bank == hex::abi::RegBank::GP)
                                 ? static_cast<uint8_t>(REG_CLASS_GP)
                                 : static_cast<uint8_t>(REG_CLASS_VEC);
  for (uint32_t k = call_id + 1u; k < fn.num_insts; ++k) {
    const IrInst& cl = fn.insts[k];
    if (cl.dead != 0u || cl.op != OP_CALL_CLOBBER || cl.src0 != call_id) continue;
    if (cl.reg_class != want_class || cl.subop != CLOBBER_FULL) continue;
    if (cl.imm == static_cast<uint64_t>(reg.index)) return k;
  }
  return kNoVal;
}

uint32_t inline_gp_arg(const IrInst& ins, uint32_t gp_idx) {
  if (ins.op == OP_CALL) {
    if (gp_idx == 0u) return ins.src0;
    if (gp_idx == 1u) return ins.src1;
    if (gp_idx == 2u) return ins.src2;
  } else if (ins.op == OP_ICALL) {
    if (gp_idx == 0u) return ins.src1;
    if (gp_idx == 1u) return ins.src2;
  } else if (ins.op == OP_TAILCALL) {
    if (ins.subop == 1u) {
      if (gp_idx == 0u) return ins.src1;
    } else {
      if (gp_idx == 0u) return ins.src0;
      if (gp_idx == 1u) return ins.src1;
    }
  }
  return kNoVal;
}

}  // namespace

HexStatus propagate_ssa_types(
    const SsaFunction& fn,
    TypeEnv& env,
    hex::Arena& result_arena,
    hex::Arena& scratch_arena,
    IrTypeMap* out_map,
    const TypePropConfig* config,
    TypePropStats* out_stats) {
  if (out_map == nullptr) return HEX_ERR_INVALID_ARG;
  out_map->reset();
  if (out_stats != nullptr) {
    hex::mem_set(out_stats, 0, sizeof(*out_stats));
  }

  const uint32_t value_count = fn.num_insts;
  if (value_count == 0u || fn.insts == nullptr) {
    if (out_stats != nullptr) {
      out_stats->converged = 1u;
      out_stats->conflict_count = env.get_conflict_count();
    }
    return HEX_OK;
  }

  const uint32_t chunk_cap = 1u + (value_count - 1u) / IrTypeMap::kChunkSize;
  uint32_t* compact_ids = result_arena.alloc<uint32_t>(value_count);
  TypeSource* sources = result_arena.alloc<TypeSource>(value_count);
  IrType** type_chunks = result_arena.alloc<IrType*>(chunk_cap);
  IrType* chunk0 = result_arena.alloc<IrType>(IrTypeMap::kChunkSize);
  if (compact_ids == nullptr || sources == nullptr || type_chunks == nullptr || chunk0 == nullptr) {
    return HEX_ERR_OOM;
  }
  for (uint32_t v = 0u; v < value_count; ++v) {
    compact_ids[v] = 0u;
    sources[v] = TypeSource::NONE;
  }
  for (uint32_t c = 0u; c < chunk_cap; ++c) type_chunks[c] = nullptr;
  chunk0[0] = IrType::unknown();
  type_chunks[0] = chunk0;

  out_map->value_count = value_count;
  out_map->types = nullptr;
  out_map->sources = sources;
  out_map->compact_ids = compact_ids;
  out_map->type_chunks = type_chunks;
  out_map->unique_count = 1u;
  out_map->chunk_cap = chunk_cap;

  // Reclaim temporary solver tables on exit; when result_arena aliases scratch_arena
  // and intern_type() allocated extra type chunks (or grew type_chunks) inside this
  // scope, compact those chunks down to scratch_mark before releasing the solver tables.
  const bool aliased_arenas = (&result_arena == &scratch_arena);
  const uint32_t initial_chunk_cap = chunk_cap;
  IrType** const initial_type_chunks = type_chunks;
  const size_t scratch_mark = scratch_arena.used();
  struct ConditionalScratchScope {
    hex::Arena& arena;
    size_t mark;
    bool rewind;
    ~ConditionalScratchScope() {
      if (rewind) arena.restore(mark);
    }
  } scratch_scope{scratch_arena, scratch_mark, true};

  SsaSolverCtx ctx{};
  ctx.fn = &fn;
  ctx.env = &env;
  ctx.config = config;
  ctx.value_count = value_count;
  ctx.result_arena = &result_arena;
  ctx.scratch_arena = &scratch_arena;
  ctx.out_map = out_map;
  ctx.type_ids = compact_ids;
  ctx.sources = sources;
  ctx.hash_cap = 512u;
  ctx.hash_buckets = scratch_arena.alloc<uint32_t>(ctx.hash_cap);
  if (ctx.hash_buckets == nullptr) {
    out_map->reset();
    return HEX_ERR_OOM;
  }
  for (uint32_t i = 0u; i < ctx.hash_cap; ++i) ctx.hash_buckets[i] = kNoVal;
  ctx.hash_buckets[static_cast<uint32_t>(SsaSolverCtx::hash_ir_type(chunk0[0])) & (ctx.hash_cap - 1u)] = 0u;
  ctx.oom = false;
  ctx.work_budget = (config != nullptr && config->work_budget > 0u)
                        ? config->work_budget
                        : kDefaultTypePropWorkBudget;
  ctx.max_iterations = (config != nullptr && config->max_iterations > 0u)
                           ? config->max_iterations
                           : kDefaultTypePropMaxIters;
  ctx.wl_cap = value_count + 1u;
  ctx.stats.value_count = value_count;

  ctx.val_names = scratch_arena.alloc<const char*>(value_count);
  ctx.val_name_lens = scratch_arena.alloc<uint32_t>(value_count);
  ctx.is_const_val = scratch_arena.alloc<uint8_t>(value_count);
  ctx.const_val = scratch_arena.alloc<int64_t>(value_count);
  ctx.worklist = scratch_arena.alloc<uint32_t>(ctx.wl_cap);
  ctx.in_worklist = scratch_arena.alloc<uint8_t>(value_count);
  ctx.use_off = scratch_arena.alloc<uint32_t>(value_count + 1u);
  ctx.inst_call_meta = scratch_arena.alloc<uint32_t>(value_count);
  uint32_t* use_deg = scratch_arena.alloc<uint32_t>(value_count);
  if (ctx.val_names == nullptr || ctx.val_name_lens == nullptr || ctx.is_const_val == nullptr ||
      ctx.const_val == nullptr || ctx.worklist == nullptr || ctx.in_worklist == nullptr ||
      ctx.use_off == nullptr || ctx.inst_call_meta == nullptr || use_deg == nullptr) {
    out_map->reset();
    return HEX_ERR_OOM;
  }

  for (uint32_t v = 0u; v < value_count; ++v) {
    ctx.val_names[v] = nullptr;
    ctx.val_name_lens[v] = 0u;
    ctx.is_const_val[v] = 0u;
    ctx.const_val[v] = 0;
    ctx.in_worklist[v] = 0u;
    ctx.inst_call_meta[v] = kNoVal;
    use_deg[v] = 0u;
  }

  // Bind explicit SSA value names.
  if (config != nullptr && config->value_names != nullptr) {
    for (uint32_t i = 0u; i < config->value_name_count; ++i) {
      const IrValueName& vn = config->value_names[i];
      if (vn.ssa_value_id >= value_count || vn.name == nullptr) continue;
      const uint32_t len = vn.name_len > 0u
                               ? vn.name_len
                               : cstr_len_bounded(vn.name, HEX_USER_CTX_IDENT_CAP);
      if (len == 0u || len >= HEX_USER_CTX_IDENT_CAP) continue;
      ctx.val_names[vn.ssa_value_id] = vn.name;
      ctx.val_name_lens[vn.ssa_value_id] = len;
    }
  }

  // Implicit names "a1".."a8" for unnamed GP entry params x0..x7.
  for (uint32_t i = 0u; i < value_count; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead != 0u || ins.op != OP_PARAM || ins.reg_class != REG_CLASS_GP || ins.block != 0u) continue;
    // #10090: BL; LDR W0,[X20,#16] uses Swift's entry self. Never
    // attach this hint to a general callee-saved X20 (migration round 5).
    if (fn.is_swift_abi && ins.imm == 20u && !ctx.val_names[i] && env.user_ctx &&
        env.user_ctx->is_arm64_receiver("swift_self", 10u)) {
      ctx.val_names[i] = "swift_self";
      ctx.val_name_lens[i] = 10u;
      continue;
    }
    if (ins.imm >= kImplicitParamRegs || ctx.val_names[i] != nullptr) continue;
    ctx.val_names[i] = kImplicitParamNames[ins.imm];
    ctx.val_name_lens[i] = 2u;
  }

  // Bind call-site metadata.
  if (config != nullptr && config->call_sites != nullptr) {
    for (uint32_t i = 0u; i < config->call_site_count; ++i) {
      const uint32_t iid = config->call_sites[i].inst_id;
      if (iid < value_count) ctx.inst_call_meta[iid] = i;
    }
  }

  // Constants and use adjacency (live insts only; PHI operands from phi_args).
  auto for_each_use = [&](uint32_t i, auto&& fnc) {
    const IrInst& ins = fn.insts[i];
    if (ins.op == OP_PHI) {
      const uint32_t off = ins.phi_off;
      const uint32_t cnt = ins.phi_cnt;
      if (off + cnt > fn.num_phi_args || off + cnt < off) return;
      for (uint32_t k = 0u; k < cnt; ++k) {
        const uint32_t iv = fn.phi_args[off + k].val;
        bool dup = false;
        for (uint32_t j = 0u; j < k; ++j) {
          if (fn.phi_args[off + j].val == iv) {
            dup = true;
            break;
          }
        }
        if (!dup && ctx.valid_val(iv)) fnc(iv);
      }
      return;
    }
    const uint32_t a0 = ins.src0;
    const uint32_t a1 = ins.src1;
    const uint32_t a2 = ins.src2;
    if (ctx.valid_val(a0)) fnc(a0);
    if (ctx.valid_val(a1) && a1 != a0) fnc(a1);
    if (ctx.valid_val(a2) && a2 != a0 && a2 != a1) fnc(a2);
    if (fn.call_args && ins.call_arg_off <= fn.num_call_args &&
        ins.call_arg_cnt <= fn.num_call_args - ins.call_arg_off) {
      for (uint32_t k = 0; k < ins.call_arg_cnt; ++k) {
        const uint32_t v = fn.call_args[ins.call_arg_off + k];
        if (ctx.valid_val(v) && v != a0 && v != a1 && v != a2) fnc(v);
      }
    }
  };

  for (uint32_t i = 0u; i < value_count; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead != 0u) continue;
    if (ins.op == OP_CONST) {
      ctx.is_const_val[i] = 1u;
      uint64_t raw = ins.imm;
      if (ins.width > 0u && ins.width < 64u) {
        const uint64_t mask = (1ULL << ins.width) - 1ULL;
        raw &= mask;
        if (ins.is_signed_hint != 0u) {
          const uint64_t sign = 1ULL << (ins.width - 1u);
          if ((raw & sign) != 0u) raw |= ~mask;
        }
      }
      ctx.const_val[i] = static_cast<int64_t>(raw);
    }
    for_each_use(i, [&](uint32_t v) { ++use_deg[v]; });
  }

  uint32_t total_uses = 0u;
  for (uint32_t v = 0u; v < value_count; ++v) {
    ctx.use_off[v] = total_uses;
    total_uses += use_deg[v];
  }
  ctx.use_off[value_count] = total_uses;
  ctx.use_ids = (total_uses > 0u) ? scratch_arena.alloc<uint32_t>(total_uses) : nullptr;
  uint32_t* cursor = scratch_arena.alloc<uint32_t>(value_count);
  if ((total_uses > 0u && ctx.use_ids == nullptr) || cursor == nullptr) {
    out_map->reset();
    return HEX_ERR_OOM;
  }
  hex::mem_copy(cursor, ctx.use_off, sizeof(uint32_t) * value_count);
  for (uint32_t i = 0u; i < value_count; ++i) {
    if (fn.insts[i].dead != 0u) continue;
    for_each_use(i, [&](uint32_t v) { ctx.use_ids[cursor[v]++] = i; });
  }
  // Degree counts are no longer needed after CSR construction. Reusing
  // their storage avoids an additional arena allocation and OOM boundary.
  ctx.wider_read_cache = use_deg;
  for (uint32_t v = 0u; v < value_count; ++v) use_deg[v] = 0u;

  // Reuse the finished CSR cursor as a width-floor table. Seed direct
  // producers, then propagate only through live GP PHI edges. The monotone
  // maximum reaches a fixed point even for loop-carried PHI cycles; no
  // recursion or additional arena allocation is needed. COPY and PARAM
  // intentionally do not create evidence (a copy can be a narrower view).
  ctx.gp_prod_width = cursor;
  for (uint32_t v = 0u; v < value_count; ++v) {
    cursor[v] = ctx.valid_val(v) ? direct_gp_prod_width(fn.insts[v]) : 0u;
  }
  for (uint32_t v = 0u; v < value_count; ++v) {
    if (!ctx.valid_val(v)) continue;
    const IrInst& phi = fn.insts[v];
    if (phi.op != OP_PHI || phi.reg_class != REG_CLASS_GP ||
        phi.phi_off > fn.num_phi_args || phi.phi_cnt > fn.num_phi_args - phi.phi_off) continue;
    for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
      const uint32_t iv = fn.phi_args[phi.phi_off + k].val;
      if (ctx.valid_val(iv) && cursor[iv] > cursor[v]) cursor[v] = cursor[iv];
    }
  }
  // REG-IV-S2-PHI-WIDTH (independent-verify FINDINGS S2): an entry X register
  // carries 64 unknown bits, but it is not a producer above. In
  //   mov w11,w2; L: mov x0,x1; mov x1,x11; mov x11,x10; ...; b.ne L; add x0,...
  // f_loop_phi_2(0x100000000, 0, 1) must return 0x100000000; the MOV W arm
  // typed the whole rotating web uint32_t and returned 0. When an instruction
  // reads a PHI value at more than 32 bits, an incoming 64-bit entry value is
  // a 64-bit floor for it. RET alone does not show the result width, so
  // PHIs that are only returned keep the narrow typing fixed by
  // test_phi_join_and_bidirectional_propagation Case A.
  // Regression: test_rotating_phi_keeps_64_bit_params.
  uint8_t* wide_demand = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, value_count > 0u ? value_count : 1u);
  if (wide_demand == nullptr) {
    out_map->reset();
    return HEX_ERR_OOM;
  }
  auto is_gp64 = [&](uint32_t v, IrOp op) {
    return ctx.valid_val(v) && fn.insts[v].op == op && fn.insts[v].reg_class == REG_CLASS_GP &&
           fn.insts[v].width == 64u;
  };
  auto strip_copy64 = [&](uint32_t v) {
    for (uint32_t hop = 0u; hop < 64u && is_gp64(v, OP_COPY); ++hop) v = fn.insts[v].src0;
    return v;
  };
  auto demand_wide = [&](uint32_t v) {
    v = strip_copy64(v);
    if (!is_gp64(v, OP_PHI) || wide_demand[v] != 0u) return;
    wide_demand[v] = 1u;
    ctx.enqueue(v);
  };
  for (uint32_t v = 0u; v < value_count; ++v) {
    if ((is_gp64(v, OP_PHI) || is_gp64(v, OP_COPY)) && ctx.inst_reads_wider(v, 32u, true)) demand_wide(v);
  }
  uint32_t demand_val = kNoVal;
  while (ctx.pop(&demand_val)) {
    const IrInst& phi = fn.insts[demand_val];
    if (phi.phi_off > fn.num_phi_args || phi.phi_cnt > fn.num_phi_args - phi.phi_off) continue;
    for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
      const uint32_t iv = strip_copy64(fn.phi_args[phi.phi_off + k].val);
      if (is_gp64(iv, OP_PARAM)) cursor[demand_val] = 64u;
      else demand_wide(iv);
    }
  }
  for (uint32_t v = 0u; v < value_count; ++v) {
    if (ctx.valid_val(v) && fn.insts[v].op == OP_PHI && fn.insts[v].reg_class == REG_CLASS_GP &&
        cursor[v] != 0u) ctx.enqueue(v);
  }
  uint32_t width_val = kNoVal;
  while (ctx.pop(&width_val)) {
    for (uint32_t j = ctx.use_off[width_val]; j < ctx.use_off[width_val + 1u]; ++j) {
      const uint32_t u = ctx.use_ids[j];
      const IrInst& phi = fn.insts[u];
      if (phi.op == OP_PHI && phi.reg_class == REG_CLASS_GP &&
          cursor[u] < cursor[width_val]) {
        cursor[u] = cursor[width_val];
        ctx.enqueue(u);
      }
    }
  }

  // Mark values carried in call snapshots or ABI argument metadata so comparison
  // signedness narrowing never truncates an implicitly live 64-bit call argument.
  ctx.has_any_call_snap =
      (fn.num_call_snaps != 0u && fn.call_snaps != nullptr) ||
      (config != nullptr && config->call_site_count != 0u && config->call_sites != nullptr);
  ctx.in_call_snap = nullptr;
  if (ctx.has_any_call_snap) {
    uint8_t* snap_mask = scratch_arena.alloc<uint8_t>(value_count);
    if (snap_mask != nullptr) {
      hex::mem_set(snap_mask, 0, value_count);
      for (uint32_t c = 0u; c < fn.num_call_snaps && fn.call_snaps != nullptr; ++c) {
        const SsaCallRegSnapshot& snap = fn.call_snaps[c];
        for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) {
          if (snap.gp[r] < value_count) snap_mask[snap.gp[r]] = 1u;
        }
        for (uint32_t r = 0u; r < kCallSnapVecRegs; ++r) {
          if (snap.vec[r] < value_count) snap_mask[snap.vec[r]] = 1u;
        }
      }
      if (config != nullptr && config->call_sites != nullptr) {
        for (uint32_t s = 0u; s < config->call_site_count; ++s) {
          const auto& m = config->call_sites[s];
          const uint32_t ac = m.arg_count < HEX_TIL1_MAX_ARITY ? m.arg_count : HEX_TIL1_MAX_ARITY;
          for (uint32_t a = 0u; a < ac; ++a) {
            if (m.arg_ssa_ids[a] < value_count) snap_mask[m.arg_ssa_ids[a]] = 1u;
            const uint32_t pc = m.arg_piece_counts[a] < kIrCallMaxPieces ? m.arg_piece_counts[a] : kIrCallMaxPieces;
            for (uint32_t p = 0u; p < pc; ++p) {
              if (m.arg_piece_ssa_ids[a][p] < value_count) snap_mask[m.arg_piece_ssa_ids[a][p]] = 1u;
            }
          }
        }
      }
      ctx.in_call_snap = snap_mask;
    }
  }

  // Precompute per-instruction terminator flag classification once in O(num_blocks)
  // so OP_FLAG_SUB signedness inference runs in O(1) inside the fixpoint loop.
  ctx.flag_term_kind = nullptr;
  if (fn.terms != nullptr && fn.num_blocks > 0u && value_count > 0u) {
    uint8_t* ftk = scratch_arena.alloc<uint8_t>(value_count);
    if (ftk != nullptr) {
      hex::mem_set(ftk, 0, value_count);
      for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
        const BlockTerm& term = fn.terms[b];
        if (term.val >= value_count) continue;
        if (term.op == TERM_COND_FLAG) {
          const uint8_t cc = term.cond & 0xFu;
          if (cc == 0xAu || cc == 0xBu || cc == 0xCu || cc == 0xDu) ftk[term.val] |= 1u;
          else if (cc == 0x2u || cc == 0x3u || cc == 0x8u || cc == 0x9u) ftk[term.val] |= 2u;
          else if (cc != 0x0u && cc != 0x1u) ftk[term.val] |= 4u;
        } else {
          ftk[term.val] |= 4u;
        }
      }
      ctx.flag_term_kind = ftk;
    }
  }

  // ==========================================================================
  // Phase 1: Deterministic seeding (same order as the Resident solver)
  // ==========================================================================

  // 1a. Named values (explicit + implicit param names) from TypeEnv.
  for (uint32_t v = 0u; v < value_count; ++v) {
    TypeSource resolved_src = TypeSource::NONE;
    if (ctx.val_names[v] == nullptr || ctx.val_name_lens[v] == 0u) {
      // REG-SSA-FP-PARAM: v7 is fa8 regardless of live GP arguments.
      // Resolve hints only. Publishing unhinted NEON inference as "fa1"
      // contaminates the next scalar function sharing this environment.
      // See test_implicit_vec_param_names / test_neon_vec128_param_and_negative_guards.
      const IrInst& ins = fn.insts[v];
      if (ins.dead || ins.op != OP_PARAM || ins.reg_class != REG_CLASS_VEC ||
          ins.block != 0u || ins.imm >= kImplicitParamRegs) continue;
      const char* name = kImplicitVecParamNames[ins.imm];
      const IrType hint = env.resolve(name, 3u, &resolved_src);
      if (resolved_src <= TypeSource::INFERRED ||
          (!is_float_like(hint) && hint.kind != TypeKind::VEC)) continue;
      ctx.val_names[v] = name;
      ctx.val_name_lens[v] = 3u;
      if (ctx.constrain(v, hint, resolved_src)) ++ctx.stats.seeds_applied;
      continue;
    }
    const IrType resolved_ty = env.resolve(ctx.val_names[v], ctx.val_name_lens[v], &resolved_src);
    if (!resolved_ty.is_unknown() && resolved_src != TypeSource::NONE) {
      if (ctx.constrain(v, resolved_ty, resolved_src)) ++ctx.stats.seeds_applied;
    }
  }

  // 1b. TypeEnv bindings that reference an SSA value id directly.
  for (uint32_t bi = 0u; bi < env.binding_count; ++bi) {
    const TypeBinding& b = env.bindings[bi];
    if (b.var_id != kTypeEnvNoVarId && b.var_id < value_count) {
      if (ctx.constrain(b.var_id, b.type, b.source)) ++ctx.stats.seeds_applied;
    }
  }

  // 1c. Calls from mounted TIL prototypes (safe degradation if unmounted).
  // R1-D-005: use the target's ABI when classified call-site data is absent.
  // E.g. (uint64_t, __int128, int*) uses x1/x2 and x3 on Apple ARM64,
  // not x2/x3 and x4 as under AAPCS64 (test_ir_ssa_types_native.cpp).
  const auto fallback_abi = config != nullptr ? config->abi_variant : hex::abi::Arm64AbiVariant::AAPCS64;
  for (uint32_t i = 0u; i < value_count; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.dead != 0u) continue;
    if (ins.op != OP_CALL && ins.op != OP_TAILCALL && ins.op != OP_ICALL) continue;

    const char* callee = nullptr;
    uint32_t callee_len = 0u;
    const IrCallSiteMeta* meta = nullptr;
    if (ctx.inst_call_meta[i] != kNoVal && config != nullptr && config->call_sites != nullptr) {
      meta = &config->call_sites[ctx.inst_call_meta[i]];
      if (meta->callee_name != nullptr) {
        callee = meta->callee_name;
        callee_len = meta->callee_name_len > 0u
                         ? meta->callee_name_len
                         : cstr_len_bounded(meta->callee_name, HEX_USER_CTX_CALL_SYMBOL_CAP);
      }
    }
    const bool direct = ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u);
    if ((callee == nullptr || callee_len == 0u) && direct && env.user_ctx != nullptr &&
        ins.imm != 0ULL) {
      const char* uname = env.user_ctx->lookup_name(ins.imm);
      if (uname != nullptr) {
        callee = uname;
        callee_len = cstr_len_bounded(uname, HEX_USER_CTX_CALL_SYMBOL_CAP);
      }
    }
    if (callee == nullptr || callee_len == 0u) continue;
    if (!env.has_til()) {
      ++ctx.stats.til_calls_unmounted;
      continue;
    }

    HexTilSigRecord64 sig = {};
    IrType ret_ty = IrType::unknown();
    if (!env.resolve_call_symbol(callee, callee_len, &sig, &ret_ty)) continue;
    ++ctx.stats.til_calls_resolved;

    // Seed return value using ABI classification (never apply FP/HFA/SRET to x0).
    if (ins.op != OP_TAILCALL) {
      if (meta != nullptr && meta->has_abi_ret != 0u) {
        const IrCallRetKind rk = static_cast<IrCallRetKind>(meta->ret_kind);
        if (rk == IrCallRetKind::SRET_X8) {
          if (ctx.valid_val(meta->sret_value_id)) {
            const IrType sret_ptr = IrType::ptr(
                1u, ret_ty.name_len > 0u ? ret_ty.name : nullptr, ret_ty.name_len, ret_ty.til_tid);
            if (ctx.constrain(meta->sret_value_id, sret_ptr, TypeSource::TIL)) {
              ++ctx.stats.seeds_applied;
            }
          }
        } else if (!ret_ty.is_unknown()) {
          if (rk == IrCallRetKind::GPR1 || rk == IrCallRetKind::FP_SCALAR) {
            if (meta->ret_value_count > 0u && ctx.valid_val(meta->ret_value_ids[0])) {
              if (ctx.constrain(meta->ret_value_ids[0], ret_ty, TypeSource::TIL)) {
                ++ctx.stats.seeds_applied;
              }
            }
          } else if (rk == IrCallRetKind::HFA_HVA) {
            IrType elem_ty = IrType::unknown();
            if (is_float_like(ret_ty) || ret_ty.kind == TypeKind::VEC) {
              elem_ty = ret_ty;
            } else if (ret_ty.kind == TypeKind::STRUCT_OFFSET && meta->ret_value_count > 0u) {
              if (ret_ty.til_tid != TIL_TYPE_UNKNOWN && !env.til_view.is_empty()) {
                HexTypeRecord rec{};
                if (env.til_view.lookup_type(ret_ty.til_tid, &rec) &&
                    rec.pointee_tid != TIL_TYPE_UNKNOWN) {
                  elem_ty = from_hex_type_id(
                      hex_type_make(rec.pointee_tid, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u),
                      env.til_view);
                }
              }
              if (elem_ty.is_unknown() && ret_ty.bit_width > 0u) {
                const uint32_t elem_bits = ret_ty.bit_width / meta->ret_value_count;
                // 64-bit HFA/HVA without pointee_tid is ambiguous between double and 64-bit vector;
                // leave it unknown rather than mis-typing an HVA vector return as scalar double.
                if (elem_bits == 16u || elem_bits == 32u) elem_ty = IrType::float32(static_cast<uint16_t>(elem_bits));
                else if (elem_bits == 128u) elem_ty = IrType::vec(128u);
              }
            }
            if (is_float_like(elem_ty) || elem_ty.kind == TypeKind::VEC) {
              const uint32_t rcnt = meta->ret_value_count < kIrCallMaxPieces
                                        ? meta->ret_value_count
                                        : kIrCallMaxPieces;
              for (uint32_t p = 0u; p < rcnt; ++p) {
                if (ctx.valid_val(meta->ret_value_ids[p]) &&
                    ctx.constrain(meta->ret_value_ids[p], elem_ty, TypeSource::TIL)) {
                  ++ctx.stats.seeds_applied;
                }
              }
            }
          } else if (rk == IrCallRetKind::GPR2) {
            if ((ret_ty.kind == TypeKind::INT_N || ret_ty.kind == TypeKind::UINT_N) &&
                ret_ty.bit_width == 128u) {
              const uint32_t rcnt = meta->ret_value_count < 2u ? meta->ret_value_count : 2u;
              for (uint32_t p = 0u; p < rcnt; ++p) {
                const IrType half_ty = (p == 1u && ret_ty.kind == TypeKind::INT_N)
                                           ? IrType::int_n(64u)
                                           : IrType::uint_n(64u);
                if (ctx.valid_val(meta->ret_value_ids[p]) &&
                    ctx.constrain(meta->ret_value_ids[p], half_ty, TypeSource::TIL)) {
                  ++ctx.stats.seeds_applied;
                }
              }
            }
          }
        }
      } else if (!ret_ty.is_unknown()) {
        hex::abi::CallPrototype ret_proto{};
        ret_proto.has_return = true;
        ret_proto.ret = til_type_to_abi_desc(sig.ret_hex_type, ret_ty);
        hex::abi::ClassifiedReturn cls_ret{};
        hex::abi::classify_call_return(fallback_abi, ret_proto, cls_ret);
        if (cls_ret.indirect || cls_ret.hidden_result_ptr_reg == 8u) {
          const SsaCallRegSnapshot* snap = find_call_snap(fn, i);
          const uint32_t x8_val =
              snap_reg_val(snap, hex::abi::RegRef{hex::abi::RegBank::GP, 8u});
          if (ctx.valid_val(x8_val)) {
            const IrType sret_ptr = IrType::ptr(
                1u, ret_ty.name_len > 0u ? ret_ty.name : nullptr, ret_ty.name_len, ret_ty.til_tid);
            if (ctx.constrain(x8_val, sret_ptr, TypeSource::TIL)) ++ctx.stats.seeds_applied;
          }
        } else if (!cls_ret.is_void && !cls_ret.partial) {
          if (cls_ret.reg_count == 1u) {
            const uint32_t rv = find_call_ret_val(fn, i, cls_ret.regs[0]);
            if (ctx.valid_val(rv) && ctx.constrain(rv, ret_ty, TypeSource::TIL)) {
              ++ctx.stats.seeds_applied;
            }
          } else if (cls_ret.abi_class == hex::abi::AbiClass::HFA ||
                     cls_ret.abi_class == hex::abi::AbiClass::HVA) {
            if (is_float_like(ret_ty) || ret_ty.kind == TypeKind::VEC) {
              for (uint32_t p = 0u; p < cls_ret.reg_count && p < hex::abi::kMaxClassifierPieces;
                   ++p) {
                const uint32_t rv = find_call_ret_val(fn, i, cls_ret.regs[p]);
                if (ctx.valid_val(rv) && ctx.constrain(rv, ret_ty, TypeSource::TIL)) {
                  ++ctx.stats.seeds_applied;
                }
              }
            }
          } else if (cls_ret.reg_count == 2u && cls_ret.regs[0].bank == hex::abi::RegBank::GP &&
                     cls_ret.regs[1].bank == hex::abi::RegBank::GP) {
            if ((ret_ty.kind == TypeKind::INT_N || ret_ty.kind == TypeKind::UINT_N) &&
                ret_ty.bit_width == 128u) {
              for (uint32_t p = 0u; p < 2u; ++p) {
                const uint32_t rv = find_call_ret_val(fn, i, cls_ret.regs[p]);
                const IrType half_ty = (p == 1u && ret_ty.kind == TypeKind::INT_N)
                                           ? IrType::int_n(64u)
                                           : IrType::uint_n(64u);
                if (ctx.valid_val(rv) && ctx.constrain(rv, half_ty, TypeSource::TIL)) {
                  ++ctx.stats.seeds_applied;
                }
              }
            }
          }
        }
      }
    }

    // Seed argument values using ABI-classified register bindings.
    const uint32_t arity =
        (sig.arity < HEX_TIL1_MAX_ARITY) ? static_cast<uint32_t>(sig.arity) : HEX_TIL1_MAX_ARITY;
    if (meta != nullptr && (meta->arg_count > 0u || meta->has_abi_args != 0u)) {
      const uint32_t arg_cnt =
          meta->arg_count < HEX_TIL1_MAX_ARITY ? meta->arg_count : HEX_TIL1_MAX_ARITY;
      const uint32_t param_limit = (arity < arg_cnt) ? arity : arg_cnt;
      for (uint32_t k = 0u; k < param_limit; ++k) {
        const HexTypeId param_hid = sig.param_hex_types[k];
        if (param_hid == 0u || hex_type_is_none(param_hid) != 0u) continue;
        const IrType pty = from_hex_type_id(param_hid, env.til_view);
        if (pty.is_unknown()) continue;
        const uint32_t pc = meta->arg_piece_counts[k] < kIrCallMaxPieces
                                ? meta->arg_piece_counts[k]
                                : kIrCallMaxPieces;
        if (pc > 1u) {
          if ((pty.kind == TypeKind::INT_N || pty.kind == TypeKind::UINT_N) &&
              pty.bit_width == 128u && pc == 2u) {
            for (uint32_t p = 0u; p < 2u; ++p) {
              const IrType half_ty = (p == 1u && pty.kind == TypeKind::INT_N)
                                         ? IrType::int_n(64u)
                                         : IrType::uint_n(64u);
              if (ctx.valid_val(meta->arg_piece_ssa_ids[k][p]) &&
                  ctx.constrain(meta->arg_piece_ssa_ids[k][p], half_ty, TypeSource::TIL)) {
                ++ctx.stats.seeds_applied;
              }
            }
          } else if (is_float_like(pty) || pty.kind == TypeKind::VEC) {
            for (uint32_t p = 0u; p < pc; ++p) {
              if (ctx.valid_val(meta->arg_piece_ssa_ids[k][p]) &&
                  ctx.constrain(meta->arg_piece_ssa_ids[k][p], pty, TypeSource::TIL)) {
                ++ctx.stats.seeds_applied;
              }
            }
          } else if (ctx.valid_val(meta->arg_ssa_ids[k])) {
            if (ctx.constrain(meta->arg_ssa_ids[k], pty, TypeSource::TIL)) {
              ++ctx.stats.seeds_applied;
            }
          }
        } else if (ctx.valid_val(meta->arg_ssa_ids[k])) {
          if (ctx.constrain(meta->arg_ssa_ids[k], pty, TypeSource::TIL)) {
            ++ctx.stats.seeds_applied;
          }
        }
      }
    } else if (arity > 0u) {
      hex::abi::TypeDesc arg_descs[HEX_TIL1_MAX_ARITY]{};
      IrType param_types[HEX_TIL1_MAX_ARITY]{};
      for (uint32_t k = 0u; k < arity; ++k) {
        const HexTypeId param_hid = sig.param_hex_types[k];
        param_types[k] = (param_hid != 0u && hex_type_is_none(param_hid) == 0u)
                             ? from_hex_type_id(param_hid, env.til_view)
                             : IrType::unknown();
        arg_descs[k] = til_type_to_abi_desc(param_hid, param_types[k]);
      }
      hex::abi::CallPrototype arg_proto{};
      arg_proto.has_args = true;
      arg_proto.arg_count = arity;
      arg_proto.fixed_param_count = static_cast<int32_t>(arity);
      arg_proto.args = arg_descs;

      hex::abi::ClassifiedCallArgs cls_args{};
      hex::abi::classify_arguments(fallback_abi, arg_proto, cls_args);

      const SsaCallRegSnapshot* snap = find_call_snap(fn, i);
      for (uint32_t a = 0u; a < cls_args.arg_count; ++a) {
        const hex::abi::ClassifiedArg& ca = cls_args.args[a];
        if (ca.index < 0 || static_cast<uint32_t>(ca.index) >= arity) continue;
        if (ca.location == hex::abi::ArgLocation::UNKNOWN ||
            ca.location == hex::abi::ArgLocation::UNSUPPORTED || ca.partial) {
          break;  // Fail closed: cannot reliably map subsequent register slots.
        }
        const IrType& pty = param_types[ca.index];
        if (!pty.is_unknown() &&
            (ca.location == hex::abi::ArgLocation::REGISTER ||
             ca.location == hex::abi::ArgLocation::REGISTERS)) {
          if (ca.reg_count == 1u) {
            uint32_t val_id = snap_reg_val(snap, ca.regs[0]);
            if (val_id == kNoVal && snap == nullptr && ca.regs[0].bank == hex::abi::RegBank::GP) {
              val_id = inline_gp_arg(ins, ca.regs[0].index);
            }
            if (ctx.valid_val(val_id) && ctx.constrain(val_id, pty, TypeSource::TIL)) {
              ++ctx.stats.seeds_applied;
            }
          } else if (ca.reg_count == 2u && ca.regs[0].bank == hex::abi::RegBank::GP &&
                     ca.regs[1].bank == hex::abi::RegBank::GP &&
                     (pty.kind == TypeKind::INT_N || pty.kind == TypeKind::UINT_N) &&
                     pty.bit_width == 128u) {
            for (uint32_t p = 0u; p < 2u; ++p) {
              const uint32_t val_id = snap_reg_val(snap, ca.regs[p]);
              const IrType half_ty = (p == 1u && pty.kind == TypeKind::INT_N)
                                         ? IrType::int_n(64u)
                                         : IrType::uint_n(64u);
              if (ctx.valid_val(val_id) && ctx.constrain(val_id, half_ty, TypeSource::TIL)) {
                ++ctx.stats.seeds_applied;
              }
            }
          } else if (ca.abi_class == hex::abi::AbiClass::HFA ||
                     ca.abi_class == hex::abi::AbiClass::HVA) {
            IrType elem_ty = pty;
            if (!is_float_like(elem_ty) && elem_ty.kind != TypeKind::VEC) {
              if (ca.abi_class == hex::abi::AbiClass::HFA) {
                elem_ty = (ca.element_bits == 32u) ? IrType::float32(32u) : IrType::float64();
              } else {
                elem_ty = IrType::vec(ca.element_bits > 0u ? static_cast<uint16_t>(ca.element_bits) : 128u);
              }
            }
            for (uint32_t p = 0u; p < ca.reg_count && p < hex::abi::kMaxClassifierPieces; ++p) {
              const uint32_t val_id = snap_reg_val(snap, ca.regs[p]);
              if (ctx.valid_val(val_id) && ctx.constrain(val_id, elem_ty, TypeSource::TIL)) {
                ++ctx.stats.seeds_applied;
              }
            }
          }
        }
      }
    }
  }

  // 1d. TERM_RET value (x0) from user_context return type / ABI return hint.
  //     FP / vector returns live in v0, not x0, so they are not applied here.
  if (fn.terms != nullptr) {
    IrType user_rty = IrType::unknown();
    if (env.user_ctx != nullptr && env.user_ctx->has_ret_type()) {
      user_rty = parse_c_type(env.user_ctx->ret_type, env.user_ctx->ret_type_len);
    }
    IrType abi_rty = IrType::unknown();
    for (uint32_t h = 0u; h < env.abi_hint_count; ++h) {
      if (env.abi_hints[h].is_return != 0u && !env.abi_hints[h].type.is_unknown()) {
        abi_rty = env.abi_hints[h].type;
        break;
      }
    }
    // A deferred FP return can contain the unchanged input v0, but a live
    // v0 used only by side effects must not inherit the declared result type.
    // Establish actual return reachability before seeding the input.
    if (fn.ret_is_fp && fn.ret_width == 0u) {
      auto scalar_fp = [](const IrType& ty) -> bool {
        return ty.ptr_depth == 0u &&
            ((ty.kind == TypeKind::FLOAT && ty.bit_width == 32u) ||
             (ty.kind == TypeKind::DOUBLE && ty.bit_width == 64u));
      };
      const bool use_user = scalar_fp(user_rty);
      const bool use_abi = user_rty.is_unknown() && scalar_fp(abi_rty);
      if (use_user || use_abi) {
        for (uint32_t i = 0u; i < value_count; ++i) {
          const IrInst& param = fn.insts[i];
          if (param.dead || param.op != OP_PARAM || param.reg_class != REG_CLASS_VEC ||
              param.imm != 0ULL || !ctx.valid_val(i) || !ctx.type_at(i).is_unknown()) continue;
          bool returns_param = false;
          for (uint32_t b = 0u; b < fn.num_blocks && !returns_param; ++b) {
            if (!fn.cfg.reachable_mask[b] || fn.terms[b].op != TERM_RET) continue;
            uint32_t defs[128] = {fn.terms[b].val};
            uint32_t count = 1u;
            bool valid = true;
            bool found = false;
            for (uint32_t j = 0u; j < count && valid; ++j) {
              const uint32_t id = defs[j];
              if (id >= value_count) { valid = false; break; }
              if (id == i) { found = true; continue; }
              const IrInst& def = fn.insts[id];
              if (def.op != OP_COPY && def.op != OP_PHI) continue;
              if (def.op == OP_PHI &&
                  (def.phi_off > fn.num_phi_args ||
                   def.phi_cnt > fn.num_phi_args - def.phi_off)) {
                valid = false;
                break;
              }
              const uint32_t n = def.op == OP_PHI ? def.phi_cnt : 1u;
              for (uint32_t k = 0u; k < n; ++k) {
                const uint32_t incoming = def.op == OP_PHI
                    ? fn.phi_args[def.phi_off + k].val : def.src0;
                uint32_t seen = 0u;
                while (seen < count && defs[seen] != incoming) ++seen;
                if (seen != count) continue;
                if (count == sizeof(defs) / sizeof(defs[0])) { valid = false; break; }
                defs[count++] = incoming;
              }
            }
            returns_param = valid && found;
          }
          if (!returns_param) continue;
          if (ctx.constrain(i, use_user ? user_rty : abi_rty,
                            use_user ? TypeSource::USER_CONTEXT : TypeSource::ABI)) {
            ++ctx.stats.seeds_applied;
          }
        }
      }
    }
    const bool user_ok = !user_rty.is_unknown() && !is_float_like(user_rty) &&
                         user_rty.kind != TypeKind::VEC;
    const bool abi_ok = !abi_rty.is_unknown() && !is_float_like(abi_rty) &&
                        abi_rty.kind != TypeKind::VEC;
    for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
      if (fn.terms[b].op != TERM_RET) continue;
      const uint32_t rv = fn.terms[b].val;
      if (!ctx.valid_val(rv)) continue;
      if (user_ok && ctx.constrain(rv, user_rty, TypeSource::USER_CONTEXT)) ++ctx.stats.seeds_applied;
      if (abi_ok && ctx.constrain(rv, abi_rty, TypeSource::ABI)) ++ctx.stats.seeds_applied;
    }
  }

  // ==========================================================================
  // Phase 2: Initial structural pass + deterministic FIFO fixed point
  // ==========================================================================

  ctx.seed_entry_spill_signs();

  // As in the Resident solver, structural constraints of all non-PHI insts are
  // generated before PHIs are joined (SSA PHIs have the lowest inst ids).
  bool budget_hit = false;
  ctx.stats.iterations = 1u;
  for (uint32_t pass = 0u; pass < 2u && !budget_hit; ++pass) {
    for (uint32_t i = 0u; i < value_count; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead != 0u || (ins.op == OP_PHI) != (pass == 1u)) continue;
      if (ctx.stats.work_steps >= ctx.work_budget) {
        budget_hit = true;
        break;
      }
      ++ctx.stats.work_steps;
      ctx.propagate_inst(i);
    }
  }

  while (!budget_hit && ctx.wl_head != ctx.wl_tail) {
    if (ctx.stats.iterations >= ctx.max_iterations) {
      budget_hit = true;
      break;
    }
    ++ctx.stats.iterations;

    const uint32_t wave_size = (ctx.wl_tail >= ctx.wl_head)
                                   ? (ctx.wl_tail - ctx.wl_head)
                                   : (ctx.wl_cap - ctx.wl_head + ctx.wl_tail);
    for (uint32_t w = 0u; w < wave_size; ++w) {
      uint32_t v = kNoVal;
      if (!ctx.pop(&v)) break;
      if (ctx.stats.work_steps >= ctx.work_budget) {
        budget_hit = true;
        break;
      }
      ++ctx.stats.work_steps;

      ctx.propagate_inst(v);  // defining inst (backward)
      const uint32_t u_beg = ctx.use_off[v];
      const uint32_t u_end = ctx.use_off[v + 1u];
      for (uint32_t u = u_beg; u < u_end; ++u) {
        ctx.propagate_inst(ctx.use_ids[u]);  // users (forward)
      }
    }
  }

  if (ctx.oom) {
    out_map->reset();
    return HEX_ERR_OOM;
  }

  // ==========================================================================
  // Phase 2b: Uniform pointee type inference on pointer webs (T* / void**)
  // ==========================================================================
  // When every dereference reachable from an unnamed inferred pointer equivalence
  // class agrees on one storage type T and every byte offset/step
  // is a multiple of sizeof(T), refine unnamed void* members to T* / void**.
  // Heterogeneous webs (structs/unions) stay void* for downstream struct recovery.
  if (!budget_hit && value_count > 0u) {
    const size_t pt_mark = scratch_arena.used();
    uint32_t* uf_parent = scratch_arena.alloc<uint32_t>(value_count);
    uint8_t* web_elem = scratch_arena.alloc<uint8_t>(value_count);
    uint8_t* web_inelig = scratch_arena.alloc<uint8_t>(value_count);
    uint64_t* web_gcd = scratch_arena.alloc<uint64_t>(value_count);
    if (uf_parent && web_elem && web_inelig && web_gcd) {
      enum ElemKind : uint8_t {
        EK_NONE = 0u,
        EK_U8, EK_I8, EK_U16, EK_I16, EK_U32, EK_I32, EK_U64, EK_I64,
        EK_F32, EK_F64, EK_VOID_PTR
      };
      constexpr auto elem_bytes = [](uint8_t ek) -> uint64_t {
        switch (ek) {
          case EK_U8: case EK_I8: return 1ULL;
          case EK_U16: case EK_I16: return 2ULL;
          case EK_U32: case EK_I32: case EK_F32: return 4ULL;
          case EK_U64: case EK_I64: case EK_F64: case EK_VOID_PTR: return 8ULL;
          default: return 0ULL;
        }
      };
      // REG-SSA-MIXED-SIGN (test_mixed_integer_pointees): LDR W and
      // LDRSW can share uint32_t storage, but -1 loaded with LDRSW must
      // still extend to UINT64_MAX. Refine only the pointer, never the
      // load type or flags. The backend keeps its signed access cast.
      constexpr auto merge_elem = [](uint8_t a, uint8_t b) -> uint8_t {
        if (a == EK_NONE) return b;
        if (b == EK_NONE || a == b) return a;
        const uint8_t lo = a < b ? a : b;
        const uint8_t hi = a < b ? b : a;
        if ((lo == EK_U8 && hi == EK_I8) || (lo == EK_U16 && hi == EK_I16) ||
            (lo == EK_U32 && hi == EK_I32) || (lo == EK_U64 && hi == EK_I64)) return lo;
        return EK_NONE;
      };
      // Exhaust the complete nonempty domain. Only equally wide integer
      // pairs may coalesce distinct types, in either order.
      static_assert([=]() {
        for (uint8_t a = EK_U8; a <= EK_VOID_PTR; ++a) {
          for (uint8_t b = EK_U8; b <= EK_VOID_PTR; ++b) {
            const uint8_t m = merge_elem(a, b);
            if (a == b) {
              if (m != a) return false;
            } else if (a <= EK_I64 && b <= EK_I64 && elem_bytes(a) == elem_bytes(b)) {
              if (elem_bytes(m) != elem_bytes(a) ||
                  (m != EK_U8 && m != EK_U16 && m != EK_U32 && m != EK_U64)) return false;
            } else if (m != EK_NONE) return false;
          }
        }
        return true;
      }());
      auto record_elem = [&](uint32_t root, uint8_t elem) {
        if (elem == EK_NONE) return;
        web_elem[root] = merge_elem(web_elem[root], elem);
        if (web_elem[root] == EK_NONE) web_inelig[root] = 1u;
      };
      auto gcd_u64 = [](uint64_t a, uint64_t b) -> uint64_t {
        while (b != 0ULL) {
          const uint64_t t = a % b;
          a = b;
          b = t;
        }
        return a;
      };
      auto abs_i64 = [](int64_t v) -> uint64_t {
        if (v >= 0) return static_cast<uint64_t>(v);
        return static_cast<uint64_t>(-(v + 1)) + 1ULL;
      };
      auto uf_find = [&](uint32_t x) -> uint32_t {
        uint32_t r = x;
        while (uf_parent[r] != r) r = uf_parent[r];
        while (uf_parent[x] != r) {
          const uint32_t p = uf_parent[x];
          uf_parent[x] = r;
          x = p;
        }
        return r;
      };
      auto uf_union = [&](uint32_t a, uint32_t b) {
        if (a >= value_count || b >= value_count) return;
        const uint32_t ra = uf_find(a);
        const uint32_t rb = uf_find(b);
        if (ra == rb) return;
        const uint32_t keep = (ra < rb) ? ra : rb;
        const uint32_t drop = (ra < rb) ? rb : ra;
        uf_parent[drop] = keep;
        web_inelig[keep] = (web_inelig[keep] | web_inelig[drop]);
        web_gcd[keep] = gcd_u64(web_gcd[keep], web_gcd[drop]);
        record_elem(keep, web_elem[drop]);
      };
      auto is_refinable_ptr = [&](uint32_t v) -> bool {
        if (!ctx.valid_val(v)) return false;
        const IrType& t = ctx.type_at(v);
        if (sources[v] != TypeSource::INFERRED) return false;
        if (t.name_len != 0u || t.til_tid != TIL_TYPE_UNKNOWN) return false;
        if (t.kind == TypeKind::PTR && t.ptr_depth == 1u) return true;
        if (t.kind == TypeKind::STRUCT_OFFSET && t.bit_width == 0u) return true;
        return false;
      };

      for (uint32_t v = 0u; v < value_count; ++v) {
        uf_parent[v] = v;
        web_elem[v] = EK_NONE;
        web_gcd[v] = 0ULL;
        uint8_t inelig = 0u;
        if (ctx.valid_val(v)) {
          const IrInst& ins = fn.insts[v];
          const IrType& t = ctx.type_at(v);
          if (sources[v] > TypeSource::INFERRED) inelig = 1u;
          if (t.name_len != 0u || t.til_tid != TIL_TYPE_UNKNOWN) inelig = 1u;
          if (t.kind == TypeKind::PTR && t.ptr_depth > 1u) inelig = 1u;
          if (t.kind == TypeKind::STRUCT_OFFSET && t.bit_width != 0u) inelig = 1u;
          if (t.kind == TypeKind::FUNC) inelig = 1u;
          if (ins.op == OP_PARAM && ins.slot == kSlotSP) inelig = 1u;
          if (ins.op == OP_ADDR_GLOBAL || ins.op == OP_CONST) inelig = 1u;
        }
        web_inelig[v] = inelig;
      }

      // Connect pointer-equivalent values through COPY, PHI, SELECT, and pointer ADD/SUB.
      // REG-SSA-MEM-PHI: even a seeded memory token is not an alias of
      // the incoming call results (test_memory_phi_is_not_a_value_join).
      for (uint32_t v = 0u; v < value_count; ++v) {
        if (!ctx.valid_val(v)) continue;
        const IrInst& ins = fn.insts[v];
        if (!is_pointer_like(ctx.type_at(v))) continue;

        if (ins.op == OP_COPY && ctx.valid_val(ins.src0) && is_pointer_like(ctx.type_at(ins.src0))) {
          uf_union(v, ins.src0);
        } else if (ins.op == OP_PHI && ins.reg_class != REG_CLASS_MEM &&
                   ins.phi_off <= fn.num_phi_args && ins.phi_cnt <= fn.num_phi_args - ins.phi_off) {
          bool all_ptr_or_const = true;
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
            const uint32_t iv = fn.phi_args[ins.phi_off + k].val;
            if (!ctx.valid_val(iv) || iv == v || ctx.is_const(iv)) continue;
            if (!is_pointer_like(ctx.type_at(iv)) && !ctx.type_at(iv).is_unknown()) {
              all_ptr_or_const = false;
              break;
            }
          }
          if (all_ptr_or_const) {
            for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
              const uint32_t iv = fn.phi_args[ins.phi_off + k].val;
              if (ctx.valid_val(iv) && iv != v && is_pointer_like(ctx.type_at(iv))) {
                uf_union(v, iv);
              }
            }
          } else {
            web_inelig[uf_find(v)] = 1u;
          }
        } else if (ins.op == OP_SELECT) {
          auto handle_arm = [&](uint32_t arm) {
            if (!ctx.valid_val(arm) || ctx.is_const(arm)) return;
            if (is_pointer_like(ctx.type_at(arm))) uf_union(v, arm);
            else if (!ctx.type_at(arm).is_unknown()) web_inelig[uf_find(v)] = 1u;
          };
          handle_arm(ins.src1);
          handle_arm(ins.src2);
        } else if (ins.op == OP_ADD || ins.op == OP_SUB) {
          const bool p0 = ctx.valid_val(ins.src0) && is_pointer_like(ctx.type_at(ins.src0));
          const bool p1 = (ins.op == OP_ADD) && ctx.valid_val(ins.src1) && is_pointer_like(ctx.type_at(ins.src1));
          uint32_t base = kNoVal;
          uint32_t off_v = kNoVal;
          if (p0 && !p1) { base = ins.src0; off_v = ins.src1; }
          else if (p1 && !p0) { base = ins.src1; off_v = ins.src0; }
          if (base != kNoVal) {
            uf_union(v, base);
            const uint32_t r = uf_find(v);
            if (ctx.is_const(off_v)) {
              web_gcd[r] = gcd_u64(web_gcd[r], abs_i64(ctx.const_val[off_v]));
            } else if (ctx.valid_val(off_v)) {
              const IrInst& oi = fn.insts[off_v];
              uint64_t stride = 1ULL;
              if (oi.op == OP_SHL && ctx.is_const(oi.src1)) {
                const int64_t sh = ctx.const_val[oi.src1];
                if (sh >= 1 && sh <= 3) stride = 1ULL << static_cast<uint64_t>(sh);
              } else if (oi.op == OP_MUL) {
                if (ctx.is_const(oi.src1) && ctx.const_val[oi.src1] > 0) {
                  stride = static_cast<uint64_t>(ctx.const_val[oi.src1]);
                } else if (ctx.is_const(oi.src0) && ctx.const_val[oi.src0] > 0) {
                  stride = static_cast<uint64_t>(ctx.const_val[oi.src0]);
                }
              }
              web_gcd[r] = gcd_u64(web_gcd[r], stride);
            }
          }
        }
      }

      // Profile every memory and atomic access on each pointer web.
      for (uint32_t i = 0u; i < value_count; ++i) {
        if (!ctx.valid_val(i)) continue;
        const IrInst& ins = fn.insts[i];
        if (ins.op == OP_ATOMIC_LOAD || ins.op == OP_ATOMIC_STORE ||
            ins.op == OP_ATOMIC_RMW || ins.op == OP_ATOMIC_CAS) {
          uint32_t base = kNoVal;
          int64_t off = 0;
          ctx.decompose_addr(ins.src0, &base, &off);
          if (ctx.valid_val(base)) web_inelig[uf_find(base)] = 1u;
          continue;
        }
        if (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) {
          if (ctx.valid_val(ins.src0)) web_inelig[uf_find(ins.src0)] = 1u;
          continue;
        }
        // NEON structure/lane loads and stores (LD1R, LD1/ST1 lane, structure
        // register stores, whole-register 0xFD/0xFE) carry their address in
        // src0 but do not say whether the lane is an integer or a float.
        // PR #10061 review 4905572464: `ldr w1,[x0]; st1 {v0.b}[0],[x0]`
        // was typed `uint32_t* a1` because these accesses were skipped, so
        // a web touched by one is left untyped instead of guessed.
        if (ins.op == OP_NEON_INTRINSIC &&
            (ins.subop == 0xFDu || ins.subop == 0xFEu ||
             ins.subop == IR_NEON_LD1R || ins.subop == IR_NEON_LD_LANE ||
             ins.subop == IR_NEON_LD_STRUCT_LANE || ins.subop == IR_NEON_ST_LANE ||
             ins.subop == IR_NEON_ST_STRUCT_REG)) {
          uint32_t base = kNoVal;
          int64_t off = 0;
          ctx.decompose_addr(ins.src0, &base, &off);
          if (ctx.valid_val(base)) web_inelig[uf_find(base)] = 1u;
          continue;
        }
        if (ins.op != OP_MEM_LOAD && ins.op != OP_LOAD && ins.op != OP_MEM_STORE) continue;
        uint32_t base = kNoVal;
        int64_t off = 0;
        ctx.decompose_addr(ins.src0, &base, &off);
        if (!ctx.valid_val(base)) continue;
        const uint32_t r = uf_find(base);
        web_gcd[r] = gcd_u64(web_gcd[r], abs_i64(off));

        const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes
                                            : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
        const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
        bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) ||
                     ((ins.op != OP_MEM_STORE) && ins.reg_class == REG_CLASS_VEC);
        if (ins.op == OP_MEM_STORE && is_fp && ctx.valid_val(ins.src1)) {
          const IrInst& sv = fn.insts[ins.src1];
          const IrType& st = ctx.type_at(ins.src1);
          if (sv.op == OP_CONST || sv.op == OP_NEON_INTRINSIC || is_scalar_int(st)) {
            is_fp = false;
          }
        }
        uint8_t ek = EK_NONE;
        if (bytes == 16u || bytes == 0u) {
          web_inelig[r] = 1u;
          continue;
        }
        if (is_fp) {
          if (bytes == 4u) ek = EK_F32;
          else if (bytes == 8u) ek = EK_F64;
          else { web_inelig[r] = 1u; continue; }
        } else if (bytes == 8u) {
          const uint32_t val_id = (ins.op == OP_MEM_STORE) ? ins.src1 : i;
          const IrType& vt = ctx.valid_val(val_id) ? ctx.type_at(val_id) : IrType::unknown();
          // PR #10061 review 4905572467: a STRUCT_OFFSET field address
          // (`a2 + 8`) stored through the web makes the element a pointer
          // (`void**`), not `uint64_t`. The kind alone does not say whether
          // the value is an address: field addresses carry the field width
          // (review 4905940843), and a loaded field whose type text did not
          // parse is also a STRUCT_OFFSET with offset and width (review
          // 4905965126). So it counts as an address only when it is the
          // struct pointer itself (offset 0, no width) or is produced by
          // address arithmetic; a by-value aggregate or a loaded field value
          // stays an integer element of its width.
          //
          // Review 4905999648: a SELECT or PHI of field addresses is itself an
          // address, so merges are followed; every input must be an address
          // (a pointer, the struct pointer itself, or address arithmetic).
          // Bounded worklist: unresolved or over-budget inputs make the value
          // an integer, which is the pre-existing classification.
          bool so_address = false;
          if (vt.kind == TypeKind::STRUCT_OFFSET) {
            constexpr uint32_t kAddrWork = 16u;
            uint32_t work[kAddrWork];
            uint32_t work_n = 0u;
            uint32_t budget = 32u;
            bool all_addr = true;
            work[work_n++] = val_id;
            while (work_n > 0u && all_addr) {
              const uint32_t d = work[--work_n];
              if (budget == 0u || !ctx.valid_val(d)) { all_addr = false; break; }
              --budget;
              const IrType& dt = ctx.type_at(d);
              const IrInst& di = fn.insts[d];
              if (dt.kind == TypeKind::PTR) continue;
              // Review 4906646416: arithmetic is classified by its operands
              // before the struct-pointer shape check, because `field - 8`
              // can move the inferred offset to 0 with no field width.
              if (di.op == OP_ADD || di.op == OP_SUB) {
                // Review 4906147807: `base +/- k` is an address only when its
                // base is one; a loaded field value plus a constant is still
                // an integer. Follow the non-constant (base) operand.
                if (dt.kind != TypeKind::STRUCT_OFFSET) { all_addr = false; break; }
                uint32_t next = kNoVal;
                if (ctx.is_const(di.src1)) {
                  next = di.src0;
                } else if (di.op == OP_ADD && ctx.is_const(di.src0)) {
                  next = di.src1;
                } else {
                  const bool p0 = ctx.valid_val(di.src0) && is_pointer_like(ctx.type_at(di.src0));
                  const bool p1 = di.op == OP_ADD && ctx.valid_val(di.src1) &&
                                  is_pointer_like(ctx.type_at(di.src1));
                  if (p0 != p1) next = p0 ? di.src0 : di.src1;
                }
                if (next == kNoVal || work_n >= kAddrWork) { all_addr = false; break; }
                work[work_n++] = next;
                continue;
              }
              if (dt.kind == TypeKind::STRUCT_OFFSET && dt.struct_offset == 0 && dt.bit_width == 0u) {
                continue;
              }
              if (di.op == OP_COPY) {
                if (work_n >= kAddrWork) { all_addr = false; break; }
                work[work_n++] = di.src0;
              } else if (di.op == OP_SELECT) {
                if (work_n + 2u > kAddrWork) { all_addr = false; break; }
                work[work_n++] = di.src1;
                work[work_n++] = di.src2;
              } else if (di.op == OP_PHI) {
                if (di.phi_off + di.phi_cnt > fn.num_phi_args || di.phi_off + di.phi_cnt < di.phi_off) {
                  all_addr = false;
                  break;
                }
                for (uint32_t k = 0u; k < di.phi_cnt && all_addr; ++k) {
                  const uint32_t pv = fn.phi_args[di.phi_off + k].val;
                  if (pv == d) continue;
                  if (work_n >= kAddrWork) { all_addr = false; break; }
                  work[work_n++] = pv;
                }
              } else {
                all_addr = false;
              }
            }
            so_address = all_addr;
          }
          if (vt.kind == TypeKind::PTR || so_address) {
            ek = EK_VOID_PTR;
          } else {
            ek = is_s ? EK_I64 : EK_U64;
          }
        } else if (bytes == 4u) {
          ek = is_s ? EK_I32 : EK_U32;
        } else if (bytes == 2u) {
          ek = is_s ? EK_I16 : EK_U16;
        } else if (bytes == 1u) {
          ek = is_s ? EK_I8 : EK_U8;
        } else {
          web_inelig[r] = 1u;
          continue;
        }

        record_elem(r, ek);
      }

      // Apply uniform typed pointers to all eligible unnamed pointer webs.
      auto ir_type_for_elem = [](uint8_t ek) -> IrType {
        switch (ek) {
          case EK_U8: return IrType::ptr(1u, "uint8_t", 7u);
          case EK_I8: return IrType::ptr(1u, "int8_t", 6u);
          case EK_U16: return IrType::ptr(1u, "uint16_t", 8u);
          case EK_I16: return IrType::ptr(1u, "int16_t", 7u);
          case EK_U32: return IrType::ptr(1u, "uint32_t", 8u);
          case EK_I32: return IrType::ptr(1u, "int32_t", 7u);
          case EK_U64: return IrType::ptr(1u, "uint64_t", 8u);
          case EK_I64: return IrType::ptr(1u, "int64_t", 7u);
          case EK_F32: return IrType::ptr(1u, "float", 5u);
          case EK_F64: return IrType::ptr(1u, "double", 6u);
          case EK_VOID_PTR: return IrType::ptr(2u);
          default: return IrType::unknown();
        }
      };

      for (uint32_t v = 0u; v < value_count && !ctx.oom; ++v) {
        if (!is_refinable_ptr(v)) continue;
        const uint32_t r = uf_find(v);
        if (web_inelig[r] != 0u || web_elem[r] == EK_NONE) continue;
        const uint64_t eb = elem_bytes(web_elem[r]);
        if (eb == 0ULL) continue;
        if (web_gcd[r] != 0ULL && (web_gcd[r] % eb) != 0ULL) continue;
        const IrType refined = ir_type_for_elem(web_elem[r]);
        if (refined.is_unknown()) continue;
        const uint32_t tid = ctx.intern_type(refined);
        if (tid != kNoVal) {
          ctx.type_ids[v] = tid;
        }
      }
      if (!aliased_arenas) {
        scratch_arena.restore(pt_mark);
      }
    } else {
      scratch_arena.restore(pt_mark);
    }
  }

  if (ctx.oom) {
    out_map->reset();
    return HEX_ERR_OOM;
  }

  // Sync typed named values back into TypeEnv bindings.
  for (uint32_t v = 0u; v < value_count; ++v) {
    if (!ctx.type_at(v).is_unknown() && sources[v] != TypeSource::NONE) {
      ++ctx.stats.typed_value_count;
      if (ctx.val_names[v] != nullptr && ctx.val_name_lens[v] > 0u) {
        env.add_constraint(ctx.val_names[v], ctx.val_name_lens[v], ctx.type_at(v), sources[v], v);
      }
    } else {
      ++ctx.stats.unknown_value_count;
    }
  }

  ctx.stats.conflict_count = env.get_conflict_count();
  ctx.stats.converged = budget_hit ? 0u : 1u;
  ctx.stats.budget_exhausted = budget_hit ? 1u : 0u;
  if (out_stats != nullptr) *out_stats = ctx.stats;

  if (aliased_arenas &&
      (out_map->unique_count > IrTypeMap::kChunkSize ||
       out_map->type_chunks != initial_type_chunks)) {
    const uint32_t num_chunks =
        (out_map->unique_count + IrTypeMap::kChunkSize - 1u) >> IrTypeMap::kChunkShift;
    const uint32_t extra_chunks = (num_chunks > 1u) ? (num_chunks - 1u) : 0u;
    // Keep the temporary chunk-pointer snapshot strictly on the stack so
    // compaction never reads memory inside scratch_arena after restore().
    static constexpr uint32_t kStackChunkPtrCap = 256u;
    IrType* src_chunks[kStackChunkPtrCap];
    const uintptr_t arena_base = reinterpret_cast<uintptr_t>(result_arena.base());
    constexpr size_t kAlign = alignof(IrType) < 8u ? 8u : alignof(IrType);
    const uintptr_t cur_addr = arena_base + scratch_mark;
    const uintptr_t aligned_addr = (cur_addr + (kAlign - 1u)) & ~(kAlign - 1u);
    const size_t chunk_bytes = static_cast<size_t>(IrTypeMap::kChunkSize) * sizeof(IrType);
    const size_t total_extra_bytes = static_cast<size_t>(extra_chunks) * chunk_bytes;
    const uintptr_t used_end = arena_base + scratch_arena.used();
    bool can_compact = (num_chunks <= kStackChunkPtrCap && aligned_addr >= cur_addr &&
                        aligned_addr <= used_end && total_extra_bytes <= used_end - aligned_addr);
    if (can_compact) {
      for (uint32_t c = 0u; c < num_chunks; ++c) {
        src_chunks[c] = out_map->type_chunks[c];
      }
      for (uint32_t c = 1u; c < num_chunks; ++c) {
        const uintptr_t dst_addr = aligned_addr + static_cast<size_t>(c - 1u) * chunk_bytes;
        const uintptr_t src_addr = reinterpret_cast<uintptr_t>(src_chunks[c]);
        if (src_chunks[c] == nullptr || dst_addr > src_addr) {
          can_compact = false;
          break;
        }
      }
    }

    if (can_compact) {
      // Compact chunk payloads down to aligned_addr while scratch_arena still
      // owns the source range, then rewind and claim the exact destination.
      IrType* compacted_base = reinterpret_cast<IrType*>(aligned_addr);
      for (uint32_t c = 1u; c < num_chunks; ++c) {
        IrType* dst = compacted_base + static_cast<size_t>(c - 1u) * IrTypeMap::kChunkSize;
        hex::mem_move(dst, src_chunks[c], chunk_bytes);
      }
      scratch_arena.restore(scratch_mark);
      IrType* dst_base = nullptr;
      if (extra_chunks > 0u) {
        dst_base = result_arena.alloc<IrType>(
            static_cast<size_t>(extra_chunks) * IrTypeMap::kChunkSize);
        if (dst_base == nullptr || dst_base != compacted_base) {
          out_map->reset();
          return HEX_ERR_OOM;
        }
      }
      if (num_chunks <= initial_chunk_cap) {
        initial_type_chunks[0] = chunk0;
        for (uint32_t c = 1u; c < num_chunks; ++c) {
          initial_type_chunks[c] = dst_base + static_cast<size_t>(c - 1u) * IrTypeMap::kChunkSize;
        }
        for (uint32_t c = num_chunks; c < initial_chunk_cap; ++c) {
          initial_type_chunks[c] = nullptr;
        }
        out_map->type_chunks = initial_type_chunks;
        out_map->chunk_cap = initial_chunk_cap;
      } else {
        IrType** new_table = result_arena.alloc<IrType*>(num_chunks);
        if (new_table == nullptr) {
          out_map->reset();
          return HEX_ERR_OOM;
        }
        new_table[0] = chunk0;
        for (uint32_t c = 1u; c < num_chunks; ++c) {
          new_table[c] = dst_base + static_cast<size_t>(c - 1u) * IrTypeMap::kChunkSize;
        }
        out_map->type_chunks = new_table;
        out_map->chunk_cap = num_chunks;
      }
    }
    scratch_scope.rewind = false;
  }

  return budget_hit ? HEX_ERR_RESOURCE_LIMIT : HEX_OK;
}

}  // namespace ir
}  // namespace decompiler
}  // namespace hex
