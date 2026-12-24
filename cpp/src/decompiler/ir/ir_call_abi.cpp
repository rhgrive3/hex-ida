#include "ir_call_abi.hpp"

namespace hex {
namespace decomp {
namespace ir {

namespace {

bool type_space(char c) {
  return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

// AUDIT-R1-D-006: CGPoint/NSPoint are not signed types merely because
// their name ends in "int". Recognize complete primitive specifiers and
// whole standard aliases only; leave unknown named types unspecified.
// Regression: cpp/tests/test_arm64_abi_classifier_native.cpp.
bool infer_signed_from_type_desc(const hex::abi::TypeDesc& td) {
  if (td.is_signed != hex::abi::TriBool::UNSET) {
    return td.is_signed == hex::abi::TriBool::TRUE_VAL;
  }
  const char* p = td.type_name;
  if (!p) return false;
  bool primitive_signed = false;
  bool plain_char = false;
  bool explicit_signed = false;
  bool signed_alias = false;
  bool accepts_signed_prefix = false;
  uint32_t tokens = 0u;
  while (*p != '\0') {
    if (type_space(*p)) { ++p; continue; }
    const char* begin = p++;
    while (*p != '\0' && !type_space(*p)) ++p;
    const auto eq = [&](const char* keyword) {
      const char* t = begin;
      for (; t != p && *keyword; ++t, ++keyword) {
        char c = *t;
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + ('a' - 'A'));
        if (c != *keyword) return false;
      }
      return t == p && *keyword == '\0';
    };

    if (eq("const") || eq("volatile") || eq("restrict") ||
        eq("__restrict") || eq("__restrict__")) continue;
    ++tokens;
    if (eq("signed")) {
      explicit_signed = true;
      primitive_signed = true;
    } else if (eq("int") || eq("short") || eq("long")) {
      primitive_signed = true;
    } else if (eq("char")) {
      plain_char = true;
    } else if (eq("__int8") || eq("__int16") || eq("__int32") || eq("__int64") || eq("__int128")) {
      // #10174: signed __int128 is a signed builtin even without is_signed.
      // Do not extend that grammar to typedefs (test_arm64_abi_classifier_native).
      signed_alias = true;
      accepts_signed_prefix = true;
    } else if (eq("__int128_t") || eq("int8_t") || eq("int16_t") ||
               eq("int32_t") || eq("int64_t") || eq("int128_t") || eq("intptr_t") ||
               eq("int_least8_t") || eq("int_least16_t") || eq("int_least32_t") || eq("int_least64_t") ||
               eq("int_fast8_t") || eq("int_fast16_t") || eq("int_fast32_t") || eq("int_fast64_t") ||
               eq("intmax_t") || eq("ssize_t") || eq("ptrdiff_t")) {
      signed_alias = true;
    } else {
      return false;  // unsigned, pointers, aggregates, FP, or an unknown name
    }
  }
  if (signed_alias) return tokens == 1u || (accepts_signed_prefix && explicit_signed && tokens == 2u);
  return primitive_signed && (!plain_char || (explicit_signed && tokens == 2u));
}

ScalarPointeeKind scalar_pointee_from_desc(const hex::abi::TypeDesc& td) {
  const char* p = td.type_name;
  if (!p) return ScalarPointeeKind::NONE;
  char compact[24]{};
  uint32_t n = 0u;
  for (; *p; ++p) {
    if (*p == ' ' || *p == '\t') continue;
    if (n + 1u >= sizeof(compact)) return ScalarPointeeKind::NONE;
    compact[n++] = *p;
  }
  auto eq = [&](const char* s) {
    uint32_t i = 0u;
    for (; i < n && s[i]; ++i) if (compact[i] != s[i]) return false;
    return i == n && s[i] == '\0';
  };
  if (eq("int*") || eq("int32_t*")) return ScalarPointeeKind::I32;
  if (eq("float*")) return ScalarPointeeKind::F32;
  if (eq("double*")) return ScalarPointeeKind::F64;
  return ScalarPointeeKind::NONE;
}

CallReturnKind classify_return_kind(const hex::abi::ClassifiedReturn& ret) {
  if (ret.is_void) return CallReturnKind::VOID;
  if (ret.partial && !ret.indirect && ret.reg_count == 0u) return CallReturnKind::UNKNOWN;
  if (ret.indirect || ret.hidden_result_ptr_reg == 8u) return CallReturnKind::SRET_X8;
  if (ret.abi_class == hex::abi::AbiClass::SWIFT_DIRECT_AGGREGATE_RETURN) {
    return CallReturnKind::SWIFT_MULTI;
  }
  if (ret.abi_class == hex::abi::AbiClass::HFA || ret.abi_class == hex::abi::AbiClass::HVA) {
    return CallReturnKind::HFA_HVA;
  }
  if (ret.reg_count == 1u && ret.regs[0].bank == hex::abi::RegBank::FP) {
    return CallReturnKind::FP_SCALAR;
  }
  if (ret.reg_count >= 3u && ret.regs[0].bank == hex::abi::RegBank::GP) {
    return CallReturnKind::SWIFT_MULTI;
  }
  if (ret.reg_count == 2u && ret.regs[0].bank == hex::abi::RegBank::GP) {
    return CallReturnKind::GPR2;
  }
  if (ret.reg_count == 1u && ret.regs[0].bank == hex::abi::RegBank::GP) {
    return CallReturnKind::GPR1;
  }
  return CallReturnKind::UNKNOWN;
}

}  // namespace

void materialize_call_abi(
    hex::abi::Arm64AbiVariant variant,
    uint64_t call_target,
    const hex::abi::CallPrototype& proto,
    IrCallSiteMaterialization& out) {
  __builtin_memset(&out, 0, sizeof(out));
  out.variant = variant;
  out.call_target = call_target;
  out.ret.sret_reg = hex::abi::kNoReg;
  out.ret.swift_error_reg = hex::abi::kNoReg;
  out.call_inst_id = HEX_IR_NONE;
  for (uint32_t i = 0u; i < hex::abi::kMaxClassifierPieces; ++i) {
    out.ret.ir_value_ids[i] = HEX_IR_NONE;
  }

  hex::abi::ClassifiedCallArgs classified_args{};
  hex::abi::classify_arguments(variant, proto, classified_args);

  hex::abi::ClassifiedReturn classified_ret{};
  hex::abi::classify_call_return(variant, proto, classified_ret);

  out.partial = classified_args.partial || classified_ret.partial;
  out.stack_arg_bytes = classified_args.total_stack_bytes;

  // Materialize return binding.
  out.ret.kind = classify_return_kind(classified_ret);
  out.ret.reg_count = (classified_ret.reg_count <= hex::abi::kMaxClassifierPieces)
                          ? classified_ret.reg_count
                          : static_cast<uint8_t>(hex::abi::kMaxClassifierPieces);
  out.ret.bits = classified_ret.bits;
  out.ret.bytes = classified_ret.bytes;
  out.ret.sret_reg = classified_ret.hidden_result_ptr_reg;
  out.ret.swift_throws = classified_ret.swift_throws;
  out.ret.swift_error_reg = classified_ret.swift_error_reg;
  out.ret.is_hfa = (classified_ret.abi_class == hex::abi::AbiClass::HFA);
  out.ret.is_hva = (classified_ret.abi_class == hex::abi::AbiClass::HVA);
  out.ret.is_aggregate = classified_ret.aggregate;
  out.ret.is_fp = (classified_ret.abi_class == hex::abi::AbiClass::FP ||
                   classified_ret.abi_class == hex::abi::AbiClass::HFA ||
                   classified_ret.abi_class == hex::abi::AbiClass::HVA ||
                   classified_ret.abi_class == hex::abi::AbiClass::VECTOR);
  out.ret.is_signed = (proto.ret.is_signed == hex::abi::TriBool::TRUE_VAL);
  out.ret.elem_count = classified_ret.members;
  out.ret.elem_bits = classified_ret.element_bits;
  out.ret.partial = classified_ret.partial || classified_ret.unsupported;

  for (uint8_t i = 0u; i < classified_ret.reg_count && i < hex::abi::kMaxClassifierPieces; ++i) {
    out.ret.regs[i] = classified_ret.regs[i];
    if (classified_ret.regs[i].bank == hex::abi::RegBank::GP && classified_ret.regs[i].index < 31u) {
      out.gp_ret_mask |= (1u << classified_ret.regs[i].index);
    } else if (classified_ret.regs[i].bank == hex::abi::RegBank::FP && classified_ret.regs[i].index < 32u) {
      out.fp_ret_mask |= (1u << classified_ret.regs[i].index);
    }
  }
  if (out.ret.swift_throws && out.ret.swift_error_reg < 31u) {
    out.gp_ret_mask |= (1u << out.ret.swift_error_reg);
  }
  if (out.ret.kind == CallReturnKind::SRET_X8) {
    out.uses_x8_sret = true;
    out.gp_arg_mask |= (1u << 8);
  }

  // Materialize argument bindings (skipping variadic unknown speculative tail entries).
  for (uint32_t i = 0u; i < classified_args.arg_count && out.arg_count < hex::abi::kMaxClassifierArgs; ++i) {
    const hex::abi::ClassifiedArg& a = classified_args.args[i];
    if (a.index < 0 && a.possible && !a.must_use) {
      continue;
    }
    IrCallArgBinding b{};
    b.param_index = a.index;
    b.abi_class = a.abi_class;
    b.reg_count = (a.reg_count <= hex::abi::kMaxClassifierPieces)
                      ? a.reg_count
                      : static_cast<uint8_t>(hex::abi::kMaxClassifierPieces);
    b.stack_offset = a.stack_offset;
    b.bits = a.bits;
    b.bytes = a.bytes;
    // Some classifiers use variadic_anonymous to describe Darwin's forced
    // stack slots. Source-level anonymous status also follows the prototype
    // on AAPCS64, where the same operands can occupy GP/FP registers.
    const bool explicit_anonymous = proto.variadic && proto.args && a.index >= 0 &&
        static_cast<uint32_t>(a.index) < proto.arg_count &&
        (proto.args[a.index].variadic_param ||
         (proto.fixed_param_count >= 0 && a.index >= proto.fixed_param_count));
    b.is_variadic_anonymous = a.variadic_anonymous || explicit_anonymous;
    b.is_compact_darwin_slot = a.compact_darwin_slot;
    b.extension = a.extension;
    b.swift_role = a.swift_role;
    b.ir_value_id = HEX_IR_NONE;
    b.is_hfa = (a.abi_class == hex::abi::AbiClass::HFA);
    b.is_hva = (a.abi_class == hex::abi::AbiClass::HVA);
    b.is_aggregate = a.aggregate;
    b.is_fp = (a.abi_class == hex::abi::AbiClass::FP ||
               a.abi_class == hex::abi::AbiClass::HFA ||
               a.abi_class == hex::abi::AbiClass::HVA ||
               a.abi_class == hex::abi::AbiClass::VECTOR);
    b.is_signed = (a.index >= 0 && static_cast<uint32_t>(a.index) < proto.arg_count &&
                   proto.args != nullptr && infer_signed_from_type_desc(proto.args[a.index]));
    if (a.abi_class == hex::abi::AbiClass::POINTER && a.index >= 0 &&
        static_cast<uint32_t>(a.index) < proto.arg_count && proto.args) {
      b.scalar_pointee = scalar_pointee_from_desc(proto.args[a.index]);
    }
    b.elem_count = a.members;
    b.elem_bits = a.element_bits;

    for (uint8_t r = 0u; r < a.reg_count && r < hex::abi::kMaxClassifierPieces; ++r) {
      b.regs[r] = a.regs[r];
      if (a.regs[r].bank == hex::abi::RegBank::GP && a.regs[r].index < 31u) {
        out.gp_arg_mask |= (1u << a.regs[r].index);
      } else if (a.regs[r].bank == hex::abi::RegBank::FP && a.regs[r].index < 32u) {
        out.fp_arg_mask |= (1u << a.regs[r].index);
      }
    }

    if (a.swift_role != hex::abi::SwiftParamRole::NONE) {
      b.kind = CallArgBindingKind::SWIFT_DEDICATED;
    } else if (a.abi_class == hex::abi::AbiClass::AGGREGATE_INDIRECT_COPY) {
      b.kind = (a.location == hex::abi::ArgLocation::STACK)
                   ? CallArgBindingKind::INDIRECT_STACK
                   : CallArgBindingKind::INDIRECT_REG;
    } else if (a.location == hex::abi::ArgLocation::STACK) {
      b.kind = CallArgBindingKind::STACK;
    } else if (a.location == hex::abi::ArgLocation::REGISTER ||
               a.location == hex::abi::ArgLocation::REGISTERS) {
      if (a.reg_count <= 1u) b.kind = CallArgBindingKind::REG;
      else if (a.reg_count == 2u) b.kind = CallArgBindingKind::REG_PAIR;
      else b.kind = CallArgBindingKind::REG_MULTI;
    } else {
      b.kind = CallArgBindingKind::UNKNOWN;
    }

    out.args[out.arg_count++] = b;
  }

  // Implicit Swift error/async registers on throwing/async calls.
  if (classified_args.swift_throws) {
    out.gp_arg_mask |= (1u << 21);
  }
  if (classified_args.swift_async) {
    out.gp_arg_mask |= (1u << 22);
  }
}

HexStatus emit_call_abi_to_ir(
    hex::ir::IrStore& store,
    HexIrHandle ir_handle,
    uint32_t block_id,
    uint32_t next_var_id_start,
    IrCallSiteMaterialization& mat,
    uint32_t* out_next_var_id) {
  if (mat.arg_count > hex::abi::kMaxClassifierArgs) return HEX_ERR_INVALID_ARG;
  if (mat.ret.reg_count > hex::abi::kMaxClassifierPieces) return HEX_ERR_INVALID_ARG;
  for (uint32_t i = 0u; i < mat.arg_count; ++i) {
    if (mat.args[i].reg_count > hex::abi::kMaxClassifierPieces) return HEX_ERR_INVALID_ARG;
  }

  uint32_t next_var = next_var_id_start;
  constexpr uint32_t kMaxMatCallArgs = 1u + hex::abi::kMaxClassifierArgs * hex::abi::kMaxClassifierPieces;
  uint32_t emitted_args[kMaxMatCallArgs];
  uint32_t emitted_arg_count = 0u;

  // 1. If indirect sret via x8, materialize x8 state read before OP_CALL.
  if (mat.uses_x8_sret) {
    const uint32_t sret_var = next_var++;
    uint32_t inst_id = HEX_IR_NONE;
    const HexStatus st = store.add_inst(
        ir_handle, block_id, HEX_IR_OP_STATE_READ, 0u,
        sret_var, HEX_IR_NONE, HEX_IR_NONE, HEX_IR_NONE,
        8ULL, &inst_id);
    if (st != HEX_OK) return st;
    mat.ret.ir_value_ids[0] = sret_var;
    if (emitted_arg_count < kMaxMatCallArgs) emitted_args[emitted_arg_count++] = sret_var;
  }

  // 2. Materialize argument reads (register STATE_READ or stack LOAD [sp + offset]).
  uint32_t sp_var = HEX_IR_NONE;
  for (uint32_t i = 0u; i < mat.arg_count; ++i) {
    IrCallArgBinding& b = mat.args[i];
    if (b.kind == CallArgBindingKind::UNKNOWN) continue;

    if (b.kind == CallArgBindingKind::STACK || b.kind == CallArgBindingKind::INDIRECT_STACK) {
      if (sp_var == HEX_IR_NONE) {
        sp_var = next_var++;
        uint32_t sp_inst = HEX_IR_NONE;
        const HexStatus st = store.add_inst(
            ir_handle, block_id, HEX_IR_OP_STATE_READ, 0u,
            sp_var, HEX_IR_NONE, HEX_IR_NONE, HEX_IR_NONE,
            static_cast<uint64_t>(kIrRegSp), &sp_inst);
        if (st != HEX_OK) return st;
      }
      const uint32_t val_var = next_var++;
      const uint16_t flags = (b.bits > 0u && b.bits <= 32u) ? HEX_IR_FLAG_WIDTH32 : 0u;
      uint32_t load_inst = HEX_IR_NONE;
      const HexStatus st = store.add_inst(
          ir_handle, block_id, HEX_IR_OP_LOAD, flags,
          val_var, sp_var, HEX_IR_NONE, HEX_IR_NONE,
          static_cast<uint64_t>(b.stack_offset), &load_inst);
      if (st != HEX_OK) return st;
      b.ir_value_id = val_var;
      if (emitted_arg_count < kMaxMatCallArgs) emitted_args[emitted_arg_count++] = val_var;
    } else if (b.reg_count > 0u) {
      for (uint8_t r = 0u; r < b.reg_count && r < hex::abi::kMaxClassifierPieces; ++r) {
        const uint32_t reg_id = encode_ir_reg_id(b.regs[r]);
        const uint32_t val_var = next_var++;
        const uint16_t flags = (b.bits > 0u && b.bits <= 32u && b.reg_count == 1u)
                                   ? HEX_IR_FLAG_WIDTH32
                                   : 0u;
        uint32_t rd_inst = HEX_IR_NONE;
        const HexStatus st = store.add_inst(
            ir_handle, block_id, HEX_IR_OP_STATE_READ, flags,
            val_var, HEX_IR_NONE, HEX_IR_NONE, HEX_IR_NONE,
            static_cast<uint64_t>(reg_id), &rd_inst);
        if (st != HEX_OK) return st;
        if (r == 0u) {
          b.ir_value_id = val_var;
        }
        if (emitted_arg_count < kMaxMatCallArgs) emitted_args[emitted_arg_count++] = val_var;
      }
    }
  }

  // 3. Emit HEX_IR_OP_CALL.
  const uint32_t primary_ret_var =
      (mat.ret.kind != CallReturnKind::VOID && mat.ret.kind != CallReturnKind::SRET_X8 &&
       mat.ret.kind != CallReturnKind::UNKNOWN)
          ? next_var++
          : HEX_IR_NONE;
  const uint16_t call_flags =
      (mat.ret.bits > 0u && mat.ret.bits <= 32u && mat.ret.reg_count == 1u)
          ? HEX_IR_FLAG_WIDTH32
          : 0u;
  uint32_t call_id = HEX_IR_NONE;
  {
    const uint32_t a0 = (emitted_arg_count > 0u) ? emitted_args[0] : HEX_IR_NONE;
    const uint32_t a1 = (emitted_arg_count > 1u) ? emitted_args[1] : HEX_IR_NONE;
    const uint32_t a2 = (emitted_arg_count > 2u) ? emitted_args[2] : HEX_IR_NONE;
    const HexStatus st = store.add_inst(
        ir_handle, block_id, HEX_IR_OP_CALL, call_flags,
        primary_ret_var, a0, a1, a2,
        mat.call_target, &call_id);
    if (st != HEX_OK) return st;
    mat.call_inst_id = call_id;
  }

  // 3b. Chain any 4th+ arguments/pieces via aux_offset -> HEX_IR_OP_NOP continuation nodes.
  if (emitted_arg_count > 3u) {
    uint32_t prev_inst_id = call_id;
    for (uint32_t off = 3u; off < emitted_arg_count; off += 3u) {
      const uint32_t ca0 = emitted_args[off];
      const uint32_t ca1 = (off + 1u < emitted_arg_count) ? emitted_args[off + 1u] : HEX_IR_NONE;
      const uint32_t ca2 = (off + 2u < emitted_arg_count) ? emitted_args[off + 2u] : HEX_IR_NONE;
      uint32_t cont_id = HEX_IR_NONE;
      const HexStatus st = store.add_inst(
          ir_handle, block_id, HEX_IR_OP_NOP, 0u,
          HEX_IR_NONE, ca0, ca1, ca2,
          static_cast<uint64_t>(call_id), &cont_id);
      if (st != HEX_OK) return st;
      hex::ir::IrFunction* fn_mut = store.lookup_mut(ir_handle);
      if (!fn_mut || prev_inst_id >= fn_mut->insts.size()) return HEX_ERR_INVALID_ARG;
      fn_mut->insts[prev_inst_id].aux_offset = cont_id;
      prev_inst_id = cont_id;
    }
  }

  // 4. Emit return-value register writes (GPR1/GPR2/FP/HFA v0..v3/Swift multi x0..x3).
  if (mat.ret.kind != CallReturnKind::VOID &&
      mat.ret.kind != CallReturnKind::SRET_X8 &&
      mat.ret.kind != CallReturnKind::UNKNOWN) {
    for (uint8_t r = 0u; r < mat.ret.reg_count && r < hex::abi::kMaxClassifierPieces; ++r) {
      const uint32_t reg_id = encode_ir_reg_id(mat.ret.regs[r]);
      uint32_t ret_val = primary_ret_var;
      if (r > 0u) {
        ret_val = next_var++;
        uint32_t rd_inst = HEX_IR_NONE;
        const HexStatus rst = store.add_inst(
            ir_handle, block_id, HEX_IR_OP_STATE_READ, 0u,
            ret_val, HEX_IR_NONE, HEX_IR_NONE, HEX_IR_NONE,
            static_cast<uint64_t>(reg_id), &rd_inst);
        if (rst != HEX_OK) return rst;
      }
      mat.ret.ir_value_ids[r] = ret_val;
      uint32_t wr_inst = HEX_IR_NONE;
      const uint16_t wr_flags = (r == 0u) ? call_flags : 0u;
      const HexStatus st = store.add_inst(
          ir_handle, block_id, HEX_IR_OP_STATE_WRITE, wr_flags,
          HEX_IR_NONE, ret_val, HEX_IR_NONE, HEX_IR_NONE,
          static_cast<uint64_t>(reg_id), &wr_inst);
      if (st != HEX_OK) return st;
    }
  }

  // 5. If Swift throwing call, materialize x21 error output definition and state write.
  if (mat.ret.swift_throws && mat.ret.swift_error_reg == 21u) {
    const uint32_t err_var = next_var++;
    uint32_t rd_inst = HEX_IR_NONE;
    const HexStatus rst = store.add_inst(
        ir_handle, block_id, HEX_IR_OP_STATE_READ, 0u,
        err_var, HEX_IR_NONE, HEX_IR_NONE, HEX_IR_NONE,
        21ULL, &rd_inst);
    if (rst != HEX_OK) return rst;
    uint32_t wr_inst = HEX_IR_NONE;
    const HexStatus st = store.add_inst(
        ir_handle, block_id, HEX_IR_OP_STATE_WRITE, 0u,
        HEX_IR_NONE, err_var, HEX_IR_NONE, HEX_IR_NONE,
        21ULL, &wr_inst);
    if (st != HEX_OK) return st;
  }

  if (out_next_var_id) *out_next_var_id = next_var;
  return HEX_OK;
}

}  // namespace ir
}  // namespace decomp
}  // namespace hex
