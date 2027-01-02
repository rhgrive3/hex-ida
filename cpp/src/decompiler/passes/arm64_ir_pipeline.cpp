#include "semantics/resident_ir.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_objc_swift.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/known_call_sigs_table.hpp"
#include "decompiler/user_context_apply.hpp"
#include "engine_runtime.hpp"
#include "hex_core/hex_core.hpp"

namespace hex::decompiler::passes {

namespace {

static hex::Arena* g_ir_scratch_arena = nullptr;

static constexpr uint32_t kMaxWords = hex::decompiler::ir::kMaxSsaWords;
static constexpr uint32_t kMaxNormNameLen = 128u;
// User call prototype flag: a verified import may resolve a known library symbol.
static constexpr uint8_t kCallProtoInferred = 1u << 1u;
static constexpr uint8_t kCallProtoVerifiedImport = 1u << 2u;

static inline bool is_ascii_digit(char c) {
  return c >= '0' && c <= '9';
}

static inline bool is_ident_char(char c) {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') || c == '_';
}

// #10016, test_resume_outgoing_error. A receiver update may return either
// entry X21 or an allocated error. Identify the physical call chain before
// SSA merges the two paths. The ABI pass separately verifies the snapshots,
// the X19 reaching definitions, the frame, and every edge to the return.
static bool infer_error_transfer(const uint32_t* words, uint32_t n, uint64_t base,
                                 hex::decompiler::ir::ErrorTransfer* out) {
  using namespace hex::decompiler::ir;
  if (n < 16u || words[1] != 0xa9017bfdu || words[2] != 0x910043fdu) return false;
  uint32_t calls[4]{}, count = 0u, restore = n, save = n;
  for (uint32_t i = 3u; i < n; ++i) {
    const uint32_t word = words[i];
    if ((word >> 26u) == 0x25u) {  // BL
      if (count == 4u) return false;
      calls[count++] = i;
    }
    if (word == 0xaa1503f3u) {  // mov x19,x21
      if (save != n) return false;
      save = i;
    }
    if (word == 0xaa1303f5u) {  // mov x21,x19
      if (restore != n) return false;
      restore = i - 1u;
    }
  }
  if (count != 4u || restore > n - 5u || save >= calls[3] ||
      calls[3] + 1u != restore || calls[2] + 1u >= calls[3] ||
      words[calls[1] + 1u] != 0xaa0003f3u || words[calls[2] - 1u] != 0xaa0003f5u)
    return false;

  // Reject entry into the middle of the allocation/notification sequence.
  // In particular a jump over the payload store can leave X0 and X21 equal
  // at the call but notify the runtime with an uninitialized payload.
  bool payload = false, updates_receiver = false;
  for (uint32_t i = 3u; i < n; ++i) {
    DecInsn d{};
    if (!decode_arm64_for_lifting(words[i], base + 4ull * i, base, n, &d)) return false;
    if (d.kind == DEC_MEM_STORE && d.rn == 20u) updates_receiver = true;
    if (i > calls[1] && i < calls[2] && d.kind == DEC_MEM_STORE &&
        d.rn == 1u && d.addr_mode == ADDR_UNSIGNED_OFFSET) payload = true;
    if (i == calls[2] + 1u && (d.kind != DEC_B || d.target_idx != restore)) return false;
    switch (d.kind) {
      case DEC_BR: case DEC_BLR: case DEC_B_TAIL: return false;
      case DEC_RET:
        if (i != restore + 4u) return false;
        break;
      case DEC_B: case DEC_B_COND: case DEC_TBZ: case DEC_TBNZ: case DEC_CBZ: case DEC_CBNZ:
        if (d.target_idx < 3u || d.target_idx >= n ||
            (d.target_idx > calls[0] && d.target_idx <= calls[2] + 1u) ||
            (d.target_idx > restore && d.target_idx <= restore + 4u))
          return false;
        break;
      default: break;
    }
  }
  if (!payload || !updates_receiver) return false;
  *out = {save, calls[1], calls[2], restore};
  return true;
}

static inline bool is_swift_abi_symbol_name(const char* name, uint32_t len) {
  if (!name || len < 2u) return false;
  if (name[0] == '$' && (name[1] == 's' || name[1] == 'S' || name[1] == 'e')) return true;
  if (len >= 3u && name[0] == '_' && name[1] == '$' && (name[2] == 's' || name[2] == 'S' || name[2] == 'e')) return true;
  if (len >= 3u && name[0] == '_' && name[1] == 'T' && name[2] == '0') return true;
  if (len >= 4u && name[0] == '_' && name[1] == '_' && name[2] == 'T' && name[3] == '0') return true;
  if (len >= 7u && name[0] == '_' && name[1] == '_' && name[2] == 's' &&
      name[3] == 'w' && name[4] == 'i' && name[5] == 'f' && name[6] == 't') return true;
  return false;
}

// REG-SUB-NAME-CASE: function 0x101AA6418 printed itself as `sub_101aa6418`
// while its callers and every list in the UI say `sub_101AA6418`, so a copied
// name found nothing.
// Regression: test_default_name_is_upper_case in cpp/tests/test_ir_decompile_native.cpp.
static bool format_default_sub_name(uint64_t base_addr, char* out, uint32_t cap, uint32_t* out_len) {
  static constexpr char kHex[] = "0123456789ABCDEF";
  char digits[16];
  uint32_t n = 0u;
  uint64_t v = base_addr;
  do {
    digits[n++] = kHex[v & 0xFu];
    v >>= 4u;
  } while (v != 0ULL && n < 16u);
  const uint32_t total = 4u + n;
  if (total + 1u > cap) return false;
  out[0] = 's';
  out[1] = 'u';
  out[2] = 'b';
  out[3] = '_';
  for (uint32_t i = 0u; i < n; ++i) {
    out[4u + i] = digits[n - 1u - i];
  }
  out[total] = '\0';
  *out_len = total;
  return true;
}

static bool normalize_func_name(const char* raw, uint32_t raw_len, uint64_t base_addr, bool cut_long,
                                char* out, uint32_t cap, uint32_t* out_len) {
  if (!raw || raw_len == 0u) {
    return format_default_sub_name(base_addr, out, cap, out_len);
  }
  // Allow ObjC method names like "-[Foo bar:]" by sanitizing into a valid C identifier
  // (raw name is still forwarded to ir_objc_swift for ObjC lowering).
  uint32_t start = 0u;
  while (start < raw_len && raw[start] == '_') ++start;
  uint32_t rem = raw_len - start;
  // REG-LONG-FUNCTION-NAME (test_objc_dispatch_display_native): five selector
  // parts, or a Swift symbol with generics, pass 128 characters easily. That
  // rejected the whole function. The only renderer cuts the name and ends it
  // with a hash of all of it, so that two functions stay apart. A cut name
  // links nothing, so C for a compiler still refuses it.
  char hash[9];
  const bool cut = cut_long && rem > kMaxNormNameLen;
  if (cut) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0u; i < rem; ++i) h = (h ^ static_cast<uint8_t>(raw[start + i])) * 16777619u;
    hash[0] = '_';
    for (uint32_t i = 0u; i < 8u; ++i) hash[i + 1u] = "0123456789abcdef"[(h >> (28u - 4u * i)) & 15u];
    rem = kMaxNormNameLen;
  }
  if (rem == 0u || rem > kMaxNormNameLen || rem + 1u > cap) return false;
  for (uint32_t i = 0u; i < rem; ++i) {
    out[i] = is_ident_char(raw[start + i]) ? raw[start + i] : '_';
  }
  if (cut) for (uint32_t i = 0u; i < 9u; ++i) out[rem - 9u + i] = hash[i];
  out[rem] = '\0';
  if (is_ascii_digit(out[0])) return false;
  *out_len = rem;
  return true;
}

static hex::abi::TypeDesc make_param_type_desc(uint8_t pk) {
  hex::abi::TypeDesc t{};
  switch (pk) {
    case hex_known_sigs::PK_INT:
      t.type_name = "int";
      t.bits = 32u;
      t.bytes = 4u;
      t.is_signed = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::PK_LONG:
      t.type_name = "int64_t";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_signed = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::PK_SIZE:
      t.type_name = "size_t";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_signed = hex::abi::TriBool::FALSE_VAL;
      break;
    case hex_known_sigs::PK_PTR:
      t.type_name = "void *";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_pointer = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::PK_DOUBLE:
      t.type_name = "double";
      t.bits = 64u;
      t.bytes = 8u;
      break;
    case hex_known_sigs::PK_FLOAT:
      t.type_name = "float";
      t.bits = 32u;
      t.bytes = 4u;
      break;
    case hex_known_sigs::PK_UINT:
      t.type_name = "uint32_t";
      t.bits = 32u;
      t.bytes = 4u;
      t.is_signed = hex::abi::TriBool::FALSE_VAL;
      break;
    case hex_known_sigs::PK_CHAR:
      t.type_name = "int8_t";
      t.bits = 8u;
      t.bytes = 1u;
      t.is_signed = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::PK_UINT64:
    default:
      t.type_name = "uint64_t";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_signed = hex::abi::TriBool::FALSE_VAL;
      break;
  }
  return t;
}

static hex::abi::TypeDesc make_ret_type_desc(uint8_t rk) {
  hex::abi::TypeDesc t{};
  switch (rk) {
    case hex_known_sigs::RET_VOID:
      t.type_name = "void";
      t.is_void = true;
      break;
    case hex_known_sigs::RET_INT:
      t.type_name = "int";
      t.bits = 32u;
      t.bytes = 4u;
      t.is_signed = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::RET_LONG:
      t.type_name = "int64_t";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_signed = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::RET_SIZE:
      t.type_name = "size_t";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_signed = hex::abi::TriBool::FALSE_VAL;
      break;
    case hex_known_sigs::RET_PTR:
      t.type_name = "void *";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_pointer = hex::abi::TriBool::TRUE_VAL;
      break;
    case hex_known_sigs::RET_DOUBLE:
      t.type_name = "double";
      t.bits = 64u;
      t.bytes = 8u;
      break;
    case hex_known_sigs::RET_FLOAT:
      t.type_name = "float";
      t.bits = 32u;
      t.bytes = 4u;
      break;
    case hex_known_sigs::RET_UINT:
      t.type_name = "uint32_t";
      t.bits = 32u;
      t.bytes = 4u;
      t.is_signed = hex::abi::TriBool::FALSE_VAL;
      break;
    case hex_known_sigs::RET_UINT64:
    default:
      t.type_name = "uint64_t";
      t.bits = 64u;
      t.bytes = 8u;
      t.is_signed = hex::abi::TriBool::FALSE_VAL;
      break;
  }
  return t;
}

static bool has_prefix_at(const char* s, uint32_t pos, const char* pfx, uint32_t pfx_len) {
  for (uint32_t i = 0u; i < pfx_len; ++i) {
    if (s[pos + i] == '\0' || s[pos + i] != pfx[i]) return false;
  }
  return true;
}

// B5-003 (test_known_sigs_call_abi_native): normalize plt._j0f@PLT
// exactly once for both tables. An underscore alone is not evidence
// for the import-only math fallback.
struct LibraryName {
  const char* data;
  uint32_t len;
  bool decorated;
};

static LibraryName normalize_library_name(const char* raw) {
  uint32_t start = 0u;
  if (has_prefix_at(raw, start, "sym.imp.", 8u)) start += 8u;
  else if (has_prefix_at(raw, start, "imp.", 4u)) start += 4u;
  else if (has_prefix_at(raw, start, "plt.", 4u)) start += 4u;
  else if (has_prefix_at(raw, start, "__imp_", 6u)) start += 6u;
  else if (has_prefix_at(raw, start, "j_", 2u)) start += 2u;
  const bool decorated = start != 0u;
  while (raw[start] == '_') ++start;
  uint32_t end = start;
  while (raw[end] != '\0' && raw[end] != '@') ++end;
  return {raw + start, end - start, decorated};
}

static const hex_known_sigs::KnownSig* lookup_known_sig_by_name(const LibraryName& name) {
  const uint32_t len = name.len;
  if (len == 0u) return nullptr;
  const char* s = name.data;
  constexpr uint32_t kCount = static_cast<uint32_t>(
      sizeof(hex_known_sigs::kSigs) / sizeof(hex_known_sigs::kSigs[0]));
  uint32_t lo = 0u;
  uint32_t hi = kCount;
  while (lo < hi) {
    const uint32_t mid = lo + ((hi - lo) >> 1u);
    const hex_known_sigs::KnownSig& e = hex_known_sigs::kSigs[mid];
    const uint32_t min_len = (len < e.name_len) ? len : static_cast<uint32_t>(e.name_len);
    int cmp = 0;
    for (uint32_t i = 0u; i < min_len; ++i) {
      const uint8_t ca = static_cast<uint8_t>(s[i]);
      const uint8_t cb = static_cast<uint8_t>(e.name[i]);
      if (ca != cb) {
        cmp = (ca < cb) ? -1 : 1;
        break;
      }
    }
    if (cmp == 0 && len != e.name_len) {
      cmp = (len < e.name_len) ? -1 : 1;
    }
    if (cmp == 0) return &e;
    if (cmp < 0) hi = mid;
    else lo = mid + 1u;
  }
  return nullptr;
}

struct UserCtxProtoLookupState {
  bool display = false;
  bool skip_guesses = false;  // See REG-GUESSED-PROTO-RETRY.
  const hex::decompiler::UserDecompileContext* uctx = nullptr;
  hex::abi::TypeDesc arg_buf[HEX_USER_CTX_MAX_CALL_PROTO_ARGS];
};

static bool fill_proto_from_entry(
    UserCtxProtoLookupState* st, const hex::decompiler::CallProtoEntry* pe, hex::abi::CallPrototype* out) {
  const uint32_t clamped_arg_count =
      (pe->arg_count < HEX_USER_CTX_MAX_CALL_PROTO_ARGS)
          ? pe->arg_count
          : static_cast<uint32_t>(HEX_USER_CTX_MAX_CALL_PROTO_ARGS);
  *out = hex::abi::CallPrototype{};
  out->has_args = true;
  out->arg_count = clamped_arg_count;
  out->variadic = (pe->proto_flags & 1u) != 0u;
  out->fixed_param_count = out->variadic ? static_cast<int32_t>(clamped_arg_count) : -1;
  for (uint32_t i = 0u; i < clamped_arg_count; ++i) {
    st->arg_buf[i] = make_param_type_desc(pe->arg_kinds[i]);
  }
  out->args = (clamped_arg_count > 0u) ? st->arg_buf : nullptr;
  // REG-MACHO-PRINTF: only X0 is fixed. The two optional argument types
  // come from the checked literal, never the number of live stack slots.
  if (st->display && pe->verified_printf) {
    out->library_proto = true;
    out->fixed_param_count = 1;
    for (uint32_t i = 0; i < clamped_arg_count; ++i)
      if (pe->arg_kinds[i] == hex_known_sigs::PK_PTR) st->arg_buf[i].type_name = "const char *";
  }
  // REG-ARM64-SPILL-PAIR (test_spilled_word_leaf): an inferred input
  // mask with RET_NONE proves no result shape. Even a uint64_t placeholder
  // would reject a caller reading both X0 and X1 after BL.
  const bool inferred = (pe->proto_flags & kCallProtoInferred) != 0u;
  out->has_return = !inferred || pe->ret_kind != hex_known_sigs::RET_NONE;
  if (out->has_return) out->ret = make_ret_type_desc(pe->ret_kind);
  // REG-OBJC-CLASS-ABI (decompile-engine-field): B40@0:8@16@24@32
  // declares an unsigned byte in W0, not an arbitrary full-width UINT.
  if (st->display && pe->proto_flags == 8u && pe->ret_kind == hex_known_sigs::RET_UINT) {
    out->ret.bits = 8u;
    out->ret.bytes = 1u;
    out->ret.type_name = "bool";
  }
  out->callee_inferred = inferred && pe->leaf_evidence;
  out->word_accessor = out->callee_inferred && pe->word_accessor;
  out->proven_leaf = out->callee_inferred && pe->proven_leaf;
  out->caller_inferred = inferred && !out->callee_inferred;
  out->leaf_gp_writes = pe->leaf_gp_writes;
  out->leaf_gp_defined = pe->leaf_gp_defined;
  return true;
}

// #10312 (test_session_wrapper_contract): CallProtoEntry only describes
// explicit parameters. A verified import can independently establish the
// hidden AAPCS64 result buffer even when the entry claims a scalar return.
static bool verified_indirect_result(const UserDecompileContext& ctx, uint64_t target,
                                     const char* verified_name, hex::abi::TypeDesc* ret = nullptr) {
  // Transitive stubs may have a verified ABI without a registered name.
  // Preserve this evidence before the address-based deduplication below.
  const auto* extras = static_cast<const ir::Arm64KnownCallee*>(ctx.extra_known_callees);
  for (uint32_t i = 0u; extras && i < ctx.extra_known_callee_count; ++i) {
    if (extras[i].target == target && (extras[i].reads & (1ULL << 8u))) {
      if (ret) {
        *ret = hex::abi::TypeDesc{};
        ret->indirect_result = true;
        ret->abi_class_hint = "indirect";
      }
      return true;
    }
  }
  if (!verified_name) return false;
  hex::abi::CallPrototype proto{};
  hex::abi::TypeDesc args[8]{};
  if (!resolve_known_library_call_proto(verified_name, &proto, args, 8u, true) ||
      !proto.has_return || !proto.ret.indirect_result) return false;
  if (ret) *ret = proto.ret;
  return true;
}

static bool resolve_user_ctx_call_proto(
    void* user, uint64_t target, uint32_t /*call_inst_id*/, hex::abi::CallPrototype* out) {
  UserCtxProtoLookupState* st = static_cast<UserCtxProtoLookupState*>(user);
  if (!st || !st->uctx || !out || target == 0ULL) return false;

  const hex::decompiler::CallProtoEntry* pe = st->uctx->lookup_call_proto(target);
  // Explicit user call prototypes (proto_flags bit 1 clear) take highest priority.
  if (pe && (pe->proto_flags & kCallProtoInferred) == 0u) {
    if (!fill_proto_from_entry(st, pe, out)) return false;
    const auto* sym = (pe->proto_flags & kCallProtoVerifiedImport) ? st->uctx->lookup_name(target) : nullptr;
    verified_indirect_result(*st->uctx, target, sym, &out->ret);
    return true;
  }

  const bool has_entry = pe != nullptr;
  if (st->skip_guesses && pe && pe->proto_flags == kCallProtoInferred && !pe->leaf_evidence) pe = nullptr;

  // Known C/POSIX/ObjC/Swift library signatures override caller-inferred prototypes.
  const char* sym = st->uctx->lookup_name(target);
  if (resolve_known_library_call_proto(
          sym, out, st->arg_buf, static_cast<uint32_t>(HEX_USER_CTX_MAX_CALL_PROTO_ARGS),
          pe && (pe->proto_flags & kCallProtoVerifiedImport) != 0u)) {
    // PR #10186, comment 5057967506 (test_import_tail_returns): notes.names
    // can supply a label such as strlen without any prototype entry. Keep
    // its display hint distinguishable from an independent declaration.
    out->name_only = !has_entry;
    return true;
  }

  // #10201 (test_arm64_objc_emit_native): for imp___stubs___objc_msgSend$foo:
  // with X2=3, the scan stops at X0 for a forwarded receiver or X1 for
  // a local one. Neither prefix binds the method ABI. Keep X2 in SSA for
  // [a1 foo:3] or [1 foo:3] and preserve explicit and callee evidence.
  if (pe && pe->proto_flags == kCallProtoInferred && !pe->leaf_evidence &&
      (pe->arg_count == 0u ||
       (pe->arg_count == 1u && pe->arg_kinds[0] == hex_known_sigs::PK_UINT64)) &&
      pe->ret_kind == hex_known_sigs::RET_UINT64 && sym &&
      (!hex::decompiler::ir::objc_msgsend_stub_selector(sym).empty() ||
       // REG-SELREF: a forwarded X0 makes the scan stop before LDR X1
       // even for plain objc_msgSend. Let SSA check the actual selector
       // slot (decompile-engine-field, test_objc_dispatch_display_native).
       (st->display && st->uctx->selref_count &&
        (hex::StringView(sym) == "_objc_msgSend" || hex::StringView(sym) == "objc_msgSend")))) {
    return false;
  }

  // #10212 (test_objc_dispatch_display_native): FMOV D0,#1.0
  // before B objc_msgSend$update: is only a caller observation. The
  // forwarded X0 receiver must remain available to untyped SSA lowering.
  if (st->display && sym && pe && pe->proto_flags == kCallProtoInferred && !pe->leaf_evidence &&
      pe->arg_count == 1u && pe->arg_kinds[0] == hex_known_sigs::PK_DOUBLE &&
      pe->ret_kind == hex_known_sigs::RET_UINT64) {
    const auto sel = hex::decompiler::ir::objc_msgsend_stub_selector(sym);
    if (!sel.empty() && sel.find(':') == sel.size() - 1u) return false;
  }

  // REG-FOUNDATION-ARITY (test_objc_dispatch_display_native): X3 from
  // application:didFinishLaunchingWithOptions: is not a fourth argument
  // to this Foundation API. Only refine the caller's speculative GP prefix.
  if (st->display && pe && pe->proto_flags == kCallProtoInferred && !pe->leaf_evidence &&
      pe->arg_count == 4u && sym && (hex::StringView(sym) == "_NSSearchPathForDirectoriesInDomains" ||
                                    hex::StringView(sym) == "NSSearchPathForDirectoriesInDomains")) {
    for (unsigned i = 0; i < 4u; ++i)
      if (pe->arg_kinds[i] != hex_known_sigs::PK_UINT64) return fill_proto_from_entry(st, pe, out);
    auto hint = *pe;
    hint.arg_count = 3u;
    return fill_proto_from_entry(st, &hint, out);
  }
  // Fallback to caller-inferred prototype (proto_flags bit 1 set).
  if (pe) {
    return fill_proto_from_entry(st, pe, out);
  }
  return false;
}

static HexStatus try_emit_arm64_ir_pipeline_impl(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags,
    const hex::decompiler::UserDecompileContext* session_uctx,
    const hex::til::TilView* session_til,
    const hex::decompiler::AbiProfile* session_abi,
    hex::decompiler::WorkBudget* session_budget,
    hex::decompiler::RodataSlice* rodata,
    const hex::decompiler::CalleeCode* callee_code,
    hex::Span<const uint8_t> display_elf,
    hex::Arena& emit_arena,
    hex::Arena* scratch_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count,
    bool* out_user_ctx_applied,
    uint32_t* out_loss_flags, uint64_t* out_uncertain_call_pc = nullptr) {
  if (!words || word_count == 0u || word_count > kMaxWords || !out_text || !out_text_len) {
    return HEX_ERR_UNSUPPORTED;
  }
  if (static_cast<uint64_t>(word_count) * 4ULL > UINT64_MAX - base_addr) {
    return HEX_ERR_UNSUPPORTED;
  }
  // Phase 6: HEX_EMIT_FLAG_JS_PARITY is a no-op on ARM64.
  if ((emit_flags & HEX_EMIT_FLAG_DISABLE_IR_PIPELINE) != 0u) {
    return HEX_ERR_UNSUPPORTED;
  }

  char norm_name[kMaxNormNameLen + 1u];
  uint32_t norm_name_len = 0u;
  if (!normalize_func_name(func_name_utf8, func_name_len, base_addr,
                           (emit_flags & (HEX_EMIT_FLAG_RECOMPILE_C | HEX_EMIT_FLAG_SOLE_RENDERER)) == HEX_EMIT_FLAG_SOLE_RENDERER,
                           norm_name, sizeof(norm_name), &norm_name_len)) {
    return HEX_ERR_UNSUPPORTED;
  }

  // Unified ARM64 IR v2 Pipeline:
  //   build_and_optimize_arm64_ssa -> materialize_ssa_call_sites ->
  //   propagate_ssa_types -> run_ir_c_backend (with types / call_abi / TypeEnv / user_context / til).
  // Applies UserDecompileContext natively inside ir_naming / ir_objc_swift (no post-hoc text pass).
  const bool is_swift =
      ((emit_flags & HEX_EMIT_FLAG_SWIFT_ABI) != 0u) ||
      (session_abi && session_abi->swift_abi) ||
      is_swift_abi_symbol_name(func_name_utf8, func_name_len);
  hex::abi::Arm64AbiVariant abi_variant = hex::decompiler::abi_variant_of(session_abi);
  if (is_swift) {
    abi_variant = hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64;
  }

  const hex::decompiler::UserDecompileContext* uctx_ptr = session_uctx;
  if (!uctx_ptr) {
    const auto& active_uctx = hex::decompiler::active_user_decompile_context();
    if (hex::decompiler::user_context_is_active(active_uctx)) {
      uctx_ptr = &active_uctx;
    }
  }

  hex::decompiler::ir::IrV2Inputs v2_in{};
  v2_in.words = words;
  v2_in.word_count = word_count;
  v2_in.base_addr = base_addr;
  v2_in.name = norm_name;
  v2_in.name_len = norm_name_len;
  v2_in.raw_name = (func_name_utf8 && func_name_len > 0u) ? func_name_utf8 : norm_name;
  v2_in.raw_name_len = (func_name_utf8 && func_name_len > 0u) ? func_name_len : norm_name_len;
  v2_in.abi_variant = abi_variant;
  v2_in.swift_abi = is_swift;
  UserCtxProtoLookupState proto_state{};
  proto_state.display = !(emit_flags & HEX_EMIT_FLAG_RECOMPILE_C);
  hex::decompiler::ir::SsaCallProtoLookup proto_lookup{};
  if (uctx_ptr) {
    proto_state.uctx = uctx_ptr;
    proto_lookup.resolve = resolve_user_ctx_call_proto;
    proto_lookup.user = &proto_state;
    v2_in.protos = &proto_lookup;
  }
  v2_in.user_ctx = uctx_ptr;
  v2_in.display_elf = display_elf;
  v2_in.til = session_til;
  v2_in.budget = session_budget;
  if (rodata && rodata->bytes) {
    v2_in.read_mem = hex::decompiler::RodataSlice::read;
    v2_in.read_mem_user = rodata;
  }
  if (callee_code && callee_code->count > 0u) {
    v2_in.callee_code_regions = callee_code->regions;
    v2_in.callee_code_count = callee_code->count;
  }
  v2_in.emit_stdint_header = true;
  v2_in.emit_unk_extern_decls = true;
  v2_in.output_intent = (emit_flags & HEX_EMIT_FLAG_RECOMPILE_C) != 0u
      ? decltype(v2_in.output_intent)::Recompile : decltype(v2_in.output_intent)::Display;
  v2_in.fold_global_addresses = (emit_flags & HEX_EMIT_FLAG_FOLD_GLOBALS) != 0u;
  v2_in.sole_renderer = (emit_flags & HEX_EMIT_FLAG_SOLE_RENDERER) != 0u && proto_state.display;
  v2_in.display_objc_void_method = (emit_flags & HEX_EMIT_FLAG_OBJC_VOID_METHOD) != 0u && !is_swift;

  hex::decompiler::ir::ErrorTransfer transfer{};
  if (v2_in.output_intent == hex::decompiler::ir::IrV2OutputIntent::Recompile &&
      abi_variant == hex::abi::Arm64AbiVariant::AAPCS64 && !uctx_ptr &&
      infer_error_transfer(words, word_count, base_addr, &transfer))
    v2_in.error_transfer = &transfer;

  const size_t emit_mark = emit_arena.used();
  hex::decompiler::ir::IrV2Result v2_res{};
  HexStatus v2_st = HEX_ERR_UNSUPPORTED;

  // B5-004 (test_session_callee_code): when emit also supplies scratch,
  // a mapped callee ignoring X1 still proves the same argument gap.
  // Reserve the temporary region before either analysis or retry.
  hex::Arena sub_out, sub_scratch;
  hex::Arena* output = &emit_arena;
  size_t out_start = emit_mark;
  if (!scratch_arena || scratch_arena == &emit_arena) {
    // C1-CAND-002 (test_decomp_session_native): keep persistent output
    // at the low end. The scratch tail can be reused after either attempt.
    const size_t avail = emit_arena.capacity() - emit_mark;
    const size_t out_bytes = (avail / 2u) & ~static_cast<size_t>(15u);
    if (out_bytes < 1024u) return HEX_ERR_OOM;
    auto* buf = static_cast<uint8_t*>(emit_arena.alloc_bytes(out_bytes, 16u));
    if (!buf) return HEX_ERR_OOM;
    out_start = emit_arena.used() - out_bytes;
    sub_out.init_fixed(buf, out_bytes);
    sub_scratch.init_fixed(buf + out_bytes, emit_arena.capacity() - emit_arena.used());
    scratch_arena = &sub_scratch;
    output = &sub_out;
  }
  {
    const size_t attempt_mark = output->used();
    hex::ArenaScope scratch_scope(*scratch_arena);
    // Reclaim even the target list if the caller is a leaf, analysis
    // cannot run, or we have to retry without the optional evidence.
    const size_t scratch_mark = scratch_arena->used();
    bool has_self_bl = false;
    if (words && word_count > 0u && base_addr != 0u) {
      for (uint32_t wi = 0u; wi < word_count; ++wi) {
        const uint32_t w = words[wi];
        if ((w >> 26u) == 0x25u) {
          int64_t imm = static_cast<int64_t>(w & 0x3FFFFFFu);
          if (imm & 0x2000000) imm -= 0x4000000;
          if (base_addr + 4u * static_cast<uint64_t>(wi) + static_cast<uint64_t>(imm * 4) == base_addr) {
            has_self_bl = true;
            break;
          }
        }
      }
    }
    if ((callee_code && callee_code->count) || has_self_bl) {
      constexpr uint32_t kMaxTargets = 1024u;
      const auto cap = word_count < kMaxTargets ? word_count : kMaxTargets;
      auto* targets = scratch_arena->alloc<uint64_t>(cap);
      const auto n = targets ? hex::decompiler::ir::collect_arm64_direct_targets(
          words, word_count, base_addr, targets, cap) : 0u;
      auto* reads = n ? scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(n) : nullptr;
      hex::decompiler::ir::Arm64KnownCallee* known = nullptr;
      uint32_t known_count = 0u;
      // #10312: a global prototype must never mask a session's own mapped body.
      const uint32_t extra_cnt = (uctx_ptr && uctx_ptr->extra_known_callees)
                                     ? uctx_ptr->extra_known_callee_count : 0u;
      if (reads && uctx_ptr && (uctx_ptr->call_proto_count || extra_cnt || uctx_ptr->name_count)) {
        const auto& ctx = *uctx_ptr;
        known = scratch_arena->alloc<hex::decompiler::ir::Arm64KnownCallee>(
            ctx.call_proto_count + extra_cnt + ctx.name_count);
        if (known) {
          for (uint32_t pi = 0u; pi < ctx.call_proto_count; ++pi) {
            if (summarize_explicit_arm64_callee(ctx, ctx.call_protos[pi], known[known_count]))
              ++known_count;
          }
          if (extra_cnt > 0u) {
            const auto* extras = static_cast<const hex::decompiler::ir::Arm64KnownCallee*>(ctx.extra_known_callees);
            for (uint32_t ei = 0u; ei < extra_cnt; ++ei) {
              if (!extras[ei].target) continue;
              bool dup = false;
              for (uint32_t ki = 0u; ki < known_count; ++ki) {
                if (known[ki].target == extras[ei].target) { dup = true; break; }
              }
              if (!dup) known[known_count++] = extras[ei];
            }
          }
          // Known noreturn imports (e.g. ___stack_chk_fail, _abort, _exit) live in
          // ctx.names rather than ctx.call_protos. Supply their exact non-variadic
          // signature so cold failure paths do not poison caller reads with V0..V7.
          for (uint32_t ni = 0u; ni < ctx.name_count; ++ni) {
            const auto& ne = ctx.names[ni];
            // #10312 test_round1_hardening_negative_controls: a user label
            // such as "_printf" alone cannot override the mapped instructions.
            const auto* evidence = ctx.lookup_call_proto(ne.addr);
            if (!evidence || !(evidence->proto_flags & kCallProtoVerifiedImport)) continue;
            if (!ne.addr || ne.name_len == 0u) continue;
            bool dup = false;
            for (uint32_t ki = 0u; ki < known_count; ++ki) {
              if (known[ki].target == ne.addr) { dup = true; break; }
            }
            if (dup) continue;
            const hex::StringView raw_nsv(ne.name, ne.name_len);
            if (raw_nsv == "_swift_getSingletonMetadata" || raw_nsv == "swift_getSingletonMetadata") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x3ULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_swift_allocError" || raw_nsv == "swift_allocError") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0xFULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_swift_getAssociatedTypeWitness" || raw_nsv == "swift_getAssociatedTypeWitness") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x1FULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_swift_getGenericMetadata" || raw_nsv == "swift_getGenericMetadata") {
              // Swift 5+ runtime ABI (C calling convention):
              // MetadataResponse swift_getGenericMetadata(MetadataRequest req, const void *const *args,
              //                                           const TypeContextDescriptor *desc)
              // Reads x0, x1, x2; returns {Metadata*, MetadataState} in x0, x1.
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x7ULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_swift_updateClassMetadata2" || raw_nsv == "swift_updateClassMetadata2") {
              // MetadataDependency swift_updateClassMetadata2(ClassMetadata *self, ClassLayoutFlags flags,
              //                                               size_t numFields, const TypeLayout * const *fieldTypes,
              //                                               size_t *fieldOffsets)
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x1FULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_$sSDMa") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0xFULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_$sSqMa" || raw_nsv == "_$sSaMa") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x3ULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "_$s10Foundation3URLVMa" || raw_nsv == "_$s8Dispatch0A3QoSVMa" ||
                raw_nsv == "_$s10Foundation4DateVMa" || raw_nsv == "_$s8Dispatch0A13WorkItemFlagsVMa" ||
                raw_nsv == "_$s10Foundation10URLRequestVMa" ||
                raw_nsv == "_$sSo17OS_dispatch_queueC8DispatchE20AutoreleaseFrequencyOMa" ||
                raw_nsv == "_$sSo17OS_dispatch_queueC8DispatchE10AttributesVMa" ||
                raw_nsv == "_$s10Foundation11JSONEncoderCMa" || raw_nsv == "_$ss25FloatingPointRoundingRuleOMa" ||
                raw_nsv == "_$s10Foundation4UUIDVMa" || raw_nsv == "_$s10Foundation11JSONDecoderCMa" ||
                raw_nsv == "_$sSS10FoundationE8EncodingVMa" || raw_nsv == "_$s9CryptoKit0aB5ErrorOMa" ||
                raw_nsv == "_$s8Dispatch0A4TimeVMa" || raw_nsv == "_$s7Network13NWPathMonitorCMa" ||
                raw_nsv == "_$s10Foundation12CharacterSetVMa" || raw_nsv == "_$s10Foundation6LocaleVMa" ||
                raw_nsv == "_$sScMMa") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x1ULL, 0x3ULL, false, 0u, false, false};
              continue;
            }
            if (raw_nsv == "__ZNSt3__111__call_onceERVmPvPFvS2_E") {
              known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                  ne.addr, 0x7ULL, 0x0ULL, false, 0u, false, false};
              continue;
            }
            if (abi_variant == hex::abi::Arm64AbiVariant::DARWIN_ARM64 ||
                abi_variant == hex::abi::Arm64AbiVariant::DARWIN_SWIFT_ARM64) {
              // On Darwin ARM64, variadic arguments are passed strictly on [sp+0..],
              // never in x1..x7 or v0..v7. Only fixed params are read in registers.
              uint64_t dv_reads = 0ULL;
              uint64_t dv_written = 1ULL;
              if (raw_nsv == "_printf" || raw_nsv == "printf") {
                dv_reads = 0x1ULL;
              } else if (raw_nsv == "_NSLog" || raw_nsv == "NSLog") {
                dv_reads = 0x1ULL; dv_written = 0ULL;
              } else if (raw_nsv == "_sscanf" || raw_nsv == "sscanf" ||
                         raw_nsv == "_fprintf" || raw_nsv == "fprintf" ||
                         raw_nsv == "_sprintf" || raw_nsv == "sprintf" ||
                         raw_nsv == "_asprintf" || raw_nsv == "asprintf") {
                dv_reads = 0x3ULL;
              } else if (raw_nsv == "_snprintf" || raw_nsv == "snprintf") {
                dv_reads = 0x7ULL;
              }
              if (dv_reads != 0ULL) {
                known[known_count++] = hex::decompiler::ir::Arm64KnownCallee{
                    ne.addr, dv_reads, dv_written, false, 0u, true, false};
                continue;
              }
            }
            const bool is_nr =
                hex::decompiler::ir::is_known_noreturn_symbol(ne.name, ne.name_len);
            const LibraryName norm = normalize_library_name(ne.name);
            const hex_known_sigs::KnownSig* ks = lookup_known_sig_by_name(norm);
            if (!ks) {
              hex::abi::CallPrototype lp{};
              hex::abi::TypeDesc arg_buf[8]{};
              if (resolve_known_library_call_proto(ne.name, &lp, arg_buf, 8u, true) &&
                  lp.has_args && lp.has_return && lp.fixed_param_count < 0 &&
                  lp.arg_count <= 8u && !lp.variadic) {
                uint64_t rmask = 0u;
                uint16_t widths = 0u;
                uint32_t gp_i = 0u, fp_i = 0u;
                bool ok = true;
                for (uint32_t a = 0u; a < lp.arg_count; ++a) {
                  const auto& at = lp.args[a];
                  if (!at.type_name || !at.type_name[0] ||
                      at.swift_role != hex::abi::SwiftParamRole::NONE) { ok = false; break; }
                  const hex::StringView tn(at.type_name);
                  if (tn == "double" || tn == "float" ||
                      at.is_vector == hex::abi::TriBool::TRUE_VAL) {
                    if (fp_i >= 8u) { ok = false; break; }
                    widths |= static_cast<uint16_t>((tn == "float" ? 1u : tn == "double" ? 2u : 3u) << (fp_i * 2u));
                    rmask |= 1ULL << (32u + fp_i++);
                  } else {
                    if (gp_i >= 8u) { ok = false; break; }
                    rmask |= 1ULL << gp_i++;
                  }
                }
                if (ok) {
                  // #10312: to_string(int) writes through the X8 result buffer.
                  if (lp.ret.indirect_result) rmask |= 1ULL << 8u;
                  uint64_t wmask = 0u;
                  uint8_t v0_bits = 0u;
                  if (!is_nr && !lp.ret.indirect_result && lp.ret.type_name) {
                    const hex::StringView rn(lp.ret.type_name);
                    if (rn == "float") {
                      wmask = 1ULL << 32u;
                      v0_bits = 1u;
                    } else if (rn == "double") {
                      wmask = 1ULL << 32u;
                      v0_bits = 2u;
                    } else if (lp.ret.is_hfa == hex::abi::TriBool::TRUE_VAL &&
                               lp.ret.member_count >= 1u && lp.ret.member_count <= 4u) {
                      wmask = ((1ULL << lp.ret.member_count) - 1ULL) << 32u;
                      if (lp.ret.members && lp.ret.members[0].bits == 32u) v0_bits = 1u;
                      else if (lp.ret.members && lp.ret.members[0].bits == 64u) v0_bits = 2u;
                    } else if (rn != "void") {
                      wmask = 1ULL;
                    }
                  }
                  const hex::StringView nsv(ne.name, ne.name_len);
                  const bool wx0 = (nsv == "_memcpy" || nsv == "memcpy" || nsv == "_memmove" || nsv == "memmove" ||
                                    nsv == "_memset" || nsv == "memset" || nsv == "_bzero" || nsv == "bzero");
                  known[known_count++] =
                      hex::decompiler::ir::Arm64KnownCallee{ne.addr, rmask, wmask, is_nr, v0_bits, false, wx0, widths};
                }
              }
              continue;
            }
            if ((ks->flags & 1u) != 0u || (ks->flags & 2u) == 0u ||
                (ks->flags & 4u) != 0u || ks->ret == hex_known_sigs::RET_NONE ||
                ks->param_count > 8u) {
              continue;
            }
            if (is_nr && ks->ret != hex_known_sigs::RET_VOID) continue;
            uint64_t rmask = 0u;
            uint16_t widths = 0u;
            uint32_t gp_i = 0u, fp_i = 0u;
            bool ok = true;
            for (uint32_t a = 0u; a < ks->param_count; ++a) {
              const uint8_t ak = ks->params[a];
              if (ak == hex_known_sigs::PK_NONE) { ok = false; break; }
              if (ak == hex_known_sigs::PK_DOUBLE || ak == hex_known_sigs::PK_FLOAT) {
                if (fp_i >= 8u) { ok = false; break; }
                widths |= static_cast<uint16_t>((ak == hex_known_sigs::PK_FLOAT ? 1u : 2u) << (fp_i * 2u));
                rmask |= 1ULL << (32u + fp_i++);
              } else {
                if (gp_i >= 8u) { ok = false; break; }
                rmask |= 1ULL << gp_i++;
              }
            }
            if (!ok) continue;
            uint64_t wmask = 0u;
            uint8_t v0_bits = 0u;
            if (!is_nr && ks->ret != hex_known_sigs::RET_VOID) {
              if (ks->ret == hex_known_sigs::RET_FLOAT) {
                wmask = 1ULL << 32u;
                v0_bits = 1u;
              } else if (ks->ret == hex_known_sigs::RET_DOUBLE) {
                wmask = 1ULL << 32u;
                v0_bits = 2u;
              } else {
                wmask = 1ULL;
              }
            }
            const hex::StringView nsv(ne.name, ne.name_len);
            const bool wx0 = (nsv == "_memcpy" || nsv == "memcpy" || nsv == "_memmove" || nsv == "memmove" ||
                              nsv == "_memset" || nsv == "memset" || nsv == "_bzero" || nsv == "bzero");
            known[known_count++] =
                hex::decompiler::ir::Arm64KnownCallee{ne.addr, rmask, wmask, is_nr, v0_bits, false, wx0, widths};
          }
        }
      }
      const hex::decompiler::ir::Arm64CodeRegion* eff_regions = callee_code ? callee_code->regions : nullptr;
      uint32_t eff_count = callee_code ? callee_code->count : 0u;
      if (has_self_bl && reads) {
        bool already_mapped = false;
        for (uint32_t ri = 0u; ri < eff_count; ++ri) {
          if (eff_regions[ri].va == base_addr) { already_mapped = true; break; }
        }
        if (!already_mapped) {
          auto* merged = scratch_arena->alloc<hex::decompiler::ir::Arm64CodeRegion>(eff_count + 1u);
          if (merged) {
            for (uint32_t ri = 0u; ri < eff_count; ++ri) merged[ri] = eff_regions[ri];
            merged[eff_count] = hex::decompiler::ir::Arm64CodeRegion{base_addr, words, word_count};
            eff_regions = merged;
            eff_count += 1u;
          }
        }
      }
      const auto* callee_ro = (uctx_ptr && uctx_ptr->callee_rodata && uctx_ptr->callee_rodata_count)
          ? static_cast<const hex::decompiler::ir::Arm64RodataRegion*>(uctx_ptr->callee_rodata)
          : nullptr;
      const uint32_t callee_ro_n = callee_ro ? uctx_ptr->callee_rodata_count : 0u;
      if (reads && eff_regions && eff_count > 0u && hex::decompiler::ir::analyze_arm64_callee_reads(
              *scratch_arena, eff_regions, eff_count, targets, n, reads,
              nullptr, 0u, nullptr, known, known_count, callee_ro, callee_ro_n) == HEX_OK) {
        v2_in.callee_reads = reads;
        v2_in.callee_reads_count = n;
      } else {
        scratch_arena->restore(scratch_mark);
      }
    }
    const size_t reads_mark = scratch_arena->used();
    // REG-CALLEE-READS-RETRY-SCRATCH: the retry must not need room for both graphs.
    const hex::decompiler::WorkBudget budget_before = session_budget ? *session_budget : hex::decompiler::WorkBudget{};
    const auto* reads = v2_in.callee_reads;
    const uint32_t reads_count = v2_in.callee_reads_count;
    const auto run = [&](bool retry, bool use_reads) {
      if (retry) {
        output->restore(attempt_mark);
        scratch_arena->restore(use_reads ? reads_mark : scratch_mark);
        if (session_budget) *session_budget = budget_before;
        v2_res = {};
      }
      v2_in.callee_code = use_reads ? callee_code : nullptr;
      v2_in.callee_reads = use_reads ? reads : nullptr;
      v2_in.callee_reads_count = use_reads ? reads_count : 0u;
      v2_st = hex::decompiler::ir::decompile_arm64_ir_v2(
          *output, *scratch_arena, v2_in, &v2_res);
      return v2_st != HEX_ERR_UNSUPPORTED;
    };
    // REG-GUESSED-PROTO-RETRY (test_objc_dispatch_display_native): the bridge
    // guesses the arguments of a named call from the registers written just
    // before it, and always one X0 result. When a caller reads D0 or X1 of
    // that call, or the selector needs more operands, the guess contradicts
    // the code, and the whole function was rejected. The only renderer
    // drops such guesses, keeps every declared prototype, and marks the open
    // results. Elsewhere a renderer with more evidence can follow.
    if (!run(false, reads != nullptr) && uctx_ptr && v2_in.sole_renderer) {
      proto_state.skip_guesses = true;
      if (!run(true, reads != nullptr)) proto_state.skip_guesses = false;
    }
    // REG-CALLEE-READS: some Recompile transfer plans (resumable frames,
    // register-bank bridges) forward every register and start from a call that
    // is still marked unknown. They do not need the proof, so a function they
    // accept must not be lost by supplying it. Before dropping all callee_reads
    // proofs (including word_accessor), retry with only proven_gp_contract cleared.
    // Before dropping all proven_gp_contract proofs, retry with only FP/vector
    // contracts cleared so pure-GP contracts remain intact if a vector/FP
    // contract triggers HEX_ERR_UNSUPPORTED.
    if (v2_st == HEX_ERR_UNSUPPORTED && reads && reads_count > 0u) {
      auto clear_pgc = [](hex::decompiler::ir::Arm64CalleeReads& r) {
        r.proven_gp_contract = false;
        r.proven_sparse_gp_contract = false;
        r.proven_fixed_stack_contract = false;
        r.proven_stack_hi = 0u;
        r.proven_gp_mask = 0u;
        r.proven_sret_x8 = false;
        r.proven_noreturn = false;
        r.proven_gp_argc = 0u;
        r.proven_gp_returns_x0 = false;
        r.proven_gp_passthrough_x0 = false;
        r.proven_vec_argc = 0u;
        r.proven_vec_ret = 0u;
        for (auto& b : r.proven_vec_arg_bits) b = 0u;
      };
      auto retry_with = [&](const hex::decompiler::ir::Arm64CalleeReads* table) {
        v2_in.callee_reads = table;
        v2_in.callee_reads_count = reads_count;
        v2_st = hex::decompiler::ir::decompile_arm64_ir_v2(
            *output, *scratch_arena, v2_in, &v2_res);
        return v2_st != HEX_ERR_UNSUPPORTED;
      };
      auto reset_attempt = [&]() {
        output->restore(attempt_mark);
        scratch_arena->restore(reads_mark);
        if (session_budget) *session_budget = budget_before;
        v2_res = {};
      };

      constexpr uint32_t kMaxPerTargetRetries = 16u;
      uint32_t sret_pgc_count = 0u;
      uint32_t sparse_pgc_count = 0u;
      uint32_t vec_pgc_count = 0u;
      uint32_t pgc_count = 0u;
      for (uint32_t ri = 0u; ri < reads_count; ++ri) {
        if (!reads[ri].proven_gp_contract && !reads[ri].proven_sparse_gp_contract && !reads[ri].proven_sret_x8 && !reads[ri].proven_fixed_stack_contract) continue;
        ++pgc_count;
        if (reads[ri].proven_sret_x8) ++sret_pgc_count;
        if (reads[ri].proven_sparse_gp_contract) ++sparse_pgc_count;
        if (reads[ri].proven_vec_argc > 0u || reads[ri].proven_vec_ret > 0u) ++vec_pgc_count;
      }


      // First try dropping proven_sret_x8 contracts so unrelated proven_gp_contract
      // targets survive if an indirect-return X8 contract triggers HEX_ERR_UNSUPPORTED.
      if (v2_st == HEX_ERR_UNSUPPORTED && sret_pgc_count > 0u && sret_pgc_count < pgc_count) {
        reset_attempt();
        auto* no_sret_reads = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
        if (no_sret_reads) {
          for (uint32_t ri = 0u; ri < reads_count; ++ri) {
            no_sret_reads[ri] = reads[ri];
            if (no_sret_reads[ri].proven_sret_x8) clear_pgc(no_sret_reads[ri]);
          }
          retry_with(no_sret_reads);
        }
      }

      // Next try dropping one FP/vector contract at a time (if bounded) so
      // unrelated sibling FP/vector and GP contracts remain intact.
      if (v2_st == HEX_ERR_UNSUPPORTED && vec_pgc_count > 1u && vec_pgc_count <= kMaxPerTargetRetries) {
        for (uint32_t drop_i = 0u; drop_i < reads_count && v2_st == HEX_ERR_UNSUPPORTED; ++drop_i) {
          if (!reads[drop_i].proven_gp_contract ||
              (reads[drop_i].proven_vec_argc == 0u && reads[drop_i].proven_vec_ret == 0u)) {
            continue;
          }
          reset_attempt();
          auto* one_drop = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
          if (!one_drop) break;
          for (uint32_t ri = 0u; ri < reads_count; ++ri) one_drop[ri] = reads[ri];
          clear_pgc(one_drop[drop_i]);
          retry_with(one_drop);
        }
      }
      // Next try dropping all FP/vector contracts at once so pure-GP contracts
      // remain intact if a vector/FP contract triggers HEX_ERR_UNSUPPORTED.
      if (v2_st == HEX_ERR_UNSUPPORTED && vec_pgc_count > 0u) {
        reset_attempt();
        auto* gp_only_reads = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
        if (gp_only_reads) {
          for (uint32_t ri = 0u; ri < reads_count; ++ri) {
            gp_only_reads[ri] = reads[ri];
            if (gp_only_reads[ri].proven_vec_argc > 0u || gp_only_reads[ri].proven_vec_ret > 0u) {
              clear_pgc(gp_only_reads[ri]);
            }
          }
          retry_with(gp_only_reads);
        }
      }
      // Next try dropping one proven_sparse_gp_contract target at a time so
      // unrelated sibling sparse contracts remain intact.
      if (v2_st == HEX_ERR_UNSUPPORTED && sparse_pgc_count > 1u && sparse_pgc_count <= kMaxPerTargetRetries) {
        for (uint32_t drop_i = 0u; drop_i < reads_count && v2_st == HEX_ERR_UNSUPPORTED; ++drop_i) {
          if (!reads[drop_i].proven_sparse_gp_contract) continue;
          reset_attempt();
          auto* one_drop = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
          if (!one_drop) break;
          for (uint32_t ri = 0u; ri < reads_count; ++ri) one_drop[ri] = reads[ri];
          clear_pgc(one_drop[drop_i]);
          retry_with(one_drop);
        }
      }
      // First try dropping proven_sparse_gp_contract so unrelated proven_gp_contract
      // targets survive if a sparse GP contract triggers HEX_ERR_UNSUPPORTED.
      if (v2_st == HEX_ERR_UNSUPPORTED && sparse_pgc_count > 0u && sparse_pgc_count <= pgc_count) {
        reset_attempt();
        auto* no_sparse_reads = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
        if (no_sparse_reads) {
          for (uint32_t ri = 0u; ri < reads_count; ++ri) {
            no_sparse_reads[ri] = reads[ri];
            if (no_sparse_reads[ri].proven_sparse_gp_contract) clear_pgc(no_sparse_reads[ri]);
          }
          retry_with(no_sparse_reads);
        }
      }
      // If both sparse and sret/vec contracts are present and neither drop alone
      // succeeded, drop them together so pure-GP contracts remain intact.
      if (v2_st == HEX_ERR_UNSUPPORTED && sparse_pgc_count > 0u &&
          (sret_pgc_count > 0u || vec_pgc_count > 0u)) {
        reset_attempt();
        auto* gp_clean_reads = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
        if (gp_clean_reads) {
          for (uint32_t ri = 0u; ri < reads_count; ++ri) {
            gp_clean_reads[ri] = reads[ri];
            if (gp_clean_reads[ri].proven_sparse_gp_contract || gp_clean_reads[ri].proven_sret_x8 ||
                gp_clean_reads[ri].proven_vec_argc > 0u || gp_clean_reads[ri].proven_vec_ret > 0u) {
              clear_pgc(gp_clean_reads[ri]);
            }
          }
          retry_with(gp_clean_reads);
        }
      }
      // Next try dropping one proven_gp_contract target at a time so unrelated
      // sibling targets keep their proven contracts.
      if (v2_st == HEX_ERR_UNSUPPORTED && pgc_count > 1u && pgc_count <= kMaxPerTargetRetries) {
        for (uint32_t drop_i = 0u; drop_i < reads_count && v2_st == HEX_ERR_UNSUPPORTED; ++drop_i) {
          if (!reads[drop_i].proven_gp_contract && !reads[drop_i].proven_sparse_gp_contract && !reads[drop_i].proven_sret_x8) continue;
          reset_attempt();
          auto* one_drop = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
          if (!one_drop) break;
          for (uint32_t ri = 0u; ri < reads_count; ++ri) one_drop[ri] = reads[ri];
          clear_pgc(one_drop[drop_i]);
          retry_with(one_drop);
        }
      }
      // If dropping a single target failed while sparse contracts were active,
      // try dropping sparse contracts together with one remaining contract.
      if (v2_st == HEX_ERR_UNSUPPORTED && sparse_pgc_count > 0u &&
          pgc_count > sparse_pgc_count + 1u &&
          (pgc_count - sparse_pgc_count) <= kMaxPerTargetRetries) {
        for (uint32_t drop_i = 0u; drop_i < reads_count && v2_st == HEX_ERR_UNSUPPORTED; ++drop_i) {
          if (!reads[drop_i].proven_gp_contract && !reads[drop_i].proven_sret_x8) continue;
          reset_attempt();
          auto* one_drop = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
          if (!one_drop) break;
          for (uint32_t ri = 0u; ri < reads_count; ++ri) {
            one_drop[ri] = reads[ri];
            if (one_drop[ri].proven_sparse_gp_contract) clear_pgc(one_drop[ri]);
          }
          clear_pgc(one_drop[drop_i]);
          retry_with(one_drop);
        }
      }
      // When pgc_count exceeds kMaxPerTargetRetries, isolate a single failing
      // contract via binary split so unaffected sibling contracts survive.
      if (v2_st == HEX_ERR_UNSUPPORTED && pgc_count > kMaxPerTargetRetries) {
        auto run_binary_split = [&](bool drop_sparse) {
          uint32_t lo = 0u, hi = reads_count;
          uint32_t best_lo = 0u, best_hi = 0u;
          bool have_best = false;
          uint32_t steps = 0u;
          auto try_drop_range = [&](uint32_t rlo, uint32_t rhi) -> bool {
            reset_attempt();
            auto* sub = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
            if (!sub) return false;
            for (uint32_t ri = 0u; ri < reads_count; ++ri) {
              sub[ri] = reads[ri];
              if ((drop_sparse && sub[ri].proven_sparse_gp_contract) || (ri >= rlo && ri < rhi)) {
                clear_pgc(sub[ri]);
              }
            }
            retry_with(sub);
            ++steps;
            return v2_st != HEX_ERR_UNSUPPORTED;
          };
          while (lo + 1u < hi && steps < 14u) {
            const uint32_t mid = lo + (hi - lo) / 2u;
            if (try_drop_range(lo, mid)) {
              have_best = true;
              best_lo = lo;
              best_hi = mid;
              hi = mid;
            } else if (try_drop_range(mid, hi)) {
              have_best = true;
              best_lo = mid;
              best_hi = hi;
              lo = mid;
            } else {
              break;
            }
          }
          if (v2_st == HEX_ERR_UNSUPPORTED && have_best) {
            try_drop_range(best_lo, best_hi);
          }
        };
        run_binary_split(false);
        if (v2_st == HEX_ERR_UNSUPPORTED && sparse_pgc_count > 0u) {
          run_binary_split(true);
        }
      }
      // Finally fall back to clearing all proven_gp_contract proofs.
      if (v2_st == HEX_ERR_UNSUPPORTED && pgc_count > 0u) {
        reset_attempt();
        auto* safe_reads = scratch_arena->alloc<hex::decompiler::ir::Arm64CalleeReads>(reads_count);
        if (safe_reads) {
          for (uint32_t ri = 0u; ri < reads_count; ++ri) {
            safe_reads[ri] = reads[ri];
            clear_pgc(safe_reads[ri]);
          }
          retry_with(safe_reads);
        }
      }
    }
    if ((v2_st == HEX_ERR_UNSUPPORTED || v2_st == HEX_ERR_OOM) && reads) run(true, false);
  }

  if (output == &sub_out) emit_arena.restore(out_start + sub_out.used());
  if (v2_st != HEX_OK || !v2_res.text || v2_res.text_len == 0u) {
    emit_arena.restore(emit_mark);
    return v2_st == HEX_OK ? HEX_ERR_UNSUPPORTED : v2_st;
  }

  *out_text = v2_res.text;
  *out_text_len = v2_res.text_len;
  if (out_linemap) *out_linemap = v2_res.linemap;
  if (out_linemap_count) *out_linemap_count = v2_res.linemap_count;
  if (out_user_ctx_applied) *out_user_ctx_applied = v2_res.user_ctx_applied;
  if (out_loss_flags) *out_loss_flags = v2_res.loss_flags;
  if (out_uncertain_call_pc) *out_uncertain_call_pc = v2_res.uncertain_call_pc;
  return HEX_OK;
}

}  // namespace

bool summarize_explicit_arm64_callee(const UserDecompileContext& ctx, const CallProtoEntry& pe,
                                     ir::Arm64KnownCallee& out) {
  using namespace hex_known_sigs;
  if (!pe.addr || (pe.proto_flags & (1u | kCallProtoInferred)) || pe.verified_printf ||
      pe.ret_kind == RET_NONE || pe.arg_count > HEX_USER_CTX_MAX_CALL_PROTO_ARGS) return false;
  ir::Arm64KnownCallee summary{};
  summary.target = pe.addr;
  uint32_t gp = 0u, fp = 0u;
  for (uint32_t i = 0u; i < pe.arg_count; ++i) {
    const auto kind = pe.arg_kinds[i];
    if (kind == PK_NONE) return false;
    if (kind == PK_DOUBLE || kind == PK_FLOAT) {
      if (fp >= 8u) return false;
      summary.vec_arg_widths |= static_cast<uint16_t>((kind == PK_FLOAT ? 1u : 2u) << (fp * 2u));
      summary.reads |= 1ULL << (32u + fp++);
    } else {
      if (gp >= 8u) return false;
      summary.reads |= 1ULL << gp++;
    }
  }
  const char* sym = (pe.proto_flags & kCallProtoVerifiedImport) ? ctx.lookup_name(pe.addr) : nullptr;
  summary.noreturn = sym && ir::is_known_noreturn_symbol(sym, 0u);
  if (verified_indirect_result(ctx, pe.addr, sym)) {
    summary.reads |= 1ULL << 8u;
  } else if (!summary.noreturn && pe.ret_kind != RET_VOID) {
    if (pe.ret_kind == RET_FLOAT || pe.ret_kind == RET_DOUBLE) {
      summary.written = 1ULL << 32u;
      summary.v0_ret_bits = pe.ret_kind == RET_FLOAT ? 1u : 2u;
    } else {
      summary.written = 1ULL;
    }
  }
  out = summary;
  return true;
}

bool resolve_known_library_call_proto(
    const char* sym_name,
    hex::abi::CallPrototype* out,
    hex::abi::TypeDesc* arg_buf,
    uint32_t max_args, bool verified_import) {
  if (!sym_name || sym_name[0] == '\0' || !out) return false;
  const LibraryName name = normalize_library_name(sym_name);
  const hex_known_sigs::KnownSig* ks = lookup_known_sig_by_name(name);
  // REG-DARWIN-SCALAR-IMPORTS: generic socket prototypes model lengths
  // as signed int. On Darwin pthread_t is an opaque pointer, pthread_key_t
  // is unsigned long, and srand takes unsigned int. Override only after
  // the Darwin provider and spelling are both verified.
  if (verified_import && (hex::StringView(sym_name) == "_bind" || hex::StringView(sym_name) == "_connect" ||
                          hex::StringView(sym_name) == "_setsockopt" || hex::StringView(sym_name) == "_inet_ntop" ||
                          hex::StringView(sym_name) == "_pthread_self" || hex::StringView(sym_name) == "_srand" ||
                          hex::StringView(sym_name) == "_pthread_setspecific" ||
                          hex::StringView(sym_name) == "_vsnprintf"))
    ks = nullptr;
  // REG-DARWIN-NARROW-RESULT (test_verified_macho_imports): objc4
  // NSObject.mm returns BOOL for these helpers. ARM64 Darwin defines
  // BOOL as bool, while the cross-platform table uses a signed int.
  if (verified_import && (hex::StringView(sym_name) == "_objc_opt_isKindOfClass" ||
                          hex::StringView(sym_name) == "_objc_opt_respondsToSelector"))
    ks = nullptr;
  // REG-MACHO-IMPORT-RETURN (test_verified_macho_imports): B
  // _objc_retainBlock forwards an object in X0. Only a verified import
  // with the exact Mach-O spelling supplies the missing prototype.
  // swiftlang/swift include/swift/Runtime/Metadata.h declares the C
  // runtime entry swift_getWitnessTable with three pointer parameters.
  if (!ks && verified_import) {
    using namespace hex_known_sigs;
    // REG-SWIFT-COMPARE-ABI: Swift 5.9 stdlib/public/core/{StringGuts,
    // StringObject,StringComparison}.swift. The frozen _StringGuts holds
    // two words on Darwin arm64. This non-generic free function takes two
    // such values and a two-case frozen enum (docs/ABI/TypeLayout.rst).
    // Only bit 0 of X4 carries the tag. A swiftcc i1 result does not
    // promise C Bool zero-extension. Preserve only the argument proof.
    if (hex::StringView(sym_name) ==
        "_$ss27_stringCompareWithSmolCheck__9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF") {
      if (!arg_buf || max_args < 5u) return false;
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 5u;
      for (uint32_t i = 0; i < 4u; ++i) arg_buf[i] = make_param_type_desc(PK_UINT64);
      arg_buf[4] = make_param_type_desc(PK_UINT);
      arg_buf[4].bits = 8u;
      arg_buf[4].bytes = 1u;
      arg_buf[4].type_name = "uint8_t";
      out->args = arg_buf;
      return true;
    }
    // REG-MACHO-RUNTIME-ARGS (test_verified_macho_imports): Darwin
    // Libc/include/_assert.h and Swift Runtime/{HeapObject,Exclusivity}.h.
    // swift_beginAccess takes a uintptr_t flag word (ABI/MetadataValues.h).
    // Match the exact import spelling, including Darwin's leading '_'.
    constexpr auto fixed = []<size_t N, class... Args>(const char (&raw)[N], RetKind ret, Args... params) {
      return KnownSig{raw, N - 1u, ret, 2u, sizeof...(params), {params...}};
    };
    constexpr auto sret_fixed = []<size_t N, class... Args>(const char (&raw)[N], Args... params) {
      return KnownSig{raw, N - 1u, RET_VOID, 2u | 4u, sizeof...(params), {params...}};
    };
    static constexpr KnownSig imports[] = {
        sret_fixed("__ZNSt3__19to_stringEi", PK_INT),
        sret_fixed("__ZNSt3__19to_stringEj", PK_UINT),
        sret_fixed("__ZNSt3__19to_stringEl", PK_LONG),
        sret_fixed("__ZNSt3__1plIcNS_11char_traitsIcEENS_9allocatorIcEEEENS_12basic_stringIT_T0_T1_EEPKS6_RKS9_",
                   PK_PTR, PK_PTR),
        sret_fixed("_$s8Dispatch0A3QoSV11unspecifiedACvgZ"),
        fixed("_objc_retainBlock", RET_PTR, PK_PTR),
        fixed("_swift_getWitnessTable", RET_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_swift_allocObject", RET_PTR, PK_PTR, PK_SIZE, PK_SIZE),
        fixed("_swift_deallocClassInstance", RET_VOID, PK_PTR, PK_SIZE, PK_SIZE),
        fixed("_swift_unknownObjectRetain", RET_PTR, PK_PTR),
        fixed("_swift_unknownObjectRelease", RET_VOID, PK_PTR),
        fixed("_swift_beginAccess", RET_VOID, PK_PTR, PK_PTR, PK_UINT64, PK_PTR),
        fixed("_swift_endAccess", RET_VOID, PK_PTR),
        fixed("___assert_rtn", RET_VOID, PK_PTR, PK_PTR, PK_INT, PK_PTR),
        // REG-MACHO-FIXED-ABI (test_verified_macho_imports): Swift
        // Runtime/{Enum,HeapObject,Once}.h, RuntimeFunctions.def and
        // shims/AssertionReporting.h. The single-payload helpers have
        // only scalar arguments, including a final callback pointer.
        fixed("_swift_weakInit", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_weakLoadStrong", RET_PTR, PK_PTR),
        fixed("_swift_unknownObjectWeakInit", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_unknownObjectWeakLoadStrong", RET_PTR, PK_PTR),
        fixed("_swift_unknownObjectWeakCopyAssign", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_errorRetain", RET_PTR, PK_PTR),
        fixed("_swift_errorRelease", RET_VOID, PK_PTR),
        fixed("_swift_once", RET_VOID, PK_PTR, PK_PTR, PK_PTR),
        fixed("_swift_getEnumCaseMultiPayload", RET_UINT, PK_PTR, PK_PTR),
        fixed("_swift_storeEnumTagMultiPayload", RET_VOID, PK_PTR, PK_PTR, PK_UINT),
        fixed("_swift_getEnumTagSinglePayloadGeneric", RET_UINT, PK_PTR, PK_UINT, PK_PTR, PK_PTR),
        fixed("_swift_storeEnumTagSinglePayloadGeneric", RET_VOID, PK_PTR, PK_UINT, PK_UINT, PK_PTR, PK_PTR),
        fixed("__swift_stdlib_reportUnimplementedInitializer", RET_VOID, PK_PTR, PK_INT, PK_PTR, PK_INT, PK_UINT),
        fixed("_objc_allocWithZone", RET_PTR, PK_PTR),
        fixed("_objc_begin_catch", RET_PTR, PK_PTR),
        fixed("_objc_end_catch", RET_VOID),
        fixed("__Block_copy", RET_PTR, PK_PTR),
        fixed("__Block_release", RET_VOID, PK_PTR),
        fixed("__Block_object_dispose", RET_VOID, PK_PTR, PK_INT),
        // REG-DARWIN-SCALAR-IMPORTS: Darwin sys/socket.h uses unsigned
        // socklen_t. sys/xattr.h includes position and options. Keep
        // these signatures specific to verified Darwin imports.
        fixed("_pthread_attr_setstacksize", RET_INT, PK_PTR, PK_SIZE),
        fixed("_pthread_mutexattr_settype", RET_INT, PK_PTR, PK_INT),
        fixed("_dispatch_after", RET_VOID, PK_UINT64, PK_PTR, PK_PTR),
        fixed("_dispatch_group_notify", RET_VOID, PK_PTR, PK_PTR, PK_PTR),
        fixed("_dispatch_barrier_async", RET_VOID, PK_PTR, PK_PTR),
        fixed("_uname", RET_INT, PK_PTR),
        fixed("__dyld_get_image_name", RET_PTR, PK_UINT),
        fixed("__dyld_get_image_vmaddr_slide", RET_LONG, PK_UINT),
        fixed("___tolower", RET_INT, PK_INT),
        fixed("_dladdr", RET_INT, PK_PTR, PK_PTR),
        fixed("_backtrace", RET_INT, PK_PTR, PK_INT),
        fixed("_getxattr", RET_LONG, PK_PTR, PK_PTR, PK_PTR, PK_SIZE, PK_UINT, PK_INT),
        fixed("_removexattr", RET_INT, PK_PTR, PK_PTR, PK_INT),
        fixed("_sysctl", RET_INT, PK_PTR, PK_UINT, PK_PTR, PK_PTR, PK_PTR, PK_SIZE),
        fixed("_bind", RET_INT, PK_INT, PK_PTR, PK_UINT),
        fixed("_connect", RET_INT, PK_INT, PK_PTR, PK_UINT),
        fixed("_setsockopt", RET_INT, PK_INT, PK_INT, PK_INT, PK_PTR, PK_UINT),
        fixed("_inet_ntop", RET_PTR, PK_INT, PK_PTR, PK_PTR, PK_UINT),
        fixed("_objc_getClass", RET_PTR, PK_PTR),
        fixed("_CFRunLoopGetMain", RET_PTR),
        fixed("_CFRunLoopPerformBlock", RET_VOID, PK_PTR, PK_PTR, PK_PTR),
        fixed("_SecPolicyCreateBasicX509", RET_PTR),
        fixed("_SecItemCopyMatching", RET_INT, PK_PTR, PK_PTR),
        fixed("_SecTrustCreateWithCertificates", RET_INT, PK_PTR, PK_PTR, PK_PTR),
        fixed("_SecTrustSetVerifyDate", RET_INT, PK_PTR, PK_PTR),
        fixed("_SecKeyCreateWithData", RET_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_SecKeyCreateEncryptedData", RET_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_dispatch_time", RET_UINT64, PK_UINT64, PK_LONG),
        fixed("_dispatch_block_create", RET_PTR, PK_UINT64, PK_PTR),
        fixed("_dispatch_block_wait", RET_LONG, PK_PTR, PK_UINT64),
        fixed("__dyld_get_image_header", RET_PTR, PK_UINT),
        fixed("__dyld_image_count", RET_UINT),
        fixed("_alGetError", RET_INT),
        fixed("_alSourceStop", RET_VOID, PK_UINT),
        fixed("_alSourcei", RET_VOID, PK_UINT, PK_INT, PK_INT),
        fixed("_alGetSourcei", RET_VOID, PK_UINT, PK_INT, PK_PTR),
        // REG-MACHO-MEMBER-ABI (test_verified_macho_imports): libc++
        // string and ostream return *this by reference. The Itanium C++
        // ABI passes this first and lowers references to pointers. Exclude
        // string-valued overloads requiring an indirect result in X8.
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKc",
              RET_PTR, PK_PTR, PK_PTR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKcm",
              RET_PTR, PK_PTR, PK_PTR, PK_SIZE),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6assignEPKc",
              RET_PTR, PK_PTR, PK_PTR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEaSERKS5_",
              RET_PTR, PK_PTR, PK_PTR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6insertEmPKcm",
              RET_PTR, PK_PTR, PK_SIZE, PK_PTR, PK_SIZE),
        fixed("__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEElsEm", RET_PTR, PK_PTR, PK_SIZE),
        fixed("__ZNSt3__119__shared_weak_count14__release_weakEv", RET_VOID, PK_PTR),
        fixed("__ZNSt3__15mutex4lockEv", RET_VOID, PK_PTR),
        fixed("__ZNSt3__15mutex6unlockEv", RET_VOID, PK_PTR),
        // Swift RuntimeFunctions.def C_CC entries and HeapObject.h.
        fixed("_swift_getInitializedObjCClass", RET_PTR, PK_PTR),
        fixed("_swift_isUniquelyReferenced_nonNull_native", RET_UINT, PK_PTR),
        fixed("_swift_dynamicCast", RET_UINT, PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_SIZE),
        // REG-SWIFT-RUNTIME-IMPORT (test_verified_macho_imports):
        // Swift 5.9 Runtime/{HeapObject.h,RuntimeFunctions.def}. getErrorValue
        // writes the opened triple through X2, with no register result.
        // HeapObject.h:184 and stdlib/public/runtime/HeapObject.cpp:541
        // declare and define release_n as void. Its IRGen entry differs,
        // so do not assume the input pointer survives the actual call.
        fixed("_swift_release_n", RET_VOID, PK_PTR, PK_UINT),
        fixed("_swift_getErrorValue", RET_VOID, PK_PTR, PK_PTR, PK_PTR),
        fixed("_swift_arrayDestroy", RET_VOID, PK_PTR, PK_SIZE, PK_PTR),
        fixed("_swift_dynamicCastClass", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_dynamicCastObjCClass", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_setDeallocating", RET_VOID, PK_PTR),
        fixed("_swift_projectBox", RET_PTR, PK_PTR),
        fixed("_swift_unknownObjectWeakAssign", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_isUniquelyReferencedNonObjC_nonNull_bridgeObject", RET_UINT, PK_UINT64),
        fixed("_swift_isEscapingClosureAtFileLocation", RET_UINT, PK_PTR, PK_PTR, PK_INT, PK_INT, PK_INT, PK_UINT),
        // REG-DARWIN-GP-IMPORT (test_verified_macho_imports): iOS SDK
        // CVPixelBuffer.h, ES2/gl.h, CommonDigest.h, _string.h and LLVM
        // 17 unwind_itanium.h. libc++ string references
        // pass as pointers. compare also takes the implicit this in X0.
        fixed("_pthread_self", RET_PTR),
        fixed("_pthread_setspecific", RET_INT, PK_UINT64, PK_PTR),
        fixed("_srand", RET_VOID, PK_UINT),
        fixed("__Unwind_GetIP", RET_UINT64, PK_PTR),
        fixed("_strerror_r", RET_INT, PK_INT, PK_PTR, PK_SIZE),
        fixed("_CC_SHA1", RET_PTR, PK_PTR, PK_UINT, PK_PTR),
        fixed("_CC_SHA256", RET_PTR, PK_PTR, PK_UINT, PK_PTR),
        fixed("_CVPixelBufferGetWidth", RET_SIZE, PK_PTR),
        fixed("_CVPixelBufferGetHeight", RET_SIZE, PK_PTR),
        fixed("_glDeleteFramebuffers", RET_VOID, PK_INT, PK_PTR),
        fixed("_glDeleteRenderbuffers", RET_VOID, PK_INT, PK_PTR),
        fixed("__ZNSt3__119__thread_local_dataEv", RET_PTR),
        fixed("__ZNKSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE7compareEmmPKcm", RET_INT, PK_PTR, PK_SIZE, PK_SIZE, PK_PTR, PK_SIZE),
        fixed("__ZNSt3__14stoiERKNS_12basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEEPmi", RET_INT, PK_PTR, PK_PTR, PK_INT),
        // REG-DARWIN-MATH-CXX-IMPORTS (test_verified_macho_imports): standard
        // libm, POSIX exit, Itanium C++ ABI, and non-sret libc++ imports.
        fixed("_log10", RET_DOUBLE, PK_DOUBLE),
        fixed("_ldexp", RET_DOUBLE, PK_DOUBLE, PK_INT),
        fixed("_expf", RET_FLOAT, PK_FLOAT),
        fixed("_powf", RET_FLOAT, PK_FLOAT, PK_FLOAT),
        fixed("_atan2f", RET_FLOAT, PK_FLOAT, PK_FLOAT),
        fixed("__exit", RET_VOID, PK_INT),
        fixed("_exit", RET_VOID, PK_INT),
        fixed("___cxa_throw", RET_VOID, PK_PTR, PK_PTR, PK_PTR),
        fixed("___stack_chk_fail", RET_VOID),
        fixed("_connectx", RET_INT, PK_INT, PK_PTR, PK_UINT, PK_UINT, PK_PTR, PK_UINT, PK_PTR, PK_PTR),
        fixed("___cxa_bad_typeid", RET_VOID),
        fixed("__ZNSt9bad_allocC1Ev", RET_VOID, PK_PTR),
        fixed("__ZNSt13runtime_errorC2EPKc", RET_VOID, PK_PTR, PK_PTR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev", RET_VOID, PK_PTR),
        fixed("__ZNSt3__16localeD1Ev", RET_VOID, PK_PTR),
        fixed("__ZNSt3__19basic_iosIcNS_11char_traitsIcEEED2Ev", RET_VOID, PK_PTR),
        fixed("__ZNSt3__115basic_streambufIcNS_11char_traitsIcEEED2Ev", RET_VOID, PK_PTR),
        fixed("__ZNSt3__115__thread_structD1Ev", RET_VOID, PK_PTR),
        fixed("__ZNKSt3__120__vector_base_commonILb1EE20__throw_length_errorEv", RET_VOID, PK_PTR),
        fixed("__ZNKSt3__121__basic_string_commonILb1EE20__throw_length_errorEv", RET_VOID, PK_PTR),
        fixed("__ZNSt3__16chrono12steady_clock3nowEv", RET_LONG),
        fixed("__ZNSt3__16chrono12system_clock11from_time_tEl", RET_LONG, PK_LONG),
        fixed("__ZNSt3__16chrono12system_clock9to_time_tERKNS0_10time_pointIS1_NS0_8durationIxNS_5ratioILl1ELl1000000EEEEEEE", RET_LONG, PK_PTR),
        fixed("_signal", RET_PTR, PK_INT, PK_PTR),
        fixed("_arc4random", RET_UINT),
        fixed("_arc4random_uniform", RET_UINT, PK_UINT),
        fixed("_arc4random_buf", RET_VOID, PK_PTR, PK_SIZE),
        fixed("_pthread_mutex_lock", RET_INT, PK_PTR),
        fixed("_pthread_mutex_unlock", RET_INT, PK_PTR),
        fixed("_os_unfair_lock_lock", RET_VOID, PK_PTR),
        fixed("_os_unfair_lock_unlock", RET_VOID, PK_PTR),
        fixed("___cxa_allocate_exception", RET_PTR, PK_SIZE),
        fixed("___cxa_free_exception", RET_VOID, PK_PTR),
        fixed("___cxa_begin_catch", RET_PTR, PK_PTR),
        fixed("___cxa_end_catch", RET_VOID),
        fixed("___cxa_rethrow", RET_VOID),
        fixed("___cxa_guard_acquire", RET_INT, PK_PTR),
        fixed("___cxa_guard_release", RET_VOID, PK_PTR),
        fixed("___cxa_guard_abort", RET_VOID, PK_PTR),
        fixed("_bzero", RET_VOID, PK_PTR, PK_SIZE),
        fixed("___cxa_atexit", RET_INT, PK_PTR, PK_PTR, PK_PTR),
        fixed("__Unwind_Resume", RET_VOID, PK_PTR),
        fixed("__ZSt9terminatev", RET_VOID),
        fixed("___cxa_demangle", RET_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_digittoint", RET_INT, PK_INT),
        fixed("_rand", RET_INT),
        fixed("___maskrune", RET_INT, PK_INT, PK_UINT64),
        fixed("__ZNSt3__16thread20hardware_concurrencyEv", RET_UINT),
        fixed("__ZNSt13runtime_errorC1EPKc", RET_VOID, PK_PTR, PK_PTR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE9push_backEc", RET_VOID, PK_PTR, PK_CHAR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEmc", RET_PTR, PK_PTR, PK_SIZE, PK_CHAR),
        fixed("__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEC1ERKS5_", RET_VOID, PK_PTR, PK_PTR),
        fixed("__ZNSt3__112__next_primeEm", RET_SIZE, PK_SIZE),
        fixed("__ZNSt3__16chrono12system_clock3nowEv", RET_LONG),
        fixed("__ZnwmSt11align_val_t", RET_PTR, PK_SIZE, PK_SIZE),
        fixed("_sel_registerName", RET_PTR, PK_PTR),
        fixed("_sel_getName", RET_PTR, PK_PTR),
        fixed("_sel_isEqual", RET_UINT, PK_PTR, PK_PTR),
        fixed("_objc_lookUpClass", RET_PTR, PK_PTR),
        fixed("_pthread_threadid_np", RET_INT, PK_PTR, PK_PTR),
        fixed("_method_getName", RET_PTR, PK_PTR),
        fixed("_method_getImplementation", RET_PTR, PK_PTR),
        fixed("_method_getTypeEncoding", RET_PTR, PK_PTR),
        fixed("_method_exchangeImplementations", RET_VOID, PK_PTR, PK_PTR),
        fixed("_class_addMethod", RET_UINT, PK_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_class_replaceMethod", RET_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_class_copyMethodList", RET_PTR, PK_PTR, PK_PTR),
        fixed("_CFStringHasPrefix", RET_UINT, PK_PTR, PK_PTR),
        fixed("_CFStringGetCharacterAtIndex", RET_UINT, PK_PTR, PK_LONG),
        fixed("_CFStringGetCString", RET_UINT, PK_PTR, PK_PTR, PK_LONG, PK_UINT),
        fixed("_CFStringCreateWithSubstring", RET_PTR, PK_PTR, PK_PTR, PK_LONG, PK_LONG),
        fixed("_CFArrayGetValues", RET_VOID, PK_PTR, PK_LONG, PK_LONG, PK_PTR),
        fixed("_CGRectGetMinX", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetMinY", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetMaxX", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetMaxY", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetMidX", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetMidY", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetWidth", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectGetHeight", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectIsEmpty", RET_UINT, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectIsNull", RET_UINT, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_CGRectEqualToRect", RET_UINT, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE,
              PK_DOUBLE, PK_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_swift_getDynamicType", RET_PTR, PK_PTR, PK_PTR, PK_INT),
        fixed("__Znwm", RET_PTR, PK_SIZE),
        fixed("__Znam", RET_PTR, PK_SIZE),
        fixed("__ZdlPv", RET_VOID, PK_PTR),
        fixed("__ZdaPv", RET_VOID, PK_PTR),
        fixed("__ZdlPvm", RET_VOID, PK_PTR, PK_SIZE),
        fixed("__ZdlPvmSt11align_val_t", RET_VOID, PK_PTR, PK_SIZE, PK_SIZE),
        fixed("__ZNSt20bad_array_new_lengthC1Ev", RET_VOID, PK_PTR),
        fixed("_objc_exception_throw", RET_VOID, PK_PTR),
        fixed("_objc_opt_class", RET_PTR, PK_PTR),
        fixed("_objc_opt_self", RET_PTR, PK_PTR),
        fixed("_objc_opt_new", RET_PTR, PK_PTR),
        fixed("__ZNSt11logic_errorC2EPKc", RET_VOID, PK_PTR, PK_PTR),
        fixed("_memset_pattern16", RET_VOID, PK_PTR, PK_PTR, PK_SIZE),
        fixed("__ZNSt3__114basic_iostreamIcNS_11char_traitsIcEEED2Ev", RET_VOID, PK_PTR, PK_PTR),
        fixed("__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEED2Ev", RET_VOID, PK_PTR, PK_PTR),
        fixed("__ZNSt3__119__shared_weak_countD2Ev", RET_VOID, PK_PTR),
        fixed("_objc_moveWeak", RET_VOID, PK_PTR, PK_PTR),
        fixed("_objc_terminate", RET_VOID),
        fixed("_swift_getObjectType", RET_PTR, PK_PTR),
        fixed("_swift_getAssociatedConformanceWitness", RET_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR, PK_PTR),
        fixed("_swift_unexpectedError", RET_VOID, PK_PTR, PK_PTR, PK_SIZE, PK_UINT, PK_SIZE),
        fixed("_$sSo13os_log_type_ta0A0E5debugABvgZ", RET_UINT),
        fixed("_$sSo13os_log_type_ta0A0E5errorABvgZ", RET_UINT),
        fixed("_$sSo17OS_dispatch_queueC8DispatchE4mainABvgZ", RET_PTR),
        fixed("_$sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", RET_PTR, PK_LONG),
        fixed("_$sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", RET_PTR, PK_UINT),
        // REG-SWIFT-SELF-IMPORT (test_swift_self_import): a frozen String
        // is two GP words. Mutating methods take an additional inout
        // receiver in swiftself, never the next available GP register.
        fixed("_$sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF", RET_PTR, PK_UINT64, PK_UINT64),
        fixed("_$sSS6appendyySSF", RET_VOID, PK_UINT64, PK_UINT64, PK_PTR),
        fixed("_$ss11_StringGutsV4growyySiF", RET_VOID, PK_LONG, PK_PTR),
        fixed("_$ss6HasherV8_combineyys6UInt64VF", RET_VOID, PK_UINT64, PK_PTR),
        fixed("_$ss6HasherV8_combineyys5UInt8VF", RET_VOID, PK_UINT, PK_PTR),
        fixed("_$ss6HasherV8_combineyySuF", RET_VOID, PK_UINT64, PK_PTR),
        // REG-SWIFT-DICTIONARY-BRIDGE: Swift 5.9 stdlib/public/core/
        // {Dictionary,DictionaryVariant,BridgeStorage}.swift freeze the
        // value to one BridgeObject word. IRGen/{GenCall,GenProto}.cpp
        // pass direct struct self before key and value metadata and the
        // Key: Hashable witness. The NSDictionary result is an object.
        fixed("_$sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF", RET_PTR,
              PK_UINT64, PK_PTR, PK_PTR, PK_PTR),
        // REG-SWIFT-EXECUTOR (test_verified_swift_executor): Swift 6.0
        // Runtime/Concurrency.h and ABI/Executor.h pass SerialExecutorRef
        // as {HeapObject*, uintptr_t}. After BL, MOV X19,X0 and MOV X20,X1
        // preserve both lanes for report. A single word loses X1 and X5.
        fixed("_swift_task_isCurrentExecutor", RET_UINT, PK_PTR, PK_UINT64),
        fixed("_swift_task_reportUnexpectedExecutor", RET_VOID,
              PK_PTR, PK_SIZE, PK_UINT, PK_SIZE, PK_PTR, PK_UINT64),
        fixed("_swift_task_dealloc", RET_VOID, PK_PTR),
        fixed("_swift_initStaticObject", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_retain_n", RET_PTR, PK_PTR, PK_UINT),
        fixed("_swift_conformsToProtocol", RET_PTR, PK_PTR, PK_PTR),
        fixed("_object_getClass", RET_PTR, PK_PTR),
        fixed("_NSStringFromClass", RET_PTR, PK_PTR),
        fixed("_NSStringFromSelector", RET_PTR, PK_PTR),
        fixed("_NSSelectorFromString", RET_PTR, PK_PTR),
        fixed("_NSClassFromString", RET_PTR, PK_PTR),
        fixed("_NSStringFromProtocol", RET_PTR, PK_PTR),
        // REG-DARWIN-NARROW-RESULT: iOS SDK 16.4 CFBase.h defines CFIndex
        // as signed long. CFNumberType uses CFIndex. CFRange-by-value
        // functions need aggregate handling and are deliberately excluded.
        fixed("_backtrace_symbols", RET_PTR, PK_PTR, PK_INT),
        fixed("___darwin_check_fd_set_overflow", RET_INT, PK_INT, PK_PTR, PK_INT),
        fixed("_objc_opt_isKindOfClass", RET_UINT, PK_PTR, PK_PTR),
        fixed("_objc_opt_respondsToSelector", RET_UINT, PK_PTR, PK_PTR),
        fixed("_SecTrustEvaluateWithError", RET_UINT, PK_PTR, PK_PTR),
        fixed("_NSSearchPathForDirectoriesInDomains", RET_PTR, PK_UINT64, PK_UINT64, PK_UINT),
        fixed("_CFStringGetCStringPtr", RET_PTR, PK_PTR, PK_UINT),
        fixed("_CFStringGetLength", RET_LONG, PK_PTR),
        fixed("_CFStringGetMaximumSizeForEncoding", RET_LONG, PK_LONG, PK_UINT),
        fixed("_CFDictionaryGetCount", RET_LONG, PK_PTR),
        fixed("_CFDictionaryGetValue", RET_PTR, PK_PTR, PK_PTR),
        fixed("_CFDictionaryGetKeysAndValues", RET_VOID, PK_PTR, PK_PTR, PK_PTR),
        fixed("_CFArrayGetCount", RET_LONG, PK_PTR),
        fixed("_CFNumberGetValue", RET_UINT, PK_PTR, PK_LONG, PK_PTR),
        fixed("_CFRelease", RET_VOID, PK_PTR),
        fixed("_CACurrentMediaTime", RET_DOUBLE),
        fixed("_SecRandomCopyBytes", RET_INT, PK_PTR, PK_SIZE, PK_PTR),
        fixed("_SecCertificateCreateWithData", RET_PTR, PK_PTR, PK_PTR),
        fixed("___error", RET_PTR),
        fixed("_malloc_size", RET_SIZE, PK_PTR),
        fixed("_dispatch_get_global_queue", RET_PTR, PK_LONG, PK_UINT64),
        fixed("_dispatch_queue_create", RET_PTR, PK_PTR, PK_PTR),
        fixed("_swift_getTypeByMangledNameInContext", RET_PTR, PK_PTR, PK_SIZE, PK_PTR, PK_PTR),
        fixed("_$ss21_findStringSwitchCase5cases6stringSiSays06StaticB0VG_SStF", RET_LONG, PK_PTR, PK_UINT64, PK_UINT64),
        fixed("__availability_version_check", RET_UINT, PK_UINT, PK_PTR),
        fixed("_sched_yield", RET_INT),
        fixed("_reallocf", RET_PTR, PK_PTR, PK_SIZE),
        fixed("_strpbrk", RET_PTR, PK_PTR, PK_PTR),
        fixed("_frexp", RET_DOUBLE, PK_DOUBLE, PK_PTR),
        fixed("_CCRandomGenerateBytes", RET_INT, PK_PTR, PK_SIZE),
        fixed("_vsnprintf", RET_INT, PK_PTR, PK_SIZE, PK_PTR, PK_PTR),
        fixed("_glClearColor", RET_VOID, PK_FLOAT, PK_FLOAT, PK_FLOAT, PK_FLOAT),
        fixed("_glClear", RET_VOID, PK_UINT),
        fixed("_glGetIntegerv", RET_VOID, PK_UINT, PK_PTR),
        fixed("_glBindFramebuffer", RET_VOID, PK_UINT, PK_UINT),
        fixed("_glGetFloatv", RET_VOID, PK_UINT, PK_PTR),
        fixed("_glDisable", RET_VOID, PK_UINT),
        fixed("_swift_arrayInitWithCopy", RET_VOID, PK_PTR, PK_PTR, PK_SIZE, PK_PTR),
        fixed("_qsort", RET_VOID, PK_PTR, PK_SIZE, PK_SIZE, PK_PTR),
        fixed("_pthread_rwlock_wrlock", RET_INT, PK_PTR),
        fixed("_vfprintf", RET_INT, PK_PTR, PK_PTR, PK_PTR),
        fixed("_cos", RET_DOUBLE, PK_DOUBLE),
        fixed("_sin", RET_DOUBLE, PK_DOUBLE),
        fixed("_sinf", RET_FLOAT, PK_FLOAT),
        fixed("_exp2f", RET_FLOAT, PK_FLOAT),
        fixed("_pow", RET_DOUBLE, PK_DOUBLE, PK_DOUBLE),
        fixed("_isxdigit", RET_INT, PK_INT),
        fixed("___dynamic_cast", RET_PTR, PK_PTR, PK_PTR, PK_PTR, PK_LONG),
        fixed("___memset_chk", RET_PTR, PK_PTR, PK_INT, PK_SIZE, PK_SIZE),
        fixed("_puts", RET_INT, PK_PTR),
        fixed("_swift_bridgeObjectRelease", RET_VOID, PK_PTR),
        fixed("_swift_bridgeObjectRetain", RET_PTR, PK_PTR),
        fixed("_swift_release", RET_VOID, PK_PTR),
    };
    const hex::StringView symbol(sym_name);
    for (const auto& entry : imports) {
      if (symbol == hex::StringView(entry.name, entry.name_len)) {
        ks = &entry;
        break;
      }
    }
  }
  if (!ks && verified_import && sym_name) {
    const hex::StringView sv(sym_name);
    const bool is_f32 = (sv == hex::StringView("___sincosf_stret", 16u));
    const bool is_f64 = (sv == hex::StringView("___sincos_stret", 15u));
    if ((sv == hex::StringView("_$s10Foundation3URLVMa") ||
         sv == hex::StringView("_$s8Dispatch0A3QoSVMa") ||
         sv == hex::StringView("_$s10Foundation4DateVMa") ||
         sv == hex::StringView("_$s8Dispatch0A13WorkItemFlagsVMa") ||
         sv == hex::StringView("_$s10Foundation10URLRequestVMa") ||
         sv == hex::StringView("_$sSo17OS_dispatch_queueC8DispatchE20AutoreleaseFrequencyOMa") ||
         sv == hex::StringView("_$sSo17OS_dispatch_queueC8DispatchE10AttributesVMa") ||
         sv == hex::StringView("_$s10Foundation11JSONEncoderCMa") ||
         sv == hex::StringView("_$ss25FloatingPointRoundingRuleOMa") ||
         sv == hex::StringView("_$s10Foundation4UUIDVMa") ||
         sv == hex::StringView("_$s10Foundation11JSONDecoderCMa") ||
         sv == hex::StringView("_$sSS10FoundationE8EncodingVMa") ||
         sv == hex::StringView("_$s9CryptoKit0aB5ErrorOMa") ||
         sv == hex::StringView("_$s8Dispatch0A4TimeVMa") ||
         sv == hex::StringView("_$s7Network13NWPathMonitorCMa") ||
         sv == hex::StringView("_$s10Foundation12CharacterSetVMa") ||
         sv == hex::StringView("_$s10Foundation6LocaleVMa") ||
         sv == hex::StringView("_$sScMMa")) && max_args >= 1u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 1u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_UINT64);
      out->args = arg_buf;
      return true;
    }
    if (sv == hex::StringView("_swift_updateClassMetadata2") && max_args >= 5u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 5u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_UINT64);
      arg_buf[2] = make_param_type_desc(hex_known_sigs::PK_SIZE);
      arg_buf[3] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[4] = make_param_type_desc(hex_known_sigs::PK_PTR);
      out->args = arg_buf;
      return true;
    }
    if (sv == hex::StringView("_$sSDMa") && max_args >= 4u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 4u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_UINT64);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[2] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[3] = make_param_type_desc(hex_known_sigs::PK_PTR);
      out->args = arg_buf;
      return true;
    }
    if (sv == hex::StringView("__ZNSt3__111__call_onceERVmPvPFvS2_E") && max_args >= 3u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->has_return = true;
      out->arg_count = 3u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[2] = make_param_type_desc(hex_known_sigs::PK_PTR);
      out->args = arg_buf;
      out->ret = make_ret_type_desc(hex_known_sigs::RET_VOID);
      return true;
    }
    if ((sv == hex::StringView("_swift_getSingletonMetadata", 27u) ||
         sv == hex::StringView("_$sSaMa", 7u) ||
         sv == hex::StringView("_$sSqMa", 7u)) && max_args >= 2u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 2u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_UINT64);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      out->args = arg_buf;
      return true;
    }
    if (sv == hex::StringView("_swift_getGenericMetadata", 25u) && max_args >= 3u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 3u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_UINT64);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[2] = make_param_type_desc(hex_known_sigs::PK_PTR);
      out->args = arg_buf;
      return true;
    }
    if (sv == hex::StringView("_swift_allocError", 17u) && max_args >= 4u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 4u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[2] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[3] = make_param_type_desc(hex_known_sigs::PK_UINT);
      arg_buf[3].bits = 8u;
      arg_buf[3].bytes = 1u;
      arg_buf[3].type_name = "bool";
      out->args = arg_buf;
      return true;
    }
    if (sv == hex::StringView("_swift_getAssociatedTypeWitness", 31u) && max_args >= 5u && arg_buf) {
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 5u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_UINT64);
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[2] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[3] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[4] = make_param_type_desc(hex_known_sigs::PK_PTR);
      out->args = arg_buf;
      return true;
    }
    const bool is_cgrect_2 = (sv == hex::StringView("_CGRectIntersection", 19u) ||
                              sv == hex::StringView("_CGRectUnion", 12u));
    const bool is_cgrect_inset = (sv == hex::StringView("_CGRectInset", 12u));
    if ((is_cgrect_2 || is_cgrect_inset) && arg_buf) {
      const uint32_t argc = is_cgrect_2 ? 8u : 6u;
      if (max_args >= argc) {
        static const hex::abi::MemberDesc kCGRectMembers[4] = {
            {"double", 64u, 8u, 0u, 8u, nullptr, 0u, 0u, 0u, false},
            {"double", 64u, 8u, 8u, 8u, nullptr, 0u, 0u, 0u, false},
            {"double", 64u, 8u, 16u, 8u, nullptr, 0u, 0u, 0u, false},
            {"double", 64u, 8u, 24u, 8u, nullptr, 0u, 0u, 0u, false},
        };
        *out = hex::abi::CallPrototype{};
        out->library_proto = true;
        out->has_args = true;
        out->arg_count = argc;
        out->fixed_param_count = -1;
        for (uint32_t ai = 0u; ai < argc; ++ai) {
          arg_buf[ai] = make_param_type_desc(hex_known_sigs::PK_DOUBLE);
        }
        out->args = arg_buf;
        out->has_return = true;
        out->ret.type_name = "CGRect";
        out->ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
        out->ret.is_hfa = hex::abi::TriBool::TRUE_VAL;
        out->ret.bits = 256u;
        out->ret.bytes = 32u;
        out->ret.alignment = 8u;
        out->ret.has_layout = true;
        out->ret.members = kCGRectMembers;
        out->ret.member_count = 4u;
        return true;
      }
    }
    if ((is_f32 || is_f64) && max_args >= 1u && arg_buf) {
      const uint32_t eb = is_f32 ? 32u : 64u;
      const uint32_t eby = is_f32 ? 4u : 8u;
      static const hex::abi::MemberDesc kF32Members[2] = {
          {"float", 32u, 4u, 0u, 4u, nullptr, 0u, 0u, 0u, false},
          {"float", 32u, 4u, 4u, 4u, nullptr, 0u, 0u, 0u, false},
      };
      static const hex::abi::MemberDesc kF64Members[2] = {
          {"double", 64u, 8u, 0u, 8u, nullptr, 0u, 0u, 0u, false},
          {"double", 64u, 8u, 8u, 8u, nullptr, 0u, 0u, 0u, false},
      };
      *out = hex::abi::CallPrototype{};
      out->library_proto = true;
      out->has_args = true;
      out->arg_count = 1u;
      out->fixed_param_count = -1;
      arg_buf[0] = make_param_type_desc(is_f32 ? hex_known_sigs::PK_FLOAT : hex_known_sigs::PK_DOUBLE);
      out->args = arg_buf;
      out->has_return = true;
      out->ret.type_name = is_f32 ? "__float2" : "__double2";
      out->ret.is_aggregate = hex::abi::TriBool::TRUE_VAL;
      out->ret.is_hfa = hex::abi::TriBool::TRUE_VAL;
      out->ret.bits = 2u * eb;
      out->ret.bytes = 2u * eby;
      out->ret.alignment = eby;
      out->ret.has_layout = true;
      out->ret.members = is_f32 ? kF32Members : kF64Members;
      out->ret.member_count = 2u;
      return true;
    }
  }
  if (!ks) {
    if (!name.decorated && !verified_import) return false;
    auto equals = [&](const char* expected, uint32_t len) {
      return name.len == len && has_prefix_at(name.data, 0u, expected, len);
    };
    const bool gamma = equals("lgammaf_r", 9u);
    const bool bessel = equals("j0f", 3u) || equals("j1f", 3u) ||
                        equals("y0f", 3u) || equals("y1f", 3u);
    const uint32_t count = gamma ? 2u : 1u;
    if ((!gamma && !bessel) || count > max_args || !arg_buf) return false;
    *out = hex::abi::CallPrototype{};
    // #10090, test_import_tail_returns: b j0f@plt forwards float in S0.
    // The exact signature below is authoritative only for a verified import.
    out->library_proto = verified_import;
    out->has_args = true;
    out->arg_count = count;
    out->fixed_param_count = static_cast<int32_t>(count);
    arg_buf[0] = make_param_type_desc(hex_known_sigs::PK_FLOAT);
    if (gamma) {
      arg_buf[1] = make_param_type_desc(hex_known_sigs::PK_PTR);
      arg_buf[1].type_name = "int *";
    }
    out->args = arg_buf;
    out->has_return = true;
    out->ret = make_ret_type_desc(hex_known_sigs::RET_FLOAT);
    return true;
  }
  if (ks->param_count > max_args) return false;
  if (ks->param_count > 0u && !arg_buf) return false;
  *out = hex::abi::CallPrototype{};
  out->has_args = true;
  // #10090, test_import_tail_returns: cabs has only arity information.
  // RET_NONE's uint64_t placeholder cannot establish a tail return.
  out->library_proto = verified_import && ks->ret != hex_known_sigs::RET_NONE;
  out->arg_count = ks->param_count;
  out->variadic = (ks->flags & 1u) != 0u;
  out->fixed_param_count = out->variadic ? static_cast<int32_t>(ks->param_count) : -1;
  for (uint32_t i = 0u; i < ks->param_count; ++i) {
    arg_buf[i] = make_param_type_desc(ks->params[i]);
    if (ks->params[i] == hex_known_sigs::PK_PTR) {
      // These table entries have precise C pointee types, not merely the
      // generic ABI pointer placeholder used by many other library entries.
      const auto is = [&](const char* name, uint32_t len) {
        return ks->name_len == len && has_prefix_at(ks->name, 0u, name, len);
      };
      if ((is("frexpf", 6u) && i == 1u) || (is("remquof", 7u) && i == 2u))
        arg_buf[i].type_name = "int *";
      else if ((is("modff", 5u) && i == 1u) || (is("sincosf", 7u) && i >= 1u))
        arg_buf[i].type_name = "float *";
    }
  }
  // REG-SWIFT-EXECUTOR: fileIsASCII is a bool in W2.
  // NSPathUtilities.h likewise takes BOOL expandTilde in W2.
  if (verified_import &&
      ((ks->param_count == 6u && hex::StringView(sym_name) == "_swift_task_reportUnexpectedExecutor") ||
       (ks->param_count == 3u && hex::StringView(sym_name) == "_NSSearchPathForDirectoriesInDomains"))) {
    arg_buf[2].type_name = "bool";
    arg_buf[2].bits = 8u;
    arg_buf[2].bytes = 1u;
  }
  // REG-SWIFT-SELF-IMPORT: Hasher.swift overloads take UInt8 or UInt64.
  // KnownSig has no unsigned byte. Narrow only this exact verified overload.
  if (verified_import && ks->param_count == 2u &&
      hex::StringView(sym_name) == "_$ss6HasherV8_combineyys5UInt8VF") {
    arg_buf[0].type_name = "uint8_t";
    arg_buf[0].bits = 8u;
    arg_buf[0].bytes = 1u;
  }
  if (verified_import && ks->param_count == 5u &&
      hex::StringView(sym_name) == "_swift_unexpectedError") {
    arg_buf[3].type_name = "bool";
    arg_buf[3].bits = 8u;
    arg_buf[3].bytes = 1u;
  }
  if (verified_import && ks->param_count == 1u &&
      hex::StringView(sym_name) == "_$sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF") {
    arg_buf[0].type_name = "bool";
    arg_buf[0].bits = 8u;
    arg_buf[0].bytes = 1u;
  }
  if (verified_import && ks->param_count &&
      (hex::StringView(sym_name) == "_$sSS6appendyySSF" ||
       hex::StringView(sym_name) == "_$ss11_StringGutsV4growyySiF" ||
       hex::StringView(sym_name) == "_$ss6HasherV8_combineyys5UInt8VF" ||
       hex::StringView(sym_name) == "_$ss6HasherV8_combineyys6UInt64VF" ||
       hex::StringView(sym_name) == "_$ss6HasherV8_combineyySuF"))
    arg_buf[ks->param_count - 1u].swift_role = hex::abi::SwiftParamRole::SWIFT_SELF;
  out->args = (ks->param_count > 0u) ? arg_buf : nullptr;
  out->has_return = true;
  if ((ks->flags & 4u) != 0u) {
    out->ret = hex::abi::TypeDesc{};
    out->ret.indirect_result = true;
    out->ret.abi_class_hint = "indirect";
  } else {
    out->ret = make_ret_type_desc(ks->ret);
  }
  // REG-MACHO-BOOL-ABI (test_verified_macho_imports): refine the exact
  // verified entries only. Unlike C bool, CFNumberGetValue returns
  // MacTypes.h Boolean, which may carry any unsigned byte.
  if (verified_import && ks->ret == hex_known_sigs::RET_UINT &&
      (hex::StringView(sym_name) == "_swift_isUniquelyReferenced_nonNull_native" ||
       hex::StringView(sym_name) == "_swift_isEscapingClosureAtFileLocation" ||
       hex::StringView(sym_name) == "_swift_isUniquelyReferencedNonObjC_nonNull_bridgeObject" ||
       hex::StringView(sym_name) == "_swift_task_isCurrentExecutor" ||
       hex::StringView(sym_name) == "_objc_opt_isKindOfClass" ||
       hex::StringView(sym_name) == "_objc_opt_respondsToSelector" ||
       hex::StringView(sym_name) == "_SecTrustEvaluateWithError" ||
       hex::StringView(sym_name) == "_CFNumberGetValue" ||
       hex::StringView(sym_name) == "_$sSo13os_log_type_ta0A0E5debugABvgZ" ||
       hex::StringView(sym_name) == "_$sSo13os_log_type_ta0A0E5errorABvgZ" ||
       hex::StringView(sym_name) == "_swift_dynamicCast" ||
       hex::StringView(sym_name) == "__availability_version_check" ||
       hex::StringView(sym_name) == "_sel_isEqual" ||
       hex::StringView(sym_name) == "_class_addMethod" ||
       hex::StringView(sym_name) == "_CFStringHasPrefix" ||
       hex::StringView(sym_name) == "_CFStringGetCString" ||
       hex::StringView(sym_name) == "_CGRectIsEmpty" ||
       hex::StringView(sym_name) == "_CGRectIsNull" ||
       hex::StringView(sym_name) == "_CGRectEqualToRect")) {
    out->ret.bits = 8u;
    out->ret.bytes = 1u;
    const bool is_u8 = hex::StringView(sym_name) == "_CFNumberGetValue" ||
                       hex::StringView(sym_name) == "_$sSo13os_log_type_ta0A0E5debugABvgZ" ||
                       hex::StringView(sym_name) == "_$sSo13os_log_type_ta0A0E5errorABvgZ";
    out->ret.type_name = is_u8 ? "uint8_t" : "bool";
  }
  return true;
}

// REG-ARM64-SPILL-ARGS (test_spilled_word_leaf): GCC -O0 add spills W0
// and W1 and reloads W1 as a temporary. Scanning caller writes also saw
// the stale X2 from a preceding buffer copy. Count the actual register
// inputs of a word leaf with a private, balanced spill frame.
static uint32_t spilled_word_inputs(const uint32_t* words, const ir::DecInsn* dec, uint32_t n,
                                    bool diamond, uint8_t& gp_writes, uint8_t& gp_defined) {
  using namespace hex::decompiler::ir;
  if (n < 3u || dec[0].kind != DEC_SP_ADD_IMM || dec[n - 1u].kind != DEC_SP_ADD_IMM)
    return 0u;
  const int64_t bytes = dec[n - 1u].imm_s;
  if (bytes <= 0 || bytes > 256 || (bytes & 15) || dec[0].imm_s != -bytes) return 0u;

  uint64_t slots = 0u, written = 0u, inputs = 0u;
  uint64_t entry_slots = 0u, entry_written = 0u, fallthrough_written = 0u;
  uint32_t alternate = 0u;
  bool flags_defined = false;
  for (uint32_t i = 1u; i + 1u < n; ++i) {
    const auto& op = dec[i];
    // REG-ARM64-SPILL-DIAMOND (test_word_diamond): B.cond splits two
    // arms. Only the shared frame teardown may follow their join.
    if (diamond && op.kind == DEC_B_COND) {
      if (!flags_defined || alternate || op.target_idx <= i + 1u || op.target_idx >= n - 1u)
        return 0u;
      alternate = op.target_idx;
      if (dec[alternate - 1u].kind != DEC_B || dec[alternate - 1u].target_idx != n - 1u)
        return 0u;
      entry_slots = slots;
      entry_written = written;
      continue;
    }
    if (diamond && i + 1u == alternate) {
      if (!slots || !(written & 1u)) return 0u;
      fallthrough_written = written;
      slots = entry_slots;
      written = entry_written;
      continue;
    }
    if (op.width != 32u || (op.flags & (DEC_FLAG_FP_SIMD | DEC_FLAG_USES_SP))) return 0u;
    switch (op.kind) {
      case DEC_MEM_LOAD: case DEC_MEM_STORE: {
        // [SP,#bytes] is an incoming argument. Only initialized private
        // words can be read, with no aliases, indexing or writeback.
        if (op.rn != 31u || op.addr_mode != ADDR_UNSIGNED_OFFSET || op.aux != 4u ||
            op.imm_s < 0 || op.imm_s > bytes - 4) return 0u;
        const uint64_t slot = 1ULL << (op.imm_s / 4);
        if (op.kind == DEC_MEM_STORE) slots |= slot;
        else if (!(slots & slot)) return 0u;
        break;
      }
      case DEC_ADD_REG: case DEC_SUB_REG: case DEC_ADD_IMM: case DEC_SUB_IMM:
      case DEC_LOGIC_REG: case DEC_LOGIC_IMM: case DEC_MADD: case DEC_MSUB:
      case DEC_MOVZ: case DEC_MOVN:
        break;
      case DEC_COND_SEL:
        if (!diamond || !flags_defined) return 0u;
        break;
      default: return 0u;
    }
    if (op.flags & DEC_FLAG_SETS_FLAGS) flags_defined = true;
    const auto effects = arm64_reg_effects(words[i], op);
    if (effects.may_write & ~(diamond ? 0xffULL : 0x3ffffULL)) return 0u;
    gp_writes |= static_cast<uint8_t>(effects.may_write & 0xfeu);
    inputs |= effects.reads & ~written;
    written |= effects.writes;
  }
  // REG-ARM64-DIAMOND-PAIR (test_word_diamond): X1 can be a result
  // only when both paths define it. A name conveys no result shape.
  if (diamond && (!alternate || inputs != 1u)) return 0u;
  // #10208 (test_word_diamond): the union clobbers incoming registers,
  // but only the intersection can supply independent Swift return pieces.
  gp_defined = static_cast<uint8_t>((diamond ? fallthrough_written & written : written) & 0xfeu);
  if (!slots || !(written & 1u) || !inputs || inputs > 0xffu || (inputs & (inputs + 1u))) return 0u;
  uint32_t count = 0u;
  for (; inputs; inputs >>= 1u) ++count;
  return count;
}

// REG-ARM64-LEAF-COPY (test_leaf_memory_inputs): LDRH W9,[X2];
// STRH W9,[X0] can consume an untouched X2 after a caller prepared X0
// and X1. Accept straight-line integer copies with scratch-only writes.
// Each pointer is an incoming GP or that GP plus a local constant.
static uint32_t copy_leaf_inputs(const hex::decompiler::ir::DecInsn* dec, uint32_t n) {
  using namespace hex::decompiler::ir;
  uint32_t address = 0xffu, constant = 0u, loaded = 0u, inputs = 0u;
  bool stored = false;
  for (uint32_t i = 0; i < n; ++i) {
    const auto& op = dec[i];
    if (op.flags || op.rd < 8u || op.rd > 17u) return 0u;
    const uint32_t dest = 1u << op.rd;
    const bool memory = op.kind == DEC_MEM_LOAD || op.kind == DEC_MEM_STORE;
    if (memory || op.kind == DEC_ADD_REG) {
      if (op.rn >= 18u || !(address & (1u << op.rn))) return 0u;
      if (op.rn < 8u) inputs |= 1u << op.rn;
      if (memory && op.addr_mode != ADDR_UNSIGNED_OFFSET) return 0u;
    }
    if (op.kind == DEC_MEM_STORE) {
      if (!(loaded & dest)) return 0u;
      stored = true;
      continue;
    }
    if (op.kind == DEC_ADD_REG &&
        (op.width != 64u || op.rm >= 18u || !(constant & (1u << op.rm)))) return 0u;
    constant &= ~dest;
    loaded &= ~dest;
    address &= ~dest;
    if (op.kind == DEC_MEM_LOAD) loaded |= dest;
    else if (op.kind == DEC_ADD_REG) address |= dest;
    else if (op.kind == DEC_MOVZ) constant |= dest;
    else return 0u;
  }
  if (!stored || !inputs || (inputs & (inputs + 1u))) return 0u;
  uint32_t count = 0u;
  for (; inputs; inputs >>= 1u) ++count;
  return count;
}

// #10016, test_leaf_call_evidence. A caller may only set X0 before
// BL while the target reads X0 and the incoming X1. Collect actual entry
// uses before DCE, including addresses, rather than counting destinations
// in a caller-side instruction window.
HexStatus infer_arm64_leaf_proto(hex::Arena& scratch, UserDecompileContext& ctx, uint64_t addr,
                                 const uint32_t* words, uint32_t word_count) {
  using namespace hex::decompiler::ir;
  using namespace hex_known_sigs;
  uint32_t n = 0;
  while (n < word_count && words[n] != 0xd65f03c0u) ++n;
  if (!n || n == word_count) return HEX_ERR_UNSUPPORTED;
  // REG-10194-GETTER (test_leaf_call_evidence): incoming X0..X2 were
  // forwarded to a global getter. ADRP Xt; LDR X0,[Xt,#imm]; RET reads
  // no arguments. Restrict Xt to the result or a scratch register, so
  // this summary cannot hide a second result or a callee-saved write.
  const uint32_t tmp = words[0] & 31u;
  auto mark_proven_leaf = [&](HexStatus st) {
    if (st == HEX_OK) {
      if (const auto* entry = ctx.lookup_call_proto(addr))
        ctx.call_protos[entry - ctx.call_protos].proven_leaf = true;
    }
    return st;
  };
  if (n == 2u && (tmp == 0u || (tmp >= 8u && tmp <= 17u)) &&
      (words[0] & 0x9f000000u) == 0x90000000u &&
      (words[1] & 0xffc003ffu) == (0xf9400000u | (tmp << 5u))) {
    // REG-ARM64-PROVEN-LEAF (test_proven_leaf_contract): ADRP+LDR X0+RET
    // uses no SP, X8, V0..V7, calls, or callee-saved regs; defines X0.
    return mark_proven_leaf(ctx.add_call_proto(addr, 0u, RET_UINT64, kCallProtoInferred, nullptr, 0u, true));
  }
  // REG-ARM64-LEAF-ADDRESS (test_leaf_address_inputs): ADRP X0; ADD
  // X0,X0,#1304; MOV X1,#0; RET. Both words are defined locally.
  // Keep X1 as a possible second result and leave the result type open.
  if ((n == 2u || (n == 3u && (words[2] & 0xff80001fu) == 0xd2800001u)) &&
      (words[0] & 0x9f00001fu) == 0x90000000u && (words[1] & 0xff8003ffu) == 0x91000000u) {
    const uint8_t writes = n == 3u ? 2u : 0u;
    const auto st = ctx.add_call_proto(addr, 0u, RET_NONE, kCallProtoInferred, nullptr, 0u, true, writes, writes);
    return mark_proven_leaf(st);
  }
  SsaFunction fn{};
  SsaBuildOptions opts{};
  opts.run_optimize = false;
  const auto st = build_arm64_ssa(scratch, words, n + 1u, addr, &opts, &fn);
  if (st != HEX_OK) return st;
  if (const auto count = copy_leaf_inputs(fn.dec, n)) {
    uint8_t args[8]{};
    for (uint32_t i = 0; i < count; ++i) args[i] = PK_PTR;
    // X0 was never written. A store does not establish a void return.
    const auto cst = ctx.add_call_proto(addr, count, RET_NONE, kCallProtoInferred, args, count, true);
    if (fn.num_blocks == 1u && fn.terms[0].op == TERM_RET) return mark_proven_leaf(cst);
    return cst;
  }
  // Limit this refinement to the named-call argument scan.
  const bool diamond = fn.num_blocks == 4u && n <= 32u && ctx.lookup_name(addr);
  if ((!diamond && fn.num_blocks != 1u) || fn.terms[fn.num_blocks - 1u].op != TERM_RET ||
      fn.ret_abi_ambiguous || !fn.has_ret_val) return HEX_ERR_UNSUPPORTED;

  uint8_t gp_writes = 0u;
  uint8_t gp_defined = 0u;
  if (const uint32_t count = spilled_word_inputs(words, fn.dec, n, diamond, gp_writes, gp_defined)) {
    // REG-ARM64-SPILL-TAIL (test_spilled_word_leaf): reading an untouched
    // X1 after BL consumes its original value. A load into W1, however,
    // can provide a second result. Keep preservation separate from arity.
    uint8_t kinds[8]{};
    for (uint32_t i = 0u; i < count; ++i) kinds[i] = PK_UINT;
    // Let the caller establish whether the second result is used.
    const auto result = diamond && !(gp_defined & 2u) ? RET_UINT : RET_NONE;
    return ctx.add_call_proto(addr, count, result, kCallProtoInferred, kinds, count, true, gp_writes, gp_defined);
  }
  if (diamond) return HEX_ERR_UNSUPPORTED;

  // A single scalar bank and width must describe the entire leaf. In
  // particular a call, stack access or a second result register requires
  // information this summary cannot convey.
  bool flags_defined = false;
  bool writes_result = false, has_ccmp = false;
  bool fp_mem_load = false;
  uint8_t fp_width = 0u;
  for (uint32_t i = 0; i < n; ++i) {
    const auto& op = fn.dec[i];
    if (op.kind == DEC_NOP) continue;
    if (op.flags & DEC_FLAG_USES_SP) return HEX_ERR_UNSUPPORTED;
    // REG-ARM64-LEAF-CCMP (test_leaf_memory_inputs): CMP; CCMP; CSET
    // is self-contained. CCMP consumes NZCV and produces only NZCV.
    if (op.kind == DEC_CCMP_IMM || op.kind == DEC_CCMP_REG) {
      if (!flags_defined || fn.ret_is_fp) return HEX_ERR_UNSUPPORTED;
      has_ccmp = true;
      continue;
    }
    if (op.rd > 0u && op.rd < 8u) return HEX_ERR_UNSUPPORTED;
    if (op.rd == 0u) writes_result = true;
    // #10016: CSINV W0,W0,WZR,CC in isolation depends on incoming
    // NZCV. In a leaf with CMP W8,#30 the condition is internal
    // (test_leaf_call_evidence). Never synthesize a flag parameter.
    if (op.kind == DEC_COND_SEL && !flags_defined) return HEX_ERR_UNSUPPORTED;
    if (op.flags & DEC_FLAG_SETS_FLAGS) flags_defined = true;
    // #10016: ldr x0,[x1],#8 also defines X1. A scalar result
    // summary cannot represent a possible second return (test_leaf_call_evidence).
    if (op.addr_mode == ADDR_PRE_INDEX || op.addr_mode == ADDR_POST_INDEX)
      return HEX_ERR_UNSUPPORTED;
    switch (op.kind) {
      case DEC_FP_BINOP: case DEC_FP_MADD: case DEC_FP_UNOP:
        if (!fn.ret_is_fp || fp_mem_load || (op.width != 32u && op.width != 64u) ||
            (fp_width && fp_width != op.width)) return HEX_ERR_UNSUPPORTED;
        fp_width = op.width;
        break;
      case DEC_MEM_LOAD:
        if (fn.ret_is_fp && (op.flags & DEC_FLAG_FP_SIMD)) {
          if (op.rd != 0u || (op.width != 32u && op.width != 64u) ||
              (fp_width && fp_width != op.width)) return HEX_ERR_UNSUPPORTED;
          fp_width = op.width;
          fp_mem_load = true;
          break;
        }
        if (fn.ret_is_fp || (op.flags & DEC_FLAG_FP_SIMD)) return HEX_ERR_UNSUPPORTED;
        break;
      case DEC_ADD_IMM: case DEC_SUB_IMM: case DEC_ADD_REG: case DEC_SUB_REG:
      case DEC_LOGIC_IMM: case DEC_LOGIC_REG: case DEC_MADD: case DEC_MSUB:
      case DEC_UDIV: case DEC_SDIV: case DEC_SHIFTV: case DEC_BITOP:
      case DEC_MOVZ: case DEC_MOVN: case DEC_MOVK:
      case DEC_COND_SEL:
        if (fn.ret_is_fp || (op.flags & DEC_FLAG_FP_SIMD)) return HEX_ERR_UNSUPPORTED;
        break;
      default: return HEX_ERR_UNSUPPORTED;
    }
  }
  if (!writes_result) return HEX_ERR_UNSUPPORTED;
  if (has_ccmp) {
    // Restrict the extension to scalar conditional results. Avoid
    // clobbers of platform, preserved and link registers and non-NOP hints.
    if (fn.dec[n-1u].kind != DEC_COND_SEL || fn.dec[n-1u].rd != 0u) return HEX_ERR_UNSUPPORTED;
    for (uint32_t i = 0; i < n; ++i) {
      const auto& op = fn.dec[i];
      if ((op.rd >= 18u && op.rd < 31u) || (op.kind == DEC_NOP && words[i] != 0xd503201fu))
        return HEX_ERR_UNSUPPORTED;
    }
  }
  uint32_t mask = 0u;
  const uint8_t want_param_class = (fp_width && !fp_mem_load) ? REG_CLASS_VEC : REG_CLASS_GP;
  for (uint32_t i = 0; i < fn.num_insts; ++i) {
    const auto& ins = fn.insts[i];
    const uint32_t inputs[] = {ins.src0, ins.src1, ins.src2};
    for (const auto id : inputs) {
      if (id >= fn.num_insts) continue;
      const auto& input = fn.insts[id];
      if (input.op == OP_CALLEE_SAVED) return HEX_ERR_UNSUPPORTED;
      if (input.op != OP_PARAM || input.reg_class == REG_CLASS_MEM) continue;
      if (input.reg_class != want_param_class || input.imm >= 8u)
        return HEX_ERR_UNSUPPORTED;
      mask |= 1u << input.imm;
    }
  }
  // Do not fill holes with fictitious parameters. These could instead be
  // aligned argument pieces, implicit registers or an aggregate.
  if (!mask || (mask & (mask + 1u))) return HEX_ERR_UNSUPPORTED;
  uint8_t args[HEX_USER_CTX_MAX_CALL_PROTO_ARGS]{};
  uint32_t count = 0;
  for (; mask; mask >>= 1u)
    args[count++] = (!fp_mem_load && fp_width == 32u) ? PK_FLOAT :
                    (!fp_mem_load && fp_width) ? PK_DOUBLE : PK_UINT64;
  const auto ret = fp_width == 32u ? RET_FLOAT : fp_width ? RET_DOUBLE :
                   has_ccmp && fn.dec[n-1u].width == 32u ? RET_UINT : RET_UINT64;
  const auto status = ctx.add_call_proto(addr, count, ret, kCallProtoInferred, args, count, true);
  // REG-ARM64-ACCESSOR (test_accessor_contract): LDR; CMP; CCMP; CSET
  // already passes scalar inference, so the host will never map this
  // body again. Preserve separate evidence only for a complete proof.
  if (status == HEX_OK && count == 1u && !fp_width &&
      verify_arm64_word_accessor({addr, words, n + 1u})) {
    if (const auto* entry = ctx.lookup_call_proto(addr))
      ctx.call_protos[entry - ctx.call_protos].word_accessor = true;
  }
  if (status == HEX_OK && fn.num_blocks == 1u && fn.terms[0].op == TERM_RET) {
    bool pure_leaf = true;
    for (uint32_t i = 0u; i < n; ++i) {
      const auto& op = fn.dec[i];
      if ((op.rd >= 18u && op.rd < 31u) || (op.kind == DEC_NOP && words[i] != 0xd503201fu)) {
        pure_leaf = false;
        break;
      }
    }
    if (pure_leaf) mark_proven_leaf(status);
  }
  return status;
}

void set_ir_pipeline_scratch_arena(hex::Arena* scratch) {
  g_ir_scratch_arena = scratch;
}

HexStatus try_emit_arm64_ir_pipeline_session(
    hex::decompiler::DecompSession& session,
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len) {
  session.reset_result();
  if (!session.emit) return HEX_ERR_INVALID_ARG;
  const char* txt = nullptr;
  uint32_t txt_len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  bool uctx_applied = false;
  uint32_t loss_flags = HEX_DECOMP_LOSS_NONE;
  const HexStatus st = try_emit_arm64_ir_pipeline_impl(
      words, word_count, base_addr, func_name_utf8, func_name_len,
      session.emit_flags, session.uctx, session.til, session.abi, &session.budget, &session.rodata,
      &session.callee_code, session.display_elf,
      *session.emit, session.scratch,
      &txt, &txt_len, &lm, &lm_cnt, &uctx_applied, &loss_flags, &session.result.uncertain_call_pc);
  if (st == HEX_OK && txt && txt_len > 0u) {
    session.result.text = txt;
    session.result.text_len = txt_len;
    session.result.linemap = lm;
    session.result.linemap_count = lm_cnt;
    session.result.loss_flags = loss_flags;
    session.result.last_tier = HEX_DECOMP_TIER_PASS_IR_PIPELINE;
    session.result.user_ctx_applied = uctx_applied;
  }
  return st;
}

HexStatus try_emit_arm64_ir_pipeline(
    const uint32_t* words,
    uint32_t word_count,
    uint64_t base_addr,
    const char* func_name_utf8,
    uint32_t func_name_len,
    uint32_t emit_flags,
    hex::Arena& emit_arena,
    const char** out_text,
    uint32_t* out_text_len,
    const HexLineMapEntry** out_linemap,
    uint32_t* out_linemap_count) {
  return try_emit_arm64_ir_pipeline_impl(
      words, word_count, base_addr, func_name_utf8, func_name_len,
      emit_flags, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, {},
      emit_arena, g_ir_scratch_arena,
      out_text, out_text_len, out_linemap, out_linemap_count, nullptr, nullptr);
}

}  // namespace hex::decompiler::passes
