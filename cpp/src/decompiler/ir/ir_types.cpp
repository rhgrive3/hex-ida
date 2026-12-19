#include "ir_types.hpp"
#include "ir_types_internal.hpp"

#include "../../abi/arm64_abi_classifier.hpp"
#include "../../../include/hex_core/types.hpp"

namespace hex {
namespace decompiler {
namespace ir {

namespace {

using hex::ir::IrFunction;
using hex::ir::IrInst;
using hex::ir::IrPhi;
using hex::ir::IrPhiIncoming;
using hex::ir::kNone;

using detail::add_i32_checked;
using detail::add_i64_checked;
using detail::copy_bounded;
using detail::cstr_len_bounded;
using detail::deref_pointer_type;
using detail::format_ssa_name;
using detail::is_float_like;
using detail::is_pointer_like;
using detail::record_env_conflict;
using detail::str_eq_n;
using detail::type_specificity;

inline uint16_t inst_scalar_bits(const IrInst& ins) {
  return (ins.flags & HEX_IR_FLAG_WIDTH32) != 0u ? 32u : 64u;
}

// Decode memory access width in bits from extended flags or HEX_IR_FLAG_WIDTH32.
// Returns 0 if no explicit width metadata is present and default width should be inferred.
inline uint16_t decode_mem_bit_width(const IrInst& ins) {
  const uint16_t code =
      static_cast<uint16_t>((ins.flags & kIrTypeFlagMemWidthMask) >> kIrTypeFlagMemWidthShift);
  switch (code) {
    case 1u: return 8u;
    case 2u: return 16u;
    case 3u: return 32u;
    case 4u: return 64u;
    case 5u: return 128u;
    default: break;
  }
  if ((ins.flags & HEX_IR_FLAG_WIDTH32) != 0u) return 32u;
  return 64u;
}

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

inline IrType infer_mem_value_type(const IrInst& ins) {
  const uint16_t bits = decode_mem_bit_width(ins);
  if ((ins.flags & kIrTypeFlagMemVec) != 0u || bits == 128u) {
    return IrType::vec(bits == 0u ? 128u : bits);
  }
  if ((ins.flags & kIrTypeFlagMemFloat) != 0u) {
    if (bits == 64u) return IrType::float64();
    return IrType::float32(bits == 16u ? 16u : 32u);
  }
  if ((ins.flags & kIrTypeFlagMemSigned) != 0u) {
    return IrType::int_n(bits);
  }
  return IrType::uint_n(bits);
}

// Per-SSA-value solver state (all temporary arrays live on scratch_arena).
struct SolverCtx {
  const IrFunction* fn;
  TypeEnv* env;
  const TypePropConfig* config;

  uint32_t value_count;
  uint32_t inst_count;
  uint32_t phi_count;

  IrType* types;         // [value_count] on result_arena
  TypeSource* sources;   // [value_count] on result_arena

  // Scratch tables
  const char** val_names;     // [value_count]
  uint32_t* val_name_lens;    // [value_count]
  uint8_t* is_const_val;      // [value_count]
  int64_t* const_val;         // [value_count]
  uint32_t* def_inst;         // [value_count] inst_id or kNone
  uint32_t* def_phi;          // [value_count] phi_id or kNone

  // Deterministic FIFO ring-buffer worklist
  uint32_t* worklist;         // [value_count + 1]
  uint8_t* in_worklist;       // [value_count]
  uint32_t wl_head;
  uint32_t wl_tail;
  uint32_t wl_cap;

  // Scratch CSR adjacency: for each SSA value v, all insts and phis that use v
  uint32_t* use_inst_off;     // [value_count + 1]
  uint32_t* use_inst_ids;     // [total_inst_uses]
  uint32_t* use_phi_off;      // [value_count + 1]
  uint32_t* use_phi_ids;      // [total_phi_uses]

  // Map inst_id -> call_site index (or kNone)
  uint32_t* inst_call_meta;   // [inst_count]

  uint32_t work_budget;
  uint32_t max_iterations;
  TypePropStats stats;

  inline uint32_t get_ssa_dst(uint32_t iid) const {
    if (iid < fn->inst_ssa_dst.size()) return fn->inst_ssa_dst[iid];
    return fn->insts[iid].dst_val;
  }

  inline uint32_t get_ssa_arg0(uint32_t iid) const {
    if (iid < fn->inst_ssa_arg0.size()) return fn->inst_ssa_arg0[iid];
    return fn->insts[iid].arg0;
  }

  inline uint32_t get_ssa_arg1(uint32_t iid) const {
    if (iid < fn->inst_ssa_arg1.size()) return fn->inst_ssa_arg1[iid];
    return fn->insts[iid].arg1;
  }

  inline uint32_t get_ssa_arg2(uint32_t iid) const {
    if (iid < fn->inst_ssa_arg2.size()) return fn->inst_ssa_arg2[iid];
    return fn->insts[iid].arg2;
  }

  inline bool valid_val(uint32_t v) const {
    return v != kNone && v < value_count;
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

  // Merge candidate (cand_ty, cand_src) into SSA value `v`.
  // Enforces strict precedence order, records TypeConflict on incompatibility,
  // and enqueues `v` if its (type, source) strictly advances in the lattice.
  bool constrain(uint32_t v, const IrType& cand_ty, TypeSource cand_src) {
    if (!valid_val(v)) return false;
    if (cand_ty.is_unknown() || cand_src == TypeSource::NONE) return false;

    IrType& cur_ty = types[v];
    TypeSource& cur_src = sources[v];

    if (cur_ty.is_unknown() || cur_src == TypeSource::NONE) {
      cur_ty = cand_ty;
      cur_src = cand_src;
      enqueue(v);
      return true;
    }

    const bool compatible = cur_ty.compatible_with(cand_ty);
    const uint8_t cur_rank = static_cast<uint8_t>(cur_src);
    const uint8_t cand_rank = static_cast<uint8_t>(cand_src);

    if (cand_rank > cur_rank) {
      if (!compatible) {
        char tmp_name[HEX_USER_CTX_IDENT_CAP];
        const char* sym = nullptr;
        uint32_t sym_len = 0u;
        get_symbol_name(v, tmp_name, sizeof(tmp_name), &sym, &sym_len);
        record_env_conflict(*env, v, sym, sym_len, cand_src, cand_ty, cur_src, cur_ty);
      }
      const IrType next_ty = compatible ? join_ir_types(cand_ty, cur_ty, nullptr) : cand_ty;
      const bool changed = !cur_ty.equals(next_ty) || cur_src != cand_src;
      cur_ty = next_ty;
      cur_src = cand_src;
      if (changed) enqueue(v);
      return changed;
    }

    if (cand_rank < cur_rank) {
      if (!compatible) {
        char tmp_name[HEX_USER_CTX_IDENT_CAP];
        const char* sym = nullptr;
        uint32_t sym_len = 0u;
        get_symbol_name(v, tmp_name, sizeof(tmp_name), &sym, &sym_len);
        record_env_conflict(*env, v, sym, sym_len, cur_src, cur_ty, cand_src, cand_ty);
        return false;
      }
      // Compatible lower-rank refinement (e.g. adding struct name or bit width)
      const IrType joined = join_ir_types(cur_ty, cand_ty, nullptr);
      if (!cur_ty.equals(joined) && type_specificity(joined) > type_specificity(cur_ty)) {
        cur_ty = joined;
        enqueue(v);
        return true;
      }
      return false;
    }

    // Equal precedence
    if (!compatible) {
      char tmp_name[HEX_USER_CTX_IDENT_CAP];
      const char* sym = nullptr;
      uint32_t sym_len = 0u;
      get_symbol_name(v, tmp_name, sizeof(tmp_name), &sym, &sym_len);
      record_env_conflict(*env, v, sym, sym_len, cur_src, cur_ty, cand_src, cand_ty);
      return false;
    }

    const IrType joined = join_ir_types(cur_ty, cand_ty, nullptr);
    if (!cur_ty.equals(joined) && type_specificity(joined) > type_specificity(cur_ty)) {
      cur_ty = joined;
      enqueue(v);
      return true;
    }
    return false;
  }

  // Resolve struct name associated with a base SSA value (from its IrType or user_context).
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

    const IrType& bt = types[base_v];
    if (bt.kind == TypeKind::STRUCT_OFFSET && bt.ptr_depth > 0u) {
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

  // Lookup struct field type in user_context for (base_v, total_offset).
  bool lookup_user_struct_field(
      uint32_t base_v,
      const char* struct_name,
      uint32_t struct_len,
      int32_t total_offset,
      IrType* out_field_ty,
      uint16_t* out_field_bits) const {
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

  // Apply bidirectional constraints for a single instruction `iid`.
  void propagate_inst(uint32_t iid) {
    if (iid >= inst_count) return;
    const IrInst& ins = fn->insts[iid];
    const uint32_t dst = get_ssa_dst(iid);
    const uint32_t a0 = get_ssa_arg0(iid);
    const uint32_t a1 = get_ssa_arg1(iid);

    switch (ins.op) {
      case HEX_IR_OP_NOP:
      case HEX_IR_OP_CONST:
      case HEX_IR_OP_BR:
      case HEX_IR_OP_CBR:
      case HEX_IR_OP_STATE_READ:
      case HEX_IR_OP_STATE_WRITE:
      case HEX_IR_OP_UNKNOWN:
        // G9: CONST and control-flow ops do not fabricate types without evidence.
        break;

      case HEX_IR_OP_MOV: {
        // Bidirectional copy propagation: dst <-> a0
        if (valid_val(dst) && valid_val(a0)) {
          if (!types[a0].is_unknown()) {
            constrain(dst, types[a0], TypeSource::INFERRED);
          }
          if (!types[dst].is_unknown()) {
            constrain(a0, types[dst], TypeSource::INFERRED);
          }
        }
        break;
      }

      case HEX_IR_OP_UN: {
        const uint16_t subop = static_cast<uint16_t>(ins.flags & HEX_IR_SUBOP_MASK);
        const uint16_t bits = inst_scalar_bits(ins);
        if (subop == HEX_IR_UN_SEXT32) {
          if (valid_val(dst)) constrain(dst, IrType::int_n(bits), TypeSource::INFERRED);
          if (valid_val(a0)) constrain(a0, IrType::int_n(32u), TypeSource::INFERRED);
        } else if (subop == HEX_IR_UN_ZEXT32) {
          if (valid_val(dst)) constrain(dst, IrType::uint_n(bits), TypeSource::INFERRED);
          if (valid_val(a0)) constrain(a0, IrType::uint_n(32u), TypeSource::INFERRED);
        } else if (subop == HEX_IR_UN_NEG) {
          // Floating-point negation preserves float/double; otherwise signed integer.
          if (valid_val(a0) && is_float_like(types[a0])) {
            if (valid_val(dst)) constrain(dst, types[a0], TypeSource::INFERRED);
          } else if (valid_val(dst) && is_float_like(types[dst])) {
            if (valid_val(a0)) constrain(a0, types[dst], TypeSource::INFERRED);
          } else {
            if (valid_val(dst)) constrain(dst, IrType::int_n(bits), TypeSource::INFERRED);
            if (valid_val(a0)) constrain(a0, IrType::int_n(bits), TypeSource::INFERRED);
          }
        } else if (subop == HEX_IR_UN_NOT) {
          if (valid_val(dst) && valid_val(a0)) {
            if (!types[a0].is_unknown()) constrain(dst, types[a0], TypeSource::INFERRED);
            if (!types[dst].is_unknown()) constrain(a0, types[dst], TypeSource::INFERRED);
          }
        }
        break;
      }

      case HEX_IR_OP_BIN: {
        const uint16_t subop = static_cast<uint16_t>(ins.flags & HEX_IR_SUBOP_MASK);
        const uint16_t bits = inst_scalar_bits(ins);

        // Signed / unsigned explicit binary ops
        if (subop == HEX_IR_BIN_ASR) {
          const IrType sty = IrType::int_n(bits);
          if (valid_val(dst)) constrain(dst, sty, TypeSource::INFERRED);
          if (valid_val(a0)) constrain(a0, sty, TypeSource::INFERRED);
          break;
        }
        if (subop == HEX_IR_BIN_LSR || subop == HEX_IR_BIN_UDIV || subop == HEX_IR_BIN_UREM) {
          const IrType uty = IrType::uint_n(bits);
          if (valid_val(dst)) constrain(dst, uty, TypeSource::INFERRED);
          if (valid_val(a0)) constrain(a0, uty, TypeSource::INFERRED);
          if ((subop == HEX_IR_BIN_UDIV || subop == HEX_IR_BIN_UREM) && valid_val(a1)) {
            constrain(a1, uty, TypeSource::INFERRED);
          }
          break;
        }

        // Pointer + constant offset => STRUCT_OFFSET propagation
        if (subop == HEX_IR_BIN_ADD || subop == HEX_IR_BIN_SUB) {
          const bool a0_ptr = valid_val(a0) && is_pointer_like(types[a0]);
          const bool a1_ptr = (subop == HEX_IR_BIN_ADD) && valid_val(a1) && is_pointer_like(types[a1]);

          uint32_t base_v = kNone;
          bool have_const_off = false;
          int64_t delta = 0;

          if (a0_ptr) {
            if (valid_val(a1) && is_const_val[a1] != 0u) {
              base_v = a0;
              have_const_off = true;
              delta = (subop == HEX_IR_BIN_ADD)
                          ? const_val[a1]
                          : static_cast<int64_t>(0ULL - static_cast<uint64_t>(const_val[a1]));
            } else if (!valid_val(a1) && ins.imm64_or_sym != 0ULL) {
              base_v = a0;
              have_const_off = true;
              const int64_t imm_s = static_cast<int64_t>(ins.imm64_or_sym);
              delta = (subop == HEX_IR_BIN_ADD)
                          ? imm_s
                          : static_cast<int64_t>(0ULL - static_cast<uint64_t>(imm_s));
            }
          } else if (a1_ptr && valid_val(a0) && is_const_val[a0] != 0u) {
            base_v = a1;
            have_const_off = true;
            delta = const_val[a0];
          }

          if (base_v != kNone && have_const_off && valid_val(dst)) {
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
              const IrType so_ty =
                  IrType::struct_offset_type(sname, slen, total_off, field_bits, tid);
              if (constrain(dst, so_ty, TypeSource::INFERRED)) {
                ++stats.struct_offsets_inferred;
              }
            }
            break;
          }

          // Backward propagation: if dst is STRUCT_OFFSET and one operand is const offset,
          // constrain the other operand to PTR (if not already pointer-like).
          if (valid_val(dst) && types[dst].kind == TypeKind::STRUCT_OFFSET && types[dst].ptr_depth > 0u) {
            if (valid_val(a0) && valid_val(a1) && is_const_val[a1] != 0u &&
                !is_pointer_like(types[a0])) {
              constrain(
                  a0,
                  IrType::ptr(
                      1u,
                      types[dst].name_len > 0u ? types[dst].name : nullptr,
                      types[dst].name_len,
                      types[dst].til_tid),
                  TypeSource::INFERRED);
            } else if (subop == HEX_IR_BIN_ADD && valid_val(a0) && valid_val(a1) &&
                       is_const_val[a0] != 0u && !is_pointer_like(types[a1])) {
              constrain(
                  a1,
                  IrType::ptr(
                      1u,
                      types[dst].name_len > 0u ? types[dst].name : nullptr,
                      types[dst].name_len,
                      types[dst].til_tid),
                  TypeSource::INFERRED);
            }
            break;
          }
        }

        // General bidirectional scalar/float/vec propagation across binary ops.
        // Never fabricates a type if all operands and dst are UNKNOWN (G9).
        const bool dst_known = valid_val(dst) && !types[dst].is_unknown();
        const bool a0_known = valid_val(a0) && !types[a0].is_unknown();
        const bool a1_known = valid_val(a1) && !types[a1].is_unknown();

        if (a0_known && !is_pointer_like(types[a0])) {
          if (valid_val(dst)) constrain(dst, types[a0], TypeSource::INFERRED);
          if (valid_val(a1) && !is_const_val[a1]) {
            constrain(a1, types[a0], TypeSource::INFERRED);
          }
        }
        if (a1_known && !is_pointer_like(types[a1])) {
          if (valid_val(dst)) constrain(dst, types[a1], TypeSource::INFERRED);
          if (valid_val(a0) && !is_const_val[a0]) {
            constrain(a0, types[a1], TypeSource::INFERRED);
          }
        }
        if (dst_known && !is_pointer_like(types[dst])) {
          if (valid_val(a0) && !is_const_val[a0]) {
            constrain(a0, types[dst], TypeSource::INFERRED);
          }
          if (valid_val(a1) && !is_const_val[a1]) {
            constrain(a1, types[dst], TypeSource::INFERRED);
          }
        }
        break;
      }

      case HEX_IR_OP_LOAD: {
        // a0 = base address, optional a1 = index/offset, imm64_or_sym = const byte offset
        if (valid_val(a0) && !is_pointer_like(types[a0])) {
          constrain(a0, IrType::ptr(1u), TypeSource::INFERRED);
        }

        const char* sname = nullptr;
        uint32_t slen = 0u;
        int32_t base_off = 0;
        TilTypeId tid = TIL_TYPE_UNKNOWN;
        get_base_struct_info(a0, &sname, &slen, &base_off, &tid);

        int64_t extra_off = static_cast<int64_t>(ins.imm64_or_sym);
        bool extra_ok = true;
        if (valid_val(a1) && is_const_val[a1] != 0u) {
          extra_ok = add_i64_checked(extra_off, const_val[a1], &extra_off);
        }

        int32_t total_off = 0;
        const bool valid_off = extra_ok && add_i32_checked(base_off, extra_off, &total_off);

        // 1. Check user_context struct field first (highest priority).
        IrType field_ty = IrType::unknown();
        uint16_t field_bits = 0u;
        if (valid_off &&
            lookup_user_struct_field(a0, sname, slen, total_off, &field_ty, &field_bits)) {
          if (valid_val(dst) && !field_ty.is_unknown()) {
            constrain(dst, field_ty, TypeSource::USER_CONTEXT);
          }
        } else if (valid_val(dst)) {
          // 2. Dereferenced pointer-to-pointer or explicit memory width/signedness/float flags.
          const IrType deref_ty = valid_val(a0) ? deref_pointer_type(types[a0]) : IrType::unknown();
          if (!deref_ty.is_unknown()) {
            constrain(dst, deref_ty, TypeSource::INFERRED);
          } else {
            constrain(dst, infer_mem_value_type(ins), TypeSource::INFERRED);
          }
        }
        break;
      }

      case HEX_IR_OP_STORE: {
        // a0 = base address, a1 = stored value, imm64_or_sym = const byte offset
        if (valid_val(a0) && !is_pointer_like(types[a0])) {
          constrain(a0, IrType::ptr(1u), TypeSource::INFERRED);
        }

        const char* sname = nullptr;
        uint32_t slen = 0u;
        int32_t base_off = 0;
        TilTypeId tid = TIL_TYPE_UNKNOWN;
        get_base_struct_info(a0, &sname, &slen, &base_off, &tid);

        int32_t total_off = 0;
        const bool valid_off =
            add_i32_checked(base_off, static_cast<int64_t>(ins.imm64_or_sym), &total_off);

        IrType field_ty = IrType::unknown();
        uint16_t field_bits = 0u;
        if (valid_off &&
            lookup_user_struct_field(a0, sname, slen, total_off, &field_ty, &field_bits)) {
          if (valid_val(a1) && !field_ty.is_unknown()) {
            constrain(a1, field_ty, TypeSource::USER_CONTEXT);
          }
        } else if (valid_val(a1)) {
          const IrType deref_ty = valid_val(a0) ? deref_pointer_type(types[a0]) : IrType::unknown();
          if (!deref_ty.is_unknown()) {
            constrain(a1, deref_ty, TypeSource::INFERRED);
          } else if (types[a1].is_unknown()) {
            constrain(a1, infer_mem_value_type(ins), TypeSource::INFERRED);
          }
        }
        break;
      }

      case HEX_IR_OP_CMP: {
        // Bidirectional propagation between compared operands (a0 <-> a1).
        if (valid_val(a0) && valid_val(a1)) {
          if (!types[a0].is_unknown() && !is_const_val[a1]) {
            constrain(a1, types[a0], TypeSource::INFERRED);
          }
          if (!types[a1].is_unknown() && !is_const_val[a0]) {
            constrain(a0, types[a1], TypeSource::INFERRED);
          }
        }
        if (valid_val(dst)) {
          constrain(dst, IrType::uint_n(1u), TypeSource::INFERRED);
        }
        break;
      }

      case HEX_IR_OP_CALL:
      case HEX_IR_OP_RET:
      case HEX_IR_OP_PHI:
        // Handled during seeding (CALL/RET) and propagate_phi (PHI).
        break;
    }
  }

  // Apply bidirectional constraints for PHI node `pid`.
  void propagate_phi(uint32_t pid) {
    if (pid >= phi_count) return;
    const IrPhi& phi = fn->phis[pid];
    const uint32_t dst = phi.ssa_value_id;
    if (!valid_val(dst)) return;

    const uint32_t inc_off = phi.incoming_offset;
    const uint32_t inc_cnt = phi.incoming_count;
    if (inc_off + inc_cnt > fn->phi_incoming.size()) return;

    // 1. Forward join: combine all known incoming types in deterministic order.
    IrType joined_ty = IrType::unknown();
    TypeSource joined_src = TypeSource::NONE;

    for (uint32_t k = 0u; k < inc_cnt; ++k) {
      const uint32_t iv = fn->phi_incoming[inc_off + k].ssa_value_id;
      if (!valid_val(iv) || iv == dst) continue;
      if (types[iv].is_unknown() || sources[iv] == TypeSource::NONE) continue;

      if (joined_ty.is_unknown()) {
        joined_ty = types[iv];
        joined_src = sources[iv];
      } else {
        bool conflict = false;
        const uint8_t cur_rank = static_cast<uint8_t>(joined_src);
        const uint8_t cand_rank = static_cast<uint8_t>(sources[iv]);
        const IrType next = join_ir_types(joined_ty, types[iv], &conflict);
        if (!conflict) {
          joined_ty = next;
          if (cand_rank > cur_rank) joined_src = sources[iv];
        } else {
          // Record conflict on the PHI destination deterministically.
          char tmp_name[HEX_USER_CTX_IDENT_CAP];
          const char* sym = nullptr;
          uint32_t sym_len = 0u;
          get_symbol_name(dst, tmp_name, sizeof(tmp_name), &sym, &sym_len);
          if (cand_rank > cur_rank) {
            record_env_conflict(
                *env, dst, sym, sym_len, sources[iv], types[iv], joined_src, joined_ty);
            joined_ty = types[iv];
            joined_src = sources[iv];
          } else {
            record_env_conflict(
                *env, dst, sym, sym_len, joined_src, joined_ty, sources[iv], types[iv]);
          }
        }
      }
    }

    if (!joined_ty.is_unknown()) {
      constrain(dst, joined_ty, TypeSource::INFERRED);
    }

    // 2. Backward propagation: if PHI dst has a known type, propagate to incoming values.
    if (!types[dst].is_unknown()) {
      for (uint32_t k = 0u; k < inc_cnt; ++k) {
        const uint32_t iv = fn->phi_incoming[inc_off + k].ssa_value_id;
        if (!valid_val(iv) || iv == dst) continue;
        if (is_const_val[iv] != 0u) continue;
        constrain(iv, types[dst], TypeSource::INFERRED);
      }
    }
  }
};

}  // namespace

// ============================================================================
// Lattice Join
// ============================================================================

IrType join_ir_types(const IrType& a, const IrType& b, bool* out_conflict) {
  if (out_conflict != nullptr) *out_conflict = false;
  if (a.is_unknown()) return b;
  if (b.is_unknown()) return a;

  if (!a.compatible_with(b)) {
    if (out_conflict != nullptr) *out_conflict = true;
    return a;
  }

  // Merge compatible types, keeping the more specific fields deterministically.
  IrType merged = (type_specificity(b) > type_specificity(a)) ? b : a;
  const IrType& other = (type_specificity(b) > type_specificity(a)) ? a : b;

  if (merged.name_len == 0u && other.name_len > 0u) {
    copy_bounded(merged.name, HEX_USER_CTX_TYPE_CAP, &merged.name_len, other.name, other.name_len);
  }
  if (merged.til_tid == TIL_TYPE_UNKNOWN && other.til_tid != TIL_TYPE_UNKNOWN) {
    merged.til_tid = other.til_tid;
  }
  if (merged.bit_width == 0u && other.bit_width > 0u) {
    merged.bit_width = other.bit_width;
  }
  if (merged.is_const == 0u && other.is_const != 0u) {
    merged.is_const = 1u;
  }
  return merged;
}

// ============================================================================
// Fixed-Point Constraint Propagation Solver
// ============================================================================

HexStatus propagate_ir_types(
    const IrFunction& fn,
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

  const uint32_t value_count = fn.header.value_count;
  const uint32_t inst_count = static_cast<uint32_t>(fn.insts.size());
  const uint32_t phi_count = static_cast<uint32_t>(fn.phis.size());

  // Empty function: trivially converged with 0 values.
  if (value_count == 0u) {
    if (out_stats != nullptr) {
      out_stats->converged = 1u;
      out_stats->conflict_count = env.get_conflict_count();
    }
    return HEX_OK;
  }

  // Allocate persistent result arrays on result_arena.
  IrType* types = result_arena.alloc<IrType>(value_count);
  TypeSource* sources = result_arena.alloc<TypeSource>(value_count);
  if (types == nullptr || sources == nullptr) {
    return HEX_ERR_OOM;
  }
  for (uint32_t v = 0u; v < value_count; ++v) {
    types[v] = IrType::unknown();
    sources[v] = TypeSource::NONE;
  }
  out_map->value_count = value_count;
  out_map->types = types;
  out_map->sources = sources;

  // Reclaim all scratch allocations O(1) on exit.
  hex::ArenaScope scratch_scope(scratch_arena);

  SolverCtx ctx{};
  ctx.fn = &fn;
  ctx.env = &env;
  ctx.config = config;
  ctx.value_count = value_count;
  ctx.inst_count = inst_count;
  ctx.phi_count = phi_count;
  ctx.types = types;
  ctx.sources = sources;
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
  ctx.def_inst = scratch_arena.alloc<uint32_t>(value_count);
  ctx.def_phi = scratch_arena.alloc<uint32_t>(value_count);
  ctx.worklist = scratch_arena.alloc<uint32_t>(ctx.wl_cap);
  ctx.in_worklist = scratch_arena.alloc<uint8_t>(value_count);
  ctx.use_inst_off = scratch_arena.alloc<uint32_t>(value_count + 1u);
  ctx.use_phi_off = scratch_arena.alloc<uint32_t>(value_count + 1u);
  ctx.inst_call_meta =
      (inst_count > 0u) ? scratch_arena.alloc<uint32_t>(inst_count) : nullptr;

  if (ctx.val_names == nullptr || ctx.val_name_lens == nullptr ||
      ctx.is_const_val == nullptr || ctx.const_val == nullptr ||
      ctx.def_inst == nullptr || ctx.def_phi == nullptr ||
      ctx.worklist == nullptr || ctx.in_worklist == nullptr ||
      ctx.use_inst_off == nullptr || ctx.use_phi_off == nullptr ||
      (inst_count > 0u && ctx.inst_call_meta == nullptr)) {
    return HEX_ERR_OOM;
  }

  for (uint32_t v = 0u; v < value_count; ++v) {
    ctx.val_names[v] = nullptr;
    ctx.val_name_lens[v] = 0u;
    ctx.is_const_val[v] = 0u;
    ctx.const_val[v] = 0;
    ctx.def_inst[v] = kNone;
    ctx.def_phi[v] = kNone;
    ctx.in_worklist[v] = 0u;
  }
  for (uint32_t i = 0u; i < inst_count; ++i) {
    ctx.inst_call_meta[i] = kNone;
  }

  // Bind optional SSA value names.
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

  // Bind optional call-site metadata.
  if (config != nullptr && config->call_sites != nullptr) {
    for (uint32_t i = 0u; i < config->call_site_count; ++i) {
      const uint32_t iid = config->call_sites[i].inst_id;
      if (iid < inst_count) {
        ctx.inst_call_meta[iid] = i;
      }
    }
  }

  // Build deterministic CSR def/use adjacency and collect CONST values.
  uint32_t* inst_use_deg = scratch_arena.alloc<uint32_t>(value_count);
  uint32_t* phi_use_deg = scratch_arena.alloc<uint32_t>(value_count);
  if (inst_use_deg == nullptr || phi_use_deg == nullptr) {
    return HEX_ERR_OOM;
  }
  hex::mem_set(inst_use_deg, 0, sizeof(uint32_t) * value_count);
  hex::mem_set(phi_use_deg, 0, sizeof(uint32_t) * value_count);

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = fn.insts[i];
    const uint32_t dst = ctx.get_ssa_dst(i);
    const uint32_t a0 = ctx.get_ssa_arg0(i);
    const uint32_t a1 = ctx.get_ssa_arg1(i);
    const uint32_t a2 = ctx.get_ssa_arg2(i);

    if (ctx.valid_val(dst)) {
      ctx.def_inst[dst] = i;
      if (ins.op == HEX_IR_OP_CONST) {
        ctx.is_const_val[dst] = 1u;
        ctx.const_val[dst] = static_cast<int64_t>(ins.imm64_or_sym);
      }
    }
    if (ctx.valid_val(a0)) ++inst_use_deg[a0];
    if (ctx.valid_val(a1) && a1 != a0) ++inst_use_deg[a1];
    if (ctx.valid_val(a2) && a2 != a0 && a2 != a1) ++inst_use_deg[a2];
  }

  for (uint32_t p = 0u; p < phi_count; ++p) {
    const IrPhi& phi = fn.phis[p];
    if (ctx.valid_val(phi.ssa_value_id)) {
      ctx.def_phi[phi.ssa_value_id] = p;
    }
    const uint32_t off = phi.incoming_offset;
    const uint32_t cnt = phi.incoming_count;
    if (off + cnt > fn.phi_incoming.size()) continue;
    for (uint32_t k = 0u; k < cnt; ++k) {
      const uint32_t iv = fn.phi_incoming[off + k].ssa_value_id;
      if (ctx.valid_val(iv)) ++phi_use_deg[iv];
    }
  }

  uint32_t total_inst_uses = 0u;
  uint32_t total_phi_uses = 0u;
  for (uint32_t v = 0u; v < value_count; ++v) {
    ctx.use_inst_off[v] = total_inst_uses;
    total_inst_uses += inst_use_deg[v];
    ctx.use_phi_off[v] = total_phi_uses;
    total_phi_uses += phi_use_deg[v];
  }
  ctx.use_inst_off[value_count] = total_inst_uses;
  ctx.use_phi_off[value_count] = total_phi_uses;

  ctx.use_inst_ids =
      (total_inst_uses > 0u) ? scratch_arena.alloc<uint32_t>(total_inst_uses) : nullptr;
  ctx.use_phi_ids =
      (total_phi_uses > 0u) ? scratch_arena.alloc<uint32_t>(total_phi_uses) : nullptr;
  uint32_t* inst_cursor = scratch_arena.alloc<uint32_t>(value_count);
  uint32_t* phi_cursor = scratch_arena.alloc<uint32_t>(value_count);
  if ((total_inst_uses > 0u && ctx.use_inst_ids == nullptr) ||
      (total_phi_uses > 0u && ctx.use_phi_ids == nullptr) ||
      inst_cursor == nullptr || phi_cursor == nullptr) {
    return HEX_ERR_OOM;
  }
  hex::mem_copy(inst_cursor, ctx.use_inst_off, sizeof(uint32_t) * value_count);
  hex::mem_copy(phi_cursor, ctx.use_phi_off, sizeof(uint32_t) * value_count);

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const uint32_t a0 = ctx.get_ssa_arg0(i);
    const uint32_t a1 = ctx.get_ssa_arg1(i);
    const uint32_t a2 = ctx.get_ssa_arg2(i);
    if (ctx.valid_val(a0)) ctx.use_inst_ids[inst_cursor[a0]++] = i;
    if (ctx.valid_val(a1) && a1 != a0) ctx.use_inst_ids[inst_cursor[a1]++] = i;
    if (ctx.valid_val(a2) && a2 != a0 && a2 != a1) ctx.use_inst_ids[inst_cursor[a2]++] = i;
  }
  for (uint32_t p = 0u; p < phi_count; ++p) {
    const IrPhi& phi = fn.phis[p];
    const uint32_t off = phi.incoming_offset;
    const uint32_t cnt = phi.incoming_count;
    if (off + cnt > fn.phi_incoming.size()) continue;
    for (uint32_t k = 0u; k < cnt; ++k) {
      const uint32_t iv = fn.phi_incoming[off + k].ssa_value_id;
      if (ctx.valid_val(iv)) ctx.use_phi_ids[phi_cursor[iv]++] = p;
    }
  }

  // ==========================================================================
  // Phase 1: Deterministic Seeding (user_context > DWARF > TIL > ABI > bindings)
  // ==========================================================================

  // 1a. Seed named SSA values from TypeEnv (user_context, DWARF, ABI, pre-existing bindings).
  for (uint32_t v = 0u; v < value_count; ++v) {
    if (ctx.val_names[v] == nullptr || ctx.val_name_lens[v] == 0u) continue;
    TypeSource resolved_src = TypeSource::NONE;
    const IrType resolved_ty = env.resolve(ctx.val_names[v], ctx.val_name_lens[v], &resolved_src);
    if (!resolved_ty.is_unknown() && resolved_src != TypeSource::NONE) {
      if (ctx.constrain(v, resolved_ty, resolved_src)) {
        ++ctx.stats.seeds_applied;
      }
    }
  }

  // 1b. Seed pre-existing TypeEnv bindings that reference an SSA var_id directly.
  for (uint32_t bi = 0u; bi < env.binding_count; ++bi) {
    const TypeBinding& b = env.bindings[bi];
    if (b.var_id != kTypeEnvNoVarId && b.var_id < value_count) {
      if (ctx.constrain(b.var_id, b.type, b.source)) {
        ++ctx.stats.seeds_applied;
      }
    }
  }

  // 1c. Seed CALL instructions from mounted TIL prototypes (safe degradation if unmounted).
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = fn.insts[i];
    if (ins.op != HEX_IR_OP_CALL) continue;

    const char* callee = nullptr;
    uint32_t callee_len = 0u;
    const IrCallSiteMeta* meta = nullptr;
    if (ctx.inst_call_meta[i] != kNone && config != nullptr && config->call_sites != nullptr) {
      meta = &config->call_sites[ctx.inst_call_meta[i]];
      if (meta->callee_name != nullptr) {
        callee = meta->callee_name;
        callee_len = meta->callee_name_len > 0u
                         ? meta->callee_name_len
                         : cstr_len_bounded(meta->callee_name, HEX_USER_CTX_CALL_SYMBOL_CAP);
      }
    }
    if ((callee == nullptr || callee_len == 0u) && env.user_ctx != nullptr &&
        ins.imm64_or_sym != 0ULL) {
      const char* uname = env.user_ctx->lookup_name(ins.imm64_or_sym);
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
    if (!env.resolve_call_symbol(callee, callee_len, &sig, &ret_ty)) {
      continue;
    }

    ++ctx.stats.til_calls_resolved;

    // Seed return value using ABI classification (never apply FP/HFA/SRET to x0).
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
          if (is_float_like(ret_ty) || ret_ty.kind == TypeKind::VEC) {
            const uint32_t rcnt = meta->ret_value_count < kIrCallMaxPieces
                                      ? meta->ret_value_count
                                      : kIrCallMaxPieces;
            for (uint32_t p = 0u; p < rcnt; ++p) {
              if (ctx.valid_val(meta->ret_value_ids[p]) &&
                  ctx.constrain(meta->ret_value_ids[p], ret_ty, TypeSource::TIL)) {
                ++ctx.stats.seeds_applied;
              }
            }
          }
        }
      }
    } else if (!ret_ty.is_unknown()) {
      {
        hex::abi::CallPrototype ret_proto{};
        ret_proto.has_return = true;
        ret_proto.ret = til_type_to_abi_desc(sig.ret_hex_type, ret_ty);
        hex::abi::ClassifiedReturn cls_ret{};
        hex::abi::classify_call_return(hex::abi::Arm64AbiVariant::AAPCS64, ret_proto, cls_ret);
        const bool ret_in_x0 = !cls_ret.is_void && !cls_ret.partial && !cls_ret.indirect &&
                               cls_ret.reg_count == 1u &&
                               cls_ret.regs[0].bank == hex::abi::RegBank::GP &&
                               cls_ret.regs[0].index == 0u;
        const uint32_t dst = ctx.get_ssa_dst(i);
        if (ret_in_x0 && ctx.valid_val(dst)) {
          if (ctx.constrain(dst, ret_ty, TypeSource::TIL)) {
            ++ctx.stats.seeds_applied;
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
        if (!pty.is_unknown() && ctx.valid_val(meta->arg_ssa_ids[k])) {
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
      hex::abi::classify_arguments(hex::abi::Arm64AbiVariant::AAPCS64, arg_proto, cls_args);

      const uint32_t gp_in[3] = {ctx.get_ssa_arg0(i), ctx.get_ssa_arg1(i), ctx.get_ssa_arg2(i)};
      for (uint32_t a = 0u; a < cls_args.arg_count; ++a) {
        const hex::abi::ClassifiedArg& ca = cls_args.args[a];
        if (ca.index < 0 || static_cast<uint32_t>(ca.index) >= arity) continue;
        if (ca.location == hex::abi::ArgLocation::UNKNOWN ||
            ca.location == hex::abi::ArgLocation::UNSUPPORTED || ca.partial) {
          break;  // Fail closed: cannot reliably map subsequent register slots.
        }
        if (ca.location == hex::abi::ArgLocation::REGISTER && ca.reg_count == 1u &&
            ca.regs[0].bank == hex::abi::RegBank::GP && ca.regs[0].index < 3u) {
          const uint32_t val_id = gp_in[ca.regs[0].index];
          const IrType& pty = param_types[ca.index];
          if (!pty.is_unknown() && ctx.valid_val(val_id)) {
            if (ctx.constrain(val_id, pty, TypeSource::TIL)) {
              ++ctx.stats.seeds_applied;
            }
          }
        }
      }
    }
  }

  // 1d. Seed RET operand from user_context function return type or ABI "return" hint.
  //     FP / vector returns live in v0, not x0, so they are not applied here.
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (fn.insts[i].op != HEX_IR_OP_RET) continue;
    const uint32_t a0 = ctx.get_ssa_arg0(i);
    if (!ctx.valid_val(a0)) continue;
    if (env.user_ctx != nullptr && env.user_ctx->has_ret_type()) {
      const IrType rty = parse_c_type(env.user_ctx->ret_type, env.user_ctx->ret_type_len);
      if (!rty.is_unknown()) {
        if (ctx.constrain(a0, rty, TypeSource::USER_CONTEXT)) {
          ++ctx.stats.seeds_applied;
        }
      }
    }
    for (uint32_t h = 0u; h < env.abi_hint_count; ++h) {
      if (env.abi_hints[h].is_return != 0u && !env.abi_hints[h].type.is_unknown()) {
        const IrType& hty = env.abi_hints[h].type;
        if (!is_float_like(hty) && hty.kind != TypeKind::VEC) {
          if (ctx.constrain(a0, hty, TypeSource::ABI)) {
            ++ctx.stats.seeds_applied;
          }
        }
        break;
      }
    }
  }

  // ==========================================================================
  // Phase 2: Initial Constraint Generation & Fixed-Point Worklist Propagation
  // ==========================================================================
  //
  // Pass 0 scans all instructions and PHIs once in deterministic index order so
  // structural constraints (LOAD/STORE widths, SEXT/ZEXT, ASR/LSR, pointer+offset)
  // and initial copies/PHIs are generated. Subsequent iterations drain the
  // deterministic FIFO worklist until fixed point or work_budget exhaustion.

  bool budget_hit = false;

  // Initial structural pass (counted against work_budget).
  ctx.stats.iterations = 1u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (ctx.stats.work_steps >= ctx.work_budget) {
      budget_hit = true;
      break;
    }
    ++ctx.stats.work_steps;
    ctx.propagate_inst(i);
  }
  if (!budget_hit) {
    for (uint32_t p = 0u; p < phi_count; ++p) {
      if (ctx.stats.work_steps >= ctx.work_budget) {
        budget_hit = true;
        break;
      }
      ++ctx.stats.work_steps;
      ctx.propagate_phi(p);
    }
  }

  // Fixed-point worklist loop (iterates wave-by-wave to track iteration count cleanly).
  while (!budget_hit && ctx.wl_head != ctx.wl_tail) {
    if (ctx.stats.iterations >= ctx.max_iterations) {
      budget_hit = true;
      break;
    }
    ++ctx.stats.iterations;

    const uint32_t wave_size =
        (ctx.wl_tail >= ctx.wl_head)
            ? (ctx.wl_tail - ctx.wl_head)
            : (ctx.wl_cap - ctx.wl_head + ctx.wl_tail);

    for (uint32_t w = 0u; w < wave_size; ++w) {
      uint32_t v = kNone;
      if (!ctx.pop(&v)) break;

      if (ctx.stats.work_steps >= ctx.work_budget) {
        budget_hit = true;
        break;
      }
      ++ctx.stats.work_steps;

      // Re-evaluate defining instruction / PHI (backward propagation).
      if (ctx.def_inst[v] != kNone) {
        ctx.propagate_inst(ctx.def_inst[v]);
      }
      if (ctx.def_phi[v] != kNone) {
        ctx.propagate_phi(ctx.def_phi[v]);
      }

      // Re-evaluate all instructions using `v` (forward propagation).
      const uint32_t iu_beg = ctx.use_inst_off[v];
      const uint32_t iu_end = ctx.use_inst_off[v + 1u];
      for (uint32_t u = iu_beg; u < iu_end; ++u) {
        ctx.propagate_inst(ctx.use_inst_ids[u]);
      }

      // Re-evaluate all PHIs using `v`.
      const uint32_t pu_beg = ctx.use_phi_off[v];
      const uint32_t pu_end = ctx.use_phi_off[v + 1u];
      for (uint32_t u = pu_beg; u < pu_end; ++u) {
        ctx.propagate_phi(ctx.use_phi_ids[u]);
      }
    }
  }

  // Sync resolved named non-UNKNOWN SSA values back into TypeEnv bindings.
  for (uint32_t v = 0u; v < value_count; ++v) {
    if (!types[v].is_unknown() && sources[v] != TypeSource::NONE) {
      ++ctx.stats.typed_value_count;
      if (ctx.val_names[v] != nullptr && ctx.val_name_lens[v] > 0u) {
        env.add_constraint(ctx.val_names[v], ctx.val_name_lens[v], types[v], sources[v], v);
      }
    } else {
      ++ctx.stats.unknown_value_count;
    }
  }

  ctx.stats.conflict_count = env.get_conflict_count();
  ctx.stats.converged = budget_hit ? 0u : 1u;
  ctx.stats.budget_exhausted = budget_hit ? 1u : 0u;

  if (out_stats != nullptr) {
    *out_stats = ctx.stats;
  }

  return budget_hit ? HEX_ERR_RESOURCE_LIMIT : HEX_OK;
}

}  // namespace ir
}  // namespace decompiler
}  // namespace hex
