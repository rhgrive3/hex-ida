#include "decompiler/known_call_sigs_table.hpp"
#include "decompiler/ir/ir_reduction_display.hpp"
#include "decompiler/ir/ir_subscript.hpp"
#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_c_display_fold.hpp"
#include "decompiler/ir/ir_ctype_bridge.hpp"
#include "decompiler/ir/ir_frame_display.hpp"
#include "decompiler/ir/ir_global_display.hpp"
#include "decompiler/ir/ir_objc_display.hpp"
#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_sp_analysis.hpp"

namespace hex::decompiler::ir {

namespace {

static constexpr uint32_t kMaxExprBuildDepth = 48u;

static inline uint32_t cstr_len_bounded(const char* s, uint32_t cap) {
  if (!s) return 0u;
  uint32_t n = 0u;
  while (n < cap && s[n] != '\0') ++n;
  return n;
}

static bool function_returns_void(const IrCBackendInput& input, const IrCBackendConfig& config) {
  if (input.user_ctx && input.user_ctx->has_ret_type()) {
    return user_declares_void_return(input.user_ctx);
  }
  return config.ret_type.kind == CTYPE_VOID && config.ret_type.ptr_depth == 0u;
}

static inline uint32_t format_hex_u64(uint64_t v, char* dst, uint32_t cap) {
  static constexpr char kHex[] = "0123456789abcdef";
  if (!dst || cap == 0u) return 0u;
  char tmp[16];
  uint32_t n = 0u;
  do {
    tmp[n++] = kHex[v & 0xFu];
    v >>= 4u;
  } while (v != 0ULL && n < 16u);
  uint32_t out = 0u;
  while (n > 0u && out + 1u < cap) {
    dst[out++] = tmp[--n];
  }
  dst[out] = '\0';
  return out;
}

static inline uint32_t format_prefixed_hex(const char* prefix, uint64_t v, char* dst, uint32_t cap) {
  if (!dst || cap == 0u) return 0u;
  uint32_t out = 0u;
  if (prefix) {
    for (uint32_t i = 0u; prefix[i] != '\0' && out + 1u < cap; ++i) {
      dst[out++] = prefix[i];
    }
  }
  out += format_hex_u64(v, dst + out, cap - out);
  return out;
}

static inline bool name_table_has_name(const IrNameTable* table, const char* name, uint32_t len,
                                       const uint64_t* own_target = nullptr) {
  if (!table || !name || len == 0u) return false;
  if (table->func_name_len == len) {
    bool eq = true;
    for (uint32_t i = 0u; i < len; ++i) {
      if (table->func_name[i] != name[i]) {
        eq = false;
        break;
      }
    }
    if (eq) return true;
  }
  for (uint32_t v = 0u; v < table->var_count; ++v) {
    if (table->vars[v].final_name_len != len) continue;
    bool eq = true;
    for (uint32_t i = 0u; i < len; ++i) {
      if (table->vars[v].final_name[i] != name[i]) {
        eq = false;
        break;
      }
    }
    if (eq) return true;
  }
  // PR #10199 (test_atomic_cas_fail_closed_and_diag): a local
  // __at_ptr_3_1 must not hide the later call __at_ptr_3_1(). A tail
  // transfer checking its own symbol allows references to that address.
  for (uint32_t i = 0u; i < table->call_count; ++i) {
    const auto& symbol = table->calls[i];
    if (own_target && symbol.target_addr == *own_target) continue;
    if (hex::StringView(symbol.name, symbol.name_len) == hex::StringView(name, len)) return true;
  }
  return false;
}

static inline uint32_t format_unique_temp_name(const IrNameTable* table, uint32_t idx, char* dst, uint32_t cap) {
  const uint32_t n = format_prefixed_hex("t_", idx, dst, cap);
  if (!name_table_has_name(table, dst, n)) return n;
  for (uint32_t suffix = 1u; suffix < 1000u; ++suffix) {
    char base[32];
    const uint32_t bn = format_prefixed_hex("t_", idx, base, sizeof(base));
    uint32_t pos = 0u;
    for (uint32_t i = 0u; i < bn && pos + 1u < cap; ++i) dst[pos++] = base[i];
    if (pos + 1u < cap) dst[pos++] = '_';
    char dbuf[12];
    uint32_t nd = 0u;
    uint32_t v = suffix;
    do {
      dbuf[nd++] = static_cast<char>('0' + (v % 10u));
      v /= 10u;
    } while (v != 0u && nd < 10u);
    while (nd > 0u && pos + 1u < cap) dst[pos++] = dbuf[--nd];
    dst[pos] = '\0';
    if (!name_table_has_name(table, dst, pos)) return pos;
  }
  return n;
}

// User-declared `long`/`long long` pointees keep their spelling as
// CTYPE_CUSTOM (PR #10061 review 4905572457) because int64_t is `long` on LP64
// Linux but `long long` on Darwin.
static inline bool is_preserved_long_spelling(const hex::StringView& n) {
  return n == hex::StringView("long", 4u) || n == hex::StringView("long long", 9u) ||
         n == hex::StringView("unsigned long", 13u) ||
         n == hex::StringView("unsigned long long", 18u);
}

static inline bool is_struct_ptr_type(const CType& ty) {
  if (ty.ptr_depth != 1u) return false;
  if (ty.kind == CTYPE_STRUCT) return true;
  if (ty.kind == CTYPE_CUSTOM && !ty.custom_name.empty()) {
    const hex::StringView n = ty.custom_name;
    if (n == hex::StringView("void", 4u) || n == hex::StringView("char", 4u) ||
        n == hex::StringView("int", 3u) || n == hex::StringView("uint8_t", 7u) ||
        n == hex::StringView("uint16_t", 8u) || n == hex::StringView("uint32_t", 8u) ||
        n == hex::StringView("uint64_t", 8u) || n == hex::StringView("int8_t", 6u) ||
        n == hex::StringView("int16_t", 7u) || n == hex::StringView("int32_t", 7u) ||
        n == hex::StringView("int64_t", 7u) || n == hex::StringView("float", 5u) ||
        n == hex::StringView("double", 6u) ||
        // PR #10061 review 4905927568: the preserved `long` spellings are
        // scalars, not structs: `unsigned long* a1` read at +8 printed
        // `a1->field_0x8`, which does not compile.
        is_preserved_long_spelling(n)) {
      return false;
    }
    return true;
  }
  return false;
}

static inline uint32_t follow_copies(const IrInst* insts, uint32_t inst_count, uint32_t id) {
  for (uint32_t step = 0u; step < 16u; ++step) {
    if (id == kNoVal || id >= inst_count) return kNoVal;
    const IrInst& ins = insts[id];
    if (ins.op == OP_COPY && ins.src0 != kNoVal && ins.src0 < inst_count && ins.src0 != id) {
      // HEX-AUD-010: Never strip a width-32 GP narrowing OP_COPY of a wider value.
      // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 2 aud010_*).
      if (ins.reg_class == REG_CLASS_GP && ins.width == 32u && insts[ins.src0].width > 32u) {
        break;
      }
      id = ins.src0;
      continue;
    }
    break;
  }
  return id;
}

// Bit i describes ConditionHolds(cc) for architectural NZCV word i.
static constexpr uint16_t kConditionMasks[] = {
    0xf0f0u, 0x0f0fu, 0xccccu, 0x3333u, 0xff00u, 0x00ffu, 0xaaaau,
    0x5555u, 0x0c0cu, 0xf3f3u, 0xaa55u, 0x55aau, 0x0a05u, 0xf5fau
};

struct DisplayCcmpCset {
  uint32_t flag = kNoVal;
  FoldedCmp gate, hit;
  bool fallback = false;
};

// HEX-CCMP-DISPLAY-CSET: CMP Wa,Wb; CCMP Wc,Wd,#4,LT; CSET Wd,GT
// should display two comparisons, not a lookup of packed NZCV. Only one
// boolean consumer can elide that flag's numeric temporary. Same-block direct
// integer SUB flags, pure GP inputs/constants, and a literal 0/1 select give
// the complete witness. Strict recompilation, numeric flags, variants with
// FP/CCMN or chained CCMP retain the former path.
// Executable semantic regression: test_ir_c_semantics_native.cpp.
static DisplayCcmpCset match_display_ccmp_cset(const IrInst* insts, uint32_t count,
                                              const uint32_t* uses, uint32_t at) {
  if (!uses || at >= count) return {};
  const auto& sel = insts[at];
  if (sel.dead || sel.op != OP_SELECT || sel.reg_class != REG_CLASS_GP ||
      sel.width != 32u || sel.subop >= 14u) return {};
  const uint32_t id = sel.src0;
  if (id >= at || uses[id] != 1u) return {};
  const auto& ccmp = insts[id];
  if (ccmp.dead || ccmp.op != OP_FLAG_CCMP || ccmp.reg_class != REG_CLASS_FLAGS ||
      ccmp.width != 32u || ccmp.block != sel.block) return {};
  auto constant = [&](uint32_t raw, uint8_t width, uint32_t before) -> const IrInst* {
    const uint32_t i = follow_copies(insts, count, raw);
    if (i >= before) return nullptr;
    const auto& d = insts[i];
    return !d.dead && d.op == OP_CONST && d.width == width ? &d : nullptr;
  };
  const IrInst* t = constant(sel.src1, sel.width, at);
  const IrInst* f = constant(sel.src2, sel.width, at);
  const IrInst* imm = constant(ccmp.src2, 32u, id);
  if (!t || !f || t->imm > 1u || f->imm > 1u || t->imm == f->imm ||
      !imm || imm->imm > 15u) return {};
  auto match_sub = [&](uint32_t i, uint8_t c, FoldedCmp* cmp) {
    if (i >= id || c >= 14u || (c >= 4u && c <= 7u)) return false;
    const auto& d = insts[i];
    if (d.dead || d.op != OP_FLAG_SUB || d.reg_class != REG_CLASS_FLAGS ||
        d.block != ccmp.block || (d.width != 32u && d.width != 64u) ||
        !fold_nzcv_comparison(insts, count, i, c, cmp)) return false;
    auto pure_gp = [&](uint32_t v) {
      if (v >= i || insts[v].dead) return false;
      const auto& x = insts[v];
      return x.reg_class == REG_CLASS_GP && (x.op == OP_PARAM || x.op == OP_CONST);
    };
    return pure_gp(cmp->lhs) && pure_gp(cmp->rhs);
  };
  // CSET is CSINC ZR,ZR with the inverse condition: a 0/1 select requests
  // the inverse predicate, a 1/0 select requests the original one.
  const uint8_t cc = static_cast<uint8_t>(sel.subop ^ (t->imm == 0u ? 1u : 0u));
  DisplayCcmpCset p{};
  if (!match_sub(ccmp.src0, ccmp.subop, &p.gate) ||
      !match_sub(ccmp.src1, cc, &p.hit)) return {};
  p.flag = id;
  p.fallback = ((kConditionMasks[cc] >> imm->imm) & 1u) != 0u;
  return p;
}

}  // namespace

// REG-TAIL-POINTER (test_import_tail_returns): void *wrapper() { B malloc }
// must forward the pointer directly. A generic X0 value cannot establish
// the pointee, so only match types from the verified library signature.
bool matches_library_pointer_return(const UserDecompileContext* ctx, const CType& result) {
  if (!ctx || !ctx->has_ret_type() || result.ptr_depth != 1u) return false;
  const auto declared = parse_c_type(ctx->ret_type, ctx->ret_type_len);
  if (declared.kind != TypeKind::PTR || declared.ptr_depth != 1u ||
      (result.is_const && !declared.is_const)) return false;
  const hex::StringView pointee(declared.name, declared.name_len);
  return (result.kind == CTYPE_VOID && pointee == hex::StringView("void")) ||
         (result.kind == CTYPE_CUSTOM && pointee == result.custom_name);
}

static bool verified_void_library_call(const SsaCallSite* site) {
  return site && site->library_proto && site->ret_declared && !site->proto_inferred &&
         !site->callee_inferred && site->abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID;
}

// REG-IR-LIBC-PROTOTYPES (test_known_c_library_declarations): malloc's
// X0 can be used as either a pointer or an integer. The C declaration is
// void *malloc(size_t) in both cases. A symbol spelling alone, a user
// prototype or caller-inferred arity cannot establish this contract.
const CFuncSig* library_signature(const SsaCallSite& site, hex::StringView name,
                                  uint32_t argc, const CType& result) {
  using Class = hex::abi::AbiClass;
  using Return = hex::decomp::ir::CallReturnKind;
  if (!site.library_proto || !site.has_arg_proto() || !site.ret_declared ||
      site.proto_inferred || site.callee_inferred || site.abi.uses_x8_sret) return nullptr;

  static constexpr auto ptr = CType::ptr_to(CType::void_t());
  static constexpr auto cptr = [] { auto t = ptr; t.is_const = 1u; return t; }();
  static constexpr auto str = CType::custom("char", 8u, 1u);
  static constexpr auto cstr = [] { auto t = str; t.is_const = 1u; return t; }();
  static constexpr auto i32 = CType::i(32u);
  // Keep the LP64 width for the IR, and the compiler's actual size_t
  // spelling for hosted C (uint64_t need not be the same typedef).
  static constexpr auto size = [] { auto t = CType::u(64u); t.custom_name = "__SIZE_TYPE__"; return t; }();
  static constexpr CType sizes[] = {size, size};
  static constexpr CType resize[] = {ptr, size};
  static constexpr CType text[] = {cstr, cstr, size};
  static constexpr CType compare[] = {cptr, cptr, size};
  static constexpr CType copy[] = {ptr, cptr, size};
  static constexpr CType fill[] = {ptr, i32, size};
  static constexpr CType string_copy[] = {str, cstr, size};
  static constexpr CType bounded_text[] = {cstr, size};
  static constexpr CType bounded_format[] = {str, size, cstr};
  static constexpr auto ctype_table = [](CType t) {
    t.is_const = 1u;
    return CType::ptr_to(CType::ptr_to(t));
  };
  static constexpr CType object_slot[] = {CType::ptr_to(ptr), ptr};
  static constexpr CType weak_copy[] = {CType::ptr_to(ptr), CType::ptr_to(ptr)};
  static constexpr CType objects[] = {ptr, ptr, ptr};
  static constexpr auto u32 = CType::u(32u);
  static constexpr auto u64 = CType::u(64u);
  static constexpr auto i64 = CType::i(64u);
  static constexpr auto cbytes = [] { auto t = CType::ptr_to(CType::u(8u)); t.is_const = 1u; return t; }();
  static constexpr CType dispose[] = {cptr, i32};
  static constexpr CType counted[] = {ptr, i32};
  static constexpr CType cast_args[] = {cptr, cptr, cptr, i64};
  static constexpr CType set_time[] = {u64, i64};
  static constexpr CType block_create[] = {u64, ptr};
  static constexpr CType block_wait[] = {ptr, u64};
  static constexpr CType set_tag[] = {ptr, cptr, u32};
  static constexpr CType get_single[] = {cptr, u32, cptr, ptr};
  static constexpr CType set_single[] = {ptr, u32, u32, cptr, ptr};
  static constexpr CType initializer[] = {cbytes, i32, cbytes, i32, u32};
  static constexpr CType open_lib[] = {cstr, i32};
  static constexpr CType symbol[] = {ptr, cstr};
  static constexpr CType checked_copy[] = {ptr, cptr, size, size};
  static constexpr CType search[] = {cptr, size, cptr, size};
  static constexpr CType al_set[] = {u32, i32, i32};
  static constexpr CType al_get[] = {u32, i32, CType::ptr_to(i32)};
  static constexpr CType append[] = {ptr, cstr, size};
  static constexpr CType insert[] = {ptr, size, cstr, size};
  static constexpr CType obj_count[] = {ptr, u32};
  static constexpr CType init_static[] = {cptr, ptr};
  static constexpr CType swift_cast[] = {ptr, ptr, cptr, cptr, size};
  static constexpr CType random_bytes[] = {cptr, size, ptr};
  static constexpr CType find_byte[] = {cptr, i32, size};
  static constexpr CType checked_fill[] = {ptr, i32, size, size};
  static constexpr CType read_args[] = {i32, ptr, size};
  static constexpr CType send_args[] = {i32, cptr, size, i32};
  static constexpr CType inet_args[] = {i32, cstr, ptr};
  static constexpr auto out = CType::ptr_to(ptr);
  static constexpr auto ints = CType::ptr_to(i32);
  static constexpr auto uints = CType::ptr_to(u32);
  static constexpr CType write_args[] = {i32, cptr, size};
  static constexpr CType posix_memalign_args[] = {out, size, size};
  static constexpr CType pthread_mutex_init_args[] = {ptr, cptr};
  static constexpr CType pthread_create_args[] = {ptr, cptr, ptr, ptr};
  static constexpr CType dispatch_after_args[] = {u64, ptr, ptr};
  static constexpr CType clock_gettime_args[] = {i32, ptr};
  static constexpr CType backtrace_args[] = {out, i32};
  static constexpr CType getxattr_args[] = {cstr, cstr, ptr, size, u32, i32};
  static constexpr CType removexattr_args[] = {cstr, cstr, i32};
  static constexpr CType sysctl_args[] = {ints, u32, ptr, ptr, ptr, size};
  static constexpr CType bind_args[] = {i32, cptr, u32};
  static constexpr CType getsockname_args[] = {i32, ptr, uints};
  static constexpr CType setsockopt_args[] = {i32, i32, i32, cptr, u32};
  static constexpr CType inet_ntop_args[] = {i32, cptr, str, u32};
  static constexpr CType select_args[] = {i32, ptr, ptr, ptr, ptr};
  static constexpr CType CFRunLoopPerformBlock_args[] = {ptr, cptr, ptr};
  static constexpr CType SecItemCopyMatching_args[] = {cptr, out};
  static constexpr CType SecTrustCreateWithCertificates_args[] = {cptr, cptr, out};
  static constexpr CType SecKeyCreateEncryptedData_args[] = {ptr, cptr, cptr, out};
  static constexpr CType queue_priority[] = {i64, u64};
  static constexpr CType queue_create[] = {cstr, ptr};
  static constexpr auto time_ptr = CType::ptr_to(i64);
  static constexpr CType calendar[] = {[] { auto t = time_ptr; t.is_const = 1u; return t; }(), ptr};
  static constexpr CType alloc_object[] = {cptr, size, size};
  static constexpr CType dealloc_object[] = {ptr, size, size};
  static constexpr CType access[] = {ptr, ptr, CType::u(64u), ptr};
  static constexpr CType dictionary_bridge[] = {u64, cptr, cptr, cptr};
  static constexpr auto ubytes = CType::ptr_to(CType::u(8u));
  static constexpr auto gl_names = [] { auto t = CType::ptr_to(u32); t.is_const = 1u; return t; }();
  static constexpr CType parse_long[] = {cstr, CType::ptr_to(str), i32};
  static constexpr CType trace_symbols[] = {CType::custom("void* const", 64u, 1u), i32};
  static constexpr CType fd_bounds[] = {i32, cptr, i32};
  static constexpr CType trust_error[] = {ptr, out};
  static constexpr CType search_path[] = {u64, u64, CType::bool_t()};
  static constexpr CType string_encoding[] = {cptr, u32};
  static constexpr CType encoding_size[] = {i64, u32};
  static constexpr CType dictionary_slots[] = {cptr, CType::ptr_to(cptr), CType::ptr_to(cptr)};
  static constexpr CType number_value[] = {cptr, i64, ptr};
  static constexpr CType thread_value[] = {u64, cptr};
  static constexpr CType executor[] = {ptr, u64};
  static constexpr CType report_executor[] = {cbytes, size, CType::bool_t(), size, ptr, u64};
  static constexpr CType assoc_conf_args[] = {cptr, cptr, cptr, cptr, cptr};
  static constexpr CType unexpected_error_args[] = {ptr, cptr, size, CType::bool_t(), size};
  static constexpr auto bool_ty = CType::bool_t();
  static constexpr CType gl_delete[] = {i32, gl_names};
  static constexpr CType error_text[] = {i32, str, size};
  static constexpr CType digest[] = {cptr, u32, ubytes};
  static constexpr CType str_compare[] = {cptr, size, size, cstr, size};
  static constexpr CType str_to_int[] = {cptr, CType::ptr_to(size), i32};
  static constexpr CType array_destroy[] = {ptr, size, cptr};
  static constexpr CType get_error[] = {ptr, out, ptr};
  static constexpr CType closure_check[] = {cptr, cbytes, i32, i32, i32, u32};
  static constexpr CType hasher_byte[] = {CType::u(8u), ptr};
  static constexpr CType string_append[] = {u64, u64, ptr};
  static constexpr CType string_grow[] = {i64, ptr};
  static constexpr CType hasher_combine[] = {u64, ptr};
  static constexpr CType f64_one[] = {CType::f(64u)};
  static constexpr CType f64_four[] = {CType::f(64u), CType::f(64u), CType::f(64u), CType::f(64u)};
  static constexpr CType f64_eight[] = {CType::f(64u), CType::f(64u), CType::f(64u), CType::f(64u),
                                        CType::f(64u), CType::f(64u), CType::f(64u), CType::f(64u)};
  static constexpr CType cf_array_get_values[] = {cptr, i64, i64, ptr};
  static constexpr CType f64_i32[] = {CType::f(64u), i32};
  static constexpr CType f32_one[] = {CType::f(32u)};
  static constexpr CType f32_two[] = {CType::f(32u), CType::f(32u)};
  static constexpr CType cxa_throw_args[] = {ptr, cptr, ptr};
  static constexpr CType signal_args[] = {i32, ptr};
  static constexpr CType ptr_size_args[] = {ptr, size};
  static constexpr CType ptr_cstr_args[] = {ptr, cstr};
  static constexpr CType ptr_ptr_args[] = {ptr, ptr};
  static constexpr CType mangled_type_args[] = {cstr, size, cptr, cptr};
  static constexpr CType avail_ver_args[] = {u32, cptr};
  static constexpr CType vsnprintf_args[] = {str, size, cstr, ptr};
  static constexpr CType ptr_char_args[] = {ptr, CType::i(8u)};
  static constexpr CType f32_four[] = {CType::f(32u), CType::f(32u), CType::f(32u), CType::f(32u)};
  static constexpr CType u32_ptr_args[] = {u32, ptr};
  static constexpr CType u32_two[] = {u32, u32};
  static constexpr CType frexp_args[] = {CType::f(64u), CType::ptr_to(i32)};
  if (name == "_$sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF")
    name = "__sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF";
  // Forwarded-return validation sees the loader spelling. Expression
  // lowering sees the C identifier. Both require the verified prototype.
  if (name == "_$sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF")
    name = "__sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF";
  if (name == "_$sSo13os_log_type_ta0A0E5debugABvgZ")
    name = "__sSo13os_log_type_ta0A0E5debugABvgZ";
  if (name == "_$sSo13os_log_type_ta0A0E5errorABvgZ")
    name = "__sSo13os_log_type_ta0A0E5errorABvgZ";
  if (name == "_$sSo17OS_dispatch_queueC8DispatchE4mainABvgZ")
    name = "__sSo17OS_dispatch_queueC8DispatchE4mainABvgZ";
  if (name == "_$sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF")
    name = "__sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF";
  if (name == "_$sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF")
    name = "__sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF";
  static constexpr CType assertion[] = {cstr, cstr, i32, cstr};
  static constexpr CType witness[] = {cptr, cptr, CType::custom("const void* const", 64u, 1u)};
  static constexpr struct { hex::StringView name; CFuncSig sig; bool elf_libc = false; } signatures[] = {
      // REG-ELF-LIBC-SIGNATURES (test_known_c_library_declarations and
      // arm64-signature-recovery.test.mjs). BL strdup returns char* in
      // X0, not uint64_t. __ctype_b_loc returns a pointer to a table
      // pointer. sprintf's fixed parameters do not describe the va-list.
      // REG-ELF-FP-PARSE (check_elf_float_converters). A verified
      // decimal converter consumes GP pointers but returns in S0/D0.
      {"atof", {CType::f(64u), text, 1}, true},
      {"strtol", {i64, parse_long, 3}, true},
      {"strtod", {CType::f(64u), parse_long, 2}, true},
      {"strtof", {CType::f(32u), parse_long, 2}, true},
      {"strdup", {str, text, 1}, true}, {"strndup", {str, bounded_text, 2}, true},
      {"strchr", {str, open_lib, 2}, true}, {"strrchr", {str, open_lib, 2}, true},
      {"strstr", {str, text, 2}, true}, {"strcat", {str, string_copy, 2}, true},
      {"stpcpy", {str, string_copy, 2}, true}, {"memchr", {ptr, find_byte, 3}, true},
      // REG-CTYPE-DECL (check_elf_ctype_imports). he-093-O0 and he-161-O0
      // emitted extern uint8_t tolower() from a narrow store of W0.
      // C11 7.4 takes and returns int. POSIX stpncpy returns char*.
      {"tolower", {i32, &i32, 1}, true}, {"toupper", {i32, &i32, 1}, true},
      {"isalpha", {i32, &i32, 1}, true}, {"isdigit", {i32, &i32, 1}, true},
      {"isalnum", {i32, &i32, 1}, true}, {"isspace", {i32, &i32, 1}, true},
      {"islower", {i32, &i32, 1}, true}, {"isupper", {i32, &i32, 1}, true},
      {"isxdigit", {i32, &i32, 1}, true}, {"ispunct", {i32, &i32, 1}, true},
      {"isprint", {i32, &i32, 1}, true},
      {"stpncpy", {str, string_copy, 3}, true}, {"strncat", {str, string_copy, 3}, true},
      {"sprintf", {i32, string_copy, 2, true}, true},
      {"snprintf", {i32, bounded_format, 3, true}, true},
      {"__ctype_b_loc", {ctype_table(CType::u(16u)), nullptr, 0}, true},
      {"__ctype_tolower_loc", {ctype_table(i32), nullptr, 0}, true},
      {"__ctype_toupper_loc", {ctype_table(i32), nullptr, 0}, true},
      {"malloc", {ptr, sizes, 1}}, {"calloc", {ptr, sizes, 2}},
      {"aligned_alloc", {ptr, sizes, 2}}, {"realloc", {ptr, resize, 2}},
      {"free", {CType::void_t(), resize, 1}},
      {"strlen", {size, text, 1}}, {"puts", {i32, text, 1}},
      {"printf", {i32, text, 1, true}}, {"_printf", {i32, text, 1, true}},
      {"_NSLog", {CType::void_t(), resize, 1, true}},
      {"strcmp", {i32, text, 2}}, {"strncmp", {i32, text, 3}},
      {"memcmp", {i32, compare, 3}}, {"memcpy", {ptr, copy, 3}},
      {"memmove", {ptr, copy, 3}}, {"memset", {ptr, fill, 3}},
      {"strcpy", {str, string_copy, 2}}, {"strncpy", {str, string_copy, 3}},
      // REG-MACHO-IMPORT-RETURN (test_verified_macho_imports): a verified
      // B __Znwm returns a pointer. Keep the object and metadata types
      // opaque, preserving the extra indirection of weak/strong slots.
      {"__ZdlPv", {CType::void_t(), resize, 1}}, {"__ZdaPv", {CType::void_t(), resize, 1}},
      {"__Znwm", {ptr, sizes, 1}}, {"__ZnwmSt11align_val_t", {ptr, sizes, 2}}, {"__Znam", {ptr, sizes, 1}},
      {"_objc_storeStrong", {CType::void_t(), object_slot, 2}},
      {"_objc_loadWeakRetained", {ptr, object_slot, 1}},
      {"_objc_release", {CType::void_t(), resize, 1}},
      {"_objc_retain", {ptr, resize, 1}}, {"_objc_retainBlock", {ptr, resize, 1}},
      {"_objc_autoreleaseReturnValue", {ptr, resize, 1}},
      // REG-MACHO-RUNTIME-ARGS (test_verified_macho_imports): keep the
      // Mach-O spelling and the declared signedness and pointer depth.
      {"_objc_alloc", {ptr, objects, 1}},
      {"_objc_retainAutoreleasedReturnValue", {ptr, objects, 1}},
      {"_objc_retainAutorelease", {ptr, objects, 1}}, {"_objc_autorelease", {ptr, objects, 1}},
      {"_objc_enumerationMutation", {CType::void_t(), objects, 1}},
      {"_objc_copyWeak", {CType::void_t(), weak_copy, 2}},
      {"_objc_destroyWeak", {CType::void_t(), object_slot, 1}},
      {"_objc_initWeak", {ptr, object_slot, 2}}, {"_objc_storeWeak", {ptr, object_slot, 2}},
      {"_objc_sync_enter", {i32, objects, 1}}, {"_objc_sync_exit", {i32, objects, 1}},
      {"___stack_chk_fail", {CType::void_t(), nullptr, 0}},
      {"___assert_rtn", {CType::void_t(), assertion, 4}},
      {"__Unwind_Resume", {CType::void_t(), objects, 1}},
      {"_dispatch_async", {CType::void_t(), objects, 2}},
      {"_malloc", {ptr, sizes, 1}}, {"_calloc", {ptr, sizes, 2}},
      {"_free", {CType::void_t(), resize, 1}}, {"_bzero", {CType::void_t(), resize, 2}},
      {"_memcpy", {ptr, copy, 3}}, {"_memmove", {ptr, copy, 3}},
      {"_memset", {ptr, fill, 3}}, {"_memcmp", {i32, compare, 3}},
      {"_strcmp", {i32, text, 2}}, {"_strlen", {size, text, 1}},
      {"_swift_bridgeObjectRelease", {CType::void_t(), objects, 1}},
      {"_swift_bridgeObjectRetain", {ptr, objects, 1}},
      {"_swift_retain", {ptr, objects, 1}}, {"_swift_release", {CType::void_t(), objects, 1}},
      {"_swift_unknownObjectRetain", {ptr, objects, 1}},
      {"_swift_unknownObjectRelease", {CType::void_t(), objects, 1}},
      {"_swift_allocObject", {ptr, alloc_object, 3}},
      {"_swift_deallocObject", {CType::void_t(), dealloc_object, 3}},
      {"_swift_deallocClassInstance", {CType::void_t(), dealloc_object, 3}},
      {"_swift_beginAccess", {CType::void_t(), access, 4}},
      {"_swift_endAccess", {CType::void_t(), objects, 1}},
      {"_swift_getWitnessTable", {cptr, witness, 3}},
      // REG-MACHO-FIXED-ABI: preserve the declared LP64 widths of
      // counts, tags and timeouts. Callback addresses remain opaque.
      {"__ZdlPvm", {CType::void_t(), resize, 2}},
      {"___cxa_guard_acquire", {i32, objects, 1}},
      {"___cxa_guard_release", {CType::void_t(), objects, 1}},
      {"___cxa_guard_abort", {CType::void_t(), objects, 1}},
      {"___dynamic_cast", {ptr, cast_args, 4}}, {"___cxa_atexit", {i32, objects, 3}},
      {"__Block_copy", {ptr, dispose, 1}}, {"__Block_release", {CType::void_t(), dispose, 1}},
      {"__Block_object_dispose", {CType::void_t(), dispose, 2}},
      {"_dispatch_sync", {CType::void_t(), objects, 2}},
      {"_dispatch_once", {CType::void_t(), objects, 2}},
      {"_dispatch_time", {u64, set_time, 2}},
      {"_dispatch_block_create", {ptr, block_create, 2}},
      {"_dispatch_block_wait", {i64, block_wait, 2}},
      {"_objc_autoreleasePoolPush", {ptr, nullptr, 0}},
      {"_objc_autoreleasePoolPop", {CType::void_t(), objects, 1}},
      {"_objc_retainAutoreleaseReturnValue", {ptr, objects, 1}},
      {"_objc_unsafeClaimAutoreleasedReturnValue", {ptr, objects, 1}},
      {"_objc_alloc_init", {ptr, objects, 1}}, {"_objc_allocWithZone", {ptr, objects, 1}},
      {"_objc_begin_catch", {ptr, objects, 1}}, {"_objc_end_catch", {CType::void_t(), nullptr, 0}},
      {"_swift_weakInit", {ptr, objects, 2}}, {"_swift_weakLoadStrong", {ptr, objects, 1}},
      {"_swift_weakDestroy", {CType::void_t(), objects, 1}},
      {"_swift_unknownObjectWeakInit", {ptr, objects, 2}},
      {"_swift_unknownObjectWeakLoadStrong", {ptr, objects, 1}},
      {"_swift_unknownObjectWeakCopyAssign", {ptr, objects, 2}},
      {"_swift_errorRetain", {ptr, objects, 1}}, {"_swift_errorRelease", {CType::void_t(), objects, 1}},
      {"_swift_bridgeObjectRetain_n", {ptr, counted, 2}},
      {"_swift_bridgeObjectRelease_n", {CType::void_t(), counted, 2}},
      {"_swift_getEnumCaseMultiPayload", {u32, compare, 2}},
      {"_swift_storeEnumTagMultiPayload", {CType::void_t(), set_tag, 3}},
      {"_swift_getEnumTagSinglePayloadGeneric", {u32, get_single, 4}},
      {"_swift_storeEnumTagSinglePayloadGeneric", {CType::void_t(), set_single, 5}},
      {"__swift_stdlib_reportUnimplementedInitializer", {CType::void_t(), initializer, 5}},
      {"_swift_once", {CType::void_t(), objects, 3}},
      {"_atoi", {i32, text, 1}}, {"_atof", {CType::f(64u), text, 1}},
      {"___toupper", {i32, &i32, 1}},
      {"_dlopen", {ptr, open_lib, 2}}, {"_dlsym", {ptr, symbol, 2}}, {"_dlclose", {i32, objects, 1}},
      {"___memcpy_chk", {ptr, checked_copy, 4}}, {"_memmem", {ptr, search, 4}},
      {"__dyld_get_image_header", {cptr, &u32, 1}}, {"__dyld_image_count", {u32, nullptr, 0}},
      {"_alGetError", {i32, nullptr, 0}}, {"_alSourceStop", {CType::void_t(), &u32, 1}},
      {"_alSourcei", {CType::void_t(), al_set, 3}}, {"_alGetSourcei", {CType::void_t(), al_get, 3}},
      // REG-MACHO-MEMBER-ABI: keep the implicit object pointer and
      // the reference return while leaving the library layout opaque.
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKc", {ptr, append, 2}},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6appendEPKcm", {ptr, append, 3}},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6assignEPKc", {ptr, append, 2}},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEaSERKS5_", {ptr, copy, 2}},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE6insertEmPKcm", {ptr, insert, 4}},
      {"__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEElsEm", {ptr, resize, 2}},
      {"__ZNSt3__119__shared_weak_count14__release_weakEv", {CType::void_t(), objects, 1}},
      {"__ZNSt3__15mutex4lockEv", {CType::void_t(), objects, 1}},
      {"__ZNSt3__15mutex6unlockEv", {CType::void_t(), objects, 1}},
      {"___cxa_allocate_exception", {ptr, sizes, 1}},
      {"_swift_getInitializedObjCClass", {ptr, objects, 1}},
      {"_swift_isUniquelyReferenced_nonNull_native", {CType::bool_t(), compare, 1}},
      {"_swift_dynamicCast", {CType::bool_t(), swift_cast, 5}},
      {"_swift_release_n", {CType::void_t(), obj_count, 2}},
      {"_swift_getErrorValue", {CType::void_t(), get_error, 3}},
      {"_swift_arrayDestroy", {CType::void_t(), array_destroy, 3}},
      {"_swift_dynamicCastClass", {ptr, objects, 2}},
      {"_swift_dynamicCastObjCClass", {ptr, objects, 2}},
      {"_swift_setDeallocating", {CType::void_t(), objects, 1}},
      {"_swift_projectBox", {ptr, objects, 1}},
      {"_swift_unknownObjectWeakAssign", {ptr, objects, 2}},
      {"_swift_isUniquelyReferencedNonObjC_nonNull_bridgeObject", {CType::bool_t(), &u64, 1}},
      {"_swift_isEscapingClosureAtFileLocation", {CType::bool_t(), closure_check, 6}},
      {"_pthread_self", {ptr, nullptr, 0}},
      {"_pthread_setspecific", {i32, thread_value, 2}},
      {"_srand", {CType::void_t(), &u32, 1}},
      // Keep the explicit low-bit test on the Swift i1 return.
      {"_swift_task_isCurrentExecutor", {CType::u(8u), executor, 2}},
      {"_swift_task_reportUnexpectedExecutor", {CType::void_t(), report_executor, 6}},
      {"_swift_task_dealloc", {CType::void_t(), objects, 1}},
      {"__Unwind_GetIP", {u64, objects, 1}},
      {"_strerror_r", {i32, error_text, 3}},
      {"_CC_SHA1", {ubytes, digest, 3}},
      {"_CC_SHA256", {ubytes, digest, 3}},
      {"_CVPixelBufferGetWidth", {size, objects, 1}},
      {"_CVPixelBufferGetHeight", {size, objects, 1}},
      {"_glDeleteFramebuffers", {CType::void_t(), gl_delete, 2}},
      {"_glDeleteRenderbuffers", {CType::void_t(), gl_delete, 2}},
      {"__ZNSt3__119__thread_local_dataEv", {ptr, nullptr, 0}},
      {"__ZNKSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE7compareEmmPKcm", {i32, str_compare, 5}},
      {"__ZNSt3__14stoiERKNS_12basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEEEPmi", {i32, str_to_int, 3}},
      // REG-DARWIN-MATH-CXX-IMPORTS: exact LP64/AAPCS64 prototypes for
      // standard libm, POSIX exit, Itanium C++ ABI, and non-sret libc++ calls.
      {"_log10", {CType::f(64u), f64_one, 1}},
      {"_CFArrayGetValues", {CType::void_t(), cf_array_get_values, 4}},
      {"_CGRectGetMinX", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetMinY", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetMaxX", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetMaxY", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetMidX", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetMidY", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetWidth", {CType::f(64u), f64_four, 4}},
      {"_CGRectGetHeight", {CType::f(64u), f64_four, 4}},
      {"_CGRectIsEmpty", {CType::bool_t(), f64_four, 4}},
      {"_CGRectIsNull", {CType::bool_t(), f64_four, 4}},
      {"_CGRectEqualToRect", {CType::bool_t(), f64_eight, 8}},
      {"_ldexp", {CType::f(64u), f64_i32, 2}},
      {"_expf", {CType::f(32u), f32_one, 1}},
      {"_powf", {CType::f(32u), f32_two, 2}},
      {"_atan2f", {CType::f(32u), f32_two, 2}},
      {"__exit", {CType::void_t(), &i32, 1}},
      {"_exit", {CType::void_t(), &i32, 1}},
      {"___cxa_throw", {CType::void_t(), cxa_throw_args, 3}},
      {"___cxa_bad_typeid", {CType::void_t(), nullptr, 0}},
      {"__ZNSt9bad_allocC1Ev", {CType::void_t(), objects, 1}},
      {"__ZNSt13runtime_errorC2EPKc", {CType::void_t(), symbol, 2}},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEED1Ev", {CType::void_t(), objects, 1}},
      {"__ZNSt3__16localeD1Ev", {CType::void_t(), objects, 1}},
      {"__ZNSt3__19basic_iosIcNS_11char_traitsIcEEED2Ev", {CType::void_t(), objects, 1}},
      {"__ZNSt3__115basic_streambufIcNS_11char_traitsIcEEED2Ev", {CType::void_t(), objects, 1}},
      {"__ZNSt3__115__thread_structD1Ev", {CType::void_t(), objects, 1}},
      {"__ZNKSt3__120__vector_base_commonILb1EE20__throw_length_errorEv", {CType::void_t(), compare, 1}},
      {"__ZNKSt3__121__basic_string_commonILb1EE20__throw_length_errorEv", {CType::void_t(), compare, 1}},
      {"__ZNSt3__16chrono12steady_clock3nowEv", {i64, nullptr, 0}},
      {"__ZNSt3__16chrono12system_clock11from_time_tEl", {i64, &i64, 1}},
      {"__ZNSt3__16chrono12system_clock9to_time_tERKNS0_10time_pointIS1_NS0_8durationIxNS_5ratioILl1ELl1000000EEEEEEE", {i64, compare, 1}},
      {"_signal", {ptr, signal_args, 2}},
      {"_arc4random", {u32, nullptr, 0}},
      {"_arc4random_uniform", {u32, &u32, 1}},
      {"_arc4random_buf", {CType::void_t(), ptr_size_args, 2}},
      {"_pthread_mutex_lock", {i32, &ptr, 1}},
      {"_pthread_mutex_unlock", {i32, &ptr, 1}},
      {"_os_unfair_lock_lock", {CType::void_t(), &ptr, 1}},
      {"_os_unfair_lock_unlock", {CType::void_t(), &ptr, 1}},
      {"___cxa_free_exception", {CType::void_t(), &ptr, 1}},
      {"___cxa_begin_catch", {ptr, &ptr, 1}},
      {"___cxa_end_catch", {CType::void_t(), nullptr, 0}},
      {"__ZSt9terminatev", {CType::void_t(), nullptr, 0}},
      {"__ZNSt11logic_errorC2EPKc", {CType::void_t(), ptr_cstr_args, 2}},
      {"_memset_pattern16", {CType::void_t(), copy, 3}},
      {"__ZNSt3__114basic_iostreamIcNS_11char_traitsIcEEED2Ev", {CType::void_t(), objects, 2}},
      {"__ZNSt3__113basic_ostreamIcNS_11char_traitsIcEEED2Ev", {CType::void_t(), objects, 2}},
      {"__ZNSt3__119__shared_weak_countD2Ev", {CType::void_t(), objects, 1}},
      {"_objc_moveWeak", {CType::void_t(), ptr_ptr_args, 2}},
      {"_objc_terminate", {CType::void_t(), nullptr, 0}},
      {"_swift_getObjectType", {cptr, objects, 1}},
      {"_swift_getAssociatedConformanceWitness", {cptr, assoc_conf_args, 5}},
      {"_swift_unexpectedError", {CType::void_t(), unexpected_error_args, 5}},
      {"__sSo13os_log_type_ta0A0E5debugABvgZ", {CType::u(8u), nullptr, 0}},
      {"__sSo13os_log_type_ta0A0E5errorABvgZ", {CType::u(8u), nullptr, 0}},
      {"__sSo17OS_dispatch_queueC8DispatchE4mainABvgZ", {ptr, nullptr, 0}},
      {"__sSi10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", {ptr, &i64, 1}},
      {"__sSb10FoundationE19_bridgeToObjectiveCSo8NSNumberCyF", {ptr, &bool_ty, 1}},
      {"__sSS10FoundationE19_bridgeToObjectiveCSo8NSStringCyF", {ptr, string_append, 2}},
      {"__sSS6appendyySSF",
       {.ret_type = CType::void_t(), .param_types = string_append, .param_count = 3, .swift_context_last = true}},
      {"__ss11_StringGutsV4growyySiF",
       {.ret_type = CType::void_t(), .param_types = string_grow, .param_count = 2, .swift_context_last = true}},
      {"__ss6HasherV8_combineyys5UInt8VF",
       {.ret_type = CType::void_t(), .param_types = hasher_byte, .param_count = 2, .swift_context_last = true}},
      {"__ss6HasherV8_combineyys6UInt64VF",
       {.ret_type = CType::void_t(), .param_types = hasher_combine, .param_count = 2, .swift_context_last = true}},
      {"__ss6HasherV8_combineyySuF",
       {.ret_type = CType::void_t(), .param_types = hasher_combine, .param_count = 2, .swift_context_last = true}},
      // REG-SWIFT-DICTIONARY-BRIDGE: the renderer maps '$' to '_'
      // after the verified import lookup. Keep the raw bridge word opaque.
      {"__sSD10FoundationE19_bridgeToObjectiveCSo12NSDictionaryCyF", {ptr, dictionary_bridge, 4}},
      {"_swift_initStaticObject", {ptr, init_static, 2}},
      {"_swift_retain_n", {ptr, obj_count, 2}},
      {"_swift_conformsToProtocol", {cptr, compare, 2}},
      {"_object_getClass", {ptr, objects, 1}}, {"_objc_opt_class", {ptr, objects, 1}},
      {"_objc_opt_self", {ptr, objects, 1}}, {"_objc_exception_throw", {CType::void_t(), objects, 1}},
      {"_NSStringFromClass", {ptr, objects, 1}}, {"_NSStringFromSelector", {ptr, objects, 1}},
      {"_NSSelectorFromString", {ptr, objects, 1}}, {"_NSClassFromString", {ptr, objects, 1}},
      {"_NSStringFromProtocol", {ptr, objects, 1}}, {"_CFRelease", {CType::void_t(), compare, 1}},
      {"_CACurrentMediaTime", {CType::f(64u), nullptr, 0}},
      {"_SecRandomCopyBytes", {i32, random_bytes, 3}},
      {"_SecCertificateCreateWithData", {ptr, compare, 2}},
      {"_pthread_rwlock_rdlock", {i32, objects, 1}}, {"_pthread_rwlock_unlock", {i32, objects, 1}},
      {"_strncmp", {i32, text, 3}}, {"_strncpy", {str, string_copy, 3}},
      {"_strchr", {str, open_lib, 2}}, {"___error", {CType::ptr_to(i32), nullptr, 0}},
      {"_malloc_size", {size, compare, 1}}, {"_memchr", {ptr, find_byte, 3}},
      {"_realloc", {ptr, resize, 2}}, {"_reallocf", {ptr, resize, 2}},
      {"_munmap", {i32, resize, 2}}, {"_sched_yield", {i32, nullptr, 0}},
      {"_strpbrk", {str, text, 2}}, {"_frexp", {CType::f(64u), frexp_args, 2}},
      {"_CCRandomGenerateBytes", {i32, resize, 2}},
      {"_puts", {i32, &cstr, 1}},
      {"_vsnprintf", {i32, vsnprintf_args, 4}},
      {"_pthread_cond_init", {i32, ptr_ptr_args, 2}},
      {"_localtime", {ptr, &time_ptr, 1}},
      {"__ZNSt13runtime_errorC1EPKc", {CType::void_t(), symbol, 2}},
      {"__ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE9push_backEc", {CType::void_t(), ptr_char_args, 2}},
      {"_glClearColor", {CType::void_t(), f32_four, 4}},
      {"_glClear", {CType::void_t(), &u32, 1}},
      {"_glGetIntegerv", {CType::void_t(), u32_ptr_args, 2}},
      {"_glBindFramebuffer", {CType::void_t(), u32_two, 2}},
      {"_glGetFloatv", {CType::void_t(), u32_ptr_args, 2}},
      {"_glDisable", {CType::void_t(), &u32, 1}},
      {"__availability_version_check", {CType::bool_t(), avail_ver_args, 2}},
      {"_swift_getTypeByMangledNameInContext", {cptr, mangled_type_args, 4}},
      {"_time", {i64, &time_ptr, 1}}, {"_read", {i64, read_args, 3}},
      {"_close", {i32, &i32, 1}}, {"_rand", {i32, nullptr, 0}},
      {"_dispatch_get_global_queue", {ptr, queue_priority, 2}},
      {"_dispatch_queue_create", {ptr, queue_create, 2}},
      {"___memset_chk", {ptr, checked_fill, 4}}, {"_gmtime_r", {ptr, calendar, 2}},
      {"_getpid", {i32, nullptr, 0}},
      {"_fileno", {i32, objects, 1}},
      {"_raise", {i32, &i32, 1}},
      {"_strcasecmp", {i32, text, 2}},
      {"_strrchr", {str, open_lib, 2}},
      {"_write", {i64, write_args, 3}},
      {"_sysconf", {i64, &i32, 1}},
      {"_posix_memalign", {i32, posix_memalign_args, 3}},
      {"_pthread_attr_init", {i32, objects, 1}},
      {"_pthread_attr_destroy", {i32, objects, 1}},
      {"_pthread_attr_setstacksize", {i32, resize, 2}},
      {"_pthread_mutexattr_init", {i32, objects, 1}},
      {"_pthread_mutexattr_destroy", {i32, objects, 1}},
      {"_pthread_mutexattr_settype", {i32, counted, 2}},
      {"_pthread_mutex_init", {i32, pthread_mutex_init_args, 2}},
      {"_pthread_create", {i32, pthread_create_args, 4}},
      {"_dispatch_after", {CType::void_t(), dispatch_after_args, 3}},
      {"_dispatch_group_notify", {CType::void_t(), objects, 3}},
      {"_dispatch_barrier_async", {CType::void_t(), objects, 2}},
      {"_clock_gettime", {i32, clock_gettime_args, 2}},
      {"_uname", {i32, objects, 1}},
      {"__dyld_get_image_name", {cstr, &u32, 1}},
      {"__dyld_get_image_vmaddr_slide", {i64, &u32, 1}},
      {"___tolower", {i32, &i32, 1}},
      {"_dladdr", {i32, init_static, 2}},
      {"_backtrace", {i32, backtrace_args, 2}},
      {"_getxattr", {i64, getxattr_args, 6}},
      {"_removexattr", {i32, removexattr_args, 3}},
      {"_sysctl", {i32, sysctl_args, 6}},
      {"_bind", {i32, bind_args, 3}},
      {"_connect", {i32, bind_args, 3}},
      {"_getsockname", {i32, getsockname_args, 3}},
      {"_setsockopt", {i32, setsockopt_args, 5}},
      {"_inet_ntop", {cstr, inet_ntop_args, 4}},
      {"_select", {i32, select_args, 5}},
      {"_objc_getClass", {ptr, &cstr, 1}},
      {"_strtol", {i64, parse_long, 3}},
      {"_backtrace_symbols", {CType::ptr_to(str), trace_symbols, 2}},
      {"___darwin_check_fd_set_overflow", {i32, fd_bounds, 3}},
      {"_objc_opt_new", {ptr, objects, 1}},
      {"_objc_opt_isKindOfClass", {CType::bool_t(), objects, 2}},
      {"_objc_opt_respondsToSelector", {CType::bool_t(), objects, 2}},
      {"_SecTrustEvaluateWithError", {CType::bool_t(), trust_error, 2}},
      {"_NSSearchPathForDirectoriesInDomains", {ptr, search_path, 3}},
      {"_CFStringGetCStringPtr", {cstr, string_encoding, 2}},
      {"_CFStringGetLength", {i64, compare, 1}},
      {"_CFStringGetMaximumSizeForEncoding", {i64, encoding_size, 2}},
      {"_CFDictionaryGetCount", {i64, compare, 1}},
      {"_CFDictionaryGetValue", {cptr, compare, 2}},
      {"_CFDictionaryGetKeysAndValues", {CType::void_t(), dictionary_slots, 3}},
      {"_CFArrayGetCount", {i64, compare, 1}},
      {"_CFNumberGetValue", {CType::u(8u), number_value, 3}},
      {"_CFRunLoopGetMain", {ptr, nullptr, 0}},
      {"_CFRunLoopPerformBlock", {CType::void_t(), CFRunLoopPerformBlock_args, 3}},
      {"_SecPolicyCreateBasicX509", {ptr, nullptr, 0}},
      {"_SecItemCopyMatching", {i32, SecItemCopyMatching_args, 2}},
      {"_SecTrustCreateWithCertificates", {i32, SecTrustCreateWithCertificates_args, 3}},
      {"_SecTrustSetVerifyDate", {i32, pthread_mutex_init_args, 2}},
      {"_SecKeyCreateWithData", {ptr, SecTrustCreateWithCertificates_args, 3}},
      {"_SecKeyCreateEncryptedData", {ptr, SecKeyCreateEncryptedData_args, 4}},
      {"_send", {i64, send_args, 4}}, {"_inet_pton", {i32, inet_args, 3}},
  };
  for (const auto& entry : signatures) {
    if (entry.name != name) continue;
    const auto& sig = entry.sig;
    const bool fp_result = sig.ret_type.kind == CTYPE_FLOAT && !sig.ret_type.ptr_depth;
    // REG-ELF-LIBC-SIGNATURES: a Darwin binding, a mismatched return bank
    // or a remapped fixed argument cannot certify this AAPCS64 import.
    // A variadic tail may still be unknown. Preserve its loss flags.
    if (entry.elf_libc &&
        (site.abi.variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
         !site.target || site.abi.call_target != site.target || site.abi.ret.partial ||
         site.abi.gp_ret_mask != (fp_result ? 0u : 1u) ||
         site.abi.fp_ret_mask != (fp_result ? 1u : 0u) ||
         (!sig.is_variadic && (site.abi.partial || site.partial)))) return nullptr;
    if (sig.is_variadic != site.is_variadic ||
        (sig.is_variadic ? site.fixed_param_count != sig.param_count || argc < sig.param_count
                         : argc != sig.param_count) ||
        site.arg_count < sig.param_count) return nullptr;
    for (uint32_t i = 0; i < sig.param_count; ++i) {
      const auto& arg = site.abi.args[i];
      const auto& type = sig.param_types[i];
      if (entry.elf_libc &&
          (arg.reg_count != 1u || arg.regs[0].bank != hex::abi::RegBank::GP ||
           arg.regs[0].index != i || arg.kind != hex::decomp::ir::CallArgBindingKind::REG)) return nullptr;
      // REG-SWIFT-SELF-IMPORT: an ordinary C void* would read X1 or X2.
      const bool context = sig.swift_context_last && i + 1u == sig.param_count;
      if (context && (arg.reg_count != 1u || arg.regs[0].bank != hex::abi::RegBank::GP ||
                      arg.regs[0].index != 20u || arg.swift_role != hex::abi::SwiftParamRole::SWIFT_SELF))
        return nullptr;
      const auto expected_class = context ? Class::SWIFT_SELF
          : type.ptr_depth ? Class::POINTER
          : type.kind == CTYPE_FLOAT ? Class::FP
          : Class::INTEGER;
      if (arg.param_index != static_cast<int32_t>(i) || arg.is_aggregate || arg.is_variadic_anonymous ||
          arg.abi_class != expected_class ||
          arg.bits != (type.ptr_depth ? 64u : type.width_bits)) return nullptr;
    }
    if (sig.ret_type.equals(CType::void_t()))
      return site.abi.ret.kind == Return::VOID && result.equals(CType::void_t()) ? &sig : nullptr;
    // REG-MACHO-FIXED-ABI (test_verified_macho_imports): _atof
    // returns D0. A GP interpretation cannot validate this declaration.
    if (fp_result)
      return site.abi.ret.kind == Return::FP_SCALAR && !site.abi.ret.is_aggregate &&
             site.abi.ret.bits == sig.ret_type.width_bits && result.equals(sig.ret_type) ? &sig : nullptr;
    if (sig.ret_type.kind == CTYPE_BOOL)
      return site.abi.ret.kind == Return::GPR1 && !site.abi.ret.is_aggregate &&
             !site.abi.ret.is_signed && site.abi.ret.bits == 8u &&
             !result.ptr_depth && (result.kind == CTYPE_BOOL || result.kind == CTYPE_UINT) ? &sig : nullptr;
    if (site.abi.ret.kind != Return::GPR1 || site.abi.ret.is_aggregate ||
        site.abi.ret.bits != (sig.ret_type.ptr_depth ? 64u : sig.ret_type.width_bits) ||
        (!result.ptr_depth && result.kind != CTYPE_PTR && result.kind != CTYPE_UINT &&
         result.kind != CTYPE_INT)) return nullptr;
    return &sig;
  }
  return nullptr;
}

namespace {

static inline CType ctype_from_ir_inst(const IrInst& ins) {
  const bool is_q128 = (ins.width == 128u || ins.vec_subview == VEC_SUB_Q || ins.mem_bytes == 16u);
  const uint8_t bits = is_q128
                           ? 128u
                           : ((ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                                  ? ins.width
                                  : 64u);
  if (ins.op == OP_FP_MOV && ins.subop == FP_MOV_TO_GP) return CType::u(bits);
  if (bits == 128u) {
    return (ins.is_signed_hint != 0u || (ins.mem_flags & IR_MEM_SIGNED) != 0u)
               ? CType::i(128u)
               : CType::u(128u);
  }
  if (ins.reg_class == REG_CLASS_VEC ||
      (ins.op >= OP_FP_ADD && ins.op <= OP_FP_SELECT &&
       ins.op != OP_FP_FCVTZS && ins.op != OP_FP_FCVTZU && ins.op != OP_FP_CMP)) {
    // PR #10194 D4-R4-001. H0 is a half-precision value. The generic
    // bridge declines unsupported widths, so preserve the hardware type
    // here (test_ir_c_backend_native.cpp, test_half_scalar_parameter).
    if (bits == 16u) return CType::custom(hex::StringView("__fp16", 6u), 16u);
    return CType::f(bits == 32u ? 32u : 64u);
  }
  if (ins.is_signed_hint != 0u || (ins.mem_flags & IR_MEM_SIGNED) != 0u) {
    return CType::i(bits);
  }
  if (ins.op == OP_SDIV || ins.op == OP_ASR || ins.op == OP_SEXT || ins.op == OP_NEG ||
      ins.op == OP_FP_FCVTZS) {
    return CType::i(bits);
  }
  return CType::u(bits);
}

static inline const SsaCallSite* find_call_site(const SsaCallAbiTable* call_abi, uint32_t inst_idx) {
  if (!call_abi || !call_abi->sites || call_abi->count == 0u) return nullptr;
  uint32_t lo = 0u;
  uint32_t hi = call_abi->count;
  while (lo < hi) {
    const uint32_t mid = lo + (hi - lo) / 2u;
    const uint32_t cid = call_abi->sites[mid].call_inst_id;
    if (cid == inst_idx) return &call_abi->sites[mid];
    if (cid < inst_idx) lo = mid + 1u;
    else hi = mid;
  }
  return nullptr;
}

static inline CType ctype_from_call_abi_ret(const IrInst& ins, const SsaCallSite& site) {
  if (!site.has_proto) return CType::unknown();
  using Kind = hex::decomp::ir::CallReturnKind;
  // REG-ARM64-SPILL-PAIR (test_spilled_word_leaf): VOID is also the
  // classifier default for an input-only mask. Forwarding X0 from such a
  // call must not emit a return expression of type void.
  // REG-SWIFT-COMPARE-ABI: an argument-only import leaves the result
  // undeclared. Keep its raw register value, including its unknown bits.
  if ((site.proto_inferred || site.callee_inferred || site.library_proto) && !site.ret_declared &&
      site.abi.ret.kind == Kind::VOID)
    return CType::unknown();
  switch (site.abi.ret.kind) {
    case Kind::VOID:
    case Kind::SRET_X8:
      return CType::void_t();
    case Kind::FP_SCALAR:
      if (site.abi.ret.bits == 128u) {
        return CType::custom(hex::StringView("long double", 11u), 128u);
      }
      if (site.abi.ret.bits == 16u) {
        return CType::custom(hex::StringView("__fp16", 6u), 16u);
      }
      return CType::f(site.abi.ret.bits == 32u ? 32u : 64u);
    case Kind::HFA_HVA: {
      if (site.abi.ret.elem_count <= 1u) {
        if (site.abi.ret.is_hva) {
          if (site.abi.ret.bits == 64u) {
            return CType::custom(hex::StringView("hex_vec64_t", 11u), 64u);
          }
          if (site.abi.ret.bits == 128u) {
            return CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
          }
          return CType::custom(hex::StringView("hex_hva_t", 9u), 128u);
        }
        if (site.abi.ret.bits == 128u) {
          return CType::custom(hex::StringView("long double", 11u), 128u);
        }
        if (site.abi.ret.bits == 16u) {
          return CType::custom(hex::StringView("__fp16", 6u), 16u);
        }
        return CType::f(site.abi.ret.bits == 32u ? 32u : 64u);
      }
      const uint8_t w = (site.abi.ret.bits <= 128u) ? static_cast<uint8_t>(site.abi.ret.bits) : 128u;
      if (site.abi.ret.is_hfa) {
        if (site.abi.ret.elem_bits == 32u) {
          if (site.abi.ret.elem_count == 2u) return CType::custom(hex::StringView("hex_hfa_f32x2_t", 15u), w);
          if (site.abi.ret.elem_count == 3u) return CType::custom(hex::StringView("hex_hfa_f32x3_t", 15u), w);
          if (site.abi.ret.elem_count == 4u) return CType::custom(hex::StringView("hex_hfa_f32x4_t", 15u), w);
        } else if (site.abi.ret.elem_bits == 64u) {
          if (site.abi.ret.elem_count == 2u) return CType::custom(hex::StringView("hex_hfa_f64x2_t", 15u), w);
          if (site.abi.ret.elem_count == 3u) return CType::custom(hex::StringView("hex_hfa_f64x3_t", 15u), w);
          if (site.abi.ret.elem_count == 4u) return CType::custom(hex::StringView("hex_hfa_f64x4_t", 15u), w);
        }
        return CType::custom(hex::StringView("hex_hfa_t", 9u), w);
      }
      return CType::custom(hex::StringView("hex_hva_t", 9u), w);
    }
    case Kind::GPR2: {
      if (site.abi.ret.bits == 128u && !site.abi.ret.is_aggregate) {
        return (site.abi.ret.is_signed || ins.is_signed_hint != 0u) ? CType::i(128u) : CType::u(128u);
      }
      return CType::custom(hex::StringView("hex_pair128_t", 13u), 128u);
    }
    case Kind::GPR1: {
      const uint32_t b = site.abi.ret.bits;
      const uint8_t bits = (b == 8u || b == 16u || b == 32u || b == 64u)
                               ? static_cast<uint8_t>(b)
                               : 64u;
      // PR #10194 D4-R9-001. Signed return metadata informs the wrapper,
      // but a lone X0 binding does not type the raw GP register used by
      // an inferred vector call. Keep its uint64_t carrier in that case
      // (test_ir_call_args_native.cpp, check_gp_return_only_simd_gap).
      const bool signed_ret = site.has_arg_proto() && site.abi.ret.is_signed;
      return (signed_ret || ins.is_signed_hint != 0u) ? CType::i(bits) : CType::u(bits);
    }
    default:
      return CType::unknown();
  }
}

static inline CType resolve_inst_ctype(CAstBuilder& builder,
                                       const IrInst* insts,
                                       uint32_t inst_count,
                                       uint32_t idx,
                                       const IrTypeMap* types,
                                       const SsaCallAbiTable* call_abi,
                                       bool allow_void_ret = false) {
  if (idx == kNoVal || idx >= inst_count) {
    return CType::u(64u);
  }
  // Packed flags and the architectural W status are independent of data and memory widths.
  if (insts[idx].reg_class == REG_CLASS_FLAGS || insts[idx].slot == kSlotFlags ||
      (insts[idx].op == OP_ATOMIC_STORE && insts[idx].reg_class == REG_CLASS_GP)) {
    return CType::u(32u);
  }
  const IrInst& def = insts[idx];
  if ((def.op == OP_MEM_LOAD || def.op == OP_LOAD) &&
      ((def.mem_flags & IR_MEM_FP_SIMD) != 0u || def.reg_class == REG_CLASS_VEC) &&
      (def.mem_bytes == 1u || def.mem_bytes == 2u)) {
    return CType::u(static_cast<uint8_t>(def.mem_bytes * 8u));
  }
  if (types != nullptr) {
    const IrType it = types->type_of(idx);
    if (!it.is_unknown()) {
      const CType ct = ctype_from_ir_type(builder, it);
      if (ct.is_known()) {
        return ct;
      }
      if (it.kind == TypeKind::STRUCT_OFFSET && it.ptr_depth > 0u) {
        return CType::ptr_to(CType::void_t());
      }
    }
  }
  if (call_abi != nullptr &&
      (insts[idx].op == OP_CALL || insts[idx].op == OP_ICALL || insts[idx].op == OP_TAILCALL)) {
    const SsaCallSite* site = find_call_site(call_abi, idx);
    if (site && site->has_proto) {
      const CType rty = ctype_from_call_abi_ret(insts[idx], *site);
      if (rty.is_known() && (allow_void_ret || rty.kind != CTYPE_VOID)) {
        return rty;
      }
    }
  }
  return ctype_from_ir_inst(insts[idx]);
}

static inline CType ctype_for_mem_bytes(uint8_t bytes, bool is_signed, bool is_fp) {
  if (bytes == 16u) {
    return is_signed ? CType::i(128u) : CType::u(128u);
  }
  if (is_fp) {
    if (bytes == 1u || bytes == 2u) return CType::u(static_cast<uint8_t>(bytes * 8u));
    return CType::f(bytes <= 4u ? 32u : 64u);
  }
  uint8_t bits = 64u;
  if (bytes == 1u) bits = 8u;
  else if (bytes == 2u) bits = 16u;
  else if (bytes == 4u) bits = 32u;
  else bits = 64u;
  return is_signed ? CType::i(bits) : CType::u(bits);
}


static inline bool is_lowered_neon_fp_subop(uint8_t subop) {
  switch (subop) {
    case IR_NEON_FADD:
    case IR_NEON_FMUL:
    case IR_NEON_FABD:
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
    case IR_NEON_FP_ELEM:
      return true;
    default:
      return false;
  }
}

static inline bool is_lowered_neon_struct_load_subop(uint8_t subop) {
  return subop == IR_NEON_LD1R || subop == IR_NEON_LD_LANE || subop == IR_NEON_LD_STRUCT_LANE;
}

static inline bool is_lowered_neon_store_subop(uint8_t subop) {
  return subop == IR_NEON_ST_LANE || subop == IR_NEON_ST_STRUCT_REG;
}

static inline bool is_lowered_neon_int_subop(uint8_t subop) {
  switch (subop) {
    case IR_NEON_ADD: case IR_NEON_SUB: case IR_NEON_AND: case IR_NEON_ORR: case IR_NEON_EOR:
    case IR_NEON_BIC: case IR_NEON_ORN: case IR_NEON_BSL: case IR_NEON_BIT: case IR_NEON_BIF:
    case IR_NEON_USHL: case IR_NEON_CMEQ: case IR_NEON_CMHI: case IR_NEON_CMHS:
    case IR_NEON_DUP_GEN: case IR_NEON_DUP_ELEM:
    case IR_NEON_CMGT: case IR_NEON_CMGE:
    case IR_NEON_UZP1: case IR_NEON_UZP2: case IR_NEON_ZIP1: case IR_NEON_ZIP2:
    case IR_NEON_TRN1: case IR_NEON_TRN2: case IR_NEON_EXT:
    case IR_NEON_MVNI: case IR_NEON_ORR_IMM: case IR_NEON_BIC_IMM:
    case IR_NEON_MVN: case IR_NEON_NEG: case IR_NEON_ABS: case IR_NEON_CNT:
    case IR_NEON_REV64: case IR_NEON_REV32: case IR_NEON_REV16:
    case IR_NEON_CMEQ_ZERO: case IR_NEON_CMLT_ZERO: case IR_NEON_CMGT_ZERO: case IR_NEON_CMGE_ZERO:
    case IR_NEON_SHL_IMM: case IR_NEON_USHR_IMM: case IR_NEON_SSHR_IMM:
    case IR_NEON_XTN: case IR_NEON_UXTL: case IR_NEON_SXTL:
    case IR_NEON_UADDLV: case IR_NEON_ADDV:
    case IR_NEON_LANE_INS_ELEM: case IR_NEON_LANE_INS_GEN:
    case IR_NEON_LANE_UMOV: case IR_NEON_SMOV: case IR_NEON_DUP_SCALAR:
    case IR_NEON_TBL:
    case IR_NEON_TBL_STEP:
      return true;
    default:
      return false;
  }
}

static inline bool is_lowered_neon_tail_subop(uint8_t subop) {
  return subop >= IR_NEON_TAIL_BINOP && subop <= IR_NEON_TAIL_SHIFT_ACC;
}

static inline bool is_lowered_neon_value_subop(uint8_t subop) {
  return subop == IR_NEON_MOVI || is_lowered_neon_fp_subop(subop) ||
         is_lowered_neon_struct_load_subop(subop) || is_lowered_neon_int_subop(subop) ||
         is_lowered_neon_tail_subop(subop);
}

static inline bool ir_op_has_side_effect(IrOp op) {
  switch (op) {
    case OP_MEM_LOAD:
    case OP_MEM_STORE:
    case OP_LOAD:
    case OP_ATOMIC_LOAD:
    case OP_ATOMIC_STORE:
    case OP_ATOMIC_RMW:
    case OP_ATOMIC_CAS:
    case OP_EXCLUSIVE_CLEAR:
    case OP_CALL:
    case OP_TAILCALL:
    case OP_ICALL:
    case OP_SYS_INTRINSIC:
    case OP_PAC_INTRINSIC:
    case OP_TRAP:
      return true;
    default:
      return false;
  }
}

static inline bool ir_op_produces_value(const IrInst& ins) {
  switch (ins.op) {
    case OP_ATOMIC_LOAD:
    case OP_ATOMIC_STORE:
      return ins.reg_class == REG_CLASS_GP;
    case OP_NOP:
    case OP_MEM_STORE:
    case OP_EXCLUSIVE_CLEAR:
    case OP_FLAG_SUB:
    case OP_FLAG_ADD:
    case OP_FLAG_ADC:
    case OP_FLAG_SBC:
    case OP_FLAG_TST:
    case OP_FLAG_CCMP:
    case OP_FP_CMP:
    case OP_SWITCH:
    case OP_TRAP:
      return false;
    default:
      return true;
  }
}


enum LlscRole : uint8_t { kLlscNone = 0u, kLlscLoad = 1u, kLlscStore = 2u };

static bool is_llsc_load(uint8_t subop) {
  return subop == ATOMIC_LDXR || subop == ATOMIC_LDAXR;
}
static bool is_llsc_store(uint8_t subop) {
  return subop == ATOMIC_STXR || subop == ATOMIC_STLXR;
}
static bool is_exclusive_access(const IrInst& ins) {
  return (ins.op == OP_ATOMIC_LOAD && ins.subop != ATOMIC_LDAR) ||
         (ins.op == OP_ATOMIC_STORE && ins.subop != ATOMIC_STLR);
}
static uint32_t format_llsc_old_name(const IrNameTable* names, uint32_t id, char* dst, uint32_t cap) {
  const uint32_t n = format_prefixed_hex("llsc_old_", id, dst, cap);
  return name_table_has_name(names, dst, n) ? format_unique_temp_name(names, id, dst, cap) : n;
}

// Keep the bounded formatting scratch off the recursive lowering path.
#if defined(__GNUC__)
__attribute__((noinline))
#endif
static CExpr* format_objc_message_expr(CAstBuilder& builder, const LoweredCallInfo& lc,
                                       CExpr* const* operands, uint32_t operand_count,
                                       CType ret_ty, const IrInst& ins) {
  // Use the same checked C expressions as ordinary calls; a bare SSA
  // name would be undeclared for an inlined load, constant or arithmetic
  // result. Parenthesize compound operands in Objective-C syntax.
  alignas(8) uint8_t text_mem[8192];
  hex::Arena text_arena;
  text_arena.init_fixed(text_mem, sizeof(text_mem));
  CPrinterOptions text_opt{};
  text_opt.max_text_bytes = 256u;
  text_opt.max_linemap_entries = 0u;
  char operand_buf[1u + kMaxObjcMsgArgs][260];
  hex::StringView operand_text[1u + kMaxObjcMsgArgs];
  for (uint32_t a = 0u; a < operand_count; ++a) {
    text_arena.reset();
    const CPrintResult pr = print_c_expr(text_arena, operands[a], text_opt);
    if (!pr.ok || pr.truncated || pr.text_len == 0u) return nullptr;
    const bool parens = operands[a]->kind != CEXPR_VAR && operands[a]->kind != CEXPR_CONST_INT;
    if (parens) operand_buf[a][0] = '(';
    hex::mem_copy(operand_buf[a] + (parens ? 1u : 0u), pr.text, pr.text_len);
    if (parens) operand_buf[a][pr.text_len + 1u] = ')';
    operand_text[a] = hex::StringView(operand_buf[a], pr.text_len + (parens ? 2u : 0u));
  }
  char fmt_buf[sizeof(operand_buf) + kObjcSelectorCap + 16u];
  const uint32_t len = format_lowered_objc_call(lc, nullptr, false, fmt_buf, sizeof(fmt_buf),
                                                 operand_text);
  if (len == 0u || len >= sizeof(fmt_buf) - 1u) return nullptr;
  auto* message = builder.make_var(hex::StringView(fmt_buf, len), ret_ty, ins.pc, ins.block);
  // REG-VOID-SUPER-SELREF (test_objc_dispatch_display_native): only
  // [super open] has a fixed receiver and no explicit parameter text.
  // [a1 open] and [super set:a1] still require the original bindings.
  if (message && lc.is_super && !lc.expected_arg_count && operand_count == 1u)
    message->flags |= kCExprFlagNullarySuper;
  return message;
}

enum CallReturnPlanKind : uint8_t {
  kRetPlanNone = 0u,
  kRetPlanSingleFp,
  kRetPlanHfaF32,
  kRetPlanHfaF64,
  kRetPlanGpMulti,
  kRetPlanVec128,
  kRetPlanHvaV128,
};

struct CallReturnPlan {
  CallReturnPlanKind kind = kRetPlanNone;
  uint8_t piece_count = 0u;
  uint8_t elem_bits = 0u;
  uint16_t typedef_bit = 0u;
  CType call_ret_type{};
  CType elem_type{};
  uint32_t piece_ids[4] = {kNoVal, kNoVal, kNoVal, kNoVal};
};

static inline CType ret_struct_ctype(CallReturnPlanKind kind, uint8_t count, uint16_t* out_bit) {
  if (kind == kRetPlanHfaF32) {
    if (count == 2u) { *out_bit = kRetTypedefF32x2; return CType::custom(hex::StringView("hex_ret_f32x2_t", 15u), 64u); }
    if (count == 3u) { *out_bit = kRetTypedefF32x3; return CType::custom(hex::StringView("hex_ret_f32x3_t", 15u), 96u); }
    if (count == 4u) { *out_bit = kRetTypedefF32x4; return CType::custom(hex::StringView("hex_ret_f32x4_t", 15u), 128u); }
  } else if (kind == kRetPlanHfaF64) {
    if (count == 2u) { *out_bit = kRetTypedefF64x2; return CType::custom(hex::StringView("hex_ret_f64x2_t", 15u), 128u); }
    if (count == 3u) { *out_bit = kRetTypedefF64x3; return CType::custom(hex::StringView("hex_ret_f64x3_t", 15u), 192u); }
    if (count == 4u) { *out_bit = kRetTypedefF64x4; return CType::custom(hex::StringView("hex_ret_f64x4_t", 15u), 256u); }
  } else if (kind == kRetPlanGpMulti) {
    if (count == 2u) { *out_bit = kRetTypedefGp2; return CType::custom(hex::StringView("hex_ret_gp2_t", 13u), 128u); }
    if (count == 3u) { *out_bit = kRetTypedefGp3; return CType::custom(hex::StringView("hex_ret_gp3_t", 13u), 192u); }
    if (count == 4u) { *out_bit = kRetTypedefGp4; return CType::custom(hex::StringView("hex_ret_gp4_t", 13u), 256u); }
  } else if (kind == kRetPlanHvaV128) {
    if (count == 2u) { *out_bit = kRetTypedefV128x2; return CType::custom(hex::StringView("hex_ret_v128x2_t", 16u), 256u); }
    if (count == 3u) { *out_bit = kRetTypedefV128x3; return CType::custom(hex::StringView("hex_ret_v128x3_t", 16u), 384u); }
    if (count == 4u) { *out_bit = kRetTypedefV128x4; return CType::custom(hex::StringView("hex_ret_v128x4_t", 16u), 512u); }
  }
  *out_bit = 0u;
  return CType::unknown();
}

static inline uint8_t infer_vec_ret_elem_bits(const IrInst* insts, uint32_t inst_count,
                                              const IrTypeMap* types, uint32_t piece_id,
                                              bool* out_has_q16_store) {
  if (out_has_q16_store) *out_has_q16_store = false;
  if (types) {
    const IrType it = types->type_of(piece_id);
    if (it.kind == TypeKind::FLOAT) return 32u;
    if (it.kind == TypeKind::DOUBLE) return 64u;
    if (it.kind == TypeKind::VEC && it.bit_width == 128u && out_has_q16_store) *out_has_q16_store = true;
  }
  bool saw_32 = false;
  bool saw_64 = false;
  for (uint32_t u = piece_id + 1u; u < inst_count; ++u) {
    const IrInst& ui = insts[u];
    if (ui.dead != 0u || ui.op == OP_NOP) continue;
    const uint32_t s0 = follow_copies(insts, inst_count, ui.src0);
    const uint32_t s1 = follow_copies(insts, inst_count, ui.src1);
    const uint32_t s2 = follow_copies(insts, inst_count, ui.src2);
    if (s0 != piece_id && s1 != piece_id && s2 != piece_id) continue;
    if (ui.op == OP_MEM_STORE && s1 == piece_id) {
      if (ui.mem_bytes == 16u && out_has_q16_store) *out_has_q16_store = true;
      if (ui.mem_bytes == 4u) saw_32 = true;
      else if (ui.mem_bytes == 8u) saw_64 = true;
    } else if (ui.op == OP_FP_CVT || ui.op == OP_FP_FCVTZS || ui.op == OP_FP_FCVTZU) {
      if (s0 == piece_id) {
        if (ui.imm == 32u) saw_32 = true;
        else if (ui.imm == 64u) saw_64 = true;
      }
    } else if (ui.op == OP_FP_MOV && ui.subop == FP_MOV_TO_GP && s0 == piece_id) {
      if (ui.width == 32u) saw_32 = true;
      else if (ui.width == 64u) saw_64 = true;
    } else if (ui.op >= OP_FP_ADD && ui.op <= OP_FP_SELECT) {
      if (ui.width == 32u) saw_32 = true;
      else if (ui.width == 64u) saw_64 = true;
    }
  }
  return (saw_32 && !saw_64) ? 32u : 64u;
}

static constexpr uint32_t kLocalClobber = 1u;
static constexpr uint32_t kForwardedGpClobber = 3u;
static constexpr uint32_t kScalarSnapshot = 2u;
static constexpr uint32_t kMaxStackMirrorBytes = 4096u;

// REG-OBJC-FRAME-ARG (test_objc_dispatch_display_native): keep operands
// visible to the frame pass. A preformatted [obj ...] would otherwise
// refer to the old stack_frame byte array after its replacement by frame.
struct DisplayMessage {
  CExpr* call;
  const LoweredCallInfo* info;
  const IrInst* ins;
  DisplayMessage* next;
};

struct LoweringCtx {
  mutable DisplayMessage* messages = nullptr;
  mutable DisplayMessage* message_tail = nullptr;
  CAstBuilder* builder = nullptr;
  const IrInst* insts = nullptr;
  uint32_t inst_count = 0u;
  const PhiArg* phi_args = nullptr;
  uint32_t phi_arg_count = 0u;
  const uint32_t* call_args = nullptr;
  uint32_t call_arg_count = 0u;
  const SparseInstMap<FoldedCmp>* select_cmps = nullptr;
  const SparseInstMap<PtrAccessInfo>* ptr_accesses = nullptr;
  const SparseInstMap<MagicDivMatch>* magic_divs = nullptr;
  const IrNameTable* name_table = nullptr;
  hex::til::TilView til_view = hex::til::TilView::empty();
  const hex::decompiler::UserDecompileContext* user_ctx = nullptr;
  const LoweredCallInfo* lowered_calls = nullptr;
  uint32_t lowered_call_count = 0u;
  const uint8_t* materialized = nullptr;
  const IrTypeMap* types = nullptr;
  const SsaCallAbiTable* call_abi = nullptr;
  uint32_t* partial_call_count = nullptr;
  uint32_t* guessed_call_count = nullptr;
  uint64_t* uncertain_call_pc = nullptr;

  // REG-RETURN-REASON: record an actual affected instruction even when
  // multiple calls fold onto one line. Do not guess from the C text.
  void count_uncertain_call(uint32_t* counter, uint64_t pc) const {
    ++*counter;
    if (uncertain_call_pc && pc < *uncertain_call_pc) *uncertain_call_pc = pc;
  }
  const uint32_t* value_uses = nullptr;
  mutable bool forward_entry_vectors = false;
  bool has_pass_entry_vectors = false;
  const uint8_t* bridge_vec_clobber = nullptr;
  CExpr* make_entry_vec_lane_u128(uint32_t lane, uint64_t pc, uint32_t blk) const {
    if (lane >= 8u) return nullptr;
    forward_entry_vectors = true;
    uint16_t bit = 0u;
    const CType group = ret_struct_ctype(kRetPlanHvaV128, 4u, &bit);
    const char field[2] = {'v', static_cast<char>('0' + (lane % 4u))};
    CExpr* bank = builder->make_var(entry_vectors[lane / 4u], group, pc, blk);
    CExpr* elem = builder->make_field(
        bank, builder->clone_str(hex::StringView(field, 2u)), false,
        CType::custom(hex::StringView("hex_vec128_t", 12u), 128u), pc, blk);
    return builder->make_bit_cast(CType::u(128u), elem, pc, blk);
  }
  CResumeSite* resume_sites = nullptr;
  mutable bool entry_stub_saves_x8 = false;
  mutable uint8_t bridge_gp_inputs = 0u;
  mutable uint8_t seed_gp_inputs = 0u;
  mutable bool needs_gp_bank = false;
  CExpr* captured_gp = nullptr;
  mutable bool forward_captured_x8 = false;
  static constexpr hex::StringView entry_vectors[2] = {
      hex::StringView("in_q0_q3", 8u), hex::StringView("in_q4_q7", 8u)};
  bool display_abi_gaps = false;
  bool sole_renderer = false;
  uint32_t void_receiver = kNoVal;
  hex::StringView void_selector{};
  bool writes_fpcr = false;  // REG-DISPLAY-FPCR-ROUNDING
  bool swift_abi = false;
  // Fail-closed validation counters (see IrCBackendResult validate counters).
  uint32_t* unhandled_op_count = nullptr;     // IR op with no C lowering
  uint32_t* annotated_op_count = nullptr;     // Display subset printed as a named helper
  mutable uint8_t unmodeled_notes = 0u;
  uint32_t* undeclared_ref_count = nullptr;   // reference to a variable that has no declaration
  uint32_t* unknown_arg_count = nullptr;
  mutable uint32_t deferred_display_self_unk = 0u;
  uint32_t* annotated_arg_count = nullptr;
  uint64_t self_addr = 0u;
  bool self_addr_known = false;
  CType self_ret_type{};
  uint32_t* self_arity = nullptr;
  uint8_t* self_fp_widths = nullptr;
  struct SelfCallRecord {
    CExpr* call_expr = nullptr;
    uint32_t call_inst_idx = kNoVal;
    // SSA source of each original argument, so the final coercion against
    // the parameter types keeps the decoded register bits (PR #10016 review
    // thread 4838360572: an `ldrsb w1` argument passed as a pointer must be
    // 0x00000000ffffffff, not 0xff).
    const uint32_t* arg_src = nullptr;
    uint32_t arg_src_count = 0u;
  };
  SelfCallRecord* self_calls = nullptr;
  uint32_t* self_call_count = nullptr;
  uint32_t self_call_cap = 0u;
  bool* uses_arm64_fp_to_int = nullptr;
  bool* uses_math_header = nullptr;
  bool* uses_arm64_fp_minmax = nullptr;
  mutable bool reads_tpidr_el0 = false;
  bool* uses_arm64_svc = nullptr;
  uint32_t* neon_helper_mask = nullptr;

  template <size_t N>
  CExpr* neon_call(const NeonHelper& helper, CExpr* (&args)[N], CType type, uint64_t pc, uint32_t blk) const {
    if (neon_helper_mask) *neon_helper_mask |= helper.bit;
    return builder->make_call(helper.symbol, args, N, type, pc, blk);
  }

  bool vector_memory = false;
  uint32_t entry_sp_id = kNoVal;
  bool caller_stack_in_sp = false;
  uint64_t frame_size = 0u;
  uint32_t private_stack_bytes = 0u;
  mutable CExpr** frame_vecs = nullptr;
  mutable uint8_t frame_vec_count = 0u;
  mutable CBridgeOverrideNode* bridge_overrides = nullptr;
  uint32_t stack_receiver = kNoVal;
  // Callee-saved registers whose entry value is read as data (not only
  // spilled). Indexed by SSA slot; they become `in_x<N>` inputs.
  uint8_t* callee_in_used = nullptr;
  CType* callee_in_types = nullptr;
  const uint8_t* callee_saved_spill_only = nullptr;
  uint8_t* callee_saved_local_used = nullptr;
  mutable bool unknown_gp_arg = false;
  mutable uint8_t unknown_fp_arg_bits = 0u;
  mutable bool mixed_fp_arg_holes = false;
  const uint32_t* annotate_clobber = nullptr;
  mutable bool post_call_gp_used = false;
  mutable bool post_call_s_used = false;
  mutable bool post_call_d_used = false;
  mutable bool post_call_q_used = false;
  // Display-only snapshots of X19..X30 / V8..V15 at entry, by SSA slot.
  mutable bool entry_value_used[kSlotV0 + 32u]{};
  const uint8_t* entry_save_only = nullptr;  // OP_CALLEE_SAVED used by frame stores only
  bool objc_c_syntax = false;
  bool emit_stdint_header = false;
  bool promote_sp = false;
  const uint8_t* has_sp_off = nullptr;
  const int64_t* sp_off = nullptr;
  struct PromotedStackSlot {
    int64_t offset;
    uint8_t mem_bytes;
    CType type;
    char name[32];
    uint16_t name_len;
  };
  const PromotedStackSlot* stack_slots = nullptr;
  uint32_t stack_slot_count = 0u;
  enum class LocalRef : uint8_t { None, Named, Unnamed };
  LocalRef* local_refs = nullptr;
  const SparseInstMap<CType>* upgraded_var_types = nullptr;
  const uint8_t* llsc_role = nullptr;
  const uint8_t* vec128_wide = nullptr;
  const uint8_t* keep_lo64_resolved = nullptr;
  const SparseInstMap<CallReturnPlan>* call_ret_plans = nullptr;

  const PromotedStackSlot* find_stack_slot(uint32_t raw_addr) const {
    if (!promote_sp || !has_sp_off || !sp_off || !stack_slots || stack_slot_count == 0u) return nullptr;
    const uint32_t id = follow_copies(insts, inst_count, raw_addr);
    if (id == kNoVal || id >= inst_count || has_sp_off[id] == 0u) return nullptr;
    const int64_t off = sp_off[id];
    for (uint32_t i = 0u; i < stack_slot_count; ++i) {
      if (stack_slots[i].offset == off) return &stack_slots[i];
    }
    return nullptr;
  }

  const LoweredCallInfo* find_lowered_call(uint32_t inst_idx) const {
    if (!lowered_calls) return nullptr;
    for (uint32_t i = 0u; i < lowered_call_count; ++i) {
      if (lowered_calls[i].inst_idx == inst_idx) return &lowered_calls[i];
    }
    return nullptr;
  }

  bool compact_frame() const { return private_stack_bytes && frame_size > kMaxStackMirrorBytes; }

  // HEX-AUD-022: Shared UB-free SP constant-offset materializer used by both
  // SP PHIs and SP-class OP_ADD/OP_SUB so negative frame deltas emit
  // `stack_frame + (frame_size - abs_off)` (or `in_sp - abs_off`) instead of
  // `stack_frame + N + 0xFFFFFFFFFFFFFFE0` (C pointer-overflow UB).
  // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 4b aud022_sp_neg).
  CExpr* build_sp_const_expr(int64_t off, uint64_t addr, uint32_t blk) const {
    if (frame_size != 0u) {
      if (caller_stack_in_sp && off >= 0LL) {
        const CType u8_ptr = CType::ptr_to(CType::u(8u));
        CExpr* base = builder->make_var(hex::StringView("in_sp", 5u), u8_ptr, addr, blk);
        if (off == 0LL) return base;
        CExpr* delta = builder->make_const_int(static_cast<uint64_t>(off), CType::u(64u), false, false, addr, blk);
        return builder->make_binary(CBIN_ADD, base, delta, u8_ptr, addr, blk);
      }
      const CType u8_ptr = CType::ptr_to(CType::u(8u));
      CExpr* base = builder->make_var(hex::StringView("stack_frame", 11u), u8_ptr, addr, blk);
      if (compact_frame()) {
        // #10016, test_sparse_stack_window. Intermediate SP values
        // (including entry SP) can be outside the backed prefix. Do
        // the offset calculation in unsigned address bits until the
        // final in-bounds memory access, never as C pointer arithmetic.
        const auto bits = CType::u(64u);
        const uint64_t disp = frame_size + static_cast<uint64_t>(off);
        if (!disp) return base;
        return builder->make_binary(CBIN_ADD, required_cast(bits, base, addr, blk),
            builder->make_const_int(disp, bits, false, true, addr, blk), bits, addr, blk);
      }
      if (off >= 0LL) {
        const uint64_t uoff = static_cast<uint64_t>(off);
        if (uoff <= UINT64_MAX - frame_size) {
          CExpr* sz = builder->make_const_int(frame_size + uoff, CType::u(64u), false, false, addr, blk);
          return builder->make_binary(CBIN_ADD, base, sz, u8_ptr, addr, blk);
        }
        CExpr* end_ptr = builder->make_binary(
            CBIN_ADD, base, builder->make_const_int(frame_size, CType::u(64u), false, false, addr, blk),
            u8_ptr, addr, blk);
        return builder->make_binary(
            CBIN_ADD, end_ptr, builder->make_const_int(uoff, CType::u(64u), false, false, addr, blk),
            u8_ptr, addr, blk);
      }
      const uint64_t abs_off = 0ULL - static_cast<uint64_t>(off);
      if (abs_off <= frame_size) {
        const uint64_t disp = frame_size - abs_off;
        if (disp == 0ULL) return base;
        CExpr* sz = builder->make_const_int(disp, CType::u(64u), false, false, addr, blk);
        return builder->make_binary(CBIN_ADD, base, sz, u8_ptr, addr, blk);
      }
      CExpr* end_ptr = builder->make_binary(
          CBIN_ADD, base, builder->make_const_int(frame_size, CType::u(64u), false, false, addr, blk),
          u8_ptr, addr, blk);
      return builder->make_binary(
          CBIN_SUB, end_ptr, builder->make_const_int(abs_off, CType::u(64u), false, false, addr, blk),
          u8_ptr, addr, blk);
    } else if (!promote_sp && entry_sp_id != kNoVal) {
      CExpr* sp_base = make_var_for_inst(entry_sp_id, addr, blk);
      if (off == 0LL) return sp_base;
      const CType sp_ty = sp_base ? sp_base->type : CType::u(64u);
      const bool is_ptr = sp_base && (sp_ty.ptr_depth > 0u || sp_ty.kind == CTYPE_PTR);
      const CType arith_ty = is_ptr ? CType::ptr_to(CType::u(8u)) : sp_ty;
      CExpr* arith_base = is_ptr ? required_cast(arith_ty, sp_base, addr, blk) : sp_base;
      if (off > 0LL) {
        CExpr* delta = builder->make_const_int(static_cast<uint64_t>(off), CType::u(64u), false, false, addr, blk);
        return builder->make_binary(CBIN_ADD, arith_base, delta, arith_ty, addr, blk);
      }
      const uint64_t abs_off = 0ULL - static_cast<uint64_t>(off);
      CExpr* delta = builder->make_const_int(abs_off, CType::u(64u), false, false, addr, blk);
      return builder->make_binary(CBIN_SUB, arith_base, delta, arith_ty, addr, blk);
    }
    return nullptr;
  }

  CExpr* make_var_for_inst(uint32_t idx, uint64_t addr, uint32_t blk) const {
    if (idx == kNoVal || idx >= inst_count) {
      return builder->make_const_int(0ULL, CType::u(64u), false, false, addr, blk);
    }
    if (frame_size != 0u && idx == entry_sp_id) {
      return build_sp_const_expr(0, addr, blk);
    }
    if (insts[idx].op == OP_PHI && insts[idx].reg_class == REG_CLASS_SP &&
        has_sp_off && has_sp_off[idx] != 0u) {
      if (CExpr* sp_e = build_sp_const_expr(sp_off ? sp_off[idx] : 0LL, addr, blk)) {
        return sp_e;
      }
    }
    const CType upg_ty = upgraded_var_types ? upgraded_var_types->get(idx) : CType::unknown();
    const CType ty = (upg_ty.kind != CTYPE_UNKNOWN)
                         ? upg_ty
                         : ((vec128_wide && idx < inst_count && vec128_wide[idx] != 0u &&
                                   (!upgraded_var_types || upgraded_var_types->idx[idx] == 0u))
                                ? CType::u(128u)
                                : resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false));
    if (name_table) {
      const IrVarNameEntry* ve = name_table->find_var_by_inst(idx);
      if (ve && ve->final_name_len > 0u) {
        bool declared = false;
        if (ve->kind == IR_VAR_PARAM || ve->kind == IR_VAR_SWIFT_SPECIAL) {
          declared = !((promote_sp || frame_size != 0u) && idx == entry_sp_id);
        } else if (ve->kind == IR_VAR_LOCAL) {
          if (local_refs) local_refs[idx] = LocalRef::Named;
          declared = (materialized != nullptr && materialized[idx] != 0u &&
                      insts[idx].dead == 0u &&
                      insts[idx].reg_class != REG_CLASS_MEM &&
                      !(insts[idx].op == OP_PHI && insts[idx].reg_class == REG_CLASS_SP && has_sp_off && has_sp_off[idx] != 0u));
        }
        if (!declared && undeclared_ref_count) ++*undeclared_ref_count;
        const hex::StringView name(ve->final_name, ve->final_name_len);
        if (idx == void_receiver && !ve->renamed_by_user) {
          auto* self = builder->make_var(name, CType::custom("id", 64u), addr, blk);
          return required_cast(ty, self, addr, blk);
        }
        CExpr* var = builder->make_var(name, ty, addr, blk);
        if (var && declared && ve->kind == IR_VAR_PARAM && insts[idx].op == OP_PARAM &&
            !(insts[idx].mem_flags & IR_MEM_VOLATILE) && ty.kind == CTYPE_UINT && !ty.ptr_depth)
          var->flags |= kCExprFlagValueParam;
        return var;
      }
    }
    if (callee_in_used && insts[idx].op == OP_CALLEE_SAVED && insts[idx].slot < kSlotV0 + 32u) {
      const uint32_t sl = insts[idx].slot;
      const bool spill_only = (callee_saved_spill_only && callee_saved_spill_only[idx] != 0u);
      const bool vec = reg_slot_is_vec(sl);
      const CType fallback_ty = vec ? CType::f(64u) : CType::u(64u);
      char nb[20];
      uint32_t n = 0u;
      CType var_ty = fallback_ty;
      if (spill_only && callee_saved_local_used) {
        callee_saved_local_used[sl] = 1u;
        nb[n++] = 's'; nb[n++] = 'a'; nb[n++] = 'v'; nb[n++] = 'e'; nb[n++] = 'd'; nb[n++] = '_';
      } else {
        // #10016: a pointer into an escaped frame can expose saved FP/LR
        // (e.g. SP+16 in macho-sample-arm64::_main). Keep both stores, but
        // don't turn implicit machine state into C arguments, including on
        // self-calls. Recompile keeps explicit inputs. See Wave 2 cluster 7b.
        // REG-FRAME-DISPLAY-ENTRY-SAVES: the same holds for X19..X28 and
        // V8..V15 that are only stored to the frame. As parameters they made
        // js/core/hex-engine-bridge.js reject the function for a false signature.
        if (display_abi_gaps && ((sl >= kSlotX0 + 29u && sl <= kSlotX30) ||
                                 (entry_save_only && entry_save_only[idx] != 0u))) {
          entry_value_used[sl] = true;
        } else {
          callee_in_used[sl] = 1u;
        }
        nb[n++] = 'i'; nb[n++] = 'n'; nb[n++] = '_';
        if (callee_in_types && !vec && callee_in_types[sl].is_known()) {
          var_ty = callee_in_types[sl];
        }
      }
      nb[n++] = vec ? 'v' : 'x';
      uint32_t num = vec ? (sl - kSlotV0) : (sl - kSlotX0);
      if (num >= 10u) nb[n++] = static_cast<char>('0' + num / 10u);
      nb[n++] = static_cast<char>('0' + num % 10u);
      return builder->make_var(builder->clone_str(hex::StringView(nb, n)), var_ty, addr, blk);
    }
    if ((insts[idx].reg_class == REG_CLASS_FLAGS && (!materialized || materialized[idx] == 0u)) ||
        insts[idx].reg_class == REG_CLASS_MEM) {
      if (undeclared_ref_count) ++*undeclared_ref_count;
    } else if (local_refs && materialized && materialized[idx] != 0u &&
               insts[idx].dead == 0u && insts[idx].op != OP_PARAM &&
               insts[idx].op != OP_CALLEE_SAVED &&
               !(insts[idx].op == OP_PHI && insts[idx].reg_class == REG_CLASS_SP && has_sp_off && has_sp_off[idx] != 0u)) {
      // Only declare a temporary when Stage 4 has a definition for it.
      local_refs[idx] = LocalRef::Unnamed;
    } else if (undeclared_ref_count) {
      ++*undeclared_ref_count;
    }
    char buf[32];
    const uint32_t n = format_unique_temp_name(name_table, idx, buf, sizeof(buf));
    return builder->make_var(hex::StringView(buf, n), ty, addr, blk);
  }

  CExpr* required_cast(CType target, CExpr* value, uint64_t addr, uint32_t blk) const {
    CExpr* cast = builder->make_cast(target, value, addr, blk);
    if (cast) cast->flags |= kCExprFlagKeepCast;
    return cast;
  }

  // Widen narrow (<64-bit) integer or bool values to uint64_t before casting
  // to a pointer type in raw address contexts, avoiding -Wint-to-pointer-cast
  // while preserving AArch64 W-register zero-extension semantics.
  // `raw_source_id` names the SSA value the expression stands for. When it
  // is a GP load, the decoded load extension and the written register width
  // decide the address bits (PR #10016 review thread 4838360536:
  // `ldrsw x10,[x0]; ldr x0,[x10]` with *x0 == -1 must read address
  // 0xffffffffffffffff, not 0x00000000ffffffff; regression
  // test_ir_c_pointer_sext_native test_signed_load_address_bits).
  CExpr* widen_int_for_ptr_cast(CExpr* expr, uint64_t addr, uint32_t blk,
                                uint32_t raw_source_id = kNoVal) const {
    if (!expr || expr->type.ptr_depth > 0u || expr->type.kind == CTYPE_PTR) return expr;
    if (expr->type.kind != CTYPE_BOOL && expr->type.kind != CTYPE_INT &&
        expr->type.kind != CTYPE_UINT) {
      return expr;
    }
    return int_register_bits_u64(expr, addr, blk, raw_source_id);
  }

  // The 64 register bits an integer-typed GP value stands for, as uint64_t
  // (or the value unchanged when it is already a 64-bit integer with no
  // narrower decoded load behind it).
  CExpr* int_register_bits_u64(CExpr* rhs, uint64_t addr, uint32_t blk,
                               uint32_t raw_source_id) const {
    if (!rhs) return nullptr;
    const uint32_t id = follow_copies(insts, inst_count, raw_source_id);
    const IrInst* source = id < inst_count ? &insts[id] : nullptr;
    uint32_t write_bits = rhs->type.width_bits;
    if (source && source->reg_class == REG_CLASS_GP &&
        (source->width == 32u || source->width == 64u)) {
      write_bits = source->width;
    }
    // The decoded load, not its inferred C field type, determines whether
    // the register receives a sign-extended or zero-extended bit pattern.
    const bool gp_load = source && source->reg_class == REG_CLASS_GP &&
        (source->op == OP_MEM_LOAD || source->op == OP_LOAD) &&
        (source->mem_flags & IR_MEM_FP_SIMD) == 0u &&
        (source->mem_bytes == 1u || source->mem_bytes == 2u ||
         source->mem_bytes == 4u || source->mem_bytes == 8u) &&
        source->mem_bytes * 8u <= write_bits;
    // A cast to the integer type the expression already has changes no bit;
    // skip it (`ldr x9, [sp]` as an address stays `(uint8_t*)v`, not
    // `(uint8_t*)(uint64_t)(uint64_t)v`).
    const auto cast_to = [&](const CType& ty, CExpr* e) -> CExpr* {
      if (!e) return nullptr;  // Preserve allocation failure through the cast chain.
      if (e->type.ptr_depth == 0u && e->type.kind == ty.kind && e->type.width_bits == ty.width_bits) return e;
      return required_cast(ty, e, addr, blk);
    };
    if (gp_load) {
      const uint32_t mem_bits = source->mem_bytes * 8u;
      const bool signed_load = (source->mem_flags & IR_MEM_SIGNED) != 0u;
      rhs = cast_to(signed_load ? CType::i(mem_bits) : CType::u(mem_bits), rhs);
      if (signed_load && mem_bits < write_bits) {
        rhs = cast_to(CType::i(write_bits), rhs);
      }
      rhs = cast_to(CType::u(write_bits), rhs);
    } else if (rhs->type.kind == CTYPE_INT && rhs->type.width_bits > 0u &&
               rhs->type.width_bits < 64u) {
      if (write_bits > rhs->type.width_bits) {
        rhs = cast_to(CType::i(write_bits), rhs);
      }
      rhs = cast_to(CType::u(write_bits), rhs);
    }
    if (rhs && (rhs->type.kind == CTYPE_BOOL ||
                (rhs->type.width_bits > 0u && rhs->type.width_bits < 64u))) {
      rhs = required_cast(CType::u(64u), rhs, addr, blk);
    }
    return rhs;
  }

  // Insert explicit C11-compliant ptr <-> GP-int casts when an assignment,
  // return, ternary arm, or self-call argument bridges a pointer and an integer type.
  CExpr* coerce_assign_rhs(const CType& dst_ty, CExpr* rhs, uint64_t addr, uint32_t blk,
                           uint32_t raw_source_id = kNoVal) const {
    if (!rhs || !dst_ty.is_known() || !rhs->type.is_known()) return rhs;
    const bool dst_ptr = (dst_ty.ptr_depth > 0u || dst_ty.kind == CTYPE_PTR);
    const bool rhs_ptr = (rhs->type.ptr_depth > 0u || rhs->type.kind == CTYPE_PTR);
    const bool dst_int = (!dst_ptr && (dst_ty.kind == CTYPE_INT || dst_ty.kind == CTYPE_UINT) &&
                          dst_ty.width_bits > 0u && dst_ty.width_bits <= 64u);
    const bool rhs_int = (!rhs_ptr &&
                          ((rhs->type.kind == CTYPE_BOOL) ||
                           ((rhs->type.kind == CTYPE_INT || rhs->type.kind == CTYPE_UINT) &&
                            rhs->type.width_bits <= 64u)));
    if (dst_ptr && rhs_int && !(rhs->kind == CEXPR_CONST_INT && rhs->int_val == 0ULL)) {
      return required_cast(dst_ty, int_register_bits_u64(rhs, addr, blk, raw_source_id), addr, blk);
    }
    if (dst_int && rhs_ptr) {
      CExpr* bits = integer_register_bits(rhs, addr, blk);
      if (dst_ty.kind == CTYPE_UINT && dst_ty.width_bits == 64u) {
        return bits;
      }
      return required_cast(dst_ty, bits, addr, blk);
    }
    const bool dst_fp = (!dst_ptr && dst_ty.kind == CTYPE_FLOAT &&
                         (dst_ty.width_bits == 32u || dst_ty.width_bits == 64u));
    if (dst_fp && !rhs_ptr &&
        (rhs->type.kind == CTYPE_UINT || rhs->type.kind == CTYPE_INT)) {
      // Raw integer bits (e.g. 64-bit NEON movi d0, #imm) assigned to a scalar
      // FP variable must bit-reinterpret via union cast, never numerically convert.
      const uint8_t fb = static_cast<uint8_t>(dst_ty.width_bits);
      CExpr* uval = rhs;
      if (rhs->type.kind == CTYPE_INT && rhs->type.width_bits > 0u &&
          rhs->type.width_bits < fb) {
        uval = required_cast(CType::u(rhs->type.width_bits), uval, addr, blk);
      }
      CExpr* raw_bits = required_cast(CType::u(fb), uval, addr, blk);
      return builder->make_bit_cast(CType::f(fb), raw_bits, addr, blk);
    }
    return rhs;
  }

  bool is_resolved_clobber(uint32_t id) const {
    if (id >= inst_count || insts[id].op != OP_CALL_CLOBBER) return false;
    if (materialized && materialized[id] != 0u) return true;
    return insts[id].subop == CLOBBER_KEEP_LO64 && keep_lo64_resolved &&
           keep_lo64_resolved[id] != 0u && insts[id].src1 != kNoVal &&
           insts[id].src1 < inst_count;
  }

  const SsaCallSite* direct_wide_return(uint32_t call) const {
    if (call >= inst_count || !materialized || materialized[call] == 0u) return nullptr;
    const IrInst& ins = insts[call];
    if (ins.dead || ins.op != OP_CALL ||
        (self_addr_known && ins.imm == self_addr)) return nullptr;
    const auto* site = find_call_site(call_abi, call);
    if (!site || !site->has_proto || site->target != ins.imm || site->abi.partial ||
        site->abi.uses_x8_sret || site->ret_value_count != 2u ||
        site->ret_value_ids[0] != call) return nullptr;
    using Bank = hex::abi::RegBank;
    using Return = hex::decomp::ir::CallReturnKind;
    const auto& ret = site->abi.ret;
    if (ret.kind != Return::GPR2 || ret.bits != 128u || ret.is_aggregate ||
        ret.is_fp || ret.swift_throws || ret.reg_count != 2u ||
        ret.regs[0].bank != Bank::GP || ret.regs[0].index != 0u ||
        ret.regs[1].bank != Bank::GP || ret.regs[1].index != 1u ||
        find_lowered_call(call)) return nullptr;
    if (user_ctx) {
      const auto* proto = user_ctx->lookup_call_proto(site->target);
      if (proto && (proto->proto_flags & 2u) != 0u) return nullptr;  // caller-inferred
    }
    return site;
  }

  static bool is_wide_integer(const CExpr* e) {
    return e && e->type.ptr_depth == 0u && e->type.width_bits == 128u &&
           (e->type.kind == CTYPE_UINT || e->type.kind == CTYPE_INT);
  }

  CExpr* integer_register_bits(CExpr* e, uint64_t addr, uint32_t blk) const {
    if (!e) return e;
    if (e->type.ptr_depth > 0u || e->type.kind == CTYPE_PTR) {
      return required_cast(CType::u(64u), e, addr, blk);
    }
    if (e->type.kind == CTYPE_FLOAT) {
      const uint8_t bits = e->type.width_bits;
      if (bits != 32u && bits != 64u) {
        if (unhandled_op_count) ++*unhandled_op_count;
        return e;
      }
      // Use the existing same-width, single-evaluation representation cast.
      // A helper by name would need a definition and can shadow a real symbol.
      return builder->make_bit_cast(CType::u(bits), e, addr, blk);
    }
    return e;
  }

  // Preserve existing immediate GP lowering except for a narrowing pointer
  // cast: first recover the full register bits, then truncate to W width.
  CExpr* immediate_gp_word_operand(uint32_t id, uint8_t width, uint64_t pc,
                                   uint32_t blk, uint32_t depth) const {
    CExpr* value = build_gp_input_for_fp(id, width, pc, blk, depth);
    if (width == 32u && value &&
        (value->type.ptr_depth > 0u || value->type.kind == CTYPE_PTR)) {
      value = integer_register_bits(value, pc, blk);
    }
    // #10114 (review 5005296136): ROR/EXTR #24 after CSEL X of 5
    // or 2 needs a 64-bit left shift by 40. The plain ternary is int.
    // See rotate and extract in test_arm64_select_roundtrip_native.
    return required_cast(CType::u(width), value, pc, blk);
  }

  // REG-LINE-MAP-OPERANDS: the statement or the select has the address of the
  // branch or the CSEL, and the condition has the one of its CMP or TST.
  // Regression: test_linemap_has_operand_instructions.
  CExpr* build_folded_cmp_expr(const FoldedCmp& fc, uint64_t addr, uint32_t blk, uint32_t depth) const {
    CExpr* e = build_folded_cmp(fc, addr, blk, depth);
    if (e && e->kind == CEXPR_COMPARE && fc.flag_inst < inst_count) e->source_addr = insts[fc.flag_inst].pc;
    return e;
  }

  CExpr* build_folded_cmp(const FoldedCmp& fc, uint64_t addr, uint32_t blk, uint32_t depth) const {
    if (fc.op == CMP_NONE) return nullptr;
    if (fc.is_const != 0u || fc.op == CMP_ALWAYS_TRUE || fc.op == CMP_ALWAYS_FALSE) {
      const bool truth = (fc.op == CMP_ALWAYS_TRUE) || (fc.is_const != 0u && fc.const_val != 0u);
      return builder->make_const_int(truth ? 1ULL : 0ULL, CType::bool_t(), false, false, addr, blk);
    }

    const uint8_t cmp_w = (fc.width == 8u || fc.width == 16u || fc.width == 32u || fc.width == 64u)
                              ? fc.width
                              : 64u;
    const bool is_fp_cmp = (fc.flag_inst != kNoVal && fc.flag_inst < inst_count &&
                            insts[fc.flag_inst].op == OP_FP_CMP);

    CExpr* lhs = (is_fp_cmp && (cmp_w == 32u || cmp_w == 64u))
                     ? fp_scalar_operand(fc.lhs, cmp_w, addr, blk, depth)
                     : build_val_expr(fc.lhs, depth + 1u);
    CExpr* rhs = (fc.rhs != kNoVal)
                     ? ((is_fp_cmp && (cmp_w == 32u || cmp_w == 64u))
                            ? fp_scalar_operand(fc.rhs, cmp_w, addr, blk, depth)
                            : build_val_expr(fc.rhs, depth + 1u))
                     : (is_fp_cmp
                            ? builder->make_const_float_bits(0ULL, cmp_w == 32u, addr, blk)
                            : builder->make_const_int(0ULL, CType::i(cmp_w),
                                                      fc.is_signed != 0u, false, addr, blk));
    CExpr* zero = builder->make_const_int(0ULL,
                                          fc.is_signed ? CType::i(cmp_w)
                                                       : CType::u(cmp_w),
                                          fc.is_signed != 0u, false, addr, blk);
    auto coerce_cmp = [&](CExpr* e, bool want_signed) -> CExpr* {
      if (!e) return e;
      if (is_fp_cmp) return e;
      // Integer NZCV comparisons observe register bits, not a recovered
      // pointer ordering or a numerical float-to-integer conversion.
      e = integer_register_bits(e, addr, blk);
      if (!e) return e;
      if (e->kind == CEXPR_CONST_INT) {
        const uint64_t mask = (cmp_w == 64u) ? ~0ULL : ((1ULL << cmp_w) - 1ULL);
        const uint64_t sign_bit = 1ULL << (cmp_w - 1u);
        const uint64_t trunc = e->int_val & mask;
        if (want_signed) {
          const bool msb_set = (trunc & sign_bit) != 0ULL;
          const bool out_of_width = e->int_val != trunc;
          if (msb_set || out_of_width) {
            return required_cast(CType::i(cmp_w), e, addr, blk);
          }
          // REG-PRINT-U64-CMP (test_c_printer_native, lt17): CMP X0,#17
          // followed by CSET LT must accept -1. A shared unsigned immediate
          // must not force an unsigned comparison. The sign and range checks
          // above prove that the signed literal has the same value.
          if (e->type.equals(CType::u(64u)) &&
              (e->flags & (kCExprFlagSigned | kCExprFlagPreferHex)) == 0u)
            return builder->make_const_int(trunc, CType::i(cmp_w), true, false,
                                           e->source_addr, e->source_block);
          return e;
        } else {
          const bool neg_signed =
              ((e->flags & kCExprFlagSigned) != 0u) && (static_cast<int64_t>(e->int_val) < 0);
          if (neg_signed || e->int_val > mask) {
            return required_cast(CType::u(cmp_w), e, addr, blk);
          }
          return e;
        }
      }
      const CType target = want_signed ? CType::i(cmp_w) : CType::u(cmp_w);
      // An operator's inferred IR type does not constrain C's promotions.
      // Only a declared variable or an already explicit register coercion
      // is known to have the requested width in the printed C.
      if (e->type.equals(target) &&
          (e->kind == CEXPR_VAR ||
           (e->kind == CEXPR_CAST && (e->flags & kCExprFlagKeepCast) != 0u))) return e;
      return required_cast(target, e, addr, blk);
    };
    // Perform flag arithmetic in an unsigned type before truncating.
    // C signed overflow and the promotions of uint8_t/uint16_t must not
    // change the modulo-2^width result observed by NZCV.
    auto flag_arith = [&](CBinaryOp op, bool want_signed) -> CExpr* {
      // REG-SELECT-SHIFT: CMN W with UINT32_MAX + 1 must test zero.
      // Force unsigned word arithmetic before removing the wider casts.
      // Smaller types still promote to int, so retain their truncation.
      // See test_arm64_select_roundtrip_native and cast-expr-simplify-proof.py.
      if (display_abi_gaps && cmp_w == 32u && !is_fp_cmp) {
        const CType word = CType::u(32u);
        CExpr* a = required_cast(word, integer_register_bits(lhs, addr, blk), addr, blk);
        CExpr* b = integer_register_bits(rhs, addr, blk);
        if (!b || b->kind != CEXPR_CONST_INT || b->int_val > 0x7fffffffULL)
          b = required_cast(word, b, addr, blk);
        CExpr* value = builder->make_binary(op, a, b, word, addr, blk);
        return want_signed ? required_cast(CType::i(32u), value, addr, blk) : value;
      }
      CExpr* a = required_cast(CType::u(64u), coerce_cmp(lhs, false), addr, blk);
      CExpr* b = required_cast(CType::u(64u), coerce_cmp(rhs, false), addr, blk);
      CExpr* value = builder->make_binary(op, a, b, CType::u(64u), addr, blk);
      if (!want_signed && cmp_w == 64u) return value;
      return required_cast(want_signed ? CType::i(cmp_w) : CType::u(cmp_w),
                           value, addr, blk);
    };
    switch (fc.op) {
      case CMP_EQ: return builder->make_compare(CCMP_EQ, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_NE: return builder->make_compare(CCMP_NE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_ULT: return builder->make_compare(CCMP_LT, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SLT: return builder->make_compare(CCMP_LT, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_ULE: return builder->make_compare(CCMP_LE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SLE: return builder->make_compare(CCMP_LE, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_UGT: return builder->make_compare(CCMP_GT, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SGT: return builder->make_compare(CCMP_GT, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);
      case CMP_UGE: return builder->make_compare(CCMP_GE, coerce_cmp(lhs, false), coerce_cmp(rhs, false), addr, blk);
      case CMP_SGE: return builder->make_compare(CCMP_GE, coerce_cmp(lhs, true), coerce_cmp(rhs, true), addr, blk);

      case CMP_TST_EQ_ZERO:
        return builder->make_compare(CCMP_EQ, flag_arith(CBIN_BIT_AND, false), zero, addr, blk);
      case CMP_TST_NE_ZERO:
        return builder->make_compare(CCMP_NE, flag_arith(CBIN_BIT_AND, false), zero, addr, blk);
      case CMP_TST_LT_ZERO:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);
      case CMP_TST_GE_ZERO:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);
      case CMP_TST_GT_ZERO:
        return builder->make_compare(CCMP_GT, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);
      case CMP_TST_LE_ZERO:
        return builder->make_compare(CCMP_LE, flag_arith(CBIN_BIT_AND, true), zero, addr, blk);

      case CMP_ADD_EQ_ZERO:
        return builder->make_compare(CCMP_EQ, flag_arith(CBIN_ADD, false), zero, addr, blk);
      case CMP_ADD_NE_ZERO:
        return builder->make_compare(CCMP_NE, flag_arith(CBIN_ADD, false), zero, addr, blk);
      case CMP_ADD_CARRY:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_ADD, false), coerce_cmp(lhs, false), addr, blk);
      case CMP_ADD_NOCARRY:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_ADD, false), coerce_cmp(lhs, false), addr, blk);
      case CMP_ADD_LT_ZERO:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_ADD, true), zero, addr, blk);
      case CMP_ADD_GE_ZERO:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_ADD, true), zero, addr, blk);

      case CMP_SUB_LT_ZERO:
        return builder->make_compare(CCMP_LT, flag_arith(CBIN_SUB, true), zero, addr, blk);
      case CMP_SUB_GE_ZERO:
        return builder->make_compare(CCMP_GE, flag_arith(CBIN_SUB, true), zero, addr, blk);

      default:
        return nullptr;
    }
  }

  static bool ptr_needs_cast(const CType& pt, const CType& elem_ty, bool for_store = false) {
    if (pt.ptr_depth != elem_ty.ptr_depth + 1u) return true;
    // Guard PR2-CONST-STORE (PR #10061 Devin review #3 & #5):
    // In this CType model, `is_const` prints before the base type (`const T*` or `const T**`).
    // - When ptr_depth == 1 (`const T*`), `*p` is a read-only object: stores MUST cast away const.
    // - When ptr_depth >= 2 (`const T**`), `*p` is a writable `const T*` slot:
    //   storing a `const`-pointee into non-const `void**` must cast to `const void**`,
    //   and loading a non-const `elem_ty` from `const void**` must cast to avoid discarding const.
    // Failing inputs:
    //   1) `str w1, [x0]; ret` with `const uint32_t* a1` (assignment of read-only location)
    //   2) `str x1, [x0]; ret` with `const void** a1, const uint32_t* a2` (discarded-qualifiers)
    // Regression: cpp/tests/test_ir_decompile_e2e_native.cpp (test_pr2_review_regressions).
    if (pt.ptr_depth == 1u) {
      if (for_store && pt.is_const) return true;
    } else {
      if (for_store && !pt.is_const && elem_ty.is_const) return true;
      if (!for_store && pt.is_const && !elem_ty.is_const) return true;
    }
    const CTypeKind pk = pt.kind;
    if (pk == CTYPE_VOID) {
      // Dereferencing void* is invalid C, but dereferencing void** (ptr_depth >= 2) yields void*.
      return !(elem_ty.kind == CTYPE_VOID && elem_ty.ptr_depth >= 1u);
    }
    if (pk == CTYPE_UNKNOWN || pk == CTYPE_PTR ||
        pk == CTYPE_STRUCT || pk == CTYPE_ARRAY) {
      return true;
    }
    if (pk == CTYPE_CUSTOM) {
      return !(elem_ty.kind == CTYPE_CUSTOM && pt.custom_name == elem_ty.custom_name);
    }
    const bool scalar = (pk == CTYPE_INT || pk == CTYPE_UINT || pk == CTYPE_FLOAT || pk == CTYPE_BOOL);
    if (scalar && (pt.width_bits != elem_ty.width_bits || pk != elem_ty.kind)) {
      return true;
    }
    return false;
  }

  // PR #10061 reviews 4906173987 / 4906177383: an address index register
  // holds a W-zero-extended value only when every reaching definition is a
  // 32-bit register write. SSA narrows a GP PHI only when all inputs already
  // have width 32, so loop-carried PHIs of W writes keep width 64; trace
  // through them and full-width COPYs. Cycles are visited once. Any
  // non-32-bit definition answers false (no conversion is added then).
  // Review 4906646405: the budget covers hundreds of definitions; only a
  // larger web still answers false and keeps the unconverted index.
  bool index_reg_w_zero_extended(uint32_t id) const {
    if (id == kNoVal || id >= inst_count) return false;
    constexpr uint32_t kBudget = 512u;
    uint32_t work[kBudget];
    uint32_t seen[kBudget];
    uint32_t work_n = 0u;
    uint32_t seen_n = 0u;
    work[work_n++] = id;
    while (work_n > 0u) {
      const uint32_t cur = work[--work_n];
      if (cur == kNoVal || cur >= inst_count) return false;
      bool dup = false;
      for (uint32_t k = 0u; k < seen_n; ++k) {
        if (seen[k] == cur) { dup = true; break; }
      }
      if (dup) continue;
      if (seen_n >= kBudget) return false;
      seen[seen_n++] = cur;
      const IrInst& ins = insts[cur];
      if (ins.width == 32u) continue;
      if (ins.op == OP_COPY && ins.width == 64u) {
        if (work_n >= kBudget) return false;
        work[work_n++] = ins.src0;
        continue;
      }
      if (ins.op == OP_PHI && ins.width == 64u && phi_args != nullptr && ins.phi_cnt > 0u &&
          ins.phi_off <= phi_arg_count && ins.phi_cnt <= phi_arg_count - ins.phi_off) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          if (work_n >= kBudget) return false;
          work[work_n++] = phi_args[ins.phi_off + k].val;
        }
        continue;
      }
      return false;
    }
    return seen_n > 0u;
  }

  // Normalizes a register used as an address index (or as an arm of a 64-bit
  // CSEL) before it is printed as a C subscript, offset or 64-bit value. The address uses the full 64-bit X register, but
  // the index may be printed with a narrower C type; what the high bits hold
  // depends on the definitions' register write width, not on the C type:
  //  - a 32-bit (W) write zero-extends, so a signed narrow type (`ldr w2`
  //    typed int32_t, `ldrsb w2` typed int8_t) must go through uint32_t
  //    (reviews 4906044731 / 4906141596);
  //  - a 64-bit write of a narrow-typed value (`ldrsw x2` typed int32_t)
  //    already matches C's own conversion of that type.
  CExpr* normalize_address_index(CExpr* idx, uint32_t idx_id, uint64_t pc, uint32_t blk) const {
    const bool idx_narrow =
        idx != nullptr && idx->kind != CEXPR_CONST_INT && idx->type.ptr_depth == 0u &&
        (idx->type.kind == CTYPE_INT || idx->type.kind == CTYPE_UINT) &&
        idx->type.width_bits > 0u && idx->type.width_bits < 64u;
    if (idx_narrow && (idx->type.kind == CTYPE_INT || idx->type.width_bits < 32u) &&
        index_reg_w_zero_extended(idx_id)) {
      return required_cast(CType::u(32u), idx, pc, blk);
    }
    return idx;
  }

  // Review 4906147802: a 64-bit unsigned register that encodes a negative
  // displacement (UINT64_MAX for -1) is out of range as a C subscript; index
  // with its two's-complement signed value.
  CExpr* signed_subscript(CExpr* sub, uint64_t pc, uint32_t blk) const {
    if (sub != nullptr && sub->kind != CEXPR_CONST_INT && sub->type.ptr_depth == 0u &&
        sub->type.width_bits == 64u &&
        (sub->type.kind == CTYPE_UINT || sub->type.kind == CTYPE_CUSTOM)) {
      return required_cast(CType::i(64u), sub, pc, blk);
    }
    return sub;
  }

  CExpr* build_mem_lvalue(uint32_t inst_idx, uint32_t addr_val, uint8_t mem_bytes,
                          bool is_signed, bool is_fp, uint64_t pc, uint32_t blk,
                          uint32_t depth, const CType* elem_ty_override = nullptr,
                          bool for_store = false) const {
    CType elem_ty = elem_ty_override ? *elem_ty_override
                                     : ctype_for_mem_bytes(mem_bytes, is_signed, is_fp);
    // PR #10061 review 4905965074: an 8-byte integer access through a
    // declared `long*` / `long long*` (and unsigned forms) must use that
    // declared lvalue type. `uint64_t` is `unsigned long` on LP64 Linux and
    // `unsigned long long` on Darwin, so `*(uint64_t*)((uint8_t*)a1 + 16)`
    // on a `long long*` is an incompatible access the optimizer may reorder.
    // Only the slot type changes; loaded and stored values convert implicitly.
    // Review 4905999832: for a register index the declared type is used only
    // for the dereference; the address keeps the original wrapping uintptr_t
    // arithmetic (`*(long long*)((uintptr_t)a1 + a2 * 8)`), because an
    // unsigned register is not a valid C subscript when it encodes a
    // negative offset.
    // Review 4906639162: the slot read for a pointer loaded from a declared
    // `long long*` passes that declared CUSTOM type as the override; it must
    // take the same wrapping byte-address form for a register index.
    bool long_slot_register_index = false;
    if (mem_bytes == 8u && !is_fp &&
        (elem_ty_override == nullptr ||
         (elem_ty_override->ptr_depth == 0u &&
          (elem_ty_override->kind == CTYPE_INT || elem_ty_override->kind == CTYPE_UINT) &&
          elem_ty_override->width_bits == 64u) ||
         (elem_ty_override->ptr_depth == 0u && elem_ty_override->kind == CTYPE_CUSTOM &&
          is_preserved_long_spelling(elem_ty_override->custom_name)))) {
      uint32_t base_v = addr_val;
      bool slot_access = true;
      if (ptr_accesses && inst_idx < inst_count) {
        const PtrAccessInfo& pa = ptr_accesses->get(inst_idx);
        if (pa.kind == PTR_EXPR_STRUCT_FIELD) {
          // Review 4906019301: negative aligned offsets (`ldur x0, [x0, #-8]`)
          // reach the preceding slot and take the declared type as well.
          slot_access = pa.base_val != kNoVal && (pa.field_offset % 8LL) == 0LL;
          base_v = pa.base_val;
        } else if (pa.kind == PTR_EXPR_ARRAY_INDEX) {
          slot_access = pa.base_val != kNoVal && (pa.scale == 0u || pa.scale == 8u);
          base_v = pa.base_val;
        } else if (pa.kind == PTR_EXPR_ARRAY_STRUCT_FIELD) {
          slot_access = false;
        }
      }
      if (slot_access && base_v != kNoVal) {
        const CType base_ct =
            resolve_inst_ctype(*builder, insts, inst_count, base_v, types, call_abi, false);
        if (base_ct.ptr_depth == 1u && base_ct.kind == CTYPE_CUSTOM &&
            is_preserved_long_spelling(base_ct.custom_name)) {
          elem_ty = base_ct;
          elem_ty.ptr_depth = 0u;
          elem_ty.is_const = false;
          if (ptr_accesses && inst_idx < inst_count &&
              ptr_accesses->get(inst_idx).kind == PTR_EXPR_ARRAY_INDEX) {
            long_slot_register_index = true;
          }
        }
      }
    }
    if (const PromotedStackSlot* slot = find_stack_slot(addr_val)) {
      return builder->make_var(hex::StringView(slot->name, slot->name_len), slot->type, pc, blk);
    }
    // REG-SSA-MIXED-SIGN: LD{R,UR}S* from an inferred unsigned array
    // uses the existing aligned slot, then casts its *value* to signed.
    // Stores require a writable lvalue. Never apply to declared types,
    // pointer loads, FP lanes or expressions with an uncertain base type.
    // See test_ir_c_semantics_native and ir-subscript-proof.py.
    const auto signed_slot = [&](CExpr* base, uint32_t id, uint32_t offset) -> CExpr* {
      if (for_store || !is_signed || is_fp || elem_ty_override || !types ||
          id >= inst_count || types->source_of(id) != TypeSource::INFERRED ||
          !base || base->kind != CEXPR_VAR || base->type.ptr_depth != 1u ||
          base->type.kind != CTYPE_UINT) return nullptr;
      const unsigned bits = signed_load_cast_bits(mem_bytes, base->type.width_bits);
      if (!bits || offset % mem_bytes != 0u) return nullptr;
      const auto width = static_cast<uint8_t>(bits);
      CExpr* val = offset == 0u
          ? builder->make_deref(base, CType::u(width), pc, blk)
          : builder->make_index(base, builder->make_const_int(offset / mem_bytes, CType::u(64u),
                                false, false, pc, blk), CType::u(width), pc, blk);
      return required_cast(CType::i(width), val, pc, blk);
    };
    const auto original_byte_lvalue = [&]() {
      CExpr* addr = widen_int_for_ptr_cast(build_val_expr(addr_val, depth + 1u), pc, blk, addr_val);
      CExpr* ptr = required_cast(CType::ptr_to(elem_ty), addr, pc, blk);
      return builder->make_deref(ptr, elem_ty, pc, blk);
    };
    // A named field or inferred float pointer cannot widen an architectural
    // B/H access. Use the actual byte address for narrow SIMD memory ops.
    if ((mem_bytes == 1u || mem_bytes == 2u) && inst_idx < inst_count &&
        ((insts[inst_idx].mem_flags & IR_MEM_FP_SIMD) != 0u ||
         insts[inst_idx].reg_class == REG_CLASS_VEC)) return original_byte_lvalue();
    const auto pointer_index = [](const CExpr* expr) {
      return expr && (expr->type.kind == CTYPE_PTR || expr->type.ptr_depth > 0u);
    };
    // Guard PR2-CONST-STRUCT-STORE (PR #10061 Cubic P2):
    // Storing to a field of a `const Struct*` (`a1->field = v` or `a1[i].field = v`)
    // fails C compilation (`assignment of member in read-only object`).
    // Cast the base pointer to non-const before forming the field lvalue on stores.
    const auto strip_const_ptr_for_store = [&](CExpr* b_expr) -> CExpr* {
      if (!for_store || !b_expr || !b_expr->type.is_const || b_expr->type.ptr_depth != 1u) {
        return b_expr;
      }
      CType nc = b_expr->type;
      nc.is_const = false;
      return builder->make_cast(nc, b_expr, pc, blk);
    };
    if (caller_stack_in_sp && has_sp_off) {
      const uint32_t sp_a = follow_copies(insts, inst_count, addr_val);
      if (sp_a < inst_count && has_sp_off[sp_a] != 0u) return original_byte_lvalue();
    }
    if (ptr_accesses && inst_idx < inst_count) {
      const PtrAccessInfo& pa = ptr_accesses->get(inst_idx);
      // REG-IR-WINDEX: verify the actual address DAG. The pointer summary
      // alone cannot distinguish W extensions from byte or halfword ones.
      if (pa.index_unwrapped || (pa.kind == PTR_EXPR_STRUCT_FIELD && pa.field_offset < 0)) {
        if (addr_val >= inst_count || pa.base_val >= inst_count || pa.elem_bytes != mem_bytes ||
            elem_ty.ptr_depth || (elem_ty.kind != CTYPE_INT && elem_ty.kind != CTYPE_UINT) ||
            elem_ty.width_bits != mem_bytes * 8u) return original_byte_lvalue();
        const IrInst& add = insts[addr_val];
        if (add.op != OP_ADD || add.width != 64 || add.src0 != pa.base_val ||
            add.src1 >= inst_count) return original_byte_lvalue();
        const IrInst& offset = insts[add.src1];
        SubscriptPlan plan = kByteAddress;
        if (pa.kind == PTR_EXPR_ARRAY_INDEX && pa.scale == mem_bytes && pa.index_val < inst_count) {
          unsigned shift = 0;
          const IrInst* ext = &offset;
          if (offset.op == OP_SHL) {
            if (offset.width != 64 || offset.src0 >= inst_count || offset.src1 >= inst_count ||
                insts[offset.src1].op != OP_CONST || insts[offset.src1].imm > 3)
              return original_byte_lvalue();
            shift = static_cast<unsigned>(insts[offset.src1].imm);
            ext = &insts[offset.src0];
          }
          if (ext->op == (pa.index_signed ? OP_SEXT : OP_ZEXT) && ext->width == 64 &&
              ext->src0 == pa.index_val && ext->imm <= 64 && pa.field_offset == 0)
            plan = subscript_plan(mem_bytes, shift, static_cast<unsigned>(ext->imm), pa.index_signed, 0);
        } else if (pa.kind == PTR_EXPR_STRUCT_FIELD && offset.op == OP_CONST &&
                   offset.width == 64 && offset.imm == static_cast<uint64_t>(pa.field_offset)) {
          plan = subscript_plan(mem_bytes, 0, 0, false, pa.field_offset);
        }
        if (plan == kByteAddress) return original_byte_lvalue();
        CExpr* base = build_val_expr(pa.base_val, depth + 1u);
        if (!base || base->kind == CEXPR_CONST_INT || ptr_needs_cast(base->type, elem_ty, for_store))
          return original_byte_lvalue();
        CExpr* idx = nullptr;
        if (plan == kPreviousSlot) {
          const int64_t slot = negative_subscript(pa.field_offset, mem_bytes);
          idx = builder->make_const_int(static_cast<uint64_t>(slot), CType::i(64u), true, false, pc, blk);
        } else {
          CExpr* raw = build_val_expr(pa.index_val, depth + 1u);
          if (!raw || pointer_index(raw) || (raw->type.kind != CTYPE_INT && raw->type.kind != CTYPE_UINT) ||
              (raw->type.width_bits != 32 && raw->type.width_bits != 64)) return original_byte_lvalue();
          idx = required_cast(plan == kSxtwIndex ? CType::i(32u) : CType::u(32u), raw, pc, blk);
        }
        return builder->make_index(base, idx, elem_ty, pc, blk);
      }
      // REG-SSA-INDEXED-PARAM (test_indexed_param_layout): X1=1<<62
      // in LDR S0,[X0,X1,LSL #2] reads X0. Recovering float* does not
      // prove X1 in bounds. Keep the original wrapping byte expression.
      // Let REG-IR-WINDEX above handle UXTW/SXTW. A full-width PHI
      // whose every reaching definition writes W is also bounded to
      // UINT32_MAX before scaling (PR #10061, test_pr10061_review_regressions).
      if (types && types->indexed_gp_mask && pa.base_val < inst_count) {
        const IrInst& base = insts[pa.base_val];
        if (base.op == OP_PARAM && base.reg_class == REG_CLASS_GP && base.imm < 8u &&
            (types->indexed_gp_mask & (1u << base.imm)) &&
            !(pa.kind == PTR_EXPR_ARRAY_INDEX && pa.scale == mem_bytes && pa.field_offset == 0 &&
              index_reg_w_zero_extended(pa.index_val))) return original_byte_lvalue();
      }
      if (pa.kind == PTR_EXPR_ARRAY_INDEX && pa.base_val != kNoVal && pa.index_val != kNoVal) {
        uint32_t base_id = pa.base_val;
        CExpr* base = build_val_expr(pa.base_val, depth + 1u);
        CExpr* idx = build_val_expr(pa.index_val, depth + 1u);
        bool base_is_ptr = base && (base->type.kind == CTYPE_PTR || base->type.ptr_depth > 0u);
        const bool idx_is_ptr = idx && (idx->type.kind == CTYPE_PTR || idx->type.ptr_depth > 0u);
        if (!base_is_ptr && idx_is_ptr && pa.scale <= 1u) {
          CExpr* tmp = base;
          base = idx;
          idx = tmp;
          base_id = pa.index_val;
          base_is_ptr = true;
        }
        // A register inferred to be a pointer in another use is still an
        // integer byte offset in the original address calculation.
        if (pointer_index(idx)) return original_byte_lvalue();
        // Reviews 4906044731 / 4906141596 / 4906154298: normalize before
        // every index form, including the user-renamed integer base.
        const uint32_t idx_id = (base_id == pa.base_val) ? pa.index_val : pa.base_val;
        idx = normalize_address_index(idx, idx_id, pc, blk);
        const bool exact_scale = (pa.scale == 0u || pa.scale == static_cast<uint32_t>(mem_bytes));
        const IrVarNameEntry* base_ve = name_table ? name_table->find_var_by_inst(base_id) : nullptr;
        const bool user_named_exact =
            (!base_is_ptr && exact_scale && base_ve != nullptr && base_ve->renamed_by_user != 0u);
        if (user_named_exact && base && !idx_is_ptr &&
            (base->type.kind == CTYPE_INT || base->type.kind == CTYPE_UINT) &&
            base->type.width_bits == 64u) {
          // A user rename identifies the expression, not its type.
          // Keep the inferred scale but never index the integer directly.
          base = required_cast(CType::ptr_to(elem_ty), base, pc, blk);
          return builder->make_index(base, signed_subscript(idx, pc, blk), elem_ty, pc, blk);
        }
        const bool exact_scale_for_index =
            (pa.scale == static_cast<uint32_t>(mem_bytes)) || (pa.scale == 0u && mem_bytes == 1u);
        if (!long_slot_register_index && base_is_ptr && base->kind != CEXPR_CONST_INT &&
            !ptr_needs_cast(base->type, elem_ty, for_store) && exact_scale_for_index) {
          return builder->make_index(base, signed_subscript(idx, pc, blk), elem_ty, pc, blk);
        }
        const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
        CExpr* base_uptr = builder->make_cast(
            uptr_ty, widen_int_for_ptr_cast(base, pc, blk, pa.base_val), pc, blk);
        CExpr* off = idx;
        if (pa.scale > 1u && off != nullptr && off->kind != CEXPR_CONST_INT &&
            off->type.ptr_depth == 0u &&
            (off->type.kind == CTYPE_INT || off->type.kind == CTYPE_UINT) &&
            !(off->type.kind == CTYPE_UINT && off->type.width_bits == 64u)) {
          // Scale in unsigned 64-bit arithmetic: a narrow index must not wrap
          // at 32 bits (review 4906044731) and a signed 64-bit index must not
          // overflow (review 4906147806). `off` is already uint32_t for a W
          // write, so this zero- or sign-extends as the register did.
          off = required_cast(CType::u(64u), off, pc, blk);
        }
        if (pa.scale > 1u) {
          off = builder->make_binary(
              CBIN_MUL, off,
              builder->make_const_int(pa.scale, CType::u(64u), false, false, pc, blk),
              CType::u(64u), pc, blk);
        }
        CExpr* addr_expr = builder->make_binary(CBIN_ADD, base_uptr, off, uptr_ty, pc, blk);
        CExpr* typed_ptr = builder->make_cast(CType::ptr_to(elem_ty), addr_expr, pc, blk);
        return builder->make_deref(typed_ptr, elem_ty, pc, blk);
      }
      if (pa.kind == PTR_EXPR_STRUCT_FIELD && pa.base_val != kNoVal && pa.field_offset >= 0LL) {
        if (pa.field_offset > 0xffffffffLL) return original_byte_lvalue();
        const uint32_t off32 = static_cast<uint32_t>(pa.field_offset);
        const StructFieldEntry* field = nullptr;
        const char* fname = resolve_ir_struct_field_name(user_ctx, name_table, pa.base_val, off32, &field);
        CExpr* base = build_val_expr(pa.base_val, depth + 1u);
        if (!fname && base && types && !til_view.is_empty() && is_struct_ptr_type(base->type)) {
          const IrType bt = types->type_of(pa.base_val);
          if (bt.til_tid >= TIL_CORE_MIN) {
            fname = resolve_ir_til_field_name(til_view, bt, base->type, off32, elem_ty, 0u);
            if (!fname) return original_byte_lvalue();
          }
        }
        if (fname && fname[0] != '\0') {
          // #10090: an int32_t field can label the address of LDR X0,
          // but an access via ->hp would drop the upper word. Keep the
          // original byte address and width. Annotate only the displayed
          // identifier, never evaluate the base twice. See migration round 1.
          if (field && !user_field_matches_access(parse_c_type(field->field_type, field->type_len),
                                                  field->size_bytes, mem_bytes, is_fp)) {
            CExpr* raw = original_byte_lvalue();
            const auto* named = name_table ? name_table->find_var_by_inst(pa.base_val) : nullptr;
            if (display_abi_gaps && raw && base && base->kind == CEXPR_VAR && named &&
                named->final_name_len < kIrNameCap && field->field_len < kIrNameCap &&
                base->text == hex::StringView(named->final_name, named->final_name_len)) {
              char label[2u * kIrNameCap + 2u];
              uint32_t n = 0u;
              for (size_t i = 0u; i < base->text.size(); ++i) label[n++] = base->text[i];
              label[n++] = '-';
              label[n++] = '>';
              for (uint32_t i = 0u; i < field->field_len; ++i) label[n++] = field->field_name[i];
              raw->text = builder->clone_str(hex::StringView(label, n));
            }
            return raw;
          }
          CExpr* field_base = strip_const_ptr_for_store(base);
          return builder->make_field(field_base, hex::StringView(fname, cstr_len_bounded(fname, kIrNameCap)),
                                     true, elem_ty, pc, blk);
        }
        if (base != nullptr && is_struct_ptr_type(base->type)) {
          CExpr* field_base = strip_const_ptr_for_store(base);
          char fbuf[32];
          const uint32_t fn = format_prefixed_hex("field_0x", static_cast<uint64_t>(pa.field_offset), fbuf, sizeof(fbuf));
          return builder->make_field(field_base, hex::StringView(fbuf, fn), true, elem_ty, pc, blk);
        }
        if (CExpr* load = signed_slot(base, pa.base_val, off32)) return load;
        // Uniformly typed scalar/void** pointer with non-negative aligned element offset:
        // emit `*base` (offset 0) or `base[k]` (offset k * sizeof(T)) directly.
        if (base != nullptr && base->kind != CEXPR_CONST_INT &&
            !ptr_needs_cast(base->type, elem_ty, for_store) &&
            pa.field_offset >= 0LL && mem_bytes > 0u &&
            (pa.field_offset % static_cast<int64_t>(mem_bytes)) == 0LL) {
          if (pa.field_offset == 0LL) {
            return builder->make_deref(base, elem_ty, pc, blk);
          }
          const uint64_t elem_idx = static_cast<uint64_t>(pa.field_offset) / mem_bytes;
          return builder->make_index(
              base, builder->make_const_int(elem_idx, CType::u(64u), false, false, pc, blk),
              elem_ty, pc, blk);
        }
        // No recovered struct pointer type: `base->field_0xNN` would not compile
        // (base is void* or an integer, including untyped swift_self). Emit the
        // typed byte-offset dereference it stands for: *(T*)((uint8_t*)base + off)
        CExpr* p = builder->make_cast(CType::ptr_to(CType::u(8u)),
                                      widen_int_for_ptr_cast(base, pc, blk, pa.base_val), pc, blk);
        if (pa.field_offset != 0LL) {
          CExpr* off = builder->make_const_int(static_cast<uint64_t>(pa.field_offset), CType::u(64u), false,
                                               pa.field_offset >= 0x10LL, pc, blk);
          p = builder->make_binary(CBIN_ADD, p, off, CType::ptr_to(CType::u(8u)), pc, blk);
        }
        p = builder->make_cast(CType::ptr_to(elem_ty), p, pc, blk);
        return builder->make_deref(p, elem_ty, pc, blk);
      }
      if (pa.kind == PTR_EXPR_ARRAY_STRUCT_FIELD && pa.base_val != kNoVal && pa.index_val != kNoVal) {
        if (pa.field_offset < 0LL || pa.field_offset > 0xffffffffLL) return original_byte_lvalue();
        const uint32_t off32 = static_cast<uint32_t>(pa.field_offset);
        const StructFieldEntry* field = nullptr;
        const char* fname = resolve_ir_struct_field_name(user_ctx, name_table, pa.base_val, off32, &field);
        if (field && !user_field_matches_access(parse_c_type(field->field_type, field->type_len),
                                               field->size_bytes, mem_bytes, is_fp))
          return original_byte_lvalue();
        CExpr* base = nullptr;
        uint32_t til_stride = 0u;
        if (!fname && types && !til_view.is_empty() && pa.scale > 0u) {
          const IrType bt = types->type_of(pa.base_val);
          if (bt.til_tid >= TIL_CORE_MIN) {
            base = build_val_expr(pa.base_val, depth + 1u);
            if (base && is_struct_ptr_type(base->type))
              fname = resolve_ir_til_field_name(til_view, bt, base->type, off32, elem_ty, pa.scale);
            til_stride = reversible_til_stride(pa.scale);
            if (!fname || !til_stride) return original_byte_lvalue();
          }
        }
        if (fname && fname[0] != '\0') {
          base = strip_const_ptr_for_store(base ? base : build_val_expr(pa.base_val, depth + 1u));
          CExpr* idx = build_val_expr(pa.index_val, depth + 1u);
          if (pointer_index(idx)) return original_byte_lvalue();
          // Review 4906177388: `base[idx].field` indexes with the same
          // register as the array form and needs the same normalization.
          idx = normalize_address_index(idx, pa.index_val, pc, blk);
          // PR #10139: X1=0x1000000000000001, LSL #4 selects element 1.
          // Scale in unsigned 64 bits *before* interpreting the displacement
          // as signed. The checked stride divides it exactly, including for
          // negative offsets (test_ir_type_env_native, ir-subscript-proof.py).
          if (til_stride > 1u) {
            const CType u64 = CType::u(64u), i64 = CType::i(64u);
            CExpr* bytes = builder->make_binary(CBIN_MUL, required_cast(u64, idx, pc, blk),
                builder->make_const_int(til_stride, u64, false, false, pc, blk), u64, pc, blk);
            idx = builder->make_binary(CBIN_DIV, required_cast(i64, bytes, pc, blk),
                builder->make_const_int(til_stride, i64, true, false, pc, blk), i64, pc, blk);
          } else {
            idx = signed_subscript(idx, pc, blk);
          }
          CExpr* elem = builder->make_index(base, idx, CType::unknown(), pc, blk);
          return builder->make_field(elem, hex::StringView(fname, cstr_len_bounded(fname, kIrNameCap)),
                                     false, elem_ty, pc, blk);
        }
      }
    }
    CExpr* ptr = build_val_expr(addr_val, depth + 1u);
    if (CExpr* load = signed_slot(ptr, addr_val, 0u)) return load;
    if (ptr && (ptr->kind == CEXPR_CONST_INT || ptr_needs_cast(ptr->type, elem_ty, for_store))) {
      ptr = builder->make_cast(CType::ptr_to(elem_ty), widen_int_for_ptr_cast(ptr, pc, blk, addr_val), pc, blk);
    }
    return builder->make_deref(ptr, elem_ty, pc, blk);
  }

  static hex::StringView atomic_mem_order_name(uint8_t mem_flags) {
    const bool acq = (mem_flags & IR_MEM_ACQUIRE) != 0u;
    const bool rel = (mem_flags & IR_MEM_RELEASE) != 0u;
    if (acq && rel) return hex::StringView("__ATOMIC_ACQ_REL", 16u);
    if (acq) return hex::StringView("__ATOMIC_ACQUIRE", 16u);
    if (rel) return hex::StringView("__ATOMIC_RELEASE", 16u);
    return hex::StringView("__ATOMIC_RELAXED", 16u);
  }

  static hex::StringView atomic_cas_fail_order_name(uint8_t mem_flags) {
    const bool acq = (mem_flags & IR_MEM_ACQUIRE) != 0u;
    return acq ? hex::StringView("__ATOMIC_ACQUIRE", 16u)
               : hex::StringView("__ATOMIC_RELAXED", 16u);
  }

  static bool is_atomic_rmw_minmax(uint8_t subop) {
    return subop == ATOMIC_LDSMAX || subop == ATOMIC_LDSMIN ||
           subop == ATOMIC_LDUMAX || subop == ATOMIC_LDUMIN;
  }

  CExpr* build_atomic_ptr_expr(uint32_t idx, uint32_t addr_val, const CType& elem_ty,
                               uint64_t pc, uint32_t blk, uint32_t depth) const {
    const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
    // AUDIT-R1-D-003: negating the signed minimum is not defined. Use
    // unsigned subtraction for both negative atomic field-offset paths.
    const auto magnitude = [](int64_t offset) constexpr -> uint64_t {
      const uint64_t bits = static_cast<uint64_t>(offset);
      return offset < 0 ? 0ULL - bits : bits;
    };
    static_assert(magnitude(INT64_MIN) == 0x8000000000000000ULL);
    static_assert(magnitude(-8) == 8 && magnitude(8) == 8);
    if (ptr_accesses && idx < inst_count) {
      const PtrAccessInfo& pa = ptr_accesses->get(idx);
      if ((pa.kind == PTR_EXPR_ARRAY_INDEX || pa.kind == PTR_EXPR_ARRAY_STRUCT_FIELD) &&
          pa.base_val != kNoVal && pa.index_val != kNoVal) {
        CExpr* base_uptr = builder->make_cast(
            uptr_ty, widen_int_for_ptr_cast(build_val_expr(pa.base_val, depth + 1u), pc, blk, pa.base_val),
            pc, blk);
        CExpr* idx_e = build_val_expr(pa.index_val, depth + 1u);
        if (pa.index_signed != 0u) {
          const uint8_t ibits =
              (idx_e && idx_e->type.ptr_depth == 0u &&
               (idx_e->type.kind == CTYPE_INT || idx_e->type.kind == CTYPE_UINT) &&
               idx_e->type.width_bits > 0u && idx_e->type.width_bits < 64u)
                  ? idx_e->type.width_bits
                  : 32u;
          if (!idx_e || idx_e->type.kind != CTYPE_INT || idx_e->type.width_bits != ibits) {
            idx_e = builder->make_cast(CType::i(ibits), idx_e, pc, blk);
          }
          if (ibits < 64u) {
            idx_e = builder->make_cast(CType::i(64u), idx_e, pc, blk);
          }
        }
        idx_e = builder->make_cast(uptr_ty, idx_e, pc, blk);
        CExpr* off = idx_e;
        if (pa.scale > 1u) {
          off = builder->make_binary(
              CBIN_MUL, idx_e,
              builder->make_const_int(pa.scale, uptr_ty, false, false, pc, blk),
              uptr_ty, pc, blk);
        }
        CExpr* addr_expr = builder->make_binary(CBIN_ADD, base_uptr, off, uptr_ty, pc, blk);
        if (pa.kind == PTR_EXPR_ARRAY_STRUCT_FIELD && pa.field_offset != 0LL) {
          const CBinaryOp op = (pa.field_offset < 0LL) ? CBIN_SUB : CBIN_ADD;
          const uint64_t abs_off = magnitude(pa.field_offset);
          addr_expr = builder->make_binary(
              op, addr_expr,
              builder->make_const_int(abs_off, uptr_ty, false, abs_off >= 0x10ULL, pc, blk),
              uptr_ty, pc, blk);
        }
        return builder->make_cast(CType::ptr_to(elem_ty), addr_expr, pc, blk);
      }
      if (pa.kind == PTR_EXPR_STRUCT_FIELD && pa.base_val != kNoVal) {
        CExpr* addr_expr = builder->make_cast(
            uptr_ty, widen_int_for_ptr_cast(build_val_expr(pa.base_val, depth + 1u), pc, blk, pa.base_val),
            pc, blk);
        if (pa.field_offset != 0LL) {
          const CBinaryOp op = (pa.field_offset < 0LL) ? CBIN_SUB : CBIN_ADD;
          const uint64_t abs_off = magnitude(pa.field_offset);
          addr_expr = builder->make_binary(
              op, addr_expr,
              builder->make_const_int(abs_off, uptr_ty, false, abs_off >= 0x10ULL, pc, blk),
              uptr_ty, pc, blk);
        }
        return builder->make_cast(CType::ptr_to(elem_ty), addr_expr, pc, blk);
      }
    }
    const uint32_t av = follow_copies(insts, inst_count, addr_val);
    if (av != kNoVal && av < inst_count && (insts[av].op == OP_ADD || insts[av].op == OP_SUB)) {
      const auto operand = [&](uint32_t id) {
        return builder->make_cast(
            uptr_ty, widen_int_for_ptr_cast(build_val_expr(id, depth + 1u), pc, blk, id), pc, blk);
      };
      CExpr* lhs_uptr = operand(insts[av].src0);
      CExpr* rhs_uptr = operand(insts[av].src1);
      CExpr* addr_expr = builder->make_binary(
          insts[av].op == OP_ADD ? CBIN_ADD : CBIN_SUB, lhs_uptr, rhs_uptr, uptr_ty, pc, blk);
      // AUDIT-R1-D-004: ldrsb w10 leaves a zero-extended word, and
      // add/sub w10 wraps before its use as a 64-bit CAS address.
      // The native pointer-width regression verifies the rendered bits.
      if (insts[av].width == 32u) {
        addr_expr = required_cast(CType::u(32u), addr_expr, pc, blk);
        addr_expr = required_cast(uptr_ty, addr_expr, pc, blk);
      }
      return builder->make_cast(CType::ptr_to(elem_ty), addr_expr, pc, blk);
    }
    return builder->make_cast(
        CType::ptr_to(elem_ty), widen_int_for_ptr_cast(build_val_expr(addr_val, depth + 1u), pc, blk, addr_val),
        pc, blk);
  }

  CExpr* build_atomic_rmw_expr(uint32_t idx, uint32_t depth) const {
    const IrInst& ins = insts[idx];
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;
    const uint8_t bytes = ins.mem_bytes
                              ? ins.mem_bytes
                              : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
    const CType elem_ty = ctype_for_mem_bytes(bytes, false, false);
    CExpr* ptr = build_atomic_ptr_expr(idx, ins.src0, elem_ty, pc, blk, depth);
    CExpr* val = builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk);
    const char* fn = nullptr;
    switch (ins.subop) {
      case ATOMIC_LDCLR:
        fn = "__atomic_fetch_and";
        val = builder->make_cast(elem_ty, builder->make_unary(CUN_BIT_NOT, val, elem_ty, pc, blk), pc, blk);
        break;
      case ATOMIC_LDEOR:
        fn = "__atomic_fetch_xor";
        break;
      case ATOMIC_LDSET:
        fn = "__atomic_fetch_or";
        break;
      case ATOMIC_SWP:
        fn = "__atomic_exchange_n";
        break;
      case ATOMIC_LDADD:
        fn = "__atomic_fetch_add";
        break;
      default:
        // D8-R1-004 (test_ir_c_validate_native): tag 255 is unknown.
        // Never fabricate a fetch-add effect, even for a discarded result.
        return build_atomic_diag_expr(idx, depth);
    }
    CExpr* order = builder->make_var(atomic_mem_order_name(ins.mem_flags), CType::u(32u), pc, blk);
    CExpr* args[3] = {ptr, val, order};
    return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 3u, elem_ty, pc, blk);
  }

  // PR #10088: A CAS operand with a missing or out-of-range copy source, a
  // self-reference, or a copy cycle must display __hex_unknown. Inspect the
  // full chain because follow_copies() stops at malformed and narrowing copies
  // or its hop limit. Render valid operands from their original IDs.
  // Regression: test_atomic_cas_fail_closed_and_diag in cpp/tests/test_ir_c_validate_native.cpp.
  static bool atomic_cas_operand_valid(const IrInst* insts, uint32_t inst_count,
                                       uint32_t cas_idx, uint32_t cur, bool require_gp_or_sp) {
    uint32_t slow = cur;
    uint32_t steps = 0u;
    for (;;) {
      if (cur == kNoVal || cur >= inst_count || cur == cas_idx || insts[cur].dead != 0u) return false;
      const IrInst& inst = insts[cur];
      if (require_gp_or_sp && inst.reg_class != REG_CLASS_GP && inst.reg_class != REG_CLASS_SP) return false;
      if (inst.op != OP_COPY) return true;
      const uint32_t next = inst.src0;
      if (next == kNoVal || next >= inst_count || next == cur) return false;
      cur = next;
      ++steps;
      if ((steps & 1u) == 0u) {
        slow = insts[slow].src0;
        if (cur == slow) return false;
      }
    }
  }

  // Guard LANE3-ATOMIC-CAS-001 (baseline 39f0a3ea):
  // Admit OP_ATOMIC_CAS to recompile-clean C11/GNU __atomic_compare_exchange_n
  // only when reg_class, subop, access width, ordering flags, signedness hint,
  // and all three operands are valid and representable without semantic loss.
  // Failing inputs (see cpp/tests/test_ir_c_validate_native.cpp):
  //   - mem_bytes=3 or 16, mem_bytes=0 && width=0, or width < mem_bytes*8
  //     (baseline widened to uint64_t / unsigned __int128 with validate_ok=1)
  //   - mem_flags with IR_MEM_VOLATILE / IR_MEM_SIGNED / unknown bits
  //     (baseline silently dropped unmodeled flags with validate_ok=1)
  //   - is_signed_hint != 0 (risks sign-extension on widening from 32-bit CAS)
  //   - subop=ATOMIC_LDXR (0), ATOMIC_LDADD (10), ATOMIC_SWP (18), or any non-CAS
  //     subop (baseline emitted CAS; ir_ssa.cpp always emits ATOMIC_CAS (19)).
  //   - src0/src1/src2 == kNoVal, OOB, dead, self-ref, or non-GP/SP
  //     (baseline fabricated operand 0 with validate_ok=1)
  //   - reg_class != REG_CLASS_GP (e.g., REG_CLASS_MEM left unmaterialized and
  //     fell into build_inst_rhs emitting a duplicate __hex_atomic_cas without
  //     incrementing unhandled_op_count)
  static bool atomic_cas_sound_for_c(const IrInst* insts, uint32_t inst_count,
                                     uint32_t idx, uint8_t* out_bytes) {
    if (out_bytes) *out_bytes = 0u;
    if (!insts || idx >= inst_count) return false;
    const IrInst& ins = insts[idx];
    if (ins.reg_class != REG_CLASS_GP) return false;
    if (ins.subop != ATOMIC_CAS) return false;
    if (ins.is_signed_hint != 0u) return false;
    constexpr uint8_t kSupportedOrderFlags =
        static_cast<uint8_t>(IR_MEM_ACQUIRE | IR_MEM_RELEASE);
    if ((ins.mem_flags & static_cast<uint8_t>(~kSupportedOrderFlags)) != 0u) return false;
    // mem_bytes == 0u with width in {8, 16, 32, 64} matches OP_ATOMIC_RMW and
    // width-only synthetic callers (e.g., test_e3_explicit_ops_zero_unhandled);
    // ir_ssa.cpp always sets mem_bytes in {1, 2, 4, 8}.
    uint8_t bytes = ins.mem_bytes;
    if (bytes != 0u) {
      if (bytes != 1u && bytes != 2u && bytes != 4u && bytes != 8u) return false;
      if (ins.width != 0u) {
        if ((ins.width != 8u && ins.width != 16u && ins.width != 32u && ins.width != 64u) ||
            ins.width < static_cast<uint8_t>(bytes * 8u)) {
          return false;
        }
      }
    } else {
      if (ins.width != 8u && ins.width != 16u && ins.width != 32u && ins.width != 64u) return false;
      bytes = static_cast<uint8_t>(ins.width / 8u);
    }
    const uint32_t srcs[3] = {ins.src0, ins.src1, ins.src2};
    for (uint32_t src : srcs) {
      if (!atomic_cas_operand_valid(insts, inst_count, idx, src, /*require_gp_or_sp=*/true)) return false;
    }
    if (out_bytes) *out_bytes = bytes;
    return true;
  }

  // Display/diagnostic pseudo-C for OP_ATOMIC_CAS and OP_ATOMIC_RMW that preserves all known fields
  // (subop, mem_bytes, width, mem_flags, ptr, expected, desired) and marks unknown
  // operands explicitly as __hex_unknown while failing closed via unhandled_op_count.
  CExpr* build_atomic_diag_expr(uint32_t idx, uint32_t depth) const {
    const IrInst& ins = insts[idx];
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;
    const CType ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    if (unhandled_op_count) ++*unhandled_op_count;
    auto diag_operand = [&](uint32_t raw_id) -> CExpr* {
      if (depth + 1u >= kMaxExprBuildDepth ||
          !atomic_cas_operand_valid(insts, inst_count, idx, raw_id, /*require_gp_or_sp=*/false)) {
        return builder->make_var(hex::StringView("__hex_unknown", 13u), CType::unknown(), pc, blk);
      }
      return build_val_expr(raw_id, depth + 1u);
    };
    CExpr* args[7] = {
        builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(ins.mem_bytes, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(ins.width, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(ins.mem_flags, CType::u(32u), false, ins.mem_flags != 0u, pc, blk),
        diag_operand(ins.src0),
        diag_operand(ins.src1),
        ins.op == OP_ATOMIC_CAS ? diag_operand(ins.src2) : nullptr};
    if (ins.op == OP_ATOMIC_RMW)
      return builder->make_call(hex::StringView("__hex_atomic_rmw", 16u), args, 6u, ty, pc, blk);
    return builder->make_call(hex::StringView("__hex_atomic_cas", 16u), args, 7u, ty, pc, blk);
  }

  // Count an operation without C semantics whose complete effect is printed in
  // place under its own helper name. Display may publish it together with the
  // loss flag; Recompile and direct backend callers still reject it.
  void count_named_unmodeled(UnmodeledNote note) const {
    if (unhandled_op_count) ++*unhandled_op_count;
    if (!display_abi_gaps || !annotated_op_count) return;
    ++*annotated_op_count;
    unmodeled_notes |= note;
  }

  // "__hex_dmb_ishld" for the encoding of DSB/DMB/ISB, or empty.
  hex::StringView barrier_name(uint64_t encoding) const {
    static constexpr const char* kOptions[16] = {
        nullptr, "_oshld", "_oshst", "_osh", nullptr, "_nshld", "_nshst", "_nsh",
        nullptr, "_ishld", "_ishst", "_ish", nullptr, "_ld", "_st", "_sy"};
    const uint32_t kind = static_cast<uint32_t>(encoding >> 5u) & 7u;
    const char* base = kind == 4u ? "__hex_dsb" : kind == 5u ? "__hex_dmb" : kind == 6u ? "__hex_isb" : nullptr;
    const char* option = kOptions[(encoding >> 8u) & 15u];
    if (!base || !option) return {};
    char name[24];
    uint32_t n = 0u;
    for (const char* p = base; *p; ++p) name[n++] = *p;
    for (const char* p = option; *p; ++p) name[n++] = *p;
    return builder->clone_str(hex::StringView(name, n));
  }

  CExpr* build_atomic_access(uint32_t idx, uint32_t depth) const {
    const IrInst& ins = insts[idx];
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;
    const uint8_t bytes = ins.mem_bytes;
    const CType elem_ty = ctype_for_mem_bytes(bytes, false, false);
    CExpr* ptr = build_val_expr(ins.src0, depth + 1u);
    const bool load = ins.op == OP_ATOMIC_LOAD;
    if (load && ins.imm != 0ULL) {
      // The second exclusive-pair result is based at base + element bytes.
      // Do not pass this through struct/array recovery or scale it by T.
      const CType byte_ptr = CType::ptr_to(CType::u(8u));
      ptr = builder->make_binary(
          CBIN_ADD, builder->make_cast(byte_ptr, ptr, pc, blk),
          builder->make_const_int(ins.imm, CType::u(64u), false, false, pc, blk),
          byte_ptr, pc, blk);
    }
    ptr = builder->make_cast(CType::ptr_to(elem_ty), ptr, pc, blk);

    if (ins.subop == ATOMIC_LDAR || ins.subop == ATOMIC_STLR) {
      CExpr* args[3] = {ptr, nullptr, nullptr};
      // RCsc LDAR must not become RCpc LDAPR on ARM targets with LRCPC.
      // SC C builtins can strengthen ordering on other targets; this is
      // a conservative projection, not an identical portable memory model.
      const hex::StringView order((load && (ins.mem_flags & IR_MEM_ACQUIRE) == 0u)
                                     ? "__ATOMIC_RELAXED" : "__ATOMIC_SEQ_CST", 16u);
      if (load) {
        args[1] = builder->make_var(order, CType::u(32u), pc, blk);
        return builder->make_call(hex::StringView("__atomic_load_n", 15u), args, 2u, elem_ty, pc, blk);
      }
      args[1] = builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk);
      args[2] = builder->make_var(order, CType::u(32u), pc, blk);
      return builder->make_call(hex::StringView("__atomic_store_n", 16u), args, 3u, CType::void_t(), pc, blk);
    }

    if (llsc_role && llsc_role[idx] != kLlscNone) {
      const bool acquire = load && (ins.subop == ATOMIC_LDAXR || (ins.mem_flags & IR_MEM_ACQUIRE) != 0u);
      const bool release = !load && (ins.subop == ATOMIC_STLXR || (ins.mem_flags & IR_MEM_RELEASE) != 0u);
      if (load) {
        CExpr* args[2] = {ptr, builder->make_var(hex::StringView(acquire ? "__ATOMIC_ACQUIRE" : "__ATOMIC_RELAXED", 16u),
                                                 CType::u(32u), pc, blk)};
        return builder->make_call(hex::StringView("__atomic_load_n", 15u), args, 2u, elem_ty, pc, blk);
      }
      char nb[32];
      const uint32_t nn = format_llsc_old_name(name_table, static_cast<uint32_t>(ins.imm), nb, sizeof(nb));
      CExpr* expected = builder->make_addr_of(builder->make_var(hex::StringView(nb, nn), elem_ty, pc, blk), pc, blk);
      // The successful weak CAS can observe a same-valued release write
      // that occurred after the exclusive load. Carry the paired load's
      // acquire order into the CAS instead of losing that synchronization.
      const IrInst& paired_load = insts[static_cast<uint32_t>(ins.imm)];
      const bool pair_acquire = paired_load.subop == ATOMIC_LDAXR ||
                                (paired_load.mem_flags & IR_MEM_ACQUIRE) != 0u;
      const char* success_order = pair_acquire
          ? (release ? "__ATOMIC_ACQ_REL" : "__ATOMIC_ACQUIRE")
          : (release ? "__ATOMIC_RELEASE" : "__ATOMIC_RELAXED");
      const char* failure_order = pair_acquire ? "__ATOMIC_ACQUIRE" : "__ATOMIC_RELAXED";
      CExpr* args[6] = {
          ptr, expected, builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk),
          builder->make_const_int(1u, CType::u(32u), false, false, pc, blk),
          builder->make_var(hex::StringView(success_order, 16u), CType::u(32u), pc, blk),
          builder->make_var(hex::StringView(failure_order, 16u), CType::u(32u), pc, blk)};
      CExpr* cas = builder->make_call(hex::StringView("__atomic_compare_exchange_n", 27u), args, 6u,
                                      CType::bool_t(), pc, blk);
      return builder->make_unary(CUN_LOG_NOT, cas, CType::u(32u), pc, blk);
    }

    // Diagnostic pseudocode only. C atomics cannot model AArch64 exclusive
    // monitors. A pair's second result denotes a projection of the first
    // transaction, not another load; its address names the second byte lane.
    // Keep the decoder sub-op (including acquire/release), access size and
    // both store values. The validation gate rejects this as executable C.
    // Display may show it, but never with a missing operand printed as 0.
    const bool pair_load = ins.subop == ATOMIC_LDXP || ins.subop == ATOMIC_LDAXP;
    const bool pair_store = ins.subop == ATOMIC_STXP || ins.subop == ATOMIC_STLXP;
    if (ins.src0 < inst_count && (load || ins.src1 < inst_count) &&
        (!pair_store || ins.src2 < inst_count)) {
      count_named_unmodeled(kNoteExclusive);
    } else if (unhandled_op_count) {
      ++*unhandled_op_count;
    }
    // IDs denote static SSA provenance, not synthetic reservations. A load
    // establishes a candidate; it does not guarantee success even if the next
    // store uses the same address and width (external invalidation is possible).
    const uint32_t monitor = !load ? static_cast<uint32_t>(ins.imm)
                                 : (ins.imm != 0ULL ? ins.src1 : idx);
    // A preceding store-exclusive is action provenance, not proof of a
    // clear: mismatched LoadExcl/StoreExcl address or size can leave monitor
    // state architecturally unknown (Arm ARM B2.12.5).
    const bool cleared = !load && monitor < inst_count &&
                         insts[monitor].op == OP_EXCLUSIVE_CLEAR;
    // Known-cleared operations cannot succeed, but keep the store as an
    // explicit diagnostic effect (fault/status and monitor handling are ISA
    // semantics, not an ordinary assignment or a removable C expression).
    if (display_abi_gaps) {
      static constexpr const char* kMnemonics[8] = {
          "__hex_ldxr", "__hex_ldaxr", "__hex_stxr", "__hex_stlxr",
          "__hex_ldxp", "__hex_ldaxp", "__hex_stxp", "__hex_stlxp"};
      if (ins.subop < 8u) {
        char nb[40];
        uint32_t n = 0u;
        auto append = [&](const char* s) { while (*s) nb[n++] = *s++; };
        append(kMnemonics[ins.subop]);
        // The second register of a pair comes from the same access.
        if (load && ins.imm != 0ULL) append("_second");
        if (cleared) append("_monitor_cleared");
        CExpr* args[3] = {ptr, nullptr, nullptr};
        uint32_t argc = 1u;
        if (!load) {
          args[argc++] = builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk);
          if (pair_store) args[argc++] = builder->make_cast(elem_ty, build_val_expr(ins.src2, depth + 1u), pc, blk);
        }
        return builder->make_call(builder->clone_str(hex::StringView(nb, n)), args, argc,
                                  load ? elem_ty : CType::u(32u), pc, blk);
      }
    }
    const char* name = load ? (pair_load ? (ins.imm != 0ULL ? "__hex_exclusive_pair_second"
                                                          : "__hex_exclusive_pair_load")
                                        : "__hex_exclusive_load")
                            : (cleared ? "__hex_exclusive_store_cleared"
                                       : (pair_store ? "__hex_exclusive_pair_store" : "__hex_exclusive_store"));
    CExpr* args[7] = {
        builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(bytes, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(ins.mem_flags, CType::u(32u), false, false, pc, blk),
        builder->make_const_int(monitor, CType::u(32u), false, false, pc, blk),
        ptr, nullptr, nullptr};
    uint32_t argc = 5u;
    if (!load) {
      args[argc++] = builder->make_cast(elem_ty, build_val_expr(ins.src1, depth + 1u), pc, blk);
      if (pair_store) args[argc++] = builder->make_cast(elem_ty, build_val_expr(ins.src2, depth + 1u), pc, blk);
    }
    // Stores return Ws even when the instruction discards it through WZR.
    return builder->make_call(hex::StringView(name, cstr_len_bounded(name, 32u)),
                              args, argc, load ? elem_ty : CType::u(32u), pc, blk);
  }

  CExpr* unknown_post_call_gp(uint64_t call_pc, uint32_t reg, uint64_t pc, uint32_t blk) const {
    CExpr* args[] = {
        builder->make_const_int(call_pc, CType::u(64u), false, true, pc, blk),
        builder->make_const_int(reg, CType::u(32u), false, false, pc, blk)};
    post_call_gp_used = true;
    return builder->make_call(hex::StringView("__hex_unknown_post_call_x"),
                              args, 2u, CType::u(64u), pc, blk);
  }

  hex::StringView unknown_fp_label(uint8_t width) const {
    if (!unknown_fp_arg_bits) unknown_fp_arg_bits = width;
    const bool other = unknown_fp_arg_bits != width;
    mixed_fp_arg_holes |= other;
    return other ? hex::StringView("__unknown_fp_alt") : hex::StringView("__unknown_fp");
  }

  // #10016, test_register_gp_results (2647, 3348, 3354, 3529).
  // BL followed by ADD X1,X0,X1 needs both post-call lanes. A direct
  // register bridge restoring a GP suffix already has a writable bank.
  // Use the same snapshot as a stack bridge, never a C aggregate ABI.
  // #10016 (corpus 2146, test_aapcs64_x8_icall_multi_gp_result): captured
  // OP_ICALL sites use the same hex_capture_x8_gp* bank as direct BL calls.
  bool register_gp_bank(uint32_t idx, const SsaCallSite& site) const {
    return (insts[idx].op == OP_CALL || insts[idx].op == OP_ICALL) && !site.outgoing_frame_bytes &&
        !site.unprototyped_stack_args_unknown && !site.forward_entry_gp_tail && site.bridge_gp_prefix < 8u;
  }

  // #10016 / 4938051212, test_eight_gp_results. A full input
  // prefix skips the register restore, but the bridge still saves
  // all result lanes when the tuple requests a writable GP bank.
  bool direct_gp_results(uint32_t idx, const SsaCallSite& site) const {
    if (register_gp_bank(idx, site)) return true;
    if ((insts[idx].op != OP_CALL && insts[idx].op != OP_ICALL) || site.outgoing_frame_bytes ||
        site.unprototyped_stack_args_unknown ||
        site.bridge_gp_prefix > 8u || !site.pass_entry_vectors) return false;
    // test_bridge_pointer_result: LDR X2,[X0] followed by a use
    // of X1 requires a pointer and an integer, not a homogeneous tuple.
    const auto ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    return !ty.ptr_depth && ty.kind != CTYPE_PTR;
  }

  // #10016, test_register_fp_result. STR D0,[X19] after BL
  // reads the low bits of Q0 written by the call, never its X0.
  bool register_fp_result(uint32_t idx, const SsaCallSite& site) const {
    // #10016 / 4938051203, test_stack_fp_result. Stack copy-back
    // uses Q16, leaving the captured Q0 intact. Require the same
    // private frame as the actual transfer before reading it.
    const bool stacked = insts[idx].op == OP_CALL && private_stack_bytes &&
        site.outgoing_frame_bytes == frame_size && frame_size >= 32u && !(frame_size % 16u);
    // #10016 / 4938781448, test_eight_gp_fp_result. STR D0,[X19]
    // needs the saved Q0 even with eight explicit GP arguments. No GP
    // restore is necessary for that prefix, but Q0 is always saved.
    const bool direct = (insts[idx].op == OP_CALL || insts[idx].op == OP_ICALL) && !site.outgoing_frame_bytes &&
        !site.unprototyped_stack_args_unknown && site.bridge_gp_prefix <= 8u;
    if (!site.pass_entry_vectors || (!stacked && !direct) ||
        !call_ret_plans || !value_uses || value_uses[idx]) return false;
    const auto& plan = call_ret_plans->get(idx);
    return plan.kind == kRetPlanSingleFp && plan.piece_count == 1u &&
        (plan.elem_bits == 32u || plan.elem_bits == 64u) && plan.piece_ids[0] < inst_count;
  }

  CExpr* build_call_expr(uint32_t idx, uint32_t depth) const {
    const SsaCallSite* site = find_call_site(call_abi, idx);
    if (resume_sites && site) {
      // #10016, test_resumable_frame / test_resumable_stack_frame. Keep explicit
      // GP (and for resume_general, FP/vec) arguments on the C call node. X8 and
      // the untouched banks use the entry shim.
      auto* call = lower_call(idx, depth, site, false, nullptr);
      if (!call || call->kind != CEXPR_CALL || call->flags) return nullptr;
      auto& step = resume_sites[site - call_abi->sites];
      if (call_abi->resume_general) {
        if (insts[idx].op != OP_CALL && insts[idx].op != OP_TAILCALL) return nullptr;
        uint8_t gp_cnt = 0u, fp_cnt = 0u;
        bool seen_fp = false;
        for (uint32_t a = 0u; a < call->arg_count; ++a) {
          const CExpr* ae = call->args[a];
          if (!ae) return nullptr;
          const bool is_fp_or_vec = (ae->type.ptr_depth == 0u &&
              (ae->type.kind == CTYPE_FLOAT ||
               (ae->type.kind == CTYPE_CUSTOM && ae->type.width_bits == 128u)));
          if (is_fp_or_vec) {
            seen_fp = true;
            if (fp_cnt >= 8u) return nullptr;
            ++fp_cnt;
          } else {
            if (seen_fp || gp_cnt >= 8u) return nullptr;
            ++gp_cnt;
          }
        }
        step.call = call;
        step.indirect = false;
        step.is_tail = insts[idx].op == OP_TAILCALL;
        step.gp_arg_count = gp_cnt;
        step.fp_arg_count = fp_cnt;
        step.arg_u32_mask = site->resume_arg_u32_mask;
        if (site->resume_has_x8_offset) {
          step.has_result_offset = true;
          step.result_offset = static_cast<uint32_t>(frame_size + site->resume_x8_offset);
        } else if (site->has_resume_x8) {
          step.x8_u32 = insts[site->resume_x8_val].width == 32u;
          step.x8_expr = build_val_expr(site->resume_x8_val, depth + 1u);
          if (!step.x8_expr) return nullptr;
        }
        step.vec_mask = site->resume_vec_mask;
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(site->resume_vec_mask & (1u << r))) continue;
          step.vec_exprs[r] = build_val_expr(site->resume_vec_vals[r], depth + 1u);
          if (!step.vec_exprs[r]) return nullptr;
        }
        step.extra_gp_mask = 0u;
        for (uint32_t r = gp_cnt; r < 8u; ++r) {
          if (!(site->resume_extra_gp_mask & (1u << r))) continue;
          step.extra_gp_exprs[r] = build_val_expr(site->resume_extra_gp_vals[r], depth + 1u);
          if (!step.extra_gp_exprs[r]) return nullptr;
          step.extra_gp_mask |= static_cast<uint8_t>(1u << r);
        }
        return call;
      }
      if (call_abi->resume_x8_general) {
        if (call->arg_count < site->bridge_gp_prefix || site->bridge_gp_prefix > 8u) return nullptr;
        step.call = call;
        step.indirect = insts[idx].op == OP_ICALL || (insts[idx].op == OP_TAILCALL && insts[idx].subop == 1u);
        step.is_tail = insts[idx].op == OP_TAILCALL;
        step.indirect_target_is_x8 = site->resume_icall_target_is_x8;
        step.capture_error = site->resume_capture_error;
        step.publish_error = site->resume_publish_error;
        step.keep_receiver = site->resume_keep_receiver;
        if (site->resume_has_temp_x21) {
          step.temp_x21 = build_val_expr(site->resume_temp_x21, depth + 1u);
          if (!step.temp_x21) return nullptr;
        }
        if (call_abi->error_test_pc && call_abi->error_slot) {
          const uint64_t call_pc = insts[idx].pc;
          if (call_pc + 4u == call_abi->error_test_pc) {
            step.receiver_slot = call_abi->receiver_slot;
            step.receiver_offset = call_abi->receiver_offset;
            step.clear_error_slot = call_abi->error_slot;
          } else if (call_pc == call_abi->error_test_pc + 8u) {
            step.error_arg_slot = call_abi->error_slot;
          } else if (call_pc == call_abi->cleanup_pc) {
            step.receiver_slot = call_abi->receiver_slot;
            step.receiver_offset = call_abi->cleanup_offset;
          }
        } else if (site->resume_has_x20_offset && call_abi->receiver_slot) {
          step.receiver_slot = call_abi->receiver_slot;
          step.receiver_offset = static_cast<uint16_t>(frame_size + site->resume_x20_offset);
        } else if (site->has_resume_x20_val && call_abi->receiver_slot) {
          step.receiver_slot = call_abi->receiver_slot;
          step.x20_expr = build_val_expr(site->resume_x20_val, depth + 1u);
          if (!step.x20_expr) return nullptr;
        }
        step.gp_arg_count = site->bridge_gp_prefix;
        step.arg_u32_mask = site->resume_arg_u32_mask;
        if (site->resume_has_x8_offset) {
          step.has_result_offset = true;
          step.result_offset = static_cast<uint32_t>(frame_size + site->resume_x8_offset);
        } else if (site->has_resume_x8) {
          step.x8_u32 = insts[site->resume_x8_val].width == 32u;
          step.x8_expr = build_val_expr(site->resume_x8_val, depth + 1u);
          if (!step.x8_expr) return nullptr;
        }
        step.vec_mask = site->resume_vec_mask;
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(site->resume_vec_mask & (1u << r))) continue;
          step.vec_exprs[r] = build_val_expr(site->resume_vec_vals[r], depth + 1u);
          if (!step.vec_exprs[r]) return nullptr;
        }
        step.extra_gp_mask = site->resume_extra_gp_mask;
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(site->resume_extra_gp_mask & (1u << r))) continue;
          const uint32_t id = site->resume_extra_gp_vals[r];
          if (id >= inst_count || (insts[id].op == OP_CALL_CLOBBER && !is_resolved_clobber(id)))
            return nullptr;
          step.extra_gp_exprs[r] = build_val_expr(id, depth + 1u);
          if (!step.extra_gp_exprs[r]) return nullptr;
        }
        return call;
      }
      if (call->arg_count != site->bridge_gp_prefix) return nullptr;
      step.call = call;
      step.indirect = insts[idx].op == OP_ICALL;
      step.arg_u32_mask = site->resume_arg_u32_mask;
      if (site->indirect_result_unknown) {
        step.has_result_offset = true;
        step.result_offset = static_cast<uint32_t>(frame_size + site->indirect_result_offset);
      } else if (site->resume_has_x8_offset) {
        step.has_result_offset = true;
        step.result_offset = static_cast<uint32_t>(frame_size + site->resume_x8_offset);
      }
      return call;
    }
    if (site && site->frame_step && private_stack_bytes && !display_abi_gaps) {
      hex::StringView direct_callee{};
      if (name_table) {
        const IrCallSymbolEntry* cs = name_table->find_call_by_inst(idx);
        if (cs && cs->name_len > 0u) direct_callee = hex::StringView(cs->name, cs->name_len);
      }
      char fbuf[40];
      if (direct_callee.empty()) {
        const uint32_t fn_len = format_prefixed_hex("sub_", insts[idx].imm, fbuf, sizeof(fbuf));
        direct_callee = hex::StringView(fbuf, fn_len);
      }
      const CType step_ret_ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, true);
      if (!direct_callee.empty()) {
        CExpr* sargs[16]{};
        uint32_t argc = 0u;
        bool ok = true;
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(site->frame_step_gp_mask & (1u << r))) continue;
          const uint32_t vid = site->frame_step_gp_vals[r];
          CExpr* a = (vid < inst_count && !insts[vid].dead) ? build_val_expr(vid, depth + 1u) : nullptr;
          if (!a) { ok = false; break; }
          if (!a->type.ptr_depth && a->type.kind != CTYPE_PTR)
            a = int_register_bits_u64(a, insts[idx].pc, insts[idx].block, vid);
          sargs[argc++] = a;
        }
        for (uint32_t r = 0u; ok && r < 8u; ++r) {
          if (!(site->frame_step_vec_mask & (1u << r))) continue;
          const uint32_t vid = site->frame_step_vec_vals[r];
          CExpr* a = (vid < inst_count && !insts[vid].dead) ? build_val_expr(vid, depth + 1u) : nullptr;
          if (!a) { ok = false; break; }
          sargs[argc++] = a;
        }
        CExpr* x8e = nullptr;
        if (ok && site->frame_step_x8_val != kNoVal) {
          const uint32_t x8id = site->frame_step_x8_val;
          x8e = (x8id < inst_count && !insts[x8id].dead) ? build_val_expr(x8id, depth + 1u) : nullptr;
          if (!x8e) ok = false;
          else if (!x8e->type.ptr_depth && x8e->type.kind != CTYPE_PTR)
            x8e = int_register_bits_u64(x8e, insts[idx].pc, insts[idx].block, x8id);
        }
        if (ok) {
          CExpr* e = builder->make_call(direct_callee, argc ? sargs : nullptr, argc, step_ret_ty,
                                        insts[idx].pc, insts[idx].block);
          e->flags = kCExprFlagFrameStep;
          e->frame_step_gp_mask = site->frame_step_gp_mask;
          e->frame_step_vec_mask = site->frame_step_vec_mask;
          e->rhs = x8e;
          e->outgoing_stack_bytes = frame_size;
          return e;
        }
      }
    }
    const bool stack_unknown = site && (site->unprototyped_stack_args_unknown || site->outgoing_frame_bytes);
    // #10016: STR X19,[SP,#8] before an opaque BL may be a padded
    // argument, even at a known SP. Keep the store AND annotate the call.
    // See test_pr_bbsvd_padded_saved_reg_stack_arg_and_control.
    const bool simd_unknown = (!site || !site->has_arg_proto()) &&
        (insts[idx].call_arg_flags & IR_CALL_ARG_MISSING_WIDE) != 0u;
    const bool result_unknown = site && site->indirect_result_unknown;
    bool narrowed_wide_simd = false;
    CExpr* call = lower_call(idx, depth, site, stack_unknown || simd_unknown || result_unknown,
                             &narrowed_wide_simd);
    auto record_gap = [&](uint8_t flag) {
      if (unknown_arg_count) ++*unknown_arg_count;
      if (call && call->kind == CEXPR_CALL) {
        call->flags |= flag;
        if (display_abi_gaps && annotated_arg_count) count_uncertain_call(annotated_arg_count, insts[idx].pc);
      }
    };
    // #10016 test_unprototyped_indirect_result. Bind the output pointer
    // to X8 without guessing a C struct size or moving the GP prefix.
    // Clang lowers a single swift_indirect_result to X8 on AArch64.
    // Shared buffers use the register bridge instead of a noalias
    // call. A live X0 also needs the bridge, independently of aliasing
    // or use of the vector outputs (test_x8_local_result_binding).
    // #10016, test_x8_capture_direct_predecessor. An ordinary
    // producer uses the same bank and can also prepare a nonlocal X8.
    const bool capture = site && site->capture_call_outputs && !display_abi_gaps;
    using CapturedX8 = SsaCallSite::CapturedX8;
    const bool bridge = site && (capture || site->vector_bank_inout || (value_uses && value_uses[idx]));
    // #10016, test_bridge_pointer_result. LDUR X8,[X0,#-8] after
    // BL (1516) consumes a data pointer. The assembly helper returns
    // the full X0 as uint64_t, independently of any X8 result buffer.
    // Never apply that interpretation to a multi-register or FP return.
    const bool pointer_result = bridge && value_uses && value_uses[idx] && call &&
        insts[idx].reg_class == REG_CLASS_GP && insts[idx].width == 64u &&
        (!call_ret_plans || call_ret_plans->get(idx).kind == kRetPlanNone) &&
        (call->type.kind == CTYPE_PTR ||
         (call->type.ptr_depth && call->type.kind != CTYPE_UNKNOWN &&
          call->type.kind != CTYPE_ARRAY && call->type.kind != CTYPE_FUNC_PTR));
    const bool transfer_stack = capture && stack_unknown && private_stack_bytes &&
        site->outgoing_frame_bytes == frame_size && frame_size >= 32u && !(frame_size % 16u);
    // #10016, test_stack_gp_results. After BL, ADD X0,X0,X1
    // consumes two distinct register values. The stack helper snapshots
    // X0..X7 before returning control to C. No C aggregate is
    // returned by the target or assumed to arrive through X8.
    // #10016, test_stack_gp_source_lanes. MOV W1,W2 can use
    // only X2 after BL. An unused X0 does not make the tuple void.
    const bool gp_plan = call_ret_plans && call_ret_plans->get(idx).kind == kRetPlanGpMulti;
    const bool gp_tuple = gp_plan && (transfer_stack || (capture && direct_gp_results(idx, *site))) &&
        call && call->type.equals(call_ret_plans->get(idx).call_ret_type);
    if ((result_unknown || capture) && !display_abi_gaps && (!stack_unknown || transfer_stack) && !simd_unknown &&
        (capture || site->indirect_result_offset < 0) && frame_size &&
        (!capture || site->captured_x8 != CapturedX8::Unresolved) &&
        // #10016 / 4935504272, test_bridge_pointer_result. Only the
        // stack bridge restores X20 before BLR. Even the first direct
        // call can read Swift self instead of the helper descriptor.
        (!bridge || (site->pass_entry_vectors && (!swift_abi || transfer_stack))) &&
        (0ULL - static_cast<uint64_t>(site->indirect_result_offset)) <= frame_size &&
        value_uses && (!gp_plan || gp_tuple) && (!value_uses[idx] || pointer_result || gp_tuple || (call &&
            !call->type.ptr_depth && (call->type.kind == CTYPE_INT || call->type.kind == CTYPE_UINT) &&
            call->type.width_bits <= 64u)) && !(self_addr_known && insts[idx].op == OP_CALL && insts[idx].imm == self_addr) &&
        call && call->kind == CEXPR_CALL && !call->call_sig && !call->flags &&
        // #10016 (test_aapcs64_x8_icall_distinct_target_and_sret): allow bridged
        // AAPCS64 OP_ICALL with local X8 indirect result (bridge && result_unknown)
        // to emit hex_call_x8_gp* with target in call->lhs and X8 in the context struct.
        (call->lhs ? ((capture || (bridge && result_unknown)) && insts[idx].op == OP_ICALL) : !call->text.empty()) &&
        call->arg_count <= 8u) {
      const auto& ins = insts[idx];
      CExpr* args[11]{};
      CType params[11]{};
      const bool bind_x8 = !capture || site->sret_value_id != kNoVal || site->indirect_result_offset < 0;
      const uint32_t first = bind_x8 ? 1u : 0u;
      if (bind_x8) {
        params[0] = CType::ptr_to(CType::void_t());
        const auto id = site->sret_value_id;
        if (!capture || site->indirect_result_offset < 0) {
          args[0] = build_sp_const_expr(site->indirect_result_offset, ins.pc, ins.block);
        } else if (id < inst_count && !insts[id].dead && insts[id].reg_class == REG_CLASS_GP) {
          // #10016 / 4928805205. Preserve the exact register bits
          // for a prepared nonlocal X8, including a zero-extended W8.
          auto* addr = build_val_expr(id, depth + 1u);
          if (addr && !addr->type.ptr_depth && addr->type.kind != CTYPE_PTR)
            addr = int_register_bits_u64(addr, ins.pc, ins.block, id);
          if (addr) args[0] = required_cast(params[0], addr, ins.pc, ins.block);
        }
      }
      bool complete = (!bind_x8 || args[0]) &&
          (!site->has_q0_expression() || (bridge && call->third)) &&
          (!capture || call->arg_count == (site->forward_entry_gp_tail ? 8u : site->bridge_gp_prefix));
      for (uint32_t a = 0u; a < call->arg_count; ++a) {
        CExpr* arg = call->args[a];
        if (!arg || (!arg->type.ptr_depth && arg->type.kind != CTYPE_PTR &&
            !((arg->type.kind == CTYPE_INT || arg->type.kind == CTYPE_UINT) &&
              arg->type.width_bits <= 64u))) {
          complete = false;
          break;
        }
        // #10016, test_x8_gp_register_bits. LDRSB W1 and LDRSB X1
        // both lower to int8_t. Only the W write clears bits 63..32.
        if (!arg->type.ptr_depth && arg->type.kind != CTYPE_PTR) {
          const uint32_t fallback[] = {ins.src0, ins.src1, ins.src2};
          // BLR keeps its target in src0, before the inline GP arguments.
          const uint32_t slot = a + (ins.op == OP_ICALL ? 1u : 0u);
          const uint32_t id = a < ins.call_arg_cnt && call_args && ins.call_arg_off <= call_arg_count &&
              a < call_arg_count - ins.call_arg_off ? call_args[ins.call_arg_off + a] :
              (slot < 3u && fallback[slot] < inst_count ? fallback[slot] :
              (transfer_stack && a < 8u ? site->arg_value_ids[a] : kNoVal));
          if (id >= inst_count) { complete = false; break; }
          arg = int_register_bits_u64(arg, ins.pc, ins.block, id);
          if (!arg) return nullptr;
        }
        args[a + first] = arg;
        params[a + first] = arg->type;
      }
      uint32_t stack_gp_sources = 0u;
      if (complete && transfer_stack) {
        // #10016, test_stack_gp_source_lanes. MOV X1,X2 followed
        // by MOV X2,X7 still needs the producer's original X2.
        // Keep the saved bank immutable while selecting arguments.
        for (uint32_t r = call->arg_count; r < 8u; ++r) {
          const auto id = site->arg_value_ids[r];
          if (id >= inst_count) { complete = false; break; }
          const auto& v = insts[id];
          if (v.op != OP_CALL_CLOBBER || v.imm == r) continue;
          // PR #10016 (Round 4 Agent B): Also reject lane remapping when
          // bridge_gp_override_mask is set so pre-call hex_gp[r] overrides
          // cannot clobber a remapped source lane.
          if (v.subop != CLOBBER_FULL || v.reg_class != REG_CLASS_GP || v.width != 64u ||
              !v.imm || v.imm >= 8u || v.src0 >= id || site->restore_entry_gp ||
              site->bridge_gp_override_mask) { complete = false; break; }
          stack_gp_sources |= static_cast<uint32_t>(v.imm) << (4u * r);
        }
      }
      CBridgeOverrideNode* ov_node = nullptr;
      if (complete && bridge && site->bridge_overrides && (site->bridge_vec_mask || site->bridge_gp_override_mask)) {
        ov_node = builder->alloc_zero<CBridgeOverrideNode>(1u);
        if (!ov_node) {
          complete = false;
        } else {
          const auto vector = CType::custom(hex::StringView("hex_vec128_t"), 128u);
          for (uint32_t r = 0u; r < 8u && complete; ++r) {
            if (!(site->bridge_vec_mask & (1u << r))) continue;
            const uint32_t vid = site->bridge_overrides->vec_vals[r];
            if (vid >= inst_count || insts[vid].dead) { complete = false; break; }
            CExpr* val = build_val_expr(vid, depth + 1u);
            if (!val) { complete = false; break; }
            if (val->type.equals(vector)) {
              // already hex_vec128_t
            } else if (val->type.equals(CType::u(128u)) || val->type.equals(CType::i(128u))) {
              val = builder->make_bit_cast(vector, val, ins.pc, ins.block);
            } else if (val->type.equals(CType::f(32u)) || val->type.equals(CType::f(64u))) {
              const bool f32 = val->type.equals(CType::f(32u));
              if (val->kind == CEXPR_CONST_FLOAT && (!f32 || val->int_val <= UINT32_MAX)) {
                val = builder->make_const_int(val->int_val, CType::u(f32 ? 32u : 64u), false, true, ins.pc, ins.block);
              } else {
                val = builder->make_bit_cast(CType::u(f32 ? 32u : 64u), val, ins.pc, ins.block);
              }
              if (val) val = builder->make_cast(CType::u(128u), val, ins.pc, ins.block);
              if (val) val = builder->make_bit_cast(vector, val, ins.pc, ins.block);
            } else if (!val->type.ptr_depth &&
                       (val->type.kind == CTYPE_INT || val->type.kind == CTYPE_UINT) &&
                       (val->type.width_bits == 32u || val->type.width_bits == 64u)) {
              val = builder->make_cast(CType::u(val->type.width_bits), val, ins.pc, ins.block);
              if (val) val = builder->make_cast(CType::u(128u), val, ins.pc, ins.block);
              if (val) val = builder->make_bit_cast(vector, val, ins.pc, ins.block);
            } else {
              complete = false;
              break;
            }
            if (!val || !val->type.equals(vector)) { complete = false; break; }
            ov_node->vec_mask |= static_cast<uint8_t>(1u << r);
            ov_node->vec_exprs[r] = val;
          }
          for (uint32_t r = call->arg_count; r < 8u && complete; ++r) {
            if (!(site->bridge_gp_override_mask & (1u << r))) continue;
            const uint32_t gid = site->bridge_overrides->gp_vals[r];
            if (gid >= inst_count || insts[gid].dead) { complete = false; break; }
            CExpr* gval = nullptr;
            {
              gval = build_val_expr(gid, depth + 1u);
              if (!gval) { complete = false; break; }
              if (gval->type.ptr_depth || gval->type.kind == CTYPE_PTR) {
                gval = required_cast(CType::u(64u), gval, ins.pc, ins.block);
              } else if ((gval->type.kind == CTYPE_INT || gval->type.kind == CTYPE_UINT) &&
                         gval->type.width_bits <= 64u) {
                gval = int_register_bits_u64(gval, ins.pc, ins.block, gid);
              } else {
                complete = false;
                break;
              }
            }
            if (!gval) { complete = false; break; }
            ov_node->gp_mask |= static_cast<uint8_t>(1u << r);
            ov_node->gp_exprs[r] = gval;
          }
        }
      }
      if (complete) {
        uint32_t n = call->arg_count + first;
        // #10016, test_x8_local_result_binding. An untouched D0 can
        // be forwarded to BL. With -ftrivial-auto-var-init=zero Clang
        // otherwise overwrites it while initializing the X8 buffer.
        // Two homogeneous groups of four Q registers preserve all
        // unknown lanes without guessing scalar widths or consuming GP
        // slots. Existing scalar views are extracted from these groups.
        const bool forward = site->pass_entry_vectors;
        if (forward) {
          uint16_t bit = 0u;
          const CType group = ret_struct_ctype(kRetPlanHvaV128, 4u, &bit);
          for (const auto& name : entry_vectors) {
            args[n] = builder->make_var(name, group, ins.pc, ins.block);
            params[n++] = group;
          }
        }
        // A shared output buffer does not preclude an X0 status.
        // The bridge leaves X0 intact while saving the vector results.
        const CType result = pointer_result ? CType::u(64u) :
                             (gp_tuple || value_uses[idx]) ? call->type : CType::void_t();
        CExpr* bound = call->lhs
            ? builder->make_indirect_call(call->lhs, args, n, result, ins.pc, ins.block)
            : builder->make_call(call->text, args, n, result, ins.pc, ins.block);
        if (bound) {
          const uint8_t gp_results = gp_tuple ? call_ret_plans->get(idx).piece_count : 0u;
          bound->call_sig = builder->make_func_sig(bind_x8 ? CType::void_t() : result, params, n,
                                                   false, bind_x8, bridge, gp_results);
          if (bound->call_sig) {
            if (transfer_stack) {
              bound->outgoing_stack_bytes = private_stack_bytes;
              bound->stack_gp_sources = stack_gp_sources;
              if (stack_receiver != kNoVal) {
                bound->rhs = build_val_expr(stack_receiver, depth + 1u);
                if (!bound->rhs || bound->rhs->kind != CEXPR_VAR) return nullptr;
                const auto& ty = bound->rhs->type;
                if (!ty.ptr_depth && ty.kind != CTYPE_PTR &&
                    (ty.width_bits != 64u || (ty.kind != CTYPE_INT && ty.kind != CTYPE_UINT))) return nullptr;
              }
            }
            // #10016, test_mixed_x8_stack_target. An earlier BL may
            // forward X8 even if only its consumer transfers the stack.
            const bool pass_entry_x8 = capture && site->forwards_entry_x8;
            if (pass_entry_x8) bound->flags |= kCExprFlagEntryX8;
            // #10016, test_forward_captured_x8. Pass the saved raw
            // register without inferring a swift_indirect_result
            // declaration for the consumer (1063, 2379, 2617).
            if (capture && site->captured_x8 != CapturedX8::None) {
              bound->flags |= kCExprFlagCapturedX8;
              bound->captured_x8_lane = site->captured_x8_lane;
              // #10016 / 4937271996, test_opaque_stack_chain.
              // A direct-only chain has no BLR to request the ninth
              // lane on its behalf. Save it at the producer as well.
              forward_captured_x8 = true;
              needs_gp_bank = true;
            }
            // #10016, test_stack_entry_x8_local_view. After STR X1,[X8]
            // and MOV X8,X0 the stack stub still saves the original X8
            // for the store, but BL must receive X0.
            entry_stub_saves_x8 |= transfer_stack || pass_entry_x8;
            forward_entry_vectors |= forward;
            if (gp_tuple) needs_gp_bank = true;
            if (site->q0_input == SsaCallSite::Q0Input::Zero) bound->flags |= kCExprFlagZeroQ0;
            if (site->has_q0_expression()) bound->third = call->third;
            if (ov_node && (ov_node->vec_mask || ov_node->gp_mask)) {
              ov_node->call = bound;
              ov_node->next = bridge_overrides;
              bridge_overrides = ov_node;
              if (ov_node->gp_mask) needs_gp_bank = true;
            }
            if (bridge && call->arg_count < 8u) {
              needs_gp_bank = true;
              // #10016, test_stack_entry_join. A mixed path can
              // feed another direct call (2711). Keep its post-call
              // X8 alongside the GP lanes seeded at entry.
              // #10016, test_terminal_frame_bank_join. A terminal frame
              // supplies its own X8. Only the eight GP lanes need seeding.
              if (capture && site->bridge_gp_inputs && !site->frame_gp_mask) forward_captured_x8 = true;
              bridge_gp_inputs |= site->bridge_gp_inputs;
              seed_gp_inputs |= site->bridge_gp_inputs & ~site->restore_entry_gp;
              bound->restore_entry_gp = site->restore_entry_gp;
            }
            // #10016, test_register_fp_result (3594). Sequence the
            // call before reading the saved S0/D0. A numeric conversion
            // would lose signed zero and the NaN payload.
            if (capture && register_fp_result(idx, *site)) {
              const auto& plan = call_ret_plans->get(idx);
              auto* lane = builder->make_field(args[first + call->arg_count], hex::StringView("v0"), false,
                  CType::custom(hex::StringView("hex_vec128_t"), 128u), ins.pc, ins.block);
              auto* bits = builder->make_bit_cast(CType::u(128u), lane, ins.pc, ins.block);
              auto* low = required_cast(CType::u(plan.elem_bits), bits, ins.pc, ins.block);
              auto* fp = builder->make_bit_cast(plan.elem_type, low, ins.pc, ins.block);
              return builder->make_binary(CBIN_COMMA, bound, fp, plan.elem_type, ins.pc, ins.block);
            }
            return pointer_result ? required_cast(call->type, bound, ins.pc, ins.block) : bound;
          }
        }
      }
    }
    if (capture && unhandled_op_count) ++*unhandled_op_count;
    if (result_unknown) record_gap(kCExprFlagUnknownIndirectResult);
    if (stack_unknown) record_gap(kCExprFlagUnknownStackArgs);
    // #10016 (test_display_narrowed_unprototyped_wide_simd_arg): also annotate
    // unprototyped calls whose 128-bit vector arg narrowed during C lowering.
    // REG-CALLEE-READS: V0-V7 that the callee provably ignores are not arguments.
    if ((simd_unknown || narrowed_wide_simd) && !(site && site->callee_unread_vec))
      record_gap(kCExprFlagUnknownSimdArg);
    return call;
  }

  // An argument that exists, but whose value nothing in the function proves.
  CExpr* unknown_gp_operand(const IrInst& ins) const {
    unknown_gp_arg = true;
    if (unknown_arg_count) ++*unknown_arg_count;
    if (annotated_arg_count) count_uncertain_call(annotated_arg_count, ins.pc);
    return builder->make_var(hex::StringView("__unknown_gp"), CType::u(64u), ins.pc, ins.block);
  }

  CExpr* lower_call(uint32_t idx, uint32_t depth, const SsaCallSite* site,
                    bool objc_args_unknown,
                    bool* out_narrowed_wide_simd = nullptr) const {
    const IrInst& ins = insts[idx];
    // REG-MACHO-GOT-CHKSTK-BLR (arm64-args/06):
    // Verified non-weak __DATA_CONST.__got chained bind to libSystem's
    // ___chkstk_darwin. It reads only X9 (probe size), returns void, and
    // preserves X0..X15, X19..X28, V0..V31, and SP.
    if (display_abi_gaps && ins.op == OP_ICALL && ins.subop == BLR_CHKSTK_DARWIN &&
        ins.src0 != kNoVal && ins.src0 < inst_count) {
      CExpr* arg = build_val_expr(ins.src0, depth + 1u);
      return builder->make_call(hex::StringView("___chkstk_darwin"), &arg, 1u,
                                CType::void_t(), ins.pc, ins.block);
    }
    if (display_abi_gaps && ins.op == OP_ICALL && ins.subop == BLR_TLV_BOOTSTRAP &&
        ins.src0 != kNoVal && ins.src0 < inst_count) {
      CExpr* arg = build_val_expr(ins.src0, depth + 1u);
      return builder->make_call(hex::StringView("__tlv_get_addr"), &arg, 1u,
                                CType::ptr_to(CType::void_t()), ins.pc, ins.block);
    }
    // Swift 5+ Value Witness Table indirect call (verified self == xMeta):
    // lower to a clean typed vwt_<name>(...) call with no unresolved stack args.
    if (display_abi_gaps && ins.op == OP_ICALL && ins.subop == BLR_SWIFT_VWT) {
      const char* vwt_name = nullptr;
      uint32_t vwt_argc = 0u;
      bool vwt_void = false;
      bool vwt_ret_u32 = false;
      switch (ins.imm) {
        case 0x00ULL: vwt_name = "vwt_initializeBufferWithCopyOfBuffer"; vwt_argc = 3u; break;
        case 0x08ULL: vwt_name = "vwt_destroy"; vwt_argc = 2u; vwt_void = true; break;
        case 0x10ULL: vwt_name = "vwt_initializeWithCopy"; vwt_argc = 3u; break;
        case 0x18ULL: vwt_name = "vwt_assignWithCopy"; vwt_argc = 3u; break;
        case 0x20ULL: vwt_name = "vwt_initializeWithTake"; vwt_argc = 3u; break;
        case 0x28ULL: vwt_name = "vwt_assignWithTake"; vwt_argc = 3u; break;
        case 0x30ULL: vwt_name = "vwt_getEnumTagSinglePayload"; vwt_argc = 3u; vwt_ret_u32 = true; break;
        case 0x38ULL: vwt_name = "vwt_storeEnumTagSinglePayload"; vwt_argc = 4u; vwt_void = true; break;
        case 0x68ULL: vwt_name = "vwt_destructiveInjectEnumTag"; vwt_argc = 3u; vwt_void = true; break;
        default: break;
      }
      if (vwt_name != nullptr && vwt_argc > 0u) {
        CExpr* vargs[4] = {nullptr, nullptr, nullptr, nullptr};
        uint32_t acnt = 0u;
        const bool have_call_args =
            call_args != nullptr && ins.call_arg_cnt == vwt_argc &&
            ins.call_arg_off <= call_arg_count &&
            ins.call_arg_cnt <= call_arg_count - ins.call_arg_off;
        for (uint32_t a = 0u; a < vwt_argc; ++a) {
          uint32_t vid = kNoVal;
          if (have_call_args) {
            vid = call_args[ins.call_arg_off + a];
          } else if (a == 0u) {
            vid = ins.src0;
          } else if (a == 1u) {
            vid = ins.src1;
          } else if (a == 2u) {
            vid = ins.src2;
          }
          if (vid == kNoVal || vid >= inst_count) {
            acnt = 0u;
            break;
          }
          vargs[acnt++] = build_val_expr(vid, depth + 1u);
        }
        if (acnt == vwt_argc) {
          const CType vret = vwt_void
              ? CType::void_t()
              : (vwt_ret_u32 ? CType::u(32u) : CType::ptr_to(CType::void_t()));
          return builder->make_call(hex::StringView(vwt_name), vargs, acnt,
                                    vret, ins.pc, ins.block);
        }
      }
    }
    const bool self_call = self_addr_known &&
        (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) &&
        ins.imm == self_addr;
    CType ret_ty = self_call ? self_ret_type :
        (call_ret_plans && call_ret_plans->get(idx).kind != kRetPlanNone
             ? call_ret_plans->get(idx).call_ret_type
             : resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, true));
    // REG-MACHO-VOID-EXIT (test_verified_void_exits, idx 3220): a TBZ
    // skips BL __ZdlPv and carries a pointer in X0 to the join. That
    // inferred pointer cannot override the verified void declaration.
    // REG-MACHO-VOID-SIBLING (test_verified_void_sibling): a sibling
    // B ___cxa_guard_release still has the declared void result when
    // another exit returns X0. Do not substitute the wrapper's type.
    const bool verified_void = !self_call && verified_void_library_call(site) &&
        (ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u));
    if (verified_void) ret_ty = CType::void_t();
    // A direct-tail return-only declaration supplies neither arguments
    // nor a local SSA result.
    const bool declared_return_only_tail =
        !self_call && ins.op == OP_TAILCALL && ins.subop == 0u &&
        site && !site->has_proto && site->ret_declared;
    if (declared_return_only_tail) {
      using Kind = hex::decomp::ir::CallReturnKind;
      const auto& r = site->abi.ret;
      const auto bits = static_cast<uint8_t>(r.bits);
      if (r.kind == Kind::VOID) ret_ty = CType::void_t();
      if (r.kind == Kind::FP_SCALAR) ret_ty = CType::f(bits);
      if (r.kind == Kind::GPR1) ret_ty = r.is_signed ? CType::i(bits) : CType::u(bits);
    }
    const LoweredCallInfo* lc = find_lowered_call(idx);
    // Do not emit fixed-arity ObjC sugar when arguments are unresolved;
    // fall through to the normal call path so guessed_call_count and
    // HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS are recorded.
    // #10217 (test_objc_dispatch_display_native::selrefs): X1 loaded
    // from a mutable slot may differ from its initial spelling. Use the
    // ordinary ABI call in C mode so the runtime operand survives.
    if (!self_call && lc && lc->selector_resolved != 0u &&
        !(objc_c_syntax && lc->initial_selector) &&
        (lc->kind == CALL_KIND_OBJC_MSG_SEND ||
         lc->kind == CALL_KIND_OBJC_MSG_SEND_SUPER ||
         lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB) &&
        !objc_args_unknown) {
      auto unknown_objc_call = [&]() -> CExpr* {
        // #10212 (test_objc_dispatch_display_native): optional slot
        // metadata must not reject a usable native call. Retry once with
        // ordinary lowering, keeping the original ABI diagnostics.
        if (lc->initial_selector)
          return lower_call(idx, depth, site, true, out_narrowed_wide_simd);
        if (display_abi_gaps && lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB &&
            (!site || !site->has_arg_proto()) && lc->expected_arg_count == 1u &&
            lc->msg_args[0] == kNoVal && ins.call_arg_cnt <= 2u) {
          // #10212 (fp_receiver): a lone D0 is not the receiver. Retry
          // only with the original X0 and, if present, its FP candidate.
          const auto off = ins.call_arg_off;
          if (!ins.call_arg_cnt)
            return lower_call(idx, depth, site, true, out_narrowed_wide_simd);
          if (call_args && off <= call_arg_count && ins.call_arg_cnt <= call_arg_count - off &&
              lc->receiver_val < inst_count && follow_copies(insts, inst_count, call_args[off]) ==
                  follow_copies(insts, inst_count, lc->receiver_val) &&
              (ins.call_arg_cnt == 1u || (call_args[off + 1u] < inst_count &&
                 insts[call_args[off + 1u]].reg_class == REG_CLASS_VEC)))
            return lower_call(idx, depth, site, true, out_narrowed_wide_simd);
        }
        if (sole_renderer && lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB && (!site || !site->has_arg_proto())) {
          // #10212 (fp_receiver): a lone D0 is not the receiver. Retry
          // only with the original X0 in front of the other candidates.
          // REG-GUESSED-PROTO-RETRY (contradicted_guesses): setX:y:z: with
          // D0 and D1 is shown as the plain call with the registers that
          // were written. One missing operand no longer rejects every other
          // line of the function, but it stays visible.
          const auto off = ins.call_arg_off;
          if (!ins.call_arg_cnt ||
              (call_args && off <= call_arg_count && ins.call_arg_cnt <= call_arg_count - off &&
               lc->receiver_val < inst_count && follow_copies(insts, inst_count, call_args[off]) ==
                   follow_copies(insts, inst_count, lc->receiver_val))) {
            uint32_t gp = 0u;
            while (gp < ins.call_arg_cnt && call_args[off + gp] < inst_count &&
                   insts[call_args[off + gp]].reg_class != REG_CLASS_VEC) ++gp;
            const uint32_t implicit = gp > 1u ? 2u : 1u;  // X0, and X1 when a later register shows it.
            CExpr* call = lower_call(idx, depth, site, true, out_narrowed_wide_simd);
            if (!ins.call_arg_cnt || !call || call->kind != CEXPR_CALL || call->arg_count < implicit ||
                call->arg_count - implicit >= lc->expected_arg_count || lc->expected_arg_count > kMaxObjcMsgArgs)
              return call;
            const uint32_t total = implicit + lc->expected_arg_count;
            auto** args = builder->alloc_zero<CExpr*>(total);
            if (!args) return nullptr;
            for (uint32_t a = 0u; a < total; ++a)
              args[a] = a < call->arg_count ? call->args[a] : unknown_gp_operand(ins);
            call->args = args;
            call->arg_count = total;
            return call;
          }
        }
        if (unknown_arg_count) ++*unknown_arg_count;
        return builder->make_var(hex::StringView("?", 1u), ret_ty, ins.pc, ins.block);
      };
      // The selector proves a name and arity, not missing operand values,
      // hidden result storage, or the layout of an unmodeled ABI.
      if (lc->is_stret || lc->msg_arg_count != lc->expected_arg_count ||
          lc->expected_arg_count > kMaxObjcMsgArgs) {
        return unknown_objc_call();
      }
      // #9993 review 4988629040: _objc_msgSend$foo can declare a
      // struct result without declaring its inputs. Both renderers return
      // before the ordinary call checks. See test_gp_return_only_unplanned_aggregate.
      if (site && site->has_proto) {
        using Ret = hex::decomp::ir::CallReturnKind;
        const auto ret_kind = site->abi.ret.kind;
        if (site->abi.uses_x8_sret || site->abi.ret.is_aggregate ||
            (ret_kind != Ret::VOID && ret_kind != Ret::GPR1 && ret_kind != Ret::FP_SCALAR)) {
          return unknown_objc_call();
        }
      }
      const bool has_objc_args = site && site->has_arg_proto();
      if (site && (site->variadic_order_unknown || site->variadic_extent_unknown ||
                   site->variadic_arg_count != 0u ||
                   (has_objc_args && (site->partial || site->abi.stack_arg_bytes != 0u ||
                                      site->abi.fp_arg_mask != 0u)))) {
        return unknown_objc_call();
      }
      // REG-OBJC-STACK-VECTOR (contradicted_guesses): even MOVI V0,
      // STR Q0 to the frame leaves Q0 live. Without an argument prototype,
      // a competing X2 cannot prove that a non-nullary selector takes GP.
      const bool display_stub = sole_renderer && lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB && !has_objc_args;
      uint32_t gp_candidates = ins.call_arg_cnt;
      bool open_operands = false;       // simd_float4 in Q0: X2 may be stale.
      bool only_gp_candidates = false;  // Nothing written: a forwarded D0 is as likely as X2.
      if (display_stub && call_args && ins.call_arg_off <= call_arg_count &&
          ins.call_arg_cnt <= call_arg_count - ins.call_arg_off) {
        uint32_t gp = 0u, scalar_fp = 0u;
        for (uint32_t a = 0u; a < ins.call_arg_cnt; ++a) {
          const uint32_t id = follow_copies(insts, inst_count, call_args[ins.call_arg_off + a]);
          if (id >= inst_count || insts[id].reg_class != REG_CLASS_VEC) ++gp;
          else if (!(vec128_wide && vec128_wide[id] != 0u) && insts[id].width != 128u) ++scalar_fp;
          else open_operands = true;
        }
        if (!scalar_fp || lc->expected_arg_count == 0u) {
          gp_candidates = gp;
          only_gp_candidates = ins.call_arg_cnt != 0u;
        }
      }
      // #10201, test_selector_dispatch_does_not_share_return_bank: a selector
      // without a colon has no explicit arguments. Display the validated
      // receiver and retain the guessed-call diagnostic below.
      const bool display_nullary_stub = display_abi_gaps &&
          lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB && lc->expected_arg_count == 0u;
      const bool only_gp = display_stub && gp_candidates != ins.call_arg_cnt;
      if (!has_objc_args &&
          ((!only_gp && (ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u) ||
           (!display_nullary_stub && gp_candidates > 2u + lc->expected_arg_count))) {
        // Extra or wide speculative register pieces are not a proven
        // non-variadic Objective-C signature.
        return unknown_objc_call();
      }
      if (has_objc_args) {
        using Kind = hex::decomp::ir::CallArgBindingKind;
        if (site->arg_count != 2u + lc->expected_arg_count) return unknown_objc_call();
        for (uint32_t a = 0u; a < site->arg_count; ++a) {
          const auto& b = site->abi.args[a];
          if (b.kind != Kind::REG || b.reg_count != 1u || b.regs[0].bank != hex::abi::RegBank::GP ||
              b.regs[0].index != a || b.is_hfa || b.is_hva || b.is_aggregate ||
              b.is_variadic_anonymous) {
            return unknown_objc_call();
          }
        }
      }
      uint32_t vals[1u + kMaxObjcMsgArgs] = {lc->receiver_val};
      for (uint32_t a = 0u; a < lc->msg_arg_count; ++a) vals[1u + a] = lc->msg_args[a];
      CExpr* operands[1u + kMaxObjcMsgArgs] = {};
      const uint32_t operand_count = 1u + lc->msg_arg_count;
      for (uint32_t a = 0u; a < operand_count; ++a) {
        const uint32_t val = follow_copies(insts, inst_count, vals[a]);
        if (a != 0u && open_operands) {
          operands[a] = unknown_gp_operand(ins);
          continue;
        }
        // Without an FP candidate the missing operand is certainly a GP one.
        const bool may_be_unknown = a != 0u && only_gp_candidates;
        if (val >= inst_count || insts[val].dead || (insts[val].op == OP_CALL_CLOBBER && !is_resolved_clobber(val))) {
          if (!may_be_unknown) return unknown_objc_call();
          operands[a] = unknown_gp_operand(ins);
          continue;
        }
        const uint32_t r = a == 0u ? 0u : a + 1u;  // Skip the selector register.
        if (has_objc_args && follow_copies(insts, inst_count, site->arg_value_ids[r]) != val) {
          return unknown_objc_call();
        }
        // The candidates can start with that leftover Q0 when X0 is still the
        // caller's own argument. X0 at the call is the receiver either way.
        if (!has_objc_args && call_args && gp_candidates != 0u) {
          if (r >= gp_candidates || ins.call_arg_off > call_arg_count ||
              ins.call_arg_cnt > call_arg_count - ins.call_arg_off ||
              follow_copies(insts, inst_count, call_args[ins.call_arg_off + r]) != val) {
            return unknown_objc_call();
          }
        }
        operands[a] = build_val_expr(val, depth + 1u);
        if (!operands[a]) return unknown_objc_call();
      }
      // Untyped selectors reveal arity, never the register bank or the
      // complete source signature. Keep diagnostic GP operands, but never
      // publish them as a complete declaration. Display-only super and
      // string-selector projections likewise don't prove an executable call.
      // Caller-inferred ABI metadata can retain candidate inputs but cannot
      // establish a selector's signature (same rule as sibling-return ABI).
      constexpr uint8_t kCallerInferred = 2u;
      const auto* context_proto = has_objc_args && user_ctx
          ? user_ctx->lookup_call_proto(site->target) : nullptr;
      const bool inferred_objc_proto = context_proto && (context_proto->proto_flags & kCallerInferred) != 0u;
      if ((!has_objc_args || inferred_objc_proto || lc->is_super || objc_c_syntax) && guessed_call_count) {
        count_uncertain_call(guessed_call_count, ins.pc);
      }
      if (!objc_c_syntax && !display_abi_gaps) {
        CExpr* rendered = format_objc_message_expr(*builder, *lc, operands, operand_count, ret_ty, ins);
        return rendered ? rendered : unknown_objc_call();
      }
      const char* callee = (lc->kind == CALL_KIND_OBJC_MSG_SEND_SUPER)
                               ? (lc->is_super2 ? "objc_msgSendSuper2" : "objc_msgSendSuper")
                               : "objc_msgSend";
      CExpr* arg_buf[2u + kMaxObjcMsgArgs];
      arg_buf[0] = operands[0];
      arg_buf[1] = builder->make_const_str(hex::StringView(lc->selector, lc->selector_len), ins.pc, ins.block);
      for (uint32_t a = 0u; a < lc->msg_arg_count; ++a) arg_buf[2u + a] = operands[1u + a];
      auto* call = builder->make_call(hex::StringView(callee, cstr_len_bounded(callee, 32u)),
                                      arg_buf, operand_count + 1u, ret_ty, ins.pc, ins.block);
      if (!objc_c_syntax && call) {
        auto* pending = builder->alloc_zero<DisplayMessage>(1u);
        if (!pending) return nullptr;
        *pending = {call, lc, &ins, nullptr};
        if (message_tail) message_tail->next = pending;
        else messages = pending;
        message_tail = pending;
      }
      return call;
    }

    // The enclosing function fixes the register order of a recursive call.
    uint32_t self_gp = 0u, self_fp = 0u;
    if (self_call && name_table && self_fp_widths) {
      for (uint32_t k = 0u; k < name_table->var_count; ++k) {
        const IrVarNameEntry& v = name_table->vars[k];
        if (v.kind != IR_VAR_PARAM) continue;
        if (v.slot <= kSlotX0 + 7u) {
          const uint32_t n = v.slot - kSlotX0 + 1u;
          if (n > self_gp) self_gp = n;
        } else if (v.slot >= kSlotV0 && v.slot <= kSlotV0 + 7u) {
          const uint32_t n = v.slot - kSlotV0 + 1u;
          if (n > self_fp) self_fp = n;
        }
      }
    }

    // Collect arguments for normal / indirect calls.
    constexpr uint32_t kMaxCArgBuf = hex::abi::kMaxClassifierArgs * hex::abi::kMaxClassifierPieces;
    CExpr* arg_buf[kMaxCArgBuf];
    // SSA value each argument stands for (kNoVal when synthesized).
    uint32_t arg_src[kMaxCArgBuf];
    for (uint32_t k = 0u; k < kMaxCArgBuf; ++k) arg_src[k] = kNoVal;
    uint32_t argc = 0u;
    // #9993 review 4988092434: struct returns in X0 or X0:X1 need
    // a plan even without an argument list. Otherwise a use of X0 can
    // look scalar. See test_gp_return_only_unplanned_aggregate.
    if (site && site->has_proto) {
      using RetKind = hex::decomp::ir::CallReturnKind;
      // The current synthetic aggregate types and pack calls are diagnostic,
      // not declarations of the callee's real source-language aggregate.
      const bool ret_handled_by_plan =
          (call_ret_plans && call_ret_plans->get(idx).kind != kRetPlanNone);
      const bool sret_lowered =
          (ins.op == OP_CALL || ins.op == OP_ICALL ||
           (ins.op == OP_TAILCALL && site->proven_sret_x8 && display_abi_gaps)) &&
          site->abi.uses_x8_sret && site->sret_value_id != kNoVal &&
          site->sret_value_id < inst_count;
      if (((site->abi.uses_x8_sret || site->abi.ret.kind == RetKind::SRET_X8) && !sret_lowered) ||
          (!ret_handled_by_plan && !(sret_lowered && (site->library_proto || site->proven_sret_x8) && display_abi_gaps) &&
           (site->abi.ret.kind == RetKind::HFA_HVA || site->abi.ret.is_aggregate))) {
        if (unhandled_op_count) ++*unhandled_op_count;
      }
    }
    bool skip_stub_x1 = false;
    if (site && site->has_arg_proto() && user_ctx && display_abi_gaps &&
        site->arg_count >= 3u && !site->is_variadic &&
        !site->proto_inferred && !site->callee_inferred &&
        !site->partial && !site->abi.partial &&
        !site->abi.uses_x8_sret && site->abi.stack_arg_bytes == 0u) {
      const auto* entry = user_ctx->lookup_name_entry(site->target);
      const auto& b1 = site->abi.args[1];
      if (entry && entry->supplies_x1 && !entry->nullary_selector &&
          b1.kind == hex::decomp::ir::CallArgBindingKind::REG &&
          b1.reg_count == 1u &&
          b1.regs[0].bank == hex::abi::RegBank::GP && b1.regs[0].index == 1u &&
          !b1.is_aggregate && !b1.is_variadic_anonymous) {
        skip_stub_x1 = true;
      }
    }
    if (site && site->has_arg_proto()) {
      bool saw_partial = site->variadic_order_unknown || site->variadic_extent_unknown;
      if (saw_partial && unknown_arg_count) ++*unknown_arg_count;
      uint32_t bound_pieces = 0u;
      if (site->abi.uses_x8_sret && site->sret_value_id != kNoVal && site->sret_value_id < inst_count) {
        if ((site->library_proto || site->proven_sret_x8) && display_abi_gaps && argc < kMaxCArgBuf) {
          arg_src[argc] = site->sret_value_id;
          arg_buf[argc++] = build_val_expr(site->sret_value_id, depth + 1u);
        }
        ++bound_pieces;
      }
      const uint32_t max_args = (site->arg_count < hex::abi::kMaxClassifierArgs)
                                    ? site->arg_count
                                    : hex::abi::kMaxClassifierArgs;
      for (uint32_t a = 0u; a < max_args && argc < kMaxCArgBuf; ++a) {
        const auto& b = site->abi.args[a];
        using Kind = hex::decomp::ir::CallArgBindingKind;
        if (b.is_hfa || b.is_hva || b.is_aggregate) {
          // Passing a scalar/pointer or an undefined pack helper in place of
          // a by-value aggregate does not preserve the callee's ABI.
          if (unhandled_op_count) ++*unhandled_op_count;
        }
        const bool is_stack = (b.kind == Kind::STACK || b.kind == Kind::INDIRECT_STACK);
        if (is_stack) {
          if (site->arg_value_ids[a] != kNoVal) ++bound_pieces;
        } else {
          const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                  ? b.reg_count
                                  : hex::abi::kMaxClassifierPieces;
          for (uint32_t p = 0u; p < rc; ++p) {
            if (site->arg_piece_value_ids[a][p] != kNoVal) ++bound_pieces;
          }
        }
        // REG-OBJC-STUB-X1 (non-nullary): the selector stub loads X1 itself
        // before tail-branching to _objc_msgSend. Omit the dead/clobbered X1
        // slot from the plain C call expression so callers do not evaluate a
        // post-call OP_CALL_CLOBBER(X1) and fail validation.
        if (skip_stub_x1 && a == 1u) {
          continue;
        }
        if (is_stack || b.reg_count <= 1u) {
          const uint32_t val_id = site->arg_value_ids[a];
          if ((val_id == kNoVal || val_id >= inst_count) &&
              site->proven_sparse_gp_mask != 0u && !is_stack && b.reg_count == 1u &&
              b.regs[0].bank == hex::abi::RegBank::GP && b.regs[0].index < 8u &&
              ((site->proven_sparse_gp_mask >> b.regs[0].index) & 1u) == 0u) {
            arg_buf[argc++] = builder->make_const_int(0ULL, CType::u(64u), false, false, ins.pc, ins.block);
          } else if (val_id == kNoVal || val_id >= inst_count) {
            arg_buf[argc++] = builder->make_var(hex::StringView("?", 1u), CType::unknown(), ins.pc, ins.block);
            if (unknown_arg_count) ++*unknown_arg_count;
            saw_partial = true;
          } else if (b.reg_count == 1u && b.regs[0].bank == hex::abi::RegBank::FP &&
                     vec128_wide && follow_copies(insts, inst_count, val_id) < inst_count &&
                     vec128_wide[follow_copies(insts, inst_count, val_id)] != 0u) {
            if (b.bits == 32u || b.bits == 64u) {
              arg_buf[argc++] = vec128_extract_scalar_fp(val_id, static_cast<uint8_t>(b.bits), ins.pc, ins.block, depth);
            } else if (b.bits == 128u && !b.is_aggregate && !b.is_hfa && !b.is_hva) {
              // AAPCS64 short vectors occupy V registers, not the GP pair
              // used for unsigned __int128. Preserve the exact payload.
              const CType vector_ty = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
              arg_buf[argc++] = builder->make_bit_cast(
                  vector_ty, vec_u128_operand(val_id, ins.pc, ins.block, depth + 1u), ins.pc, ins.block);
            } else {
              if (unknown_arg_count) ++*unknown_arg_count;
              arg_buf[argc++] = builder->make_var(hex::StringView("?", 1u), CType::unknown(), ins.pc, ins.block);
            }
          } else {
            CExpr* value = build_val_expr(val_id, depth + 1u);
            // #10016, test_leaf_call_evidence: fmov d0,#1; bl add_d0_d1
            // forwards D1 in raw Q storage even without a wide producer.
            // Passing the integer directly selects X0/X1. A typed double is
            // not raw storage (test_variadic_fixed_invalid_fail_closed_and_stdint_ptr_cast).
            if (b.reg_count == 1u && b.regs[0].bank == hex::abi::RegBank::FP &&
                !b.is_aggregate && (b.bits == 32u || b.bits == 64u) &&
                insts[val_id].reg_class == REG_CLASS_VEC && value && !value->type.ptr_depth &&
                value->type.kind == CTYPE_UINT && value->type.width_bits == 128u) {
              const auto bits = static_cast<uint8_t>(b.bits);
              value = builder->make_bit_cast(CType::f(bits),
                  required_cast(CType::u(bits), value, ins.pc, ins.block), ins.pc, ins.block);
            }
            arg_src[argc] = val_id;
            arg_buf[argc++] = value;
          }
        } else if (b.reg_count == 2u && b.bits == 128u && !b.is_aggregate &&
                   b.regs[0].bank == hex::abi::RegBank::GP &&
                   b.regs[1].bank == hex::abi::RegBank::GP) {
          const uint32_t lo_id = site->arg_piece_value_ids[a][0];
          const uint32_t hi_id = site->arg_piece_value_ids[a][1];
          if (lo_id == kNoVal || lo_id >= inst_count || hi_id == kNoVal || hi_id >= inst_count) {
            arg_buf[argc++] = builder->make_var(hex::StringView("?", 1u), CType::unknown(), ins.pc, ins.block);
            if (unknown_arg_count) ++*unknown_arg_count;
            saw_partial = true;
          } else {
            CExpr* lo_u64 = builder->make_cast(CType::u(64u), build_val_expr(lo_id, depth + 1u), ins.pc, ins.block);
            CExpr* hi_u64 = builder->make_cast(CType::u(64u), build_val_expr(hi_id, depth + 1u), ins.pc, ins.block);
            CExpr* hi_u128 = builder->make_cast(CType::u(128u), hi_u64, ins.pc, ins.block);
            CExpr* shl64 = builder->make_binary(
                CBIN_SHL, hi_u128,
                builder->make_const_int(64ULL, CType::u(32u), false, false, ins.pc, ins.block),
                CType::u(128u), ins.pc, ins.block);
            CExpr* combined = builder->make_binary(CBIN_BIT_OR, shl64, lo_u64, CType::u(128u), ins.pc, ins.block);
            arg_buf[argc++] = b.is_signed
                                  ? builder->make_cast(CType::i(128u), combined, ins.pc, ins.block)
                                  : combined;
          }
        } else if (b.is_hfa || b.is_hva || b.is_aggregate) {
          const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                  ? b.reg_count
                                  : hex::abi::kMaxClassifierPieces;
          CExpr* p_exprs[hex::abi::kMaxClassifierPieces];
          for (uint32_t p = 0u; p < rc; ++p) {
            const uint32_t pid = site->arg_piece_value_ids[a][p];
            if (pid == kNoVal || pid >= inst_count) {
              p_exprs[p] = builder->make_var(hex::StringView("?", 1u), CType::unknown(), ins.pc, ins.block);
              if (unknown_arg_count) ++*unknown_arg_count;
              saw_partial = true;
            } else {
              p_exprs[p] = build_val_expr(pid, depth + 1u);
            }
          }
          const char* pack_fn = b.is_hfa ? "__hex_pack_hfa"
                                         : (b.is_hva ? "__hex_pack_hva" : "__hex_pack_struct");
          const CType pack_ty = CType::custom(
              hex::StringView(b.is_hfa ? "hex_hfa_t" : (b.is_hva ? "hex_hva_t" : "hex_pair128_t"),
                              b.is_hfa || b.is_hva ? 9u : 13u),
              b.bits <= 128u ? static_cast<uint8_t>(b.bits) : 128u);
          arg_buf[argc++] = builder->make_call(
              hex::StringView(pack_fn, cstr_len_bounded(pack_fn, 32u)),
              p_exprs, rc, pack_ty, ins.pc, ins.block);
        } else {
          // A multi-piece aggregate is still one source-language argument.
          // Until reconstruction is proven, do not flatten it into separate C arguments.
          arg_buf[argc++] = builder->make_var(hex::StringView("?", 1u), CType::unknown(), ins.pc, ins.block);
          if (unknown_arg_count) ++*unknown_arg_count;
          saw_partial = true;
        }
      }
      if (call_args && ins.call_arg_cnt > bound_pieces &&
          ins.call_arg_off <= call_arg_count &&
          ins.call_arg_cnt <= call_arg_count - ins.call_arg_off) {
        for (uint32_t k = bound_pieces; k < ins.call_arg_cnt && argc < kMaxCArgBuf; ++k) {
          const uint32_t aid = call_args[ins.call_arg_off + k];
          if (aid != kNoVal && aid < inst_count) {
            arg_src[argc] = aid;
            arg_buf[argc++] = build_val_expr(aid, depth + 1u);
          }
        }
      }
      // When a direct self-recursive call has a proven_gp_contract with fewer
      // GP inputs than the enclosing function's emitted GP parameter prefix
      // (trailing unused GP params), pad the provably-unread trailing GP slots
      // with 0 so the C call matches the enclosing signature without retrying.
      if (display_abi_gaps && self_call && site->proven_gp_contract &&
          !site->abi.uses_x8_sret && self_fp == 0u && argc < self_gp && self_gp <= 8u) {
        while (argc < self_gp && argc < kMaxCArgBuf) {
          arg_buf[argc++] = builder->make_const_int(0ULL, CType::u(64u), false, false, ins.pc, ins.block);
        }
      }
      if (saw_partial && partial_call_count) {
        count_uncertain_call(partial_call_count, ins.pc);
      }
      if ((site->proto_inferred || site->callee_inferred) && guessed_call_count) count_uncertain_call(guessed_call_count, ins.pc);
    } else {
      bool counted_guessed = false;
      if ((!site || !site->has_arg_proto() || site->unprototyped_stack_args_unknown) &&
          guessed_call_count) {
        count_uncertain_call(guessed_call_count, ins.pc);
        counted_guessed = true;
      }
      auto guessed_arg = [&](uint32_t id) {
        uint32_t resolved = follow_copies(insts, inst_count, id);
        if (!self_call && resolved < inst_count && insts[resolved].reg_class == REG_CLASS_VEC &&
            vec128_wide && vec128_wide[resolved] != 0u) {
          uint32_t base = resolved;
          for (uint32_t hops = 0u; hops < inst_count && base < inst_count; ++hops) {
            base = follow_copies(insts, inst_count, base);
            if (base >= inst_count || insts[base].op != OP_CALL_CLOBBER ||
                insts[base].subop != CLOBBER_KEEP_LO64 || !keep_lo64_resolved ||
                keep_lo64_resolved[base] == 0u || insts[base].src1 == kNoVal ||
                insts[base].src1 >= inst_count) {
              break;
            }
            base = insts[base].src1;
          }
          // The second condition: REG-GUESSED-Q-JOIN, see proven_guessed_q_arg.
          if (((ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u ||
               (display_abi_gaps && insts[base].op == OP_PHI)) &&
              insts[base].width == 128u) {
            // The argument remains inferred, but its register bank and full
            // payload are proven by the SSA candidate. Preserve the V-register
            // ABI rather than passing unsigned __int128 in an X-register pair.
            const CType vty = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
            return builder->make_bit_cast(vty, vec_u128_operand(id, ins.pc, ins.block, depth + 1u),
                                          ins.pc, ins.block);
          }
          if (insts[base].op == OP_NEON_INTRINSIC &&
              is_lowered_neon_value_subop(insts[base].subop) &&
              insts[base].width > 0u && insts[base].width <= 64u) {
            const uint8_t fb = (insts[base].width == 32u) ? 32u : 64u;
            return vec128_extract_scalar_fp(id, fb, ins.pc, ins.block, depth);
          }
        }
        return build_val_expr(id, depth + 1u);
      };
      if (call_args && ins.call_arg_cnt > 0u &&
          ins.call_arg_off <= call_arg_count &&
          ins.call_arg_cnt <= call_arg_count - ins.call_arg_off) {
        auto is_missing_call_arg = [&](uint32_t cand_aid) -> bool {
          if (cand_aid == kNoVal || cand_aid >= inst_count || insts[cand_aid].dead) return true;
          const uint32_t resolved_aid = follow_copies(insts, inst_count, cand_aid);
          if (resolved_aid == kNoVal || resolved_aid >= inst_count || insts[resolved_aid].dead) {
            return true;
          }
          const bool clobber_ok =
              (insts[cand_aid].op == OP_CALL_CLOBBER &&
               (insts[cand_aid].call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u) ||
              (insts[resolved_aid].op == OP_CALL_CLOBBER &&
               (((insts[resolved_aid].call_arg_flags & IR_CALL_CLOBBER_RET_VAL) != 0u) ||
                (materialized && materialized[resolved_aid] != 0u)));
          if (insts[cand_aid].op == OP_CALL_CLOBBER && !clobber_ok &&
              !is_resolved_clobber(cand_aid)) {
            return true;
          }
          if (insts[resolved_aid].op == OP_CALL_CLOBBER && !clobber_ok &&
              !is_resolved_clobber(resolved_aid)) {
            return true;
          }
          return false;
        };
        for (uint32_t k = 0u; k < ins.call_arg_cnt && argc < kMaxCArgBuf; ++k) {
          const uint32_t aid = call_args[ins.call_arg_off + k];
          if (is_missing_call_arg(aid)) {
            bool has_later_valid = false;
            bool has_later_gp = false;
            bool saw_later_fp = false;
            uint8_t later_fp_width = 64u;
            for (uint32_t m = k + 1u; m < ins.call_arg_cnt; ++m) {
              const uint32_t maid = call_args[ins.call_arg_off + m];
              if (!is_missing_call_arg(maid)) {
                has_later_valid = true;
                const uint32_t mres = follow_copies(insts, inst_count, maid);
                if (insts[mres].reg_class == REG_CLASS_GP) {
                  has_later_gp = true;
                } else if (!saw_later_fp) {
                  saw_later_fp = true;
                  later_fp_width = (insts[mres].width == 32u) ? 32u : 64u;
                }
              }
            }
            // #10016, idx 3064, test_recursive_trailing_gp_holes: after
            // BL, the call back to a three-parameter function has only X0.
            // Display must keep X1 and X2 as unknowns in their original
            // slots. Without a matching GP-only signature the tail is a guess.
            const bool self_gp_slot = display_abi_gaps && self_call && !self_fp &&
                                      self_gp == ins.call_arg_cnt;
            if (!has_later_valid && !self_gp_slot) {
              // Trailing uninitialized/clobbered slots: truncate the guessed list.
              break;
            }
            if (!self_gp_slot && !has_later_gp && aid != kNoVal && aid < inst_count &&
                insts[aid].reg_class == REG_CLASS_GP) {
              // Trailing GP missing slot followed only by FP args: drop without shifting FP bank.
              if (!counted_guessed && guessed_call_count) {
                count_uncertain_call(guessed_call_count, ins.pc);
                counted_guessed = true;
              }
              continue;
            }
            // #10016: after BL, x1 in [85, ?, 119, 136] is unknown, never
            // a literal zero. Preserve its bank and position for Display.
            // See test_unprototyped_args_preserve_aligned_register_hole.
            arg_src[argc] = kNoVal;
            // REG-CALLEE-READS: only a register the callee provably never
            // reads may take an arbitrary value. It keeps the later
            // arguments in their registers.
            if ((self_gp_slot || has_later_gp) && k < 8u && site &&
                ((site->callee_unread_gp >> k) & 1u) != 0u) {
              arg_buf[argc++] = builder->make_const_int(0u, CType::u(64u), false, false, ins.pc, ins.block);
              continue;
            }
            const CType hole_type = (self_gp_slot || has_later_gp) ? CType::u(64u) : CType::f(later_fp_width);
            // #10016: keep each unknown input explicit and typed. The
            // two FP views can occur at different calls in one function.
            auto label = hex::StringView("?");
            if (display_abi_gaps) {
              if (self_gp_slot || has_later_gp) {
                unknown_gp_arg = true;
                label = hex::StringView("__unknown_gp");
              } else {
                label = unknown_fp_label(later_fp_width);
              }
            }
            arg_buf[argc++] = builder->make_var(label, hole_type, ins.pc, ins.block);
            if (unknown_arg_count) ++*unknown_arg_count;
            if (display_abi_gaps && annotated_arg_count) count_uncertain_call(annotated_arg_count, insts[idx].pc);
            if (!counted_guessed && guessed_call_count) {
              count_uncertain_call(guessed_call_count, ins.pc);
              counted_guessed = true;
            }
            continue;
          } else {
            // REG-CALLEE-READS-TRAILING-GP (test_trailing_unread_gp_dropped):
            // When analyze_arm64_callee_reads proves a direct callee never reads
            // this GP register, any later GP register in call_args, or the
            // caller's stack, do not emit dead trailing GP operands (e.g.
            // corpus idx 766 tail-call B 0x1011b2eec). Keep the call
            // unprototyped and HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS set.
            const uint32_t res_aid = follow_copies(insts, inst_count, aid);
            if (ins.op == OP_TAILCALL && ins.subop == 0u &&
                site && site->callee_unread_stack && site->callee_unread_gp != 0u &&
                res_aid < inst_count && insts[res_aid].reg_class == REG_CLASS_GP) {
              uint32_t gp_slot = 0u;
              bool slots_clean = true;
              for (uint32_t m = 0u; m < k; ++m) {
                const uint32_t maid = call_args[ins.call_arg_off + m];
                const uint32_t mres = (maid != kNoVal && maid < inst_count)
                                          ? follow_copies(insts, inst_count, maid)
                                          : kNoVal;
                if (mres == kNoVal || mres >= inst_count) { slots_clean = false; break; }
                if (insts[mres].reg_class == REG_CLASS_GP) {
                  ++gp_slot;
                }
              }
              bool all_trailing_gp_unread = slots_clean && (gp_slot < 8u) && (((site->callee_unread_gp >> gp_slot) & 1u) != 0u);
              uint32_t next_gp = gp_slot + 1u;
              for (uint32_t m = k + 1u; all_trailing_gp_unread && m < ins.call_arg_cnt; ++m) {
                const uint32_t maid = call_args[ins.call_arg_off + m];
                const uint32_t mres = (maid != kNoVal && maid < inst_count)
                                          ? follow_copies(insts, inst_count, maid)
                                          : kNoVal;
                if (mres == kNoVal || mres >= inst_count) { all_trailing_gp_unread = false; break; }
                if (insts[mres].reg_class == REG_CLASS_GP) {
                  if (next_gp >= 8u || ((site->callee_unread_gp >> next_gp) & 1u) == 0u) {
                    all_trailing_gp_unread = false;
                  }
                  ++next_gp;
                }
              }
              if (all_trailing_gp_unread) {
                continue;
              }
            }
            arg_src[argc] = aid;
            arg_buf[argc++] = guessed_arg(aid);
          }
        }
      } else {
        const uint32_t inline_srcs[3] = {ins.src0, ins.src1, ins.src2};
        const uint32_t start_src = (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) ? 1u : 0u;
        for (uint32_t s = start_src; s < 3u && argc < kMaxCArgBuf; ++s) {
          if (inline_srcs[s] != kNoVal && inline_srcs[s] < inst_count) {
            // Without a prototype the argument count is a guess. A register that
            // still holds a value clobbered by an earlier call was not set up
            // for this call, so the guessed argument list ends before it.
            const uint32_t v = follow_copies(insts, inst_count, inline_srcs[s]);
            if (v != kNoVal && v < inst_count && insts[v].op == OP_CALL_CLOBBER &&
                (insts[v].call_arg_flags & IR_CALL_CLOBBER_RET_VAL) == 0u &&
                !(materialized && materialized[v] != 0u) && !is_resolved_clobber(v)) break;
            arg_src[argc] = inline_srcs[s];
            arg_buf[argc++] = guessed_arg(inline_srcs[s]);
          }
        }
        if (phi_args && ins.phi_cnt > 0u) {
          for (uint32_t k = 0u; k < ins.phi_cnt && argc < kMaxCArgBuf; ++k) {
            const uint32_t p = ins.phi_off + k;
            if (p >= phi_arg_count) break;
            if (phi_args[p].val != kNoVal && phi_args[p].val < inst_count) {
              arg_src[argc] = phi_args[p].val;
              arg_buf[argc++] = guessed_arg(phi_args[p].val);
            }
          }
        }
      }
    }

    auto normalize_sig_type = [](CType t, bool is_param) -> CType {
      if (!t.is_known()) return CType::u(64u);
      if (is_param && t.kind == CTYPE_VOID && t.ptr_depth == 0u) return CType::u(64u);
      if (t.kind == CTYPE_ARRAY && t.ptr_depth == 0u) {
        if (!t.custom_name.empty()) {
          return CType::custom(t.custom_name, t.width_bits, 1u);
        }
        return CType::ptr_to(t.width_bits ? CType::u(t.width_bits) : CType::i(64u));
      }
      if (!is_param && t.kind == CTYPE_FUNC_PTR) {
        return CType::ptr_to(CType::void_t());
      }
      return t;
    };

    bool has_variadic_arg = site && site->has_arg_proto() && site->variadic_arg_count > 0u;
    if (site && site->has_arg_proto() && !has_variadic_arg) {
      for (uint32_t a = 0u; a < site->arg_count && a < hex::abi::kMaxClassifierArgs; ++a) {
        if (site->abi.args[a].is_variadic_anonymous) {
          has_variadic_arg = true;
          break;
        }
      }
    }
    const bool known_variadic = site && site->has_arg_proto() && (site->is_variadic || has_variadic_arg);
    const bool variadic_fixed_short = known_variadic && site->fixed_param_count > argc;
    // A proven nonvariadic scalar signature is a real declaration, not a
    // guessed function-pointer cast with a fictitious uint64_t return.
    bool known_scalar_proto = site && site->has_arg_proto() && !site->proto_inferred &&
        !known_variadic && !site->abi.uses_x8_sret && !site->abi.ret.is_aggregate &&
        argc == site->arg_count && argc <= hex::abi::kMaxClassifierArgs;
    bool requires_scalar_proto = false;
    if (known_scalar_proto) {
      using Class = hex::abi::AbiClass;
      for (uint32_t i = 0; i < argc; ++i) {
        const auto& a = site->abi.args[i];
        if (a.is_aggregate || a.is_variadic_anonymous ||
            (a.abi_class != Class::FP && a.abi_class != Class::INTEGER &&
             a.abi_class != Class::WIDE_INTEGER &&
             !(a.abi_class == Class::POINTER && a.bits == 64u &&
               a.scalar_pointee != hex::decomp::ir::ScalarPointeeKind::NONE))) {
          known_scalar_proto = false;
          break;
        }
        if ((a.abi_class == Class::FP && a.bits == 32u) ||
            (a.abi_class == Class::WIDE_INTEGER && a.bits == 128u) ||
            (a.abi_class == Class::INTEGER && a.bits == 128u)) {
          requires_scalar_proto = true;
        }
      }
    }
    known_scalar_proto = known_scalar_proto && requires_scalar_proto;
    const uint32_t sig_param_count =
        known_variadic
            ? (variadic_fixed_short ? argc : site->fixed_param_count)
            : argc;

    // Canonical fixed parameter types come from the resolved ABI binding,
    // never from the expression used at one call site. In particular a
    // signed integer reached by a bitwise operation still has the callee's
    // signed fixed type, and S0 must not be numerically converted from D0.
    bool variadic_fixed_invalid = false;
    if ((known_scalar_proto || (known_variadic && !variadic_fixed_short)) && !self_call) {
      using Class = hex::abi::AbiClass;
      const CType ptr_int_ty = emit_stdint_header
                                   ? CType::custom(hex::StringView("uintptr_t", 9u), 64u)
                                   : CType::u(64u);
      for (uint32_t i = 0u; i < sig_param_count; ++i) {
        const uint32_t abi_idx = (skip_stub_x1 && i >= 1u) ? (i + 1u) : i;
        CExpr* value = arg_buf[i];
        CType target = CType::unknown();
        if (abi_idx < site->arg_count && abi_idx < hex::abi::kMaxClassifierArgs && value) {
          const auto& binding = site->abi.args[abi_idx];
          const bool exact_pos = binding.param_index == static_cast<int32_t>(abi_idx) &&
                                 !binding.is_variadic_anonymous && !binding.is_aggregate;
          const bool scalar_fp = value->type.kind == CTYPE_FLOAT && value->type.ptr_depth == 0u;
          const bool ptr = value->type.ptr_depth > 0u || value->type.kind == CTYPE_PTR;
          const bool gp = !ptr && (value->type.kind == CTYPE_INT || value->type.kind == CTYPE_UINT);
          // W-register definitions clear the upper X bits. A narrow C type
          // alone (especially a parameter, PHI or call result) cannot prove this.
          const uint32_t raw = site->arg_value_ids[abi_idx];
          const uint32_t root = follow_copies(insts, inst_count, raw);
          const bool narrow_zext = root < inst_count && insts[root].op == OP_ZEXT &&
              value->type.kind == CTYPE_UINT &&
              (value->type.width_bits == 8u || value->type.width_bits == 16u) &&
              insts[root].imm == value->type.width_bits;
          const bool w_zero_extended = gp && (value->type.width_bits == 32u || narrow_zext) &&
              binding.reg_count == 1u && binding.regs[0].bank == hex::abi::RegBank::GP &&
              (binding.bits == 32u || binding.bits == 64u) && root < inst_count &&
              insts[root].reg_class == REG_CLASS_GP && insts[root].width == 32u &&
              insts[root].op != OP_PARAM && insts[root].op != OP_PHI &&
              insts[root].op != OP_CALL && insts[root].op != OP_ICALL &&
              insts[root].op != OP_CALL_CLOBBER && insts[root].op != OP_CALLEE_SAVED;
          // Unsigned byte/halfword loads write a zero-extended GP result.
          // Require the defining memory operation, not merely a narrow C type.
          const bool narrow_load_zero_extended = gp && value->type.kind == CTYPE_UINT &&
              (value->type.width_bits == 8u || value->type.width_bits == 16u) &&
              binding.reg_count == 1u && binding.regs[0].bank == hex::abi::RegBank::GP &&
              root < inst_count && insts[root].reg_class == REG_CLASS_GP &&
              (insts[root].op == OP_MEM_LOAD || insts[root].op == OP_LOAD) &&
              insts[root].mem_bytes * 8u == value->type.width_bits &&
              (insts[root].mem_flags & (IR_MEM_SIGNED | IR_MEM_FP_SIMD)) == 0u &&
              insts[root].is_signed_hint == 0u;
          if (w_zero_extended) {
            value = required_cast(CType::u(32u), value, ins.pc, ins.block);
            if (!value) {
              variadic_fixed_invalid = true;
              if (unknown_arg_count) ++*unknown_arg_count;
              continue;
            }
          }
          if (exact_pos && binding.abi_class == Class::FP &&
              (binding.bits == 32u || binding.bits == 64u) &&
              scalar_fp && value->type.width_bits == binding.bits) {
            target = CType::f(static_cast<uint8_t>(binding.bits));
          } else if (exact_pos && binding.abi_class == Class::POINTER && binding.bits == 64u &&
                     (ptr || (gp && (value->type.width_bits == 64u || w_zero_extended)))) {
            using Pointee = hex::decomp::ir::ScalarPointeeKind;
            CType pointee = CType::void_t();
            switch (binding.scalar_pointee) {
              case Pointee::I32: pointee = CType::i(32u); break;
              case Pointee::F32: pointee = CType::f(32u); break;
              case Pointee::F64: pointee = CType::f(64u); break;
              default: break;
            }
            target = CType::ptr_to(pointee);
            if (!ptr) value = required_cast(ptr_int_ty, value, ins.pc, ins.block);
          } else if (exact_pos &&
                     (binding.abi_class == Class::INTEGER || binding.abi_class == Class::WIDE_INTEGER) &&
                     (binding.bits == 8u || binding.bits == 16u || binding.bits == 32u ||
                      binding.bits == 64u || binding.bits == 128u) &&
                     ((gp && (value->type.width_bits >= binding.bits || w_zero_extended ||
                              (narrow_load_zero_extended && binding.bits <= 64u))) || (ptr && binding.bits <= 64u))) {
            target = binding.is_signed ? CType::i(static_cast<uint8_t>(binding.bits))
                                       : CType::u(static_cast<uint8_t>(binding.bits));
            if (ptr) value = required_cast(ptr_int_ty, value, ins.pc, ins.block);
          } else if (exact_pos && binding.abi_class == Class::VECTOR && !ptr &&
                     value->type.width_bits == binding.bits && value->type.kind == CTYPE_CUSTOM &&
                     ((binding.bits == 64u && value->type.custom_name == hex::StringView("hex_vec64_t", 11u)) ||
                      (binding.bits == 128u && value->type.custom_name == hex::StringView("hex_vec128_t", 12u)))) {
            target = value->type;
          }
        }
        if (!target.is_known() || !value) {
          variadic_fixed_invalid = true;
          if (unknown_arg_count) ++*unknown_arg_count;
          continue;
        }
        if (!target.equals(value->type)) {
          value = required_cast(target, value, ins.pc, ins.block);
        }
        arg_buf[i] = value;
        if (!value) {
          variadic_fixed_invalid = true;
          if (unknown_arg_count) ++*unknown_arg_count;
        }
      }
    }

    auto effective_call_ret = [&]() -> CType {
      CType r = ret_ty;
      if (ins.op == OP_TAILCALL && !declared_return_only_tail && !verified_void &&
          r.kind == CTYPE_VOID && r.ptr_depth == 0u &&
          self_ret_type.is_known() && !(self_ret_type.kind == CTYPE_VOID && self_ret_type.ptr_depth == 0u)) {
        r = normalize_sig_type(self_ret_type, false);
      }
      return r;
    };

    auto make_typed_call = [&](CExpr* callee_expr) -> CExpr* {
      CType param_tys[kMaxCArgBuf];
      const bool emit_variadic = known_variadic && !variadic_fixed_short && sig_param_count > 0u;
      const uint32_t pcnt = emit_variadic ? sig_param_count : argc;
      for (uint32_t i = 0u; i < pcnt; ++i) {
        const CType raw_pt = arg_buf[i] ? arg_buf[i]->type : CType::unknown();
        param_tys[i] = normalize_sig_type(raw_pt, true);
      }
      const CType fn_ret = normalize_sig_type(effective_call_ret(), false);
      const CType fn_ptr_ty = builder->make_func_ptr_type(fn_ret, param_tys, pcnt, emit_variadic);
      if (callee_expr && (callee_expr->type.kind != CTYPE_FUNC_PTR || !callee_expr->type.equals(fn_ptr_ty))) {
        CExpr* cast_callee = builder->make_cast(fn_ptr_ty, callee_expr, ins.pc, ins.block);
        if (cast_callee) {
          cast_callee->flags |= kCExprFlagKeepCast;
          callee_expr = cast_callee;
        }
      }
      return builder->make_indirect_call(callee_expr, arg_buf, argc, fn_ret, ins.pc, ins.block);
    };

    bool need_typed_unproto_cast = false;
    bool fail_closed_unproto_decl = false;
    const CFuncSig* direct_call_sig = nullptr;
    if (!self_call) {
      bool has_f32_arg = false;
      bool has_wide128_arg = false;
      bool has_scalar128_arg = false;
      bool has_vector128_arg = false;
      bool has_unknown_arg_type = false;
      for (uint32_t i = 0u; i < sig_param_count; ++i) {
        const CExpr* arg = arg_buf[i];
        if (!arg || !arg->type.is_known()) {
          has_unknown_arg_type = true;
          continue;
        }
        if (arg->type.ptr_depth == 0u && arg->type.kind == CTYPE_FLOAT && arg->type.width_bits == 32u) {
          has_f32_arg = true;
        } else if (arg->type.ptr_depth == 0u && arg->type.width_bits == 128u) {
          has_wide128_arg = true;
          if (arg->type.kind == CTYPE_INT || arg->type.kind == CTYPE_UINT) {
            has_scalar128_arg = true;
          }
          if (arg->type.kind == CTYPE_CUSTOM &&
              arg->type.custom_name == hex::StringView("hex_vec128_t", 12u)) has_vector128_arg = true;
        }
      }
      if (!site || !site->has_arg_proto()) {
        if ((ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u) {
          // #10016 (corpus 2991, test_aapcs64_x8_mixed_entry_and_captured_bank):
          // When pass_entry_vectors + bridge_vec_mask transfers wide vector args
          // into in_q0_q3/in_q4_q7 via bridge_overrides (e.g. LDR Q0 before BL
          // with forward_entry_gp_tail), arg_buf holds the GP prefix while the
          // 128-bit V-register payloads are explicitly preserved in the vector bank.
          const bool vec_bank_bridged =
              site && site->pass_entry_vectors && site->bridge_vec_mask != 0u &&
              site->bridge_overrides != nullptr && !display_abi_gaps;
          if ((!has_vector128_arg && !vec_bank_bridged) || has_unknown_arg_type) {
            // #10016 (test_display_narrowed_unprototyped_wide_simd_arg): in Display
            // mode, surface a narrowed 128-bit SIMD arg as an explicit call-site
            // /* unresolved SIMD argument */ note; keep Recompile fail-closed.
            if (display_abi_gaps && !has_unknown_arg_type && out_narrowed_wide_simd) {
              *out_narrowed_wide_simd = true;
            } else if (unknown_arg_count) {
              ++*unknown_arg_count;
            }
          }
        }
        if ((has_f32_arg || has_wide128_arg) && unknown_arg_count && has_unknown_arg_type) {
          ++*unknown_arg_count;
        }
      }
      if (known_variadic || known_scalar_proto) {
        // Keep one canonical prototype (`extern ret fn(fixed..., ...);`)
        // across calls with 0 or >=1 anonymous args so fixed float / __int128
        // parameters never suffer default argument promotion or split lowering.
        if (!variadic_fixed_short && !variadic_fixed_invalid && sig_param_count > 0u && !has_unknown_arg_type) {
          CType fixed_tys[kMaxCArgBuf];
          for (uint32_t i = 0u; i < sig_param_count; ++i) {
            fixed_tys[i] = normalize_sig_type(arg_buf[i]->type, true);
          }
          const CType sig_ret = normalize_sig_type(effective_call_ret(), false);
          direct_call_sig = builder->make_func_sig(sig_ret, fixed_tys, sig_param_count, known_variadic);
        }
        if (!direct_call_sig) {
          // Unconditionally fail closed whenever a sound variadic prototype
          // cannot be constructed (short fixed args, 0 fixed params, unknown
          // fixed arg type, or OOM).
          fail_closed_unproto_decl = true;
          if (unknown_arg_count) ++*unknown_arg_count;
        }
      } else if ((has_f32_arg || has_scalar128_arg ||
                  ((!site || !site->has_arg_proto()) && has_wide128_arg)) &&
                 !has_unknown_arg_type) {
        // Preserve a typed call when float or scalar 128-bit args are passed,
        // because CPrinter emits unprototyped extern declarations (`extern ret fn();`)
        // where default argument promotion would promote float -> double.
        need_typed_unproto_cast = true;
      } else if (site && site->has_arg_proto() && (has_f32_arg || has_scalar128_arg) && has_unknown_arg_type) {
        fail_closed_unproto_decl = true;
        if (unknown_arg_count) ++*unknown_arg_count;
      }
    }

    if ((ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) && ins.src0 != kNoVal && ins.src0 < inst_count) {
      auto* target = build_val_expr(ins.src0, depth + 1u);
      // REG-DISPLAY-SVC-OPAQUE-CALL: a kernel call, not a call through X16.
      if (ins.op == OP_ICALL && ins.subop == BLR_SVC) {
        CExpr* svc_args[kMaxCArgBuf + 2u];
        svc_args[0] = builder->make_const_int(ins.imm, CType::u(32u), false, true, ins.pc, ins.block);
        svc_args[1] = target;
        for (uint32_t k = 0u; k < argc; ++k) svc_args[k + 2u] = arg_buf[k];
        count_named_unmodeled(kNoteSvc);
        return builder->make_call(hex::StringView("__hex_svc"), svc_args, argc + 2u, ret_ty,
                                  ins.pc, ins.block);
      }
      // A captured BLR consumes only the address, not a C prototype.
      // Trim trailing vector arguments that are emitted via bridge_vec_mask overrides.
      if (site && site->capture_call_outputs && !display_abi_gaps) {
        uint32_t icall_argc = argc;
        if (site->bridge_vec_mask && site->bridge_gp_prefix <= 8u &&
            argc > site->bridge_gp_prefix && argc <= site->bridge_gp_prefix + 8u) {
          const uint32_t rem = argc - site->bridge_gp_prefix;
          bool all_in_mask = true;
          for (uint32_t v = 0u; v < rem; ++v) {
            const CExpr* ve = arg_buf[site->bridge_gp_prefix + v];
            const bool is_vec_or_fp = ve && (ve->type.kind == CTYPE_FLOAT ||
                (ve->type.kind == CTYPE_CUSTOM && ve->type.width_bits >= 64u));
            if (!(site->bridge_vec_mask & (1u << v)) && !is_vec_or_fp) { all_in_mask = false; break; }
          }
          if (all_in_mask) icall_argc = site->bridge_gp_prefix;
        }
        return builder->make_indirect_call(target, arg_buf, icall_argc, normalize_sig_type(effective_call_ret(), false),
                                           ins.pc, ins.block);
      }
      return make_typed_call(target);
    }

    if (self_call && name_table && name_table->func_name_len > 0u) {
      if (self_arity) {
        if (*self_arity != kNoVal && *self_arity != argc && unknown_arg_count) ++*unknown_arg_count;
        *self_arity = argc;
      }
      if (self_fp_widths) {
        bool canonical = argc == self_gp + self_fp;
        if (site && site->has_arg_proto()) {
          using Kind = hex::decomp::ir::CallArgBindingKind;
          const bool padded_self_gp =
              display_abi_gaps && site->proven_gp_contract && !site->abi.uses_x8_sret &&
              self_fp == 0u && site->arg_count < self_gp && self_gp <= 8u && argc == self_gp;
          const uint32_t check_n = padded_self_gp ? site->arg_count : argc;
          canonical = canonical && (padded_self_gp || site->arg_count == argc);
          for (uint32_t k = 0u; canonical && k < check_n; ++k) {
            const auto& b = site->abi.args[k];
            const auto bank = k < self_gp ? hex::abi::RegBank::GP : hex::abi::RegBank::FP;
            const uint32_t reg = k < self_gp ? k : k - self_gp;
            canonical = b.kind == Kind::REG && b.reg_count == 1u &&
                        b.regs[0].bank == bank && b.regs[0].index == reg;
          }
        }
        if (!canonical) {
          // #10016: in Display mode, a self-call that passed the GP prefix and
          // omitted trailing FP/vector params is padded with typed placeholders
          // after parameter finalization (failing closed at self_arity != pi if
          // alignment cannot complete).
          if (display_abi_gaps && (!site || !site->has_arg_proto())) {
            ++deferred_display_self_unk;
          } else if (unknown_arg_count) {
            ++*unknown_arg_count;
          }
        } else {
          for (uint32_t k = 0u; k < self_fp; ++k) {
            const CExpr* arg = arg_buf[self_gp + k];
            const uint8_t width =
                (arg && arg->type.ptr_depth == 0u)
                    ? (arg->type.kind == CTYPE_FLOAT &&
                               (arg->type.width_bits == 32u || arg->type.width_bits == 64u)
                           ? arg->type.width_bits
                           : ((arg->type.kind == CTYPE_UINT && arg->type.width_bits == 128u) ||
                              (arg->type.kind == CTYPE_CUSTOM &&
                                      arg->type.custom_name == hex::StringView("hex_vec128_t", 12u) &&
                                      arg->type.width_bits == 128u)
                                  ? 128u
                                  : (arg->type.kind == CTYPE_CUSTOM &&
                                             arg->type.custom_name == hex::StringView("hex_vec64_t", 11u) &&
                                             arg->type.width_bits == 64u
                                         ? 164u
                                         : 255u)))
                    : 255u;
            uint8_t& known = self_fp_widths[k];
            if (known == 0u) known = width;
            else if (known != width) known = 255u;
            // A Q parameter is declared hex_vec128_t; pass the body's bits as that type.
            if (width == 128u && arg->type.kind == CTYPE_UINT) {
              arg_buf[self_gp + k] = builder->make_bit_cast(
                  CType::custom(hex::StringView("hex_vec128_t", 12u), 128u), arg_buf[self_gp + k], ins.pc, ins.block);
            }
          }
        }
      }
      CExpr* call_e = builder->make_call(hex::StringView(name_table->func_name, name_table->func_name_len),
                                         arg_buf, argc, ret_ty, ins.pc, ins.block);
      // #10016, test_resume_recursive_public_entry. A physical self call
      // goes to the public stub. Keep the C arity and signature checks, but
      // do not append the private body's saved-register parameters to BLR.
      if (call_e && !resume_sites && self_calls && self_call_count && *self_call_count < self_call_cap) {
        uint32_t* srcs = argc > 0u ? builder->alloc_zero<uint32_t>(argc) : nullptr;
        if (srcs) {
          for (uint32_t k = 0u; k < argc; ++k) srcs[k] = arg_src[k];
        }
        self_calls[*self_call_count] = SelfCallRecord{call_e, idx, srcs, srcs ? argc : 0u};
        ++(*self_call_count);
      }
      return call_e;
    }
    hex::StringView direct_callee{};
    if (name_table) {
      const IrCallSymbolEntry* cs = name_table->find_call_by_inst(idx);
      if (cs && cs->name_len > 0u) {
        direct_callee = hex::StringView(cs->name, cs->name_len);
      }
    }
    char fbuf[40];
    if (direct_callee.empty()) {
      const uint32_t fn = format_prefixed_hex("sub_", ins.imm, fbuf, sizeof(fbuf));
      direct_callee = hex::StringView(fbuf, fn);
    }
    // Explicitly classified anonymous scalar operands have known promoted C
    // types; inferred register-only tails intentionally retain the existing view.
    if (known_variadic && site && !site->abi.uses_x8_sret) {
      using Class = hex::abi::AbiClass;
      for (uint32_t i = sig_param_count; i < argc && i < site->arg_count && i < hex::abi::kMaxClassifierArgs; ++i) {
        const auto& a = site->abi.args[i];
        CExpr* v = arg_buf[i];
        if (!a.is_variadic_anonymous || !v || a.param_index != static_cast<int32_t>(i) || a.is_aggregate) continue;
        const bool integer = v->type.ptr_depth == 0u && (v->type.kind == CTYPE_INT || v->type.kind == CTYPE_UINT);
        if (i < 16u && (site->printf_string_args & (1u << i))) {
          CType target = CType::custom(hex::StringView("char", 4u), 8u, 1u);
          target.is_const = 1u;
          if (integer && v->type.width_bits == 64u) {
            const CType bits = emit_stdint_header ? CType::custom(hex::StringView("uintptr_t", 9u), 64u) : CType::u(64u);
            v = required_cast(bits, v, ins.pc, ins.block);
          } else if (!v->type.ptr_depth && v->type.kind != CTYPE_PTR) {
            v = nullptr;
          }
          if (v) arg_buf[i] = required_cast(target, v, ins.pc, ins.block);
          if (v && arg_buf[i]) continue;
          fail_closed_unproto_decl = true;
          if (unknown_arg_count) ++*unknown_arg_count;
          continue;
        }
        if (a.abi_class == Class::INTEGER || a.abi_class == Class::WIDE_INTEGER) {
          const uint32_t promoted_bits = a.bits < 32u ? 32u : a.bits;
          const bool promoted_signed = a.bits < 32u || a.is_signed;
          // An X-register constant may have a narrow inferred C literal type,
          // although its defining instruction proves the full register value.
          const uint32_t raw = follow_copies(insts, inst_count, site->arg_value_ids[i]);
          const bool proven_x_const = raw < inst_count && insts[raw].op == OP_CONST &&
              insts[raw].reg_class == REG_CLASS_GP && insts[raw].width == 64u &&
              a.reg_count == 1u && a.regs[0].bank == hex::abi::RegBank::GP &&
              promoted_bits <= 64u && v->kind == CEXPR_CONST_INT;
          if (integer && (promoted_bits == 32u || promoted_bits == 64u || promoted_bits == 128u) &&
              (v->type.width_bits >= a.bits || proven_x_const)) {
            const CType target = promoted_signed ? CType::i(static_cast<uint8_t>(promoted_bits))
                                                 : CType::u(static_cast<uint8_t>(promoted_bits));
            arg_buf[i] = required_cast(target, v, ins.pc, ins.block);
            if (arg_buf[i]) continue;
          }
          fail_closed_unproto_decl = true;
          if (unknown_arg_count) ++*unknown_arg_count;
        }
      }
    }
    const bool has_unproto_ret_plan =
        (!self_call && call_ret_plans &&
         ((!site || !site->has_proto ||
           (!site->ret_declared && site->abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID))
              ? call_ret_plans->get(idx).kind != kRetPlanNone
              : call_ret_plans->get(idx).kind == kRetPlanVec128));
    // #10016, test_loaded_q0_after_call. Preserve the vector argument
    // as an expression with its own load, outside the GP prefix.
    if (site && site->has_q0_expression() && !display_abi_gaps &&
        !site->has_proto && site->pass_entry_vectors && !fail_closed_unproto_decl && !direct_call_sig &&
        ((site->vector_bank_inout && !site->forward_entry_gp_tail && argc == site->bridge_gp_prefix + 1u) ||
         // #10016, test_frame_tail_transfer. D0 follows all eight
         // explicit GP inputs after attaching the untouched suffix.
         (site->frame_tail && site->forward_entry_gp_tail && argc == 9u)) && arg_buf[argc - 1u]) {
      auto* value = arg_buf[argc - 1u];
      const auto vector = CType::custom(hex::StringView("hex_vec128_t"), 128u);
      // #10016, test_scalar_q0_after_call (2451). LDR D0,[X8,#n]
      // retains the exact 64 bits, including NaN payloads and -0.
      // Widen the unsigned representation, never the double value.
      if (!(ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE)) {
        if (site->q0_input == SsaCallSite::Q0Input::Immediate) {
          // #10016, test_immediate_s0_after_call. Widen the exact
          // binary32/binary64 bits, without default argument promotion.
          const bool f32 = value->type.equals(CType::f(32u)) && value->int_val <= UINT32_MAX;
          const bool f64 = value->type.equals(CType::f(64u));
          if ((!f32 && !f64) || value->kind != CEXPR_CONST_FLOAT) return nullptr;
          value = builder->make_const_int(value->int_val, CType::u(f32 ? 32u : 64u), false, true, ins.pc, ins.block);
        } else {
          const bool f32 = value->type.equals(CType::f(32u));
          const bool f64 = value->type.equals(CType::f(64u));
          if (!f32 && !f64) return nullptr;
          value = builder->make_bit_cast(CType::u(f32 ? 32u : 64u), value, ins.pc, ins.block);
        }
        if (value) value = builder->make_cast(CType::u(128u), value, ins.pc, ins.block);
        if (value) value = builder->make_bit_cast(vector, value, ins.pc, ins.block);
      }
      if (!value || !value->type.equals(vector)) return nullptr;
      auto* direct = builder->make_call(direct_callee, arg_buf, argc - 1u, effective_call_ret(), ins.pc, ins.block);
      if (direct) direct->third = value;
      return direct;
    }
    // #10016: On AAPCS64 bridged calls with trailing vector args in call_args,
    // keep only the GP prefix in the call's argument list; the vector lanes
    // are emitted as explicit pre-call in_q0_q3/in_q4_q7 overrides.
    if (site && !site->has_proto && !display_abi_gaps && site->pass_entry_vectors &&
        site->vector_bank_inout && (!site->forward_entry_gp_tail || site->bridge_gp_prefix == 8u) &&
        site->bridge_vec_mask &&
        !fail_closed_unproto_decl && !direct_call_sig &&
        site->bridge_gp_prefix <= 8u && argc > site->bridge_gp_prefix &&
        argc <= site->bridge_gp_prefix + 8u) {
      const uint32_t rem = argc - site->bridge_gp_prefix;
      bool all_in_mask = true;
      for (uint32_t v = 0u; v < rem; ++v) {
        const CExpr* ve = arg_buf[site->bridge_gp_prefix + v];
        const bool is_vec_or_fp = ve && (ve->type.kind == CTYPE_FLOAT ||
            (ve->type.kind == CTYPE_CUSTOM && ve->type.width_bits >= 64u));
        if (!(site->bridge_vec_mask & (1u << v)) && !is_vec_or_fp) { all_in_mask = false; break; }
      }
      if (all_in_mask) {
        return builder->make_call(direct_callee, arg_buf, site->bridge_gp_prefix,
                                  effective_call_ret(), ins.pc, ins.block);
      }
    }
    // #10016, test_terminal_frame_prepared_vectors (1725, 1723, 1532).
    // Preserve 1..4 prepared 128-bit Q0..Q3 loads outside the 8 GP inputs.
    if (site && !site->has_proto && !display_abi_gaps && site->frame_gp_mask &&
        site->frame_vec_prefix > 0u && site->frame_vec_prefix <= 4u &&
        site->pass_entry_vectors && site->forward_entry_gp_tail &&
        !fail_closed_unproto_decl && !direct_call_sig &&
        argc == 8u + site->frame_vec_prefix) {
      const auto vector = CType::custom(hex::StringView("hex_vec128_t"), 128u);
      auto** vecs = builder->alloc_zero<CExpr*>(site->frame_vec_prefix);
      if (!vecs) return nullptr;
      for (uint32_t v = 0u; v < site->frame_vec_prefix; ++v) {
        auto* val = arg_buf[8u + v];
        if (!val) return nullptr;
        if (val->type.equals(CType::u(128u))) {
          val = builder->make_bit_cast(vector, val, ins.pc, ins.block);
        }
        if (!val || !val->type.equals(vector)) return nullptr;
        vecs[v] = val;
      }
      auto* direct = builder->make_call(direct_callee, arg_buf, 8u, effective_call_ret(), ins.pc, ins.block);
      if (direct) {
        frame_vecs = vecs;
        frame_vec_count = site->frame_vec_prefix;
      }
      return direct;
    }
    // #10016, test_stack_gp_results. Keep the direct BL address for
    // the register or stack bridge. A typed C call returning three or four words
    // would introduce a hidden result buffer that the target never saw.
    if (has_unproto_ret_plan && !fail_closed_unproto_decl && !direct_call_sig && !display_abi_gaps &&
        site && !site->has_proto && site->capture_call_outputs) {
      const bool gp_tuple = call_ret_plans->get(idx).kind == kRetPlanGpMulti &&
          ((private_stack_bytes && site->outgoing_frame_bytes == frame_size &&
            frame_size >= 32u && !(frame_size % 16u)) ||
           direct_gp_results(idx, *site));
      if (gp_tuple || register_fp_result(idx, *site))
        return builder->make_call(direct_callee, arg_buf, argc, effective_call_ret(), ins.pc, ins.block);
    }
    // #10016, test_x8_zero_q0_after_call. The bridge writes the
    // entire Q0 before BL. The final float is neither a GP argument
    // nor subject to C default argument promotions.
    if (!has_unproto_ret_plan && !fail_closed_unproto_decl &&
        !direct_call_sig && !display_abi_gaps && site && !site->has_proto && site->q0_input == SsaCallSite::Q0Input::Zero &&
        site->pass_entry_vectors && site->vector_bank_inout && !site->forward_entry_gp_tail &&
        argc == site->bridge_gp_prefix + 1u && arg_buf[argc - 1u] &&
        ((arg_buf[argc - 1u]->kind == CEXPR_CONST_FLOAT && arg_buf[argc - 1u]->int_val == 0u) ||
         ((ins.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u &&
          arg_buf[argc - 1u]->type.equals(CType::custom(hex::StringView("hex_vec128_t"), 128u)))))
      return builder->make_call(direct_callee, arg_buf, argc - 1u, effective_call_ret(), ins.pc, ins.block);
    if (need_typed_unproto_cast || has_unproto_ret_plan) {
      CExpr* callee_var = builder->make_var(direct_callee, CType::ptr_to(CType::void_t()), ins.pc, ins.block);
      return make_typed_call(callee_var);
    }
    // REG-SWIFT-COMPARE-ABI: zero is .equal and one is .less.
    // Swift ABI/CallingConvention.rst leaves padding bits unspecified.
    // Casting the whole register to C Bool would turn 2 into .less.
    const char* swift_symbol =
        site && site->library_proto && site->has_arg_proto() && !site->ret_declared &&
        argc == 5u && arg_buf[4] && user_ctx ? user_ctx->lookup_name(site->target) : nullptr;
    if (swift_symbol && !(arg_buf[4]->kind == CEXPR_CONST_INT && arg_buf[4]->int_val <= 1u) &&
        hex::StringView(swift_symbol) ==
            "_$ss27_stringCompareWithSmolCheck__9expectingSbs11_StringGutsV_ADs01_G16ComparisonResultOtF") {
      const auto type = CType::u(64u);
      auto* word = required_cast(type, arg_buf[4], ins.pc, ins.block);
      auto* one = builder->make_const_int(1u, type, false, false, ins.pc, ins.block);
      if (!word || !one) return nullptr;
      arg_buf[4] = builder->make_binary(CBIN_BIT_AND, word, one, type, ins.pc, ins.block);
      if (!arg_buf[4]) return nullptr;
    }
    const CType direct_ret = effective_call_ret();
    CExpr* call_e = builder->make_call(direct_callee, arg_buf, argc, direct_ret, ins.pc, ins.block);
    if (call_e) {
      if (site && site->printf_inputs_unproven) {
        call_e->printf_inputs_unproven = true;
        if (unknown_arg_count) ++*unknown_arg_count;
        if (annotated_arg_count) count_uncertain_call(annotated_arg_count, ins.pc);
      }
      call_e->call_sig = direct_call_sig;
      if (site && !fail_closed_unproto_decl) {
        const auto* sig = library_signature(*site, direct_callee, argc, direct_ret);
        // REG-ARM64-ACCESSOR (test_accessor_contract): expose the
        // verified register width even when sub_<va> has no symbol.
        if (!sig && site->word_accessor && !site->partial && !site->abi.partial && argc == 1u) {
          static constexpr auto word = CType::u(64u);
          static constexpr CFuncSig accessor{word, &word, 1};
          static constexpr CFuncSig narrow{CType::u(32u), &word, 1};
          sig = site->abi.ret.bits == 32u ? &narrow : &accessor;
          auto*& arg = call_e->args[0];
          if (arg && (arg->type.ptr_depth || arg->type.kind == CTYPE_PTR)) {
            arg = required_cast(word, arg, ins.pc, ins.block);
            if (!arg) return nullptr;
          }
        }
        // REG-ARM64-GP-CONTRACT: expose verified GP + FP/vector prefix arity
        // and return kind on direct calls/tailcalls without inventing source
        // pointer types.
        const bool is_sret_contract = site->proven_sret_x8 && display_abi_gaps;
        const uint32_t sret_prefix = is_sret_contract ? 1u : 0u;
        if (!sig && (site->proven_gp_contract || is_sret_contract) && !site->partial && !site->abi.partial &&
            argc == site->arg_count + sret_prefix && argc <= 16u) {
          static constexpr auto word = CType::u(64u);
          static constexpr auto f32 = CType::f(32u);
          static constexpr auto f64 = CType::f(64u);
          const auto v128 = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
          auto* param_types = builder->alloc_zero<CType>(argc > 0u ? argc : 1u);
          auto* built_sig = builder->alloc_zero<CFuncSig>(1u);
          if (param_types && built_sig) {
            if (is_sret_contract) {
              param_types[0] = word;
              auto*& arg0 = call_e->args[0];
              if (arg0 && (arg0->type.ptr_depth || arg0->type.kind == CTYPE_PTR)) {
                arg0 = required_cast(word, arg0, ins.pc, ins.block);
                if (!arg0) return nullptr;
              }
            }
            for (uint32_t a = 0u; a < site->arg_count; ++a) {
              const auto& ab = site->abi.args[a];
              const uint32_t ca = a + sret_prefix;
              if (ab.is_fp) {
                if (ab.bits == 32u) param_types[ca] = f32;
                else if (ab.bits == 64u) param_types[ca] = f64;
                else param_types[ca] = v128;
              } else {
                param_types[ca] = word;
                auto*& arg = call_e->args[ca];
                // #10312 test_signed_load_contract: LDRSB W0 of 0xff
                // yields X0=0xffffffff. The implicit uint64_t conversion
                // of a signed byte would instead set the high 32 bits.
                const auto id = site->arg_value_ids[a];
                if (arg && !arg->type.ptr_depth && arg->type.kind == CTYPE_INT &&
                    id < inst_count && insts[id].reg_class == REG_CLASS_GP &&
                    insts[id].width == 32u && insts[id].op != OP_PARAM &&
                    insts[id].op != OP_PHI && insts[id].op != OP_CALL &&
                    insts[id].op != OP_ICALL && insts[id].op != OP_CALL_CLOBBER &&
                    insts[id].op != OP_CALLEE_SAVED) {
                  arg = required_cast(CType::u(32u), arg, ins.pc, ins.block);
                  if (!arg) return nullptr;
                }
                if (arg && (arg->type.ptr_depth || arg->type.kind == CTYPE_PTR)) {
                  arg = required_cast(word, arg, ins.pc, ins.block);
                  if (!arg) return nullptr;
                }
              }
            }
            CType ret_t = is_sret_contract ? CType::void_t() : word;
            if (site->abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID) {
              ret_t = CType::void_t();
            } else if (site->abi.ret.kind == hex::decomp::ir::CallReturnKind::GPR2) {
              ret_t = CType::custom(hex::StringView("hex_ret_gp2_t", 13u), 128u);
            } else if (site->abi.ret.is_fp) {
              ret_t = site->abi.ret.bits == 32u ? f32 : f64;
            }
            *built_sig = CFuncSig{ret_t, argc > 0u ? param_types : nullptr, argc};
            sig = built_sig;
          }
        }
        // REG-OBJC-ARRAY-CLASS (sdk_class_methods): a verified compact
        // nullary selector stub has a C ABI of id(id). The entry flags
        // alone only describe the X1 reload. Require the exact binding
        // and its independent object-returning prototype as well.
        if (!sig && !direct_call_sig && user_ctx && display_abi_gaps && argc == 1u &&
            site->has_arg_proto() && site->ret_declared && !site->is_variadic &&
            !site->proto_inferred && !site->callee_inferred && site->arg_count == 1u &&
            !site->partial && !site->abi.partial && !site->abi.uses_x8_sret &&
            site->abi.ret.kind == hex::decomp::ir::CallReturnKind::GPR1 &&
            site->abi.ret.bits == 64u && !site->abi.ret.is_aggregate) {
          const auto* entry = user_ctx->lookup_name_entry(site->target);
          const auto* proto = user_ctx->lookup_call_proto(site->target);
          const auto& a = site->abi.args[0];
          if (entry && entry->supplies_x1 && entry->nullary_selector &&
              direct_callee == hex::StringView(entry->name) && proto && !proto->proto_flags &&
              proto->ret_kind == hex_known_sigs::RET_PTR && proto->arg_count == 1u &&
              proto->arg_kinds[0] == hex_known_sigs::PK_PTR && a.abi_class == hex::abi::AbiClass::POINTER &&
              a.bits == 64u && a.reg_count == 1u && a.regs[0].bank == hex::abi::RegBank::GP && !a.regs[0].index) {
            static constexpr auto object = CType::ptr_to(CType::void_t());
            static constexpr CFuncSig stub{object, &object, 1};
            sig = &stub;
          }
        }
        if (sig) {
          call_e->call_sig = sig;
          // REG-DARWIN-PRINTF-SLOTS (test_verified_darwin_printf_slots):
          // only the verified %s,%s and %s,%d calls use this spelling.
          // Anonymous pointers need the character type at the call itself.
          if (direct_callee == "_printf" && argc == 3u && site->arg_count == argc &&
              !site->variadic_extent_unknown && site->fixed_param_count == 1u) {
            for (uint32_t i = 1u; i < argc; ++i) {
              const auto& binding = site->abi.args[i];
              if (binding.abi_class != hex::abi::AbiClass::POINTER || !binding.is_variadic_anonymous) continue;
              auto*& arg = call_e->args[i];
              arg = required_cast(sig->param_types[0], arg, ins.pc, ins.block);
              if (!arg) return nullptr;
            }
          }
          // REG-MACHO-FRAME-PTR (test_verified_macho_frame_pointer):
          // an escaped SP+8 byte array passed to _objc_initWeak needs
          // void**, not the ABI's generic void*. Keep the exact pointer
          // through frame naming. Integer arguments use the printer's
          // existing width-aware conversions.
          for (uint32_t i = 0; i < sig->param_count; ++i) {
            const auto& target = sig->param_types[i];
            auto*& arg = call_e->args[i];
            if (!target.ptr_depth || (target.kind == CTYPE_VOID && target.ptr_depth == 1u) ||
                !arg || (!arg->type.ptr_depth && arg->type.kind != CTYPE_PTR) ||
                target.equals(arg->type)) continue;
            arg = required_cast(target, arg, ins.pc, ins.block);
            if (!arg) return nullptr;
          }
          // #10090, test_import_tail_returns: b memcmp@plt forwards int32_t
          // directly. A tail branch has no local unsigned GP use that would
          // justify converting the library result to uint32_t and back.
          if (ins.op == OP_TAILCALL) {
            const auto& result = sig->ret_type;
            const bool inferred = !(user_ctx && user_ctx->has_ret_type()) &&
                self_ret_type.kind == result.kind && self_ret_type.ptr_depth == result.ptr_depth &&
                self_ret_type.width_bits == result.width_bits;
            if (inferred || matches_library_pointer_return(user_ctx, result)) call_e->type = result;
          }
        }
      }
      if (fail_closed_unproto_decl) {
        call_e->flags |= kCExprFlagNoUnprotoDecl;
      }
    }
    return call_e;
  }

  // True when the value belongs to the architectural NZCV SSA slot.
  bool is_flags_value(uint32_t id) const {
    if (id == kNoVal || id >= inst_count) return true;
    const IrInst& f = insts[id];
    switch (f.op) {
      case OP_FLAG_ADD:
      case OP_FLAG_SUB:
      case OP_FLAG_ADC:
      case OP_FLAG_SBC:
      case OP_FLAG_TST:
      case OP_FLAG_CCMP:
      case OP_FP_CMP:
        return true;
      case OP_SELECT:
        return f.reg_class == REG_CLASS_FLAGS || f.slot == kSlotFlags;
      case OP_PHI:
      case OP_PARAM:
      case OP_CALLEE_SAVED:
      case OP_CALL_CLOBBER:
        return f.slot == kSlotFlags;
      default:
        return false;
    }
  }

  // An inline FCMP yields only four NZCV words, so every condition except
  // VS/VC is one ordered C comparison or the complement of one. Never resample
  // materialized flags, a PHI, a cross-block definition, or the strict
  // recompilation path. !(a <= b) includes unordered; a > b does not.
  // REG-FCMP-VALUE-PREDICATE (#10223): FCMP S0,S1; CSET W0,LS needs the same
  // predicate as B.LS. See test_arm64_fp_nzcv_native.
  CExpr* inline_fp_predicate(uint32_t id, uint8_t cond, uint32_t blk, uint32_t depth) const {
    if (!display_abi_gaps || cond >= 14u || id >= inst_count || depth >= kMaxExprBuildDepth ||
        !materialized || materialized[id]) return nullptr;
    const auto& fl = insts[id];
    if (fl.op != OP_FP_CMP || fl.dead || fl.block != blk ||
        (fl.width != 32u && fl.width != 64u) || fl.src0 >= id || fl.src1 >= id) return nullptr;
    constexpr unsigned eq = 1u << 6, lt = 1u << 8, gt = 1u << 2, un = 1u << 3;
    CCmpOp op = CCMP_EQ;
    bool negate = false;
    switch (kConditionMasks[cond] & (eq | lt | gt | un)) {
      case eq: op = CCMP_EQ; break;
      case lt | gt | un: op = CCMP_NE; break;
      case lt: op = CCMP_LT; break;
      case lt | eq: op = CCMP_LE; break;
      case gt: op = CCMP_GT; break;
      case gt | eq: op = CCMP_GE; break;
      case lt | un: op = CCMP_GE; negate = true; break;
      case gt | un: op = CCMP_LE; negate = true; break;
      case lt | eq | un: op = CCMP_GT; negate = true; break;
      case gt | eq | un: op = CCMP_LT; negate = true; break;
      default: return nullptr;  // VS/VC: explicit four-way flags.
    }
    const CType fp = CType::f(fl.width);
    auto* a = fp_scalar_operand(fl.src0, fl.width, fl.pc, blk, depth);
    auto* b = fp_scalar_operand(fl.src1, fl.width, fl.pc, blk, depth);
    if (!a || !b || !a->type.equals(fp) || !b->type.equals(fp)) return nullptr;
    auto* pred = builder->make_compare(op, a, b, fl.pc, blk);
    return negate ? builder->make_unary(CUN_LOG_NOT, pred, CType::bool_t(), fl.pc, blk) : pred;
  }

  // A condition is a predicate on a flags value, not C truthiness of
  // the value. The packed NZCV encoding is shared by FP, integer and PHI.
  CExpr* build_nzcv_condition(uint32_t raw_id, uint8_t cond, uint64_t pc,
                             uint32_t blk, uint32_t depth) const {
    const CType u32 = CType::u(32u);
    auto constant = [&](uint32_t v) {
      return builder->make_const_int(v, u32, false, false, pc, blk);
    };
    const uint8_t cc = cond & 15u;
    if (cc >= 14u) return constant(1u);
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (display_abi_gaps && id != kNoVal && id < inst_count && depth < kMaxExprBuildDepth &&
        insts[id].op == OP_CALL_CLOBBER && insts[id].reg_class == REG_CLASS_FLAGS &&
        insts[id].src0 < inst_count &&
        (insts[insts[id].src0].op == OP_CALL || insts[insts[id].src0].op == OP_ICALL)) {
      // #10016: Display-only annotation for post-call NZCV flag reads.
      CExpr* fl = required_cast(u32, unknown_post_call_gp(insts[insts[id].src0].pc, 31u, pc, blk), pc, blk);
      return builder->make_compare(CCMP_NE, fl, constant(0u), pc, blk);
    }
    if (id == kNoVal || !is_flags_value(id) || depth >= kMaxExprBuildDepth ||
        insts[id].op == OP_PARAM || insts[id].op == OP_CALLEE_SAVED ||
        insts[id].op == OP_CALL_CLOBBER) {
      if (unhandled_op_count) ++*unhandled_op_count;
      return constant(0u);
    }
    if (CExpr* pred = inline_fp_predicate(id, cc, blk, depth)) return pred;
    // REG-ADDS-W-GE (#10101): search uses ADDS W; CINC LT; ASR.
    // INT_MAX+1 sets both N and V. Comparing the wrapped sum with zero
    // would increment the wrong arm. Widen both signed words before adding,
    // leaving the selected W result and its wrap/shift alone. See the
    // production probe and whole-domain proof in cast-expr-simplify-proof.py.
    const auto& flags_def = insts[id];
    if (display_abi_gaps && (cond == 10u || cond == 11u) &&
        flags_def.op == OP_FLAG_ADD && flags_def.width == 32u &&
        flags_def.reg_class == REG_CLASS_FLAGS && flags_def.block == blk &&
        !flags_def.dead && value_uses && value_uses[id] == 1u) {
      auto signed_word = [&](uint32_t src) -> CExpr* {
        if (src >= id || insts[src].dead || insts[src].reg_class != REG_CLASS_GP ||
            (insts[src].op != OP_PARAM && insts[src].op != OP_PHI)) return nullptr;
        CExpr* e = build_val_expr(src, depth + 1u);
        if (!e || e->type.ptr_depth || (e->type.kind != CTYPE_INT && e->type.kind != CTYPE_UINT))
          return nullptr;
        return required_cast(CType::i(64u), required_cast(CType::i(32u), e, pc, blk), pc, blk);
      };
      CExpr* lhs = signed_word(flags_def.src0);
      CExpr* rhs = signed_word(flags_def.src1);
      if (lhs && rhs) {
        CExpr* sum = builder->make_binary(CBIN_ADD, lhs, rhs, CType::i(64u), pc, blk);
        return builder->make_compare(cond == 10u ? CCMP_GE : CCMP_LT, sum,
            builder->make_const_int(0u, CType::i(64u), true, false, pc, blk), pc, blk);
      }
    }
    if (insts[id].op == OP_SELECT) {
      const IrInst& sel = insts[id];
      CExpr* outer_cond = build_nzcv_condition(sel.src0, sel.subop, pc, blk, depth + 1u);
      CExpr* inner_cond = build_nzcv_condition(sel.src1, cond, pc, blk, depth + 1u);
      const uint32_t imm_id = follow_copies(insts, inst_count, sel.src2);
      if (imm_id < inst_count && insts[imm_id].op == OP_CONST) {
        const bool fb = ((kConditionMasks[cc] >> (insts[imm_id].imm & 15u)) & 1u) != 0u;
        if (!fb) {
          return builder->make_binary(CBIN_LOG_AND, outer_cond, inner_cond, CType::bool_t(), pc, blk);
        }
        return builder->make_ternary(outer_cond, inner_cond, constant(1u), CType::bool_t(), pc, blk);
      }
      CExpr* fb_cond = build_nzcv_condition(sel.src2, cond, pc, blk, depth + 1u);
      return builder->make_ternary(outer_cond, inner_cond, fb_cond, CType::bool_t(), pc, blk);
    }
    CExpr* flags = build_val_expr(id, depth + 1u);
    CExpr* bit = builder->make_binary(CBIN_SHR, constant(kConditionMasks[cc]), flags, u32, pc, blk);
    CExpr* low = builder->make_binary(CBIN_BIT_AND, bit, constant(1u), u32, pc, blk);
    return builder->make_compare(CCMP_NE, low, constant(0u), pc, blk);
  }

  CExpr* build_nzcv_rhs(const IrInst& ins, uint32_t depth) const {
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;
    const CType u32 = CType::u(32u);
    auto constant = [&](uint32_t v) {
      return builder->make_const_int(v, u32, false, false, pc, blk);
    };
    if (ins.src0 == kNoVal || ins.src0 >= inst_count ||
        ins.src1 == kNoVal || ins.src1 >= inst_count ||
        (ins.width != 32u && ins.width != 64u)) {
      if (unhandled_op_count) ++*unhandled_op_count;
      return constant(0u);
    }
    CExpr* a = (ins.op == OP_FP_CMP) ? fp_scalar_operand(ins.src0, ins.width, pc, blk, depth)
                                     : build_val_expr(ins.src0, depth + 1u);
    CExpr* b = (ins.op == OP_FP_CMP) ? fp_scalar_operand(ins.src1, ins.width, pc, blk, depth)
                                     : build_val_expr(ins.src1, depth + 1u);
    if (ins.op == OP_FP_CMP) {
      const CType fp = CType::f(ins.width);
      if (a && !a->type.equals(fp)) a = builder->make_cast(fp, a, pc, blk);
      if (b && !b->type.equals(fp)) b = builder->make_cast(fp, b, pc, blk);
      // Arm floating comparison: equal 0110, less 1000, greater 0010,
      // unordered 0011. Native comparison neither subtracts (infinity -
      // infinity is NaN) nor compares the integer representations of -0/+0.
      // FCMP and FCMPE share NZCV. The signaling bit stays in IR; this C
      // expression does not emulate FPCR trapping or expose FPSR exceptions.
      CExpr* ge_or_unordered = builder->make_ternary(
          builder->make_compare(CCMP_GT, a, b, pc, blk), constant(2u), constant(3u), u32, pc, blk);
      CExpr* ne = builder->make_ternary(
          builder->make_compare(CCMP_LT, a, b, pc, blk), constant(8u), ge_or_unordered, u32, pc, blk);
      return builder->make_ternary(
          builder->make_compare(CCMP_EQ, a, b, pc, blk), constant(6u), ne, u32, pc, blk);
    }
    const CType word = CType::u(ins.width);
    auto bin = [&](CBinaryOp op, CExpr* lhs, CExpr* rhs) {
      return builder->make_binary(op, lhs, rhs, word, pc, blk);
    };
    auto bits = [&](uint64_t v) {
      return builder->make_const_int(v, word, false, true, pc, blk);
    };
    auto flag = [&](CCmpOp cmp, CExpr* lhs, CExpr* rhs, uint32_t bit) {
      return builder->make_ternary(builder->make_compare(cmp, lhs, rhs, pc, blk),
                                   constant(bit), constant(0u), u32, pc, blk);
    };
    a = builder->make_cast(word, a, pc, blk);
    b = builder->make_cast(word, b, pc, blk);
    const bool adc_sbc = (ins.op == OP_FLAG_ADC || ins.op == OP_FLAG_SBC);
    const bool add = (ins.op == OP_FLAG_ADD || ins.op == OP_FLAG_ADC);
    const bool tst = ins.op == OP_FLAG_TST;
    CExpr* sign = bits(1ULL << (ins.width - 1u));
    auto combine = [&](CExpr* lhs, CExpr* rhs) {
      return builder->make_binary(CBIN_BIT_OR, lhs, rhs, u32, pc, blk);
    };
    if (adc_sbc) {
      CExpr* in_flags = build_val_expr(ins.src2, depth + 1u);
      CExpr* c_in_bit = builder->make_binary(
          CBIN_BIT_AND, builder->make_binary(CBIN_SHR, in_flags, constant(1u), u32, pc, blk),
          constant(1u), u32, pc, blk);
      CExpr* c_in_w = builder->make_cast(word, c_in_bit, pc, blk);
      CExpr* b_eff = add ? b : builder->make_unary(CUN_BIT_NOT, b, word, pc, blk);
      CExpr* value = bin(CBIN_ADD, bin(CBIN_ADD, a, b_eff), c_in_w);
      CExpr* n = flag(CCMP_NE, bin(CBIN_BIT_AND, value, sign), bits(0u), 8u);
      CExpr* z = flag(CCMP_EQ, value, bits(0u), 4u);
      CExpr* c = builder->make_ternary(
          builder->make_compare(CCMP_NE, c_in_bit, constant(0u), pc, blk),
          flag(CCMP_LE, value, a, 2u), flag(CCMP_LT, value, a, 2u), u32, pc, blk);
      CExpr* ab = builder->make_unary(CUN_BIT_NOT, bin(CBIN_BIT_XOR, a, b_eff), word, pc, blk);
      CExpr* overflow = bin(CBIN_BIT_AND, bin(CBIN_BIT_AND, ab, bin(CBIN_BIT_XOR, a, value)), sign);
      return combine(combine(n, z), combine(c, flag(CCMP_NE, overflow, bits(0u), 1u)));
    }
    CExpr* value = bin(tst ? CBIN_BIT_AND : add ? CBIN_ADD : CBIN_SUB, a, b);
    CExpr* n = flag(CCMP_NE, bin(CBIN_BIT_AND, value, sign), bits(0u), 8u);
    CExpr* z = flag(CCMP_EQ, value, bits(0u), 4u);
    if (tst) return combine(n, z);
    CExpr* c = add ? flag(CCMP_LT, value, a, 2u) : flag(CCMP_GE, a, b, 2u);
    CExpr* ab = bin(CBIN_BIT_XOR, a, b);
    if (add) ab = builder->make_unary(CUN_BIT_NOT, ab, word, pc, blk);
    CExpr* overflow = bin(CBIN_BIT_AND, bin(CBIN_BIT_AND, ab, bin(CBIN_BIT_XOR, a, value)), sign);
    return combine(combine(n, z), combine(c, flag(CCMP_NE, overflow, bits(0u), 1u)));
  }

  CExpr* build_gp_input_for_fp(uint32_t raw_id, uint8_t read_bits, uint64_t pc,
                              uint32_t blk, uint32_t depth) const {
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (read_bits == 64u && id < inst_count &&
        insts[id].reg_class == REG_CLASS_GP && insts[id].width == 32u) {
      // PR #10060 review (Devin BUG_0002): zero-extend a non-materialized 32-bit
      // constant to 64 bits with a single explicit `(uint64_t)C` cast rather than
      // bare `C` (whose C11 literal type is `int` or `unsigned int`) or `(uint64_t)(uint32_t)C`.
      // Failing input: `(cond ? 1 : 0) + 0xffffffff` evaluated at 32-bit as `0` instead of `0x100000000ULL`.
      // Regression: cpp/tests/test_ir_c_backend_native.cpp (test_negative_const_add_sub_and_shift_sext_readability).
      if (insts[id].op == OP_CONST && (!materialized || materialized[id] == 0u)) {
        const uint64_t v = static_cast<uint64_t>(static_cast<uint32_t>(insts[id].imm));
        const bool prefer_hex = (v >= 0x1000ULL);
        CExpr* c32 = builder->make_const_int(v, CType::u(32u), false, prefer_hex, pc, blk);
        return required_cast(CType::u(64u), c32, pc, blk);
      }
      CExpr* value = build_val_expr(raw_id, depth);
      // A write to Wn zeros the upper half of Xn even if the result's
      // recovered C type happens to be signed.
      return builder->make_cast(CType::u(32u), value, pc, blk);
    }
    return build_val_expr(raw_id, depth);
  }

  CExpr* gp_word_operand(uint32_t id, uint8_t width, uint64_t pc, uint32_t blk, uint32_t depth) const {
    CExpr* value = build_gp_input_for_fp(id, width, pc, blk, depth);
    value = integer_register_bits(value, pc, blk);
    const CType word = CType::u(width);
    // PR #10060 review (Devin BUG_0001): a CEXPR_TERNARY such as `(cond ? 0 : 1)`
    // carries AST type `word` but its printed C11 type is `int`. Never skip the
    // unsigned cast for ternary expressions so `(uint32_t)(cond ? 0 : 1) - 16`
    // stays unsigned width `word` rather than negative `int`.
    if (value && value->kind != CEXPR_TERNARY && value->type.equals(word)) return value;
    return required_cast(word, value, pc, blk);
  }

  // REG-NEON-SCALAR-COPY (test_arm64_neon_fp_struct_ldst_native).
  // LDR S; ADD V.2S; STR S can operate on uint32_t arrays. At -O2 a
  // float* store can leave the caller observing its old integer. Copy
  // exactly the addressed bytes, also for an unaligned normal-memory
  // address. Keep typed fields, promoted slots and volatile accesses.
  CExpr* scalar_vector_copy(const IrInst& ins, CExpr* place, uint8_t bytes,
                            CExpr* value = nullptr) const {
    if (!vector_memory || !neon_helper_mask || (ins.mem_flags & IR_MEM_VOLATILE) ||
        (bytes != 4u && bytes != 8u) || !place || place->kind != CEXPR_DEREF ||
        !place->lhs || place->type.kind != CTYPE_FLOAT || place->type.ptr_depth ||
        place->type.width_bits != bytes * 8u) return nullptr;
    const bool store = ins.op == OP_MEM_STORE;
    if (store && !value) return nullptr;
    // Drop the final typed-pointer cast before forming the byte address.
    CExpr* addr = place->lhs;
    if (addr->kind == CEXPR_CAST && addr->lhs && addr->type.ptr_depth == 1u)
      addr = addr->lhs;
    CExpr* args[] = {required_cast(CType::ptr_to(CType::void_t()), addr, ins.pc, ins.block), value};
    const bool s = bytes == 4u;
    *neon_helper_mask |= store ? (s ? kNeonStoreS : kNeonStoreD) : (s ? kNeonLoadS : kNeonLoadD);
    const auto name = store ? hex::StringView(s ? "__hex_a64_store_s" : "__hex_a64_store_d", 17u)
                            : hex::StringView(s ? "__hex_a64_load_s" : "__hex_a64_load_d", 16u);
    return builder->make_call(name, args, store ? 2u : 1u, store ? CType::void_t() : place->type,
                              ins.pc, ins.block);
  }

  CExpr* build_q_load(const IrInst& ins, uint32_t depth) const {
    CExpr* args[1] = {required_cast(CType::ptr_to(CType::void_t()), build_val_expr(ins.src0, depth + 1u), ins.pc, ins.block)};
    return builder->make_call(hex::StringView("__hex_a64_load_q", 16u), args, 1u, CType::u(128u), ins.pc, ins.block);
  }

  static uint8_t arr_esize(uint8_t arr) {
    switch (arr) {
      case ARR_8B: case ARR_16B: return 8u;
      case ARR_4H: case ARR_8H: return 16u;
      case ARR_2S: case ARR_4S: return 32u;
      case ARR_1D: case ARR_2D: return 64u;
      default: return 0u;
    }
  }

  CExpr* vec_u128_operand(uint32_t id, uint64_t pc, uint32_t blk, uint32_t depth) const {
    CExpr* e = build_val_expr(id, depth);
    if (!e) return builder->make_const_int(0ULL, CType::u(128u), false, false, pc, blk);
    const CType u128 = CType::u(128u);
    if (e->type.ptr_depth > 0u || e->type.kind == CTYPE_PTR) {
      return required_cast(u128, required_cast(CType::u(64u), e, pc, blk), pc, blk);
    }
    if (e->type.kind == CTYPE_FLOAT) {
      const uint8_t fb = (e->type.width_bits == 32u) ? 32u : 64u;
      CExpr* bits = builder->make_bit_cast(CType::u(fb), required_cast(CType::f(fb), e, pc, blk), pc, blk);
      return required_cast(u128, bits, pc, blk);
    }
    if (e->type.kind == CTYPE_CUSTOM &&
        (e->type.custom_name == hex::StringView("hex_vec64_t", 11u) ||
         e->type.custom_name == hex::StringView("hex_vec128_t", 12u))) {
      const uint8_t vb = (e->type.custom_name == hex::StringView("hex_vec64_t", 11u)) ? 64u : 128u;
      CExpr* bits = builder->make_bit_cast(CType::u(vb), e, pc, blk);
      return (vb == 128u) ? bits : required_cast(u128, bits, pc, blk);
    }
    if (e->type.kind == CTYPE_UINT && e->type.width_bits == 128u) return e;
    if (e->type.kind == CTYPE_INT && e->type.width_bits == 128u) return required_cast(u128, e, pc, blk);
    // HEX-AUD-005: Signed 64-bit integer must be cast to uint64_t before widening to
    // unsigned __int128 so negative values do not sign-extend into bits 64..127.
    if (e->type.kind == CTYPE_INT && e->type.width_bits <= 64u) {
      e = required_cast(CType::u(e->type.width_bits), e, pc, blk);
    }
    return required_cast(u128, e, pc, blk);
  }
  CExpr* vec128_extract_scalar_fp(uint32_t raw_id, uint8_t bits, uint64_t pc, uint32_t blk, uint32_t depth) const {
    CExpr* q = vec_u128_operand(raw_id, pc, blk, depth + 1u);
    CExpr* raw_bits = required_cast(CType::u(bits), q, pc, blk);
    return builder->make_bit_cast(CType::f(bits), raw_bits, pc, blk);
  }

  // HEX-AUD-004: Scalar S<->D register overlap on AArch64 is raw bit zero-extension
  // or truncation, NEVER a numeric float<->double value conversion.
  // Failing inputs: aud004_s2d(1.0f,2.0f,1.0) expected 0x3FF0000000000000 (1.0), got 4.0;
  // aud004_d2s(1.5,0.25,1.0f) expected 0x3F800000 (1.0f), got 2.75f.
  // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud004_*).
  CExpr* bridge_scalar_fp_bits(CExpr* e, uint8_t dst_bits, uint64_t pc, uint32_t blk) const {
    if (!e || e->type.ptr_depth != 0u || e->type.kind != CTYPE_FLOAT) return e;
    const uint8_t sb = e->type.width_bits;
    if ((sb == 32u || sb == 64u) && (dst_bits == 32u || dst_bits == 64u) && sb != dst_bits) {
      CExpr* bits = builder->make_bit_cast(CType::u(sb), e, pc, blk);
      CExpr* bridged = required_cast(CType::u(dst_bits), bits, pc, blk);
      return builder->make_bit_cast(CType::f(dst_bits), bridged, pc, blk);
    }
    return e;
  }

  CExpr* fp_scalar_operand(uint32_t raw_id, uint8_t bits, uint64_t pc, uint32_t blk, uint32_t depth) const {
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (vec128_wide && id < inst_count && vec128_wide[id] != 0u && (bits == 32u || bits == 64u)) {
      return vec128_extract_scalar_fp(raw_id, bits, pc, blk, depth);
    }
    CExpr* value = build_val_expr(raw_id, depth + 1u);
    if (!value || (bits != 32u && bits != 64u) || value->type.ptr_depth != 0u) return value;
    if (value->type.kind == CTYPE_FLOAT) {
      if (value->type.width_bits == bits) return value;
      if (value->type.width_bits == 32u || value->type.width_bits == 64u) {
        // S/D views of the same architectural register are bit views, not
        // numeric conversions. Scalar S writes clear bits 32..63.
        const uint8_t sb = value->type.width_bits;
        CExpr* raw = nullptr;
        if (value->kind == CEXPR_BIT_CAST && value->lhs && value->lhs->type.ptr_depth == 0u &&
            value->lhs->type.kind == CTYPE_UINT && value->lhs->type.width_bits == sb) {
          raw = value->lhs;
        } else {
          raw = builder->make_bit_cast(CType::u(sb), value, pc, blk);
        }
        return builder->make_bit_cast(CType::f(bits), required_cast(CType::u(bits), raw, pc, blk), pc, blk);
      }
      return value;
    }
    if (value->type.kind == CTYPE_CUSTOM &&
        (value->type.custom_name == hex::StringView("hex_vec64_t", 11u) ||
         value->type.custom_name == hex::StringView("hex_vec128_t", 12u))) {
      const uint8_t vb = (value->type.custom_name == hex::StringView("hex_vec64_t", 11u)) ? 64u : 128u;
      CExpr* vbits = builder->make_bit_cast(CType::u(vb), value, pc, blk);
      CExpr* dst_bits = (vb == bits) ? vbits : required_cast(CType::u(bits), vbits, pc, blk);
      return builder->make_bit_cast(CType::f(bits), dst_bits, pc, blk);
    }
    if (display_abi_gaps && value->kind == CEXPR_CONST_INT && value->type.kind == CTYPE_UINT &&
        value->type.width_bits >= bits) {
      // MOVI V0.2S, #52, LSL #24 read as S0 is the literal 0x1p-23f. Keep
      // the bit view for NaN and infinity, which have no C99 literal.
      const uint64_t word = bits == 32u ? (value->int_val & 0xffffffffULL) : value->int_val;
      const uint64_t exponent = bits == 32u ? 0x7f800000ULL : 0x7ff0000000000000ULL;
      if ((word & exponent) != exponent) return builder->make_const_float_bits(word, bits == 32u, pc, blk);
    }
    if (value->type.kind == CTYPE_UINT || value->type.kind == CTYPE_INT) {
      // Raw integer bits residing in a V-register (e.g. unsigned __int128 PHI
      // or movi dN, #imm): zero-extend if narrower signed, truncate if wider,
      // then bit-cast to the target scalar FP width.
      CExpr* uval = value;
      if (value->type.kind == CTYPE_INT && value->type.width_bits > 0u && value->type.width_bits < bits) {
        uval = required_cast(CType::u(value->type.width_bits), uval, pc, blk);
      }
      CExpr* dst_bits = required_cast(CType::u(bits), uval, pc, blk);
      return builder->make_bit_cast(CType::f(bits), dst_bits, pc, blk);
    }
    return value;
  }

  CExpr* mask_vec_width(CExpr* v128, uint8_t width, uint64_t pc, uint32_t blk) const {
    if (width == 64u) {
      return required_cast(CType::u(128u), required_cast(CType::u(64u), v128, pc, blk), pc, blk);
    }
    return v128;
  }

  CExpr* build_q_movi(const IrInst& ins, bool want_128) const {


    uint64_t lo = ins.imm;
    switch (ins.vec_arrangement) {
      case ARR_8B: case ARR_16B: lo &= 0xffULL; lo |= lo << 8u; lo |= lo << 16u; lo |= lo << 32u; break;
      case ARR_4H: case ARR_8H: lo &= 0xffffULL; lo |= lo << 16u; lo |= lo << 32u; break;
      case ARR_2S: case ARR_4S: lo &= 0xffffffffULL; lo |= lo << 32u; break;
      case ARR_1D: case ARR_2D: break;
      default: return nullptr;
    }
    auto k64 = [&](uint64_t n) { return builder->make_const_int(n, CType::u(64u), false, true, ins.pc, ins.block); };
    if (!want_128 && ins.width <= 64u) return k64(lo);
    const uint64_t hi = (ins.width == 128u) ? lo : 0ULL;
    const CType u128 = CType::u(128u);
    CExpr* low = required_cast(u128, k64(lo), ins.pc, ins.block);
    if (hi == 0ULL) return low;
    CExpr* high = builder->make_binary(CBIN_SHL,
        required_cast(u128, k64(hi), ins.pc, ins.block),
        builder->make_const_int(64u, CType::u(32u), false, false, ins.pc, ins.block), u128, ins.pc, ins.block);
    return builder->make_binary(CBIN_BIT_OR, high, low, u128, ins.pc, ins.block);
  }

  CExpr* build_inst_rhs(uint32_t idx, uint32_t depth) const {
    if (idx == kNoVal || idx >= inst_count) {
      return builder->make_const_int(0ULL, CType::u(64u), false, false, 0ULL, kNoVal);
    }
    if (depth >= kMaxExprBuildDepth) {
      return make_var_for_inst(idx, insts[idx].pc, insts[idx].block);
    }

    const IrInst& ins = insts[idx];
    const CType ty = resolve_inst_ctype(*builder, insts, inst_count, idx, types, call_abi, false);
    const uint64_t pc = ins.pc;
    const uint32_t blk = ins.block;

    // Recovered magic modulo (`x % C`) overrides the raw subtraction pattern.
    // HEX-AUD-014 & HEX-AUD-008: Sign-extend negative 32-bit signed divisors,
    // reject C == -1 (INT_MIN % -1 UB), and wrap 32-bit signed W-reg result in
    // (uint32_t) so downstream 64-bit uses see zero-extended bits 32..63.
    // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud014_mod_neg3, aud008_mod3_cmp).
    if (magic_divs && magic_divs->get(idx).matched != 0u && magic_divs->get(idx).is_modulo != 0u &&
        magic_divs->get(idx).dividend != kNoVal) {
      const bool is_s = magic_divs->get(idx).is_signed != 0u;
      const uint8_t w = magic_divs->get(idx).width ? magic_divs->get(idx).width : 64u;
      const uint64_t raw_div = magic_divs->get(idx).divisor;
      const bool valid_div = is_s
          ? (static_cast<int64_t>(raw_div) <= -2LL || static_cast<int64_t>(raw_div) >= 2LL)
          : (raw_div >= 2ULL);
      if (valid_div) {
        CExpr* lhs = build_val_expr(magic_divs->get(idx).dividend, depth + 1u);
        const CType div_ty = is_s ? CType::i(w) : CType::u(w);
        lhs = builder->make_cast(div_ty, lhs, pc, blk);
        const uint64_t div_imm = (is_s && w == 32u)
            ? static_cast<uint64_t>(static_cast<int64_t>(static_cast<int32_t>(raw_div)))
            : raw_div;
        const bool prefer_hex = (!is_s && div_imm > static_cast<uint64_t>(INT64_MAX));
        CExpr* rhs = builder->make_const_int(div_imm, div_ty, is_s, prefer_hex, pc, blk);
        CExpr* mod_e = builder->make_binary(CBIN_MOD, lhs, rhs, div_ty, pc, blk);
        if (is_s && w == 32u) {
          return required_cast(CType::u(32u), mod_e, pc, blk);
        }
        return mod_e;
      }
    }

    // ir_expr_simplify.hpp also defines tagged OP_MUL high products. On a
    // matcher miss use the same wide lowering as OP_MULH, not the low half.
    // Regression: test_tagged_mulh_fallback in test_ir_c_backend_native.cpp.
    const bool tagged_mulh = ins.op == OP_MUL &&
        (ins.subop == kMulSubopUmulh || ins.subop == kMulSubopSmulh);
    switch (tagged_mulh ? OP_MULH : ins.op) {
      case OP_PARAM:
        if (!display_abi_gaps && has_pass_entry_vectors &&
            ins.reg_class == REG_CLASS_VEC && ins.imm < 8u &&
            vec128_wide && vec128_wide[idx] != 0u &&
            (!name_table || !name_table->find_var_by_inst(idx))) {
          return make_entry_vec_lane_u128(static_cast<uint32_t>(ins.imm), pc, blk);
        }
        return make_var_for_inst(idx, pc, blk);
      case OP_CALLEE_SAVED:
      case OP_PHI:
        return make_var_for_inst(idx, pc, blk);

      case OP_COPY:
        return build_val_expr(ins.src0, depth + 1u);

      case OP_CONST: {
        const bool is_s = (ins.is_signed_hint != 0u);
        const bool prefer_hex = !is_s && (ins.imm >= 0x1000ULL);
        return builder->make_const_int(ins.imm, ty, is_s, prefer_hex, pc, blk);
      }

      case OP_ADDR_GLOBAL: {
        if (name_table) {
          for (uint32_t c = 0u; c < name_table->call_count; ++c) {
            if (name_table->calls[c].target_addr == ins.imm && name_table->calls[c].name_len > 0u) {
              return builder->make_var(hex::StringView(name_table->calls[c].name, name_table->calls[c].name_len),
                                       CType::ptr_to(CType::void_t()), pc, blk);
            }
          }
        }
        char gbuf[40];
        const uint32_t gn = format_prefixed_hex("g_", ins.imm, gbuf, sizeof(gbuf));
        return builder->make_var(hex::StringView(gbuf, gn), CType::ptr_to(CType::void_t()), pc, blk);
      }

      case OP_ADD:
      case OP_SUB:
      case OP_MUL:
      case OP_AND:
      case OP_OR:
      case OP_XOR: {
        // HEX-AUD-022: Materialize constant-offset SP arithmetic directly from
        // stack_frame/in_sp so negative SP deltas never emit pointer-overflow UB.
        if ((ins.op == OP_ADD || ins.op == OP_SUB) &&
            (ins.reg_class == REG_CLASS_SP || caller_stack_in_sp) &&
            has_sp_off && has_sp_off[idx] != 0u) {
          if (CExpr* sp_e = build_sp_const_expr(sp_off ? sp_off[idx] : 0LL, pc, blk)) {
            return sp_e;
          }
        }
        const auto op = ins.op == OP_ADD ? CBIN_ADD : ins.op == OP_SUB ? CBIN_SUB :
                        ins.op == OP_MUL ? CBIN_MUL : ins.op == OP_AND ? CBIN_BIT_AND :
                        ins.op == OP_OR ? CBIN_BIT_OR : CBIN_BIT_XOR;
        // #10016: a dynamic SP offset is a byte count. Route it through
        // the same integer operands and explicit result cast as a GP address.
        // See test_dynamic_sp_pointer_assignment.
        const bool dynamic_sp = ins.reg_class == REG_CLASS_SP && ins.width == 64u &&
                                (ins.op == OP_ADD || ins.op == OP_SUB);
        if (dynamic_sp || (ins.reg_class == REG_CLASS_GP && (ins.width == 32u || ins.width == 64u))) {
          const CType word = CType::u(ins.width);
          CBinaryOp eff_op = op;
          CExpr* lhs = nullptr;
          CExpr* rhs = nullptr;
          // Z3-proved modular identity (tools/validation/cast-expr-simplify-proof.py):
          // For unsigned w-bit wraparound arithmetic (w in {32, 64}) and k in [1, 0x100000],
          // x + (-k mod 2^w) == x - k (mod 2^w), and x - (-k mod 2^w) == x + k (mod 2^w).
          auto small_neg_const = [&](uint32_t raw_id, uint64_t* out_mag) -> bool {
            const uint32_t cid = follow_copies(insts, inst_count, raw_id);
            if (cid == kNoVal || cid >= inst_count || insts[cid].op != OP_CONST) return false;
            if (materialized && materialized[cid] != 0u) return false;
            const uint64_t raw = (ins.width == 32u)
                                     ? static_cast<uint64_t>(static_cast<uint32_t>(insts[cid].imm))
                                     : insts[cid].imm;
            const uint64_t mag = (ins.width == 32u)
                                     ? static_cast<uint64_t>(0u - static_cast<uint32_t>(raw))
                                     : (0ULL - raw);
            if (mag >= 1ULL && mag <= 0x100000ULL) {
              *out_mag = mag;
              return true;
            }
            return false;
          };
          auto make_norm_rhs = [&](CExpr* lhs_e, uint64_t mag) -> CExpr* {
            CExpr* c = builder->make_const_int(mag, CType::i(32u), false, mag >= 0x1000ULL, pc, blk);
            if (!lhs_e || lhs_e->kind == CEXPR_CONST_INT || lhs_e->kind == CEXPR_TERNARY ||
                lhs_e->kind == CEXPR_COMPARE) {
              return required_cast(word, c, pc, blk);
            }
            return c;
          };
          uint64_t neg_mag = 0ULL;
          if ((ins.op == OP_ADD || ins.op == OP_SUB) && small_neg_const(ins.src1, &neg_mag)) {
            eff_op = (ins.op == OP_ADD) ? CBIN_SUB : CBIN_ADD;
            lhs = gp_word_operand(ins.src0, ins.width, pc, blk, depth + 1u);
            rhs = make_norm_rhs(lhs, neg_mag);
          } else if (ins.op == OP_ADD && small_neg_const(ins.src0, &neg_mag)) {
            eff_op = CBIN_SUB;
            lhs = gp_word_operand(ins.src1, ins.width, pc, blk, depth + 1u);
            rhs = make_norm_rhs(lhs, neg_mag);
          } else {
            lhs = gp_word_operand(ins.src0, ins.width, pc, blk, depth + 1u);
            rhs = gp_word_operand(ins.src1, ins.width, pc, blk, depth + 1u);
          }
          CExpr* value = builder->make_binary(eff_op, lhs, rhs, word, pc, blk);
          // C arithmetic is modulo the architectural register width, even
          // when inferred locals are signed or a pointer. A64 offsets are bytes.
          if (ins.width == 64u && (ty.ptr_depth > 0u || ty.kind == CTYPE_PTR)) {
            return required_cast(ty, value, pc, blk);
          }
          return value;
        }
        return builder->make_binary(op, build_val_expr(ins.src0, depth + 1u),
                                    build_val_expr(ins.src1, depth + 1u), ty, pc, blk);
      }
      case OP_UDIV:
      case OP_SDIV: {
        const uint8_t bits = ins.width == 32u ? 32u : 64u;
        const CType word = CType::u(bits);
        CExpr* a = gp_word_operand(ins.src0, bits, pc, blk, depth + 1u);
        CExpr* b = gp_word_operand(ins.src1, bits, pc, blk, depth + 1u);
        auto k = [&](uint64_t v) { return builder->make_const_int(v, word, false, true, pc, blk); };
        CExpr* div_zero = builder->make_compare(CCMP_EQ, b, k(0u), pc, blk);
        CExpr* quotient = nullptr;
        if (ins.op == OP_SDIV) {
          const CType signed_word = CType::i(bits);
          CExpr* q = builder->make_binary(CBIN_DIV, required_cast(signed_word, a, pc, blk),
                                          required_cast(signed_word, b, pc, blk), signed_word, pc, blk);
          const uint64_t sign = 1ULL << (bits - 1u);
          CExpr* overflow = builder->make_binary(CBIN_LOG_AND,
              builder->make_compare(CCMP_EQ, a, k(sign), pc, blk),
              builder->make_compare(CCMP_EQ, b, k(bits == 32u ? 0xffffffffULL : ~0ULL), pc, blk),
              CType::bool_t(), pc, blk);
          quotient = builder->make_ternary(overflow, k(sign), required_cast(word, q, pc, blk), word, pc, blk);
        } else {
          quotient = builder->make_binary(CBIN_DIV, a, b, word, pc, blk);
        }
        // AArch64 returns zero on division by zero and MIN on signed MIN/-1.
        return builder->make_ternary(div_zero, k(0u), quotient, word, pc, blk);
      }
      case OP_SHL:
      case OP_LSR:
      case OP_ASR: {
        const uint8_t bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const CType uty = CType::u(bits);
        const bool arithmetic = ins.op == OP_ASR;
        const CType operand_ty = arithmetic ? CType::i(bits) : uty;
        // Enforce the operation's width and signedness independently of
        // inferred local types: left shifting signed or right shifting a
        // wider/signed operand does not model the corresponding A64 shift.
        // A pointer-typed carrier (e.g. a call result also used as an address)
        // must first become its 64-bit register bits; casting a pointer
        // directly to a narrower integer is UB and rejected by
        // -Werror=pointer-to-int-cast (PR #10014 review: LSR/ASR W of a
        // shared X0 address).
        // REG-SELECT-SHIFT (test_arm64_select_roundtrip_native): CSEL X
        // followed by ASR of -2 by 1 must give -1, not INT64_MAX. The
        // printed arms can be unsigned hex, or plain int (5 << 40 is UB).
        // Elide only on an exact C type match, never on the IR annotation.
        CExpr* lhs = required_cast(
            operand_ty, integer_register_bits(build_val_expr(ins.src0, depth + 1u), pc, blk), pc, blk);
        CExpr* rhs = build_val_expr(ins.src1, depth + 1u);
        const uint64_t shift_mask = static_cast<uint64_t>(bits - 1u);
        const uint32_t rhs_id = follow_copies(insts, inst_count, ins.src1);
        if (rhs_id != kNoVal && rhs_id < inst_count && insts[rhs_id].op == OP_CONST) {
          rhs = builder->make_const_int(insts[rhs_id].imm & shift_mask, CType::u(32u), false, false, pc, blk);
        } else {
          // REG-SELECT-SHIFT: DEC_SHIFTV already masks the count in SSA.
          // Only a visible AND with the exact mask proves the bound here.
          // A different mask (e.g. 63 for LSL W) still needs truncation.
          // See cast-expr-simplify-proof.py and test_arm64_select_roundtrip_native.
          const bool masked = display_abi_gaps && (bits == 32u || bits == 64u) &&
              rhs && rhs->kind == CEXPR_BINARY && rhs->op == CBIN_BIT_AND &&
              rhs->rhs && rhs->rhs->kind == CEXPR_CONST_INT && rhs->rhs->int_val == shift_mask;
          if (!masked) {
            CExpr* rhs_u = builder->make_cast(CType::u(32u), rhs, pc, blk);
            rhs = builder->make_binary(
                CBIN_BIT_AND, rhs_u,
                builder->make_const_int(shift_mask, CType::u(32u), false, false, pc, blk),
                CType::u(32u), pc, blk);
          }
        }
        CExpr* shifted = builder->make_binary(ins.op == OP_SHL ? CBIN_SHL : CBIN_SHR,
                                              lhs, rhs, operand_ty, pc, blk);
        // W writes clear the high 32 bits even if an X read uses the result.
        return arithmetic && bits < 64u ? builder->make_cast(uty, shifted, pc, blk) : shifted;
      }

      case OP_NEG:
        if (ins.reg_class == REG_CLASS_GP && (ins.width == 32u || ins.width == 64u)) {
          return builder->make_unary(CUN_NEG, gp_word_operand(ins.src0, ins.width, pc, blk, depth + 1u),
                                     CType::u(ins.width), pc, blk);
        }
        return builder->make_unary(CUN_NEG, build_val_expr(ins.src0, depth + 1u), ty, pc, blk);
      case OP_FP_NEG:
        return builder->make_unary(CUN_NEG, fp_scalar_operand(ins.src0, ins.width, pc, blk, depth), ty, pc, blk);

      case OP_NOT: {
        // ~x is evaluated in the promoted type of x: an X-register NOT of a value that
        // was typed as a 32-bit integer must widen first, or the high half is lost.
        if (ins.reg_class == REG_CLASS_GP && (ins.width == 32u || ins.width == 64u)) {
          CExpr* operand = gp_word_operand(ins.src0, ins.width, pc, blk, depth + 1u);
          // Guard REG-NARROW-NOT (FINDINGS.md S5, f_int_expr_9@O2): the result is
          // the whole W/X word, never `ty`. A UXTB/UXTH/SXTB/SXTH/UXTW/SXTW reader
          // makes type inference call the NOT value uint8_t etc.; with that
          // annotation the printer sees `(uint8_t)<uint8_t>` and drops the cast.
          // Failing input: mvn w8,w1; cmp w0,w8,uxtb; cset w0,lo with w0 = 0,
          // w1 = 0xff: expected 0 (0 < 0x00), got 1 (0 < 0xffffff00).
          // Regression: check_narrow_not_extension in test_ir_c_semantics_native.cpp.
          // Proof: prove_narrow_not_extension in cast-expr-simplify-proof.py.
          return builder->make_unary(CUN_BIT_NOT, operand, CType::u(ins.width), pc, blk);
        }
        CExpr* operand = build_val_expr(ins.src0, depth + 1u);
        return builder->make_unary(CUN_BIT_NOT, operand, ty, pc, blk);
      }

      case OP_SEXT: {
        CExpr* src = build_val_expr(ins.src0, depth + 1u);
        const uint8_t dst_bits =
            (ins.width == 8u || ins.width == 16u || ins.width == 32u || ins.width == 64u)
                ? ins.width
                : 64u;
        const uint8_t src_bits =
            (ins.imm == 8ULL || ins.imm == 16ULL || ins.imm == 32ULL)
                ? static_cast<uint8_t>(ins.imm)
                : 0u;
        if (ins.reg_class == REG_CLASS_GP && src &&
            src->type.kind == CTYPE_FLOAT && src->type.ptr_depth == 0u) {
          // Guard PR1-SEXT-FP-BITS (PR #10060 HeyDeer review):
          // AArch64 GP OP_SEXT (SXTB/SXTH/SXTW or shift-pair fold ASR(SHL(x, w-sb), w-sb))
          // sign-extends raw GP register bits, never numeric float-to-int conversion.
          // Failing input: float-typed GP register holding 1.0f (0x3f800000), shl 24 + asr 24
          // expected 0; numeric (int8_t)1.0f produced 1.
          // Regression: cpp/tests/test_ir_c_backend_native.cpp (test_negative_const_add_sub_and_shift_sext_readability).
          src = integer_register_bits(src, pc, blk);
        }
        if (src_bits > 0u && src_bits < dst_bits) {
          if (ins.reg_class == REG_CLASS_GP && src &&
              (src->type.ptr_depth > 0u || src->type.kind == CTYPE_PTR)) {
            // Take the low address bits without narrowing a C pointer directly.
            const CType uptr = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
            const CType narrow = CType::u(src_bits);
            const CType wide = CType::i(64u);
            CExpr* low = required_cast(narrow, required_cast(uptr, src, pc, blk), pc, blk);
            const uint64_t sign = uint64_t{1u} << (src_bits - 1u);
            CExpr* biased = builder->make_binary(CBIN_BIT_XOR, low,
                builder->make_const_int(sign, narrow, false, false, pc, blk), narrow, pc, blk);
            // Bias then subtract in signed 64-bit range (including SXTB/H W).
            // This avoids an out-of-range unsigned-to-signed narrow C cast.
            CExpr* extended = builder->make_binary(CBIN_SUB, required_cast(wide, biased, pc, blk),
                builder->make_const_int(sign, wide, true, false, pc, blk), wide, pc, blk);
            // HEX-AUD-008: 32-bit SXTB/SXTH Wd zero-extends bits 32..63 on AArch64.
            // Failing input: aud008_sxtb_cmp(0x80, 0xFFFFFF80) expected 1, got 0.
            // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud008_sxtb_*).
            return dst_bits == 64u ? extended : required_cast(CType::u(dst_bits), extended, pc, blk);
          }
          src = builder->make_cast(CType::i(src_bits), src, pc, blk);
        }
        CExpr* sext_e = builder->make_cast(CType::i(dst_bits), src, pc, blk);
        return (dst_bits == 32u) ? required_cast(CType::u(32u), sext_e, pc, blk) : sext_e;
      }
      case OP_ZEXT: {
        CExpr* src = build_val_expr(ins.src0, depth + 1u);
        if (ins.reg_class == REG_CLASS_GP && src &&
            src->type.kind == CTYPE_FLOAT && src->type.ptr_depth == 0u) {
          // Guard PR1-ZEXT-FP-BITS (PR #10060 HeyDeer review):
          // AArch64 GP OP_ZEXT (UXTB/UXTH/UXTW) zero-extends raw GP register bits,
          // never numeric float-to-int conversion.
          // Failing input: float-typed GP register holding 1.0f (0x3f800000), uxtb
          // expected 0; numeric (uint8_t)1.0f produced 1.
          // Regression: cpp/tests/test_ir_c_backend_native.cpp (test_negative_const_add_sub_and_shift_sext_readability).
          src = integer_register_bits(src, pc, blk);
        }
        const uint8_t src_bits =
            (ins.imm == 8ULL || ins.imm == 16ULL || ins.imm == 32ULL)
                ? static_cast<uint8_t>(ins.imm)
                : 0u;
        if (src_bits > 0u) {
          if (ins.reg_class == REG_CLASS_GP && src &&
              (src->type.ptr_depth > 0u || src->type.kind == CTYPE_PTR)) {
            // A narrow GP read takes low address bits. Bridge through the C
            // implementation's pointer-sized integer before narrowing.
            const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
            src = required_cast(uptr_ty, src, pc, blk);
            return required_cast(CType::u(src_bits), src, pc, blk);
          }
          return builder->make_cast(CType::u(src_bits), src, pc, blk);
        }
        return builder->make_cast(ty, src, pc, blk);
      }
      case OP_FP_SCVTF:
      case OP_FP_UCVTF: {
        const bool is_signed = ins.op == OP_FP_SCVTF;
        const uint8_t gp_bits = static_cast<uint8_t>(ins.imm);
        if ((gp_bits != 32u && gp_bits != 64u) ||
            (ins.width != 32u && ins.width != 64u) || ins.subop > gp_bits) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        CExpr* src = build_gp_input_for_fp(ins.src0, gp_bits, pc, blk, depth + 1u);
        // The opcode fixes the interpretation; type inference is only a hint.
        if (is_signed && gp_bits == 32u) {
          src = builder->make_cast(CType::u(32u), src, pc, blk);
        }
        src = builder->make_cast(is_signed ? CType::i(gp_bits) : CType::u(gp_bits), src, pc, blk);
        const CType dst = CType::f(ins.width);
        CExpr* result = builder->make_cast(dst, src, pc, blk);
        if (ins.subop == 0u) return result;
        // Scaling by 2^-fracbits is exact in S/D for every representable
        // W/X input: nonzero results are normal, with no exponent overflow.
        // The rounding of the converted significand is therefore unchanged.
        // This has the same scalar FP environment contract as the unscaled
        // conversion above; it does not model FPCR/FPSR or upper lane effects.
        const bool single = ins.width == 32u;
        const uint64_t factor_bits = single
            ? static_cast<uint64_t>(127u - ins.subop) << 23u
            : static_cast<uint64_t>(1023u - ins.subop) << 52u;
        CExpr* factor = builder->make_const_float_bits(factor_bits, single, pc, blk);
        return builder->make_binary(CBIN_MUL, result, factor, dst, pc, blk);
      }

      case OP_FP_CVT:
        if ((ins.imm == 32u || ins.imm == 64u) && (ins.width == 32u || ins.width == 64u)) {
          return builder->make_cast(CType::f(ins.width),
              builder->make_cast(CType::f(static_cast<uint8_t>(ins.imm)),
                                 fp_scalar_operand(ins.src0, static_cast<uint8_t>(ins.imm), pc, blk, depth), pc, blk), pc, blk);
        }
        if (unhandled_op_count) ++*unhandled_op_count;
        return make_var_for_inst(idx, pc, blk);

      case OP_FP_FCVTZS:
      case OP_FP_FCVTZU: {
        if ((ins.imm != 32u && ins.imm != 64u) ||
            (ins.width != 32u && ins.width != 64u) || ins.subop > 4u) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        if (uses_arm64_fp_to_int) *uses_arm64_fp_to_int = true;
        const bool is_signed = ins.op == OP_FP_FCVTZS;
        CExpr* args[4] = {
            builder->make_cast(CType::f(static_cast<uint8_t>(ins.imm)),
                               fp_scalar_operand(ins.src0, static_cast<uint8_t>(ins.imm), pc, blk, depth), pc, blk),
            builder->make_const_int(ins.width, CType::u(32u), false, false, pc, blk),
            builder->make_const_int(is_signed, CType::u(32u), false, false, pc, blk),
            builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk),
        };
        // HEX-AUD-008: 32-bit FCVTZS Wd zero-extends bits 32..63 into Xd.
        // Failing input: aud008_fcvtzs_cmp(0, 0xFFFFFFFB, -5.0f) expected 1, got 0.
        // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud008_fcvtzs_cmp).
        const CType result_ty = (is_signed && ins.width == 64u) ? CType::i(64u) : CType::u(ins.width);
        CExpr* call = builder->make_call(hex::StringView("__hex_a64_fp_to_int", 19u), args, 4u,
                                        CType::u(64u), pc, blk);
        return builder->make_cast(result_ty, call, pc, blk);
      }

      case OP_FP_ADD:
        return builder->make_binary(CBIN_ADD, fp_scalar_operand(ins.src0, ins.width, pc, blk, depth),
                                    fp_scalar_operand(ins.src1, ins.width, pc, blk, depth), ty, pc, blk);
      case OP_FP_SUB:
        return builder->make_binary(CBIN_SUB, fp_scalar_operand(ins.src0, ins.width, pc, blk, depth),
                                    fp_scalar_operand(ins.src1, ins.width, pc, blk, depth), ty, pc, blk);
      case OP_FP_MUL:
        return builder->make_binary(CBIN_MUL, fp_scalar_operand(ins.src0, ins.width, pc, blk, depth),
                                    fp_scalar_operand(ins.src1, ins.width, pc, blk, depth), ty, pc, blk);
      case OP_FP_DIV:
        return builder->make_binary(CBIN_DIV, fp_scalar_operand(ins.src0, ins.width, pc, blk, depth),
                                    fp_scalar_operand(ins.src1, ins.width, pc, blk, depth), ty, pc, blk);
      case OP_FP_MOV: {
        if (ins.subop == FP_MOV_IMM || ins.src0 == kNoVal) {
          if (ins.width == 32u || ins.width == 64u) {
            return builder->make_const_float_bits(ins.imm, ins.width == 32u, pc, blk);
          }
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        if (ins.subop == FP_MOV_REG) {
          return fp_scalar_operand(ins.src0, ins.width, pc, blk, depth);
        }
        // Bit-preserving moves between the GP and FP register files.
        const bool to_fp = (ins.subop == FP_MOV_FROM_GP);
        const uint8_t fp_bits = to_fp ? ins.width : static_cast<uint8_t>(ins.imm);
        if ((fp_bits != 32u && fp_bits != 64u) || fp_bits != ins.width) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        CExpr* src = to_fp ? build_gp_input_for_fp(ins.src0, fp_bits, pc, blk, depth + 1u)
                           : fp_scalar_operand(ins.src0, fp_bits, pc, blk, depth);
        if (!src) return nullptr;
        if (!to_fp && src->type.ptr_depth == 0u && src->type.kind == CTYPE_FLOAT &&
            src->type.width_bits != fp_bits &&
            (src->type.width_bits == 32u || src->type.width_bits == 64u)) {
          // The register lane holds the other width's bits: a scalar FP
          // write of S zeroes bits 32..63 of D, and reading S of a D value
          // takes its low 32 bits. Move the source's own bits, then
          // zero-extend or truncate them; never convert the number.
          const uint32_t sb = src->type.width_bits;
          CExpr* bits = builder->make_bit_cast(CType::u(sb), builder->make_cast(CType::f(sb), src, pc, blk), pc, blk);
          CExpr* r = builder->make_cast(CType::u(fp_bits), bits, pc, blk);
          if (r) r->flags |= kCExprFlagKeepCast;
          return r;
        }
        const CType from = to_fp ? CType::u(fp_bits) : CType::f(fp_bits);
        const CType to = to_fp ? CType::f(fp_bits) : CType::u(fp_bits);
        return builder->make_bit_cast(to, builder->make_cast(from, src, pc, blk), pc, blk);
      }

      case OP_FLAG_ADD:
      case OP_FLAG_SUB:
      case OP_FLAG_ADC:
      case OP_FLAG_SBC:
      case OP_FLAG_TST:
      case OP_FP_CMP:
        return build_nzcv_rhs(ins, depth);

      case OP_FLAG_CCMP: {
        const CType u32 = CType::u(32u);
        const uint32_t cmp = follow_copies(insts, inst_count, ins.src1);
        const uint32_t imm = follow_copies(insts, inst_count, ins.src2);
        if (cmp == kNoVal || cmp >= inst_count || !is_flags_value(cmp) ||
            imm == kNoVal || imm >= inst_count || insts[imm].op != OP_CONST) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return builder->make_const_int(0ULL, u32, false, false, pc, blk);
        }
        CExpr* cond = build_nzcv_condition(ins.src0, ins.subop, pc, blk, depth + 1u);
        CExpr* hit = build_val_expr(cmp, depth + 1u);
        CExpr* miss = builder->make_const_int(insts[imm].imm & 15u, u32, false, false, pc, blk);
        return builder->make_ternary(cond, hit, miss, u32, pc, blk);
      }

      case OP_MULH: {
        if (ins.width != 64u || (ins.subop != 1u && ins.subop != 2u)) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        const bool is_signed = ins.subop == 2u;
        const CType wide = is_signed ? CType::i(128u) : CType::u(128u);
        const CType word = is_signed ? CType::i(64u) : CType::u(64u);
        auto operand = [&](uint32_t id) {
          CExpr* value = build_gp_input_for_fp(id, 64u, pc, blk, depth + 1u);
          return required_cast(wide, required_cast(word, value, pc, blk), pc, blk);
        };
        CExpr* prod = builder->make_binary(CBIN_MUL, operand(ins.src0), operand(ins.src1), wide, pc, blk);
        // Shift an unsigned 128-bit representation, including negative signed products.
        CExpr* hi = builder->make_binary(CBIN_SHR, required_cast(CType::u(128u), prod, pc, blk),
            builder->make_const_int(64u, CType::u(32u), false, false, pc, blk), CType::u(128u), pc, blk);
        return required_cast(CType::u(64u), hi, pc, blk);
      }

      case OP_SELECT:
      case OP_FP_SELECT: {
        if (display_abi_gaps && ins.op == OP_SELECT) {
          // A64W-R3-003: FCMP S0,S1; CSET W0,GT should display fa1 > fa2.
          // Only discard a single-use flags lookup on two pure inputs. Match
          // the effective condition after CSET inversion, including unordered
          // (NZCV=3), since e.g. ARM LT accepts NaN but C '<' does not.
          // Exhaustive predicate check: wave3-wasm-engine-bridge.test.mjs.
          if (ins.width == 32u && ins.reg_class == REG_CLASS_GP && ins.subop < 14u &&
              ins.src0 < idx && value_uses && value_uses[ins.src0] == 1u) {
            const auto& fl = insts[ins.src0];
            auto param = [&](uint32_t v) {
              return v < ins.src0 && !insts[v].dead && insts[v].op == OP_PARAM &&
                     insts[v].reg_class == REG_CLASS_VEC;
            };
            auto bit = [&](uint32_t v) -> unsigned {
              v = follow_copies(insts, inst_count, v);
              return v < idx && !insts[v].dead && insts[v].op == OP_CONST &&
                     insts[v].width == 32u && insts[v].imm <= 1u
                         ? static_cast<unsigned>(insts[v].imm) : 2u;
            };
            if (fl.op == OP_FP_CMP && !fl.dead && fl.block == blk &&
                (fl.width == 32u || fl.width == 64u) && param(fl.src0) && param(fl.src1) &&
                bit(ins.src1) + bit(ins.src2) == 1u) {
              const uint8_t cc = static_cast<uint8_t>(ins.subop ^ bit(ins.src2));
              constexpr uint16_t eq = 1u << 6, lt = 1u << 8, gt = 1u << 2, un = 1u << 3;
              const auto outcomes = kConditionMasks[cc] & (eq | lt | gt | un);
              auto compare = [&](CCmpOp op) {
                auto* a = fp_scalar_operand(fl.src0, fl.width, fl.pc, blk, depth);
                auto* b = fp_scalar_operand(fl.src1, fl.width, fl.pc, blk, depth);
                auto* result = builder->make_compare(op, a, b, fl.pc, blk);
                return required_cast(CType::u(32u), result, pc, blk);
              };
              switch (outcomes) {
                case eq: return compare(CCMP_EQ);
                case lt | gt | un: return compare(CCMP_NE);
                case lt: return compare(CCMP_LT);
                case gt: return compare(CCMP_GT);
                case lt | eq: return compare(CCMP_LE);
                case gt | eq: return compare(CCMP_GE);
              }
            }
          }
          const auto p = match_display_ccmp_cset(insts, inst_count, value_uses, idx);
          if (p.flag != kNoVal) {
            CExpr* gate = build_folded_cmp_expr(p.gate, pc, blk, depth + 1u);
            CExpr* hit = build_folded_cmp_expr(p.hit, pc, blk, depth + 1u);
            if (gate && hit) {
              // (G ? H : 0) is G && H; (G ? H : 1) is !G || H.
              if (p.fallback) gate = builder->negate_cond(gate, pc, blk);
              // REG-CCMP-FIXED-GP: a Boolean expression still defines a W
              // register. Preserve that type for fixed variadic parameters.
              auto* result = builder->make_binary(p.fallback ? CBIN_LOG_OR : CBIN_LOG_AND,
                                                  gate, hit, CType::bool_t(), pc, blk);
              return required_cast(CType::u(32u), result, pc, blk);
            }
          }
        }
        CExpr* cond = nullptr;
        if (select_cmps && select_cmps->get(idx).op != CMP_NONE) {
          cond = build_folded_cmp_expr(select_cmps->get(idx), pc, blk, depth + 1u);
        }
        if (!cond) {
          const uint32_t cid = follow_copies(insts, inst_count, ins.src0);
          if (is_flags_value(cid)) {
            cond = build_nzcv_condition(cid, ins.subop, pc, blk, depth);
          } else {
            // A plain value used as the condition (truthiness).
            cond = build_val_expr(ins.src0, depth + 1u);
          }
        }
        // SSA operand order (ir_ssa.cpp DEC_COND_SEL / DEC_FP_CSEL):
        //   src0 = NZCV flags, src1 = value if cond holds, src2 = value otherwise.
        if (vec128_wide && vec128_wide[idx]) {
          CExpr* t_expr = vec_u128_operand(ins.src1, pc, blk, depth + 1u);
          CExpr* f_expr = vec_u128_operand(ins.src2, pc, blk, depth + 1u);
          return builder->make_ternary(cond, t_expr, f_expr, CType::u(128u), pc, blk);
        }
        const bool scalar_fp_sel = (ins.op == OP_FP_SELECT && (ins.width == 32u || ins.width == 64u));
        // HEX-AUD-009: 32-bit GP CSEL Wd masks both arms to uint32_t so upper 32 bits
        // of 64-bit operands are zeroed per ARM ARM C1.2.4.
        // Failing input: aud009_csel32(0, 0x1122334455667788, 0, 0x55667788) expected 1, got 0.
        // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud009_csel32).
        const bool gp_w32_sel = (ins.op == OP_SELECT && ins.reg_class == REG_CLASS_GP && ins.width == 32u);
        CExpr* t_expr = scalar_fp_sel ? fp_scalar_operand(ins.src1, ins.width, pc, blk, depth)
                      : gp_w32_sel    ? gp_word_operand(ins.src1, 32u, pc, blk, depth + 1u)
                                      : build_val_expr(ins.src1, depth + 1u);
        CExpr* f_expr = scalar_fp_sel ? fp_scalar_operand(ins.src2, ins.width, pc, blk, depth)
                      : gp_w32_sel    ? gp_word_operand(ins.src2, 32u, pc, blk, depth + 1u)
                                      : build_val_expr(ins.src2, depth + 1u);
        // PR #10061 review 4906646401: a 64-bit GP CSEL Xd of W-written arms
        // (`ldrsh w2` typed int16_t) yields the zero-extended registers, so a
        // signed or sub-32-bit arm type goes through uint32_t, exactly as an
        // address index does. Review 4906710900: C's conditional operator
        // converts both arms to their common type, which would turn an
        // X-written `int16_t` arm into uint32_t as well; once an arm is
        // normalized, each arm is converted to the 64-bit result on its own.
        // Review 4906744590: the decision follows each arm's write width, not
        // the result type; for a pointer result an integer arm converts
        // through uintptr_t and pointer arms keep their value.
        if (ins.op == OP_SELECT && ins.reg_class == REG_CLASS_GP && ins.width == 64u) {
          CExpr* t_norm = normalize_address_index(t_expr, ins.src1, pc, blk);
          CExpr* f_norm = normalize_address_index(f_expr, ins.src2, pc, blk);
          if (t_norm != t_expr || f_norm != f_expr) {
            const bool ty_ptr = ty.ptr_depth > 0u || ty.kind == CTYPE_PTR || ty.kind == CTYPE_FUNC_PTR;
            if (ty_ptr) {
              const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
              const auto arm_to_ptr = [&](CExpr* arm) -> CExpr* {
                const bool arm_ptr = arm != nullptr &&
                                     (arm->type.ptr_depth > 0u || arm->type.kind == CTYPE_PTR ||
                                      arm->type.kind == CTYPE_FUNC_PTR);
                return required_cast(ty, arm_ptr ? arm : required_cast(uptr_ty, arm, pc, blk), pc, blk);
              };
              t_expr = arm_to_ptr(t_norm);
              f_expr = arm_to_ptr(f_norm);
            } else {
              const bool ty_int64 = (ty.kind == CTYPE_INT || ty.kind == CTYPE_UINT) && ty.width_bits == 64u;
              const CType wide = ty_int64 ? ty : CType::u(64u);
              t_expr = required_cast(wide, t_norm, pc, blk);
              f_expr = required_cast(wide, f_norm, pc, blk);
            }
          }
        }
        // REG-SELECT-SHIFT: CSET W,LO is (uint32_t)(a < b). Keep the W
        // conversion for a following LSL by 31. Invert only a folded integer
        // comparison: ordered FP predicates are not complements for NaN.
        // Proof and execution: cast-expr-simplify-proof.py, test_arm64_select_roundtrip_native.
        if (display_abi_gaps && gp_w32_sel && select_cmps &&
            select_cmps->get(idx).op != CMP_NONE && select_cmps->get(idx).flag_inst < inst_count &&
            insts[select_cmps->get(idx).flag_inst].op != OP_FP_CMP &&
            cond && cond->kind == CEXPR_COMPARE &&
            t_expr && f_expr && t_expr->kind == CEXPR_CONST_INT && f_expr->kind == CEXPR_CONST_INT &&
            t_expr->int_val <= 1u && f_expr->int_val == 1u - t_expr->int_val) {
          if (!t_expr->int_val) cond = builder->negate_cond(cond, pc, blk);
          return required_cast(CType::u(32u), cond, pc, blk);
        }
        const CType sel_ty = gp_w32_sel ? CType::u(32u) : ty;
        if (!scalar_fp_sel && !gp_w32_sel) {
          t_expr = coerce_assign_rhs(sel_ty, t_expr, pc, blk, ins.src1);
          f_expr = coerce_assign_rhs(sel_ty, f_expr, pc, blk, ins.src2);
        }
        // !(a <= b) ? x : y is exactly (a <= b) ? y : x, NaN included.
        if (display_abi_gaps && cond && cond->kind == CEXPR_UNARY && cond->op == CUN_LOG_NOT &&
            cond->lhs && cond->lhs->kind == CEXPR_COMPARE)
          return builder->make_ternary(cond->lhs, f_expr, t_expr, sel_ty, pc, blk);
        return builder->make_ternary(cond, t_expr, f_expr, sel_ty, pc, blk);
      }

      case OP_ATOMIC_LOAD:
      case OP_ATOMIC_STORE:
        return build_atomic_access(idx, depth);

      case OP_ATOMIC_RMW:
        return build_atomic_rmw_expr(idx, depth);

      case OP_ATOMIC_CAS:
        return build_atomic_diag_expr(idx, depth);

      case OP_MEM_LOAD:
      case OP_LOAD: {
        if (vec128_wide && vec128_wide[idx]) return build_q_load(ins, depth);
        const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
        const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
        const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
        const CType upg_ty = (upgraded_var_types && idx < inst_count)
                                 ? upgraded_var_types->get(idx)
                                 : CType::unknown();
        const CType eff_ty = (upg_ty.kind != CTYPE_UNKNOWN) ? upg_ty : ty;
        const CType* ptr_override =
            (bytes == 8u && !is_fp && eff_ty.ptr_depth > 0u) ? &eff_ty : nullptr;
        if (ptr_override) {
          const PromotedStackSlot* slot = find_stack_slot(ins.src0);
          if (slot && slot->mem_bytes == bytes && slot->type.ptr_depth == 0u &&
              slot->type.width_bits == 64u &&
              (slot->type.kind == CTYPE_UINT || slot->type.kind == CTYPE_INT)) {
            // Keep the stack slot as raw bits; only convert this typed load.
            CExpr* bits = builder->make_var(hex::StringView(slot->name, slot->name_len),
                                            slot->type, pc, blk);
            if (slot->type.kind == CTYPE_INT) bits = required_cast(CType::u(64u), bits, pc, blk);
            return required_cast(*ptr_override, bits, pc, blk);
          }
          // PR #10061 review 4905572451: when the base is declared as a
          // pointer to a different pointer type (`void** a1` while the loaded
          // value is inferred as `uint64_t*`), `*(uint64_t**)a1` reads a
          // `void*` object through an incompatible lvalue. Read the slot with
          // its declared element type and convert the loaded value instead:
          // `(uint64_t*)*a1` / `(uint64_t*)a1[k]`.
          //
          // PR #10061 review 4905927653: only when the access is provably a
          // slot of the base's element type, i.e. a direct `*base` or a
          // `base[i]` array index. A fixed nonzero byte offset
          // (PTR_EXPR_STRUCT_FIELD) may be a different member, e.g.
          // `struct { void* opaque; uint64_t* data; }` reached through a
          // `void**`, so it keeps the loaded value's own type.
          uint32_t base_v = ins.src0;
          bool slot_typed_by_base = true;
          // Review 4906646409: a fixed aligned offset from a declared
          // `long long*` (or other long spelling) names an element of that
          // declared integer array, unlike an inferred base type.
          uint32_t long_field_base = kNoVal;
          if (ptr_accesses && idx < inst_count) {
            const PtrAccessInfo& pa = ptr_accesses->get(idx);
            if (pa.kind == PTR_EXPR_STRUCT_FIELD && pa.base_val != kNoVal && bytes == 8u &&
                (pa.field_offset % 8LL) == 0LL) {
              slot_typed_by_base = false;
              long_field_base = pa.base_val;
            } else if (pa.kind == PTR_EXPR_ARRAY_INDEX) {
              // `base[i]` names a slot of the base's element type only when
              // the stride is the slot width; `base + i*16` is a member of
              // an array of larger records.
              if (pa.base_val != kNoVal && pa.scale == static_cast<uint64_t>(bytes)) {
                base_v = pa.base_val;
              } else {
                slot_typed_by_base = false;
              }
            } else if (pa.kind != PTR_EXPR_UNKNOWN && pa.kind != PTR_EXPR_DIRECT) {
              slot_typed_by_base = false;
            }
          }
          const CType base_ct =
              slot_typed_by_base
                  ? resolve_inst_ctype(*builder, insts, inst_count, base_v, types, call_abi, false)
                  : CType::unknown();
          if (slot_typed_by_base && base_ct.ptr_depth >= 2u) {
            CType slot_ty = base_ct;
            --slot_ty.ptr_depth;
            if (!slot_ty.equals(eff_ty)) {
              CExpr* slot_val = build_mem_lvalue(idx, ins.src0, bytes, is_s, is_fp, pc, blk,
                                                 depth + 1u, &slot_ty);
              return required_cast(eff_ty, slot_val, pc, blk);
            }
          }
          // PR #10061 review 4905572451 follow-up (review 4906147800): when the
          // slot is declared as a 64-bit integer (`long long* a1`,
          // `uint64_t* a1`) but the loaded value is used as a pointer, read
          // the integer object with its declared type and convert the bits
          // through uintptr_t, instead of reading it through a pointer lvalue.
          if (slot_typed_by_base && base_ct.ptr_depth == 1u) {
            CType slot_ty = base_ct;
            slot_ty.ptr_depth = 0u;
            slot_ty.is_const = false;
            const bool int64_slot =
                ((slot_ty.kind == CTYPE_INT || slot_ty.kind == CTYPE_UINT) && slot_ty.width_bits == 64u) ||
                (slot_ty.kind == CTYPE_CUSTOM && is_preserved_long_spelling(slot_ty.custom_name));
            if (int64_slot) {
              CExpr* slot_val = build_mem_lvalue(idx, ins.src0, bytes, is_s, is_fp, pc, blk,
                                                 depth + 1u, &slot_ty);
              const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
              return required_cast(eff_ty, required_cast(uptr_ty, slot_val, pc, blk), pc, blk);
            }
          }
          if (long_field_base != kNoVal) {
            const CType field_base_ct =
                resolve_inst_ctype(*builder, insts, inst_count, long_field_base, types, call_abi, false);
            if (field_base_ct.ptr_depth == 1u && field_base_ct.kind == CTYPE_CUSTOM &&
                is_preserved_long_spelling(field_base_ct.custom_name)) {
              CType slot_ty = field_base_ct;
              slot_ty.ptr_depth = 0u;
              slot_ty.is_const = false;
              CExpr* slot_val = build_mem_lvalue(idx, ins.src0, bytes, is_s, is_fp, pc, blk,
                                                 depth + 1u, &slot_ty);
              const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
              return required_cast(eff_ty, required_cast(uptr_ty, slot_val, pc, blk), pc, blk);
            }
          }
        }
        CExpr* place = build_mem_lvalue(idx, ins.src0, bytes, is_s, is_fp, pc, blk, depth + 1u, ptr_override);
        if (is_fp) {
          if (CExpr* copy = scalar_vector_copy(ins, place, bytes)) return copy;
        }
        return place;
      }

      case OP_PAC_INTRINSIC: {
        // Diagnostic only. The ISA's key and feature state, authenticated
        // target, and failure behavior are deliberately not simulated.
        CExpr* args[3];
        uint32_t argc = 0u;
        args[argc++] = builder->make_const_int(ins.imm, CType::u(32u), false, true, pc, blk);
        if (ins.src0 != kNoVal) args[argc++] = build_val_expr(ins.src0, depth + 1u);
        if (ins.src1 != kNoVal) args[argc++] = build_val_expr(ins.src1, depth + 1u);
        if (display_abi_gaps) {
          hex::StringView name{};
          switch (ins.subop) {
            case PAC_PACIASP: name = hex::StringView("__hex_paciasp"); break;
            case PAC_AUTIASP: name = hex::StringView("__hex_autiasp"); break;
            case PAC_PACIBSP: name = hex::StringView("__hex_pacibsp"); break;
            case PAC_AUTIBSP: name = hex::StringView("__hex_autibsp"); break;
            case PAC_XPACLRI: name = hex::StringView("__hex_xpaclri"); break;
            case PAC_XPACI: name = hex::StringView("__hex_xpaci"); break;
            case PAC_XPACD: name = hex::StringView("__hex_xpacd"); break;
            case PAC_RETAA: name = hex::StringView("__hex_retaa_check"); break;
            case PAC_RETAB: name = hex::StringView("__hex_retab_check"); break;
            default: break;  // The encoding identifies the key and operation.
          }
          if (!name.empty()) return builder->make_call(name, args + 1u, argc - 1u, ty, pc, blk);
        }
        return builder->make_call(hex::StringView("__hex_pac_op", 12u), args, argc, ty, pc, blk);
      }

      case OP_NEON_INTRINSIC:
      case OP_SYS_INTRINSIC: {
        if (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_SVC) {
          if (uses_arm64_svc) *uses_arm64_svc = true;
          CExpr* args[1] = {builder->make_const_int(ins.imm, CType::u(32u), false, true, pc, blk)};
          return builder->make_call(hex::StringView("__hex_a64_svc", 13u), args, 1u, CType::i(64u), pc, blk);
        }
        if (ins.op == OP_NEON_INTRINSIC &&
            (ins.subop == IR_NEON_SMOV_PROVEN_GP || ins.subop == IR_NEON_UMOV_PROVEN_GP)) {
          const bool sign_extend = ins.subop == IR_NEON_SMOV_PROVEN_GP;
          const uint32_t shift = static_cast<uint32_t>(ins.imm & 0xffu);
          const uint32_t element = static_cast<uint32_t>((ins.imm >> 8u) & 0xffu);
          const uint8_t raw_width = static_cast<uint8_t>((ins.imm >> 16u) & 0xffu);
          const uint32_t raw = ins.src0;
          if ((ins.imm >> 24u) != 0u || ins.reg_class != REG_CLASS_GP ||
              (ins.width != 32u && ins.width != 64u) || (raw_width != 32u && raw_width != 64u) ||
              (element != 8u && element != 16u && element != 32u && element != 64u) ||
              element > ins.width || (sign_extend && element == ins.width) ||
              shift % element != 0u || shift + element > raw_width ||
              raw >= inst_count || insts[raw].dead || insts[raw].reg_class != REG_CLASS_GP ||
              (insts[raw].op != OP_PARAM && insts[raw].op != OP_CONST)) {
            if (unhandled_op_count) ++*unhandled_op_count;
            return make_var_for_inst(idx, pc, blk);
          }
          const CType u64 = CType::u(64u);
          const CType i64 = CType::i(64u);
          const auto k = [&](uint64_t v) { return builder->make_const_int(v, u64, false, false, pc, blk); };
          const uint64_t sign = uint64_t{1u} << (element - 1u);
          CExpr* bits = required_cast(u64, gp_word_operand(raw, raw_width, pc, blk, depth + 1u), pc, blk);
          if (shift) bits = builder->make_binary(CBIN_SHR, bits, k(shift), u64, pc, blk);
          CExpr* low = element == 64u ? bits :
              builder->make_binary(CBIN_BIT_AND, bits, k((uint64_t{1u} << element) - 1u),
                                   u64, pc, blk);
          if (!sign_extend) return required_cast(CType::u(ins.width), low, pc, blk);
          // Both operands and the difference fit in int64_t, with no signed narrowing.
          CExpr* sign_value = builder->make_const_int(sign, i64, true, false, pc, blk);
          CExpr* biased = builder->make_binary(CBIN_BIT_XOR, required_cast(i64, low, pc, blk),
                                               sign_value, i64, pc, blk);
          CExpr* result = builder->make_binary(CBIN_SUB, biased, sign_value, i64, pc, blk);
          return ins.width == 64u ? result : required_cast(CType::u(32u), result, pc, blk);
        }
        if (ins.op == OP_NEON_INTRINSIC) {
          const CType u128 = CType::u(128u);
          const CType u32 = CType::u(32u);
          const uint8_t w = (ins.width == 64u) ? 64u : 128u;
          const auto ku32 = [&](uint32_t v) { return builder->make_const_int(v, u32, false, false, pc, blk); };
          if (ins.subop == IR_NEON_MOVI || ins.subop == IR_NEON_MVNI ||
              ins.subop == IR_NEON_ORR_IMM || ins.subop == IR_NEON_BIC_IMM) {
            const bool want_128 = (ins.width == 128u) || (vec128_wide && vec128_wide[idx]);
            if (CExpr* c = build_q_movi(ins, want_128)) {
              if (ins.subop == IR_NEON_MOVI) return c;
              if (ins.subop == IR_NEON_MVNI) {
                return mask_vec_width(builder->make_unary(CUN_BIT_NOT, c, u128, pc, blk), w, pc, blk);
              }
              CExpr* d = vec_u128_operand(ins.src0, pc, blk, depth + 1u);
              if (ins.subop == IR_NEON_ORR_IMM) {
                return mask_vec_width(builder->make_binary(CBIN_BIT_OR, d, c, u128, pc, blk), w, pc, blk);
              }
              CExpr* nc = builder->make_unary(CUN_BIT_NOT, c, u128, pc, blk);
              return mask_vec_width(builder->make_binary(CBIN_BIT_AND, d, nc, u128, pc, blk), w, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_AND || ins.subop == IR_NEON_ORR || ins.subop == IR_NEON_EOR ||
              ins.subop == IR_NEON_BIC || ins.subop == IR_NEON_ORN) {
            CExpr* a = vec_u128_operand(ins.src0, pc, blk, depth + 1u);
            CExpr* b = vec_u128_operand(ins.src1, pc, blk, depth + 1u);
            if (ins.subop == IR_NEON_BIC || ins.subop == IR_NEON_ORN) {
              b = builder->make_unary(CUN_BIT_NOT, b, u128, pc, blk);
            }
            const CBinaryOp bop = (ins.subop == IR_NEON_AND || ins.subop == IR_NEON_BIC)
                                      ? CBIN_BIT_AND
                                      : ((ins.subop == IR_NEON_EOR) ? CBIN_BIT_XOR : CBIN_BIT_OR);
            return mask_vec_width(builder->make_binary(bop, a, b, u128, pc, blk), w, pc, blk);
          }
          if (ins.subop == IR_NEON_MVN) {
            CExpr* a = vec_u128_operand(ins.src0, pc, blk, depth + 1u);
            return mask_vec_width(builder->make_unary(CUN_BIT_NOT, a, u128, pc, blk), w, pc, blk);
          }
          if (ins.subop == IR_NEON_BSL || ins.subop == IR_NEON_BIT || ins.subop == IR_NEON_BIF) {
            CExpr* d = vec_u128_operand(ins.src0, pc, blk, depth + 1u);
            CExpr* n = vec_u128_operand(ins.src1, pc, blk, depth + 1u);
            CExpr* m = vec_u128_operand(ins.src2, pc, blk, depth + 1u);
            CExpr* sel = (ins.subop == IR_NEON_BSL) ? d : m;
            CExpr* t_val = (ins.subop == IR_NEON_BSL) ? n : ((ins.subop == IR_NEON_BIT) ? n : d);
            CExpr* f_val = (ins.subop == IR_NEON_BSL) ? m : ((ins.subop == IR_NEON_BIT) ? d : n);
            CExpr* nsel = builder->make_unary(CUN_BIT_NOT, sel, u128, pc, blk);
            CExpr* p1 = builder->make_binary(CBIN_BIT_AND, t_val, sel, u128, pc, blk);
            CExpr* p2 = builder->make_binary(CBIN_BIT_AND, f_val, nsel, u128, pc, blk);
            return mask_vec_width(builder->make_binary(CBIN_BIT_OR, p1, p2, u128, pc, blk), w, pc, blk);
          }
          if (ins.subop == IR_NEON_ADD || ins.subop == IR_NEON_SUB ||
              ins.subop == IR_NEON_CMEQ || ins.subop == IR_NEON_CMHI ||
              ins.subop == IR_NEON_CMHS || ins.subop == IR_NEON_CMGT ||
              ins.subop == IR_NEON_CMGE || ins.subop == IR_NEON_USHL) {
            const uint8_t esize = arr_esize(ins.vec_arrangement);
            if (esize != 0u) {
              if (neon_helper_mask) *neon_helper_mask |= kNeonHelperArith;
              uint32_t op_id = 0u;
              if (ins.subop == IR_NEON_SUB) op_id = 1u;
              else if (ins.subop == IR_NEON_CMEQ) op_id = 2u;
              else if (ins.subop == IR_NEON_CMHI) op_id = 3u;
              else if (ins.subop == IR_NEON_CMHS) op_id = 4u;
              else if (ins.subop == IR_NEON_CMGT) op_id = 5u;
              else if (ins.subop == IR_NEON_CMGE) op_id = 6u;
              else if (ins.subop == IR_NEON_USHL) op_id = 7u;
              CExpr* args[5] = {ku32(op_id), ku32(esize), ku32(w),
                                vec_u128_operand(ins.src0, pc, blk, depth + 1u),
                                vec_u128_operand(ins.src1, pc, blk, depth + 1u)};
              return builder->make_call(hex::StringView("__hex_a64_neon_bin", 18u), args, 5u, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_NEG || ins.subop == IR_NEON_ABS || ins.subop == IR_NEON_CNT ||
              ins.subop == IR_NEON_CMEQ_ZERO || ins.subop == IR_NEON_CMLT_ZERO ||
              ins.subop == IR_NEON_CMGT_ZERO || ins.subop == IR_NEON_CMGE_ZERO ||
              ins.subop == IR_NEON_SHL_IMM || ins.subop == IR_NEON_USHR_IMM ||
              ins.subop == IR_NEON_SSHR_IMM || ins.subop == IR_NEON_REV64 ||
              ins.subop == IR_NEON_REV32 || ins.subop == IR_NEON_REV16) {
            const bool has_imm_pack =
                (ins.subop == IR_NEON_SHL_IMM || ins.subop == IR_NEON_USHR_IMM ||
                 ins.subop == IR_NEON_SSHR_IMM || ins.subop == IR_NEON_REV64 ||
                 ins.subop == IR_NEON_REV32 || ins.subop == IR_NEON_REV16 ||
                 ins.subop == IR_NEON_NEG || ins.subop == IR_NEON_ABS ||
                 ins.subop == IR_NEON_CNT || ins.subop == IR_NEON_CMEQ_ZERO ||
                 ins.subop == IR_NEON_CMLT_ZERO || ins.subop == IR_NEON_CMGT_ZERO ||
                 ins.subop == IR_NEON_CMGE_ZERO);
            const uint8_t esize = has_imm_pack && ((ins.imm >> 8u) & 0xFFu) != 0u
                                      ? static_cast<uint8_t>((ins.imm >> 8u) & 0xFFu)
                                      : arr_esize(ins.vec_arrangement);
            if (esize != 0u) {
              if (neon_helper_mask) *neon_helper_mask |= kNeonHelperUnary;
              uint32_t op_id = 0u;
              if (ins.subop == IR_NEON_ABS) op_id = 1u;
              else if (ins.subop == IR_NEON_CNT) op_id = 2u;
              else if (ins.subop == IR_NEON_CMEQ_ZERO) op_id = 3u;
              else if (ins.subop == IR_NEON_CMLT_ZERO) op_id = 4u;
              else if (ins.subop == IR_NEON_CMGT_ZERO) op_id = 5u;
              else if (ins.subop == IR_NEON_CMGE_ZERO) op_id = 6u;
              else if (ins.subop == IR_NEON_SHL_IMM) op_id = 7u;
              else if (ins.subop == IR_NEON_USHR_IMM) op_id = 8u;
              else if (ins.subop == IR_NEON_SSHR_IMM) op_id = 9u;
              else if (ins.subop == IR_NEON_REV64) op_id = 10u;
              else if (ins.subop == IR_NEON_REV32) op_id = 11u;
              else if (ins.subop == IR_NEON_REV16) op_id = 12u;
              const uint32_t imm_arg = static_cast<uint32_t>(ins.imm & 0xFFu);
              CExpr* args[5] = {ku32(op_id), ku32(esize), ku32(w),
                                vec_u128_operand(ins.src0, pc, blk, depth + 1u), ku32(imm_arg)};
              return builder->make_call(hex::StringView("__hex_a64_neon_un", 17u), args, 5u, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_DUP_GEN || ins.subop == IR_NEON_DUP_ELEM) {
            const uint8_t esize = arr_esize(ins.vec_arrangement);
            if (esize != 0u) {
              CExpr* val_u64 = nullptr;
              if (ins.subop == IR_NEON_DUP_GEN) {
                val_u64 = required_cast(CType::u(64u), integer_register_bits(build_val_expr(ins.src0, depth + 1u), pc, blk), pc, blk);
              } else {
                CExpr* gargs[3] = {ku32(esize), ku32(static_cast<uint32_t>(ins.imm)),
                                   vec_u128_operand(ins.src0, pc, blk, depth + 1u)};
                val_u64 = neon_call(kNeonLaneGet, gargs, CType::u(64u), pc, blk);
              }
              CExpr* dargs[3] = {ku32(esize), ku32(w), val_u64};
              return neon_call(kNeonDup, dargs, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_DUP_SCALAR) {
            const uint8_t esize = static_cast<uint8_t>((ins.imm >> 8u) & 0xFFu);
            const uint32_t lidx = static_cast<uint32_t>(ins.imm & 0xFFu);
            if (esize != 0u) {
              CExpr* gargs[3] = {ku32(esize), ku32(lidx), vec_u128_operand(ins.src0, pc, blk, depth + 1u)};
              CExpr* val_u64 = neon_call(kNeonLaneGet, gargs, CType::u(64u), pc, blk);
              return required_cast(u128, val_u64, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_LANE_INS_ELEM || ins.subop == IR_NEON_LANE_INS_GEN) {
            const uint8_t esize = static_cast<uint8_t>((ins.imm >> 16u) & 0xFFu);
            const uint32_t dst_lane = static_cast<uint32_t>(ins.imm & 0xFFu);
            if (esize != 0u) {
              CExpr* val_u64 = nullptr;
              if (ins.subop == IR_NEON_LANE_INS_GEN) {
                val_u64 = required_cast(CType::u(64u), integer_register_bits(build_val_expr(ins.src1, depth + 1u), pc, blk), pc, blk);
              } else {
                const uint32_t src_lane = static_cast<uint32_t>((ins.imm >> 8u) & 0xFFu);
                CExpr* gargs[3] = {ku32(esize), ku32(src_lane), vec_u128_operand(ins.src1, pc, blk, depth + 1u)};
                val_u64 = neon_call(kNeonLaneGet, gargs, CType::u(64u), pc, blk);
              }
              CExpr* sargs[4] = {ku32(esize), ku32(dst_lane), vec_u128_operand(ins.src0, pc, blk, depth + 1u), val_u64};
              return neon_call(kNeonLaneSet, sargs, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_LANE_UMOV || ins.subop == IR_NEON_SMOV) {
            const uint8_t esize = static_cast<uint8_t>((ins.imm >> 8u) & 0xFFu);
            const uint32_t lidx = static_cast<uint32_t>(ins.imm & 0xFFu);
            if (esize == 8u || esize == 16u || esize == 32u || esize == 64u) {
              CExpr* gargs[3] = {ku32(esize), ku32(lidx), vec_u128_operand(ins.src0, pc, blk, depth + 1u)};
              CExpr* val_u64 = neon_call(kNeonLaneGet, gargs, CType::u(64u), pc, blk);
              if (ins.subop == IR_NEON_LANE_UMOV) {
                return required_cast(ins.width == 32u ? CType::u(32u) : CType::u(64u), val_u64, pc, blk);
              }
              CExpr* s_narrow = required_cast(CType::i(esize), val_u64, pc, blk);
              CExpr* s_64 = required_cast(CType::i(64u), s_narrow, pc, blk);
              return (ins.width == 32u) ? required_cast(CType::u(32u), s_64, pc, blk) : s_64;
            }
          }
          if (ins.subop == IR_NEON_UZP1 || ins.subop == IR_NEON_UZP2 ||
              ins.subop == IR_NEON_ZIP1 || ins.subop == IR_NEON_ZIP2 ||
              ins.subop == IR_NEON_TRN1 || ins.subop == IR_NEON_TRN2) {
            const uint8_t esize = arr_esize(ins.vec_arrangement);
            if (esize != 0u) {
              if (neon_helper_mask) *neon_helper_mask |= kNeonHelperPerm;
              uint32_t op_id = 0u;
              if (ins.subop == IR_NEON_UZP2) op_id = 1u;
              else if (ins.subop == IR_NEON_ZIP1) op_id = 2u;
              else if (ins.subop == IR_NEON_ZIP2) op_id = 3u;
              else if (ins.subop == IR_NEON_TRN1) op_id = 4u;
              else if (ins.subop == IR_NEON_TRN2) op_id = 5u;
              CExpr* args[5] = {ku32(op_id), ku32(esize), ku32(w),
                                vec_u128_operand(ins.src0, pc, blk, depth + 1u),
                                vec_u128_operand(ins.src1, pc, blk, depth + 1u)};
              return builder->make_call(hex::StringView("__hex_a64_neon_perm", 19u), args, 5u, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_EXT) {
            if (neon_helper_mask) *neon_helper_mask |= kNeonHelperExt;
            CExpr* args[4] = {ku32(w), ku32(static_cast<uint32_t>(ins.imm)),
                              vec_u128_operand(ins.src0, pc, blk, depth + 1u),
                              vec_u128_operand(ins.src1, pc, blk, depth + 1u)};
            return builder->make_call(hex::StringView("__hex_a64_neon_ext", 18u), args, 4u, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_UXTL || ins.subop == IR_NEON_SXTL) {
            const uint32_t is_high = static_cast<uint32_t>((ins.imm >> 16u) & 1u);
            const uint32_t esize = static_cast<uint32_t>((ins.imm >> 8u) & 0xFFu);
            const uint32_t sh = static_cast<uint32_t>(ins.imm & 0xFFu);
            if (esize != 0u) {
              CExpr* args[5] = {ku32(ins.subop == IR_NEON_SXTL ? 1u : 0u), ku32(is_high),
                                ku32(esize), ku32(sh),
                                vec_u128_operand(ins.src0, pc, blk, depth + 1u)};
              return neon_call(kNeonWiden, args, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_XTN) {
            const uint32_t is_high = static_cast<uint32_t>((ins.imm >> 8u) & 1u);
            const uint32_t esize = static_cast<uint32_t>(ins.imm & 0xFFu);
            if (esize != 0u) {
              CExpr* d = is_high ? vec_u128_operand(ins.src0, pc, blk, depth + 1u)
                                 : builder->make_const_int(0ULL, u128, false, false, pc, blk);
              CExpr* args[4] = {ku32(is_high), ku32(esize), d,
                                vec_u128_operand(ins.src1, pc, blk, depth + 1u)};
              return neon_call(kNeonXtn, args, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_UADDLV || ins.subop == IR_NEON_ADDV) {
            const uint8_t esize = static_cast<uint8_t>((ins.imm >> 8u) & 0xFFu);
            const uint32_t src_w = ((ins.imm & 1u) != 0u) ? 128u : 64u;
            if (esize != 0u) {
              if (neon_helper_mask) *neon_helper_mask |= kNeonHelperReduce;
              CExpr* args[4] = {ku32(ins.subop == IR_NEON_UADDLV ? 1u : 0u), ku32(esize), ku32(src_w),
                                vec_u128_operand(ins.src0, pc, blk, depth + 1u)};
              return builder->make_call(hex::StringView("__hex_a64_neon_reduce", 21u), args, 4u, u128, pc, blk);
            }
          }
          if (ins.subop == IR_NEON_TBL && ins.imm == 0ULL) {
            CExpr* args[3] = {ku32(w), vec_u128_operand(ins.src0, pc, blk, depth + 1u),
                              vec_u128_operand(ins.src1, pc, blk, depth + 1u)};
            return neon_call(kNeonTbl, args, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_TBL_STEP) {
            CExpr* acc = (ins.src2 == kNoVal) ? required_cast(u128, ku32(0u), pc, blk)
                                              : vec_u128_operand(ins.src2, pc, blk, depth + 1u);
            CExpr* args[5] = {ku32(w), ku32(static_cast<uint32_t>(ins.imm & 0xFFu)),
                              vec_u128_operand(ins.src0, pc, blk, depth + 1u),
                              vec_u128_operand(ins.src1, pc, blk, depth + 1u), acc};
            return neon_call(kNeonTblStep, args, u128, pc, blk);
          }
        }
        if (ins.op == OP_NEON_INTRINSIC && is_lowered_neon_fp_subop(ins.subop)) {
          const CType u32 = CType::u(32u);
          const CType u128 = CType::u(128u);
          auto ku32 = [&](uint32_t v) { return builder->make_const_int(v, u32, false, false, pc, blk); };
          // HEX-AUD-005: Use vec_u128_operand (bitcast for float/double) instead of
          // numeric (unsigned __int128) cast, which truncates FP values to integer 1/2/3.
          // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud005_*).
          auto as_u128 = [&](uint32_t id) {
            return (id == kNoVal) ? required_cast(u128, ku32(0u), pc, blk)
                                  : vec_u128_operand(id, pc, blk, depth + 1u);
          };
          auto arr_sz_lanes = [&](uint8_t arr, uint32_t& sz, uint32_t& lanes) {
            if (arr == ARR_2D) { sz = 64u; lanes = 2u; }
            else if (arr == ARR_4S) { sz = 32u; lanes = 4u; }
            else if (arr == ARR_2S) { sz = 32u; lanes = 2u; }
            else if (arr == ARR_NONE) { sz = (ins.width == 64u) ? 64u : 32u; lanes = 1u; }
            else { sz = 32u; lanes = (ins.width == 128u) ? 4u : 2u; }
          };
          if (ins.subop == IR_NEON_FP_UNOP) {
            const uint32_t uop = static_cast<uint32_t>(ins.imm & 0xFFu);
            const uint8_t arr = static_cast<uint8_t>((ins.imm >> 8u) & 0xFFu);
            uint32_t sz = 32u, lanes = 2u;
            arr_sz_lanes(arr, sz, lanes);
            if (is_simd_fp_round(uop)) {
              // REG-NEON-FRINT (test_vector_rounding): 4ea18800 rounds
              // four separate floats. Bit-cast at lane width, and build
              // .2S from just two unsigned lanes so bits 127:64 are zero.
              const char* fn = nullptr;
              switch (uop) {
                case SIMD_FP_FRINTN: fn = sz == 32u ? "__builtin_roundevenf" : "__builtin_roundeven"; break;
                case SIMD_FP_FRINTP: fn = sz == 32u ? "__builtin_ceilf" : "__builtin_ceil"; break;
                case SIMD_FP_FRINTM: fn = sz == 32u ? "__builtin_floorf" : "__builtin_floor"; break;
                case SIMD_FP_FRINTZ: fn = sz == 32u ? "__builtin_truncf" : "__builtin_trunc"; break;
                case SIMD_FP_FRINTA: fn = sz == 32u ? "__builtin_roundf" : "__builtin_round"; break;
              }
              if (!fn || (arr != ARR_2D && arr != ARR_4S && arr != ARR_2S) || ins.width != 128u) {
                if (unhandled_op_count) ++*unhandled_op_count;
                return make_var_for_inst(idx, pc, blk);
              }
              const hex::StringView name(fn, cstr_len_bounded(fn, 32u));
              const CType fp = CType::f(sz), bits = CType::u(sz);
              // REG-NEON-FRINT-SIZE (emit_repeated_frint): 235 FRINTA/STR Q
              // pairs exceeded 256 KiB with inline NaN guards. After LDR D0,
              // duplicating the bit-cast still truncated 233 FRINTN stores
              // (REG-NEON-FRINT-SCALAR). Pass the raw lane just once, then
              // round the macro's local FP view only in the non-NaN branch.
              const bool single = sz == 32u;
              if (neon_helper_mask) *neon_helper_mask |= single ? kNeonFrintS : kNeonFrintD;
              const auto input = single ? hex::StringView("__hex_frint_arg_s") : hex::StringView("__hex_frint_arg_d");
              const auto output = single ? hex::StringView("__hex_frint_s") : hex::StringView("__hex_frint_d");
              CExpr* src = as_u128(ins.src0);
              CExpr* result = nullptr;
              for (uint32_t lane = 0; lane < lanes; ++lane) {
                CExpr* raw = lane ? builder->make_binary(CBIN_SHR, src, ku32(lane * sz), u128, pc, blk) : src;
                CExpr* word = required_cast(bits, raw, pc, blk);
                CExpr* arg = builder->make_call(input, nullptr, 0u, fp, pc, blk);
                CExpr* args[] = {word, builder->make_call(name, &arg, 1u, fp, pc, blk)};
                CExpr* lane_bits = builder->make_call(output, args, 2u, bits, pc, blk);
                CExpr* part = required_cast(u128, lane_bits, pc, blk);
                if (lane) part = builder->make_binary(CBIN_SHL, part, ku32(lane * sz), u128, pc, blk);
                result = lane ? builder->make_binary(CBIN_BIT_OR, result, part, u128, pc, blk) : part;
              }
              return result;
            }
            CExpr* args[5] = {ku32(uop), ku32(sz), ku32(lanes), as_u128(ins.src0), as_u128(ins.src1)};
            return neon_call(kNeonFpUnop, args, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_FP_ELEM) {
            const uint32_t eop = static_cast<uint32_t>(ins.imm & 0xFFu);
            const uint32_t lane = static_cast<uint32_t>((ins.imm >> 8u) & 0xFFu);
            const uint8_t arr = static_cast<uint8_t>((ins.imm >> 16u) & 0xFFu);
            uint32_t sz = 32u, lanes = 2u;
            arr_sz_lanes(arr, sz, lanes);
            CExpr* args[7] = {ku32(eop), ku32(sz), ku32(lanes), ku32(lane),
                              as_u128(ins.src0), as_u128(ins.src1), as_u128(ins.src2)};
            return neon_call(kNeonFpElem, args, u128, pc, blk);
          }
          uint32_t sz = 32u, lanes = 2u;
          arr_sz_lanes(ins.vec_arrangement, sz, lanes);
          if (ins.subop == IR_NEON_FABD) {
            if (neon_helper_mask) *neon_helper_mask |= kNeonHelperFabd;
            CExpr* args[4] = {ku32(sz), ku32(lanes), as_u128(ins.src0), as_u128(ins.src1)};
            return builder->make_call(hex::StringView("__hex_neon_fabd", 15u), args, 4u, u128, pc, blk);
          }
          uint32_t fp_bop = ins.subop;
          switch (ins.subop) {
            case IR_NEON_FSUB:   fp_bop = 7u; break;
            case IR_NEON_FDIV:   fp_bop = 8u; break;
            case IR_NEON_FMAX:   fp_bop = 9u; break;
            case IR_NEON_FMIN:   fp_bop = 10u; break;
            case IR_NEON_FMAXNM: fp_bop = 11u; break;
            case IR_NEON_FMINNM: fp_bop = 12u; break;
            case IR_NEON_FCMEQ:  fp_bop = 13u; break;
            case IR_NEON_FCMGT:  fp_bop = 14u; break;
            case IR_NEON_FCMGE:  fp_bop = 15u; break;
            case IR_NEON_FACGT:  fp_bop = 18u; break;
            case IR_NEON_FACGE:  fp_bop = 19u; break;
            case IR_NEON_FMLA:   fp_bop = 20u; break;
            case IR_NEON_FMLS:   fp_bop = 21u; break;
            default: break;
          }
          CExpr* args[6] = {ku32(fp_bop), ku32(sz), ku32(lanes),
                            as_u128(ins.src0), as_u128(ins.src1), as_u128(ins.src2)};
          return neon_call(kNeonFpBinop, args, u128, pc, blk);
        }
        if (ins.op == OP_NEON_INTRINSIC &&
            (is_lowered_neon_struct_load_subop(ins.subop) || is_lowered_neon_store_subop(ins.subop))) {
          const CType u32 = CType::u(32u);
          const CType u128 = CType::u(128u);
          const CType void_ptr = CType::ptr_to(CType::void_t());
          auto ku32 = [&](uint32_t v) { return builder->make_const_int(v, u32, false, false, pc, blk); };
          CExpr* ptr = required_cast(void_ptr, build_val_expr(ins.src0, depth + 1u), pc, blk);
          if (ins.subop == IR_NEON_LD1R) {
            const uint32_t esize_log2 = static_cast<uint32_t>(ins.imm & 3u);
            const uint32_t esize = 1u << esize_log2;
            const uint32_t reg_bytes = (ins.imm & 0x10u) ? 16u : 8u;
            const uint32_t lanes = reg_bytes / esize;
            CExpr* args[3] = {ptr, ku32(esize), ku32(lanes)};
            return neon_call(kNeonLd1r, args, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_LD_LANE) {
            const uint32_t lane = static_cast<uint32_t>(ins.imm & 0xFFu);
            const uint32_t esize = 1u << static_cast<uint32_t>((ins.imm >> 8u) & 3u);
            CExpr* old_v = vec_u128_operand(ins.src1, pc, blk, depth + 1u);
            CExpr* args[4] = {ptr, old_v, ku32(esize), ku32(lane)};
            return neon_call(kNeonLdLane, args, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_ST_LANE) {
            const uint32_t lane = static_cast<uint32_t>(ins.imm & 0xFFu);
            const uint32_t esize = 1u << static_cast<uint32_t>((ins.imm >> 8u) & 3u);
            CExpr* v = vec_u128_operand(ins.src1, pc, blk, depth + 1u);
            CExpr* args[4] = {ptr, v, ku32(esize), ku32(lane)};
            return neon_call(kNeonStLane, args, CType::void_t(), pc, blk);
          }
          if (ins.subop == IR_NEON_LD_STRUCT_LANE) {
            const uint32_t k = static_cast<uint32_t>((ins.imm >> 16u) & 7u);
            const uint32_t r = static_cast<uint32_t>((ins.imm >> 8u) & 7u);
            const uint32_t esize = 1u << static_cast<uint32_t>((ins.imm >> 4u) & 3u);
            const uint32_t reg_bytes = (ins.imm & 1u) ? 16u : 8u;
            const uint32_t lanes = reg_bytes / esize;
            CExpr* args[5] = {ptr, ku32(k), ku32(r), ku32(esize), ku32(lanes)};
            return neon_call(kNeonLdStruct, args, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_ST_STRUCT_REG) {
            const uint32_t k = static_cast<uint32_t>((ins.imm >> 16u) & 7u);
            const uint32_t r = static_cast<uint32_t>((ins.imm >> 8u) & 7u);
            const uint32_t esize = 1u << static_cast<uint32_t>((ins.imm >> 4u) & 3u);
            const uint32_t reg_bytes = (ins.imm & 1u) ? 16u : 8u;
            const uint32_t lanes = reg_bytes / esize;
            CExpr* v = vec_u128_operand(ins.src1, pc, blk, depth + 1u);
            CExpr* args[6] = {ptr, v, ku32(k), ku32(r), ku32(esize), ku32(lanes)};
            return neon_call(kNeonStStruct, args, CType::void_t(), pc, blk);
          }
        }
        if (ins.op == OP_NEON_INTRINSIC && is_lowered_neon_tail_subop(ins.subop)) {
          const CType u32 = CType::u(32u);
          const CType u128 = CType::u(128u);
          auto ku32 = [&](uint32_t v) { return builder->make_const_int(v, u32, false, false, pc, blk); };
          // HEX-AUD-005: Use vec_u128_operand (bitcast for float/double) instead of
          // numeric (unsigned __int128) cast, which truncates FP values to integer 1/2/3.
          // Regression: cpp/tests/test_ir_c_semantics_native.cpp (Batch 3 aud005_*).
          auto as_u128 = [&](uint32_t id) {
            return (id == kNoVal) ? required_cast(u128, ku32(0u), pc, blk)
                                  : vec_u128_operand(id, pc, blk, depth + 1u);
          };
          const uint32_t top = static_cast<uint32_t>(ins.imm & 0xFFu);
          const uint32_t sz_log2 = static_cast<uint32_t>((ins.imm >> 8u) & 3u);
          const uint32_t q = static_cast<uint32_t>((ins.imm >> 10u) & 1u);
          const uint32_t sh = static_cast<uint32_t>((ins.imm >> 16u) & 0xFFu);
          if (ins.subop == IR_NEON_TAIL_UNOP) {
            CExpr* args[4] = {ku32(top), ku32(sz_log2), ku32(q), as_u128(ins.src0)};
            return neon_call(kNeonTailUnop, args, u128, pc, blk);
          }
          if (ins.subop == IR_NEON_TAIL_SHIFT || ins.subop == IR_NEON_TAIL_SHIFT_ACC) {
            CExpr* args[6] = {ku32(top), ku32(sz_log2), ku32(q), ku32(sh), as_u128(ins.src0), as_u128(ins.src1)};
            return neon_call(kNeonTailShift, args, u128, pc, blk);
          }
          CExpr* args[6] = {ku32(top), ku32(sz_log2), ku32(q), as_u128(ins.src0), as_u128(ins.src1), as_u128(ins.src2)};
          return neon_call(kNeonTailBinop, args, u128, pc, blk);
        }
        if (ins.op == OP_NEON_INTRINSIC && unhandled_op_count) ++*unhandled_op_count;
        // REG-TPIDR-EL0 (test_display_unmodeled_effects_native,
        // test_ir_c_semantics_native). MRS X8,TPIDR_EL0; LDR W0,[X8,#16]
        // needs the full X register before the inferred pointer cast.
        // Neither MSR nor TPIDRRO_EL0 reads the same architectural state.
        if (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS &&
            ins.imm == kSysRegTpidrEl0 && ins.reg_class == REG_CLASS_GP && ins.width == 64u) {
          reads_tpidr_el0 = true;
          return builder->make_call(hex::StringView("__hex_read_tpidr_el0"), nullptr, 0u, CType::u(64u), pc, blk);
        }
        // No portable C operator: emit a named intrinsic. The first argument is the
        // decoder sub-op so the exact instruction stays recoverable from the text.
        if (display_abi_gaps && ins.op == OP_SYS_INTRINSIC) {
          if (ins.subop == IR_SYS_BARRIER) {
            const auto name = barrier_name(ins.imm);
            if (!name.empty())
              return builder->make_call(name, nullptr, 0u, CType::void_t(), pc, blk);
          }
          if ((ins.subop == IR_SYS_MRS || ins.subop == IR_SYS_MSR) &&
              (ins.imm == kSysRegFpcr || ins.imm == kSysRegFpsr)) {
            const bool fpcr = ins.imm == kSysRegFpcr;
            if (ins.subop == IR_SYS_MRS) {
              return builder->make_call(fpcr ? hex::StringView("__hex_read_fpcr") : hex::StringView("__hex_read_fpsr"),
                                        nullptr, 0u, ty, pc, blk);
            }
            CExpr* value[] = {build_val_expr(ins.src0, depth + 1u)};
            return builder->make_call(fpcr ? hex::StringView("__hex_write_fpcr") : hex::StringView("__hex_write_fpsr"),
                                      value, 1u, CType::void_t(), pc, blk);
          }
        }
        const char* fn = (ins.op == OP_NEON_INTRINSIC) ? "__hex_neon_op"
                       : "__hex_sys_op";
        CExpr* args[4];
        uint32_t argc = 0u;
        args[argc++] = builder->make_const_int(ins.subop, CType::u(32u), false, false, pc, blk);
        if (ins.op == OP_SYS_INTRINSIC) {
          args[argc++] = builder->make_const_int(ins.imm, CType::u(64u), false, true, pc, blk);
        }
        const uint32_t srcs[3] = {ins.src0, ins.src1, ins.src2};
        for (uint32_t k = 0u; k < 3u && argc < 4u; ++k) {
          if (srcs[k] == kNoVal) break;
          args[argc++] = build_val_expr(srcs[k], depth + 1u);
        }
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, argc, ty, pc, blk);
      }

      case OP_ROR: {
        const uint8_t w = ins.width;
        const uint32_t sid = follow_copies(insts, inst_count, ins.src1);
        if (ins.reg_class != REG_CLASS_GP || (w != 32u && w != 64u) ||
            follow_copies(insts, inst_count, ins.src0) >= inst_count || sid >= inst_count) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        const CType uty = CType::u(w);
        // Keep the existing immediate lowering, including the shift-zero case.
        if (insts[sid].op == OP_CONST) {
          const uint64_t n = insts[sid].imm & (w - 1u);
          CExpr* x = immediate_gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
          if (n == 0u) return x;
          CExpr* x2 = immediate_gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
          CExpr* lo = builder->make_binary(CBIN_SHR, x, builder->make_const_int(n, uty, false, false, pc, blk), uty, pc, blk);
          CExpr* hi = builder->make_binary(CBIN_SHL, x2, builder->make_const_int(w - n, uty, false, false, pc, blk), uty, pc, blk);
          return builder->make_binary(CBIN_BIT_OR, lo, hi, uty, pc, blk);
        }
        if (w == 64u) {
          const uint32_t value_id = follow_copies(insts, inst_count, ins.src0);
          const auto stable = [&](uint32_t id) {
            return id < inst_count && insts[id].dead == 0u &&
                   ((materialized && materialized[id] != 0u) ||
                    insts[id].op == OP_CONST || insts[id].op == OP_ADDR_GLOBAL);
          };
          if (!stable(value_id) || !stable(sid)) {
            if (unhandled_op_count) ++*unhandled_op_count;
            return make_var_for_inst(idx, pc, blk);
          }
          const auto k = [&](uint64_t n) {
            return builder->make_const_int(n, uty, false, false, pc, blk);
          };
          const auto bin = [&](CBinaryOp op, CExpr* a, CExpr* b) {
            return builder->make_binary(op, a, b, uty, pc, blk);
          };
          // Each input has a single SSA definition; only stable reads repeat.
          CExpr* v = required_cast(uty, gp_word_operand(ins.src0, w, pc, blk, depth + 1u), pc, blk);
          CExpr* n = required_cast(uty, gp_word_operand(ins.src1, w, pc, blk, depth + 1u), pc, blk);
          CExpr* right = bin(CBIN_BIT_AND, n, k(63u));
          CExpr* left = bin(CBIN_BIT_AND, bin(CBIN_SUB, k(0u), n), k(63u));
          return bin(CBIN_BIT_OR, bin(CBIN_SHR, v, right), bin(CBIN_SHL, v, left));
        }
        // Repeat x in both halves of a double-width unsigned word and then
        // shift a single window into its low half. The largest product fits
        // exactly, the count is 0..w-1, and neither input is evaluated twice.
        const CType wide_ty = CType::u(64u);
        const auto literal = [&](uint64_t value) {
          return builder->make_const_int(value, uty, false, false, pc, blk);
        };
        CExpr* x = gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
        CExpr* count = gp_word_operand(ins.src1, w, pc, blk, depth + 1u);
        count = builder->make_binary(CBIN_BIT_AND, count, literal(w - 1u), uty, pc, blk);
        CExpr* high_one = builder->make_binary(
            CBIN_SHL, required_cast(wide_ty, literal(1u), pc, blk), literal(w), wide_ty, pc, blk);
        CExpr* repeat_factor = builder->make_binary(CBIN_BIT_OR, high_one, literal(1u), wide_ty, pc, blk);
        CExpr* doubled = builder->make_binary(
            CBIN_MUL, required_cast(wide_ty, x, pc, blk), repeat_factor, wide_ty, pc, blk);
        CExpr* window = builder->make_binary(CBIN_SHR, doubled, count, wide_ty, pc, blk);
        return required_cast(uty, window, pc, blk);
      }

      case OP_CLZ:
      case OP_RBIT:
      case OP_REV: {
        const bool clz = ins.op == OP_CLZ && ins.subop == BITOP_CLZ;
        const bool rev16 = ins.op == OP_REV && ins.subop == BITOP_REV16;
        const bool rev32 = ins.op == OP_REV && ins.subop == BITOP_REV32;
        const bool rbit = ins.op == OP_RBIT && ins.subop == BITOP_RBIT;
        const bool cls = ins.op == OP_CLZ && ins.subop == BITOP_CLS;
        if (clz || cls || rev16 || rev32 || rbit) {
          const uint8_t w = ins.width;
          const uint32_t src = follow_copies(insts, inst_count, ins.src0);
          const bool repeated = !clz || w == 64u;
          if (ins.reg_class != REG_CLASS_GP || (w != 32u && w != 64u) ||
              (rev32 && w != 64u) || src >= inst_count || insts[src].dead != 0u ||
              (repeated && (!materialized || materialized[src] == 0u) &&
               insts[src].op != OP_CONST && insts[src].op != OP_ADDR_GLOBAL)) {
            if (unhandled_op_count) ++*unhandled_op_count;
            return make_var_for_inst(idx, pc, blk);
          }
          const CType word = CType::u(w);
          const CType u64 = CType::u(64u);
          const auto k = [&](uint64_t n, const CType& type) {
            return builder->make_const_int(n, type, false, false, pc, blk);
          };
          const auto bin = [&](CBinaryOp op, CExpr* lhs, CExpr* rhs, const CType& type) {
            return builder->make_binary(op, lhs, rhs, type, pc, blk);
          };
          CExpr* v = gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
          if (clz || cls) {
            const auto leading = [&](CExpr* value) {
              CExpr* args[1] = {value};
              return builder->make_call(hex::StringView("__builtin_clzll", 15u), args, 1u,
                                        CType::i(32u), pc, blk);
            };
            if (cls) {
              // One leading sign bit is implicit; count the run after adjacent differences.
              CExpr* shifted = bin(CBIN_SHL, v, k(1u, word), word);
              CExpr* adjacent = bin(CBIN_BIT_XOR, v, shifted, word);
              if (w == 32u) {
                adjacent = bin(CBIN_SHL, required_cast(u64, adjacent, pc, blk), k(32u, u64), u64);
              } else {
                adjacent = required_cast(u64, adjacent, pc, blk);
              }
              CExpr* sentinel = k(w == 32u ? 1ULL << 32u : 1ULL, u64);
              return required_cast(word, leading(bin(CBIN_BIT_OR, adjacent, sentinel, u64)), pc, blk);
            }
            if (w == 32u) {
              // The sentinel is below every input bit and keeps the builtin defined for zero.
              CExpr* high = bin(CBIN_SHL, required_cast(u64, v, pc, blk), k(32u, word), u64);
              CExpr* nonzero = bin(CBIN_BIT_OR, high, k(1ULL << 31u, u64), u64);
              return required_cast(word, leading(nonzero), pc, blk);
            }
            CExpr* zero = builder->make_compare(CCMP_EQ, v, k(0u, word), pc, blk);
            return required_cast(word,
                builder->make_ternary(zero, k(64u, word), leading(v), word, pc, blk), pc, blk);
          }
          if (rbit) {
            // Reverse the bits within each byte, then swap byte order.
            // The masked exchanges reuse only the already-stable value.
            const auto exchange = [&](CExpr* prev, uint32_t shift, uint64_t low_bits) {
              if (w == 32u) low_bits &= 0xffffffffULL;
              CExpr* lo = builder->make_const_int(low_bits, word, false, true, pc, blk);
              CExpr* hi = builder->make_const_int(low_bits << shift, word, false, true, pc, blk);
              CExpr* count = k(shift, word);
              return bin(CBIN_BIT_OR,
                  bin(CBIN_SHL, bin(CBIN_BIT_AND, prev, lo, word), count, word),
                  bin(CBIN_SHR, bin(CBIN_BIT_AND, prev, hi, word), count, word), word);
            };
            CExpr* swapped = exchange(v, 1u, 0x5555555555555555ULL);
            swapped = exchange(swapped, 2u, 0x3333333333333333ULL);
            swapped = exchange(swapped, 4u, 0x0f0f0f0f0f0f0f0fULL);
            CExpr* args[1] = {swapped};
            const char* name = w == 32u ? "__builtin_bswap32" : "__builtin_bswap64";
            return required_cast(word,
                builder->make_call(hex::StringView(name, 17u), args, 1u, word, pc, blk), pc, blk);
          }
          if (rev16) {
            const uint64_t low = w == 32u ? 0x00ff00ffULL : 0x00ff00ff00ff00ffULL;
            CExpr* count = k(8u, word);
            CExpr* odd = bin(CBIN_SHL, bin(CBIN_BIT_AND, v, k(low, word), word), count, word);
            CExpr* upper_mask = builder->make_const_int(low << 8u, word, false, true, pc, blk);
            CExpr* even = bin(CBIN_SHR, bin(CBIN_BIT_AND, v, upper_mask, word), count, word);
            return required_cast(word, bin(CBIN_BIT_OR, odd, even, word), pc, blk);
          }
          // Byte-swap each 32-bit lane in place, without exchanging the lanes.
          const CType u32 = CType::u(32u);
          const auto swap = [&](CExpr* lane) {
            CExpr* args[1] = {required_cast(u32, lane, pc, blk)};
            CExpr* value = builder->make_call(hex::StringView("__builtin_bswap32", 17u), args, 1u,
                                              u32, pc, blk);
            return required_cast(u64, value, pc, blk);
          };
          CExpr* count = k(32u, u64);
          CExpr* high = bin(CBIN_SHR, v, count, u64);
          CExpr* top = bin(CBIN_SHL, swap(high), count, u64);
          return required_cast(u64, bin(CBIN_BIT_OR, swap(v), top, u64), pc, blk);
        }
        if (ins.op != OP_REV) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        {
          const uint8_t w = ins.width;
          const uint32_t src = follow_copies(insts, inst_count, ins.src0);
          if (ins.op != OP_REV || ins.subop != BITOP_REV || ins.reg_class != REG_CLASS_GP ||
              (w != 32u && w != 64u) || src >= inst_count || insts[src].dead != 0u) {
            if (unhandled_op_count) ++*unhandled_op_count;
            return make_var_for_inst(idx, pc, blk);
          }
          const CType word = CType::u(w);
          CExpr* value = gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
          CExpr* args[1] = {value};
          const char* builtin = w == 32u ? "__builtin_bswap32" : "__builtin_bswap64";
          return required_cast(word, builder->make_call(hex::StringView(builtin, 17u),
                                                       args, 1u, word, pc, blk), pc, blk);
        }
      }

      case OP_EXTR: {
        // EXTR rd, rn, rm, #lsb == (rm >> lsb) | (rn << (w - lsb)); src0 = rn, src1 = rm.
        const uint8_t w = (ins.width == 32u) ? 32u : 64u;
        const CType uty = CType::u(w);
        const uint64_t lsb = ins.imm & (w - 1u);
        CExpr* lo_src = immediate_gp_word_operand(ins.src1, w, pc, blk, depth + 1u);
        if (lsb == 0u) return lo_src;
        CExpr* hi_src = immediate_gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
        CExpr* lo = builder->make_binary(CBIN_SHR, lo_src, builder->make_const_int(lsb, uty, false, false, pc, blk), uty, pc, blk);
        CExpr* hi = builder->make_binary(CBIN_SHL, hi_src, builder->make_const_int(w - lsb, uty, false, false, pc, blk), uty, pc, blk);
        return builder->make_binary(CBIN_BIT_OR, lo, hi, uty, pc, blk);
      }

      case OP_BFM: {
        // BFXIL extracts bits [r, s] into the low destination bits. BFI
        // inserts the low s+1 bits at bit w-r. The rest stays unchanged.
        const uint8_t w = ins.width;
        const uint32_t r = static_cast<uint32_t>((ins.imm >> 8u) & 0xFFu);
        const uint32_t s = static_cast<uint32_t>(ins.imm & 0xFFu);
        if (ins.reg_class != REG_CLASS_GP || (w != 32u && w != 64u) ||
            ins.imm > 0xFFFFu || r >= w || s >= w ||
            ins.src0 >= inst_count || ins.src1 >= inst_count) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        const bool wrap = r > s;
        const uint32_t count = wrap ? s + 1u : s - r + 1u;
        const uint32_t src_lsb = wrap ? 0u : r;
        const uint32_t dst_lsb = wrap ? w - r : 0u;
        const uint64_t mask = count == 64u ? ~0ULL : (1ULL << count) - 1ULL;
        const uint64_t word_mask = w == 64u ? ~0ULL : 0xFFFFFFFFULL;
        const CType uty = CType::u(w);
        const auto literal = [&](uint64_t value, bool prefer_hex) {
          return builder->make_const_int(value, uty, false, prefer_hex, pc, blk);
        };
        const auto binary = [&](CBinaryOp op, CExpr* lhs, CExpr* rhs) {
          return builder->make_binary(op, lhs, rhs, uty, pc, blk);
        };
        // Each input occurs once in the expression; both shifts, if used,
        // are strictly below the word width and operate on unsigned values.
        CExpr* dst = gp_word_operand(ins.src0, w, pc, blk, depth + 1u);
        CExpr* src = gp_word_operand(ins.src1, w, pc, blk, depth + 1u);
        if (src_lsb != 0u) src = binary(CBIN_SHR, src, literal(src_lsb, false));
        src = binary(CBIN_BIT_AND, src, literal(mask, true));
        if (dst_lsb != 0u) src = binary(CBIN_SHL, src, literal(dst_lsb, false));
        dst = binary(CBIN_BIT_AND, dst, literal(word_mask & ~(mask << dst_lsb), true));
        return binary(CBIN_BIT_OR, dst, src);
      }

      case OP_FP_ABS:
      case OP_FP_SQRT: {
        if (uses_math_header) *uses_math_header = true;
        const bool f32 = (ins.width == 32u);
        const char* fn = (ins.op == OP_FP_ABS) ? (f32 ? "fabsf" : "fabs") : (f32 ? "sqrtf" : "sqrt");
        CExpr* args[1] = {fp_scalar_operand(ins.src0, ins.width, pc, blk, depth)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 1u, ty, pc, blk);
      }

      case OP_FP_RINT: {
        const bool f32 = (ins.width == 32u);
        const char* fn = nullptr;
        // The default FP environment (round to nearest even) is a precondition
        // of every Recompile FP lowering, which rejects FPCR access before this point.
        switch (ins.subop) {
          case FP_RINTP: fn = f32 ? "ceilf" : "ceil"; break;
          case FP_RINTM: fn = f32 ? "floorf" : "floor"; break;
          case FP_RINTZ: fn = f32 ? "truncf" : "trunc"; break;
          case FP_RINTA: fn = f32 ? "roundf" : "round"; break;
          case FP_RINTX: fn = f32 ? "rintf" : "rint"; break;  // signals inexact
          // REG-DISPLAY-FPCR-ROUNDING (`msr fpcr,x0; frintn d0,d0; ret`, 1.25 with
          // round-up set): FRINTN is always to nearest even (1.0), nearbyint
          // follows the mode (2.0). Display keeps such functions, so it needs
          // both names. See test_display_unmodeled_effects_native.
          case FP_RINTN:
            if (writes_fpcr) { fn = f32 ? "roundevenf" : "roundeven"; break; }
            [[fallthrough]];
          case FP_RINTI: fn = f32 ? "nearbyintf" : "nearbyint"; break;
          default:
            if (unhandled_op_count) ++*unhandled_op_count;
            return make_var_for_inst(idx, pc, blk);
        }
        if (uses_math_header) *uses_math_header = true;
        CExpr* args[1] = {fp_scalar_operand(ins.src0, ins.width, pc, blk, depth)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 1u, ty, pc, blk);
      }

      case OP_FP_MAX:
      case OP_FP_MIN:
      case OP_FP_MAXNM:
      case OP_FP_MINNM: {
        const bool f32 = (ins.width == 32u);
        const char* fn = nullptr;
        if (ins.op == OP_FP_MAXNM || ins.op == OP_FP_MINNM) {
          if (uses_math_header) *uses_math_header = true;
          fn = (ins.op == OP_FP_MAXNM) ? (f32 ? "fmaxf" : "fmax")
                                       : (f32 ? "fminf" : "fmin");
        }
        else {
          if (uses_arm64_fp_minmax) *uses_arm64_fp_minmax = true;
          fn = (ins.op == OP_FP_MAX) ? (f32 ? "__hex_a64_fmaxf" : "__hex_a64_fmax")
                                     : (f32 ? "__hex_a64_fminf" : "__hex_a64_fmin");
        }
        CExpr* args[2] = {fp_scalar_operand(ins.src0, ins.width, pc, blk, depth),
                          fp_scalar_operand(ins.src1, ins.width, pc, blk, depth)};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 2u, ty, pc, blk);
      }

      case OP_FP_MADD:
      case OP_FP_MSUB: {
        if (uses_math_header) *uses_math_header = true;
        // Fused ops: src0 = n, src1 = m, src2 = a.
        //   FMADD  = fma(n, m, a)     FMSUB  = fma(-n, m, a)
        //   FNMADD = fma(-n, m, -a)   FNMSUB = fma(n, m, -a)
        const bool f32 = (ins.width == 32u);
        const char* fn = f32 ? "fmaf" : "fma";
        const bool neg_n = (ins.subop == FP_MSUB || ins.subop == FP_NMADD);
        const bool neg_a = (ins.subop == FP_NMADD || ins.subop == FP_NMSUB);
        CExpr* n = fp_scalar_operand(ins.src0, ins.width, pc, blk, depth);
        CExpr* a = fp_scalar_operand(ins.src2, ins.width, pc, blk, depth);
        if (neg_n) n = builder->make_unary(CUN_NEG, n, ty, pc, blk);
        if (neg_a) a = builder->make_unary(CUN_NEG, a, ty, pc, blk);
        CExpr* args[3] = {n, fp_scalar_operand(ins.src1, ins.width, pc, blk, depth), a};
        return builder->make_call(hex::StringView(fn, cstr_len_bounded(fn, 32u)), args, 3u, ty, pc, blk);
      }

      case OP_CALL:
      case OP_ICALL:
      case OP_TAILCALL:
        return build_call_expr(idx, depth + 1u);

      case OP_CALL_CLOBBER: {
        if (ins.subop == CLOBBER_KEEP_LO64 && keep_lo64_resolved &&
            keep_lo64_resolved[idx] && ins.src1 != kNoVal && ins.src1 < inst_count) {
          uint32_t cur = ins.src1;
          for (uint32_t hops = 0u; hops < inst_count && cur < inst_count; ++hops) {
            cur = follow_copies(insts, inst_count, cur);
            if (cur >= inst_count || insts[cur].op != OP_CALL_CLOBBER ||
                insts[cur].subop != CLOBBER_KEEP_LO64 || !keep_lo64_resolved[cur] ||
                insts[cur].src1 == kNoVal || insts[cur].src1 >= inst_count) {
              break;
            }
            cur = insts[cur].src1;
          }
          return build_val_expr(cur, depth + 1u);
        }
        // #10016: keep the call PC and register visible at the use,
        // without substituting X0 or the pre-call value. See test_display_post_call_gp.
        if (annotate_clobber && annotate_clobber[idx] &&
            (ins.subop == CLOBBER_FULL ||
             (ins.subop == CLOBBER_KEEP_LO64 && ins.reg_class == REG_CLASS_VEC &&
              annotate_clobber[idx] == kScalarSnapshot)) &&
            ins.src0 < inst_count && insts[ins.src0].block == blk &&
            (insts[ins.src0].op == OP_CALL || insts[ins.src0].op == OP_ICALL)) {
          if (ins.reg_class == REG_CLASS_GP && ins.width == 64u &&
              ((ins.imm >= 4u && ins.imm <= 17u) || ins.imm == 30u || (ins.imm >= 1u && ins.imm <= 3u && annotate_clobber[idx] == kScalarSnapshot)))
            return unknown_post_call_gp(insts[ins.src0].pc, static_cast<uint32_t>(ins.imm), pc, blk);
          if (ins.reg_class == REG_CLASS_FLAGS && annotate_clobber[idx] == kScalarSnapshot)
            return required_cast(CType::u(32u), unknown_post_call_gp(insts[ins.src0].pc, 31u, pc, blk), pc, blk);
          if (annotate_clobber[idx] == kScalarSnapshot) {
            CExpr* args[] = {builder->make_const_int(insts[ins.src0].pc, CType::u(64u), false, true, pc, blk),
                             builder->make_const_int(ins.imm, CType::u(32u), false, false, pc, blk)};
            // #10016 (test_display_post_call_vec128_q): preserve 128-bit post-call
            // vector reads in Display mode via an explicit unresolved helper.
            if (ty.width_bits == 128u) {
              post_call_q_used = true;
              CExpr* raw = builder->make_call(hex::StringView("__hex_unknown_post_call_q"),
                                              args, 2u, CType::u(128u), pc, blk);
              return ty.kind == CTYPE_CUSTOM ? builder->make_bit_cast(ty, raw, pc, blk) : raw;
            }
            const bool single = ty.width_bits == 32u;
            if (single) post_call_s_used = true;
            else post_call_d_used = true;
            const auto name = single ? hex::StringView("__hex_unknown_post_call_s") :
                                       hex::StringView("__hex_unknown_post_call_d");
            return builder->make_call(name, args, 2u, ty, pc, blk);
          }
        }
        if (!display_abi_gaps && has_pass_entry_vectors &&
            bridge_vec_clobber && bridge_vec_clobber[idx] != 0u &&
            ins.subop == CLOBBER_FULL && ins.reg_class == REG_CLASS_VEC &&
            ins.imm < 8u && ins.width == 128u) {
          const SsaCallSite* csite = find_call_site(call_abi, ins.src0);
          if (csite && csite->capture_call_outputs && csite->pass_entry_vectors) {
            return make_entry_vec_lane_u128(static_cast<uint32_t>(ins.imm), pc, blk);
          }
        }
        // Reuse the one evaluated call result, but only for a proven x1
        // return piece. A caller-saved x1 read alone does not prove an ABI.
        const auto* site = direct_wide_return(ins.src0);
        if (!site || site->ret_value_ids[1] != idx || ins.subop != CLOBBER_FULL ||
            ins.reg_class != REG_CLASS_GP || ins.imm != 1u || ins.width != 64u) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        CExpr* whole = make_var_for_inst(ins.src0, pc, blk);
        if (!is_wide_integer(whole)) {
          if (unhandled_op_count) ++*unhandled_op_count;
          return make_var_for_inst(idx, pc, blk);
        }
        const CType u128 = CType::u(128u);
        CExpr* high = builder->make_binary(
            CBIN_SHR, required_cast(u128, whole, pc, blk),
            builder->make_const_int(64u, CType::u(32u), false, false, pc, blk), u128, pc, blk);
        return required_cast(CType::u(64u), high, pc, blk);
      }

      default:
        if (unhandled_op_count) ++*unhandled_op_count;
        return make_var_for_inst(idx, pc, blk);
    }
  }

  CExpr* build_val_expr(uint32_t raw_id, uint32_t depth = 0u) const {
    const uint32_t id = follow_copies(insts, inst_count, raw_id);
    if (id == kNoVal || id >= inst_count) {
      return builder->make_const_int(0ULL, CType::u(64u), false, false, 0ULL, kNoVal);
    }
    if (materialized && materialized[id] != 0u) {
      const IrInst& ins = insts[id];
      CExpr* value = make_var_for_inst(id, ins.pc, ins.block);
      // The C temporary holds both halves, but the call's SSA value is
      // architectural x0. Low-half consumers must not see bits 64..127.
      if (direct_wide_return(id) && is_wide_integer(value)) {
        return required_cast(CType::u(64u), value, ins.pc, ins.block);
      }
      // Match the inline RHS's architectural W-register result. A signed
      // temporary must not reintroduce sign extension when read as X.
      if (ins.reg_class == REG_CLASS_GP && ins.width == 32u &&
          (ins.op == OP_SEXT || ins.op == OP_FP_FCVTZS) &&
          value && value->type.ptr_depth == 0u && value->type.kind == CTYPE_INT &&
          value->type.width_bits == 32u) {
        return required_cast(CType::u(32u), value, ins.pc, ins.block);
      }
      return value;
    }
    return build_inst_rhs(id, depth);
  }
};

static inline CExpr* build_term_cond(const LoweringCtx& lctx,
                                     const BlockTerm& term,
                                     const FoldedCmp* folded_cmp,
                                     uint32_t blk_id) {
  const uint64_t pc = term.pc;
  if (term.op == TERM_COND_FLAG) {
    if (folded_cmp && folded_cmp->op != CMP_NONE) {
      CExpr* e = lctx.build_folded_cmp_expr(*folded_cmp, pc, blk_id, 0u);
      if (e) return e;
    }
    return lctx.build_nzcv_condition(term.val, term.cond, pc, blk_id, 0u);
  }
  if (term.op == TERM_COND_ZERO) {
    bool error_test = lctx.call_abi && lctx.call_abi->error_test_pc &&
        (pc == lctx.call_abi->error_test_pc ||
         (lctx.call_abi->second_error_test_pc && pc == lctx.call_abi->second_error_test_pc));
    if (!error_test && lctx.call_abi && lctx.call_abi->error_carrier_slot) {
      for (uint32_t c = 0u; c < lctx.call_abi->count; ++c) {
        const auto& site = lctx.call_abi->sites[c];
        if (site.resume_error_checked && site.call_inst_id < lctx.inst_count &&
            lctx.insts[site.call_inst_id].pc + 8u == pc) {
          error_test = true;
          break;
        }
      }
    }
    CExpr* v = error_test ? lctx.builder->make_resume_error(pc, blk_id)
                         : lctx.build_val_expr(term.val, 0u);
    const uint8_t w = term.width ? term.width : 64u;
    const bool is_ptr = v && (v->type.ptr_depth > 0u || v->type.kind == CTYPE_PTR);
    if (v && !(is_ptr && w == 64u)) {
      v = lctx.integer_register_bits(v, pc, blk_id);
      if (v && w < 64u && (v->kind != CEXPR_VAR || v->type.width_bits != w)) {
        v = lctx.required_cast(CType::u(w), v, pc, blk_id);
      }
    }
    CExpr* z = lctx.builder->make_const_int(0ULL, CType::u(w), false, false, pc, blk_id);
    return lctx.builder->make_compare(term.cond != 0u ? CCMP_NE : CCMP_EQ, v, z, pc, blk_id);
  }
  if (term.op == TERM_COND_BIT) {
    CExpr* v = lctx.build_val_expr(term.val, 0u);
    const uint8_t w = term.width ? term.width : 64u;
    const CType uty = CType::u(w);
    v = lctx.integer_register_bits(v, pc, blk_id);
    if (v && (v->kind != CEXPR_VAR || !v->type.equals(uty))) {
      v = lctx.required_cast(uty, v, pc, blk_id);
    }
    CExpr* shifted = v;
    if (term.bit_pos != 0u) {
      CExpr* sh = lctx.builder->make_const_int(term.bit_pos, CType::u(32u), false, false, pc, blk_id);
      shifted = lctx.builder->make_binary(CBIN_SHR, v, sh, uty, pc, blk_id);
    }
    CExpr* one = lctx.builder->make_const_int(1ULL, uty, false, false, pc, blk_id);
    CExpr* masked = lctx.builder->make_binary(CBIN_BIT_AND, shifted, one, uty, pc, blk_id);
    CExpr* zero = lctx.builder->make_const_int(0ULL, uty, false, false, pc, blk_id);
    return lctx.builder->make_compare(term.cond != 0u ? CCMP_NE : CCMP_EQ, masked, zero, pc, blk_id);
  }
  if (term.op == TERM_SWITCH) {
    uint32_t sel = term.val;
    if (sel < lctx.inst_count && lctx.insts[sel].op == OP_SWITCH) sel = lctx.insts[sel].src0;
    return lctx.build_val_expr(sel, 0u);
  }
  return nullptr;
}

}  // namespace

// A select condition is not a branch destination. Prune only arms proved
// unreachable for every operand value. A64 logical flag-setting instructions
// set C=V=0, independently of N/Z.
static int known_branch_select_arm(const IrCBackendInput& input, uint32_t count,
                                   const IrInst& ins) {
  const uint32_t flag = follow_copies(input.insts, count, ins.src0);
  if (flag >= count || input.insts[flag].op != OP_FLAG_TST) return 0;
  switch (ins.subop & 15u) {
    case 2u: case 6u: case 8u: return 2;  // CS, VS, HI: false
    case 3u: case 7u: case 9u: return 1;  // CC, VC, LS: true
    default: return 0;
  }
}

// This is only an additional positive proof. Keep unknown operands and the
// budget of the ordinary indirect-branch traversal unchanged.
static bool w_select_may_target_local_literal(const IrCBackendInput& input, uint32_t count,
                                              uint32_t root, uint64_t begin, uint64_t end) {
  struct Candidate {
    uint32_t id;
    bool low32;
  };
  Candidate work[128], seen[128];
  uint32_t pending = 0u, visited = 0u;
  auto push = [&](uint32_t id, bool low32) {
    if (id < count && pending < 128u) work[pending++] = {id, low32};
  };
  push(root, false);
  while (pending != 0u && visited < 128u) {
    const Candidate value = work[--pending];
    bool duplicate = false;
    for (uint32_t i = 0u; i < visited; ++i) {
      if (seen[i].id == value.id && seen[i].low32 == value.low32) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    seen[visited++] = value;
    const IrInst& ins = input.insts[value.id];
    if (ins.op == OP_CONST && value.low32) {
      const uint64_t dest = static_cast<uint32_t>(ins.imm);
      if (dest >= begin && dest < end) return true;
    } else if (ins.op == OP_SELECT &&
               (ins.width == 64u || (ins.width == 32u && ins.reg_class == REG_CLASS_GP))) {
      // Writing Wd zero-extends the selected low word. Never follow flags
      // through src0 as they are not part of either destination.
      const bool low32 = value.low32 || ins.width == 32u;
      const int arm = known_branch_select_arm(input, count, ins);
      if (arm != 2) push(ins.src1, low32);
      if (arm != 1) push(ins.src2, low32);
    } else if (ins.op == OP_COPY && ins.width == 64u) {
      push(ins.src0, value.low32);
    } else if (ins.op == OP_PHI && ins.width == 64u && input.phi_args &&
               ins.phi_off <= input.phi_arg_count &&
               ins.phi_cnt <= input.phi_arg_count - ins.phi_off) {
      for (uint32_t k = 0u; k < ins.phi_cnt && pending < 128u; ++k)
        push(input.phi_args[ins.phi_off + k].val, value.low32);
    }
  }
  return false;
}

// #10016 / 4932422445, test_opaque_stack_chain. BLR can select
// different saved registers on the two incoming edges. Demand a
// single-use tree of full-width GP values. Cycles, mixed sources
// and extra consumers cannot establish target-only use.
static uint32_t saved_indirect_targets(const IrCBackendInput& input, uint32_t count,
                                       const uint32_t* uses, uint32_t root) {
  uint32_t work[32] = {root};
  uint32_t n = 1u, mask = 0u;
  for (uint32_t i = 0u; i < n; ++i) {
    const uint32_t id = follow_copies(input.insts, count, work[i]);
    if (id >= count || uses[id] != 1u) return 0u;
    const auto& v = input.insts[id];
    if (v.dead || v.reg_class != REG_CLASS_GP || v.width != 64u) return 0u;
    if (v.op == OP_CALLEE_SAVED && v.slot >= kSlotX0 + 19u && v.slot <= kSlotX0 + 28u) {
      mask |= 1u << (v.slot - kSlotX0);
      continue;
    }
    if (v.op != OP_PHI || !input.phi_args || !v.phi_cnt || v.phi_cnt > 32u - n ||
        v.phi_off > input.phi_arg_count || v.phi_cnt > input.phi_arg_count - v.phi_off) return 0u;
    for (uint32_t k = 0u; k < v.phi_cnt; ++k) work[n++] = input.phi_args[v.phi_off + k].val;
  }
  return mask;
}

// #10016 / 4933060031, test_sparse_stack_window. A branch can skip
// the sole transfer entirely. Only a path back to that call can read
// earlier callee writes outside the caller's accessed prefix.
static bool transfer_runs_at_most_once(const IrCBackendInput& input, uint32_t block,
                                       hex::Arena& scratch) {
  if (block >= input.block_count) return false;
  hex::ArenaScope scope(scratch);
  auto* seen = hex::arena_alloc_zeroed<uint8_t>(scratch, input.block_count);
  auto* work = hex::arena_alloc_zeroed<uint32_t>(scratch, input.block_count);
  if (!seen || !work) return false;
  uint32_t n = 0u;
  auto visit = [&](int32_t target) {
    if (target < 0 || static_cast<uint32_t>(target) >= input.block_count ||
        static_cast<uint32_t>(target) == block) return false;
    if (!seen[target]) {
      seen[target] = 1u;
      work[n++] = static_cast<uint32_t>(target);
    }
    return true;
  };
  work[n++] = block;
  while (n) {
    const auto& term = input.block_terms[work[--n]];
    switch (term.op) {
      case TERM_BR:
        if (!visit(term.succ_true)) return false;
        break;
      case TERM_COND_FLAG: case TERM_COND_ZERO: case TERM_COND_BIT:
        if (!visit(term.succ_true) || !visit(term.succ_false)) return false;
        break;
      case TERM_RET: case TERM_TAILCALL: case TERM_TRAP:
        break;
      default: return false;
    }
  }
  return true;
}

// #10016, test_jump_table_and_unresolvable_local_branch, corpus 1393,
// 2070. ADR + a scaled byte/halfword or signed word from a table gives
// a target expression even without the table bytes. Only a recovered
// CFG may turn it into a switch. Keep arbitrary local BRs rejected.
static bool is_relative_table_branch(const IrCBackendInput& input, uint32_t count,
                                     uint32_t root) {
  const auto* insts = input.insts;
  const auto get = [&](uint32_t id) -> const IrInst* {
    id = follow_copies(insts, count, id);
    return id < count && !insts[id].dead ? &insts[id] : nullptr;
  };
  const auto* sum = get(root);
  if (!sum || sum->op != OP_ADD || sum->width != 64u || sum->reg_class != REG_CLASS_GP) return false;
  const auto* base = get(sum->src0);
  const auto* offset = get(sum->src1);
  if (!base || base->op != OP_ADDR_GLOBAL || base->subop != 0u ||
      base->imm < input.code_begin || base->imm >= input.code_end || !offset) return false;
  const bool scaled = offset->op == OP_SHL;
  if (scaled) {
    const auto* shift = get(offset->src1);
    if (offset->width != 64u || !shift || shift->op != OP_CONST || shift->imm != 2u) return false;
    offset = get(offset->src0);
  }
  if (!offset || offset->op != OP_MEM_LOAD || offset->reg_class != REG_CLASS_GP) return false;
  // #10016 / 4933060009, test_jump_table_and_unresolvable_local_branch.
  // A displacement from LDRB [X1] is a scalar field. Require the
  // effective address to include a dynamic index into a static table.
  const auto* addr = get(offset->src0);
  if (!addr || addr->op != OP_ADD || addr->width != 64u) return false;
  // #10016 / 4934370216. Either side of ADD may contain the
  // static base. A page offset may also be added before the index
  // or after it. Require one static address and a dynamic operand.
  // #10016 (Agent I, corpus 4607): a jump-table base loaded via adrp+add on
  // multiple paths or carried across a loop forms an OP_PHI whose non-cyclic
  // incoming arms are all static global addresses. Accept that static base
  // while still rejecting dynamic or unindexed pointers.
  const auto is_static_table_base = [&](const IrInst* table) -> bool {
    if (!table) return false;
    if (table->op == OP_ADDR_GLOBAL) return true;
    if (table->op != OP_PHI || !input.phi_args) return false;
    const IrInst* work[16]{};
    const IrInst* seen[16]{};
    uint32_t wn = 0u, sn = 0u;
    bool has_global_leaf = false;
    work[wn++] = table;
    seen[sn++] = table;
    while (wn > 0u) {
      const IrInst* cur = work[--wn];
      if (!cur || cur->op != OP_PHI || cur->phi_cnt == 0u ||
          cur->phi_off > input.phi_arg_count ||
          cur->phi_cnt > input.phi_arg_count - cur->phi_off) return false;
      for (uint32_t k = 0u; k < cur->phi_cnt; ++k) {
        const IrInst* arm = get(input.phi_args[cur->phi_off + k].val);
        if (!arm) return false;
        if (arm->op == OP_ADDR_GLOBAL) {
          has_global_leaf = true;
          continue;
        }
        if (arm->op == OP_ADD && arm->width == 64u) {
          const IrInst* l = get(arm->src0);
          const IrInst* r = get(arm->src1);
          if ((l && r) && ((l->op == OP_ADDR_GLOBAL && r->op == OP_CONST) ||
                           (r->op == OP_ADDR_GLOBAL && l->op == OP_CONST))) {
            has_global_leaf = true;
            continue;
          }
        }
        if (arm->op == OP_PHI) {
          bool already = false;
          for (uint32_t s = 0u; s < sn; ++s) {
            if (seen[s] == arm) { already = true; break; }
          }
          if (already) continue;
          if (sn >= 16u || wn >= 16u) return false;
          seen[sn++] = arm;
          work[wn++] = arm;
          continue;
        }
        return false;
      }
    }
    return has_global_leaf;
  };
  const auto indexed = [&](const IrInst* table, const IrInst* index) {
    return is_static_table_base(table) && index &&
           index->op != OP_CONST && index->op != OP_ADDR_GLOBAL;
  };
  const auto matches = [&](const IrInst* table, const IrInst* index) {
    if (!table || !index) return false;
    if (table->op != OP_ADD || table->width != 64u) return indexed(table, index);
    const auto* left = get(table->src0);
    const auto* right = get(table->src1);
    if (!left || !right) return false;
    if (index->op == OP_CONST) return indexed(left, right) || indexed(right, left);
    return (left->op == OP_CONST && indexed(right, index)) ||
           (right->op == OP_CONST && indexed(left, index));
  };
  const auto* lhs = get(addr->src0);
  const auto* rhs = get(addr->src1);
  if (!matches(lhs, rhs) && !matches(rhs, lhs)) return false;
  const bool sign = (offset->mem_flags & IR_MEM_SIGNED) || offset->is_signed_hint;
  return scaled ? (!sign && offset->width == 32u && (offset->mem_bytes == 1u || offset->mem_bytes == 2u))
                : (sign && offset->width == 64u && offset->mem_bytes == 4u);
}

// A computed branch derived from a local code label is not an external tail call.
// Follow PHIs as well as arithmetic; exhaustion is not proof of an external target.
static bool indirect_branch_targets_own_code(const IrCBackendInput& input, uint32_t count,
                                              uint32_t root) {
  uint64_t begin = input.code_begin, end = input.code_end;
  if (end <= begin) {
    if (!input.block_addrs || !input.block_count) return true;
    begin = UINT64_MAX; end = 0u;
    for (uint32_t i = 0u; i < input.block_count; ++i) {
      const uint64_t a = input.block_addrs[i];
      if (a < begin) begin = a;
      if (a >= end) {
        if (a > UINT64_MAX - 4u) return true;
        end = a + 4u;
      }
    }
    if (end <= begin) return true;
  }
  struct TraceValue {
    uint32_t id;
    bool whole_target;
  };
  TraceValue work[128], seen[128];
  uint32_t pending = 0u, visited = 0u;
  bool saw_w_select = false;
  if (root == kNoVal || root >= count) return true;
  work[pending++] = {root, true};
  while (pending != 0u) {
    const TraceValue value = work[--pending];
    const uint32_t id = value.id;
    uint32_t previous = 0u;
    while (previous < visited && seen[previous].id != id) ++previous;
    if (previous == visited) {
      if (visited == 128u) return true;
      seen[visited++] = value;
    } else {
      if (seen[previous].whole_target || !value.whole_target) continue;
      seen[previous].whole_target = true;
    }
    const IrInst& ins = input.insts[id];
    saw_w_select |= ins.op == OP_SELECT && ins.width == 32u && ins.reg_class == REG_CLASS_GP;
    // A literal destination may come from MOVZ/MOVK or constant folding.
    // A literal used as an arithmetic operand or condition isn't a target.
    if (value.whole_target && ins.op == OP_CONST &&
        ins.imm >= begin && ins.imm < end) return true;
    if (ins.op == OP_ADDR_GLOBAL && ins.imm >= begin && ins.imm < end) return true;
    if (ins.op == OP_ADD && ins.width == 64u && ins.reg_class == REG_CLASS_GP) {
      // AArch64 ADRP names the containing page, which can start before this
      // function. Match only a proven page and its exact in-page constant.
      const auto local_page_address = [&](uint32_t page, uint32_t offset) {
        page = follow_copies(input.insts, count, page);
        offset = follow_copies(input.insts, count, offset);
        if (page >= count || offset >= count) return false;
        const IrInst& p = input.insts[page];
        const IrInst& o = input.insts[offset];
        constexpr uint64_t page_mask = 0xfffu;
        if (p.dead || o.dead || p.op != OP_ADDR_GLOBAL || p.subop != 1u ||
            p.width != 64u || p.reg_class != REG_CLASS_GP || (p.imm & page_mask) != 0u ||
            o.op != OP_CONST || o.imm > page_mask) return false;
        // Alignment and a 12-bit offset prove this addition cannot overflow.
        const uint64_t address = p.imm + o.imm;
        return address >= begin && address < end;
      };
      if (local_page_address(ins.src0, ins.src1) ||
          local_page_address(ins.src1, ins.src0)) return true;
    }
    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_CALL ||
        ins.op == OP_ICALL || ins.op == OP_CALL_CLOBBER) continue;
    const bool forwards_target = value.whole_target && ins.width == 64u;
    auto push = [&](uint32_t v, bool whole_target) {
      if (v == kNoVal) return true;
      if (v >= count || pending >= 128u) return false;
      work[pending++] = {v, whole_target};
      return true;
    };
    if (ins.op == OP_PHI) {
      if (!input.phi_args || ins.phi_off > input.phi_arg_count ||
          ins.phi_cnt > input.phi_arg_count - ins.phi_off) return true;
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k)
        if (!push(input.phi_args[ins.phi_off + k].val, forwards_target)) return true;
    } else if (ins.op == OP_SELECT) {
      const int arm = known_branch_select_arm(input, count, ins);
      if ((arm != 2 && !push(ins.src1, forwards_target)) ||
          (arm != 1 && !push(ins.src2, forwards_target))) return true;
    } else if (!push(ins.src0, forwards_target && ins.op == OP_COPY) ||
               !push(ins.src1, false) || !push(ins.src2, false)) {
      return true;
    }
  }
  return saw_w_select && w_select_may_target_local_literal(input, count, root, begin, end);
}

// Byte range of SP + K + (bounded index << scale), relative to entry SP. The
// index must be an unsigned byte or halfword load or a constant mask.
static bool indexed_frame_address(const IrCBackendInput& input, uint32_t inst_count, const SpOffsetTable& sp,
                                  uint32_t id, uint32_t bytes, int64_t& lo, int64_t& hi) {
  if (id >= inst_count) return false;
  const auto& addr = input.insts[id];
  if (addr.dead || addr.op != OP_ADD || addr.width != 64 || !sp.has_offset(addr.src0) ||
      addr.src1 >= inst_count || sp.is_derived(addr.src1)) return false;
  const auto& shift = input.insts[addr.src1];
  if (shift.dead || shift.op != OP_SHL || shift.width != 64 ||
      shift.src0 >= inst_count || shift.src1 >= inst_count) return false;
  const auto& scale = input.insts[shift.src1];
  if (scale.dead || scale.op != OP_CONST) return false;
  const auto& index = input.insts[shift.src0];
  const bool extend = index.op == OP_SEXT || index.op == OP_ZEXT;
  if (index.dead || index.width != 64 ||
      (extend && (index.imm != 32 || index.src0 >= inst_count))) return false;
  const auto& mask = extend ? input.insts[index.src0] : index;
  // REG-BYTE-INDEX (test_byte_indexed_frame_record). he-016-O0 reads
  // seen[c] as LDRB W0; SXTW X0; LSL #2; LDR [SP+40, X0]. LDRB clears
  // the upper bits, so C=255 ends at SP+1064, below the next object.
  // LDRSB gives no such bound: 0xFF would read at SP+36.
  if (!mask.dead && mask.op == OP_MEM_LOAD && mask.reg_class == REG_CLASS_GP &&
      mask.width == (extend ? 32u : 64u) && (mask.mem_bytes == 1u || mask.mem_bytes == 2u) &&
      !(mask.mem_flags & (IR_MEM_SIGNED | IR_MEM_FP_SIMD))) {
    lo = sp.offset_of(addr.src0);
    return indexed_frame_end(lo, mask.mem_bytes == 1u ? 0xFFu : 0xFFFFu, scale.imm, bytes, hi);
  }
  if (mask.dead || mask.op != OP_AND || mask.width != (extend ? 32 : 64) ||
      mask.src0 >= inst_count || mask.src1 >= inst_count) return false;
  const auto& limit = input.insts[mask.src1];
  if (limit.dead || limit.op != OP_CONST || limit.width != mask.width) return false;
  lo = sp.offset_of(addr.src0);
  return indexed_frame_end(lo, limit.imm, scale.imm, bytes, hi);
}

// The exact ELF name of a verified AAPCS64 library import called by inst `id`,
// or an empty view. A spelling alone is not evidence. Require the library
// binding, no explicit declaration and the loader's own identifier.
static hex::StringView verified_import_name(const IrCBackendInput& input, const IrNameTable& names,
                                            uint32_t id, const SsaCallSite** out_site) {
  const IrInst& call = input.insts[id];
  if (call.op != OP_CALL || !call.imm ||
      (input.code_end > input.code_begin && call.imm >= input.code_begin && call.imm < input.code_end))
    return {};
  const SsaCallSite* site = find_call_site(input.call_abi, id);
  if (!site || !site->has_arg_proto() || !site->library_proto || site->proto_inferred || site->callee_inferred ||
      site->is_variadic || site->partial || !site->ret_declared || site->target != call.imm ||
      site->arg_count > hex::abi::kMaxClassifierArgs || site->variadic_arg_count || site->outgoing_frame_bytes ||
      site->unprototyped_stack_args_unknown || site->abi.variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
      site->abi.call_target != call.imm || site->abi.partial || site->abi.arg_count != site->arg_count ||
      site->abi.stack_arg_bytes || site->abi.uses_x8_sret) return {};
  const auto* sym = names.find_call_by_inst(id);
  if (!sym || !sym->exact_identifier) return {};
  const hex::StringView name(sym->name, sym->name_len);
  *out_site = site;
  if (sym->from_user_ctx) {
    // registerDecompileTarget marks a verified PLT import with 2 | 4. A label
    // typed by the user has no entry. A guess (2) or a user prototype (0)
    // does not identify the glibc function.
    const auto* proto = input.user_ctx ? input.user_ctx->lookup_call_proto(call.imm) : nullptr;
    return !input.til_syms && proto && proto->proto_flags == (2u | 4u) && !proto->arg_count &&
           !proto->leaf_evidence ? name : hex::StringView{};
  }
  if (!sym->from_til || !input.til_syms) return {};
  const TilAddrSymbol* original = nullptr;
  for (uint32_t k = 0; k < input.til_syms->addr_sym_count; ++k) {
    const auto& entry = input.til_syms->addr_syms[k];
    if (entry.addr != call.imm) continue;
    if (original) return {};
    original = &entry;
  }
  return original && original->name && hex::StringView(original->name, original->name_len) == name
             ? name : hex::StringView{};
}

// REG-TRAP-SAVE (test_trap_block_saves). GCC sinks a shrink-wrapped save
// into the cold stack-guard block, where only the unwinder needs it:
//   he-017-O1: stp x21,x22,[sp,#64]; stp x27,x28,[sp,#112]; bl __stack_chk_fail
// The stored X21 is PHI(entry, reload), so it looked like a real register
// input and became a parameter. Require the library void(void) binding.
// he-017-O1 itself keeps in_x21: STR W0,[X25,W20,SXTW #2] runs between the
// save and the reload, and nothing in the function bounds that address.
static bool verified_stack_failure(const IrCBackendInput& input, const IrNameTable& names, uint32_t id) {
  const auto* sym = names.find_call_by_inst(id);
  const hex::StringView expected("__stack_chk_fail");
  if (!sym || hex::StringView(sym->name, sym->name_len) != expected) return false;
  const SsaCallSite* site = nullptr;
  return verified_import_name(input, names, id, &site) == expected && !site->arg_count &&
         !site->ret_value_count && !site->abi.gp_ret_mask && !site->abi.fp_ret_mask &&
         site->abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID;
}

// REG-TRAP-SAVE-DEST (test_trap_save_destination). he-156-O2 calls
// strcat(PHI(X1, previous result), src) between STP and LDP X21,X22.
// Under REG-AAPCS64-PRIVATE-FRAME, an unchanged caller buffer cannot
// include a private save slot. C strcat writes only that destination and
// returns its base, so induction over the loop preserves this fact. An
// SP arm, pointer arithmetic, narrowing or another call breaks the proof.
static bool caller_string_destination(const IrCBackendInput& input, uint32_t count,
                                      const SsaCallSite& site) {
  if (site.ret_value_count != 1u || site.ret_value_ids[0] != site.call_inst_id) return false;
  uint32_t work[32]{site.arg_value_ids[0]};
  uint32_t tail = 1u, edges = 0u;
  bool seeded = false;
  for (uint32_t head = 0; head < tail; ++head) {
    const auto id = work[head];
    if (id >= count) return false;
    const auto& v = input.insts[id];
    if (v.dead || v.width != 64u || v.reg_class != REG_CLASS_GP) return false;
    if (id == site.call_inst_id) continue;
    if (v.op == OP_PARAM && v.slot >= kSlotX0 && v.slot < kSlotX0 + 8u) {
      seeded = true;
      continue;
    }
    if (v.op != OP_PHI || !input.phi_args || !v.phi_cnt ||
        v.phi_off > input.phi_arg_count || v.phi_cnt > input.phi_arg_count - v.phi_off ||
        v.phi_cnt > 64u - edges) return false;
    edges += v.phi_cnt;
    for (uint32_t k = 0; k < v.phi_cnt; ++k) {
      const auto arg = input.phi_args[v.phi_off + k].val;
      uint32_t j = 0;
      while (j < tail && work[j] != arg) ++j;
      if (j < tail) continue;
      if (tail == 32u) return false;
      work[tail++] = arg;
    }
  }
  return seeded;
}

// REG-TRAP-SAVE-ALIAS. Which bytes of this frame can a call write?
enum class FrameWrite : uint8_t { Unclassified, Any, None, Bounded };
static FrameWrite classify_frame_write(const IrCBackendInput& input, uint32_t inst_count,
                                       const IrNameTable& names, uint32_t id) {
  // None: these C, POSIX and glibc <ctype.h> functions only read their
  // arguments, or write allocator storage that is never this frame.
  static constexpr hex::StringView readers[] = {
      "strcmp", "strncmp", "strlen", "memcmp", "strchr", "strrchr", "strstr", "memchr",
      "malloc", "calloc", "aligned_alloc", "realloc", "free", "strdup", "strndup",
      "tolower", "toupper", "isalpha", "isdigit", "isalnum", "isspace", "islower",
      "isupper", "isxdigit", "ispunct", "isprint",
      "__ctype_b_loc", "__ctype_tolower_loc", "__ctype_toupper_loc"};
  // Bounded: these write at most X2 bytes from X0. The caller checks them.
  static constexpr hex::StringView writers[] = {"memset", "memcpy", "memmove", "strncpy"};
  const auto* sym = names.find_call_by_inst(id);
  if (!sym) return FrameWrite::Any;
  // Compare the spelling first. Verifying it may scan every TIL symbol.
  const hex::StringView name(sym->name, sym->name_len);
  FrameWrite effect = FrameWrite::Any;
  for (const auto reader : readers) if (name == reader) effect = FrameWrite::None;
  for (const auto writer : writers) if (name == writer) effect = FrameWrite::Bounded;
  const SsaCallSite* site = nullptr;
  if (name == "strcat") {
    return verified_import_name(input, names, id, &site) == name &&
           library_signature(*site, name, site->arg_count, CType::u(64u)) &&
           caller_string_destination(input, inst_count, *site) ? FrameWrite::None : FrameWrite::Any;
  }
  if (effect == FrameWrite::Any || verified_import_name(input, names, id, &site) != name) return FrameWrite::Any;
  const bool returns_void = site->abi.ret.kind == hex::decomp::ir::CallReturnKind::VOID;
  return library_signature(*site, name, site->arg_count, returns_void ? CType::void_t() : CType::u(64u))
             ? effect : FrameWrite::Any;
}

// True only if `m` cannot write any byte of the 8-byte frame slot at `lo`.
// Every opcode not listed here may write it: STLR, CAS, LDADD, ST1, SVC and
// an indirect call all extend the same memory chain (test_trap_save_aliases).
static bool preserves_frame_slot(const IrCBackendInput& input, uint32_t inst_count, const IrNameTable& names,
                                 const SpOffsetTable& sp, uint8_t* effects, uint32_t id, int64_t lo) {
  const IrInst& m = input.insts[id];
  const auto disjoint = [&](int64_t at, uint64_t bytes) {
    int64_t end = 0;
    return bytes && bytes <= static_cast<uint64_t>(INT64_MAX) &&
           !__builtin_add_overflow(at, static_cast<int64_t>(bytes), &end) && (end <= lo || at >= lo + 8);
  };
  switch (m.op) {
    case OP_PHI: case OP_COPY: case OP_MEM_LOAD: return true;
    case OP_MEM_STORE: {
      if (m.src2 != kNoVal) return false;
      if (sp.has_offset(m.src0)) return disjoint(sp.offset_of(m.src0), m.mem_bytes);
      // STR X2,[X9] with X9 = SP + X3 reached the slot, and so can any
      // address without a proven range, whether or not it names SP.
      int64_t first = 0, last = 0;
      return indexed_frame_address(input, inst_count, sp, m.src0, m.mem_bytes, first, last) &&
             (last <= lo || first >= lo + 8);
    }
    case OP_CALL: {
      auto effect = static_cast<FrameWrite>(effects[id]);
      if (effect == FrameWrite::Unclassified) {
        effect = classify_frame_write(input, inst_count, names, id);
        effects[id] = static_cast<uint8_t>(effect);
      }
      if (effect != FrameWrite::Bounded) return effect == FrameWrite::None;
      // memset(sp, 0, 48) covers a slot at SP+16; memset(sp + 24, 0, 24) does not.
      const SsaCallSite* site = find_call_site(input.call_abi, id);
      uint32_t args[3];
      for (uint32_t a = 0u; a < 3u; ++a) {
        const auto& binding = site->abi.args[a];
        if (binding.kind != hex::decomp::ir::CallArgBindingKind::REG || binding.reg_count != 1u ||
            binding.regs[0].bank != hex::abi::RegBank::GP || binding.regs[0].index != a) return false;
        args[a] = follow_copies(input.insts, inst_count, site->arg_value_ids[a]);
      }
      if (!sp.has_offset(args[0]) || args[2] >= inst_count) return false;
      const IrInst& length = input.insts[args[2]];
      return !length.dead && length.op == OP_CONST && length.width == 64u &&
             (!length.imm || disjoint(sp.offset_of(args[0]), length.imm));
    }
    default: return false;
  }
}

// Remove saves of preserved registers that no instruction can observe: the
// block ends in the call above, which never returns, and contains no load,
// other call or unproven store. Every store must lie in this function's own
// frame, [entry SP - n, entry SP). On success *reloads is null or marks the
// epilogue loads that fed a removed save, as candidates for dead-load removal.
// Returns false on OOM.
static bool remove_trap_saves(hex::Arena& scratch, const IrCBackendInput& input, uint32_t inst_count,
                              const IrNameTable& names, uint8_t** reloads) {
  *reloads = nullptr;
  if (!input.call_abi || !input.call_abi->sites || !input.block_terms) return true;
  bool verified = false;
  for (uint32_t c = 0u; c < input.call_abi->count && !verified; ++c) {
    const uint32_t call = input.call_abi->sites[c].call_inst_id;
    verified = call < inst_count && !input.insts[call].dead && verified_stack_failure(input, names, call);
  }
  if (!verified) return true;
  uint8_t* marks = hex::arena_alloc_zeroed<uint8_t>(scratch, inst_count);
  if (!marks) return false;
  hex::ArenaScope scope(scratch);
  uint32_t* work = hex::arena_alloc_zeroed<uint32_t>(scratch, inst_count);
  uint32_t* seen = hex::arena_alloc_zeroed<uint32_t>(scratch, inst_count);
  uint8_t* effects = hex::arena_alloc_zeroed<uint8_t>(scratch, inst_count);
  if (!work || !seen || !effects) return false;
  uint32_t stamp = 0u;  // At most one per store, so it cannot wrap.
  MemSsaScratch ms{};
  if (!ms.init(scratch, inst_count)) return false;
  SpOffsetTable sp{};
  const auto in_own_frame = [&](const IrInst& v) {
    int64_t end = 0;
    const uint32_t ordered = IR_MEM_VOLATILE | IR_MEM_RELEASE | (v.op == OP_MEM_LOAD ? IR_MEM_ACQUIRE : 0u);
    return !(v.mem_flags & ordered) && v.src2 == kNoVal && v.mem_bytes && sp.has_offset(v.src0) &&
           !__builtin_add_overflow(sp.offset_of(v.src0), static_cast<int64_t>(v.mem_bytes), &end) && end <= 0;
  };
  for (uint32_t c = 0u; c < input.call_abi->count; ++c) {
    const uint32_t call = input.call_abi->sites[c].call_inst_id;
    if (call >= inst_count || input.insts[call].dead || !verified_stack_failure(input, names, call)) continue;
    const auto block = input.insts[call].block;
    if (block >= input.block_count || input.block_terms[block].op != TERM_TRAP ||
        input.block_terms[block].val != kNoVal) continue;
    if (!sp.inst_count && !compute_sp_offsets(scratch, scratch, input.insts, inst_count, input.phi_args,
                                              input.phi_arg_count, &sp, /*keep_const_table=*/false)) return false;
    if (sp.entry_sp_id == kNoVal) return true;
    bool dead_end = true;
    for (uint32_t i = 0u; i < inst_count && dead_end; ++i) {
      const IrInst& v = input.insts[i];
      if (v.dead || v.block != block || i == call) continue;
      switch (v.op) {
        case OP_NOP: case OP_CONST: case OP_COPY: case OP_PHI: case OP_ADD: case OP_SUB:
        case OP_CALL_CLOBBER: case OP_TRAP: break;
        case OP_MEM_STORE: dead_end = i < call && in_own_frame(v); break;
        default: dead_end = false;
      }
    }
    if (!dead_end) continue;
    for (uint32_t i = 0u; i < call; ++i) {
      IrInst& v = input.insts[i];
      if (v.dead || v.block != block || v.op != OP_MEM_STORE || v.mem_bytes != 8u) continue;
      const uint32_t id = follow_copies(input.insts, inst_count, v.src1);
      if (id >= inst_count || (input.insts[id].op != OP_CALLEE_SAVED && input.insts[id].op != OP_PHI)) continue;
      const auto slot = input.insts[id].slot;
      if (input.insts[id].reg_class != REG_CLASS_GP || slot < kSlotX0 + 19u || slot > kSlotX30) continue;
      if (input.insts[id].op == OP_CALLEE_SAVED) {
        v.dead = 1u;
        continue;
      }
      // Every reload behind the PHI must read a slot that received this
      // register's entry value on all paths. Otherwise the function returns
      // with a clobbered X21, and in_x21 must stay visible (test_split_save,
      // "no reaching save"). The walk over nested PHIs needs its own visited
      // set. REG-TRAP-SAVE-MARKS (test_trap_save_order): STP X21,X22 proved
      // the reload of X21, then skipped it while checking MOV X22,X21.
      if (!input.phi_args) continue;
      uint32_t head = 0u, tail = 0u;
      bool valid = true;
      seen[id] = ++stamp;
      work[tail++] = id;
      while (head < tail && valid) {
        const uint32_t cur = work[head++];
        const IrInst& def = input.insts[cur];
        if (def.op == OP_PHI) {
          if (def.phi_off > input.phi_arg_count || def.phi_cnt > input.phi_arg_count - def.phi_off) valid = false;
          for (uint32_t k = 0u; k < def.phi_cnt && valid; ++k) {
            const uint32_t arg = follow_copies(input.insts, inst_count, input.phi_args[def.phi_off + k].val);
            if (arg >= inst_count) { valid = false; break; }
            if (input.insts[arg].op == OP_CALLEE_SAVED && input.insts[arg].slot != slot) { valid = false; break; }
            if (seen[arg] == stamp || (input.insts[arg].op != OP_PHI && input.insts[arg].op != OP_MEM_LOAD)) continue;
            seen[arg] = stamp;
            work[tail++] = arg;
          }
          continue;
        }
        if (!in_own_frame(def)) {
          // LDR X21,[X2] is a local value. LDR X21,[SP+X3] may be a reload.
          valid = !sp.is_derived(def.src0);
          continue;
        }
        const int64_t lo = sp.offset_of(def.src0);
        ms.next_stamp();
        uint32_t mem_head = 0u, mem_tail = 0u;
        bool saved = false;
        valid = def.mem_bytes == 8u &&
                ms.enqueue_memory_inputs(def, input.phi_args, input.phi_arg_count, mem_tail);
        while (mem_head < mem_tail && valid) {
          const uint32_t mem = ms.worklist[mem_head++];
          const IrInst& m = input.insts[mem];
          if (m.dead || m.op == OP_PARAM) { valid = false; break; }
          if (m.op == OP_MEM_STORE && m.src2 == kNoVal && m.mem_bytes == 8u && sp.has_offset(m.src0) &&
              sp.offset_of(m.src0) == lo) {
            const uint32_t value = follow_copies(input.insts, inst_count, m.src1);
            valid = saved = value < inst_count && input.insts[value].op == OP_CALLEE_SAVED &&
                            input.insts[value].slot == slot;
            continue;
          }
          // REG-TRAP-SAVE-ALIAS (test_trap_save_aliases). Anything that may
          // write the slot between the save and the reload ends the proof.
          valid = preserves_frame_slot(input, inst_count, names, sp, effects, mem, lo) &&
                  ms.enqueue_memory_inputs(m, input.phi_args, input.phi_arg_count, mem_tail);
        }
        valid = valid && saved;
      }
      if (!valid) continue;
      v.dead = 1u;
      for (uint32_t k = 0u; k < tail; ++k)
        if (input.insts[work[k]].op == OP_MEM_LOAD && in_own_frame(input.insts[work[k]])) marks[work[k]] = 1u;
    }
  }
  *reloads = marks;
  return true;
}

IrCBackendResult run_ir_c_backend(hex::Arena& out_arena,
                                  hex::Arena& scratch_arena,
                                  const IrCBackendInput& input,
                                  const IrCBackendConfig& config) {
  IrCBackendResult res{};
  const size_t arena_start = out_arena.used();

  if (!input.insts || !input.io_inst_count || !input.block_terms ||
      input.block_count == 0u || input.inst_cap == 0u) {
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  uint32_t inst_count = *input.io_inst_count;
  if (inst_count > input.inst_cap) {
    inst_count = input.inst_cap;
  }

  // ---------------------------------------------------------------------------
  // Stage 1: Freestanding IR Expression Simplification (single Arena buffers)
  // ---------------------------------------------------------------------------
  const uint32_t simp_cap =
      (inst_count + 256u < input.inst_cap) ? (inst_count + 256u) : input.inst_cap;
  FoldedCmp* block_cmps = hex::arena_alloc_zeroed<FoldedCmp>(scratch_arena, input.block_count);
  int32_t* pruned_conditional_targets = scratch_arena.alloc<int32_t>(input.block_count);
  SparseInstMap<FoldedCmp> select_cmps_map{};
  SparseInstMap<PtrAccessInfo> ptr_accesses_map{};
  SparseInstMap<MagicDivMatch> magic_divs_map{};
  const bool s1_ok = block_cmps && pruned_conditional_targets &&
      select_cmps_map.init(scratch_arena, simp_cap) &&
      ptr_accesses_map.init(scratch_arena, simp_cap) &&
      magic_divs_map.init(scratch_arena, simp_cap);
  if (!s1_ok) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  const SparseInstMap<FoldedCmp>* select_cmps = &select_cmps_map;
  const SparseInstMap<PtrAccessInfo>* ptr_accesses = &ptr_accesses_map;
  const SparseInstMap<MagicDivMatch>* magic_divs = &magic_divs_map;

  for (uint32_t b = 0u; b < input.block_count; ++b) pruned_conditional_targets[b] = -1;
  ExprSimplifyOutputs simp_out{};
  simp_out.pruned_conditional_targets = pruned_conditional_targets;
  simp_out.pruned_conditional_cap = input.block_count;
  simp_out.block_cmps = block_cmps;
  simp_out.block_cmp_cap = input.block_count;
  simp_out.sparse_arena = &scratch_arena;
  simp_out.select_cmps_sparse = &select_cmps_map;
  simp_out.ptr_accesses_sparse = &ptr_accesses_map;
  simp_out.magic_divs_sparse = &magic_divs_map;

  // Stage 1 may overwrite dead IR slots in place (MBA materialization / magic-div
  // divisor constants) or append new instructions. Sanitize any caller-supplied
  // slot-keyed type map so originally-dead slots (or trailing slots beyond
  // inst_count) cannot leak unrelated types onto newly written instructions.
  IrTypeMap sanitized_types{};
  const IrTypeMap* effective_types = input.types;
  if (input.types != nullptr) {
    const uint32_t tlim =
        (inst_count < input.types->value_count) ? inst_count : input.types->value_count;
    bool stale_dead_type = false;
    for (uint32_t i = 0u; i < tlim; ++i) {
      if (input.insts[i].dead != 0u &&
          (!input.types->type_of(i).is_unknown() ||
           input.types->source_of(i) != TypeSource::NONE)) {
        stale_dead_type = true;
        break;
      }
    }
    if (stale_dead_type && input.types->compact_ids != nullptr) {
      // Preserve shared type chunks: only the per-slot IDs and sources need
      // copying. An out-of-range ID is the compact map's UNKNOWN sentinel.
      uint32_t* ids = scratch_arena.alloc<uint32_t>(tlim);
      TypeSource* sources = input.types->sources ? scratch_arena.alloc<TypeSource>(tlim) : nullptr;
      if (!ids || (input.types->sources && !sources)) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t i = 0u; i < tlim; ++i) {
        const bool dead = input.insts[i].dead != 0u;
        ids[i] = dead ? input.types->unique_count : input.types->compact_ids[i];
        if (sources) sources[i] = dead ? TypeSource::NONE : input.types->sources[i];
      }
      sanitized_types = *input.types;
      sanitized_types.value_count = tlim;
      sanitized_types.compact_ids = ids;
      sanitized_types.sources = sources;
      effective_types = &sanitized_types;
    } else if (stale_dead_type) {
      IrType* flat_types = scratch_arena.alloc<IrType>(tlim);
      TypeSource* flat_sources = scratch_arena.alloc<TypeSource>(tlim);
      if (!flat_types || !flat_sources) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t i = 0u; i < tlim; ++i) {
        if (input.insts[i].dead != 0u) {
          flat_types[i] = IrType::unknown();
          flat_sources[i] = TypeSource::NONE;
        } else {
          flat_types[i] = input.types->type_of(i);
          flat_sources[i] = input.types->source_of(i);
        }
      }
      sanitized_types.reset();
      sanitized_types.value_count = tlim;
      sanitized_types.indexed_gp_mask = input.types->indexed_gp_mask;
      sanitized_types.types = flat_types;
      sanitized_types.sources = flat_sources;
      effective_types = &sanitized_types;
    } else if (input.types->value_count > inst_count) {
      sanitized_types = *input.types;
      sanitized_types.value_count = inst_count;
      effective_types = &sanitized_types;
    }
  }

  simplify_ir_expressions(input.insts, &inst_count, input.inst_cap,
                          input.block_terms, input.block_count,
                          &config.simplify, &simp_out, &res.simplify_stats);
  if (simp_out.sparse_oom) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  *input.io_inst_count = inst_count;

  // ---------------------------------------------------------------------------
  // Stage 2: IDA Naming + ObjC/Swift Lowering (single Arena tables)
  // ---------------------------------------------------------------------------
  uint32_t live_val_count = 0u;
  uint32_t live_call_count = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u) continue;
    if (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL || ins.op == OP_ADDR_GLOBAL) {
      ++live_call_count;
    }
    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED || ins.op == OP_PHI ||
        ir_op_produces_value(ins)) {
      ++live_val_count;
    }
  }
  const uint32_t var_cap = live_val_count + 16u;
  const uint32_t call_cap = live_call_count + 16u;
  IrVarNameEntry* var_entries = hex::arena_alloc_zeroed<IrVarNameEntry>(scratch_arena, var_cap);
  IrCallSymbolEntry* call_entries = hex::arena_alloc_zeroed<IrCallSymbolEntry>(scratch_arena, call_cap);
  LoweredCallInfo* lowered_calls = hex::arena_alloc_zeroed<LoweredCallInfo>(scratch_arena, call_cap);
  if (!var_entries || !call_entries || !lowered_calls) {
    // HEX-AUD-024: Propagate arena OOM so decompile_arm64_ir_v2 reports IRV2_OOM
    // rather than IRV2_STRUCTURE (regression: test_ir_decompile_native.cpp).
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  IrNamingConfig naming_cfg = config.naming;
  naming_cfg.display_receiver = config.display_abi_gaps;
  ObjcSwiftConfig objc_cfg = config.objc_swift;
  objc_cfg.call_snaps = input.call_snaps;
  objc_cfg.call_snap_count = input.call_snap_count;
  if (!objc_cfg.func_name && naming_cfg.default_func_name) {
    objc_cfg.func_name = naming_cfg.default_func_name;
    objc_cfg.func_name_len = naming_cfg.default_func_name_len;
  }
  if (!naming_cfg.is_swift_abi && objc_cfg.func_name &&
      is_swift_mangled_name(objc_cfg.func_name, objc_cfg.func_name_len)) {
    naming_cfg.is_swift_abi = true;
  }

  // REG-OBJC-DISPATCH: only interactive pseudo-C may use a raw method
  // name. Preserve C syntax, explicit overrides and C++ receiver evidence.
  // See test_objc_dispatch_display_native.cpp.
  const hex::StringView method(objc_cfg.func_name, objc_cfg.func_name_len);
  naming_cfg.objc_method = config.display_abi_gaps && config.fold_global_addresses &&
      !projects_void_imp(config) && !function_returns_void(input, config) && !naming_cfg.is_swift_abi && !config.objc_c_syntax &&
      // An anonymous BL can leave an incidental X0 in a void IMP.
      // Require a declaration or a named call before changing that signature.
      (!input.call_abi || !input.call_abi->count ||
       (input.user_ctx && (input.user_ctx->has_ret_type() || input.user_ctx->name_count))) &&
      !(input.user_ctx && (input.user_ctx->objc_c_syntax || input.user_ctx->has_cxx_this_class() ||
                           input.user_ctx->has_func_name())) &&
      !objc_method_selector(method).empty();

  IrNameTable name_table{};
  name_table.vars = var_entries;
  name_table.var_cap = var_cap;
  name_table.calls = call_entries;
  name_table.call_cap = call_cap;

  assign_ir_names(input.insts, inst_count, input.user_ctx, input.til_syms, &naming_cfg, &name_table);

  uint32_t lowered_count = 0u;
  lower_objc_swift_ir(input.insts, inst_count,
                      input.phi_args, input.phi_arg_count,
                      &name_table, input.user_ctx, input.til_syms, input.sel_table,
                      &objc_cfg, lowered_calls, call_cap, &lowered_count, &res.swift_abi);

  // If Swift ABI was newly discovered (promoting x20/x21/x22 OP_CALLEE_SAVED -> OP_PARAM),
  // re-run naming once so swift_self / swift_error / swift_async receive canonical names.
  if (res.swift_abi.is_swift_abi) {
    naming_cfg.is_swift_abi = true;
    assign_ir_names(input.insts, inst_count, input.user_ctx, input.til_syms, &naming_cfg, &name_table);
  }

  res.var_count = name_table.var_count;
  res.call_count = name_table.call_count;
  res.lowered_objc_swift_count = lowered_count;

  uint8_t* trap_reloads = nullptr;
  if (!remove_trap_saves(scratch_arena, input, inst_count, name_table, &trap_reloads)) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  // ---------------------------------------------------------------------------
  // Stage 3: Recompute exact use counts & decide materialized SSA variables
  // ---------------------------------------------------------------------------
  const uint32_t inst_alloc = inst_count > 0u ? inst_count : 1u;
  uint32_t* use_counts = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_alloc);
  uint8_t* materialized = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc);
  uint8_t* phi_live = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc);
  uint32_t* phi_work = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_alloc);
  if (!use_counts || !materialized || !phi_live || !phi_work) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  uint32_t phi_wt = 0u;
  auto seed_phi = [&](uint32_t raw_id) {
    const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
    if (id != kNoVal && id < inst_count && input.insts[id].dead == 0u &&
        input.insts[id].op == OP_PHI && phi_live[id] == 0u) {
      phi_live[id] = 1u;
      phi_work[phi_wt++] = id;
    }
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op == OP_NOP || ins.op == OP_PHI) continue;
    const SsaCallSite* call_site =
        (input.call_abi != nullptr &&
         (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL))
            ? find_call_site(input.call_abi, i)
            : nullptr;
    // #10016, 826, test_guarded_fcvt_result. X8 is an implicit use by
    // the resume entry. Without PHI copies the call reads an unassigned
    // local for W8 after merging two loads on mutually exclusive paths.
    if (call_site && call_site->has_resume_x8 && !config.display_abi_gaps)
      seed_phi(call_site->resume_x8_val);
    // #10016, test_resume_mixed_receiver. Build edge copies for the
    // implicit loop receiver before materializing its outgoing bank slot.
    if (call_site && call_site->has_resume_x20_val && input.call_abi->mixed_receiver &&
        !config.display_abi_gaps) seed_phi(call_site->resume_x20_val);
    if (call_site && call_site->capture_call_outputs && !config.display_abi_gaps &&
        call_site->sret_value_id < inst_count) seed_phi(call_site->sret_value_id);
    if (call_site && call_site->pass_entry_vectors && call_site->bridge_overrides && !config.display_abi_gaps) {
      if (call_site->bridge_vec_mask) {
        for (uint32_t r = 0u; r < 8u; ++r)
          if ((call_site->bridge_vec_mask & (1u << r)) && call_site->bridge_overrides->vec_vals[r] < inst_count)
            seed_phi(call_site->bridge_overrides->vec_vals[r]);
      }
      if (call_site->bridge_gp_override_mask) {
        for (uint32_t r = 0u; r < 8u; ++r)
          if ((call_site->bridge_gp_override_mask & (1u << r)) && call_site->bridge_overrides->gp_vals[r] < inst_count)
            seed_phi(call_site->bridge_overrides->gp_vals[r]);
      }
    }
    if (call_site && call_site->has_arg_proto()) {
      if (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) seed_phi(ins.src0);
      uint32_t bound_pieces = 0u;
      if (call_site->abi.uses_x8_sret && call_site->sret_value_id != kNoVal) {
        ++bound_pieces;
        seed_phi(call_site->sret_value_id);
      }
      const uint32_t max_args = (call_site->arg_count < hex::abi::kMaxClassifierArgs)
                                    ? call_site->arg_count
                                    : hex::abi::kMaxClassifierArgs;
      for (uint32_t a = 0u; a < max_args; ++a) {
        const auto& b = call_site->abi.args[a];
        using Kind = hex::decomp::ir::CallArgBindingKind;
        const bool is_stack = (b.kind == Kind::STACK || b.kind == Kind::INDIRECT_STACK);
        if (is_stack) {
          if (call_site->arg_value_ids[a] != kNoVal) ++bound_pieces;
        } else {
          const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                  ? b.reg_count
                                  : hex::abi::kMaxClassifierPieces;
          for (uint32_t p = 0u; p < rc; ++p) {
            if (call_site->arg_piece_value_ids[a][p] != kNoVal) ++bound_pieces;
          }
        }
        if (is_stack || b.reg_count <= 1u) {
          seed_phi(call_site->arg_value_ids[a]);
        } else {
          const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                  ? b.reg_count
                                  : hex::abi::kMaxClassifierPieces;
          for (uint32_t p = 0u; p < rc; ++p) {
            seed_phi(call_site->arg_piece_value_ids[a][p]);
          }
        }
      }
      if (input.call_args && ins.call_arg_cnt > bound_pieces &&
          ins.call_arg_off <= input.call_arg_count &&
          ins.call_arg_cnt <= input.call_arg_count - ins.call_arg_off) {
        for (uint32_t k = bound_pieces; k < ins.call_arg_cnt; ++k) {
          seed_phi(input.call_args[ins.call_arg_off + k]);
        }
      }
    } else if ((ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) &&
               input.call_args && ins.call_arg_cnt > 0u &&
               ins.call_arg_off <= input.call_arg_count &&
               ins.call_arg_cnt <= input.call_arg_count - ins.call_arg_off) {
      if (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) {
        seed_phi(ins.src0);
      }
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        seed_phi(input.call_args[ins.call_arg_off + k]);
      }
    } else {
      seed_phi(ins.src0);
      seed_phi(ins.src1);
      seed_phi(ins.src2);
    }
    if (magic_divs->get(i).matched != 0u && magic_divs->get(i).is_modulo != 0u) {
      seed_phi(magic_divs->get(i).dividend);
    }
  }
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    const BlockTerm& t = input.block_terms[b];
    if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
      seed_phi(block_cmps[b].lhs);
      seed_phi(block_cmps[b].rhs);
    } else if (t.val != kNoVal) {
      seed_phi(t.val);
    }
    if (input.fp_returns) input.fp_returns[b].for_each(seed_phi);
  }
  if (input.ret_gp_x1 != kNoVal) seed_phi(input.ret_gp_x1);
  // #10016, test_recursive_saved_input: X19 at the recursive BL may
  // be a PHI used only as an implicit input. The argument is appended
  // after out-of-SSA, so expose its use before PHI materialization.
  if (input.recursive_saved_gp_mask && input.call_snaps && input.code_end > input.code_begin) {
    for (uint32_t c = 0; c < input.call_snap_count; ++c) {
      const auto& sn = input.call_snaps[c];
      if (sn.call_inst >= inst_count) continue;
      const auto& call = input.insts[sn.call_inst];
      if (call.dead || call.imm != input.code_begin ||
          !(call.op == OP_CALL || (call.op == OP_TAILCALL && call.subop == 0u))) continue;
      for (uint32_t r = 19u; r <= 28u; ++r) {
        if (!(input.recursive_saved_gp_mask & (1u << r))) continue;
        const uint32_t id = follow_copies(input.insts, inst_count, sn.gp[r]);
        if (id >= inst_count || input.insts[id].dead) continue;
        seed_phi(id);
        ++use_counts[id];
      }
    }
  }
  // Mark-sweep backward along OP_PHI edges from all non-PHI seeds so dead
  // self-referencing loop-carried PHI cycles are never materialized.
  uint32_t phi_wh = 0u;
  while (phi_wh < phi_wt) {
    const uint32_t pid = phi_work[phi_wh++];
    const IrInst& ph = input.insts[pid];
    if (!input.phi_args || ph.phi_cnt == 0u ||
        ph.phi_off > input.phi_arg_count ||
        ph.phi_cnt > input.phi_arg_count - ph.phi_off) {
      continue;
    }
    for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
      seed_phi(input.phi_args[ph.phi_off + k].val);
    }
  }

  uint32_t saved_receiver = kNoVal;
  auto bump_use = [&](uint32_t raw_id) {
    const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
    if (id != kNoVal && id < inst_count) {
      ++use_counts[id];
    }
  };

  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op == OP_NOP || (ins.op == OP_PHI && phi_live[i] == 0u)) continue;
    const SsaCallSite* call_site =
        (input.call_abi != nullptr &&
         (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL))
            ? find_call_site(input.call_abi, i)
            : nullptr;
    if (ins.op == OP_ROR && ins.width == 64u && ins.reg_class == REG_CLASS_GP) {
      const uint32_t count = follow_copies(input.insts, inst_count, ins.src1);
      if (count < inst_count && input.insts[count].op != OP_CONST) {
        const uint32_t operands[] = {ins.src0, ins.src1};
        for (uint32_t raw : operands) {
          const uint32_t id = follow_copies(input.insts, inst_count, raw);
          if (id >= inst_count) continue;
          const IrInst& v = input.insts[id];
          if (v.dead == 0u && ir_op_produces_value(v) &&
              v.op != OP_CONST && v.op != OP_ADDR_GLOBAL && v.op != OP_COPY && v.op != OP_CALL_CLOBBER &&
              v.reg_class != REG_CLASS_MEM && v.reg_class != REG_CLASS_FLAGS) {
            materialized[id] = 1u;
          }
        }
      }
    }
    if (call_site && call_site->capture_call_outputs && !config.display_abi_gaps &&
        call_site->sret_value_id < inst_count) bump_use(call_site->sret_value_id);
    if (call_site && call_site->pass_entry_vectors && call_site->bridge_overrides && !config.display_abi_gaps) {
      if (call_site->bridge_vec_mask) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          const uint32_t vid = call_site->bridge_overrides->vec_vals[r];
          if ((call_site->bridge_vec_mask & (1u << r)) && vid < inst_count) {
            bump_use(vid);
            if (ir_op_has_side_effect(input.insts[vid].op)) materialized[vid] = 1u;
          }
        }
      }
      if (call_site->bridge_gp_override_mask) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          const uint32_t gid = call_site->bridge_overrides->gp_vals[r];
          if ((call_site->bridge_gp_override_mask & (1u << r)) && gid < inst_count) {
            bump_use(gid);
            if (ir_op_has_side_effect(input.insts[gid].op)) materialized[gid] = 1u;
          }
        }
      }
    }
    // #10016, test_forwarded_receiver_result. A call result used
    // only as a receiver must be bound at the resume point, not spilled
    // as a live-in before its producing BL.
    if (call_site && !config.display_abi_gaps && input.call_abi->resume_x8_general &&
        call_site->has_resume_x20_val && call_site->resume_x20_val < inst_count &&
        (input.insts[call_site->resume_x20_val].op == OP_CALL ||
         (input.call_abi->mixed_receiver && input.insts[call_site->resume_x20_val].op == OP_PHI)))
      bump_use(call_site->resume_x20_val);
    // #10016, test_resume_saved_second_result. A restored X1 may have
    // no ordinary SSA consumer. Count the explicit resume use before
    // choosing the producer's return plan, or its second piece is unbound.
    if (call_site && !config.display_abi_gaps && input.call_abi->resume_x8_general) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        if (!(call_site->resume_extra_gp_mask & (1u << r))) continue;
        const uint32_t id = call_site->resume_extra_gp_vals[r];
        if (id < inst_count && input.insts[id].op == OP_CALL_CLOBBER) bump_use(id);
      }
    }
    if (call_site && call_site->frame_step && !config.display_abi_gaps) {
      for (uint32_t r = 0u; r < 8u; ++r) {
        if ((call_site->frame_step_gp_mask & (1u << r)) && call_site->frame_step_gp_vals[r] < inst_count)
          bump_use(call_site->frame_step_gp_vals[r]);
        if ((call_site->frame_step_vec_mask & (1u << r)) && call_site->frame_step_vec_vals[r] < inst_count)
          bump_use(call_site->frame_step_vec_vals[r]);
      }
      if (call_site->frame_step_x8_val < inst_count) bump_use(call_site->frame_step_x8_val);
    }
    // #10016, test_single_gp_window. In 767 the receiver also supplies
    // the BLR target. Materialize the actual loaded pointer exactly once.
    if (call_site && call_site->capture_call_outputs && call_site->outgoing_frame_bytes &&
        !config.display_abi_gaps && (ins.call_arg_flags & IR_CALL_SAVED_RECEIVER) &&
        input.call_snaps && input.call_snap_count == 1u && input.call_snaps[0].call_inst == i) {
      const uint32_t id = input.call_snaps[0].gp[20];
      if (id < i && !input.insts[id].dead && input.insts[id].op == OP_MEM_LOAD &&
          input.insts[id].reg_class == REG_CLASS_GP && input.insts[id].mem_bytes == 8u) {
        bump_use(id);
        materialized[id] = 1u;
        saved_receiver = id;
      }
    }
    if (call_site && call_site->has_arg_proto()) {
      if (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) bump_use(ins.src0);
      uint32_t bound_pieces = 0u;
      if (call_site->abi.uses_x8_sret && call_site->sret_value_id != kNoVal) {
        ++bound_pieces;
        bump_use(call_site->sret_value_id);
      }
      const uint32_t max_args = (call_site->arg_count < hex::abi::kMaxClassifierArgs)
                                    ? call_site->arg_count
                                    : hex::abi::kMaxClassifierArgs;
      for (uint32_t a = 0u; a < max_args; ++a) {
        const auto& b = call_site->abi.args[a];
        using Kind = hex::decomp::ir::CallArgBindingKind;
        const bool is_stack = (b.kind == Kind::STACK || b.kind == Kind::INDIRECT_STACK);
        if (is_stack) {
          if (call_site->arg_value_ids[a] != kNoVal) ++bound_pieces;
        } else {
          const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                  ? b.reg_count
                                  : hex::abi::kMaxClassifierPieces;
          for (uint32_t p = 0u; p < rc; ++p) {
            if (call_site->arg_piece_value_ids[a][p] != kNoVal) ++bound_pieces;
          }
        }
        if (is_stack || b.reg_count <= 1u) {
          bump_use(call_site->arg_value_ids[a]);
        } else {
          const uint32_t rc = (b.reg_count <= hex::abi::kMaxClassifierPieces)
                                  ? b.reg_count
                                  : hex::abi::kMaxClassifierPieces;
          for (uint32_t p = 0u; p < rc; ++p) {
            bump_use(call_site->arg_piece_value_ids[a][p]);
          }
        }
      }
      if (input.call_args && ins.call_arg_cnt > bound_pieces &&
          ins.call_arg_off <= input.call_arg_count &&
          ins.call_arg_cnt <= input.call_arg_count - ins.call_arg_off) {
        for (uint32_t k = bound_pieces; k < ins.call_arg_cnt; ++k) {
          bump_use(input.call_args[ins.call_arg_off + k]);
        }
      }
    } else if ((ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL) &&
               input.call_args && ins.call_arg_cnt > 0u &&
               ins.call_arg_off <= input.call_arg_count &&
               ins.call_arg_cnt <= input.call_arg_count - ins.call_arg_off) {
      if (ins.op == OP_ICALL || (ins.op == OP_TAILCALL && ins.subop == 1u)) {
        bump_use(ins.src0);
      }
      for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
        bump_use(input.call_args[ins.call_arg_off + k]);
      }
    } else if (ins.op == OP_CALL_CLOBBER) {
      if (ins.subop == CLOBBER_KEEP_LO64) bump_use(ins.src1);
    } else {
      // REG-SELECT-SHIFT: (a > b) - (a < b) shares CMP. A folded
      // select reads the operands, not packed NZCV. Count actual reads
      // for direct GP parameters only. Numeric readers still need flags.
      // See test_arm64_select_roundtrip_native and test_ir_c_semantics_native.
      const auto& cmp = select_cmps->get(i);
      if (config.display_abi_gaps && ins.op == OP_SELECT && cmp.op != CMP_NONE &&
          !cmp.is_const && cmp.flag_inst == ins.src0 && ins.src0 < i &&
          input.insts[ins.src0].op == OP_FLAG_SUB &&
          cmp.lhs < ins.src0 && cmp.rhs < ins.src0 &&
          input.insts[cmp.lhs].op == OP_PARAM && input.insts[cmp.rhs].op == OP_PARAM &&
          input.insts[cmp.lhs].reg_class == REG_CLASS_GP && input.insts[cmp.rhs].reg_class == REG_CLASS_GP) {
        bump_use(cmp.lhs);
        bump_use(cmp.rhs);
      } else {
        bump_use(ins.src0);
      }
      bump_use(ins.src1);
      bump_use(ins.src2);
      if (input.phi_args && ins.phi_cnt > 0u) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t p = ins.phi_off + k;
          if (p < input.phi_arg_count) bump_use(input.phi_args[p].val);
        }
      }
    }
    if (magic_divs->get(i).matched != 0u && magic_divs->get(i).is_modulo != 0u) {
      bump_use(magic_divs->get(i).dividend);
    }
    if (ins.reg_class == REG_CLASS_GP &&
        ((ins.op == OP_RBIT && ins.subop == BITOP_RBIT && (ins.width == 32u || ins.width == 64u)) ||
         (ins.op == OP_CLZ && ((ins.subop == BITOP_CLZ && ins.width == 64u) ||
                               (ins.subop == BITOP_CLS && (ins.width == 32u || ins.width == 64u)))) ||
         (ins.op == OP_REV && ins.subop == BITOP_REV16 && (ins.width == 32u || ins.width == 64u)) ||
         (ins.op == OP_REV && ins.subop == BITOP_REV32 && ins.width == 64u))) {
      // Keep one evaluation of the source for repeated reads in emitted C.
      const uint32_t src = follow_copies(input.insts, inst_count, ins.src0);
      if (src < inst_count) {
        const IrInst& value = input.insts[src];
        if (value.dead == 0u && ir_op_produces_value(value) &&
            value.op != OP_CONST && value.op != OP_ADDR_GLOBAL && value.op != OP_COPY && value.op != OP_CALL_CLOBBER &&
            value.reg_class != REG_CLASS_MEM && value.reg_class != REG_CLASS_FLAGS) {
          materialized[src] = 1u;
        }
      }
    }
  }
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    const BlockTerm& t = input.block_terms[b];
    if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
      bump_use(block_cmps[b].lhs);
      bump_use(block_cmps[b].rhs);
    } else if (t.val != kNoVal) {
      bump_use(t.val);
    }
    if (input.fp_returns) input.fp_returns[b].for_each(bump_use);
  }
  if (input.ret_gp_x1 != kNoVal) bump_use(input.ret_gp_x1);

  // REG-TRAP-SAVE (test_trap_block_saves): LDP X21,X22 in the epilogue served
  // only the caller and the removed cold save. Without a reader the load of
  // this function's own frame has no effect.
  for (uint32_t i = 0u; trap_reloads && i < inst_count; ++i) {
    IrInst& v = input.insts[i];
    if (!trap_reloads[i] || v.dead || v.op != OP_MEM_LOAD || use_counts[i]) continue;
    v.dead = 1u;
    materialized[i] = 0u;
    const uint32_t addr = follow_copies(input.insts, inst_count, v.src0);
    if (addr < inst_count && use_counts[addr]) --use_counts[addr];
  }

  // #10016, test_display_post_call_scalar (1481, 2328). Branch
  // comparisons may have moved from a flag instruction to the term.
  // Reuse the drained PHI queue. Display can name an unknown scratch register
  // at local uses. A GP value passed to a PHI must be captured once
  // at its definition, without implying an ABI return binding.
  uint32_t* annotate_clobber = nullptr;
  if (config.display_abi_gaps) {
    annotate_clobber = phi_work;
    for (uint32_t i = 0u; i < phi_wt; ++i) annotate_clobber[i] = 0u;
    auto scratch_gp = [](const IrInst& v) {
      return v.reg_class == REG_CLASS_GP && v.width == 64u &&
          ((v.imm >= 1u && v.imm <= 17u) || v.imm == 30u) && v.subop == CLOBBER_FULL;
    };
    auto scalar_fp_clobber = [](const IrInst& v) {
      return v.reg_class == REG_CLASS_VEC && v.width == 128u &&
          v.imm < 8u && v.subop == CLOBBER_FULL;
    };
    auto mark_local = [&](uint32_t id, uint32_t limit, uint32_t block, bool snapshot = false, bool forwarded = false) {
      id = follow_copies(input.insts, inst_count, id);
      if (id >= limit || !use_counts[id]) return;
      const auto& v = input.insts[id];
      if (v.block != block || v.op != OP_CALL_CLOBBER) return;
      // #10016, test_display_post_call_scalar. CMP X8,#1; CSEL VS
      // expands one SSA use into several reads of X8 in packed NZCV.
      const bool gp = scratch_gp(v);
      const bool fp = scalar_fp_clobber(v);
      // #10016, test_display_post_call_gp. STR X8 and a subsequent
      // CSEL may both consume this snapshot. Count only recognized
      // same-block operands. Finalize after seeing every use.
      if (use_counts[id] > 1u) {
        if (gp || fp) ++annotate_clobber[id];
      } else if (snapshot && gp && v.imm >= 4u) {
        annotate_clobber[id] = kScalarSnapshot;
        materialized[id] = 1u;
      } else if (!annotate_clobber[id]) {
        annotate_clobber[id] = forwarded && gp && v.imm <= 3u ? kForwardedGpClobber : kLocalClobber;
      }
    };
    for (uint32_t b = 0u; b < input.block_count; ++b) {
      const auto& t = input.block_terms[b];
      if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && !block_cmps[b].is_const) {
        mark_local(block_cmps[b].lhs, inst_count, b,
                   block_cmps[b].op == CMP_ADD_CARRY || block_cmps[b].op == CMP_ADD_NOCARRY);
        mark_local(block_cmps[b].rhs, inst_count, b);
      } else if (t.op != TERM_RET) {
        mark_local(t.val, inst_count, b);
      }
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const auto& u = input.insts[i];
      if (u.dead) continue;
      // #10016, test_display_post_call_gp. An edge copy reads the
      // named value even when its defining call only runs on one path.
      if (u.op == OP_PHI && phi_live[i] &&
          (u.reg_class == REG_CLASS_GP || u.reg_class == REG_CLASS_VEC) && input.phi_args &&
          u.phi_off <= input.phi_arg_count && u.phi_cnt <= input.phi_arg_count - u.phi_off) {
        for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
          const auto id = follow_copies(input.insts, inst_count, input.phi_args[u.phi_off + k].val);
          if (id >= inst_count) continue;
          const auto& v = input.insts[id];
          const bool ok_reg = (u.reg_class == REG_CLASS_GP) ? scratch_gp(v) : scalar_fp_clobber(v);
          if (v.dead || v.op != OP_CALL_CLOBBER || !ok_reg || v.src0 >= id) continue;
          const auto& call = input.insts[v.src0];
          if (u.reg_class == REG_CLASS_VEC) {
            const SsaCallSite* dwr = find_call_site(input.call_abi, v.src0);
            if (dwr && dwr->has_proto) continue;
          }
          if (call.block == v.block && !call.dead && (call.op == OP_CALL || call.op == OP_ICALL))
            mark_local(id, inst_count, v.block, u.reg_class == REG_CLASS_GP);
        }
        continue;
      }
      auto mark_operand = [&](uint32_t id) { mark_local(id, i, u.block); };
      auto mark_argument = [&](uint32_t id) { mark_local(id, i, u.block, false, true); };
      if (u.op == OP_FLAG_ADD || u.op == OP_FLAG_SUB || u.op == OP_FLAG_TST) {
        mark_local(u.src0, i, u.block, true);
        mark_local(u.src1, i, u.block, true);
        continue;
      }
      if (u.op == OP_ICALL || (u.op == OP_TAILCALL && u.subop == 1u) ||
          u.op == OP_MEM_LOAD || u.op == OP_LOAD ||
          u.op == OP_FP_NEG || u.op == OP_FP_ABS || u.op == OP_FP_SQRT ||
          u.op == OP_FP_CVT || u.op == OP_FP_FCVTZS || u.op == OP_FP_FCVTZU ||
          u.op == OP_FP_RINT || u.op == OP_FP_SCVTF || u.op == OP_FP_UCVTF ||
          (u.reg_class == REG_CLASS_GP &&
           (u.op == OP_NEG || u.op == OP_NOT || u.op == OP_SEXT || u.op == OP_ZEXT ||
            u.op == OP_CLZ || u.op == OP_RBIT || u.op == OP_REV))) {
        mark_operand(u.src0);
      } else if (u.op == OP_MEM_STORE || u.op == OP_FP_CMP || u.op == OP_FP_MOV ||
                 u.op == OP_FP_ADD || u.op == OP_FP_SUB || u.op == OP_FP_MUL || u.op == OP_FP_DIV ||
                 u.op == OP_FP_MAX || u.op == OP_FP_MIN || u.op == OP_FP_MAXNM || u.op == OP_FP_MINNM ||
                 (u.reg_class == REG_CLASS_GP &&
                  (u.op == OP_ADD || u.op == OP_SUB || u.op == OP_AND ||
                   u.op == OP_OR || u.op == OP_XOR || u.op == OP_MUL ||
                   u.op == OP_UDIV || u.op == OP_SDIV || u.op == OP_MULH ||
                   u.op == OP_SHL || u.op == OP_LSR || u.op == OP_ASR ||
                   u.op == OP_ROR || u.op == OP_EXTR || u.op == OP_BFM))) {
        mark_operand(u.src0);
        mark_operand(u.src1);
      } else if (u.op == OP_FP_MADD || u.op == OP_FP_MSUB) {
        mark_operand(u.src0);
        mark_operand(u.src1);
        mark_operand(u.src2);
      } else if ((u.op == OP_SELECT && u.reg_class == REG_CLASS_GP) || u.op == OP_FP_SELECT) {
        mark_operand(u.src1);
        mark_operand(u.src2);
      } else if (u.op == OP_CALL || u.op == OP_TAILCALL) {
        if (input.call_args && u.call_arg_off <= input.call_arg_count &&
            u.call_arg_cnt <= input.call_arg_count - u.call_arg_off) {
          for (uint32_t k = 0u; k < u.call_arg_cnt; ++k) mark_argument(input.call_args[u.call_arg_off + k]);
        } else {
          mark_operand(u.src0); mark_operand(u.src1); mark_operand(u.src2);
        }
      } else if (u.op == OP_NEON_INTRINSIC) {
        mark_operand(u.src0); mark_operand(u.src1); mark_operand(u.src2);
      }
      if (u.op == OP_ICALL && input.call_args && u.call_arg_off <= input.call_arg_count &&
          u.call_arg_cnt <= input.call_arg_count - u.call_arg_off) {
        for (uint32_t k = 0u; k < u.call_arg_cnt; ++k) mark_argument(input.call_args[u.call_arg_off + k]);
      }
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (use_counts[i] <= 1u || !annotate_clobber[i]) continue;
      const bool complete = annotate_clobber[i] == use_counts[i];
      if (scratch_gp(input.insts[i]) && input.insts[i].imm >= 4u) {
        annotate_clobber[i] = complete ? kScalarSnapshot : 0u;
        if (complete) materialized[i] = 1u;
      } else {
        // Defer X1..X3 and scalar FP snapshot materialization until after return
        // planning so genuine multi-GP / FP / HFA return bindings take precedence.
        annotate_clobber[i] = complete ? kLocalClobber : 0u;
      }
    }
  }

  // Integer NZCV producers can be evaluated once at their SSA definition.
  // FP comparisons are deliberately excluded: do not change FP exception timing.
  auto is_flags_value_op = [](const IrInst& ins) -> bool {
    if (ins.reg_class != REG_CLASS_FLAGS) return false;
    switch (ins.op) {
      case OP_FLAG_ADD: case OP_FLAG_SUB: case OP_FLAG_ADC: case OP_FLAG_SBC:
      case OP_FLAG_TST: case OP_FLAG_CCMP:
        return true;
      default:
        return false;
    }
  };
  // REG-DISPLAY-FP-ENVIRONMENT: `fadd d0,d0,d1; msr fpcr,x0` must not print the
  // sum after the write of the rounding mode. Give FP values their own
  // statement so that they stay in instruction order around the access.
  bool fp_env_order = false;
  for (uint32_t i = 0u; config.display_abi_gaps && i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    fp_env_order = fp_env_order || (!ins.dead && ins.op == OP_SYS_INTRINSIC &&
        (ins.subop == IR_SYS_MRS || ins.subop == IR_SYS_MSR) &&
        (ins.imm == kSysRegFpcr || ins.imm == kSysRegFpsr));
  }
  auto is_fp_arith = [](const IrInst& ins) {
    return (ins.op >= OP_FP_ADD && ins.op <= OP_FP_FCVTZU) ||
           (ins.op >= OP_FP_MAX && ins.op <= OP_FP_RINT) ||
           (ins.op == OP_NEON_INTRINSIC && is_lowered_neon_fp_subop(ins.subop));
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    const bool flags_val = is_flags_value_op(ins);
    if (ins.dead != 0u || (!ir_op_produces_value(ins) && !flags_val)) continue;
    if (ins.op == OP_PARAM || ins.op == OP_CALLEE_SAVED ||
        (ins.op == OP_PHI && phi_live[i] != 0u)) {
      materialized[i] = 1u;
      continue;
    }
    if (ins.op == OP_CONST || ins.op == OP_ADDR_GLOBAL || ins.op == OP_COPY) {
      continue;
    }
    if (ins.reg_class == REG_CLASS_MEM) continue;
    if (ins.reg_class == REG_CLASS_FLAGS) {
      if (flags_val && use_counts[i] > 0u &&
          (use_counts[i] > 1u || ins.op == OP_FLAG_ADC || ins.op == OP_FLAG_SBC ||
           ins.op == OP_FLAG_CCMP)) materialized[i] = 1u;
      continue;
    }
    const bool multi_use = use_counts[i] > 1u;
    const bool side_eff = ir_op_has_side_effect(ins.op) || detail::neon_fp_effect(ins);
    const bool is_user_renamed =
        (ins.var_idx >= 0 && static_cast<uint32_t>(ins.var_idx) < name_table.var_count &&
         (name_table.vars[ins.var_idx].renamed_by_user != 0u ||
          name_table.vars[ins.var_idx].named_by_til != 0u));
    // Naming is not a prerequisite for a real SSA definition. In particular,
    // an inlined load/call with several users must not be evaluated repeatedly.
    if (ins.op != OP_CALL_CLOBBER && (multi_use || (side_eff && (ins.var_idx >= 0 || use_counts[i] > 0u)) || is_user_renamed ||
                                      (fp_env_order && use_counts[i] > 0u && is_fp_arith(ins)))) {
      materialized[i] = 1u;
    }
  }

  // PHI incoming values become named variables so that the out-of-SSA copies
  // (Stage 4b) read a variable, not a re-evaluated expression.
  const uint8_t* sp_off_known = nullptr;
  auto phi_copyable = [&](uint32_t id) -> bool {
    const IrInst& ins = input.insts[id];
    if (ins.dead != 0u || ins.op != OP_PHI || ins.block >= input.block_count ||
        ins.reg_class == REG_CLASS_MEM || phi_live[id] == 0u) {
      return false;
    }
    if (ins.reg_class == REG_CLASS_SP) {
      return sp_off_known != nullptr && sp_off_known[id] == 0u;
    }
    return true;
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (!phi_copyable(i) || !input.phi_args) continue;
    for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
      const uint32_t p = ins.phi_off + k;
      if (p >= input.phi_arg_count) break;
      const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[p].val);
      if (v == kNoVal || v >= inst_count || v == i) continue;
      const IrInst& vi = input.insts[v];
      if (vi.dead != 0u || !ir_op_produces_value(vi) || vi.var_idx < 0 ||
          vi.reg_class == REG_CLASS_MEM || vi.reg_class == REG_CLASS_FLAGS) continue;
      if (vi.op == OP_CONST || vi.op == OP_ADDR_GLOBAL || vi.op == OP_COPY || vi.op == OP_CALL_CLOBBER) continue;
      materialized[v] = 1u;
    }
  }

  // Cut long straight-line expression chains at actual SSA definitions,
  // rather than inventing an undeclared variable at the recursion limit.
  // Earlier definitions are processed in emission order. PHIs are already
  // materialized; unusual forward dependencies still go through validation.
  {
  hex::ArenaScope expr_scope(scratch_arena);
  uint8_t* expr_depth = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  // Both weights saturate at the cut, so they fit in the previous two bytes.
  struct ExprWeight { uint8_t ssa, expanded; };
  ExprWeight* expr_weight = hex::arena_alloc_zeroed<ExprWeight>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (!expr_depth || !expr_weight) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  static constexpr uint8_t kMaterializeDepth = 12u;
  static constexpr uint8_t kMaterializeWeight = 48u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    const bool flags_val = is_flags_value_op(ins);
    if (ins.dead != 0u || materialized[i] != 0u ||
        (!ir_op_produces_value(ins) && !flags_val) ||
        ins.op == OP_CONST || ins.op == OP_ADDR_GLOBAL || ins.op == OP_COPY ||
        ins.op == OP_CALL_CLOBBER ||
        ins.reg_class == REG_CLASS_MEM ||
        (ins.reg_class == REG_CLASS_FLAGS && (!flags_val || use_counts[i] == 0u)) ||
        ins.block >= input.block_count) continue;
    uint8_t max_depth = 0u;
    uint32_t weight = 1u;
    // REG-EXPANDED-OPERANDS (test_expanded_operand_budget): eleven
    // immediate RORs printed 16,377 expression nodes. Nine nested SDIV
    // divisors truncated the output. Charge occurrences in build_inst_rhs,
    // including the zero and signed overflow tests, even for shared nodes.
    const bool sdiv = ins.op == OP_SDIV;
    const bool udiv = ins.op == OP_UDIV;
    bool rotate = false;
    if (ins.op == OP_ROR && (ins.width == 32u || ins.width == 64u)) {
      const uint32_t count = follow_copies(input.insts, inst_count, ins.src1);
      rotate = count < inst_count && input.insts[count].op == OP_CONST &&
               (input.insts[count].imm & (ins.width - 1u)) != 0u;
    }
    // REG-EXPANDED-OPERANDS: split *before* duplication. A uint8_t
    // local for ROR X would truncate the register. Require one reader
    // in this block that explicitly recovers the same unsigned W/X
    // bits, even for a signed SDIV temporary. No edge or load moves.
    const auto can_split = [&](uint32_t v) {
      const IrInst& src = input.insts[v];
      if (ins.reg_class != REG_CLASS_GP || (ins.width != 32u && ins.width != 64u) ||
          src.block != ins.block || src.reg_class != REG_CLASS_GP || src.width != ins.width ||
          use_counts[v] != 1u || (src.op != OP_ROR && src.op != OP_SDIV && src.op != OP_UDIV))
        return false;
      const IrType t = effective_types ? effective_types->type_of(v) : IrType::unknown();
      return t.is_unknown() || ((t.kind == TypeKind::UINT_N || t.kind == TypeKind::INT_N) &&
                                t.bit_width == src.width && !t.ptr_depth && !t.is_const && !t.name_len);
    };
    // Fixed nodes include casts, literals and operators. ROR emits two
    // literal shifts instead of the SSA count operand.
    uint32_t expanded = rotate ? 7u : sdiv ? 15u : udiv ? 5u : 1u;
    auto observe = [&](uint32_t raw_id, uint32_t occurrences = 1u) {
      if (raw_id == kNoVal) return;
      const uint32_t v = follow_copies(input.insts, inst_count, raw_id);
      ExprWeight w{1u, 1u};
      if (v < i && !materialized[v] && expr_weight[v].ssa) {
        if (occurrences > 1u && expanded + occurrences * expr_weight[v].expanded >= kMaterializeWeight &&
            can_split(v)) {
          materialized[v] = 1u;
        } else {
          w = expr_weight[v];
          if (expr_depth[v] > max_depth) max_depth = expr_depth[v];
        }
      }
      weight += w.ssa;
      expanded += occurrences * w.expanded;
    };
    observe(ins.src0, rotate || sdiv ? 2u : 1u);
    observe(ins.src1, rotate ? 0u : sdiv ? 3u : udiv ? 2u : 1u);
    observe(ins.src2);
    if (select_cmps->get(i).op != CMP_NONE && select_cmps->get(i).is_const == 0u) {
      observe(select_cmps->get(i).lhs);
      observe(select_cmps->get(i).rhs);
    }
    if (ptr_accesses->get(i).kind != PTR_EXPR_UNKNOWN) {
      observe(ptr_accesses->get(i).base_val);
      observe(ptr_accesses->get(i).index_val);
    }
    if (magic_divs->get(i).matched != 0u && magic_divs->get(i).is_modulo != 0u) observe(magic_divs->get(i).dividend);
    if (flags_val) weight *= 6u;
    expr_depth[i] = static_cast<uint8_t>(max_depth + 1u);
    if (expr_depth[i] >= kMaterializeDepth || weight >= kMaterializeWeight) {
      materialized[i] = 1u;
      continue;
    }
    expr_weight[i] = {static_cast<uint8_t>(weight),
                      static_cast<uint8_t>(expanded < kMaterializeWeight ? expanded : kMaterializeWeight)};
  }
  }  // release temporary expression analysis arrays

  // 1) Build llsc_role + effect_count + token_phi_uses + llsc_drop_clrex
  //    (deferred 16B Q-register checks run in Step 9 after spill elision).
  // PR #10016 (corpus 4970 OOM regression, test_c_backend_reclaims_stage3_and_sp_scratch):
  // vec128_store_uses is tested only as a boolean flag, so 1B/inst suffices,
  // and LL/SC temporaries (token_phi_uses, effect_count) are scoped to this pass.
  uint8_t* llsc_role = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  uint8_t* vec128_wide = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  uint8_t* vec128_store_uses = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  if (!llsc_role || !vec128_wide || !vec128_store_uses) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  auto mem_bytes_of = [](const IrInst& x) -> uint32_t {
    return x.mem_bytes ? x.mem_bytes : static_cast<uint32_t>((x.width ? x.width : 64u) / 8u);
  };
  uint32_t llsc_pairs = 0u;
  {
    hex::ArenaScope llsc_scope(scratch_arena);
    uint32_t* token_phi_uses = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count + 1u);
    uint32_t* effect_count = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, input.block_count + 1u);
    if (!token_phi_uses || !effect_count) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead != 0u || ins.block >= input.block_count) continue;
      if (ir_op_has_side_effect(ins.op) || detail::neon_fp_effect(ins)) ++effect_count[ins.block];
      if (ins.op == OP_PHI && phi_live[i] != 0u && input.phi_args &&
          (ins.reg_class == REG_CLASS_MEM || ins.slot == kSlotMemToken || ins.slot == kSlotExclusiveMonitor)) {
        for (uint32_t k = 0u; k < ins.phi_cnt && ins.phi_off + k < input.phi_arg_count; ++k) {
          const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[ins.phi_off + k].val);
          if (v < inst_count) ++token_phi_uses[v];
        }
      }
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& st = input.insts[i];
      if (st.dead != 0u || st.op != OP_ATOMIC_STORE || !is_llsc_store(st.subop) ||
          st.reg_class != REG_CLASS_GP || st.block >= input.block_count ||
          st.imm >= inst_count || st.mem_token != static_cast<uint32_t>(st.imm)) continue;
      const uint32_t l = static_cast<uint32_t>(st.imm);
      const IrInst& ld = input.insts[l];
      if (ld.dead != 0u || ld.op != OP_ATOMIC_LOAD || !is_llsc_load(ld.subop) ||
          ld.imm != 0ULL || ld.block >= input.block_count || llsc_role[l] != kLlscNone) continue;
      const uint8_t bytes = st.mem_bytes;
      if (bytes != ld.mem_bytes || (bytes != 1u && bytes != 2u && bytes != 4u && bytes != 8u)) continue;
      const uint32_t a = follow_copies(input.insts, inst_count, st.src0);
      if (a == kNoVal || a != follow_copies(input.insts, inst_count, ld.src0) ||
          st.src1 == kNoVal || st.src2 != kNoVal) continue;
      // No observable operation may be repeated or lost by replacing monitor
      // invalidation with weak CAS. Only the load and store are side effects.
      if (st.block == ld.block) {
        if (effect_count[st.block] != 2u) continue;
      } else {
        const BlockTerm& head = input.block_terms[ld.block];
        if (effect_count[ld.block] != 1u || effect_count[st.block] != 1u ||
            (head.succ_true != static_cast<int32_t>(st.block) &&
             head.succ_false != static_cast<int32_t>(st.block))) continue;
      }
      if (use_counts[i] != token_phi_uses[i] + 1u) continue;
      const BlockTerm& term = input.block_terms[st.block];
      if (term.op != TERM_COND_ZERO && !(term.op == TERM_COND_BIT && term.bit_pos == 0u)) continue;
      if (follow_copies(input.insts, inst_count, term.val) != i) continue;
      const int32_t retry = term.cond != 0u ? term.succ_true : term.succ_false;
      if (retry != static_cast<int32_t>(ld.block)) continue;
      llsc_role[l] = kLlscLoad;
      llsc_role[i] = kLlscStore;
      materialized[i] = 1u;
      if (use_counts[l] != 0u) materialized[l] = 1u;
      ++llsc_pairs;
    }
  }
  bool llsc_drop_clrex = llsc_pairs != 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u) continue;
    if (is_exclusive_access(ins) && llsc_role[i] == kLlscNone) llsc_drop_clrex = false;
  }

  // ---------------------------------------------------------------------------
  // Stage 3b: Non-escaped constant-offset [sp + off] stack-slot promotion
  // ---------------------------------------------------------------------------
  // 2) Compute full-IR O(V + E) SP offset lattice.
  // PR #10016 (corpus 4970 OOM regression, test_c_backend_reclaims_stage3_and_sp_scratch):
  // run_ir_c_backend never queries sp_table.has_const(), so drop the 9B/inst
  // const tables inside compute_sp_offsets(), and allocate MemSsaScratch inside
  // classify_callee_spills()'s spill_scope so its 8B/inst arrays are released
  // before Stage 4 AST construction.
  SpOffsetTable sp_table{};
  if (!compute_sp_offsets(scratch_arena, scratch_arena, input.insts, inst_count,
                          input.phi_args, input.phi_arg_count, &sp_table,
                          /*keep_const_table=*/false)) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  // 3) Derive entry_sp_id, sp_off, and has_sp_off from sp_table.
  const uint32_t entry_sp_id = sp_table.entry_sp_id;
  const int64_t* sp_off = sp_table.offset;
  const uint32_t inst_alloc_n = (inst_count > 0u) ? inst_count : 1u;
  uint8_t* has_sp_off = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc_n);
  uint8_t* callee_saved_spill_only = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc_n);
  uint8_t* elided_spill_inst = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc_n);
  if (!has_sp_off || !callee_saved_spill_only || !elided_spill_inst) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  if (sp_table.state) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      has_sp_off[i] = (sp_table.state[i] == SP_CONST) ? 1u : 0u;
    }
  }

  static constexpr uint32_t kMaxPromotedStackSlots = 64u;
  LoweringCtx::PromotedStackSlot* stack_slots = nullptr;
  uint32_t stack_slot_count = 0u;
  bool promote_sp = false;
  bool private_spills = false;
  uint64_t frame_size = 0u;  // > 0: escaped frame modelled as `uint8_t stack_frame[frame_size]`

  // A reaching store that an unknown callee may read is not a proven spill.
  bool unresolved_saved_stack = false;
  bool private_call_frame = false;
  uint8_t frame_gp_mask = 0u;
  uint32_t frame_result_load = kNoVal;
  uint32_t frame_mask_bool = kNoVal;
  uint32_t frame_mask_trunc = kNoVal;
  uint32_t frame_tail = kNoVal;
  bool frame_steps = false;
  uint32_t frame_carry_vals[32]{};
  uint32_t frame_carry_def_steps[32]{};
  uint32_t frame_carry_last_use[32]{};
  uint8_t frame_carry_slot_idx[32]{};
  uint8_t frame_carry_regs[32]{};
  uint16_t frame_carry_offs[32]{};
  bool frame_carry_is_call_ret[32]{};
  uint8_t frame_carry_count = 0u;
  uint8_t frame_carry_slots = 0u;
  uint8_t frame_carry_slot_regs[10]{};
  uint16_t frame_carry_slot_offs[10]{};
  uint32_t frame_skip_begin = 0u;
  uint32_t frame_skip_end = 0u;
  uint8_t frame_skip_cond_reg = 0u;
  bool frame_skip_nz = false;
  uint8_t frame_ret_carry_reg = 0u;
  bool frame_tail_step = false;
  bool frame_epilogue = false;
  uint32_t stack_transfer_count = 0u;
  uint32_t transfer_block = input.block_count;
  bool stack_arg_candidates = false;
  uint32_t indirect_targets = 0u;
  uint32_t mirrored_gp = 0u;
  uint32_t last_frame_transfer = 0u;
  bool entry_transfers_only = true;
  uint32_t private_stack_bytes = 0u;
  bool caller_stack_in_sp = false;
  if (input.call_abi && input.call_abi->sites) {
    for (uint32_t c = 0u; c < input.call_abi->count; ++c) {
      const auto& site = input.call_abi->sites[c];
      unresolved_saved_stack |= site.unprototyped_stack_args_unknown || site.outgoing_frame_bytes;
      stack_arg_candidates |= site.unprototyped_stack_args_unknown;
      if (site.outgoing_frame_bytes && !config.display_abi_gaps) {
        private_call_frame = true;
        if (site.frame_gp_mask) frame_gp_mask = site.frame_gp_mask;
        ++stack_transfer_count;
        if (site.call_inst_id < inst_count) transfer_block = input.insts[site.call_inst_id].block;
        // #10016, test_opaque_stack_chain. An entry X19 used only
        // as BLR's target cannot also supply a spill slot. The entry
        // shim already passes saved GP registers outside the public ABI.
        if (site.call_inst_id < inst_count) {
          const auto& call = input.insts[site.call_inst_id];
          if (call.op == OP_ICALL || (call.op == OP_TAILCALL && call.subop == 1u))
            indirect_targets |= saved_indirect_targets(input, inst_count, use_counts, call.src0);
        }
        if (site.call_inst_id >= inst_count || (!site.frame_step && input.insts[site.call_inst_id].block != input.entry_block))
          entry_transfers_only = false;
        else if (site.call_inst_id > last_frame_transfer)
          last_frame_transfer = site.call_inst_id;
      }
    }
  }
  // #10016 / 4939453155, test_guard_before_frame_escape. With a
  // 64-byte HVA, SP+48 and SP+56 may hold the caller's saved FP/LR.
  // Copy the whole frame for this first BL. The helper's own frame
  // record must stay outside the copy, including on the return path.
  const bool guard_prefix = private_call_frame && input.call_abi->sites[0].guard_before_escape;
  if (guard_prefix && (stack_arg_candidates || stack_transfer_count != 1u ||
                       !entry_transfers_only || input.call_abi->sites[0].outgoing_frame_bytes < 64u))
    private_call_frame = false;
  // A bounded, noncapturing library call can force byte-array frame lowering
  // without making every byte of that frame observable. Keep the conservative
  // union of all such ranges; unknown calls/escapes still block spill elision.
  bool bounded_frame_exposure = false;
  bool bounded_frame_access = false;
  int64_t bounded_lo = 0, bounded_hi = 0;

  // REG-INDEXED-SPLIT-SAVE (test_indexed_split_save). The address of
  // table[x & mask] need not escape. Accept only an adjacent single-use
  // address, never a value also stored, passed to a call or returned.
  // Keep the access and the frame, and include its entire byte range
  // in the same exclusion interval as bounded library writes.
  auto indexed_frame_range = [&](uint32_t i, int64_t& lo, int64_t& hi) {
    if (i == 0 || i >= inst_count) return false;
    const auto& mem = input.insts[i];
    const auto& addr = input.insts[i - 1];
    if (mem.dead || (mem.op != OP_MEM_LOAD && mem.op != OP_MEM_STORE) ||
        mem.src0 != i - 1 || mem.mem_flags || mem.src2 != kNoVal ||
        sp_table.is_derived(mem.src1) || mem.width != 8u * mem.mem_bytes ||
        addr.dead || addr.op != OP_ADD || addr.width != 64 || addr.block != mem.block ||
        addr.pc != mem.pc || use_counts[i - 1] != 1 || !sp_table.has_offset(addr.src0) ||
        addr.src1 >= inst_count || sp_table.is_derived(addr.src1)) return false;
    return indexed_frame_address(input, inst_count, sp_table, i - 1, mem.mem_bytes, lo, hi);
  };

  auto classify_callee_spills = [&](bool sp_frame_exposed, bool stack_args_unresolved) -> bool {
    hex::ArenaScope spill_scope(scratch_arena);
    MemSsaScratch ms{};
    if (!ms.init(scratch_arena, inst_count)) return false;
    uint8_t* spill_vis = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc_n);
    uint32_t* spill_q = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_alloc_n);
    if (!spill_vis || !spill_q) return false;
    // REG-SPLIT-SAVE, test_split_save. After a conditional prologue
    // the cold path can re-save PHI(entry, reload, ...). Prove a closed
    // private slot before removing this chain. Merely seeing an LDP or
    // a noreturn call cannot exclude a real input or an aliasing read.
    if (!sp_frame_exposed && !stack_args_unresolved && input.phi_args) {
      uint32_t attempted = 0;
      for (uint32_t i = 0; i < inst_count; ++i) {
        const auto& st = input.insts[i];
        if (st.dead || st.op != OP_MEM_STORE || st.mem_bytes != 8 || st.mem_flags || st.src2 != kNoVal ||
            st.src1 >= inst_count || !sp_table.has_offset(st.src0)) continue;
        const auto& phi = input.insts[st.src1];
        if (phi.dead || phi.op != OP_PHI || phi.reg_class != REG_CLASS_GP ||
            phi.width != 64 || phi.slot < 19 || phi.slot > 28 || use_counts[st.src1] != 1 ||
            phi.phi_cnt < 2 || phi.phi_off > input.phi_arg_count ||
            phi.phi_cnt > input.phi_arg_count - phi.phi_off) continue;
        const int64_t lo = sp_off[st.src0];
        if (lo > -8 || (bounded_frame_access && lo < bounded_hi && bounded_lo < lo + 8)) continue;
        // Bound full-function walks to one candidate per preserved GP.
        if (attempted & (1u << phi.slot)) continue;
        attempted |= 1u << phi.slot;
        uint32_t entry = kNoVal;
        bool valid = true, restored = false;
        hex::mem_set(spill_vis, 0, inst_alloc_n);
        for (uint32_t k = 0; k < phi.phi_cnt; ++k) {
          const uint32_t id = input.phi_args[phi.phi_off + k].val;
          if (id >= inst_count) { valid = false; break; }
          const auto& v = input.insts[id];
          if (v.dead || v.width != 64 || v.reg_class != REG_CLASS_GP) { valid = false; break; }
          if (v.op == OP_CALLEE_SAVED && v.slot == phi.slot) {
            entry = id;
          } else if (v.op == OP_MEM_LOAD && !v.mem_flags && v.mem_bytes == 8 &&
                     use_counts[id] == 1 && sp_table.has_offset(v.src0) && sp_off[v.src0] == lo) {
            spill_vis[id] = 1;
            restored = true;
          } else { valid = false; break; }
        }
        if (!valid || !restored || entry == kNoVal) continue;
        for (uint32_t j = 0; j < inst_count; ++j) {
          const auto& v = input.insts[j];
          if (v.dead || i == j || spill_vis[j] ||
              (v.op != OP_MEM_STORE && v.op != OP_MEM_LOAD && v.op != OP_LOAD &&
               !ir_op_is_atomic(v.op))) continue;
          if (!sp_table.is_derived(v.src0)) continue;
          const uint32_t bytes = mem_bytes_of(v);
          if (!sp_table.has_offset(v.src0)) {
            int64_t first, last;
            if (indexed_frame_range(j, first, last) && (last <= lo || first >= lo + 8)) continue;
            valid = false;
            break;
          }
          if (!bytes) { valid = false; break; }
          const int64_t addr = sp_off[v.src0];
          int64_t end = 0;
          if (__builtin_add_overflow(addr, int64_t(bytes), &end)) { valid = false; break; }
          if (end <= lo || addr >= lo + 8) continue;
          if (v.op != OP_MEM_STORE || v.src1 != entry || v.mem_flags ||
              addr != lo || bytes != 8) { valid = false; break; }
        }
        if (!valid) continue;
        // REG-SPLIT-SAVE: a matching store on another branch does not
        // initialize a reload. Walk the union of the reloads' MemorySSA
        // inputs, stopping only at a direct save of this entry value.
        // A bypass to entry memory or a cycle through the re-save fails.
        ms.next_stamp();
        uint32_t head = 0, tail = 0;
        for (uint32_t k = 0; k < phi.phi_cnt && valid; ++k) {
          const uint32_t id = input.phi_args[phi.phi_off + k].val;
          if (id != entry)
            valid = ms.enqueue_memory_inputs(input.insts[id], input.phi_args, input.phi_arg_count, tail);
        }
        bool reached_save = false;
        while (head < tail && valid) {
          const uint32_t id = ms.worklist[head++];
          const auto& v = input.insts[id];
          if (id == i || v.dead || v.op == OP_PARAM) { valid = false; break; }
          if (v.op == OP_MEM_STORE && v.src1 == entry && sp_table.has_offset(v.src0) &&
              sp_off[v.src0] == lo) {
            reached_save = true;
            continue;
          }
          valid = ms.enqueue_memory_inputs(v, input.phi_args, input.phi_arg_count, tail);
        }
        if (!valid || !reached_save) continue;
        elided_spill_inst[i] = elided_spill_inst[st.src1] = 1;
        phi_live[st.src1] = materialized[st.src1] = 0;
        for (uint32_t k = 0; k < phi.phi_cnt; ++k) {
          const uint32_t id = input.phi_args[phi.phi_off + k].val;
          if (id == entry) continue;
          elided_spill_inst[id] = 1;
          materialized[id] = use_counts[id] = 0;
        }
      }
    }

    for (uint32_t cs_idx = 0u; cs_idx < inst_count; ++cs_idx) {
      if (input.insts[cs_idx].dead != 0u || input.insts[cs_idx].op != OP_CALLEE_SAVED) continue;
      hex::mem_set(spill_vis, 0, inst_alloc_n);
      uint32_t qh = 0u, qt = 0u;
      spill_vis[cs_idx] = 1u;
      spill_q[qt++] = cs_idx;
      bool only_spills = true;
      bool saw_spill = false;
      while (qh < qt && only_spills) {
        const uint32_t cur = spill_q[qh++];
        for (uint32_t b = 0u; b < input.block_count; ++b) {
          if (input.block_terms[b].val == cur) {
            only_spills = false;
            break;
          }
        }
        if (!only_spills) break;
        for (uint32_t u = 0u; u < inst_count && only_spills; ++u) {
          const IrInst& ui = input.insts[u];
          if (ui.dead != 0u || ui.op == OP_NOP || elided_spill_inst[u]) continue;
          bool uses_cur = false;
          if (ui.op == OP_PHI && input.phi_args && ui.phi_cnt > 0u) {
            for (uint32_t k = 0u; k < ui.phi_cnt; ++k) {
              const uint32_t pidx = ui.phi_off + k;
              if (pidx < input.phi_arg_count && input.phi_args[pidx].val == cur) {
                uses_cur = true;
                break;
              }
            }
          } else if (ui.op == OP_CALL || ui.op == OP_ICALL || ui.op == OP_TAILCALL) {
            if (ui.src0 == cur || ui.src1 == cur || ui.src2 == cur) {
              only_spills = false;
              break;
            }
            if (const SsaCallSite* site = find_call_site(input.call_abi, u)) {
              if ((site->abi.uses_x8_sret && site->sret_value_id == cur) ||
                  site->arg_count > hex::abi::kMaxClassifierArgs ||
                  site->variadic_arg_count > 16u) {
                only_spills = false;
                break;
              }
              for (uint32_t a = 0; a < site->arg_count && only_spills; ++a) {
                if (site->arg_value_ids[a] == cur ||
                    site->abi.args[a].reg_count > hex::abi::kMaxClassifierPieces) {
                  only_spills = false;
                  break;
                }
                for (uint32_t p = 0; p < site->abi.args[a].reg_count; ++p) {
                  if (site->arg_piece_value_ids[a][p] == cur) only_spills = false;
                }
              }
              for (uint32_t a = 0; a < site->variadic_arg_count; ++a) {
                if (site->variadic_arg_ids[a] == cur) only_spills = false;
              }
            }
            if (input.call_args && ui.call_arg_cnt > 0u &&
                ui.call_arg_off <= input.call_arg_count &&
                ui.call_arg_cnt <= input.call_arg_count - ui.call_arg_off) {
              for (uint32_t k = 0u; k < ui.call_arg_cnt; ++k) {
                if (input.call_args[ui.call_arg_off + k] == cur) {
                  only_spills = false;
                  break;
                }
              }
            }
            continue;
          } else {
            if (ui.src0 == cur || ui.src1 == cur || ui.src2 == cur) uses_cur = true;
          }
          if (!uses_cur) continue;
          if (ui.op == OP_MEM_STORE && ui.src1 == cur && ui.src0 != cur &&
              sp_table.is_derived(follow_copies(input.insts, inst_count, ui.src0))) {
            // Match the store-elision predicate below. A PHI may carry
            // a real input into a store that remains in the emitted C.
            // PR #10016 / HeyDeer 4888750080: opaque SP+16 escape does not
            // rule out a read of saved X30 at SP+8. Only independently
            // proven spills/frame records qualify when the frame is exposed.
            // The bounded-library-call path below separately checks overlap.
            // Regression: test_arm64_wave2_semantic_decode_native, cluster 7b.
            // PR #10016 / Cubic P1 (PRRT_kwDOTzQT387DPDPT): when an unprototyped
            // call may read outgoing stack arguments (stack_args_unresolved), an
            // ordinary IR_MEM_CALLEE_SPILL store can overlap [call_sp + off] and
            // MUST NOT be elided (only IR_MEM_FRAME_RECORD may be elided).
            // When only sp_frame_exposed is true, IR_MEM_CALLEE_SPILL was already
            // independently proven disjoint from SP escapes in ir_ssa.cpp.
            if (follow_copies(input.insts, inst_count, ui.src1) != cs_idx ||
                (ui.mem_flags & IR_MEM_VOLATILE) != 0u ||
                (stack_args_unresolved && (ui.mem_flags & IR_MEM_FRAME_RECORD) == 0u) ||
                (sp_frame_exposed && (ui.mem_flags & IR_MEM_FRAME_RECORD) == 0u &&
                 (ui.mem_flags & IR_MEM_CALLEE_SPILL) == 0u)) {
              only_spills = false;
              break;
            }
            // A live overlapping load observes this write even if the
            // entry register itself has no other SSA value users.
            const uint32_t addr = follow_copies(input.insts, inst_count, ui.src0);
            const uint32_t bytes = mem_bytes_of(ui);
            if (!sp_off || addr >= inst_count || !has_sp_off[addr] || !bytes) {
              only_spills = false;
              break;
            }
            int64_t end = 0;
            if (__builtin_add_overflow(sp_off[addr], static_cast<int64_t>(bytes), &end)) {
              only_spills = false;
              break;
            }
            // Unconditional negative-offset invariant: writes at or above entry_sp
            // are NEVER elided, even in leaf functions.
            if (sp_off[addr] >= 0 || end > 0 ||
                (bounded_frame_exposure && bounded_frame_access &&
                 sp_off[addr] < bounded_hi && bounded_lo < end)) {
              only_spills = false;
              break;
            }
            for (uint32_t r = 0u; r < inst_count && only_spills; ++r) {
              const IrInst& rd = input.insts[r];
              const bool atomic_read =
                  rd.op == OP_ATOMIC_LOAD || rd.op == OP_ATOMIC_RMW || rd.op == OP_ATOMIC_CAS;
              if (rd.dead || (rd.op != OP_MEM_LOAD && rd.op != OP_LOAD && !atomic_read)) continue;
              if (!use_counts[r] && !atomic_read && !(rd.mem_flags & IR_MEM_VOLATILE)) continue;
              const uint32_t ra = follow_copies(input.insts, inst_count, rd.src0);
              if (ra >= inst_count || !has_sp_off[ra]) {
                int64_t first, last;
                if (sp_table.is_derived(ra) &&
                    !(indexed_frame_range(r, first, last) && (last <= sp_off[addr] || first >= end)))
                  only_spills = false;
                continue;
              }
              int64_t rend = 0;
              const uint32_t rb = mem_bytes_of(rd);
              if (!rb || __builtin_add_overflow(sp_off[ra], static_cast<int64_t>(rb), &rend)) {
                only_spills = false;
                break;
              }
              if (sp_off[ra] < end && sp_off[addr] < rend &&
                  memory_store_may_reach_fast(
                      input.insts, inst_count, input.phi_args, input.phi_arg_count,
                      rd.mem_token, u, sp_off[ra] > sp_off[addr] ? sp_off[ra] : sp_off[addr],
                      rend < end ? rend : end,
                      [&](uint32_t write_addr, int64_t* offset) {
                        write_addr = follow_copies(input.insts, inst_count, write_addr);
                        if (write_addr >= inst_count || !has_sp_off[write_addr]) return false;
                        *offset = sp_off[write_addr];
                        return true;
                      },
                      ms)) {
                only_spills = false;
              }
            }
            if (!only_spills) break;
            saw_spill = true;
            continue;
          }
          if (ui.op == OP_COPY) {
            if (spill_vis[u] == 0u) {
              spill_vis[u] = 1u;
              spill_q[qt++] = u;
            }
            continue;
          }
          if (ui.op == OP_PHI) {
            if (spill_vis[u] == 0u) {
              spill_vis[u] = 1u;
              spill_q[qt++] = u;
            }
            continue;
          }
          only_spills = false;
        }
      }
      if (only_spills && saw_spill) {
        callee_saved_spill_only[cs_idx] = 1u;
      }
    }
    return true;
  };
  // One predicate for both slot discovery and statement lowering.
  auto is_elided_callee_store = [&](const IrInst& ins) {
    if (ins.dead != 0u || ins.op != OP_MEM_STORE) return false;
    if (elided_spill_inst[&ins - input.insts]) return true;
    const uint32_t sv = follow_copies(input.insts, inst_count, ins.src1);
    return sv != kNoVal && sv < inst_count &&
           input.insts[sv].op == OP_CALLEE_SAVED && callee_saved_spill_only[sv] &&
           sp_table.is_derived(follow_copies(input.insts, inst_count, ins.src0));
  };

  if (entry_sp_id != kNoVal) {
    auto is_sp_val = [&](uint32_t raw) -> bool {
      const uint32_t id = follow_copies(input.insts, inst_count, raw);
      return (id != kNoVal && id < inst_count && has_sp_off[id] != 0u);
    };

    // Use only the existing resolved-symbol ABI contract for standard
    // bounded memory operations. A pointer type alone never proves an
    // accessible byte range. Require complete scalar bindings, a constant
    // length, no escaping return value, and no additional pointer inputs.
    auto record_bounded_frame_call = [&](uint32_t i) -> bool {
      const IrInst& ins = input.insts[i];
      if (ins.op != OP_CALL || !ins.imm ||
          (input.code_end > input.code_begin && ins.imm >= input.code_begin &&
           ins.imm < input.code_end)) return false;
      const auto* sym = name_table.find_call_by_inst(i);
      if (!sym) return false;
      // REG-SPLIT-SAVE (test_split_save): a live result can qualify
      // only for strtol. Reject e.g. every live strlen here, before
      // scanning the entire address table for duplicate bindings.
      if (use_counts[i] && hex::StringView(sym->name, sym->name_len) != "strtol") return false;
      hex::StringView name(sym->name, sym->name_len);
      if (sym->from_user_ctx) {
        // REG-SPLIT-SAVE (test_split_save, arm64-signature-recovery).
        // registerDecompileTarget stores verified PLT imports alongside
        // user labels. Only its exact import marker can certify the
        // bounded strtol end pointer or memset destination. A rename,
        // inferred argument list or explicit prototype cannot do this.
        if (!input.user_ctx || input.til_syms || !sym->exact_identifier ||
            (name != "strtol" && name != "memset")) return false;
        const auto* proto = input.user_ctx->lookup_call_proto(ins.imm);
        const auto* raw = input.user_ctx->lookup_name(ins.imm);
        if (!proto || proto->proto_flags != (2u | 4u) || proto->arg_count ||
            proto->ret_kind != hex_known_sigs::RET_UINT64 || proto->leaf_evidence ||
            !raw || hex::StringView(raw) != name) return false;
      } else {
        if (!sym->from_til || !input.til_syms) return false;
        // Check the original resolved name, not a sanitized alias.
        const TilAddrSymbol* original = nullptr;
        for (uint32_t k = 0; k < input.til_syms->addr_sym_count; ++k) {
          const TilAddrSymbol& entry = input.til_syms->addr_syms[k];
          if (entry.addr == ins.imm) {
            if (original) return false;
            original = &entry;
          }
        }
        if (!original || !original->name) return false;
        name = hex::StringView(original->name, original->name_len);
      }
      const bool memset_call = name == hex::StringView("memset", 6u) ||
                               name == hex::StringView("_memset", 7u);
      const bool copy_call = name == hex::StringView("memcpy", 6u) ||
                             name == hex::StringView("_memcpy", 7u) ||
                             name == hex::StringView("memmove", 7u) ||
                             name == hex::StringView("_memmove", 8u) ||
                             name == hex::StringView("memcmp", 6u) ||
                             name == hex::StringView("_memcmp", 7u);
      // REG-SPLIT-SAVE (test_split_save): strtol(external, sp, 10)
      // writes one char* at SP even when its integer result is live.
      // An SP-derived input string has unbounded extent. Neither a name
      // nor a user-supplied prototype proves these memory semantics.
      const bool endptr = name == "strtol";
      if (!endptr && ((!memset_call && !copy_call) || use_counts[i])) return false;
      const SsaCallSite* site = find_call_site(input.call_abi, i);
      using Kind = hex::decomp::ir::CallArgBindingKind;
      using RetKind = hex::decomp::ir::CallReturnKind;
      if (!site || site->target != ins.imm || !site->has_proto || site->partial ||
          site->abi.partial || site->arg_count != 3u || site->abi.arg_count != 3u ||
          site->abi.stack_arg_bytes != 0u || site->abi.uses_x8_sret ||
          site->abi.ret.kind != RetKind::GPR1 || site->ret_value_count > 1u ||
          site->variadic_arg_count || site->variadic_order_unknown ||
          site->variadic_extent_unknown || site->unprototyped_stack_args_unknown) return false;
      if (endptr && !library_signature(*site, name, 3u, CType::i(64u))) return false;
      if (sym->from_user_ctx && memset_call &&
          (site->abi.variant != hex::abi::Arm64AbiVariant::AAPCS64 ||
           site->abi.call_target != ins.imm || site->abi.ret.partial ||
           site->abi.gp_ret_mask != 1u || site->abi.fp_ret_mask ||
           !library_signature(*site, name, 3u, CType::ptr_to(CType::void_t())))) return false;
      uint32_t ids[3];
      for (uint32_t a = 0; a < 3u; ++a) {
        const auto& binding = site->abi.args[a];
        if (binding.kind != Kind::REG || binding.reg_count != 1u ||
            binding.regs[0].bank != hex::abi::RegBank::GP || binding.regs[0].index != a ||
            binding.is_aggregate || binding.is_variadic_anonymous ||
            binding.bits != ((memset_call && a == 1u) || (endptr && a == 2u) ? 32u : 64u)) return false;
        ids[a] = follow_copies(input.insts, inst_count, site->arg_value_ids[a]);
        if (ids[a] >= inst_count || input.insts[ids[a]].dead ||
            follow_copies(input.insts, inst_count, site->arg_piece_value_ids[a][0]) != ids[a])
          return false;
      }
      if (endptr) {
        if (!is_sp_val(ids[1]) || sp_table.is_derived(ids[0]) || sp_table.is_derived(ids[2]) ||
            input.insts[ids[1]].width != 64u) return false;
      } else if (!is_sp_val(ids[0]) || (copy_call && !is_sp_val(ids[1])) ||
          (memset_call && is_sp_val(ids[1])) || input.insts[ids[2]].op != OP_CONST ||
          input.insts[ids[2]].width != 64u) return false;
      if (ins.call_arg_cnt != 0u) {
        if (!input.call_args || ins.call_arg_cnt != 3u ||
            ins.call_arg_off > input.call_arg_count ||
            ins.call_arg_cnt > input.call_arg_count - ins.call_arg_off) return false;
        for (uint32_t a = 0; a < 3u; ++a) {
          if (follow_copies(input.insts, inst_count, input.call_args[ins.call_arg_off + a]) != ids[a])
            return false;
        }
      }
      const uint32_t raw[] = {ins.src0, ins.src1, ins.src2};
      for (uint32_t value : raw) {
        if (!is_sp_val(value)) continue;
        const uint32_t id = follow_copies(input.insts, inst_count, value);
        if (id != ids[endptr ? 1 : 0] && (!copy_call || id != ids[1])) return false;
      }
      const uint64_t length = endptr ? 8u : input.insts[ids[2]].imm;
      if (length > (1ULL << 20)) return false;
      int64_t lows[2], highs[2];
      const uint32_t pointers = copy_call ? 2u : 1u;
      for (uint32_t a = 0; a < pointers; ++a) {
        lows[a] = sp_off[ids[endptr ? 1 : a]];
        if (lows[a] >= 0 || lows[a] < -(1LL << 20) ||
            __builtin_add_overflow(lows[a], static_cast<int64_t>(length), &highs[a]) ||
            highs[a] > 0) return false;
      }
      bounded_frame_exposure = true;
      for (uint32_t a = 0; a < pointers && length != 0u; ++a) {
        if (!bounded_frame_access || lows[a] < bounded_lo) bounded_lo = lows[a];
        if (!bounded_frame_access || highs[a] > bounded_hi) bounded_hi = highs[a];
        bounded_frame_access = true;
      }
      return true;
    };

    // 4) Compute bounded_frame_exposure and sp_exposed FIRST (without setting requires_frame yet).
    // #10016, test_indirect_stack_window. An address first passed
    // to a later constructor cannot alias a prior BLR's private copy.
    // The initial straight-line prefix has no incoming exposures.
    // #10016, test_terminal_frame_after_branch (1038). A conditional
    // global store can precede a common prologue. A returning block
    // cannot repeat. No other block may compute, use or publish SP.
    uint32_t frame_block = input.entry_block;
    bool private_prefix = private_call_frame && entry_transfers_only;
    // #10016, test_terminal_frame_bank_join. Only one transfer may
    // leave C. The other calls run in C and update the register bank.
    // A forward-only CFG with a single exit reaches the transfer once.
    const auto* final_site = input.call_abi && input.call_abi->count
        ? &input.call_abi->sites[input.call_abi->count - 1u] : nullptr;
    const bool joined_frame = frame_gp_mask && !entry_transfers_only && stack_transfer_count == 1u &&
        final_site && final_site->frame_gp_mask && final_site->outgoing_frame_bytes &&
        transfer_block < input.block_count && input.block_terms[transfer_block].op == TERM_RET &&
        input.block_terms[transfer_block].val == final_site->call_inst_id &&
        input.call_abi->count > 1u;
    if (joined_frame) {
      frame_block = transfer_block;
      last_frame_transfer = final_site->call_inst_id;
      private_prefix = final_site->capture_call_outputs && final_site->pass_entry_vectors &&
          !final_site->bridge_vec_mask && !final_site->bridge_gp_override_mask &&
          !final_site->restore_entry_gp && !final_site->frame_vec_prefix;
      for (uint32_t c = 0u; private_prefix && c + 1u < input.call_abi->count; ++c) {
        const auto& site = input.call_abi->sites[c];
        const auto id = site.call_inst_id;
        if (id >= last_frame_transfer || id >= inst_count || input.insts[id].op != OP_CALL ||
            input.insts[id].block == frame_block || !site.capture_call_outputs || !site.pass_entry_vectors ||
            site.indirect_result_unknown || site.unprototyped_stack_args_unknown || site.outgoing_frame_bytes)
          private_prefix = false;
      }
      // No earlier call may observe an address into the live frame.
      // Before the join only allow fixed frame setup and proven saves.
      for (uint32_t i = 0u; private_prefix && i < inst_count; ++i) {
        const auto& v = input.insts[i];
        if (v.dead || v.op == OP_PARAM) continue;
        if (v.block == frame_block) {
          // No byte of the live record can be replaced, even partially.
          if (v.op == OP_MEM_STORE && is_sp_val(v.src0)) {
            const auto off = sp_off[follow_copies(input.insts, inst_count, v.src0)];
            if (!v.mem_bytes || off > -16 - static_cast<int64_t>(v.mem_bytes)) private_prefix = false;
          }
          continue;
        }
        if ((v.op == OP_ADD || v.op == OP_SUB) && has_sp_off[i]) continue;
        if (v.op == OP_MEM_STORE && v.block == input.entry_block &&
            (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) && is_sp_val(v.src0) &&
            v.src1 < inst_count && input.insts[v.src1].op == OP_CALLEE_SAVED) continue;
        if (sp_table.is_derived(i) || is_sp_val(v.src0) || is_sp_val(v.src1) || is_sp_val(v.src2))
          private_prefix = false;
      }
    } else if (frame_gp_mask && !entry_transfers_only && transfer_block < input.block_count &&
        input.call_abi->count == 1u && input.block_terms[transfer_block].op == TERM_RET &&
        input.block_terms[transfer_block].val == input.call_abi->sites[0].call_inst_id) {
      frame_block = transfer_block;
      last_frame_transfer = input.call_abi->sites[0].call_inst_id;
      private_prefix = true;
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const auto& v = input.insts[i];
        if (v.dead || v.block == frame_block || v.op == OP_PARAM) continue;
        if (sp_table.is_derived(i) || is_sp_val(v.src0) || is_sp_val(v.src1) || is_sp_val(v.src2)) {
          private_prefix = false;
          break;
        }
      }
    }
    for (uint32_t b = 0u; private_prefix && b < input.block_count; ++b) {
      const auto& t = input.block_terms[b];
      const auto entry = static_cast<int32_t>(input.entry_block);
      if (joined_frame && b != frame_block) {
        auto forward = [&](int32_t dest) {
          return dest > static_cast<int32_t>(b) && static_cast<uint32_t>(dest) < input.block_count;
        };
        if (!forward(t.succ_true) || (t.op != TERM_BR && !forward(t.succ_false))) private_prefix = false;
      }
      if (frame_block != input.entry_block && b != frame_block &&
          (is_sp_val(t.val) || (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE &&
           !block_cmps[b].is_const && (is_sp_val(block_cmps[b].lhs) || is_sp_val(block_cmps[b].rhs)))))
        private_prefix = false;
      if (t.op == TERM_SWITCH || (t.op == TERM_BR && t.succ_true == entry) ||
          ((t.op == TERM_COND_FLAG || t.op == TERM_COND_ZERO || t.op == TERM_COND_BIT) &&
           (t.succ_true == entry || t.succ_false == entry))) private_prefix = false;
    }
    // #10016 / 4938781440, test_frame_gp_alias_execution. The
    // private C body prepares a single terminal BL for the entry shim.
    // A second return would reach the shim with no prepared target.
    const bool three_block_skip = input.block_count == 3u && input.entry_block == 0u &&
        input.block_terms[0].op == TERM_COND_ZERO &&
        ((input.block_terms[0].succ_true == 2 && input.block_terms[0].succ_false == 1) ||
         (input.block_terms[0].succ_true == 1 && input.block_terms[0].succ_false == 2)) &&
        input.block_terms[1].op == TERM_BR && input.block_terms[1].succ_true == 2 &&
        input.block_terms[2].op == TERM_RET;
    if (frame_gp_mask) {
      for (uint32_t b = 0u; private_prefix && b < input.block_count; ++b) {
        if (b == frame_block) continue;
        if (three_block_skip && b == 2u && input.block_terms[b].op == TERM_RET) continue;
        const auto op = input.block_terms[b].op;
        if (op != TERM_BR && op != TERM_COND_FLAG && op != TERM_COND_ZERO && op != TERM_COND_BIT)
          private_prefix = false;
      }
      // #10016, test_frame_tail_transfer. Only the decoded epilogue
      // may follow the first BL. Its final branch must be the second
      // site, with no separate prototype or unresolved arguments.
      if (private_prefix && input.call_abi->count == 2u && input.block_count == 1u &&
          input.call_abi->sites[0].frame_tail && input.call_abi->sites[0].call_inst_id == last_frame_transfer &&
          input.block_terms[0].op == TERM_TAILCALL) {
        const auto& tail = input.call_abi->sites[1];
        const auto id = tail.call_inst_id;
        if (id > last_frame_transfer && id < inst_count && input.block_terms[0].val == id &&
            input.insts[id].op == OP_TAILCALL && !input.insts[id].subop && !input.insts[id].dead &&
            !tail.has_proto && !tail.ret_only_bound && !tail.unprototyped_stack_args_unknown &&
            !tail.indirect_result_unknown && !tail.outgoing_frame_bytes && !tail.capture_call_outputs)
          frame_tail = id;
        else private_call_frame = false;
      } else if (private_prefix && entry_transfers_only &&
                 (input.block_count == 1u || three_block_skip) &&
                 input.call_abi->count > 1u && frame_block == input.entry_block &&
                 input.call_abi->sites[0].frame_gp_mask != 0u &&
                 !input.call_abi->sites[0].frame_tail) {
        // #10016, test_frame_step_execution (759, 1704, 1555, 1427, 1708, 1428)
        // + Round 8 Agent B (2828, 3619, 3777, 3697, 3650, 3668):
        // Verify every subsequent site is a frame_step, cross-step GP values fit in
        // prologue-saved callee-saved registers, optional 3-block skip-to-epilogue
        // branches cleanly on X0 or a carried GP value, and exit returns last BL or carry.
        bool ok = true;
        const uint32_t nc = input.call_abi->count;
        for (uint32_t c = 1u; ok && c < nc; ++c) {
          if (!input.call_abi->sites[c].frame_step) ok = false;
        }
        uint32_t split_step = 0u;
        uint32_t join_step = nc;
        if (ok && three_block_skip) {
          uint32_t prev_blk = 0u;
          for (uint32_t c = 0u; c < nc; ++c) {
            const uint32_t b = input.insts[input.call_abi->sites[c].call_inst_id].block;
            if (b < prev_blk || b >= 3u) { ok = false; break; }
            if (b == 1u && split_step == 0u) split_step = c;
            if (b == 2u && join_step == nc) join_step = c;
            prev_blk = b;
          }
          if (split_step == 0u || split_step >= join_step) ok = false;
        }
        auto step_of = [&](uint32_t id) -> uint32_t {
          for (uint32_t c = 0u; c < nc; ++c) {
            if (id <= input.call_abi->sites[c].call_inst_id) return c;
          }
          return nc;
        };
        uint8_t avail_regs[10]{};
        uint16_t avail_offs[10]{};
        uint32_t avail_count = 0u;
        {
          const uint64_t step_frame_bytes = input.call_abi->sites[0].outgoing_frame_bytes;
          const int64_t exp_sp = -static_cast<int64_t>(step_frame_bytes);
          bool saved_ok[10]{};
          int64_t saved_off[10]{};
          const uint32_t s0_id = input.call_abi->sites[0].call_inst_id;
          for (uint32_t i = 0u; i < s0_id && i < inst_count; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.block != input.entry_block || v.op != OP_MEM_STORE || v.mem_bytes != 8u ||
                !(v.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE)) ||
                !has_sp_off[v.src0]) continue;
            const uint32_t sv = follow_copies(input.insts, inst_count, v.src1);
            if (sv >= inst_count || input.insts[sv].op != OP_CALLEE_SAVED) continue;
            const uint32_t sl = input.insts[sv].slot;
            if (sl < kSlotX0 + 19u || sl > kSlotX0 + 28u) continue;
            const int64_t off = sp_off[v.src0];
            if (off < exp_sp || off > -24 || (off % 8) != 0) continue;
            const uint32_t idx = sl - (kSlotX0 + 19u);
            saved_ok[idx] = true;
            saved_off[idx] = off;
          }
          for (uint32_t i = 0u; i < inst_count; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.op != OP_MEM_STORE || (v.call_arg_flags & (IR_MEM_PROLOGUE_CALLEE_SAVE | IR_MEM_PRE_ESCAPE_SAVE))) continue;
            if (has_sp_off[v.src0]) {
              const int64_t off = sp_off[v.src0];
              const int64_t sz = v.mem_bytes ? static_cast<int64_t>(v.mem_bytes) : 8;
              for (uint32_t idx = 0u; idx < 10u; ++idx) {
                if (saved_ok[idx] && off < saved_off[idx] + 8 && off + sz > saved_off[idx])
                  saved_ok[idx] = false;
              }
            }
          }
          for (uint32_t idx = 0u; idx < 10u; ++idx) {
            if (!saved_ok[idx]) continue;
            avail_regs[avail_count] = static_cast<uint8_t>(19u + idx);
            avail_offs[avail_count] = static_cast<uint16_t>(static_cast<int64_t>(step_frame_bytes) + saved_off[idx]);
            ++avail_count;
          }
        }
        auto record_carry = [&](uint32_t u, uint32_t use_step) -> int32_t {
          if (u >= inst_count) return -1;
          const auto& def = input.insts[u];
          if (def.reg_class != REG_CLASS_GP || def.width > 64u ||
              def.op == OP_CALL_CLOBBER || def.op == OP_CALLEE_SAVED ||
              def.op == OP_PHI || sp_table.is_derived(u))
            return -1;
          for (uint32_t c = 0u; c < frame_carry_count; ++c) {
            if (frame_carry_vals[c] == u) {
              if (use_step > frame_carry_last_use[c]) frame_carry_last_use[c] = use_step;
              return static_cast<int32_t>(c);
            }
          }
          if (frame_carry_count < 32u) {
            const uint32_t ci = frame_carry_count++;
            const uint32_t ds = step_of(u);
            frame_carry_vals[ci] = u;
            frame_carry_def_steps[ci] = (def.op == OP_PARAM) ? 0u : ((def.op == OP_CALL) ? ds + 1u : ds);
            frame_carry_last_use[ci] = use_step;
            frame_carry_is_call_ret[ci] = (def.op == OP_CALL);
            return static_cast<int32_t>(ci);
          }
          return -1;
        };
        auto is_join_clobber_phi = [&](uint32_t id) -> bool {
          if (!three_block_skip || id >= inst_count) return false;
          const auto& v = input.insts[id];
          if (v.op != OP_PHI || v.block != 2u || v.phi_cnt != 2u || !input.phi_args) return false;
          const uint32_t c0 = input.call_abi->sites[split_step - 1u].call_inst_id;
          const uint32_t c1 = input.call_abi->sites[join_step - 1u].call_inst_id;
          bool saw0 = false, saw1 = false;
          for (uint32_t p = 0u; p < 2u; ++p) {
            const uint32_t pv = follow_copies(input.insts, inst_count, input.phi_args[v.phi_off + p].val);
            if (pv < inst_count && input.insts[pv].op == OP_CALL_CLOBBER) {
              if (input.insts[pv].src0 == c0) saw0 = true;
              else if (input.insts[pv].src0 == c1) saw1 = true;
            }
          }
          return saw0 && saw1;
        };
        const uint32_t exit_blk = three_block_skip ? 2u : 0u;
        const uint32_t last_cid = input.call_abi->sites[nc - 1u].call_inst_id;
        const auto term_op = input.block_terms[exit_blk].op;
        bool is_tail = false;
        int32_t ret_carry_idx = -1;
        if (ok && term_op == TERM_TAILCALL && !three_block_skip) {
          if (last_cid < inst_count && input.insts[last_cid].op == OP_TAILCALL &&
              input.block_terms[0].val == last_cid)
            is_tail = true;
          else ok = false;
        } else if (ok && term_op == TERM_RET) {
          const uint32_t rv = input.block_terms[exit_blk].val;
          if (rv != kNoVal) {
            const uint32_t rvu = follow_copies(input.insts, inst_count, rv);
            if (rvu != last_cid) {
              if (three_block_skip && input.insts[rvu].block != 0u) {
                ok = false;
              } else {
                const int32_t ci = record_carry(rvu, nc);
                if (ci >= 0) ret_carry_idx = ci;
                else ok = false;
              }
            } else if (three_block_skip && join_step == nc) {
              // Cannot return blk1's last BL when blk1 can be skipped.
              ok = false;
            }
          }
          for (uint32_t i = last_cid + 1u; ok && i < inst_count; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.op == OP_NOP || v.op == OP_COPY || v.op == OP_CONST || v.op == OP_CALL_CLOBBER) continue;
            if (v.op == OP_PHI && (v.reg_class == REG_CLASS_MEM || is_join_clobber_phi(i))) continue;
            if ((v.op == OP_MEM_LOAD || v.op == OP_LOAD) &&
                (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE)) continue;
            if (v.op == OP_ADD && has_sp_off[i]) continue;
            if (use_counts[i] == 0u && v.op != OP_MEM_STORE && !ir_op_is_atomic(v.op)) continue;
            ok = false;
          }
        } else {
          ok = false;
        }
        int32_t skip_cond_idx = -1;
        bool skip_nz = false;
        if (ok && three_block_skip) {
          const auto& t0 = input.block_terms[0];
          skip_nz = (t0.succ_true == 2) ? (t0.cond != 0u) : (t0.cond == 0u);
          const uint32_t cv = follow_copies(input.insts, inst_count, t0.val);
          const uint32_t b0_last = input.call_abi->sites[split_step - 1u].call_inst_id;
          if (cv == b0_last) {
            skip_cond_idx = -1;
          } else if (cv < inst_count && input.insts[cv].block == 0u) {
            const int32_t ci = record_carry(cv, split_step);
            if (ci >= 0) skip_cond_idx = ci;
            else ok = false;
          } else {
            ok = false;
          }
          // Ensure no live non-trivial instructions exist in blk0 after b0_last
          // or in blk1 after blk1's last call.
          const uint32_t b1_last = input.call_abi->sites[join_step - 1u].call_inst_id;
          for (uint32_t i = 0u; ok && i < inst_count; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.op == OP_NOP || v.op == OP_COPY || v.op == OP_CONST || v.op == OP_CALL_CLOBBER) continue;
            if (v.block == 0u && i > b0_last) {
              if (use_counts[i] == 0u && v.op != OP_MEM_STORE && !ir_op_is_atomic(v.op)) continue;
              ok = false;
            }
            if (v.block == 1u && i > b1_last) {
              if (use_counts[i] == 0u && v.op != OP_MEM_STORE && !ir_op_is_atomic(v.op)) continue;
              ok = false;
            }
          }
        }
        auto check_use = [&](uint32_t user_step, uint32_t raw) {
          if (!ok || raw == kNoVal || raw >= inst_count) return;
          const uint32_t u = follow_copies(input.insts, inst_count, raw);
          const auto& def = input.insts[u];
          if (def.op == OP_CONST || def.reg_class == REG_CLASS_MEM || has_sp_off[u] != 0u) return;
          const uint32_t ds = step_of(u);
          if (ds == user_step) return;
          // Allow step c-1's call X0 (and GP multi-return X1..X3) to be consumed in step c
          // (except across a skip join into blk2).
          if (user_step > 0u && !(three_block_skip && user_step == join_step)) {
            const uint32_t prev_call = input.call_abi->sites[user_step - 1u].call_inst_id;
            if (u == prev_call) return;
            if (def.op == OP_CALL_CLOBBER && def.reg_class == REG_CLASS_GP &&
                def.slot >= kSlotX0 + 1u && def.slot <= kSlotX0 + 3u && def.src0 == prev_call) return;
          }
          // In a 3-block skip, blk1 values cannot cross into blk2.
          if (three_block_skip && user_step >= join_step && ds >= split_step && ds < join_step) {
            ok = false;
            return;
          }
          // PR #10016 (Round 8 Agent B, corpus 2828, 3619, 3777, 3697, 3650, 3668):
          // Carry cross-step GP values in prologue-saved callee-saved registers.
          if (ds < user_step && record_carry(u, user_step) >= 0) return;
          ok = false;
        };
        for (uint32_t i = 0u; ok && i < inst_count; ++i) {
          const auto& v = input.insts[i];
          if (v.dead != 0u || v.op == OP_NOP || v.op == OP_PARAM || v.op == OP_CALLEE_SAVED) continue;
          if (v.op == OP_PHI) {
            if (v.reg_class == REG_CLASS_MEM) continue;
            if (is_join_clobber_phi(i)) {
              bool used_explicitly = false;
              for (uint32_t c = 1u; c < nc; ++c) {
                const auto& cs = input.call_abi->sites[c];
                for (uint32_t r = 0u; r < 8u; ++r) {
                  if ((cs.frame_step_gp_mask & (1u << r)) && cs.frame_step_gp_vals[r] == i) used_explicitly = true;
                  if ((cs.frame_step_vec_mask & (1u << r)) && cs.frame_step_vec_vals[r] == i) used_explicitly = true;
                }
                if (cs.frame_step_x8_val == i) used_explicitly = true;
              }
              if (used_explicitly) ok = false;
              continue;
            }
            ok = false;
            continue;
          }
          if (v.op == OP_CALL_CLOBBER) {
            // Allow GP return lanes x1..x3 from step c-1 (already captured in hex_frame_out->gp[1..3]);
            // other clobbers are only allowed if unused outside implicit bank forwarding.
            const bool ret_gp_lane = (v.reg_class == REG_CLASS_GP &&
                v.slot >= kSlotX0 + 1u && v.slot <= kSlotX0 + 3u && v.src0 < inst_count);
            if (!ret_gp_lane && use_counts[i] != 0u) {
              bool used_explicitly = false;
              for (uint32_t c = 1u; c < nc; ++c) {
                const auto& cs = input.call_abi->sites[c];
                for (uint32_t r = 0u; r < 8u; ++r) {
                  if ((cs.frame_step_gp_mask & (1u << r)) && cs.frame_step_gp_vals[r] == i)
                    used_explicitly = true;
                  if ((cs.frame_step_vec_mask & (1u << r)) && cs.frame_step_vec_vals[r] == i)
                    used_explicitly = true;
                }
                if (cs.frame_step_x8_val == i) used_explicitly = true;
              }
              if (used_explicitly) ok = false;
            }
            continue;
          }
          const uint32_t us = step_of(i);
          if (v.op == OP_CALL || v.op == OP_TAILCALL) {
            const SsaCallSite* cs = find_call_site(input.call_abi, i);
            if (cs && cs->frame_step) {
              for (uint32_t r = 0u; r < 8u; ++r) {
                if (cs->frame_step_gp_mask & (1u << r)) check_use(us, cs->frame_step_gp_vals[r]);
                if (cs->frame_step_vec_mask & (1u << r)) check_use(us, cs->frame_step_vec_vals[r]);
              }
              check_use(us, cs->frame_step_x8_val);
              continue;
            }
          }
          check_use(us, v.src0);
          check_use(us, v.src1);
          check_use(us, v.src2);
          if (v.call_arg_cnt && input.call_args &&
              v.call_arg_off <= input.call_arg_count &&
              v.call_arg_cnt <= input.call_arg_count - v.call_arg_off) {
            for (uint32_t k = 0u; k < v.call_arg_cnt; ++k)
              check_use(us, input.call_args[v.call_arg_off + k]);
          }
        }
        // Linear-scan assign physical callee-saved register slots to carries
        // so disjoint live ranges reuse the same callee-saved register.
        if (ok && frame_carry_count > 0u) {
          uint32_t order[32]{};
          for (uint32_t c = 0u; c < frame_carry_count; ++c) order[c] = c;
          for (uint32_t a = 0u; a < frame_carry_count; ++a) {
            for (uint32_t b = a + 1u; b < frame_carry_count; ++b) {
              if (frame_carry_def_steps[order[b]] < frame_carry_def_steps[order[a]]) {
                const uint32_t tmp = order[a];
                order[a] = order[b];
                order[b] = tmp;
              }
            }
          }
          uint32_t slot_free_at[10]{};
          uint8_t used_slots = 0u;
          for (uint32_t oi = 0u; oi < frame_carry_count; ++oi) {
            const uint32_t c = order[oi];
            const uint32_t ds = frame_carry_def_steps[c];
            int32_t chosen = -1;
            for (uint8_t s = 0u; s < used_slots; ++s) {
              if (slot_free_at[s] <= ds) { chosen = s; break; }
            }
            if (chosen < 0) {
              if (used_slots < avail_count && used_slots < 10u) {
                chosen = used_slots++;
                frame_carry_slot_regs[chosen] = avail_regs[chosen];
                frame_carry_slot_offs[chosen] = avail_offs[chosen];
              } else {
                ok = false;
                break;
              }
            }
            frame_carry_slot_idx[c] = static_cast<uint8_t>(chosen);
            frame_carry_regs[c] = avail_regs[chosen];
            frame_carry_offs[c] = avail_offs[chosen];
            slot_free_at[chosen] = frame_carry_last_use[c];
          }
          if (ok) frame_carry_slots = used_slots;
        }
        if (ok) {
          frame_steps = true;
          frame_tail_step = is_tail;
          frame_ret_carry_reg = (ret_carry_idx >= 0) ? frame_carry_regs[ret_carry_idx] : 0u;
          if (three_block_skip) {
            frame_skip_begin = split_step;
            frame_skip_end = join_step;
            frame_skip_cond_reg = (skip_cond_idx >= 0) ? frame_carry_regs[skip_cond_idx] : 0u;
            frame_skip_nz = skip_nz;
          }
          for (uint32_t c = 0u; c < frame_carry_count; ++c) {
            const uint32_t u = frame_carry_vals[c];
            if (u < inst_count && input.insts[u].op != OP_PARAM) {
              materialized[u] = 1u;
            }
          }
        } else {
          frame_carry_count = 0u;
          private_call_frame = false;
        }
      } else if (!private_prefix || (!joined_frame && input.call_abi->count != 1u) || frame_block >= input.block_count ||
                 input.block_terms[frame_block].op != TERM_RET) {
        private_call_frame = false;
      } else {
        // #10016, test_frame_result_reload (499). BL receives X0=SP+8,
        // writes [X0] and returns an unrelated X0. The shim performs
        // LDR X0,[SP,#8] after the actual BL. Only the returned word
        // itself may be read, below the saved FP/LR pair.
        const auto result = input.block_terms[frame_block].val;
        auto returned_slot = [&]() {
          if (result >= inst_count || result <= last_frame_transfer) return false;
          const auto& load = input.insts[result];
          const auto& site = input.call_abi->sites[0];
          const auto addr = load.src0;
          const auto bytes = site.outgoing_frame_bytes;
          if (load.dead || load.block != input.entry_block || load.op != OP_MEM_LOAD ||
              load.mem_token != last_frame_transfer || load.mem_flags != 0u ||
              load.reg_class != REG_CLASS_GP || load.width != 64u || load.mem_bytes != 8u ||
              addr >= inst_count || !has_sp_off[addr] || sp_off[addr] % 8 ||
              sp_off[addr] < -static_cast<int64_t>(bytes) || sp_off[addr] > -24) return false;
          bool alias = false;
          for (uint32_t r = 0u; r < 8u; ++r) {
            const auto arg = site.arg_value_ids[r];
            if ((frame_gp_mask & (1u << r)) && arg < inst_count && has_sp_off[arg] &&
                sp_off[arg] == sp_off[addr]) alias = true;
          }
          // #10016 / 4867976228, test_opaque_stack_window. A callee
          // may derive its write from another stack word. STR at SP+8
          // alone does not initialize SP+0. Require a complete set of
          // preceding full-word stores, excluding the proven FP/LR pair.
          if (!alias || bytes < 32u || bytes % 16u || (bytes - 16u) / 8u > 64u) return false;
          uint64_t written = 0u;
          for (uint32_t i = 0u; i < last_frame_transfer; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.block != input.entry_block || v.op != OP_MEM_STORE ||
                v.mem_bytes != 8u || v.src0 >= inst_count || !has_sp_off[v.src0]) continue;
            const auto off = sp_off[v.src0];
            if (off >= -static_cast<int64_t>(bytes) && off <= -24 && off % 8 == 0)
              written |= 1ULL << ((off + bytes) / 8);
          }
          return static_cast<uint32_t>(__builtin_popcountll(written)) == (bytes - 16u) / 8u;
        };
        // #10016, test_terminal_frame_prepared_vectors (1725, 1723, 1532).
        // Allow a sole post-BL `and w0, w0, #1` epilogue before ret, executed
        // in the terminal frame shim right after `blr x16`.
        auto returned_mask_bool = [&]() -> bool {
          if (result >= inst_count || result <= last_frame_transfer) return false;
          const auto& ins = input.insts[result];
          if (ins.dead || ins.block != frame_block || ins.op != OP_AND ||
              ins.reg_class != REG_CLASS_GP || ins.width != 32u) return false;
          uint32_t lhs_id = ins.src0;
          uint32_t rhs_id = ins.src1;
          auto is_const_one = [&](uint32_t id) {
            return id < inst_count && !input.insts[id].dead &&
                   input.insts[id].op == OP_CONST && input.insts[id].imm == 1ULL;
          };
          if (is_const_one(lhs_id)) { uint32_t tmp = lhs_id; lhs_id = rhs_id; rhs_id = tmp; }
          if (!is_const_one(rhs_id)) return false;
          uint32_t cur = lhs_id;
          uint32_t trunc_id = kNoVal;
          for (uint32_t step = 0u; step < 4u && cur < inst_count && cur != last_frame_transfer; ++step) {
            const auto& v = input.insts[cur];
            if (v.dead || v.block != frame_block) return false;
            if (v.op == OP_COPY || (v.op == OP_ZEXT && v.width == 32u)) {
              if (trunc_id == kNoVal) trunc_id = cur;
              cur = v.src0;
            } else {
              return false;
            }
          }
          if (cur != last_frame_transfer) return false;
          for (uint32_t j = last_frame_transfer + 1u; j < inst_count; ++j) {
            const auto& v = input.insts[j];
            if (v.dead || v.block != frame_block) continue;
            if (j == result || j == rhs_id || j == trunc_id) continue;
            if (v.op == OP_NOP || v.op == OP_CALL_CLOBBER || v.op == OP_CONST) continue;
            if (v.op == OP_COPY && (v.src0 == last_frame_transfer || v.src0 == result)) continue;
            if ((v.op == OP_ADD || v.op == OP_SUB) && has_sp_off[j]) continue;
            return false;
          }
          frame_mask_bool = result;
          frame_mask_trunc = trunc_id;
          return true;
        };
        // #10016, test_frame_epilogue_execution (corpus 3465).
        // Single-call frame-pointer function with complete full-word pre-BL
        // initialization below FP/LR (preserving test_opaque_stack_window)
        // and a pure post-BL epilogue reading only the escaped live stack_frame
        // range [min_escaped_off, -16) and/or the call's X0 return value.
        // Failing inputs (must fail closed): incomplete pre-BL init (SP+0
        // unwritten), cross-BL SSA value, post-BL read below min_escaped_off or
        // into FP/LR, or post-BL non-frame load/store (preserving
        // test_frame_result_reload negative controls).
        auto returned_frame_epilogue = [&]() -> bool {
          if (input.block_count != 1u || frame_block != input.entry_block ||
              result == kNoVal || result >= inst_count || result <= last_frame_transfer)
            return false;
          const auto& site = input.call_abi->sites[0];
          const auto bytes = site.outgoing_frame_bytes;
          if (bytes < 32u || bytes % 16u || (bytes - 16u) / 8u > 64u) return false;
          int64_t min_escaped_off = 0;
          bool has_escaped_off = false;
          for (uint32_t r = 0u; r < 8u; ++r) {
            if (!(frame_gp_mask & (1u << r))) continue;
            const auto arg = site.arg_value_ids[r];
            if (arg < inst_count && has_sp_off[arg]) {
              if (!has_escaped_off || sp_off[arg] < min_escaped_off) {
                min_escaped_off = sp_off[arg];
                has_escaped_off = true;
              }
            }
          }
          if (!has_escaped_off || min_escaped_off < -static_cast<int64_t>(bytes) ||
              min_escaped_off > -24)
            return false;
          // Track 8-byte word initialization below FP/LR. Single-GP read-only
          // epilogues retain complete pre-BL frame init (test_opaque_stack_window);
          // post-BL local stack-to-stack copies + 2-GP {x0, x1} returns (#10016 R15 S3,
          // corpus 2033) require every post-BL load/store strictly within
          // [min_escaped_off, -16) and every loaded word proven initialized.
          uint64_t pre_written = 0u;
          for (uint32_t i = 0u; i < last_frame_transfer; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.block != input.entry_block || v.op != OP_MEM_STORE ||
                v.src0 >= inst_count || !has_sp_off[v.src0]) continue;
            const uint32_t mb = mem_bytes_of(v);
            if (mb != 8u && mb != 16u) continue;
            const auto off = sp_off[v.src0];
            if (off >= -static_cast<int64_t>(bytes) && off + static_cast<int64_t>(mb) <= -16 &&
                off % 8 == 0) {
              for (uint32_t w = 0u; w < mb / 8u; ++w)
                pre_written |= 1ULL << ((off + static_cast<int64_t>(w * 8u) + bytes) / 8);
            }
          }
          const bool has_gp2_ret = (input.ret_gp_x1 != kNoVal && input.ret_gp_x1 < inst_count);
          uint64_t cur_written = pre_written;
          bool has_post_store = false;
          bool loads_all_written = true;
          auto post_operand_ok = [&](uint32_t raw) -> bool {
            if (raw == kNoVal) return true;
            if (raw >= inst_count) return false;
            const uint32_t u = follow_copies(input.insts, inst_count, raw);
            if (u >= inst_count) return false;
            const auto& def = input.insts[u];
            if (def.op == OP_CALL_CLOBBER) return false;
            if (def.op == OP_CONST || def.reg_class == REG_CLASS_MEM || has_sp_off[u] != 0u)
              return true;
            return u >= last_frame_transfer;
          };
          for (uint32_t i = last_frame_transfer + 1u; i < inst_count; ++i) {
            const auto& v = input.insts[i];
            if (v.dead || v.op == OP_NOP || v.op == OP_CALL_CLOBBER || v.op == OP_CONST ||
                v.op == OP_PARAM || v.op == OP_CALLEE_SAVED) continue;
            if (v.op == OP_CALL || v.op == OP_ICALL || v.op == OP_TAILCALL ||
                v.op == OP_SYS_INTRINSIC || v.op == OP_NEON_INTRINSIC || ir_op_is_atomic(v.op))
              return false;
            if (v.op == OP_MEM_LOAD || v.op == OP_LOAD || v.op == OP_MEM_STORE) {
              if (v.call_arg_flags & IR_MEM_PROLOGUE_CALLEE_SAVE) continue;
              const uint32_t a = follow_copies(input.insts, inst_count, v.src0);
              const uint32_t mb = mem_bytes_of(v);
              if (a >= inst_count || !has_sp_off[a] || !mb ||
                  sp_off[a] < min_escaped_off ||
                  sp_off[a] + static_cast<int64_t>(mb) > -16)
                return false;
              if (v.op == OP_MEM_STORE) {
                if ((mb != 8u && mb != 16u) || sp_off[a] % 8 != 0 || is_sp_val(v.src1))
                  return false;
                has_post_store = true;
                for (uint32_t w = 0u; w < mb / 8u; ++w)
                  cur_written |= 1ULL << ((sp_off[a] + static_cast<int64_t>(w * 8u) + bytes) / 8);
              } else {
                const int64_t lo_word = (sp_off[a] + static_cast<int64_t>(bytes)) / 8;
                const int64_t hi_word = (sp_off[a] + static_cast<int64_t>(mb) - 1 + static_cast<int64_t>(bytes)) / 8;
                for (int64_t w = lo_word; w <= hi_word; ++w) {
                  if (w < 0 || w >= 64 || ((cur_written >> w) & 1ULL) == 0ULL)
                    loads_all_written = false;
                }
              }
            }
            if (!post_operand_ok(v.src0) || !post_operand_ok(v.src1) || !post_operand_ok(v.src2))
              return false;
          }
          if (!has_post_store && !has_gp2_ret) {
            if (static_cast<uint32_t>(__builtin_popcountll(pre_written)) != (bytes - 16u) / 8u)
              return false;
          } else if (!loads_all_written) {
            return false;
          }
          const uint32_t ru = follow_copies(input.insts, inst_count, result);
          if (ru >= inst_count || ru <= last_frame_transfer ||
              input.insts[ru].op == OP_CALL_CLOBBER ||
              input.insts[ru].reg_class != REG_CLASS_GP ||
              input.insts[ru].width > 64u || is_sp_val(ru))
            return false;
          if (has_gp2_ret) {
            const uint32_t ru1 = follow_copies(input.insts, inst_count, input.ret_gp_x1);
            if (ru1 >= inst_count || ru1 <= last_frame_transfer ||
                input.insts[ru1].dead ||
                input.insts[ru1].op == OP_CALL_CLOBBER ||
                input.insts[ru1].reg_class != REG_CLASS_GP ||
                input.insts[ru1].width > 64u || is_sp_val(ru1))
              return false;
          }
          frame_epilogue = true;
          return true;
        };
        if (result != last_frame_transfer) {
          if (returned_slot()) frame_result_load = result;
          else if (!returned_mask_bool() && !returned_frame_epilogue()) private_call_frame = false;
        }
      }
    }
    bool sp_exposed = false;
    bool combo_x8_stack_only = false;
    int64_t combo_x8_off = 0;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (sp_exposed && (!private_prefix || (!frame_gp_mask && i > last_frame_transfer))) break;
      if (sp_exposed && ins.block != frame_block) continue;
      if (ins.dead != 0u || ins.op == OP_NOP || ins.op == OP_PARAM) continue;
      if (ins.op == OP_COPY) continue;
      if ((ins.op == OP_ADD || ins.op == OP_SUB) && has_sp_off[i] != 0u) continue;
      if (ins.op == OP_PHI && ins.reg_class == REG_CLASS_SP && has_sp_off[i] != 0u) continue;
      int64_t first, last;
      if (!private_call_frame && ins.op == OP_ADD && indexed_frame_range(i + 1, first, last)) {
        if (!bounded_frame_access || first < bounded_lo) bounded_lo = first;
        if (!bounded_frame_access || last > bounded_hi) bounded_hi = last;
        bounded_frame_access = bounded_frame_exposure = true;
        ++i;  // The address and its sole memory consumer were both checked.
        continue;
      }
      if (record_bounded_frame_call(i)) continue;
      if (frame_gp_mask && (i == last_frame_transfer || frame_steps)) {
        if (i == last_frame_transfer) {
          sp_exposed = true;
          continue;
        }
        // #10016, test_frame_step_execution. Every frame-step BL executes at
        // the exact live entry SP_0 (no disjoint copy), so passing SP-derived
        // pointers to any frame-step call or storing them into stack_frame is
        // address-preserving.
        if (ins.op == OP_CALL || ins.op == OP_TAILCALL) {
          sp_exposed = true;
          continue;
        }
        if (ins.op == OP_MEM_STORE && is_sp_val(ins.src1) && !is_sp_val(ins.src2)) {
          const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
          if (s0 != kNoVal && s0 < inst_count && has_sp_off[s0] != 0u) {
            sp_exposed = true;
            continue;
          }
        }
      }
      if (frame_gp_mask && !frame_steps && !frame_epilogue && i > last_frame_transfer && i != frame_result_load &&
          (ins.op == OP_MEM_STORE || ins.op == OP_MEM_LOAD || ins.op == OP_LOAD || ir_op_is_atomic(ins.op)))
        private_call_frame = false;
      auto expose = [&] {
        sp_exposed = true;
        combo_x8_stack_only = false;
        if (ins.block == frame_block && i <= last_frame_transfer) private_prefix = false;
      };
      if (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD ||
          ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE) {
        const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
        if (s0 != kNoVal && s0 < inst_count && sp_table.is_derived(s0) && has_sp_off[s0] == 0u) {
          expose();
        }
        if (is_sp_val(ins.src1) || is_sp_val(ins.src2)) expose();
        continue;
      }
      if (ir_op_is_atomic(ins.op)) {
        const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
        if (s0 != kNoVal && s0 < inst_count && sp_table.is_derived(s0) && has_sp_off[s0] == 0u) {
          expose();
        }
      }
      // REG-UNBOUND-X1 (test_byte_indexed_frame_record). he-016-O0 leaves
      // SP+40 in X1 from an array access, then calls __ctype_b_loc(void).
      // The call snapshot records X0..X2, but a complete verified import
      // prototype has no second parameter. Its bound arguments are still
      // checked below. An inferred or partial prototype proves nothing.
      const SsaCallSite* bound = ins.op == OP_CALL ? find_call_site(input.call_abi, i) : nullptr;
      if (bound && (!bound->library_proto || !bound->has_arg_proto() || bound->proto_inferred ||
                    bound->callee_inferred || bound->is_variadic || bound->partial || bound->abi.partial ||
                    !ins.imm || bound->target != ins.imm || bound->abi.call_target != ins.imm ||
                    // A local target is not an import, and the checks of the
                    // bound arguments below stop at kMaxClassifierArgs.
                    (input.code_end > input.code_begin && ins.imm >= input.code_begin &&
                     ins.imm < input.code_end) || bound->arg_count > hex::abi::kMaxClassifierArgs ||
                    bound->unprototyped_stack_args_unknown || bound->indirect_result_unknown ||
                    bound->abi.variant != hex::abi::Arm64AbiVariant::AAPCS64))
        bound = nullptr;
      if (!bound && (is_sp_val(ins.src0) || is_sp_val(ins.src1) || is_sp_val(ins.src2))) {
        expose();
      }
      if (input.call_abi && (ins.op == OP_CALL || ins.op == OP_ICALL || ins.op == OP_TAILCALL)) {
        if (const SsaCallSite* cs = find_call_site(input.call_abi, i)) {
          // PR #10016 (Round 5 Agent D, test_aapcs64_combined_stack_and_local_x8_with_inline_vecs):
          // On a combined stack-arg + local-X8 transfer at last_frame_transfer (no prior SP
          // escape and no frame_gp_mask), X8 points directly to &stack_frame[x8_rel] outside
          // the [0, x8_rel) copy-back region of hex_call_stack_gp8. Record sp_exposed=true
          // (keeping stack_frame as a byte array) without invalidating private_prefix for
          // this transfer; any SP-derived GP arg or earlier escape still calls expose().
          if (!config.display_abi_gaps && cs->indirect_result_offset < 0 &&
              cs->outgoing_frame_bytes && cs->capture_call_outputs &&
              !frame_gp_mask && i == last_frame_transfer) {
            if (!sp_exposed) {
              combo_x8_stack_only = true;
              combo_x8_off = cs->indirect_result_offset;
            }
            sp_exposed = true;
          } else if ((!config.display_abi_gaps && cs->indirect_result_offset < 0) ||
                     (cs->abi.uses_x8_sret && is_sp_val(cs->sret_value_id)) ||
                     cs->variadic_arg_count > 16u) {
            expose();
          }
          for (uint32_t v = 0u; v < cs->variadic_arg_count && v < 16u; ++v) {
            if (is_sp_val(cs->variadic_arg_ids[v])) expose();
          }
          const uint32_t ma = (cs->arg_count < hex::abi::kMaxClassifierArgs)
                                  ? cs->arg_count
                                  : hex::abi::kMaxClassifierArgs;
          for (uint32_t a = 0u; a < ma; ++a) {
            if (is_sp_val(cs->arg_value_ids[a])) expose();
            const uint32_t rc = (cs->abi.args[a].reg_count <= hex::abi::kMaxClassifierPieces)
                                    ? cs->abi.args[a].reg_count
                                    : hex::abi::kMaxClassifierPieces;
            for (uint32_t p = 0u; p < rc; ++p) {
              if (is_sp_val(cs->arg_piece_value_ids[a][p])) expose();
            }
          }
        }
      }
      if (input.call_args && ins.call_arg_cnt > 0u &&
          ins.call_arg_off <= input.call_arg_count &&
          ins.call_arg_cnt <= input.call_arg_count - ins.call_arg_off) {
        for (uint32_t k = 0u; k < ins.call_arg_cnt; ++k) {
          if (is_sp_val(input.call_args[ins.call_arg_off + k])) expose();
        }
      }
      if (input.phi_args && ins.phi_cnt > 0u) {
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t p = ins.phi_off + k;
          if (p < input.phi_arg_count && is_sp_val(input.phi_args[p].val)) expose();
        }
      }
    }
    for (uint32_t b = 0u; b < input.block_count && !sp_exposed; ++b) {
      const BlockTerm& t = input.block_terms[b];
      if (is_sp_val(t.val)) sp_exposed = true;
      if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
        if (is_sp_val(block_cmps[b].lhs) || is_sp_val(block_cmps[b].rhs)) sp_exposed = true;
      }
    }

    // 5) Classify callee spills and matching elided restore loads BEFORE Q-reg checks.
    // An exposed stack address still cannot name the x29/x30 frame record
    // as a C object, so only SSA-proven frame-record stores stay elidable.
    {
      if (!classify_callee_spills(sp_exposed, unresolved_saved_stack)) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
    }
    if (!sp_exposed && !unresolved_saved_stack && sp_off) {
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead != 0u || ins.op != OP_MEM_LOAD) continue;
        if ((ins.mem_flags & IR_MEM_VOLATILE) != 0u) continue;
        if ((ins.mem_flags & IR_MEM_CALLEE_SPILL) == 0u) continue;
        if (use_counts[i] != 0u) continue;
        const uint32_t addr = follow_copies(input.insts, inst_count, ins.src0);
        if (addr == kNoVal || addr >= inst_count || has_sp_off[addr] == 0u) continue;
        const uint32_t lbytes = mem_bytes_of(ins);
        if (lbytes == 0u) continue;
        bool matched_store = false;
        for (uint32_t j = 0u; j < inst_count; ++j) {
          const IrInst& st = input.insts[j];
          if (st.dead != 0u || !is_elided_callee_store(st)) continue;
          const uint32_t saddr = follow_copies(input.insts, inst_count, st.src0);
          if (saddr != kNoVal && saddr < inst_count && has_sp_off[saddr] != 0u &&
              sp_off[saddr] == sp_off[addr] && mem_bytes_of(st) == lbytes) {
            matched_store = true;
            break;
          }
        }
        if (matched_store) {
          elided_spill_inst[i] = 1u;
          materialized[i] = 0u;
        }
      }
    }

    // 6) A bounded call still needs the physical stack array. Only its proven
    //    disjoint spill stores may be omitted, not the underlying local bytes.
    if (bounded_frame_exposure) combo_x8_stack_only = false;
    // REG-BOUNDED-SPILL-INPUT (test_pointer_flow). memset(SP+40,0,1024)
    // requires the frame but cannot reach the saved X0 at SP+8. Check
    // both the save and the index against the bounded range below.
    private_spills = !sp_exposed && !unresolved_saved_stack;
    sp_exposed = sp_exposed || bounded_frame_exposure;

    // 7) Compute requires_frame over live instructions, skipping elided spills/restores.
    //    Layout can prohibit scalar promotion even when no stack address
    //    reaches a caller, callee, or unknown memory.
    // PR #10016 / 4867976228, test_opaque_stack_window. Copying a
    // private frame to call SP is reversible. An escaping pointer could
    // alias one of those bytes and must not refer to a disjoint copy.
    if ((frame_gp_mask || guard_prefix) && !private_prefix) private_call_frame = false;
    private_call_frame &= (!sp_exposed || (private_prefix && !bounded_frame_exposure));
    // #10016 (R13 Agent C, corpus 1381): When resumable_stack_frame /
    // resumable_frame_general is active in Recompile mode, keep the physical
    // stack_frame[resume_bytes] array instead of scalarizing slots into sv_*
    // locals, so unprototyped callees see the live stack bytes and
    // resume_frame activates.
    bool requires_frame = private_call_frame ||
        (!config.display_abi_gaps && input.call_abi && input.call_abi->resume_bytes != 0u &&
         (input.call_abi->resume_x8_general ||
          config.printer.forward_joined_result || config.printer.forward_opaque_result));
    for (uint32_t i = 0u; i < inst_count && !requires_frame; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead != 0u || ins.op == OP_NOP) continue;
      if (is_elided_callee_store(ins) || elided_spill_inst[i] != 0u) continue;
      // An atomic address must stay a real byte address, never a
      // promoted C local detached from the underlying memory.
      if ((ir_op_is_atomic(ins.op) ||
           ((ins.op == OP_MEM_LOAD || ins.op == OP_MEM_STORE || ins.op == OP_LOAD) &&
            mem_bytes_of(ins) == 16u)) &&
          is_sp_val(ins.src0)) {
        requires_frame = true;
        break;
      }
      if (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD ||
          ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE) {
        if (is_sp_val(ins.src0)) {
          const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
          const uint8_t bytes = ins.mem_bytes
                                    ? ins.mem_bytes
                                    : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
          if (bytes == 0u || bytes > 8u || sp_off[s0] > -static_cast<int64_t>(bytes)) {
            requires_frame = true;
            break;
          }
        }
      }
    }

    // 8) Compute promote_sp stack slots and frame_size, skipping elided spills/restores.
    if (!requires_frame && !sp_exposed) {
      stack_slots = hex::arena_alloc_zeroed<LoweringCtx::PromotedStackSlot>(scratch_arena, kMaxPromotedStackSlots);
      bool ok_slots = (stack_slots != nullptr);
      for (uint32_t i = 0u; i < inst_count && ok_slots; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead != 0u) continue;
        const bool is_ld = (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD || ins.op == OP_ATOMIC_LOAD);
        const bool is_st = (ins.op == OP_MEM_STORE || ins.op == OP_ATOMIC_STORE);
        if (!is_ld && !is_st) continue;
        // Only skip stores/restores that the statement lowering also removes.
        if (is_st && is_elided_callee_store(ins)) continue;
        if (is_ld && (elided_spill_inst[i] != 0u || use_counts[i] == 0u)) continue;
        const uint32_t s0 = follow_copies(input.insts, inst_count, ins.src0);
        if (s0 == kNoVal || s0 >= inst_count || has_sp_off[s0] == 0u) continue;
        const int64_t off = sp_off[s0];
        const uint8_t bytes = ins.mem_bytes
                                  ? ins.mem_bytes
                                  : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
        if (bytes == 0u || bytes > 8u || off > -static_cast<int64_t>(bytes)) { ok_slots = false; break; }
        const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
        const bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
        const CType slot_ty = ctype_for_mem_bytes(bytes, is_s, is_fp);
        bool found = false;
        for (uint32_t k = 0u; k < stack_slot_count; ++k) {
          const int64_t a0 = stack_slots[k].offset;
          const int64_t a1 = a0 + static_cast<int64_t>(stack_slots[k].mem_bytes);
          const int64_t b0 = off;
          const int64_t b1 = off + static_cast<int64_t>(bytes);
          if (a0 == b0 && stack_slots[k].mem_bytes == bytes) {
            if (stack_slots[k].type.kind != slot_ty.kind ||
                stack_slots[k].type.width_bits != slot_ty.width_bits) {
              ok_slots = false;
            } else {
              found = true;
            }
            break;
          }
          if (a0 < b1 && b0 < a1) {
            ok_slots = false;
            break;
          }
        }
        if (!ok_slots) break;
        if (!found) {
          if (stack_slot_count >= kMaxPromotedStackSlots) { ok_slots = false; break; }
          auto slot_name_taken = [&](const char* cand, uint32_t cand_len) -> bool {
            const hex::StringView cv(cand, cand_len);
            for (uint32_t m = 0u; m < name_table.var_count; ++m) {
              const IrVarNameEntry& ve = name_table.vars[m];
              if (hex::StringView(ve.final_name, ve.final_name_len) == cv) return true;
            }
            for (uint32_t m = 0u; m < stack_slot_count; ++m) {
              if (hex::StringView(stack_slots[m].name, stack_slots[m].name_len) == cv) return true;
            }
            return false;
          };
          auto& sl = stack_slots[stack_slot_count];
          sl.offset = off;
          sl.mem_bytes = bytes;
          sl.type = slot_ty;
          // Unsigned negation avoids signed overflow UB when off == INT64_MIN.
          const uint64_t abs_off = 0ULL - static_cast<uint64_t>(off);
          char num[20];
          uint32_t nd = 0u;
          uint64_t v = abs_off;
          do { num[nd++] = static_cast<char>('0' + (v % 10ULL)); v /= 10ULL; } while (v != 0ULL && nd < 20u);
          sl.name[0] = 's'; sl.name[1] = 'v'; sl.name[2] = '_';
          for (uint32_t d = 0u; d < nd; ++d) sl.name[3u + d] = num[nd - 1u - d];
          const uint32_t base_len = 3u + nd;
          uint32_t final_len = base_len;
          sl.name[final_len] = '\0';
          if (slot_name_taken(sl.name, final_len)) {
            for (uint32_t sfx = 1u; sfx < 1000u; ++sfx) {
              char sdigits[12];
              uint32_t sd = 0u;
              uint32_t sv = sfx;
              do { sdigits[sd++] = static_cast<char>('0' + (sv % 10u)); sv /= 10u; } while (sv != 0u && sd < 10u);
              if (base_len + 1u + sd + 1u <= sizeof(sl.name)) {
                uint32_t pos = base_len;
                sl.name[pos++] = '_';
                while (sd > 0u) sl.name[pos++] = sdigits[--sd];
                sl.name[pos] = '\0';
                final_len = pos;
                if (!slot_name_taken(sl.name, final_len)) break;
              }
            }
          }
          sl.name_len = static_cast<uint16_t>(final_len);
          ++stack_slot_count;
        }
      }
      if (ok_slots) {
        promote_sp = true;
        // Sort slots by descending offset (smallest abs offset first) for deterministic decl order.
        for (uint32_t i = 1u; i < stack_slot_count; ++i) {
          auto cur = stack_slots[i];
          uint32_t j = i;
          while (j > 0u && stack_slots[j - 1u].offset < cur.offset) {
            stack_slots[j] = stack_slots[j - 1u];
            --j;
          }
          stack_slots[j] = cur;
        }
        // Do not materialize dead SP-arithmetic temps once all SP accesses are promoted.
        for (uint32_t i = 0u; i < inst_count; ++i) {
          if (has_sp_off[i] != 0u) materialized[i] = 0u;
        }
      } else {
        stack_slot_count = 0u;
      }
    }
    if (!config.display_abi_gaps && input.call_abi && input.call_abi->resume_bytes &&
        input.call_abi->resume_writes) {
      const uint32_t rw_n = input.call_abi->resume_inst_count < inst_count
                                ? input.call_abi->resume_inst_count
                                : inst_count;
      for (uint32_t i = 0u; i < rw_n; ++i) {
        if (input.call_abi->resume_writes[i] && !input.insts[i].dead) materialized[i] = 1u;
      }
    }
    if (!config.display_abi_gaps && input.call_abi && input.call_abi->resume_bytes &&
        (input.call_abi->resume_x8_general || input.call_abi->resume_general) &&
        input.call_abi->sites) {
      // #10016 (R11 G2): Force materialization of live non-const X8 and Q0..Q7 inputs
      // mirrored at resume_x8_general call sites so intervening stores cannot clobber
      // an inlined load before the call.
      auto force_mat = [&](uint32_t raw_id) {
        const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
        if (id < inst_count && !input.insts[id].dead &&
            input.insts[id].op != OP_CONST && input.insts[id].op != OP_PARAM) {
          materialized[id] = 1u;
        }
      };
      for (uint32_t c = 0u; c < input.call_abi->count; ++c) {
        const auto& s = input.call_abi->sites[c];
        if (s.has_resume_x8) force_mat(s.resume_x8_val);
        if (s.resume_has_temp_x21) force_mat(s.resume_temp_x21);
        if (s.has_resume_x20_val && s.resume_x20_val < inst_count && !input.insts[s.resume_x20_val].dead) force_mat(s.resume_x20_val);
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (s.resume_vec_mask & (1u << r)) force_mat(s.resume_vec_vals[r]);
          if (s.resume_extra_gp_mask & (1u << r)) force_mat(s.resume_extra_gp_vals[r]);
        }
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (s.resume_extra_gp_mask & (1u << r)) force_mat(s.resume_extra_gp_vals[r]);
        }
      }
    }

    // #10016 (R13 Agent F): When a resumable frame passes an in-frame X8 or X20
    // offset at any call site, stack_frame must be materialized at resume_bytes
    // even if no direct SP loads/stores remain in the body.
    bool has_resume_frame_off = false;
    if (!config.display_abi_gaps && input.call_abi && input.call_abi->resume_x8_general &&
        input.call_abi->resume_bytes && input.call_abi->sites) {
      for (uint32_t c = 0u; c < input.call_abi->count; ++c) {
        if (input.call_abi->sites[c].resume_has_x8_offset ||
            input.call_abi->sites[c].resume_has_x20_offset) {
          has_resume_frame_off = true;
          break;
        }
      }
      if (has_resume_frame_off) {
        promote_sp = false;
        stack_slot_count = 0u;
      }
    }

    // The frame escapes (its address is passed or stored): model it as one
    // local byte array instead of turning the entry SP into a parameter.
    // Only when every SP-relative access stays below the entry SP (no
    // incoming stack arguments are read).
    if (!promote_sp) {
      int64_t min_off = 0;
      // PR #10016 / 4929568017, test_sparse_stack_window. Retain the
      // union of all stores AND reads below the frame record, including
      // bounded library accesses. An opaque callee may write bytes not
      // initialized by this caller. SP escapes already disable copying.
      int64_t end_off = bounded_frame_access ? bounded_hi : INT64_MIN;
      bool reads_incoming = false;
      bool reads_incoming_nonload_or_oob = false;
      bool touches_record = false;
      bool has_recursive_entry = false;
      auto is_nonneg_sp = [&](uint32_t u) -> bool {
        if (u == kNoVal || u >= inst_count) return false;
        const uint32_t f = follow_copies(input.insts, inst_count, u);
        return f < inst_count && has_sp_off[f] != 0u && sp_off[f] >= 0LL;
      };
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead != 0u) continue;
        if ((ins.op == OP_CALL || (ins.op == OP_TAILCALL && ins.subop == 0u)) &&
            input.code_end > input.code_begin && ins.imm == input.code_begin) {
          has_recursive_entry = true;
        }
        if (is_elided_callee_store(ins) || elided_spill_inst[i] != 0u) continue;
        if (has_sp_off[i] != 0u && sp_off[i] < min_off) min_off = sp_off[i];
        const bool mem = (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD ||
                          ins.op == OP_MEM_STORE || ir_op_is_atomic(ins.op));
        if (mem) {
          const uint32_t a = follow_copies(input.insts, inst_count, ins.src0);
          if (a != kNoVal && a < inst_count && has_sp_off[a] != 0u) {
            const uint8_t bytes = ins.mem_bytes
                                      ? ins.mem_bytes
                                      : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
            if (bytes == 0u || sp_off[a] > -static_cast<int64_t>(bytes)) {
              reads_incoming = true;
              if (!(ins.op == OP_LOAD || ins.op == OP_MEM_LOAD) || bytes == 0u ||
                  sp_off[a] < 0LL || sp_off[a] + static_cast<int64_t>(bytes) > 4096LL) {
                reads_incoming_nonload_or_oob = true;
              }
            } else {
              if (sp_off[a] + bytes > -16 &&
                  (ins.op != OP_MEM_LOAD || use_counts[i] || (ins.mem_flags & IR_MEM_VOLATILE)))
                touches_record = true;
              if (sp_off[a] < -16 && sp_off[a] + bytes > end_off) end_off = sp_off[a] + bytes;
            }
          }
        }
        // Reject escaping or dynamic-offset uses of any caller-stack address (sp_off >= 0).
        if (ins.op == OP_LOAD || ins.op == OP_MEM_LOAD) {
          if (is_nonneg_sp(ins.src1) || is_nonneg_sp(ins.src2)) reads_incoming_nonload_or_oob = true;
        } else if (ins.op == OP_COPY || ins.op == OP_ADD || ins.op == OP_SUB || ins.op == OP_PHI) {
          if (has_sp_off[i] == 0u &&
              (is_nonneg_sp(ins.src0) || is_nonneg_sp(ins.src1) || is_nonneg_sp(ins.src2))) {
            reads_incoming_nonload_or_oob = true;
          }
        } else {
          if (is_nonneg_sp(ins.src0) || is_nonneg_sp(ins.src1) || is_nonneg_sp(ins.src2)) {
            reads_incoming_nonload_or_oob = true;
          }
        }
      }
      if (input.call_abi && input.call_abi->sites) {
        for (uint32_t c = 0u; c < input.call_abi->count && !reads_incoming_nonload_or_oob; ++c) {
          const auto& site = input.call_abi->sites[c];
          if (site.call_inst_id >= inst_count || input.insts[site.call_inst_id].dead) continue;
          if (is_nonneg_sp(site.sret_value_id)) reads_incoming_nonload_or_oob = true;
          for (uint32_t a = 0u; a < site.arg_count && a < hex::abi::kMaxClassifierArgs; ++a) {
            if (is_nonneg_sp(site.arg_value_ids[a])) reads_incoming_nonload_or_oob = true;
            for (uint32_t p = 0u; p < hex::abi::kMaxClassifierPieces; ++p) {
              if (is_nonneg_sp(site.arg_piece_value_ids[a][p]))
                reads_incoming_nonload_or_oob = true;
            }
          }
        }
      }
      if (input.block_terms && !reads_incoming_nonload_or_oob) {
        for (uint32_t b = 0u; b < input.block_count; ++b) {
          if (input.block_terms[b].op == TERM_RET || input.block_terms[b].op == TERM_SWITCH) {
            if (is_nonneg_sp(input.block_terms[b].val)) reads_incoming_nonload_or_oob = true;
          }
        }
      }
      if (!config.display_abi_gaps && input.call_abi && input.call_abi->resume_bytes &&
          (config.printer.forward_joined_result || config.printer.forward_opaque_result) &&
          -static_cast<int64_t>(input.call_abi->resume_bytes) < min_off) {
        min_off = -static_cast<int64_t>(input.call_abi->resume_bytes);
      }
      const bool reads_incoming_readonly =
          reads_incoming && !reads_incoming_nonload_or_oob &&
          !config.display_abi_gaps && private_call_frame &&
          !guard_prefix && !frame_gp_mask && !has_recursive_entry;
      if ((!reads_incoming || reads_incoming_readonly) && min_off < 0 && min_off >= -(1LL << 20)) {
        frame_size = static_cast<uint64_t>((-min_off + 15) & ~static_cast<int64_t>(15));
        if (private_call_frame && frame_size >= 32u) {
          // Offsets are relative to entry SP. Keep any holes before
          // the last access and round the copy up to the ABI alignment.
          private_stack_bytes = static_cast<uint32_t>(frame_size) - ((frame_gp_mask || guard_prefix) ? 0u : 16u);
          // #10016 / 4931948641, test_opaque_stack_chain. Only one
          // non-repeating transfer can discard writes beyond that bound.
          // Another call (including the next iteration) can read them.
          if (!guard_prefix && stack_transfer_count == 1u && !sp_exposed && end_off > min_off && end_off < -16 &&
              (private_prefix || transfer_runs_at_most_once(input, transfer_block, scratch_arena)))
            private_stack_bytes = (static_cast<uint32_t>(static_cast<int64_t>(frame_size) + end_off) + 15u) & ~15u;
          // A dense or aliased frame cannot use the compact layout.
          // Do not accept a bridge that would duplicate a large stack
          // allocation or access the frame record outside the prefix.
          if (frame_size > kMaxStackMirrorBytes &&
              (private_stack_bytes > kMaxStackMirrorBytes || touches_record || sp_exposed || bounded_frame_access))
            private_stack_bytes = 0u;
          // #10016 / 4932422445, test_private_gp_save_area and test_gp_save_suffix.
          // STP X20,X19 at SP+16 can coexist with two stacked words at
          // SP+0 and SP+8 (corpus 1071). Capture each register at entry,
          // then transfer the entire private area, including both regions.
          // Require complete pairs below the frame record unless a
          // single save and its matching reload are proven by SSA, or >=2
          // proven epilogue-restored GP saves (IR_MEM_CALLEE_SPILL) occupy
          // 8B-aligned slots strictly disjoint from all other stores (R14 D-R2, 3436).
          // STR X19 at SP+8 beside an ordinary argument at SP+0
          // (cubic_p1_spill_preserved, count == 1) stays rejected.
          if (stack_arg_candidates && (!sp_exposed || combo_x8_stack_only) && !bounded_frame_access &&
              private_stack_bytes == frame_size - 16u) {
            uint32_t slots = 0u, regs = 0u;
            int64_t other_end = -static_cast<int64_t>(frame_size);
            int64_t callee_offs[10]{};
            uint32_t callee_count = 0u;
            int64_t min_callee_off = -16;
            bool all_callee_spill = true;
            bool callee_ok = true;
            bool called = false;
            for (uint32_t i = 0u; i < inst_count; ++i) {
              const auto& v = input.insts[i];
              if (v.dead) continue;
              if (v.op == OP_CALL || v.op == OP_ICALL || v.op == OP_TAILCALL) {
                if (v.block == input.entry_block) called = true;
                continue;
              }
              if (v.op != OP_MEM_STORE && !ir_op_is_atomic(v.op)) continue;
              const uint32_t a = follow_copies(input.insts, inst_count, v.src0);
              if (a >= inst_count || !has_sp_off[a] || sp_off[a] >= -16) continue;
              const uint32_t id = follow_copies(input.insts, inst_count, v.src1);
              const auto bytes = mem_bytes_of(v);
              if (!bytes || id >= inst_count || sp_off[a] < -static_cast<int64_t>(frame_size) ||
                  v.op != OP_MEM_STORE || is_elided_callee_store(v)) {
                slots = 0u;
                callee_ok = false;
                break;
              }
              if (input.insts[id].op != OP_CALLEE_SAVED) {
                if (sp_off[a] + bytes > other_end) other_end = sp_off[a] + bytes;
                continue;
              }
              // Number slots downwards from entry SP-16. At most ten
              // saved GP registers fit the private entry signature.
              const int64_t distance = -16 - sp_off[a];
              if (called || v.block != input.entry_block || bytes != 8u ||
                  distance <= 0 || distance % 8 != 0 || input.insts[id].width != 64u ||
                  input.insts[id].slot < kSlotX0 + 19u || input.insts[id].slot > kSlotX0 + 28u) {
                slots = 0u;
                callee_ok = false;
                break;
              }
              const uint32_t rbit = 1u << (input.insts[id].slot - kSlotX0);
              bool dup_off = false;
              for (uint32_t k = 0u; k < callee_count; ++k) {
                if (callee_offs[k] == sp_off[a]) dup_off = true;
              }
              if ((regs & rbit) != 0u || dup_off || callee_count >= 10u) {
                slots = 0u;
                callee_ok = false;
                break;
              }
              callee_offs[callee_count++] = sp_off[a];
              if (sp_off[a] < min_callee_off) min_callee_off = sp_off[a];
              if ((v.mem_flags & IR_MEM_CALLEE_SPILL) == 0u) all_callee_spill = false;
              if (distance <= 80) {
                slots |= 1u << (distance / 8 - 1);
              } else {
                slots = 0u;
              }
              regs |= rbit;
            }
            const uint32_t count = __builtin_popcount(slots);
            // #10016, test_single_gp_window. SP+0 holds the original
            // register. Copy all 16 bytes only when no other word is
            // observed and no other store overlaps this private area.
            if (callee_ok && saved_receiver != kNoVal && regs == (1u << 20u) && slots == 2u &&
                frame_size == 32u && other_end == -32 && end_off == -24) {
              mirrored_gp = regs;
            } else if (callee_ok && count && count == callee_count && !(count % 2u) &&
                       slots == (1u << count) - 1u &&
                       other_end <= -16 - static_cast<int64_t>(8u * count) &&
                       (!combo_x8_stack_only || combo_x8_off < -16 - static_cast<int64_t>(8u * count))) {
              mirrored_gp = regs;
            } else if (callee_ok && callee_count >= 2u && all_callee_spill &&
                       (!combo_x8_stack_only || combo_x8_off < min_callee_off)) {
              bool disjoint_from_other = true;
              for (uint32_t i = 0u; i < inst_count && disjoint_from_other; ++i) {
                const auto& v = input.insts[i];
                if (v.dead || (v.op != OP_MEM_STORE && !ir_op_is_atomic(v.op))) continue;
                const uint32_t a = follow_copies(input.insts, inst_count, v.src0);
                if (a >= inst_count || !has_sp_off[a] || sp_off[a] >= -16) continue;
                const uint32_t id = follow_copies(input.insts, inst_count, v.src1);
                if (id < inst_count && input.insts[id].op == OP_CALLEE_SAVED &&
                    v.block == input.entry_block) continue;
                const auto bytes = mem_bytes_of(v);
                const int64_t wlo = sp_off[a];
                const int64_t whi = wlo + static_cast<int64_t>(bytes);
                for (uint32_t k = 0u; k < callee_count; ++k) {
                  if (whi > callee_offs[k] && wlo < callee_offs[k] + 8) {
                    disjoint_from_other = false;
                    break;
                  }
                }
              }
              if (disjoint_from_other) mirrored_gp = regs;
            }
          }
        }
        if (reads_incoming_readonly) {
          if (private_stack_bytes != 0u) caller_stack_in_sp = true;
          else frame_size = 0u;
        }
      } else if (reads_incoming && !config.display_abi_gaps && input.call_abi &&
                 input.call_abi->resume_x8_general && input.call_abi->resume_bytes != 0u &&
                 !input.call_abi->resume_no_caller_stack && !private_call_frame &&
                 !has_recursive_entry && min_off < 0 && min_off >= -(1LL << 20)) {
        // #10016 (R13 Agent B): When resume_x8_general activates with caller-stack reads
        // (resume_no_caller_stack == false), c_printer pins max_spills = reg_spills
        // (resume_extra_spill_bytes_ == 0) and passes uint8_t *stack_frame = entry_sp - resume_bytes
        // from the asm stub (never a local uint8_t stack_frame[N] array), so
        // stack_frame + resume_bytes == entry_sp is invariant.
        const uint64_t rounded = static_cast<uint64_t>((-min_off + 15) & ~static_cast<int64_t>(15));
        if (rounded == input.call_abi->resume_bytes) {
          frame_size = input.call_abi->resume_bytes;
        }
      }
      if (frame_size == 0u && has_resume_frame_off && !reads_incoming) {
        frame_size = input.call_abi->resume_bytes;
      }
      // Equal-offset SP PHIs lower directly to stack_frame/in_sp expressions
      // rather than declaring an uninitialized PHI local.
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& ins = input.insts[i];
        if (ins.dead == 0u && ins.op == OP_PHI && ins.reg_class == REG_CLASS_SP &&
            has_sp_off[i] != 0u) {
          materialized[i] = 0u;
        }
      }
    }
    if ((frame_steps || frame_epilogue) && private_call_frame && input.call_abi) {
      for (uint32_t i = 0u; i < inst_count; ++i) {
        if (has_sp_off[i] != 0u || input.insts[i].op == OP_CONST) materialized[i] = 0u;
      }
      const uint32_t limit = frame_epilogue ? input.call_abi->count
                                            : (input.call_abi->count ? input.call_abi->count - 1u : 0u);
      for (uint32_t c = 0u; c < limit; ++c) {
        const uint32_t cid = input.call_abi->sites[c].call_inst_id;
        if (cid < inst_count && use_counts[cid] != 0u) materialized[cid] = 1u;
      }
    }
    sp_off_known = has_sp_off;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead != 0u || ins.op != OP_PHI || ins.reg_class != REG_CLASS_SP ||
          !phi_copyable(i) || !input.phi_args) {
        continue;
      }
      for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
        const uint32_t p = ins.phi_off + k;
        if (p >= input.phi_arg_count) break;
        const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[p].val);
        if (v == kNoVal || v >= inst_count || v == i) continue;
        const IrInst& vi = input.insts[v];
        if (vi.dead != 0u || !ir_op_produces_value(vi) || vi.var_idx < 0 ||
            vi.reg_class == REG_CLASS_MEM || vi.reg_class == REG_CLASS_FLAGS) continue;
        if (vi.op == OP_CONST || vi.op == OP_ADDR_GLOBAL || vi.op == OP_COPY || vi.op == OP_CALL_CLOBBER) continue;
        if (has_sp_off && has_sp_off[v] != 0u) continue;
        materialized[v] = 1u;
      }
    }
  }

  // 9a) AAPCS64 v8..v15 CLOBBER_KEEP_LO64 soundness analysis:
  //     A CLOBBER_KEEP_LO64 (and any OP_COPY/OP_PHI carrying it) is sound to
  //     resolve to its pre-call value iff every reachable downstream use reads
  //     <= 64 bits (scalar FP ops, <= 8B stores, or <= 64b prototyped call args).
  uint8_t* keep_lo64_resolved = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  if (!keep_lo64_resolved) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  {
    hex::ArenaScope lo64_scope(scratch_arena);
    uint8_t* can_be_lo64 = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
    if (!can_be_lo64) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead != 0u) continue;
      if ((ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_KEEP_LO64 &&
           ins.src1 != kNoVal && ins.src1 < inst_count && !input.insts[ins.src1].dead) ||
          ((ins.op == OP_COPY || ins.op == OP_PHI) && ins.reg_class == REG_CLASS_VEC)) {
        can_be_lo64[i] = 1u;
      }
    }
    auto is_scalar_fp_lo64_user = [](const IrInst& u) -> bool {
      switch (u.op) {
        case OP_FP_ADD: case OP_FP_SUB: case OP_FP_MUL: case OP_FP_DIV:
        case OP_FP_MADD: case OP_FP_MSUB: case OP_FP_NEG: case OP_FP_ABS:
        case OP_FP_SQRT: case OP_FP_CVT: case OP_FP_SCVTF: case OP_FP_UCVTF:
        case OP_FP_FCVTZS: case OP_FP_FCVTZU: case OP_FP_MOV: case OP_FP_CMP:
        case OP_FP_SELECT: case OP_FP_MAX: case OP_FP_MIN: case OP_FP_MAXNM:
        case OP_FP_MINNM: case OP_FP_RINT:
          return u.width <= 64u;
        default:
          return false;
      }
    };
    auto neon_lo64_safe_mask = [](const IrInst& u) -> uint8_t {
      if (u.op != OP_NEON_INTRINSIC) return 0u;
      switch (u.subop) {
        case IR_NEON_AND: case IR_NEON_ORR: case IR_NEON_EOR:
        case IR_NEON_BIC: case IR_NEON_ORN: case IR_NEON_MVN:
        case IR_NEON_BSL: case IR_NEON_BIT: case IR_NEON_BIF:
        case IR_NEON_ORR_IMM: case IR_NEON_BIC_IMM:
        case IR_NEON_ADD: case IR_NEON_SUB: case IR_NEON_CMEQ:
        case IR_NEON_CMHI: case IR_NEON_CMHS: case IR_NEON_CMGT:
        case IR_NEON_CMGE: case IR_NEON_USHL:
        case IR_NEON_NEG: case IR_NEON_ABS: case IR_NEON_CNT:
        case IR_NEON_REV64: case IR_NEON_REV32: case IR_NEON_REV16:
        case IR_NEON_CMEQ_ZERO: case IR_NEON_CMLT_ZERO:
        case IR_NEON_CMGT_ZERO: case IR_NEON_CMGE_ZERO:
        case IR_NEON_SHL_IMM: case IR_NEON_USHR_IMM: case IR_NEON_SSHR_IMM:
        case IR_NEON_UZP1: case IR_NEON_UZP2: case IR_NEON_ZIP1:
        case IR_NEON_ZIP2: case IR_NEON_TRN1: case IR_NEON_TRN2:
        case IR_NEON_EXT:
          return (u.width > 0u && u.width <= 64u) ? 7u : 0u;
        case IR_NEON_FABD:
        case IR_NEON_FADD: case IR_NEON_FMUL: case IR_NEON_FSUB:
        case IR_NEON_FDIV: case IR_NEON_FMAX: case IR_NEON_FMIN:
        case IR_NEON_FMAXNM: case IR_NEON_FMINNM: case IR_NEON_FCMEQ:
        case IR_NEON_FCMGT: case IR_NEON_FCMGE: case IR_NEON_FACGT:
        case IR_NEON_FACGE: case IR_NEON_FMLA: case IR_NEON_FMLS:
          return (u.width > 0u && u.width <= 64u &&
                  (u.vec_arrangement == ARR_2S || u.vec_arrangement == ARR_1D ||
                   u.vec_arrangement == ARR_NONE))
                     ? 7u
                     : 0u;
        case IR_NEON_FP_UNOP: {
          const uint8_t uop = static_cast<uint8_t>(u.imm & 0xFFu);
          if (uop == SIMD_FP_FCVTN || uop == SIMD_FP_FCVTN2 || uop == SIMD_FP_FCVTL2) {
            return 0u;
          }
          if (uop == SIMD_FP_FCVTL) {
            // FCVTL widens low 64 bits (2s->2d or 4h->4s), never reading bits 64..127.
            return 1u;
          }
          const uint8_t arr = static_cast<uint8_t>((u.imm >> 8u) & 0xFFu);
          // REG-NEON-FRINT: only .2S consumes just the preserved low
          // half. Use the same packed arrangement as the lane emitter.
          if (is_simd_fp_round(uop)) return arr == ARR_2S ? 1u : 0u;
          return (u.width > 0u && u.width <= 64u &&
                  (arr == ARR_2S || arr == ARR_1D || arr == ARR_NONE))
                     ? 3u
                     : 0u;
        }
        case IR_NEON_UADDLV:
        case IR_NEON_ADDV:
          return ((u.imm & 1u) == 0u) ? 1u : 0u;
        case IR_NEON_UXTL:
        case IR_NEON_SXTL:
          return (((u.imm >> 16u) & 1u) == 0u) ? 1u : 0u;
        case IR_NEON_LANE_UMOV:
        case IR_NEON_SMOV:
        case IR_NEON_DUP_SCALAR: {
          const uint32_t esize = static_cast<uint32_t>((u.imm >> 8u) & 0xFFu);
          const uint32_t lidx = static_cast<uint32_t>(u.imm & 0xFFu);
          return ((esize == 8u || esize == 16u || esize == 32u || esize == 64u) &&
                  (lidx + 1u) * esize <= 64u)
                     ? 1u
                     : 0u;
        }
        case IR_NEON_DUP_ELEM: {
          const uint32_t esize = vec_arrangement_elem_bits(static_cast<VecArrangement>(u.vec_arrangement));
          const uint32_t lidx = static_cast<uint32_t>(u.imm);
          return (esize != 0u && (lidx + 1u) * esize <= 64u) ? 1u : 0u;
        }
        case IR_NEON_FP_ELEM: {
          const uint32_t lane = static_cast<uint32_t>((u.imm >> 8u) & 0xFFu);
          const uint8_t arr = static_cast<uint8_t>((u.imm >> 16u) & 0xFFu);
          uint32_t sz = 32u, lanes = 2u;
          if (arr == ARR_2D) { sz = 64u; lanes = 2u; }
          else if (arr == ARR_4S) { sz = 32u; lanes = 4u; }
          else if (arr == ARR_2S) { sz = 32u; lanes = 2u; }
          else if (arr == ARR_NONE) { sz = (u.width == 64u) ? 64u : 32u; lanes = 1u; }
          else { sz = 32u; lanes = (u.width == 128u) ? 4u : 2u; }
          uint8_t m = 0u;
          if (sz * lanes <= 64u) m |= 5u;  // src0 and src2
          if ((lane + 1u) * sz <= 64u) m |= 2u;  // src1 indexed lane
          return m;
        }
        case IR_NEON_LANE_INS_ELEM: {
          const uint32_t esize = static_cast<uint32_t>((u.imm >> 16u) & 0xFFu);
          const uint32_t src_lane = static_cast<uint32_t>((u.imm >> 8u) & 0xFFu);
          return (esize != 0u && (src_lane + 1u) * esize <= 64u) ? 2u : 0u;
        }
        case IR_NEON_ST_LANE: {
          const uint32_t lane = static_cast<uint32_t>(u.imm & 0xFFu);
          const uint32_t esize_bytes = 1u << static_cast<uint32_t>((u.imm >> 8u) & 3u);
          return ((lane + 1u) * esize_bytes <= 8u) ? 2u : 0u;
        }
        case IR_NEON_ST_STRUCT_REG: {
          // Low bit of imm selects 16B (1) vs 8B (0); 8B stores read only bits 0..63 of src1.
          return ((u.imm & 1u) == 0u) ? 2u : 0u;
        }
        default:
          return 0u;
      }
    };
    const bool lo64_ret_reads_low_half =
        function_returns_void(input, config) ||
        (config.ret_type.ptr_depth == 0u && config.ret_type.kind == CTYPE_FLOAT &&
         config.ret_type.width_bits > 0u && config.ret_type.width_bits <= 64u);
    // The ordinary bounded scan is allocation-free. If it has not
    // converged, propagate the remaining conditional edges with a worklist.
    // If queue storage cannot be obtained, the monotone scan still terminates.
    for (uint32_t iter = 0u;; ++iter) {
      bool changed = false;
      auto clear_id = [&](uint32_t raw_id) {
        if (raw_id < inst_count && can_be_lo64[raw_id]) {
          can_be_lo64[raw_id] = 0u;
          changed = true;
        }
      };
      for (uint32_t i = 0u; i < inst_count; ++i) {
        const IrInst& u = input.insts[i];
        if (u.dead != 0u || u.op == OP_NOP) continue;
        if (u.op == OP_CALL_CLOBBER && u.subop == CLOBBER_KEEP_LO64) {
          if (can_be_lo64[i] == 0u && u.src1 < inst_count && can_be_lo64[u.src1]) {
            clear_id(u.src1);
          }
          continue;
        }
        if (is_scalar_fp_lo64_user(u)) continue;
        if (u.op == OP_NEON_INTRINSIC) {
          const uint8_t safe_m = neon_lo64_safe_mask(u);
          if ((safe_m & 1u) == 0u) clear_id(u.src0);
          if ((safe_m & 2u) == 0u) clear_id(u.src1);
          if ((safe_m & 4u) == 0u) clear_id(u.src2);
          continue;
        }
        if (u.op == OP_MEM_STORE && mem_bytes_of(u) <= 8u) {
          clear_id(u.src0);
          continue;
        }
        if (u.op == OP_COPY && u.reg_class == REG_CLASS_VEC) {
          if (!can_be_lo64[i]) clear_id(u.src0);
          continue;
        }
        if (u.op == OP_PHI && u.reg_class == REG_CLASS_VEC) {
          if (!can_be_lo64[i] && input.phi_args && u.phi_cnt > 0u) {
            for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
              const uint32_t p = u.phi_off + k;
              if (p < input.phi_arg_count) clear_id(input.phi_args[p].val);
            }
          }
          continue;
        }
        if ((u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL)) {
          const SsaCallSite* site = find_call_site(input.call_abi, i);
          if (site && site->has_arg_proto() && !site->variadic_order_unknown && !site->variadic_extent_unknown) {
            for (uint32_t a = 0u; a < site->arg_count && a < hex::abi::kMaxClassifierArgs; ++a) {
              const auto& b = site->abi.args[a];
              const bool safe_arg = (b.reg_count == 1u && b.bits <= 64u && !b.is_aggregate && !b.is_hva);
              if (!safe_arg) {
                clear_id(site->arg_value_ids[a]);
                for (uint32_t p = 0u; p < b.reg_count && p < hex::abi::kMaxClassifierPieces; ++p) {
                  clear_id(site->arg_piece_value_ids[a][p]);
                }
              }
            }
            if (u.op == OP_ICALL || (u.op == OP_TAILCALL && u.subop == 1u)) clear_id(u.src0);
            continue;
          }
          if ((!site || !site->has_arg_proto()) &&
              (u.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) == 0u) {
            auto is_proven_scalar_lo64_def = [&](auto& self, uint32_t raw_id, uint32_t depth) -> bool {
              if (depth > 16u || raw_id == kNoVal || raw_id >= inst_count) return false;
              const IrInst& d = input.insts[raw_id];
              if (d.dead != 0u) return false;
              if ((d.op >= OP_FP_ADD && d.op <= OP_FP_SELECT) ||
                  d.op == OP_FP_MAX || d.op == OP_FP_MIN ||
                  d.op == OP_FP_MAXNM || d.op == OP_FP_MINNM || d.op == OP_FP_RINT) {
                return d.width <= 64u;
              }
              if (d.op == OP_NEON_INTRINSIC && d.width > 0u && d.width <= 64u &&
                  is_lowered_neon_value_subop(d.subop)) {
                return true;
              }
              if (d.op == OP_MEM_LOAD) return mem_bytes_of(d) <= 8u;
              if (d.op == OP_CONST) return d.width <= 64u;
              if (d.op == OP_COPY) return self(self, d.src0, depth + 1u);
              if (d.op == OP_CALL_CLOBBER && d.subop == CLOBBER_KEEP_LO64) {
                return self(self, d.src1, depth + 1u);
              }
              if (d.op == OP_PHI && input.phi_args && d.phi_cnt > 0u) {
                for (uint32_t k = 0u; k < d.phi_cnt; ++k) {
                  const uint32_t p = d.phi_off + k;
                  if (p >= input.phi_arg_count || !self(self, input.phi_args[p].val, depth + 1u)) {
                    return false;
                  }
                }
                return true;
              }
              if (d.op == OP_PARAM && effective_types) {
                const IrType it = effective_types->type_of(raw_id);
                return it.kind == TypeKind::FLOAT || it.kind == TypeKind::DOUBLE;
              }
              return false;
            };
            if (input.call_args && u.call_arg_cnt > 0u && u.call_arg_off <= input.call_arg_count &&
                u.call_arg_cnt <= input.call_arg_count - u.call_arg_off) {
              for (uint32_t k = 0u; k < u.call_arg_cnt; ++k) {
                const uint32_t arg_id = input.call_args[u.call_arg_off + k];
                if (!is_proven_scalar_lo64_def(is_proven_scalar_lo64_def, arg_id, 0u)) {
                  clear_id(arg_id);
                }
              }
            }
            if (u.op == OP_ICALL || (u.op == OP_TAILCALL && u.subop == 1u)) clear_id(u.src0);
            continue;
          }
        }
        // Any other instruction (16B store, NEON, unprototyped call, etc.) is unsafe for lo64.
        clear_id(u.src0);
        clear_id(u.src1);
        clear_id(u.src2);
        if (input.phi_args && u.phi_cnt > 0u) {
          for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
            const uint32_t p = u.phi_off + k;
            if (p < input.phi_arg_count) clear_id(input.phi_args[p].val);
          }
        }
        if (input.call_args && u.call_arg_cnt > 0u && u.call_arg_off <= input.call_arg_count &&
            u.call_arg_cnt <= input.call_arg_count - u.call_arg_off) {
          for (uint32_t k = 0u; k < u.call_arg_cnt; ++k) {
            clear_id(input.call_args[u.call_arg_off + k]);
          }
        }
      }
      // Guard (PR #10016 review thread 4838360549, regression
      // test_ir_c_backend_native test_keep_lo64_full_width_return_rejected):
      // terminators read values too. A 128-bit return of V8's preserved low
      // half would publish the pre-call upper bits, which the call does not
      // preserve. Only a void or <= 64-bit scalar FP return reads within the
      // low half; every other terminator use is unsafe.
      for (uint32_t b = 0u; b < input.block_count; ++b) {
        const BlockTerm& t = input.block_terms[b];
        if (t.val == kNoVal) continue;
        if (t.op == TERM_RET && lo64_ret_reads_low_half) continue;
        clear_id(t.val);
      }
      if (!changed) break;
      if (iter == 31u) {
        hex::ArenaScope queue_scope(scratch_arena);
        uint32_t* queue = scratch_arena.alloc<uint32_t>(inst_count ? inst_count : 1u);
        if (!queue) continue;
        uint32_t head = 0u, tail = 0u;
        auto enqueue_if_cleared = [&](uint32_t id) {
          if (id < inst_count && can_be_lo64[id]) {
            can_be_lo64[id] = 0u;
            queue[tail++] = id;
          }
        };
        // All unconditional use rules have already run. Only the
        // KEEP_LO64, vector COPY, and vector PHI rules depend on the flags.
        // Seed existing zero flags; every other node is enqueued at most once
        // on its transition from one to zero.
        for (uint32_t i = 0u; i < inst_count; ++i) {
          if (can_be_lo64[i] == 0u) queue[tail++] = i;
        }
        while (head < tail) {
          const IrInst& u = input.insts[queue[head++]];
          if (u.dead != 0u || u.op == OP_NOP) continue;
          if (u.op == OP_CALL_CLOBBER && u.subop == CLOBBER_KEEP_LO64) {
            enqueue_if_cleared(u.src1);
          } else if (u.op == OP_COPY && u.reg_class == REG_CLASS_VEC) {
            enqueue_if_cleared(u.src0);
          } else if (u.op == OP_PHI && u.reg_class == REG_CLASS_VEC && input.phi_args) {
            for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
              const uint32_t p = u.phi_off + k;
              if (p < input.phi_arg_count) enqueue_if_cleared(input.phi_args[p].val);
            }
          }
        }
        break;
      }
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead == 0u && ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_KEEP_LO64 &&
          can_be_lo64[i] != 0u) {
        keep_lo64_resolved[i] = 1u;
      }
    }
  }

  // 9b) 16B Q-register vec128_wide classification & strict fail-closed validation,
  //     supporting unsigned __int128 across 16B loads/stores, IR_NEON_MOVI,
  //     128-bit OP_PARAM, OP_COPY, and OP_PHI while keeping unlowered SIMD ops fail-closed.
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    if (ins.op == OP_MEM_STORE && mem_bytes_of(ins) == 16u && !is_elided_callee_store(ins)) {
      const uint32_t v = follow_copies(input.insts, inst_count, ins.src1);
      if (v < inst_count) vec128_store_uses[v] = 1u;
    }
  }
  bool q_helpers = false;
  bool neon_values = false;
  auto is_q_load = [&](uint32_t i) -> bool {
    const IrInst& ins = input.insts[i];
    return ins.dead == 0u && elided_spill_inst[i] == 0u &&
           (ins.op == OP_MEM_LOAD || ins.op == OP_LOAD) && mem_bytes_of(ins) == 16u;
  };
  auto is_lowered_neon_val = [&](uint32_t i) -> bool {
    const IrInst& ins = input.insts[i];
    return ins.dead == 0u && ins.op == OP_NEON_INTRINSIC && is_lowered_neon_value_subop(ins.subop);
  };
  auto is_tail_neon = [&](uint32_t i) -> bool {
    const IrInst& ins = input.insts[i];
    return ins.dead == 0u && ins.op == OP_NEON_INTRINSIC && is_lowered_neon_tail_subop(ins.subop);
  };
  // A full Q store or lane read above bit 63 is architectural evidence
  // that the incoming value cannot be represented by a scalar D parameter.
  // Never override explicit ABI/TIL/DWARF/user type evidence.
  uint8_t* q_param_consumer = hex::arena_alloc_zeroed<uint8_t>(
      scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (!q_param_consumer) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  auto mark_q_param = [&](uint32_t raw_id) {
    const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
    if (id < inst_count && !input.insts[id].dead &&
        input.insts[id].op == OP_PARAM &&
        input.insts[id].reg_class == REG_CLASS_VEC &&
        input.insts[id].width == 128u) q_param_consumer[id] = 1u;
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& u = input.insts[i];
    if (u.dead) continue;
    if (is_lowered_neon_val(i)) neon_values = true;
    if (u.op == OP_MEM_STORE && mem_bytes_of(u) == 16u && !is_elided_callee_store(u)) {
      mark_q_param(u.src1);
    } else if (u.op == OP_NEON_INTRINSIC &&
               (u.subop == IR_NEON_LANE_UMOV || u.subop == IR_NEON_SMOV)) {
      const uint32_t elem = static_cast<uint32_t>((u.imm >> 8u) & 0xffu);
      const uint32_t lane = static_cast<uint32_t>(u.imm & 0xffu);
      if ((elem == 8u || elem == 16u || elem == 32u || elem == 64u) &&
          (lane + 1u) * elem > 64u && (lane + 1u) * elem <= 128u) {
        mark_q_param(u.src0);
      }
    }
  }
  bool has_pass_entry_vectors = false;
  uint8_t* bridge_vec_clobber = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  uint8_t* bv_seen = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count + 1u);
  if (!bridge_vec_clobber || !bv_seen) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  if (!config.display_abi_gaps && input.call_abi) {
    uint32_t* bv_work = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count + 1u);
    if (!bv_work) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    for (uint32_t c = 0u; c < input.call_abi->count; ++c) {
      const auto& cs = input.call_abi->sites[c];
      if (!cs.pass_entry_vectors) continue;
      has_pass_entry_vectors = true;
      if (cs.bridge_overrides && cs.bridge_vec_mask) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (!(cs.bridge_vec_mask & (1u << r))) continue;
          const uint32_t root = cs.bridge_overrides->vec_vals[r];
          if (root >= inst_count) continue;
          mark_q_param(root);
          if (input.insts[root].op != OP_PHI) continue;
          uint32_t wn = 0u;
          if (!bv_seen[root]) { bv_seen[root] = 1u; bv_work[wn++] = root; }
          while (wn != 0u) {
            const uint32_t cur = bv_work[--wn];
            const IrInst& ci = input.insts[cur];
            if (ci.op == OP_COPY && ci.src0 < inst_count && !bv_seen[ci.src0]) {
              bv_seen[ci.src0] = 1u; bv_work[wn++] = ci.src0;
            } else if (ci.op == OP_PHI && input.phi_args && ci.phi_off <= input.phi_arg_count &&
                       ci.phi_cnt <= input.phi_arg_count - ci.phi_off) {
              for (uint32_t m = 0u; m < ci.phi_cnt; ++m) {
                const uint32_t pv = input.phi_args[ci.phi_off + m].val;
                if (pv < inst_count && !bv_seen[pv]) { bv_seen[pv] = 1u; bv_work[wn++] = pv; }
              }
            } else if (ci.op == OP_PARAM && ci.reg_class == REG_CLASS_VEC &&
                       ci.imm < 8u && ci.width == 128u) {
              q_param_consumer[cur] = 1u;
            } else if (ci.op == OP_CALL_CLOBBER && ci.subop == CLOBBER_FULL &&
                       ci.reg_class == REG_CLASS_VEC && ci.imm < 8u && ci.width == 128u) {
              const SsaCallSite* ps = find_call_site(input.call_abi, ci.src0);
              if (ps && ps->capture_call_outputs && ps->pass_entry_vectors) {
                bridge_vec_clobber[cur] = 1u;
              }
            }
          }
        }
      }
    }
  }
  auto is_q_param = [&](uint32_t i) -> bool {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op != OP_PARAM || ins.reg_class != REG_CLASS_VEC ||
        ins.width != 128u || !effective_types) {
      return false;
    }
    const IrType t = effective_types->type_of(i);
    return (t.kind == TypeKind::VEC && t.bit_width == 128u) ||
           (q_param_consumer[i] != 0u &&
            (effective_types->source_of(i) == TypeSource::NONE ||
             effective_types->source_of(i) == TypeSource::INFERRED));
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u) continue;
    if (ins.op == OP_NEON_INTRINSIC) {
      const bool round_lanes = ins.subop == IR_NEON_FP_UNOP && is_simd_fp_round(ins.imm & 0xffu);
      if (round_lanes && ins.src0 < inst_count) materialized[ins.src0] = 1u;  // evaluate once for all lanes
      if (is_lowered_neon_store_subop(ins.subop)) {
        materialized[i] = 1u;
      }
    }
    const bool captured_vec_clobber =
        !config.display_abi_gaps && has_pass_entry_vectors && bridge_vec_clobber[i] != 0u;
    if (is_q_load(i) || is_q_param(i) || captured_vec_clobber ||
        (is_lowered_neon_val(i) && ins.reg_class == REG_CLASS_VEC && (ins.width == 128u || ins.subop != IR_NEON_MOVI)) ||
        ((ins.op == OP_PHI || ins.op == OP_COPY || ins.op == OP_SELECT || ins.op == OP_FP_SELECT) &&
         ins.reg_class == REG_CLASS_VEC && ins.width == 128u)) {
      vec128_wide[i] = 1u;
    }
  }
  for (uint32_t iter = 0u; iter < 32u; ++iter) {
    bool changed = false;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (!vec128_wide[i]) continue;
      const IrInst& ins = input.insts[i];
      if (ins.op == OP_COPY) {
        const uint32_t src = follow_copies(input.insts, inst_count, ins.src0);
        if (src >= inst_count || (!vec128_wide[src] && !is_lowered_neon_val(src))) {
          vec128_wide[i] = 0u;
          changed = true;
        }
      } else if (ins.op == OP_SELECT || ins.op == OP_FP_SELECT) {
        const uint32_t t_arm = follow_copies(input.insts, inst_count, ins.src1);
        const uint32_t f_arm = follow_copies(input.insts, inst_count, ins.src2);
        if (t_arm >= inst_count || f_arm >= inst_count ||
            (!vec128_wide[t_arm] && !is_lowered_neon_val(t_arm)) ||
            (!vec128_wide[f_arm] && !is_lowered_neon_val(f_arm))) {
          vec128_wide[i] = 0u;
          changed = true;
        }
      } else if (ins.op == OP_PHI) {
        bool ok_phi = (input.phi_args != nullptr && ins.phi_cnt > 0u);
        if (ok_phi) {
          for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
            const uint32_t p = ins.phi_off + k;
            if (p >= input.phi_arg_count) { ok_phi = false; break; }
            const uint32_t arm = follow_copies(input.insts, inst_count, input.phi_args[p].val);
            if (arm >= inst_count || (!vec128_wide[arm] && !is_lowered_neon_val(arm))) {
              ok_phi = false;
              break;
            }
          }
        }
        if (!ok_phi) {
          vec128_wide[i] = 0u;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  // ARM64 scalar FP/SIMD loads and ops zero-extend bits 32..127 / 64..127.
  // Monotonically promote REG_CLASS_VEC COPY/SELECT/PHI nodes that merge at
  // least one vec128_wide value with proven zero-extending scalar FP defs, and
  // resolved CLOBBER_KEEP_LO64 wrapping a narrow (<=64b) NEON value.
  auto is_zero_ext_scalar_fp_def = [&](uint32_t id) -> bool {
    if (id >= inst_count) return false;
    const IrInst& d = input.insts[id];
    if (d.dead != 0u || d.reg_class != REG_CLASS_VEC) return false;
    if (d.op == OP_MEM_LOAD && (d.mem_flags & IR_MEM_FP_SIMD) != 0u) {
      const uint32_t bytes = mem_bytes_of(d);
      return bytes == 4u || bytes == 8u;
    }
    if ((d.op >= OP_FP_ADD && d.op <= OP_FP_SELECT) ||
        d.op == OP_FP_MAX || d.op == OP_FP_MIN ||
        d.op == OP_FP_MAXNM || d.op == OP_FP_MINNM || d.op == OP_FP_RINT) {
      return d.width == 32u || d.width == 64u;
    }
    if (config.display_abi_gaps &&
        (((d.op == OP_CONST || d.op == OP_PARAM) && (d.width == 32u || d.width == 64u)) ||
         (d.op == OP_CALLEE_SAVED && d.imm >= 8u && d.imm <= 15u))) {
      return true;
    }
    return false;
  };
  auto is_narrow_neon_val = [&](uint32_t id) -> bool {
    if (id >= inst_count || vec128_wide[id] == 0u) return false;
    const IrInst& d = input.insts[id];
    if (d.dead != 0u || d.reg_class != REG_CLASS_VEC) return false;
    return is_lowered_neon_val(id) && d.width > 0u && d.width <= 64u;
  };
  for (uint32_t iter = 0u; iter < 16u; ++iter) {
    bool changed = false;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (vec128_wide[i]) continue;
      const IrInst& ins = input.insts[i];
      if (ins.dead != 0u || ins.reg_class != REG_CLASS_VEC) continue;
      if (ins.op == OP_CALL_CLOBBER && ins.subop == CLOBBER_KEEP_LO64 &&
          keep_lo64_resolved[i] != 0u) {
        const uint32_t s = follow_copies(input.insts, inst_count, ins.src1);
        // keep_lo64_resolved[i] is proven by the backward fixed-point can_be_lo64
        // pass: every reachable consumer of i reads only bits 0..63 (which AAPCS64
        // preserves across calls for v8..v15). Promote i to vec128_wide whenever
        // its preserved source s is already vec128_wide (64-bit or 128-bit) so
        // downstream low-64 consumers extract cleanly without tripping check_use(s).
        if (s < inst_count && vec128_wide[s] != 0u) {
          vec128_wide[i] = 1u;
          changed = true;
        }
      } else if (ins.op == OP_COPY && (ins.width == 128u || ins.width == 64u)) {
        const uint32_t s = follow_copies(input.insts, inst_count, ins.src0);
        if (s < inst_count && vec128_wide[s] &&
            (ins.width == 128u || is_narrow_neon_val(s))) {
          vec128_wide[i] = 1u;
          changed = true;
        }
      } else if ((ins.op == OP_SELECT || ins.op == OP_FP_SELECT) && ins.width == 128u) {
        const uint32_t t_arm = follow_copies(input.insts, inst_count, ins.src1);
        const uint32_t f_arm = follow_copies(input.insts, inst_count, ins.src2);
        const bool t_w = (t_arm < inst_count && vec128_wide[t_arm] != 0u);
        const bool f_w = (f_arm < inst_count && vec128_wide[f_arm] != 0u);
        if ((t_w || f_w) &&
            (t_w || is_zero_ext_scalar_fp_def(t_arm)) &&
            (f_w || is_zero_ext_scalar_fp_def(f_arm))) {
          vec128_wide[i] = 1u;
          changed = true;
        }
      } else if (ins.op == OP_PHI && ins.width == 128u && input.phi_args && ins.phi_cnt > 0u &&
                 ins.phi_off <= input.phi_arg_count && ins.phi_cnt <= input.phi_arg_count - ins.phi_off) {
        bool has_wide = false;
        bool all_ok = true;
        for (uint32_t k = 0u; k < ins.phi_cnt; ++k) {
          const uint32_t arm = follow_copies(input.insts, inst_count, input.phi_args[ins.phi_off + k].val);
          if (arm == i) continue;
          if (arm < inst_count && vec128_wide[arm] != 0u) {
            has_wide = true;
          } else if (!is_zero_ext_scalar_fp_def(arm) &&
                     !(!config.display_abi_gaps && bv_seen[i] != 0u &&
                       arm < inst_count && input.insts[arm].dead == 0u &&
                       input.insts[arm].op == OP_NEON_INTRINSIC &&
                       input.insts[arm].subop == IR_NEON_MOVI &&
                       input.insts[arm].width == 64u)) {
            all_ok = false;
            break;
          }
        }
        if (has_wide && all_ok) {
          vec128_wide[i] = 1u;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  uint8_t* call_q_phi = nullptr;
  uint8_t* display_widen_vec_phi_bits = nullptr;
  auto scalar_fp_lane_width = [](const IrInst& u) -> uint8_t {
    switch (u.op) {
      case OP_FP_ADD:
      case OP_FP_SUB:
      case OP_FP_MUL:
      case OP_FP_DIV:
      case OP_FP_NEG:
      case OP_FP_ABS:
      case OP_FP_SQRT:
      case OP_FP_RINT:
      case OP_FP_MAX:
      case OP_FP_MIN:
      case OP_FP_MAXNM:
      case OP_FP_MINNM:
      case OP_FP_MADD:
      case OP_FP_MSUB:
      case OP_FP_CMP:
        return (u.width == 32u || u.width == 64u) ? u.width : 0u;
      case OP_FP_CVT:
      case OP_FP_FCVTZS:
      case OP_FP_FCVTZU:
        return (u.imm == 32u || u.imm == 64u) ? static_cast<uint8_t>(u.imm) : 0u;
      case OP_FP_MOV:
        if (u.subop == FP_MOV_TO_GP) {
          return (u.imm == 32u || u.imm == 64u) ? static_cast<uint8_t>(u.imm) : 0u;
        }
        if (u.subop == FP_MOV_REG) {
          return (u.width == 32u || u.width == 64u) ? u.width : 0u;
        }
        return 0u;
      case OP_FP_SELECT:
        return (u.width == 32u || u.width == 64u) ? u.width : 0u;
      default:
        return 0u;
    }
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& u = input.insts[i];
    if (u.dead != 0u || u.op == OP_NOP) continue;
    auto check_use = [&](uint32_t raw_id) {
      if (raw_id >= inst_count) return;
      const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
      if (id < inst_count && vec128_wide[id]) ++res.unhandled_op_count;
    };
    if (u.op == OP_MEM_STORE &&
        (mem_bytes_of(u) == 16u || mem_bytes_of(u) == 8u || mem_bytes_of(u) == 4u)) {
      check_use(u.src0);
      continue;
    }
    if (u.op == OP_COPY && vec128_wide[i]) continue;
    if (u.op == OP_PHI && vec128_wide[i]) continue;
    if (u.op == OP_CALL_CLOBBER && u.subop == CLOBBER_KEEP_LO64 &&
        keep_lo64_resolved[i] != 0u && vec128_wide[i] != 0u) {
      continue;
    }
    if ((u.op == OP_SELECT || u.op == OP_FP_SELECT) && vec128_wide[i]) {
      check_use(u.src0);
      continue;
    }
    if (scalar_fp_lane_width(u) != 0u) {
      if (u.op == OP_FP_SELECT) check_use(u.src0);
      continue;
    }

    if (u.op == OP_NEON_INTRINSIC &&
        (u.subop == IR_NEON_LANE_UMOV || u.subop == IR_NEON_SMOV)) {
      const uint32_t elem = static_cast<uint32_t>((u.imm >> 8u) & 0xffu);
      const uint32_t lane = static_cast<uint32_t>(u.imm & 0xffu);
      const uint32_t id = follow_copies(input.insts, inst_count, u.src0);
      if (!(elem == 8u || elem == 16u || elem == 32u || elem == 64u) ||
          (lane + 1u) * elem > 128u || id >= inst_count ||
          ((lane + 1u) * elem > 64u && !vec128_wide[id] && !is_lowered_neon_val(id))) {
        ++res.unhandled_op_count;
      }
    }
    if (u.op == OP_NEON_INTRINSIC &&
        (is_lowered_neon_value_subop(u.subop) || is_lowered_neon_store_subop(u.subop))) {
      if (is_lowered_neon_fp_subop(u.subop) || is_lowered_neon_int_subop(u.subop) || is_lowered_neon_tail_subop(u.subop)) continue;
      // For struct load/store, src0 is GP addr (cannot be vec128_wide) and src1 is vector.
      check_use(u.src0);
      continue;
    }
    const bool call_op = u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL;
    const SsaCallSite* wide_site = call_op ? find_call_site(input.call_abi, i) : nullptr;
    const bool self_wide_call = input.code_end > input.code_begin &&
        (u.op == OP_CALL || (u.op == OP_TAILCALL && u.subop == 0u)) &&
        u.imm == input.code_begin;
    bool objc_wide_call = false;
    if (call_op && lowered_calls) {
      for (uint32_t l = 0u; l < lowered_count; ++l) {
        const LoweredCallInfo& lc = lowered_calls[l];
        if (lc.inst_idx == i && lc.selector_resolved != 0u &&
            (lc.kind == CALL_KIND_OBJC_MSG_SEND || lc.kind == CALL_KIND_OBJC_MSG_SEND_SUPER ||
             lc.kind == CALL_KIND_OBJC_MSG_SEND_STUB)) {
          // Display drops the leftover Q0 of [keys allKeys], and shows any
          // other message with a wide operand as an ordinary guessed call.
          objc_wide_call = !(config.sole_renderer && lc.kind == CALL_KIND_OBJC_MSG_SEND_STUB &&
                             !(wide_site && wide_site->has_arg_proto()));
          break;
        }
      }
    }
    auto proven_guessed_q_arg = [&](uint32_t raw_id) -> bool {
      if (!call_op || self_wide_call || objc_wide_call ||
          (wide_site && wide_site->has_arg_proto()) ||
          raw_id >= inst_count) return false;
      const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
      if (id >= inst_count || vec128_wide[id] == 0u ||
          input.insts[id].reg_class != REG_CLASS_VEC) return false;
      if ((u.call_arg_flags & IR_CALL_ARG_UNPROTOTYPED_WIDE) != 0u) return true;
      // REG-GUESSED-Q-JOIN (test_ir_large_function_native): MOVI D0,#0 joins
      // FADD S0,.. before BL f. Every arm clears the bits that it does not
      // write, so the join holds all 128 bits of V0 although no arm is a Q.
      if (config.display_abi_gaps && input.insts[id].op == OP_PHI && input.insts[id].width == 128u) return true;
      uint32_t base = id;
      for (uint32_t hops = 0u; hops < inst_count && base < inst_count; ++hops) {
        base = follow_copies(input.insts, inst_count, base);
        if (base >= inst_count || input.insts[base].op != OP_CALL_CLOBBER ||
            input.insts[base].subop != CLOBBER_KEEP_LO64 ||
            keep_lo64_resolved[base] == 0u || input.insts[base].src1 == kNoVal ||
            input.insts[base].src1 >= inst_count) {
          break;
        }
        base = input.insts[base].src1;
      }
      return is_narrow_neon_val(base);
    };
    const bool indirect = u.op == OP_ICALL || (u.op == OP_TAILCALL && u.subop == 1u);
    if (indirect || !proven_guessed_q_arg(u.src0)) check_use(u.src0);
    if (!proven_guessed_q_arg(u.src1)) check_use(u.src1);
    if (!proven_guessed_q_arg(u.src2)) check_use(u.src2);
    if (input.phi_args && u.phi_cnt > 0u) {
      const bool scalar_vec_phi = (u.op == OP_PHI && u.reg_class == REG_CLASS_VEC && vec128_wide[i] == 0u);
      bool scalar_vec_phi_bitcopy_ok = false;
      bool full_q_phi = false;
      uint8_t widen_phi_bits = 0u;
      if (scalar_vec_phi && u.phi_off <= input.phi_arg_count &&
          u.phi_cnt <= input.phi_arg_count - u.phi_off) {
        // Require a bit-preserving destination type and valid bit-copyable
        // incoming arms for the entire PHI before admitting a narrow NEON arm.
        hex::ArenaScope probe_scope(scratch_arena);
        CAstBuilder probe_b(&scratch_arena);
        const CType dst_ty = resolve_inst_ctype(probe_b, input.insts, inst_count, i,
                                                input.types, input.call_abi, false);
        full_q_phi = u.width == 128u && dst_ty.width_bits == 128u &&
                     !dst_ty.ptr_depth && dst_ty.kind == CTYPE_CUSTOM &&
                     dst_ty.custom_name == hex::StringView("hex_vec128_t", 12u);
        const bool dst_ok =
            dst_ty.ptr_depth == 0u &&
            ((dst_ty.kind == CTYPE_CUSTOM &&
              (dst_ty.custom_name == hex::StringView("hex_vec64_t", 11u) ||
               dst_ty.custom_name == hex::StringView("hex_vec128_t", 12u))) ||
             ((dst_ty.kind == CTYPE_UINT || dst_ty.kind == CTYPE_INT) &&
              (dst_ty.width_bits == 32u || dst_ty.width_bits == 64u || dst_ty.width_bits == 128u)) ||
             (dst_ty.kind == CTYPE_FLOAT &&
              (dst_ty.width_bits == 32u || dst_ty.width_bits == 64u)));
        // Guard (PR #10016 review thread 4838360565, regression
        // test_ir_c_backend_native test_narrow_vec_phi_carrier_covers_lane_reads):
        // a carrier narrower than a narrow NEON arm keeps only its low bits.
        // `UMOV W0, V0.S[1]` of a uint32_t PHI read zero where the 64-bit NEON
        // arm had a nonzero lane 1. Every consumer must read within the
        // carrier: a lane, a scalar FP operand, a store or a scalar FP return.
        auto phi_reads_within = [&](uint32_t root_phi_id, uint32_t carrier_bits) -> bool {
          uint8_t* seen = config.display_abi_gaps
                              ? hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count)
                              : nullptr;
          auto check = [&](auto& self, uint32_t phi_id, uint32_t depth) -> bool {
            if (phi_id >= inst_count || depth > 32u) return false;
            if (seen) {
              if (seen[phi_id]) return true;
              seen[phi_id] = 1u;
            }
            for (uint32_t j = 0u; j < inst_count; ++j) {
              const IrInst& w = input.insts[j];
              if (w.dead != 0u || w.op == OP_NOP) continue;
              const bool s0 = w.src0 == phi_id, s1 = w.src1 == phi_id, s2 = w.src2 == phi_id;
              bool in_phi = false;
              if (input.phi_args && w.phi_cnt > 0u && w.phi_off <= input.phi_arg_count &&
                  w.phi_cnt <= input.phi_arg_count - w.phi_off) {
                for (uint32_t k = 0u; k < w.phi_cnt; ++k) in_phi |= input.phi_args[w.phi_off + k].val == phi_id;
              }
              bool in_call = false;
              if (input.call_args && w.call_arg_cnt > 0u && w.call_arg_off <= input.call_arg_count &&
                  w.call_arg_cnt <= input.call_arg_count - w.call_arg_off) {
                for (uint32_t k = 0u; k < w.call_arg_cnt; ++k) in_call |= input.call_args[w.call_arg_off + k] == phi_id;
              }
              if (!s0 && !s1 && !s2 && !in_phi && !in_call) continue;
              if (in_phi || in_call) {
                if (!config.display_abi_gaps || s0 || s1 || s2) return false;
                // #10016 (Display-only): allow a narrow-NEON-fed scalar PHI to flow into
                // another PHI whose transitive consumers also stay within carrier_bits,
                // or into an unprototyped non-self call (already annotated in Display).
                if (in_phi && !in_call && w.op == OP_PHI && seen) {
                  if (!self(self, j, depth + 1u)) return false;
                  continue;
                }
                if (in_call && !in_phi &&
                    (w.op == OP_CALL || w.op == OP_ICALL || w.op == OP_TAILCALL)) {
                  const bool is_self = input.code_end > input.code_begin &&
                      (w.op == OP_CALL || (w.op == OP_TAILCALL && w.subop == 0u)) &&
                      w.imm == input.code_begin;
                  const SsaCallSite* csite = find_call_site(input.call_abi, j);
                  if (!is_self && !(csite && csite->has_arg_proto())) continue;
                }
                return false;
              }
            uint32_t read_bits = 128u;
            if (w.op == OP_NEON_INTRINSIC && s0 && !s1 && !s2 &&
                (w.subop == IR_NEON_LANE_UMOV || w.subop == IR_NEON_SMOV || w.subop == IR_NEON_DUP_SCALAR)) {
              const uint32_t esize = static_cast<uint32_t>((w.imm >> 8u) & 0xFFu);
              const uint32_t lidx = static_cast<uint32_t>(w.imm & 0xFFu);
              read_bits = (lidx + 1u) * esize;
            } else if (w.op == OP_MEM_STORE && s1 && !s0 && !s2) {
              // A store reads mem_bytes*8 bits of its value operand (src1;
              // src0 is the address). PR #10016 review thread 4848150442,
              // regression test_narrow_vec_phi_store_value_within_carrier:
              // `str s0, [x0]` of a uint32_t carrier was refused because the
              // address operand was matched instead.
              read_bits = mem_bytes_of(w) * 8u;
            } else if (scalar_fp_lane_width(w) != 0u) {
              read_bits = scalar_fp_lane_width(w);
            }
            if (read_bits > carrier_bits) return false;
          }
            for (uint32_t blk = 0u; blk < input.block_count; ++blk) {
              const BlockTerm& t = input.block_terms[blk];
              if (t.val != phi_id) continue;
              const CType& rt = config.ret_type;
              if (t.op != TERM_RET || rt.ptr_depth != 0u || rt.kind != CTYPE_FLOAT ||
                  rt.width_bits == 0u || rt.width_bits > carrier_bits) {
                return false;
              }
            }
            return true;
          };
          return check(check, root_phi_id, 0u);
        };
        if (dst_ok) {
          scalar_vec_phi_bitcopy_ok = true;
          bool ordinary_arm_loses_bits = false;
          bool has_narrow_arm = false;
          uint32_t max_ordinary_arm_bits = 0u;
          for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
            const uint32_t arm = follow_copies(input.insts, inst_count, input.phi_args[u.phi_off + k].val);
            if (arm >= inst_count || input.insts[arm].dead != 0u) {
              scalar_vec_phi_bitcopy_ok = false;
              break;
            }
            const bool resolved_lo64_arm =
                input.insts[arm].op == OP_CALL_CLOBBER &&
                input.insts[arm].subop == CLOBBER_KEEP_LO64 &&
                keep_lo64_resolved[arm] != 0u;
            if (is_narrow_neon_val(arm) || (vec128_wide[arm] != 0u && resolved_lo64_arm)) {
              has_narrow_arm = true;
              // Significant bits of the arm: UADDLV/ADDV write one zero-extended
              // element (2*esize / esize bits) and clear the rest of the
              // register, so a carrier that holds those bits loses nothing
              // (PR #10016 corpus idx 2581/2625: `cnt v0.8b; uaddlv h0, v0.8b`
              // joined into a float PHI was falsely rejected; regression
              // test_ir_c_backend_native test_narrow_vec_phi_reduce_arm_fits_carrier).
              // For a resolved CLOBBER_KEEP_LO64 arm, can_be_lo64 already proved
              // every consumer reads at most 64 bits.
              uint32_t arm_bits = resolved_lo64_arm ? 64u : input.insts[arm].width;
              const IrInst& aw = input.insts[arm];
              if (aw.op == OP_NEON_INTRINSIC &&
                  (aw.subop == IR_NEON_UADDLV || aw.subop == IR_NEON_ADDV)) {
                const uint32_t esize = static_cast<uint32_t>((aw.imm >> 8u) & 0xFFu);
                // ARMv8-A ADDV only supports 8/16/32-bit lanes (arm64_decode.cpp rejects size >= 3;
                // ADDP does not lower to IR_NEON_ADDV), and ADDV/UADDLV dst width is 64 bits.
                if (esize == 8u || esize == 16u || esize == 32u) {
                  const uint32_t sig = (aw.subop == IR_NEON_UADDLV) ? esize * 2u : esize;
                  if (sig < arm_bits) arm_bits = sig;
                }
              }
              if (dst_ty.width_bits < arm_bits && !phi_reads_within(i, dst_ty.width_bits)) {
                scalar_vec_phi_bitcopy_ok = false;
                break;
              }
              continue;
            }
            if (vec128_wide[arm] != 0u) {
              if (config.display_abi_gaps && phi_reads_within(i, dst_ty.width_bits)) {
                has_narrow_arm = true;
                continue;
              }
              scalar_vec_phi_bitcopy_ok = false;
              break;
            }
            const CType arm_ty = resolve_inst_ctype(probe_b, input.insts, inst_count, arm,
                                                    input.types, input.call_abi, false);
            const bool arm_ok =
                arm_ty.ptr_depth == 0u &&
                ((arm_ty.kind == CTYPE_FLOAT && (arm_ty.width_bits == 32u || arm_ty.width_bits == 64u)) ||
                 ((arm_ty.kind == CTYPE_UINT || arm_ty.kind == CTYPE_INT) &&
                  (arm_ty.width_bits == 32u || arm_ty.width_bits == 64u || arm_ty.width_bits == 128u)) ||
                 (arm_ty.kind == CTYPE_CUSTOM &&
                  (arm_ty.custom_name == hex::StringView("hex_vec64_t", 11u) ||
                   arm_ty.custom_name == hex::StringView("hex_vec128_t", 12u))));
            if (!arm_ok) {
              scalar_vec_phi_bitcopy_ok = false;
              break;
            }
            // Check the representation actually copied on ordinary edges as
            // well, not just the NEON edge. Never use a narrower inferred
            // C type as proof that bits of an architectural scalar write
            // are zero; the decoded definition is independent evidence.
            const IrInst& aw = input.insts[arm];
            uint32_t arm_bits = arm_ty.width_bits;
            if (is_zero_ext_scalar_fp_def(arm)) {
              const uint32_t defined_bits = aw.op == OP_MEM_LOAD ? mem_bytes_of(aw) * 8u : aw.width;
              if (defined_bits > arm_bits) arm_bits = defined_bits;
            }
            if (dst_ty.width_bits < arm_bits && !phi_reads_within(i, dst_ty.width_bits)) {
              ordinary_arm_loses_bits = true;
              if (arm_bits > max_ordinary_arm_bits) max_ordinary_arm_bits = arm_bits;
            }
          }
          if (ordinary_arm_loses_bits) {
            // #10016 (Agent I, corpus 4964/4965): in Display mode, when a scalar
            // V-register PHI has all-valid ordinary arms wider than its inferred
            // scalar C type (e.g. 64-bit LDR D or 128-bit CLOBBER_KEEP_LO64 arms
            // into a 32-bit float PHI), widen the PHI carrier to uint64_t /
            // unsigned __int128 via upgraded_var_types_map so high lanes are
            // preserved and scalar FP uses extract low bits explicitly.
            // Recompile stays strictly fail-closed.
            if (config.display_abi_gaps && !has_narrow_arm && scalar_vec_phi_bitcopy_ok &&
                max_ordinary_arm_bits > dst_ty.width_bits && max_ordinary_arm_bits <= 128u) {
              widen_phi_bits = (max_ordinary_arm_bits <= 64u) ? 64u : 128u;
            } else {
              scalar_vec_phi_bitcopy_ok = false;
              // With a narrow NEON arm the existing check_use path already
              // diagnoses the rejected PHI. A purely ordinary PHI needs its
              // own diagnostic rather than silently truncating the edge.
              if (!has_narrow_arm) ++res.unhandled_op_count;
            }
          }
        }
      }
      if (widen_phi_bits != 0u) {
        if (!display_widen_vec_phi_bits) {
          display_widen_vec_phi_bits = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
          if (!display_widen_vec_phi_bits) {
            res.arena_oom = true;
            res.arena_bytes_used = out_arena.used() - arena_start;
            return res;
          }
        }
        display_widen_vec_phi_bits[i] = widen_phi_bits;
      }
      for (uint32_t k = 0u; k < u.phi_cnt; ++k) {
        const uint32_t p = u.phi_off + k;
        if (p < input.phi_arg_count && !proven_guessed_q_arg(input.phi_args[p].val)) {
          const uint32_t arm = follow_copies(input.insts, inst_count, input.phi_args[p].val);
          if (scalar_vec_phi_bitcopy_ok &&
              (is_narrow_neon_val(arm) || (config.display_abi_gaps && vec128_wide[arm] != 0u))) {
            continue;
          }
          // #10016 / 4935504283, test_call_q_phi. Both arms can
          // come from calls, in which case neither sets vec128_wide.
          // Only STR Q needs a full-width proof for call-only arms.
          // Scalar reads in 4408/4481/4590 use their existing checks.
          // full_q_edge must still bind every piece to its producer.
          const bool stored_call_piece = vec128_store_uses[i] && arm < inst_count &&
              input.insts[arm].op == OP_CALL_CLOBBER && input.insts[arm].subop == CLOBBER_FULL &&
              input.insts[arm].reg_class == REG_CLASS_VEC && input.insts[arm].width == 128u;
          const bool full_q_call_or_phi_arm = config.display_abi_gaps && full_q_phi &&
              arm < inst_count && !input.insts[arm].dead &&
              input.insts[arm].reg_class == REG_CLASS_VEC && input.insts[arm].width == 128u &&
              ((input.insts[arm].op == OP_CALL_CLOBBER && input.insts[arm].subop == CLOBBER_FULL) ||
               input.insts[arm].op == OP_PHI);
          if (full_q_phi && arm < inst_count && (vec128_wide[arm] || stored_call_piece)) {
            if (!call_q_phi) {
              call_q_phi = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
              if (!call_q_phi) {
                res.arena_oom = true;
                res.arena_bytes_used = out_arena.used() - arena_start;
                return res;
              }
            }
            call_q_phi[i] = 1u;
            continue;
          }
          if (full_q_call_or_phi_arm) {
            if (!call_q_phi) {
              call_q_phi = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
              if (!call_q_phi) {
                res.arena_oom = true;
                res.arena_bytes_used = out_arena.used() - arena_start;
                return res;
              }
            }
            if (call_q_phi[i] == 0u) call_q_phi[i] = 2u;
          }
          check_use(input.phi_args[p].val);
        }
      }
    }
    if (input.call_args && u.call_arg_cnt > 0u && u.call_arg_off <= input.call_arg_count &&
        u.call_arg_cnt <= input.call_arg_count - u.call_arg_off) {
      const SsaCallSite* site =
          (u.op == OP_CALL || u.op == OP_ICALL || u.op == OP_TAILCALL)
              ? find_call_site(input.call_abi, i)
              : nullptr;
      auto is_proven_vec_call_arg = [&](uint32_t raw_arg) -> bool {
        if (!site || !site->has_arg_proto()) return false;
        const uint32_t max_args = (site->arg_count < hex::abi::kMaxClassifierArgs)
                                      ? site->arg_count
                                      : hex::abi::kMaxClassifierArgs;
        for (uint32_t a = 0u; a < max_args; ++a) {
          const auto& b = site->abi.args[a];
          if (site->arg_value_ids[a] == raw_arg && b.reg_count == 1u &&
              b.regs[0].bank == hex::abi::RegBank::FP &&
              (b.bits == 128u || b.bits == 64u || b.bits == 32u)) {
            return true;
          }
        }
        return false;
      };
      for (uint32_t k = 0u; k < u.call_arg_cnt; ++k) {
        const uint32_t raw_arg = input.call_args[u.call_arg_off + k];
        if (is_proven_vec_call_arg(raw_arg) || proven_guessed_q_arg(raw_arg)) continue;
        check_use(raw_arg);
      }
    }
  }
  const bool ret_void_chk = function_returns_void(input, config);
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    auto check_term_use = [&](uint32_t raw_id) {
      if (raw_id >= inst_count) return;
      const uint32_t id = follow_copies(input.insts, inst_count, raw_id);
      if (id < inst_count && vec128_wide[id]) ++res.unhandled_op_count;
    };
    if (input.block_terms[b].op == TERM_RET) {
      const uint32_t ret_id = follow_copies(input.insts, inst_count, input.block_terms[b].val);
      if (ret_id < inst_count && vec128_wide[ret_id]) {
        const CType& rt = config.ret_type;
        const bool ret_128 = !ret_void_chk && rt.ptr_depth == 0u && rt.width_bits == 128u &&
                             (rt.kind == CTYPE_UINT ||
                              (rt.kind == CTYPE_CUSTOM &&
                               rt.custom_name == hex::StringView("hex_vec128_t", 12u)));
        const bool ret_fp_scalar = !ret_void_chk && rt.ptr_depth == 0u && rt.kind == CTYPE_FLOAT &&
                                   (rt.width_bits == 32u || rt.width_bits == 64u);
        if (!ret_128 && !ret_fp_scalar) ++res.unhandled_op_count;
      }
    } else {
      check_term_use(input.block_terms[b].val);
    }
    if (input.block_terms[b].op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE &&
        block_cmps[b].is_const == 0u) {
      const bool fp_cmp_ok =
          block_cmps[b].flag_inst < inst_count &&
          input.insts[block_cmps[b].flag_inst].op == OP_FP_CMP &&
          (input.insts[block_cmps[b].flag_inst].width == 32u ||
           input.insts[block_cmps[b].flag_inst].width == 64u);
      if (!fp_cmp_ok) {
        check_term_use(block_cmps[b].lhs);
        check_term_use(block_cmps[b].rhs);
      }
    }
  }
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (!vec128_wide[i]) continue;
    if (is_q_load(i)) {
      materialized[i] = 1u;
      q_helpers = true;
    } else if (is_lowered_neon_val(i) &&
               (use_counts[i] != 0u || is_lowered_neon_struct_load_subop(input.insts[i].subop))) {
      materialized[i] = 1u;
    }
  }


  // ---------------------------------------------------------------------------
  // Stage 4: Build C AST statements & StructurerBlock CFG on the same Arena
  // ---------------------------------------------------------------------------
  CAstBuilder builder(&scratch_arena);

  auto is_int_only_op = [](IrOp op) -> bool {
    switch (op) {
      case OP_AND: case OP_OR: case OP_XOR: case OP_NOT:
      case OP_SHL: case OP_LSR: case OP_ASR: case OP_ROR:
      case OP_MUL: case OP_SDIV: case OP_UDIV: case OP_NEG:
      case OP_SEXT: case OP_ZEXT: case OP_CLZ: case OP_RBIT: case OP_REV: case OP_EXTR: case OP_BFM:
        return true;
      default:
        return false;
    }
  };

  auto add_sub_only_for_array_or_field = [&](uint32_t add_idx, uint32_t base_idx) -> bool {
    if (materialized[add_idx] != 0u) return false;
    for (uint32_t u = 0u; u < inst_count; ++u) {
      const IrInst& ui = input.insts[u];
      if (ui.dead != 0u || ui.op == OP_NOP || ui.op == OP_COPY) continue;
      const bool u0 = (follow_copies(input.insts, inst_count, ui.src0) == add_idx);
      const bool u1 = (follow_copies(input.insts, inst_count, ui.src1) == add_idx);
      const bool u2 = (follow_copies(input.insts, inst_count, ui.src2) == add_idx);
      if (u1 || u2) return false;
      if (u0) {
        const bool is_mem = (ui.op == OP_LOAD || ui.op == OP_MEM_LOAD ||
                             ui.op == OP_MEM_STORE || ir_op_is_atomic(ui.op));
        if (!is_mem || !ptr_accesses) return false;
        const PtrAccessInfo& pa = ptr_accesses->get(u);
        const bool ok_kind = (pa.kind == PTR_EXPR_ARRAY_INDEX || pa.kind == PTR_EXPR_STRUCT_FIELD);
        if (!ok_kind || follow_copies(input.insts, inst_count, pa.base_val) != base_idx) return false;
      }
      if (input.call_abi && (ui.op == OP_CALL || ui.op == OP_ICALL || ui.op == OP_TAILCALL)) {
        if (const SsaCallSite* cs = find_call_site(input.call_abi, u)) {
          const uint32_t ma = (cs->arg_count < hex::abi::kMaxClassifierArgs)
                                  ? cs->arg_count
                                  : hex::abi::kMaxClassifierArgs;
          for (uint32_t a = 0u; a < ma; ++a) {
            if (follow_copies(input.insts, inst_count, cs->arg_value_ids[a]) == add_idx) return false;
            const uint32_t rc = (cs->abi.args[a].reg_count <= hex::abi::kMaxClassifierPieces)
                                    ? cs->abi.args[a].reg_count
                                    : hex::abi::kMaxClassifierPieces;
            for (uint32_t p = 0u; p < rc; ++p) {
              if (follow_copies(input.insts, inst_count, cs->arg_piece_value_ids[a][p]) == add_idx) return false;
            }
          }
        }
      }
      if (input.call_args && ui.call_arg_cnt > 0u &&
          ui.call_arg_off <= input.call_arg_count &&
          ui.call_arg_cnt <= input.call_arg_count - ui.call_arg_off) {
        for (uint32_t k = 0u; k < ui.call_arg_cnt; ++k) {
          if (follow_copies(input.insts, inst_count, input.call_args[ui.call_arg_off + k]) == add_idx) {
            return false;
          }
        }
      }
      if (input.phi_args && ui.phi_cnt > 0u) {
        for (uint32_t k = 0u; k < ui.phi_cnt; ++k) {
          const uint32_t p = ui.phi_off + k;
          if (p < input.phi_arg_count &&
              follow_copies(input.insts, inst_count, input.phi_args[p].val) == add_idx) {
            return false;
          }
        }
      }
    }
    for (uint32_t b = 0u; b < input.block_count; ++b) {
      const BlockTerm& t = input.block_terms[b];
      if (follow_copies(input.insts, inst_count, t.val) == add_idx) return false;
      if (t.op == TERM_COND_FLAG && block_cmps[b].op != CMP_NONE && block_cmps[b].is_const == 0u) {
        if (follow_copies(input.insts, inst_count, block_cmps[b].lhs) == add_idx ||
            follow_copies(input.insts, inst_count, block_cmps[b].rhs) == add_idx) {
          return false;
        }
      }
    }
    return true;
  };

  // REG-LARGE-FUNCTION-LINEAR (test_ir_large_function_native): 60,000 values in
  // a 139 KB function each scanned every instruction for an array access. Mark
  // the few values that are an array base; every other value keeps its type.
  uint32_t* array_base_bits = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count / 32u + 1u);
  if (!array_base_bits) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  for (uint32_t k = 0u; ptr_accesses && k < inst_count; ++k) {
    if (input.insts[k].dead != 0u || ptr_accesses->get(k).kind != PTR_EXPR_ARRAY_INDEX) continue;
    const uint32_t base = follow_copies(input.insts, inst_count, ptr_accesses->get(k).base_val);
    if (base < inst_count) array_base_bits[base / 32u] |= 1u << (base % 32u);
  }

  auto upgrade_array_base_type = [&](uint32_t idx, CType ty) -> CType {
    if (ty.ptr_depth > 0u || ty.kind == CTYPE_PTR || !ptr_accesses) return ty;
    if ((array_base_bits[idx / 32u] & (1u << (idx % 32u))) == 0u) return ty;
    bool found_arr = false;
    CType cand_elem = CType::unknown();
    for (uint32_t k = 0u; k < inst_count; ++k) {
      if (input.insts[k].dead != 0u) continue;
      if (ptr_accesses->get(k).kind == PTR_EXPR_ARRAY_INDEX &&
          follow_copies(input.insts, inst_count, ptr_accesses->get(k).base_val) == idx) {
        const IrInst& ai = input.insts[k];
        const uint8_t bytes = ai.mem_bytes
                                  ? ai.mem_bytes
                                  : static_cast<uint8_t>((ai.width ? ai.width : 64u) / 8u);
        const bool is_s = ((ai.mem_flags & IR_MEM_SIGNED) != 0u) || (ai.is_signed_hint != 0u);
        const bool is_fp = ((ai.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ai.reg_class == REG_CLASS_VEC);
        const CType et = ctype_for_mem_bytes(bytes, is_s, is_fp);
        if (!found_arr) {
          cand_elem = et;
          found_arr = true;
        } else if (cand_elem.kind != et.kind || cand_elem.width_bits != et.width_bits) {
          return ty;
        }
      }
    }
    if (!found_arr) return ty;
    // Guard against non-array byte addition/subtraction and integer-only operations
    // so upgrading to T* never introduces unintended C pointer scaling.
    for (uint32_t j = 0u; j < inst_count; ++j) {
      const IrInst& ji = input.insts[j];
      if (ji.dead != 0u || ji.op == OP_NOP || ji.op == OP_COPY) continue;
      const bool uses_idx = (follow_copies(input.insts, inst_count, ji.src0) == idx ||
                             follow_copies(input.insts, inst_count, ji.src1) == idx ||
                             follow_copies(input.insts, inst_count, ji.src2) == idx);
      if (!uses_idx) continue;
      if (ji.op == OP_ADD || ji.op == OP_SUB) {
        if (!add_sub_only_for_array_or_field(j, idx)) return ty;
      } else if (is_int_only_op(ji.op)) {
        return ty;
      }
    }
    return CType::ptr_to(cand_elem);
  };

  // REG-SPILLED-POINTER-PARAM: a private entry spill is a type edge, not
  // a reason to eliminate a memory operation. Require one full-width save
  // and an actual dereference of its reload. Never change the reload type:
  // arithmetic on it must keep the original byte scale.
  auto spilled_address_param = [&](uint32_t id) -> bool {
    const auto& arg = input.insts[id];
    if (!private_spills || !sp_off || arg.op != OP_PARAM || arg.reg_class != REG_CLASS_GP ||
        arg.imm >= 8u || arg.width != 64u || use_counts[id] != 1u ||
        (effective_types && effective_types->source_of(id) > TypeSource::INFERRED)) return false;
    uint32_t store = kNoVal;
    int64_t offset = 0;
    for (uint32_t i = 0; i < inst_count; ++i) {
      const auto& st = input.insts[i];
      if (st.dead || st.op != OP_MEM_STORE || st.src1 != id) continue;
      if (st.block != input.entry_block || st.mem_flags || mem_bytes_of(st) != 8u ||
          st.src0 >= inst_count || !has_sp_off[st.src0]) return false;
      offset = sp_off[st.src0];
      if (offset > -8 || offset % 8 ||
          (bounded_frame_access && offset < bounded_hi && bounded_lo < offset + 8)) return false;
      store = i;
      break;
    }
    if (store == kNoVal) return false;
    bool dereferenced = false;
    uint32_t index_load = kNoVal, access = kNoVal;
    for (uint32_t i = 0; i < inst_count; ++i) {
      const auto& use = input.insts[i];
      if (i == store || use.dead) continue;
      if (ir_op_is_atomic(use.op)) return false;
      if (use.op != OP_MEM_LOAD && use.op != OP_MEM_STORE && use.op != OP_LOAD) continue;
      const uint32_t addr = follow_copies(input.insts, inst_count, use.src0);
      if (addr >= inst_count) return false;
      if (has_sp_off[addr]) {
        const int64_t off = sp_off[addr];
        if (off >= offset + 8 ||
            (off < offset && static_cast<uint64_t>(offset) - static_cast<uint64_t>(off) >= mem_bytes_of(use)))
          continue;
        if (off != offset || mem_bytes_of(use) != 8u || use.mem_flags ||
            use.op != OP_MEM_LOAD || use.width != 64u || (use.block == input.entry_block && i < store))
          return false;
        continue;
      }
      // REG-BOUNDED-SPILL-INPUT: STR X3,[X4] may replace either slot.
      // Only accept variable stores covered by the same range proof.
      if (bounded_frame_exposure && use.op == OP_MEM_STORE) {
        int64_t first, last;
        if (!indexed_frame_range(i, first, last)) return false;
        continue;
      }
      uint32_t base = addr, index = kNoVal;
      const auto& sum = input.insts[addr];
      if (sum.op == OP_ADD && sum.width == 64u) {
        // Even a zero-extended 32-bit address may be the base. Require
        // a signed index from this private frame, optionally scaled.
        auto narrow_index = [&](uint32_t v) {
          if (v >= inst_count) return false;
          const auto& shift = input.insts[v];
          if (shift.op == OP_SHL && shift.src1 < inst_count &&
              input.insts[shift.src1].op == OP_CONST && input.insts[shift.src1].imm <= 4u)
            v = shift.src0;
          if (v >= inst_count) return false;
          const auto& idx = input.insts[v];
          index = v;
          return idx.op == OP_MEM_LOAD && idx.reg_class == REG_CLASS_GP && mem_bytes_of(idx) == 4u &&
                 idx.mem_flags == IR_MEM_SIGNED && idx.src0 < inst_count && has_sp_off[idx.src0] &&
                 sp_off[idx.src0] <= -static_cast<int64_t>(mem_bytes_of(idx));
        };
        if (narrow_index(sum.src1)) base = sum.src0;
        else if (narrow_index(sum.src0)) base = sum.src1;
      }
      if (base >= inst_count) continue;
      const auto& load = input.insts[base];
      if (load.op != OP_MEM_LOAD || load.dead || load.reg_class != REG_CLASS_GP) continue;
      const uint32_t slot = follow_copies(input.insts, inst_count, load.src0);
      if (slot >= inst_count || !has_sp_off[slot] || sp_off[slot] != offset) continue;
      if (base == addr) dereferenced = true;
      else if (index_load == kNoVal && index < inst_count && input.insts[index].block == use.block) {
        index_load = index;
        access = i;
      }
    }
    if (dereferenced || index_load == kNoVal) return dereferenced;

    // A signed secondary argument can itself encode a low address.
    // Check a single candidate per parameter, seeded with zero at entry
    // and updated solely by adding one to a reload of the same slot.
    const int64_t pos = sp_off[input.insts[index_load].src0];
    if (bounded_frame_access && pos < bounded_hi && bounded_lo < pos + 4) return false;
    const uint32_t witness = input.insts[access].block;
    if (!input.block_terms || input.block_count > 64u || input.entry_block >= input.block_count ||
        witness >= input.block_count || index_load >= access) return false;
    bool seed = false;
    uint64_t steps = 0;
    for (uint32_t i = 0; i < inst_count; ++i) {
      const auto& st = input.insts[i];
      if (st.dead || st.op != OP_MEM_STORE) continue;
      const auto dest = follow_copies(input.insts, inst_count, st.src0);
      if (dest >= inst_count || !has_sp_off[dest]) continue;
      const auto off = sp_off[dest];
      if (off >= pos + 4 ||
          (off < pos && static_cast<uint64_t>(pos) - static_cast<uint64_t>(off) >= mem_bytes_of(st))) continue;
      if (off != pos || mem_bytes_of(st) != 4u || st.mem_flags || st.src1 >= inst_count) return false;
      const auto& value = input.insts[st.src1];
      if (value.op == OP_CONST && !value.imm) {
        if (st.block == input.entry_block &&
            (input.insts[index_load].block != input.entry_block || i < index_load)) seed = true;
        continue;
      }
      if (value.op != OP_ADD || value.src0 >= inst_count || value.src1 >= inst_count) return false;
      const auto& prev = input.insts[value.src0];
      const auto& inc = input.insts[value.src1];
      if (inc.op != OP_CONST || inc.imm != 1u || prev.op != OP_MEM_LOAD || mem_bytes_of(prev) != 4u ||
          prev.src0 >= inst_count || !has_sp_off[prev.src0] || sp_off[prev.src0] != pos) return false;
      if (st.block >= input.block_count || (st.block == witness && i < access)) return false;
      steps |= uint64_t{1} << st.block;
    }
    if (!seed || !steps) return false;

    // Without a dereference at zero the counter may compute an address
    // at loop exit, leaving the saved argument as an integer displacement.
    // Stop at the witness and reject any update reachable without it.
    uint64_t seen = 0, pending = uint64_t{1} << input.entry_block;
    auto enqueue = [&](int32_t target) {
      if (target < 0 || static_cast<uint32_t>(target) >= input.block_count) return false;
      pending |= (uint64_t{1} << target) & ~seen;
      return true;
    };
    while (pending) {
      const uint32_t b = static_cast<uint32_t>(__builtin_ctzll(pending));
      pending &= pending - 1u;
      seen |= uint64_t{1} << b;
      if (b == witness) continue;
      if (steps & (uint64_t{1} << b)) return false;
      const auto& term = input.block_terms[b];
      switch (term.op) {
        case TERM_BR:
          if (!enqueue(term.succ_true)) return false;
          break;
        case TERM_COND_FLAG: case TERM_COND_ZERO: case TERM_COND_BIT:
          if (!enqueue(term.succ_true) || !enqueue(term.succ_false)) return false;
          break;
        case TERM_RET: case TERM_TAILCALL: case TERM_TRAP:
          break;
        default: return false;
      }
    }
    return (seen & (uint64_t{1} << witness)) != 0;
  };

  SparseInstMap<CType> upgraded_var_types_map{};
  SparseInstMap<CallReturnPlan> call_ret_plans_map{};
  if (!upgraded_var_types_map.init(scratch_arena, inst_count > 0u ? inst_count : 1u) ||
      !call_ret_plans_map.init(scratch_arena, inst_count > 0u ? inst_count : 1u)) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  const SparseInstMap<CType>* upgraded_var_types = &upgraded_var_types_map;
  bool upgraded_oom = false;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    if (ve.inst_idx < inst_count && vec128_wide[ve.inst_idx] == 0u) {
      const CType base_ty = resolve_inst_ctype(builder, input.insts, inst_count, ve.inst_idx,
                                               effective_types, input.call_abi, false);
      CType upg_ty = upgrade_array_base_type(ve.inst_idx, base_ty);
      if (ve.kind == IR_VAR_PARAM && upg_ty.ptr_depth == 0u && upg_ty.width_bits == 64u &&
          (upg_ty.kind == CTYPE_UINT || upg_ty.kind == CTYPE_INT) && spilled_address_param(ve.inst_idx))
        upg_ty = CType::ptr_to(CType::void_t());
      // REG-ELF-LIBC-SIGNATURES: declare the exact pointer both where
      // the wrapper receives it and where it passes it on to strdup.
      const auto* sig = config.forwarded_signature;
      const auto& arg = input.insts[ve.inst_idx];
      if (sig && ve.kind == IR_VAR_PARAM && arg.op == OP_PARAM && arg.reg_class == REG_CLASS_GP &&
          arg.imm < sig->param_count && sig->param_types[arg.imm].ptr_depth) {
        // REG-ADDRESS-INPUT (test_address_inputs). A first access only
        // establishes an address. Keep an existing array element type.
        const auto& param = sig->param_types[arg.imm];
        if (param.kind != CTYPE_VOID || (!upg_ty.ptr_depth && upg_ty.width_bits == 64u &&
            (upg_ty.kind == CTYPE_UINT || upg_ty.kind == CTYPE_INT))) upg_ty = param;
      }
      if (upg_ty.kind != CTYPE_UNKNOWN) {
        if (!upgraded_var_types_map.set(scratch_arena, ve.inst_idx, upg_ty, &upgraded_oom)) upgraded_oom = true;
      }
    }
  }
  if (display_widen_vec_phi_bits) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (display_widen_vec_phi_bits[i] == 0u) continue;
      if (!upgraded_var_types_map.set(scratch_arena, i, CType::u(display_widen_vec_phi_bits[i]), &upgraded_oom)) {
        upgraded_oom = true;
      }
    }
  }
  if (upgraded_oom) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  const SparseInstMap<CallReturnPlan>* call_ret_plans = &call_ret_plans_map;
  uint16_t ret_typedef_mask = 0u;
  char hfa_buf[32]{};
  hex::StringView hfa_name("__hfa", 5u);
  CType hfa_type{};
  char gp2_buf[32]{};
  hex::StringView gp2_name("__gp2_ret", 9u);
  CType gp2_type{};
  // A64W-R3-001 (test_ir_decompile_native): leaf X0:X1 results do not
  // need a call epilogue. Reuse the two-word ABI carrier in both modes.
  const bool leaf_gp2_ret = !input.call_snap_count && input.block_count == 1u &&
      input.block_terms[0].op == TERM_RET && input.block_terms[0].val < inst_count &&
      input.ret_gp_x1 < inst_count && !input.hfa_count &&
      !(input.user_ctx && input.user_ctx->has_ret_type());
  const bool gp2_ret = leaf_gp2_ret || (frame_epilogue && frame_gp_mask && !frame_steps &&
      input.ret_gp_x1 != kNoVal && !input.hfa_count && !config.display_abi_gaps &&
      !(input.user_ctx && input.user_ctx->has_ret_type()));
  uint32_t extra_call_ret_cap = 0u;
  if (gp2_ret) {
    if (name_table_has_name(&name_table, gp2_name.data(), gp2_name.size())) {
      const auto len = format_unique_temp_name(&name_table, inst_count, gp2_buf, sizeof(gp2_buf));
      gp2_name = hex::StringView(gp2_buf, len);
    }
    uint16_t gp2_bit = 0u;
    gp2_type = ret_struct_ctype(kRetPlanGpMulti, 2u, &gp2_bit);
    ret_typedef_mask |= gp2_bit;
    ++extra_call_ret_cap;
  }
  if (input.hfa_count) {
    // #10016, test_display_local_hfa_candidates: a TIL parameter may
    // already be named __hfa. Use one fresh name for all return paths.
    if (name_table_has_name(&name_table, hfa_name.data(), hfa_name.size())) {
      const auto len = format_unique_temp_name(&name_table, inst_count, hfa_buf, sizeof(hfa_buf));
      hfa_name = hex::StringView(hfa_buf, len);
    }
    const auto width = config.ret_type.width_bits;
    hfa_type = ret_struct_ctype(width == 32u ? kRetPlanHfaF32 : kRetPlanHfaF64,
                                input.hfa_count, &ret_typedef_mask);
    if (!ret_typedef_mask || !input.fp_returns || config.ret_type.kind != CTYPE_FLOAT ||
        (width != 32u && width != 64u) || (input.user_ctx && input.user_ctx->has_ret_type())) {
      ++res.unhandled_op_count;
      return res;
    }
    ++extra_call_ret_cap;
  }
  uint32_t d4_site = kNoVal;
  uint32_t d4_ids[4]{};
  {
    LoweringCtx probe{};
    probe.insts = input.insts;
    probe.inst_count = inst_count;
    probe.materialized = materialized;
    probe.call_abi = input.call_abi;
    probe.lowered_calls = lowered_calls;
    probe.lowered_call_count = lowered_count;
    probe.self_addr = input.code_begin;
    probe.self_addr_known = input.code_end > input.code_begin;
    probe.user_ctx = input.user_ctx;
    probe.til_view = input.til_view;

    // Return registers that some code reads after a call. Almost every call has
    // none, so look for them once instead of once per call.
    const auto is_used_clobber = [&](uint32_t c) {
      const IrInst& cl = input.insts[c];
      return cl.dead == 0u && cl.op == OP_CALL_CLOBBER && cl.subop == CLOBBER_FULL && use_counts[c] != 0u;
    };
    uint32_t used_clobber_count = 0u;
    for (uint32_t c = 0u; c < inst_count; ++c) used_clobber_count += is_used_clobber(c) ? 1u : 0u;
    uint32_t* used_clobbers = scratch_arena.alloc<uint32_t>(used_clobber_count + 1u);
    if (!used_clobbers) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    used_clobber_count = 0u;
    for (uint32_t c = 0u; c < inst_count; ++c) {
      if (is_used_clobber(c)) used_clobbers[used_clobber_count++] = c;
    }

    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead != 0u || (ins.op != OP_CALL && ins.op != OP_ICALL)) continue;
      const bool is_self_call =
          (probe.self_addr_known && ins.op == OP_CALL && ins.imm == probe.self_addr);
      if (is_self_call &&
          (config.ret_type.kind != CTYPE_FLOAT || config.ret_type.ptr_depth != 0u ||
           (config.ret_type.width_bits != 32u && config.ret_type.width_bits != 64u))) {
        continue;
      }
      const LoweredCallInfo* lc = probe.find_lowered_call(i);
      if (lc && lc->selector_resolved != 0u &&
          (lc->kind == CALL_KIND_OBJC_MSG_SEND_STUB ||
           ((lc->kind == CALL_KIND_OBJC_MSG_SEND ||
             lc->kind == CALL_KIND_OBJC_MSG_SEND_SUPER) && lc->is_stret))) {
        continue;
      }
      if (probe.direct_wide_return(i) != nullptr) continue;

      CallReturnPlan plan{};
      const SsaCallSite* site = find_call_site(input.call_abi, i);
      using RetKind = hex::decomp::ir::CallReturnKind;
      const bool proto_has_ret_plan =
          site && (site->ret_only_bound ||
                   (site->has_proto &&
                    (site->ret_declared || site->abi.ret.kind != RetKind::VOID))) &&
          !(site->abi.ret.kind == RetKind::UNKNOWN && !site->abi.ret.partial);
      if (proto_has_ret_plan) {
        if (site->abi.ret.kind == RetKind::FP_SCALAR && site->ret_value_count == 1u &&
            (site->abi.ret.bits == 32u || site->abi.ret.bits == 64u)) {
          const uint32_t pid = site->ret_value_ids[0];
          if (pid < inst_count && input.insts[pid].dead == 0u && use_counts[pid] > 0u) {
            plan.kind = kRetPlanSingleFp;
            plan.piece_count = 1u;
            plan.elem_bits = static_cast<uint8_t>(site->abi.ret.bits);
            plan.elem_type = CType::f(plan.elem_bits);
            plan.call_ret_type = plan.elem_type;
            plan.piece_ids[0] = pid;
            materialized[pid] = 1u;
            if (!upgraded_var_types_map.set(scratch_arena, pid, plan.elem_type, &upgraded_oom)) upgraded_oom = true;
          }
        } else if (site->abi.ret.kind == RetKind::HFA_HVA && site->abi.ret.is_hfa &&
                   site->abi.ret.reg_count >= 2u && site->abi.ret.reg_count <= 4u &&
                   (site->abi.ret.elem_bits == 32u || site->abi.ret.elem_bits == 64u)) {
          const uint8_t rc = static_cast<uint8_t>(site->abi.ret.reg_count);
          const uint8_t eb = static_cast<uint8_t>(site->abi.ret.elem_bits);
          bool all_valid = true;
          for (uint8_t p = 0u; p < rc; ++p) {
            const uint32_t pid = site->ret_value_ids[p];
            if (pid == kNoVal || pid >= inst_count || input.insts[pid].dead != 0u) {
              all_valid = false;
              break;
            }
          }
          if (all_valid) {
            plan.kind = (eb == 32u) ? kRetPlanHfaF32 : kRetPlanHfaF64;
            plan.piece_count = rc;
            plan.elem_bits = eb;
            plan.elem_type = CType::f(eb);
            plan.call_ret_type = ret_struct_ctype(plan.kind, rc, &plan.typedef_bit);
            ret_typedef_mask |= plan.typedef_bit;
            ++extra_call_ret_cap;
            for (uint8_t p = 0u; p < rc; ++p) {
              const uint32_t pid = site->ret_value_ids[p];
              plan.piece_ids[p] = pid;
              if (use_counts[pid] > 0u) {
                materialized[pid] = 1u;
                if (!upgraded_var_types_map.set(scratch_arena, pid, plan.elem_type, &upgraded_oom)) upgraded_oom = true;
              }
            }
          }
        } else if (site->abi.ret.kind == RetKind::GPR2 && site->abi.ret.is_aggregate &&
                   site->abi.ret.reg_count == 2u) {
          const uint32_t p1 = site->ret_value_ids[1];
          if (p1 != kNoVal && p1 < inst_count && input.insts[p1].dead == 0u) {
            plan.kind = kRetPlanGpMulti;
            plan.piece_count = 2u;
            plan.elem_bits = 64u;
            plan.elem_type = CType::u(64u);
            plan.call_ret_type = ret_struct_ctype(kRetPlanGpMulti, 2u, &plan.typedef_bit);
            ret_typedef_mask |= plan.typedef_bit;
            ++extra_call_ret_cap;
            plan.piece_ids[0] = i;
            plan.piece_ids[1] = p1;
            if (use_counts[i] > 0u) {
              materialized[i] = 1u;
              if (!upgraded_var_types_map.set(scratch_arena, i, plan.elem_type, &upgraded_oom)) upgraded_oom = true;
            }
            if (use_counts[p1] > 0u) {
              materialized[p1] = 1u;
              if (!upgraded_var_types_map.set(scratch_arena, p1, plan.elem_type, &upgraded_oom)) upgraded_oom = true;
            }
          }
        }
      } else {
        // Unprototyped call: check live post-call OP_CALL_CLOBBER return registers.
        uint32_t gp_ids[4] = {i, kNoVal, kNoVal, kNoVal};
        uint32_t fp_ids[4] = {kNoVal, kNoVal, kNoVal, kNoVal};
        uint32_t gp_mask = 0u;
        uint32_t fp_mask = 0u;
        for (uint32_t k = 0u; k < used_clobber_count; ++k) {
          const uint32_t c = used_clobbers[k];
          const IrInst& cl = input.insts[c];
          if (c <= i || cl.src0 != i) continue;
          if (cl.reg_class == REG_CLASS_GP && cl.imm >= 1ULL && cl.imm <= 3ULL) {
            const uint32_t r = static_cast<uint32_t>(cl.imm);
            gp_mask |= (1u << r);
            gp_ids[r] = c;
          } else if (cl.reg_class == REG_CLASS_VEC && cl.imm <= 3ULL) {
            const uint32_t r = static_cast<uint32_t>(cl.imm);
            fp_mask |= (1u << r);
            fp_ids[r] = c;
          }
        }
        // REG-ARM64-DIAMOND-PAIR (test_word_diamond): a word leaf can
        // define X1 on both arms and write X2 on only one. AAPCS64
        // cannot represent that X2 read as a third GP return piece.
        // #10208: Swift allows more pieces, but X2 written on just one
        // branch still depends on its incoming value on the other branch.
        if (site && site->callee_inferred &&
            ((gp_mask & ~site->leaf_gp_defined) || (!naming_cfg.is_swift_abi && (gp_mask & ~2u)))) {
          res.unsupported_gp_return = true;
          ++res.unhandled_op_count;
          return res;
        }
        const bool x0_live = (use_counts[i] > 0u);
        // #10016 (2029), test_saved_double_results. X0 and four low D
        // pieces are live together. Each D must be consumed exactly once
        // by a 64-bit save in the same block, immediately after the BL.
        if (config.printer.joined_d_count == 4u && x0_live && !gp_mask && fp_mask == 15u &&
            site && !site->has_proto && !site->ret_only_bound &&
            input.call_abi->resume_x8_general && config.printer.forward_joined_result) {
          if (d4_site != kNoVal) { ++res.unhandled_op_count; return res; }
          d4_site = static_cast<uint32_t>(site - input.call_abi->sites);
          for (uint32_t j = 0; j < 4u; ++j) {
            const auto id = fp_ids[j];
            bool saved = false;
            for (uint32_t v = id + 1u; v < inst_count; ++v) {
              const auto& save = input.insts[v];
              if (!save.dead && save.block == ins.block && save.pc == ins.pc + (j + 1u) * 4u &&
                  save.op == OP_FP_MOV && save.subop == FP_MOV_REG && save.width == 64u &&
                  save.src0 == id) { saved = true; break; }
            }
            if (!saved || use_counts[id] != 1u) { ++res.unhandled_op_count; return res; }
            d4_ids[j] = id;
            materialized[id] = 1u;
            if (!upgraded_var_types_map.set(scratch_arena, id, CType::f(64u), &upgraded_oom))
              upgraded_oom = true;
          }
        } else if (fp_mask != 0u && !x0_live && gp_mask == 0u) {
          uint8_t max_v = 0u;
          for (uint8_t r = 0u; r < 4u; ++r) {
            if (fp_mask & (1u << r)) max_v = r;
          }
          bool any_q16 = false;
          bool all_q16 = true;
          bool all_f32 = true;
          for (uint8_t r = 0u; r <= max_v; ++r) {
            if (fp_ids[r] == kNoVal) continue;
            bool q16 = false;
            const uint8_t eb = infer_vec_ret_elem_bits(input.insts, inst_count, effective_types, fp_ids[r], &q16);
            if (q16) any_q16 = true;
            else all_q16 = false;
            if (eb != 32u) all_f32 = false;
          }
          if (any_q16 && all_q16) {
            if (max_v == 0u) {
              plan.kind = kRetPlanVec128;
              plan.piece_count = 1u;
              plan.elem_bits = 128u;
              plan.elem_type = CType::u(128u);
              // The callee returns in q0: declare it with a vector type, not an X pair.
              plan.call_ret_type = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
              plan.piece_ids[0] = fp_ids[0];
              materialized[fp_ids[0]] = 1u;
              if (!upgraded_var_types_map.set(scratch_arena, fp_ids[0], plan.elem_type, &upgraded_oom)) upgraded_oom = true;
            } else {
              const uint8_t rc = static_cast<uint8_t>(max_v + 1u);
              plan.kind = kRetPlanHvaV128;
              plan.piece_count = rc;
              plan.elem_bits = 128u;
              plan.elem_type = CType::u(128u);
              plan.call_ret_type = ret_struct_ctype(kRetPlanHvaV128, rc, &plan.typedef_bit);
              ret_typedef_mask |= plan.typedef_bit;
              ++extra_call_ret_cap;
              for (uint8_t r = 0u; r < rc; ++r) {
                plan.piece_ids[r] = fp_ids[r];
                if (fp_ids[r] != kNoVal) {
                  materialized[fp_ids[r]] = 1u;
                  if (!upgraded_var_types_map.set(scratch_arena, fp_ids[r], plan.elem_type, &upgraded_oom)) upgraded_oom = true;
                }
              }
            }
          } else if (!any_q16) {
            if (max_v == 0u) {
              const uint8_t eb = all_f32 ? 32u : 64u;
              plan.kind = kRetPlanSingleFp;
              plan.piece_count = 1u;
              plan.elem_bits = eb;
              plan.elem_type = CType::f(eb);
              plan.call_ret_type = plan.elem_type;
              plan.piece_ids[0] = fp_ids[0];
              materialized[fp_ids[0]] = 1u;
              if (!upgraded_var_types_map.set(scratch_arena, fp_ids[0], plan.elem_type, &upgraded_oom)) upgraded_oom = true;
            } else {
              const uint8_t rc = static_cast<uint8_t>(max_v + 1u);
              const uint8_t eb = all_f32 ? 32u : 64u;
              plan.kind = (eb == 32u) ? kRetPlanHfaF32 : kRetPlanHfaF64;
              plan.piece_count = rc;
              plan.elem_bits = eb;
              plan.elem_type = CType::f(eb);
              plan.call_ret_type = ret_struct_ctype(plan.kind, rc, &plan.typedef_bit);
              ret_typedef_mask |= plan.typedef_bit;
              ++extra_call_ret_cap;
              for (uint8_t r = 0u; r < rc; ++r) {
                plan.piece_ids[r] = fp_ids[r];
                if (fp_ids[r] != kNoVal) {
                  materialized[fp_ids[r]] = 1u;
                  if (!upgraded_var_types_map.set(scratch_arena, fp_ids[r], plan.elem_type, &upgraded_oom)) upgraded_oom = true;
                }
              }
            }
          }
        } else if (gp_mask != 0u && fp_mask == 0u) {
          uint8_t max_g = 1u;
          for (uint8_t r = 1u; r < 4u; ++r) {
            if (gp_mask & (1u << r)) max_g = r;
          }
          const uint8_t rc = static_cast<uint8_t>(max_g + 1u);
          plan.kind = kRetPlanGpMulti;
          plan.piece_count = rc;
          plan.elem_bits = 64u;
          plan.elem_type = CType::u(64u);
          plan.call_ret_type = ret_struct_ctype(kRetPlanGpMulti, rc, &plan.typedef_bit);
          ret_typedef_mask |= plan.typedef_bit;
          ++extra_call_ret_cap;
          for (uint8_t r = 0u; r < rc; ++r) {
            plan.piece_ids[r] = gp_ids[r];
            if (gp_ids[r] != kNoVal && use_counts[gp_ids[r]] > 0u) {
              materialized[gp_ids[r]] = 1u;
              if (!upgraded_var_types_map.set(scratch_arena, gp_ids[r], plan.elem_type, &upgraded_oom)) upgraded_oom = true;
            }
          }
        }
      }
      if (is_self_call && plan.kind != kRetPlanNone &&
          (plan.kind != kRetPlanSingleFp || plan.elem_bits != config.ret_type.width_bits)) {
        // Undo materialization if self_call does not match config.ret_type.
        for (uint8_t p = 0u; p < plan.piece_count; ++p) {
          if (plan.piece_ids[p] < inst_count) { materialized[plan.piece_ids[p]] = 0u; if (!upgraded_var_types_map.set(scratch_arena, plan.piece_ids[p], CType::unknown(), &upgraded_oom)) upgraded_oom = true; }
        }
        plan.kind = kRetPlanNone;
      }
      if (upgraded_oom) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      if (plan.kind != kRetPlanNone) {
        bool plan_oom = false;
        if (!call_ret_plans_map.set(scratch_arena, i, plan, &plan_oom) || plan_oom) {
          res.arena_oom = true;
          res.arena_bytes_used = out_arena.used() - arena_start;
          return res;
        }
      }
    }
  }
  // #10016, corpus 1051. The vector PHI already bit-copies its
  // operands. A clobber is usable only if that exact SSA value was
  // bound by the producer as a full Q result, never a scalar S/D.
  if (call_q_phi) {
    auto is_full_q_call_piece = [&](uint32_t id) -> bool {
      if (id >= inst_count) return false;
      const auto& arm = input.insts[id];
      if (arm.dead || arm.reg_class != REG_CLASS_VEC || arm.width != 128u) return false;
      if (arm.op != OP_CALL_CLOBBER || arm.subop != CLOBBER_FULL ||
          arm.src0 >= id || arm.imm >= 4u || !materialized[id]) return false;
      const auto& plan = call_ret_plans->get(arm.src0);
      return (plan.kind == kRetPlanVec128 || plan.kind == kRetPlanHvaV128) &&
             arm.imm < plan.piece_count && plan.piece_ids[arm.imm] == id;
    };
    auto is_full_q_leaf = [&](uint32_t id, bool* saw_result) -> bool {
      if (id >= inst_count) return false;
      const auto& arm = input.insts[id];
      if (arm.dead || arm.reg_class != REG_CLASS_VEC || arm.width != 128u) return false;
      if (vec128_wide[id] && (is_q_load(id) || is_q_param(id) || is_lowered_neon_val(id))) return true;
      if (is_full_q_call_piece(id)) {
        if (saw_result) *saw_result = true;
        return true;
      }
      return false;
    };
    if (config.display_abi_gaps) {
      // #10016, corpus 1243 (Display-only). Chained or loop-carried 128-bit Q PHIs
      // whose leaves are all verified full-Q values (and grounded in a kRetPlanVec128/
      // kRetPlanHvaV128 call result) are valid full-Q joins.
      uint8_t* orig_q_phi = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
      uint8_t* has_res = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_count);
      if (!orig_q_phi || !has_res) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t i = 0u; i < inst_count; ++i) orig_q_phi[i] = call_q_phi[i];
      bool changed = true;
      while (changed) {
        changed = false;
        for (uint32_t i = 0u; i < inst_count; ++i) {
          if (!call_q_phi[i]) continue;
          const auto& phi = input.insts[i];
          for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
            const uint32_t id = follow_copies(input.insts, inst_count, input.phi_args[phi.phi_off + k].val);
            if (is_full_q_leaf(id, nullptr)) continue;
            if (id < inst_count && !input.insts[id].dead &&
                input.insts[id].reg_class == REG_CLASS_VEC &&
                ((input.insts[id].width == 128u &&
                  ((vec128_wide[id] && (input.insts[id].op == OP_PHI ||
                                        input.insts[id].op == OP_SELECT ||
                                        input.insts[id].op == OP_FP_SELECT)) ||
                   (input.insts[id].op == OP_CALLEE_SAVED && input.insts[id].imm >= 8u &&
                    input.insts[id].imm <= 15u))) ||
                 (input.insts[id].width == 64u && vec128_wide[id] &&
                  is_lowered_neon_val(id)))) continue;
            if (id < inst_count && !input.insts[id].dead &&
                input.insts[id].op == OP_PHI && call_q_phi[id]) continue;
            call_q_phi[i] = 0u;
            changed = true;
            break;
          }
        }
      }
      bool res_changed = true;
      while (res_changed) {
        res_changed = false;
        for (uint32_t i = 0u; i < inst_count; ++i) {
          if (!call_q_phi[i] || has_res[i]) continue;
          const auto& phi = input.insts[i];
          for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
            const uint32_t id = follow_copies(input.insts, inst_count, input.phi_args[phi.phi_off + k].val);
            if (is_full_q_call_piece(id) || (id < inst_count && call_q_phi[id] && has_res[id])) {
              has_res[i] = 1u;
              res_changed = true;
              break;
            }
          }
        }
      }
      for (uint32_t i = 0u; i < inst_count; ++i) {
        if (!orig_q_phi[i]) continue;
        if (!call_q_phi[i] || !has_res[i]) {
          call_q_phi[i] = 0u;
          if (orig_q_phi[i] == 1u) ++res.unhandled_op_count;
        } else {
          call_q_phi[i] = 1u;
        }
      }
    } else {
      for (uint32_t i = 0u; i < inst_count; ++i) {
        if (!call_q_phi[i]) continue;
        const auto& phi = input.insts[i];
        bool has_result = false;
        for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
          const uint32_t id = follow_copies(input.insts, inst_count, input.phi_args[phi.phi_off + k].val);
          if (!is_full_q_leaf(id, &has_result)) {
            call_q_phi[i] = 0u;
            break;
          }
        }
        if (!has_result || !call_q_phi[i]) {
          call_q_phi[i] = 0u;
          ++res.unhandled_op_count;
        }
      }
    }
  }
  // #10016, test_display_post_call_scalar. Only snapshot unbound
  // lanes after return planning. A floating comparison can read
  // the same snapshot several times in C.
  if (annotate_clobber) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const auto& v = input.insts[i];
      const bool unresolved_keep_lo64 =
          v.subop == CLOBBER_KEEP_LO64 && v.reg_class == REG_CLASS_VEC &&
          v.width == 128u && v.imm >= 8u && v.imm <= 15u &&
          (!keep_lo64_resolved || !keep_lo64_resolved[i]);
      if (materialized[i] || v.dead || v.op != OP_CALL_CLOBBER ||
          (v.subop != CLOBBER_FULL && !unresolved_keep_lo64) ||
          use_counts[i] == 0u || v.src0 >= i || input.insts[v.src0].block != v.block ||
          (input.insts[v.src0].op != OP_CALL && input.insts[v.src0].op != OP_ICALL)) continue;
      if (v.reg_class == REG_CLASS_FLAGS) {
        annotate_clobber[i] = kScalarSnapshot;
        materialized[i] = 1u;
        continue;
      }
      if (v.reg_class == REG_CLASS_GP && v.width == 64u && v.imm >= 1u && v.imm <= 3u) {
        const SsaCallSite* dwr = find_call_site(input.call_abi, v.src0);
        // REG-DISPLAY-INFERRED-X1 (test_objc_dispatch_display_native):
        // the bridge guesses a scalar X0 result from caller-side writes.
        // That guess cannot rule out a live X1..X3. Capture it once as
        // unknown only when forwarded to a call. A return via MOV X0,X1
        // must still retry multi-piece planning (contradicted_guesses).
        // REG-ELF-REL32-STRINGS (hex-ida-mcp.test.mjs): ADD W1,W1,W0,SXTB
        // is not a forwarded X1. Keep the retry that recovers scan(choose(2)).
        const bool guessed_scalar = annotate_clobber[i] == kForwardedGpClobber &&
            dwr && dwr->proto_inferred && !dwr->callee_inferred &&
            !dwr->library_proto && dwr->ret_value_count == 1u &&
            dwr->abi.ret.kind == hex::decomp::ir::CallReturnKind::GPR1;
        // REG-MACHO-POST-GP (wasm-first-migration): a verified scalar
        // or void import followed by a read of X1..X3 (fixture 3357,
        // X2 after objc_retain) used an undeclared local and rejected
        // every import. Snapshot the unknown register at this call.
        // Never replace a declared result piece or an inferred return.
        using Return = hex::decomp::ir::CallReturnKind;
        const bool library_scratch = dwr && dwr->library_proto && dwr->has_arg_proto() &&
            dwr->ret_declared && !dwr->proto_inferred && !dwr->callee_inferred &&
            !dwr->partial && !dwr->abi.partial && !dwr->abi.uses_x8_sret &&
            !dwr->abi.fp_ret_mask && input.insts[v.src0].op == OP_CALL &&
            ((dwr->abi.ret.kind == Return::VOID && !dwr->abi.gp_ret_mask && !dwr->ret_value_count) ||
             (dwr->abi.ret.kind == Return::GPR1 && dwr->abi.gp_ret_mask == 1u &&
              dwr->ret_value_count == 1u && dwr->ret_value_ids[0] != i));
        if (dwr && dwr->has_proto && !guessed_scalar && !library_scratch) {
          annotate_clobber[i] = 0u;
          continue;
        }
        annotate_clobber[i] = kScalarSnapshot;
        materialized[i] = 1u;
        continue;
      }
      // REG-DISPLAY-POST-CALL-GP-SNAPSHOT (corpus 3462, 4230, 4452, 4563, 4686):
      // BL f; CMP X26,X12; CCMP; CSEL X27,X12,X27 reads X12 from operations the
      // local scan above does not list. X4..X17 never carry a C result, so one
      // named unknown taken right after the call is valid for every use.
      // REG-DISPLAY-POST-CALL-LR (test_ir_large_function_native): MOV X30,X8 in
      // one arm, BL f in the other, then a read of X30 after the join. X30 is a
      // scratch register like X4..X17 and never carries a C result either.
      if (v.reg_class == REG_CLASS_GP && v.width == 64u && ((v.imm >= 4u && v.imm <= 17u) || v.imm == 30u) &&
          !annotate_clobber[i]) {
        annotate_clobber[i] = kScalarSnapshot;
        materialized[i] = 1u;
        continue;
      }
      if (v.reg_class != REG_CLASS_VEC || v.width != 128u ||
          (!unresolved_keep_lo64 && v.imm >= 8u)) continue;
      // #10016, test_arm64_vec128_neon_movi_native (v8_keep_lo64_phi_clobbered_d0):
      // A known-prototype call that does not bind D0 as a return provably
      // clobbers V0..V7; never treat it as an unresolved post-call FP return.
      if (const SsaCallSite* dwr = find_call_site(input.call_abi, v.src0); dwr && dwr->has_proto) {
        annotate_clobber[i] = 0u;
        continue;
      }
      // #10016, test_forwarded_v0_with_hi_piece_returns_this. A separate D1
      // store from a call whose V0 reaches RET is evidence for a D0:D1 return
      // and must not be detached. Calls whose V0 does not reach RET can still
      // be annotated via __hex_unknown_post_call_* in Display mode.
      if (config.printer.ambiguous_return && v.imm > 0u && v.imm < 4u) {
        auto call_v0_reaches_ret = [&](uint32_t call_id) -> bool {
          uint32_t work[32]{};
          uint32_t seen[32]{};
          uint32_t wn = 0u, sn = 0u;
          auto push = [&](uint32_t id) {
            id = follow_copies(input.insts, inst_count, id);
            if (id >= inst_count) return;
            for (uint32_t k = 0u; k < sn; ++k) if (seen[k] == id) return;
            if (sn < 32u && wn < 32u) { seen[sn++] = id; work[wn++] = id; }
          };
          for (uint32_t b = 0u; b < input.block_count; ++b) {
            if (input.block_terms[b].op == TERM_RET) {
              if (input.block_terms[b].val != kNoVal) push(input.block_terms[b].val);
              if (input.fp_returns) input.fp_returns[b].for_each(push);
            }
            if (input.ret_gp_x1 != kNoVal) push(input.ret_gp_x1);
          }
          while (wn > 0u) {
            const uint32_t cur = work[--wn];
            const IrInst& ci = input.insts[cur];
            if (ci.dead) continue;
            if (ci.op == OP_CALL_CLOBBER && ci.src0 == call_id &&
                ci.reg_class == REG_CLASS_VEC && ci.imm == 0u) return true;
            if (ci.op == OP_PHI && input.phi_args && ci.phi_cnt > 0u &&
                ci.phi_off <= input.phi_arg_count &&
                ci.phi_cnt <= input.phi_arg_count - ci.phi_off) {
              for (uint32_t k = 0u; k < ci.phi_cnt; ++k) {
                push(input.phi_args[ci.phi_off + k].val);
              }
            }
          }
          return false;
        };
        auto block_ends_at_ret = [&](uint32_t start_blk) -> bool {
          uint32_t b = start_blk;
          for (uint32_t hops = 0u; hops < 4u && b < input.block_count; ++hops) {
            const auto& t = input.block_terms[b];
            if (t.op == TERM_RET) return true;
            if (t.op == TERM_BR && t.succ_true >= 0 &&
                static_cast<uint32_t>(t.succ_true) < input.block_count) {
              b = static_cast<uint32_t>(t.succ_true);
              continue;
            }
            break;
          }
          return false;
        };
        if (block_ends_at_ret(v.block) || call_v0_reaches_ret(v.src0)) continue;
      }
      const CType ty = resolve_inst_ctype(builder, input.insts, inst_count, i, input.types, input.call_abi, false);
      const bool scalar_fp = (ty.kind == CTYPE_FLOAT && (ty.width_bits == 32u || ty.width_bits == 64u));
      // #10016 (test_display_post_call_vec128_q): allow 128-bit V0..V7 (and
      // Display-only unresolved CLOBBER_KEEP_LO64 V8..V15) post-call snapshots.
      const bool vec_q = (ty.ptr_depth == 0u && ty.width_bits == 128u &&
                          (ty.kind == CTYPE_UINT ||
                           (ty.kind == CTYPE_CUSTOM &&
                            ty.custom_name == hex::StringView("hex_vec128_t", 12u))));
      if (!scalar_fp && !vec_q) continue;
      annotate_clobber[i] = kScalarSnapshot;
      materialized[i] = 1u;
    }
  }
  // A scalar SIMD/FP load into S/D clears the upper vector bits.
  // Do not generalize to arbitrary FP arithmetic, PHIs, or call clobbers.
  auto scalar_def_zero_ext_bits = [&](uint32_t id) -> uint8_t {
    if (id >= inst_count) return 0u;
    const IrInst& d = input.insts[id];
    if (d.dead != 0u || d.reg_class != REG_CLASS_VEC) return 0u;
    if (d.op == OP_MEM_LOAD && (d.mem_flags & IR_MEM_FP_SIMD) != 0u) {
      const uint32_t bytes = mem_bytes_of(d);
      if ((bytes != 4u && bytes != 8u) || d.width != bytes * 8u) return 0u;
      return d.width;
    }
    if (!config.display_abi_gaps || (d.width != 32u && d.width != 64u)) return 0u;
    // #10016 (Display-only): on AArch64, scalar S/D FP computations
    // architecturally zero-extend bits [32..127] / [64..127] of Vn.
    switch (d.op) {
      case OP_CONST:
      case OP_FP_ADD:
      case OP_FP_SUB:
      case OP_FP_MUL:
      case OP_FP_DIV:
      case OP_FP_NEG:
      case OP_FP_ABS:
      case OP_FP_SQRT:
      case OP_FP_MADD:
      case OP_FP_MSUB:
      case OP_FP_MIN:
      case OP_FP_MAX:
      case OP_FP_MINNM:
      case OP_FP_MAXNM:
      case OP_FP_RINT:
      case OP_FP_CVT:
      case OP_FP_SCVTF:
      case OP_FP_UCVTF:
      case OP_FP_MOV:
      case OP_FP_SELECT:
      case OP_SELECT:
      case OP_ZEXT:
        return d.width;
      default:
        return 0u;
    }
  };
  auto scalar_phi_zero_ext_bits = [&](uint32_t id) -> uint8_t {
    if (!config.display_abi_gaps || id >= inst_count || !input.phi_args) return 0u;
    const IrInst& d = input.insts[id];
    if (d.dead != 0u || d.op != OP_PHI || d.reg_class != REG_CLASS_VEC ||
        d.phi_cnt == 0u || d.phi_off > input.phi_arg_count ||
        d.phi_cnt > input.phi_arg_count - d.phi_off) return 0u;
    uint8_t common = 0u;
    for (uint32_t k = 0u; k < d.phi_cnt; ++k) {
      const uint32_t arm = follow_copies(input.insts, inst_count, input.phi_args[d.phi_off + k].val);
      const uint8_t b = scalar_def_zero_ext_bits(arm);
      if (b == 0u) return 0u;
      if (common == 0u) common = b;
      else if (common != b) return 0u;
    }
    return common;
  };
  auto scalar_load_zero_ext_bits = [&](uint32_t id) -> uint8_t {
    const uint8_t b = scalar_def_zero_ext_bits(id);
    if (b != 0u) return b;
    // #10016 (Agent I, Display-only): an OP_PHI whose every incoming arm is a
    // same-width scalar S/D zero-extending def also zero-extends Vn, unless it
    // was already upgraded to 128-bit hex_vec128_t (handled by is_display_vec128_var).
    const uint8_t pb = scalar_phi_zero_ext_bits(id);
    if (pb == 0u) return 0u;
    const CType up = upgraded_var_types_map.get(id);
    if (up.ptr_depth == 0u && up.width_bits == 128u && up.kind == CTYPE_CUSTOM &&
        up.custom_name == hex::StringView("hex_vec128_t", 12u)) return 0u;
    return pb;
  };
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.op != OP_MEM_STORE || mem_bytes_of(ins) != 16u) continue;
    if (is_elided_callee_store(ins)) continue;
    const uint32_t v = follow_copies(input.insts, inst_count, ins.src1);
    const CType v_up_ty = v < inst_count ? upgraded_var_types_map.get(v) : CType{};
    const bool is_u128_ret =
        (v < inst_count && v_up_ty.kind == CTYPE_UINT && v_up_ty.width_bits == 128u);
    const bool is_display_vec128_var =
        config.display_abi_gaps && v < inst_count &&
        (input.insts[v].op != OP_PHI || scalar_phi_zero_ext_bits(v) != 0u) &&
        v_up_ty.ptr_depth == 0u &&
        v_up_ty.kind == CTYPE_CUSTOM && v_up_ty.width_bits == 128u &&
        v_up_ty.custom_name == hex::StringView("hex_vec128_t", 12u);
    // #10016, test_call_q_phi. STR Q0 may read the full result only
    // after the definition on every incoming edge has been verified.
    const bool full_q_join = v < inst_count && call_q_phi && call_q_phi[v];
    // #10016 (test_display_post_call_vec128_q): STR Q of an explicitly
    // annotated 128-bit post-call vector snapshot is sound in Display mode.
    const bool is_post_call_q =
        config.display_abi_gaps && annotate_clobber && v < inst_count &&
        annotate_clobber[v] == kScalarSnapshot &&
        input.insts[v].op == OP_CALL_CLOBBER && input.insts[v].reg_class == REG_CLASS_VEC;
    if (v >= inst_count || (!vec128_wide[v] && !is_lowered_neon_val(v) && !is_u128_ret &&
                            !is_display_vec128_var && !full_q_join && !is_post_call_q &&
                            scalar_load_zero_ext_bits(v) == 0u)) ++res.unhandled_op_count;
    q_helpers = true;
  }
  // The only consumer has an exact 0/1 comparison plan. Do not emit its
  // otherwise materialized packed NZCV value; the ordinary RHS can still
  // inline it if lowering has to fall back.
  if (config.display_abi_gaps) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (input.insts[i].op != OP_SELECT) continue;
      const auto p = match_display_ccmp_cset(input.insts, inst_count, use_counts, i);
      if (p.flag != kNoVal) materialized[p.flag] = 0u;
    }
  }
  LoweringCtx lctx{};
  lctx.builder = &builder;
  lctx.insts = input.insts;
  lctx.inst_count = inst_count;
  lctx.phi_args = input.phi_args;
  lctx.phi_arg_count = input.phi_arg_count;
  lctx.call_args = input.call_args;
  lctx.call_arg_count = input.call_arg_count;
  lctx.select_cmps = select_cmps;
  lctx.ptr_accesses = ptr_accesses;
  lctx.magic_divs = magic_divs;
  lctx.name_table = &name_table;
  lctx.user_ctx = input.user_ctx;
  lctx.til_view = input.til_view;
  lctx.lowered_calls = lowered_calls;
  lctx.lowered_call_count = lowered_count;
  lctx.materialized = materialized;
  lctx.types = effective_types;
  lctx.call_abi = input.call_abi;
  lctx.partial_call_count = &res.partial_call_count;
  lctx.guessed_call_count = &res.guessed_call_count;
  lctx.uncertain_call_pc = &res.uncertain_call_pc;
  res.ambiguous_return = config.printer.ambiguous_return;
  lctx.value_uses = use_counts;
  lctx.display_abi_gaps = config.display_abi_gaps;
  lctx.sole_renderer = config.sole_renderer && config.display_abi_gaps;
  // #10212 (test_objc_dispatch_display_native): on the generic v16@0:8
  // path a discarded read can be the only use of X0. For a leaf with
  // just the receiver live, expose both proven parameters. Cast each use
  // back to its machine type so self[1] still reads at byte offset eight.
  if (config.display_abi_gaps && config.fold_global_addresses && !config.objc_c_syntax &&
      input.user_ctx && (input.user_ctx->flags & HEX_USER_CTX_FLAG_OBJC_VOID_RECEIVER) &&
      user_declares_void_return(input.user_ctx) && !input.user_ctx->objc_c_syntax &&
      !input.user_ctx->has_cxx_this_class() && !input.user_ctx->has_func_name() &&
      !input.user_ctx->var_type_count && !name_table.til_name_count && !naming_cfg.is_swift_abi &&
      name_table.param_count == 1u && (!input.call_abi || !input.call_abi->count) &&
      !objc_method_selector(method).empty() && method.find(':') == hex::StringView::npos) {
    bool discarded_read = false;
    for (uint32_t i = 0; i < inst_count && !discarded_read; ++i) {
      const auto& ins = input.insts[i];
      discarded_read = !ins.dead && ins.op == OP_MEM_LOAD && !use_counts[i] &&
                       (ins.call_arg_flags & IR_MEM_DISPLAY_EVAL);
    }
    for (uint32_t v = 0; discarded_read && v < name_table.var_count; ++v) {
      auto& param = name_table.vars[v];
      // #10212 (void_aliases): a1, v1 and v2 can all be renamed to
      // "while". Keep the local-only exclusions, but an X0 rename or
      // resolved collision stays valid regardless of how many locals share it.
      if (param.kind != IR_VAR_PARAM || param.slot != kSlotX0 || param.inst_idx >= inst_count ||
          (name_table.user_rename_count != 0u) != (param.renamed_by_user != 0u) ||
          (name_table.collision_count != 0u) != (param.collision_resolved != 0u)) continue;
      char selector[kIrNameCap];
      const auto len = resolve_void_imp_names(name_table, param, *input.user_ctx, selector);
      if (len) {
        lctx.void_receiver = param.inst_idx;
        lctx.void_selector = builder.clone_str(hex::StringView(selector, len));
        break;
      }
    }
  }
  // `dead` is not consulted: an FPCR write is an effect, and an extra match only
  // selects the more exact name.
  for (uint32_t i = 0u; config.display_abi_gaps && i < inst_count; ++i)
    lctx.writes_fpcr |= input.insts[i].op == OP_SYS_INTRINSIC &&
                        input.insts[i].subop == IR_SYS_MSR && input.insts[i].imm == kSysRegFpcr;
  lctx.swift_abi = naming_cfg.is_swift_abi;
  lctx.annotate_clobber = annotate_clobber;
  lctx.annotated_arg_count = &res.annotated_arg_count;
  lctx.unhandled_op_count = &res.unhandled_op_count;
  lctx.annotated_op_count = &res.annotated_op_count;
  lctx.undeclared_ref_count = &res.undeclared_ref_count;
  lctx.unknown_arg_count = &res.unknown_arg_count;
  uint32_t self_arity = kNoVal;
  uint8_t self_fp_widths[8] = {};
  uint32_t self_call_cap = 0u;
  bool recursive_entry = false;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    if (!input.insts[i].dead &&
        (input.insts[i].op == OP_CALL || (input.insts[i].op == OP_TAILCALL && input.insts[i].subop == 0u))) {
      ++self_call_cap;
      recursive_entry |= input.code_end > input.code_begin && input.insts[i].imm == input.code_begin;
    }
  }
  LoweringCtx::SelfCallRecord* self_calls =
      self_call_cap > 0u ? scratch_arena.alloc<LoweringCtx::SelfCallRecord>(self_call_cap) : nullptr;
  if (self_call_cap > 0u && !self_calls) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  uint32_t self_call_count = 0u;
  lctx.self_calls = self_calls;
  lctx.self_call_count = &self_call_count;
  lctx.self_call_cap = self_call_cap;
  lctx.self_fp_widths = self_fp_widths;
  lctx.self_addr = input.code_begin;
  lctx.self_addr_known = input.code_end > input.code_begin;
  lctx.self_ret_type = config.ret_type;
  lctx.self_arity = &self_arity;
  bool uses_arm64_fp_to_int = false;
  bool uses_arm64_fp_minmax = false;
  bool uses_arm64_svc = false;
  lctx.uses_arm64_fp_to_int = &uses_arm64_fp_to_int;
  bool uses_math_header = false;
  lctx.uses_math_header = &uses_math_header;
  lctx.uses_arm64_fp_minmax = &uses_arm64_fp_minmax;
  lctx.uses_arm64_svc = &uses_arm64_svc;
  uint32_t neon_helper_mask = 0u;
  lctx.neon_helper_mask = &neon_helper_mask;
  lctx.vector_memory = q_helpers || neon_values;
  lctx.entry_sp_id = entry_sp_id;
  lctx.frame_size = frame_size;
  lctx.private_stack_bytes = private_stack_bytes;
  lctx.has_pass_entry_vectors = has_pass_entry_vectors;
  lctx.bridge_vec_clobber = bridge_vec_clobber;
  lctx.caller_stack_in_sp = caller_stack_in_sp;
  lctx.stack_receiver = saved_receiver;
  const bool resume_frame = !config.display_abi_gaps && input.call_abi && frame_size &&
      input.call_abi->resume_bytes == frame_size && !private_stack_bytes &&
      (!recursive_entry || (input.call_abi->resume_x8_general && input.call_abi->resume_no_caller_stack));
  if (config.printer.joined_d_count == 4u && (!resume_frame || d4_site == kNoVal)) {
    ++res.unhandled_op_count;
    return res;
  }
  if (resume_frame) {
    lctx.resume_sites = builder.alloc_zero<CResumeSite>(input.call_abi->count);
    if (!lctx.resume_sites) { res.arena_oom = true; return res; }
    if (d4_site != kNoVal) {
      auto& step = lctx.resume_sites[d4_site];
      step.saved_d = builder.alloc_zero<const CExpr*>(4u);
      if (!step.saved_d) { res.arena_oom = true; return res; }
      for (uint32_t j = 0u; j < 4u; ++j) {
        const auto& ins = input.insts[d4_ids[j]];
        step.saved_d[j] = lctx.make_var_for_inst(d4_ids[j], ins.pc, ins.block);
      }
    }
  }
  uint8_t* callee_in_used = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, kSlotV0 + 32u);
  CType* callee_in_types = hex::arena_alloc_zeroed<CType>(scratch_arena, kSlotV0 + 32u);
  uint8_t* callee_saved_local_used = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, kSlotV0 + 32u);
  if (!callee_in_used || !callee_in_types || !callee_saved_local_used) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  // #10016 (R15 Role P, Cluster S2): Verify that every unsaved callee-saved GP
  // register (x19..x28 not in mirrored_gp) is preserved across every call site
  // (either untouched in gp[r] or held verbatim in another callee-saved gp[19..28]).
  // This ordinary AAPCS64 path rejects Swift x21 mutation. Publishing a
  // new error (2962) requires the separate resume_outgoing_error proof.
  bool unsaved_callee_gp_preserved = false;
  if (stack_arg_candidates && mirrored_gp != 0u && input.call_snaps && input.call_snap_count > 0u) {
    unsaved_callee_gp_preserved = true;
    auto is_entry_cs = [&](uint32_t vid, uint32_t r) -> bool {
      if (vid == kNoVal || vid >= inst_count) return false;
      const uint32_t root = follow_copies(input.insts, inst_count, vid);
      return root < inst_count && input.insts[root].op == OP_CALLEE_SAVED &&
             input.insts[root].slot == kSlotX0 + r;
    };
    for (uint32_t c = 0u; c < input.call_snap_count && unsaved_callee_gp_preserved; ++c) {
      const SsaCallRegSnapshot& sn = input.call_snaps[c];
      for (uint32_t r = 19u; r <= 28u; ++r) {
        if ((mirrored_gp & (1u << r)) != 0u) continue;
        if (sn.gp[r] == kNoVal) continue;
        if (is_entry_cs(sn.gp[r], r)) continue;
        bool saved_in_reg = false;
        for (uint32_t s = 19u; s <= 28u; ++s) {
          if (is_entry_cs(sn.gp[s], r)) {
            saved_in_reg = true;
            break;
          }
        }
        if (!saved_in_reg) {
          unsaved_callee_gp_preserved = false;
          break;
        }
      }
    }
  }
  auto is_pure_reg_read_callee_gp = [&](uint32_t cs_idx) -> bool {
    if (!unsaved_callee_gp_preserved) return false;
    const IrInst& cs = input.insts[cs_idx];
    if (cs.slot < kSlotX0 + 19u || cs.slot > kSlotX0 + 28u) return false;
    // Reject if any live or dead memory store / atomic stores a value derived from cs_idx.
    for (uint32_t u = 0u; u < inst_count; ++u) {
      const IrInst& ui = input.insts[u];
      if (ui.op != OP_MEM_STORE && !ir_op_is_atomic(ui.op)) continue;
      const uint32_t val = follow_copies(input.insts, inst_count, ui.src1);
      if (val == cs_idx) return false;
      if (val < inst_count && input.insts[val].op == OP_PHI &&
          input.insts[val].phi_off + input.insts[val].phi_cnt <= input.phi_arg_count && input.phi_args) {
        for (uint32_t p = 0u; p < input.insts[val].phi_cnt; ++p) {
          if (follow_copies(input.insts, inst_count, input.phi_args[input.insts[val].phi_off + p].val) == cs_idx)
            return false;
        }
      }
    }
    return true;
  };
  // Precompute consistent inferred type per non-spill callee-saved GP slot before lowering.
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead || ins.op != OP_CALLEE_SAVED || ins.slot >= kSlotV0 + 32u) continue;
    if (callee_saved_spill_only && callee_saved_spill_only[i] != 0u) continue;
    // PR #10016 / PRRT_kwDOTzQT387DPDPT, cubic_p1_spill_preserved.
    // A saved X19 at SP+8 is not a ninth incoming C argument. Copying
    // in_x19 would substitute unrelated caller stack bytes for X19.
    // A checked guard can require a mirror without any unresolved
    // argument store. Pass the real saved GP values privately in that
    // case and for complete saves disjoint from all other stores.
    // #10016 / 4932422433, test_private_gp_save_area. Recursive C
    // calls append saved inputs. The public stack entry instead reads
    // physical registers. Reject the incompatible binding before printing.
    // #10016, test_guard_before_frame_escape (1204). Preserve both
    // original values in the C frame after copying back the prefix.
    // The second BL can observe them through a local pointer.
    const bool frame_input =
        (frame_gp_mask && ((ins.slot >= kSlotX0 + 19u && ins.slot <= kSlotX0 + 30u) ||
                           (ins.slot >= kSlotV0 + 8u && ins.slot <= kSlotV0 + 15u))) ||
        (guard_prefix && (ins.slot == kSlotX0 + 29u || ins.slot == kSlotX0 + 30u));
    const bool saved_gp = ins.slot >= kSlotX0 + 19u && ins.slot <= kSlotX0 + 28u &&
        (!stack_arg_candidates || ((indirect_targets | mirrored_gp) & (1u << (ins.slot - kSlotX0))) ||
         is_pure_reg_read_callee_gp(i));
    if (recursive_entry || (!frame_input && !saved_gp))
      lctx.private_stack_bytes = 0u;
    if (reg_slot_is_vec(ins.slot)) continue;
    const CType raw_ct = resolve_inst_ctype(builder, input.insts, inst_count, i, input.types, input.call_abi, false);
    if (!raw_ct.is_known()) continue;
    // Guard PR2-CALLEE-WIDTH (PR #10061 Devin review):
    // Callee-saved GP registers enter with full 64-bit values. Never narrow an
    // integer `in_xN` declaration below 64 bits (only preserve pointers or 64-bit types).
    // Failing input: `strb w19, [x0]; mov x0, x19; ret` with x19=0x1234 -> expected 0x1234.
    const CType ct = (raw_ct.ptr_depth > 0u || raw_ct.kind == CTYPE_PTR || raw_ct.width_bits == 64u)
                         ? raw_ct
                         : CType::u(64u);
    if (!callee_in_types[ins.slot].is_known()) {
      callee_in_types[ins.slot] = ct;
    } else if (!callee_in_types[ins.slot].equals(ct)) {
      callee_in_types[ins.slot] = CType::u(64u);
    }
  }
  lctx.callee_in_used = callee_in_used;
  lctx.callee_in_types = callee_in_types;
  lctx.callee_saved_spill_only = callee_saved_spill_only;
  if (config.display_abi_gaps) {
    uint8_t* save_only = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, inst_alloc_n);
    uint32_t* saves = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_alloc_n);
    if (!save_only || !saves) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ins = input.insts[i];
      if (ins.dead || ins.op != OP_MEM_STORE || mem_bytes_of(ins) != 8u) continue;
      const uint32_t v = follow_copies(input.insts, inst_count, ins.src1);
      const uint32_t a = follow_copies(input.insts, inst_count, ins.src0);
      if (v < inst_count && input.insts[v].op == OP_CALLEE_SAVED && a < inst_count && has_sp_off[a] && sp_off[a] <= -8)
        ++saves[v];
    }
    // use_counts covers operands, PHIs, call bindings and terminators, so an
    // equal count leaves no other reader of the entry value.
    for (uint32_t i = 0u; i < inst_count; ++i) save_only[i] = saves[i] != 0u && saves[i] == use_counts[i];
    lctx.entry_save_only = save_only;
  }
  lctx.callee_saved_local_used = callee_saved_local_used;
  lctx.objc_c_syntax = config.objc_c_syntax || (input.user_ctx && input.user_ctx->objc_c_syntax);
  lctx.emit_stdint_header = config.printer.emit_stdint_header;
  lctx.promote_sp = promote_sp;
  lctx.upgraded_var_types = upgraded_var_types;
  lctx.llsc_role = llsc_role;
  lctx.vec128_wide = vec128_wide;
  lctx.keep_lo64_resolved = keep_lo64_resolved;
  lctx.call_ret_plans = call_ret_plans;
  lctx.has_sp_off = has_sp_off;
  lctx.sp_off = sp_off;
  lctx.stack_slots = stack_slots;
  lctx.stack_slot_count = stack_slot_count;
  using LocalRef = LoweringCtx::LocalRef;
  auto* local_refs = hex::arena_alloc_zeroed<LocalRef>(scratch_arena, inst_count > 0u ? inst_count : 1u);
  if (!local_refs) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  lctx.local_refs = local_refs;

  StructurerBlock* sblocks = hex::arena_alloc_zeroed<StructurerBlock>(scratch_arena, input.block_count);
  // #10016, idx 3253, test_recursive_void_gp_use: BL self; B external
  // consumes X0 after a void call. Preserve the call once, then label its
  // unknown register state. Assigning a void expression produces invalid C.
  auto void_call_gp_use = [&](uint32_t id) {
    const IrInst& call = input.insts[id];
    if (call.op != OP_CALL || call.reg_class != REG_CLASS_GP || !materialized[id] || !use_counts[id])
      return false;
    if (lctx.self_addr_known && call.imm == lctx.self_addr) return function_returns_void(input, config);
    // REG-MACHO-IMPORT-RETURN (test_verified_macho_imports): BL
    // _objc_release; B _objc_autoreleaseReturnValue reads unknown X0.
    // Keep the side effect and never assign the void call to a temporary.
    const auto* site = find_call_site(input.call_abi, id);
    return verified_void_library_call(site);
  };
  uint32_t* blk_stmt_counts = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, input.block_count);
  if (!sblocks || !blk_stmt_counts) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  // REG-SAVED-ALLOCATOR-TEMP (test_saved_allocator_exit). In he-162-O2
  // malloc feeds CBZ X0, sprintf's fixed destination and RET via X20.
  // Check against the complete materialization use count above. Never
  // retype a word test, pointer arithmetic, a PHI or an anonymous argument.
  const auto forwarded_allocator_temp = [&](uint32_t id, const SsaCallSite& origin, const CExpr& call) {
    const auto ptr = CType::ptr_to(CType::void_t());
    if (!config.ret_type.equals(ptr) || !call.call_sig->ret_type.equals(ptr) ||
        (call.text != "malloc" && call.text != "calloc" && call.text != "aligned_alloc") ||
        origin.abi.variant != hex::abi::Arm64AbiVariant::AAPCS64 || origin.partial || origin.abi.partial ||
        origin.call_inst_id != id || origin.target != input.insts[id].imm ||
        library_signature(origin, call.text, call.arg_count, ptr) != call.call_sig ||
        !input.call_abi || input.call_abi->count > 32u || input.block_count > 64u ||
        (effective_types && effective_types->source_of(id) > TypeSource::INFERRED) ||
        !upgraded_var_types_map.get(id).equals(CType::u(64u)) || input.insts[id].width != 64u ||
        input.insts[id].reg_class != REG_CLASS_GP) return false;
    uint32_t allowed = 0u;
    bool returned = false;
    for (uint32_t b = 0u; b < input.block_count; ++b) {
      const auto& t = input.block_terms[b];
      if (t.val != id) continue;
      if (t.op == TERM_RET) returned = true;
      else if (t.op != TERM_COND_ZERO || t.width != 64u) return false;
      ++allowed;
    }
    if (!returned) return false;
    for (uint32_t j = 0u; j < input.call_abi->count; ++j) {
      const auto& site = input.call_abi->sites[j];
      const uint32_t k = site.call_inst_id;
      if (k <= id || k >= inst_count || input.insts[k].dead || input.insts[k].op != OP_CALL ||
          site.arg_count > hex::abi::kMaxClassifierArgs || !site.has_arg_proto() ||
          !site.library_proto || site.target != input.insts[k].imm || site.abi.call_target != site.target ||
          site.abi.variant != origin.abi.variant || find_call_site(input.call_abi, k) != &site) continue;
      const auto* sym = name_table.find_call_by_inst(k);
      if (!sym || !sym->exact_identifier) continue;
      const auto* sig = library_signature(site, {sym->name, sym->name_len}, site.arg_count, CType::u(64u));
      if (!sig) continue;
      for (uint32_t a = 0u; a < sig->param_count; ++a) {
        const auto& binding = site.abi.args[a];
        if (site.arg_value_ids[a] == id && sig->param_types[a].ptr_depth == 1u &&
            binding.kind == hex::decomp::ir::CallArgBindingKind::REG && binding.reg_count == 1u &&
            binding.regs[0].bank == hex::abi::RegBank::GP && site.arg_piece_value_ids[a][0] == id)
          ++allowed;
      }
    }
    return allowed == use_counts[id];
  };

  // Count upper bound of statements per block and extra atomic temps.
  uint32_t extra_atomic_cap = 0u;
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    if (is_elided_callee_store(ins) || elided_spill_inst[i] != 0u) continue;
    if (llsc_role[i] == kLlscLoad) {
      blk_stmt_counts[ins.block] += 2u;
      ++extra_atomic_cap;
    } else if (ins.op == OP_ATOMIC_RMW) {
      blk_stmt_counts[ins.block] += 5u;
      if (LoweringCtx::is_atomic_rmw_minmax(ins.subop)) extra_atomic_cap += 4u;
    } else if (ins.op == OP_ATOMIC_CAS) {
      blk_stmt_counts[ins.block] += 3u;
      extra_atomic_cap += 1u;
    } else if ((ins.op == OP_CALL || ins.op == OP_ICALL) &&
               call_ret_plans->get(i).kind != kRetPlanNone &&
               call_ret_plans->get(i).kind != kRetPlanSingleFp &&
               call_ret_plans->get(i).kind != kRetPlanVec128) {
      blk_stmt_counts[ins.block] += 1u + static_cast<uint32_t>(call_ret_plans->get(i).piece_count);
    } else if (void_call_gp_use(i)) {
      blk_stmt_counts[ins.block] += 2u;
    } else {
      ++blk_stmt_counts[ins.block];
    }
  }
  const bool ret_is_void_for_cnt = function_returns_void(input, config);
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    if (input.fp_returns && input.fp_returns[b].count)
      blk_stmt_counts[b] += input.hfa_count ? input.hfa_count : 1u;
    if (gp2_ret && input.block_terms[b].op == TERM_RET)
      blk_stmt_counts[b] += 2u;
    if ((input.block_terms[b].op == TERM_TRAP && input.block_terms[b].val == kNoVal) ||
        (input.block_terms[b].op == TERM_NONE && !ret_is_void_for_cnt)) {
      ++blk_stmt_counts[b];
    }
  }
  CDecl* extra_atomic_decls = (extra_atomic_cap > 0u)
                                  ? builder.alloc_zero<CDecl>(extra_atomic_cap)
                                  : nullptr;
  uint32_t extra_atomic_count = 0u;
  if (extra_atomic_cap > 0u && !extra_atomic_decls) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  CDecl* extra_call_ret_decls = (extra_call_ret_cap > 0u)
                                    ? builder.alloc_zero<CDecl>(extra_call_ret_cap)
                                    : nullptr;
  uint32_t extra_call_ret_count = 0u;
  if (extra_call_ret_cap > 0u && !extra_call_ret_decls) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }
  if (input.hfa_count) {
    extra_call_ret_decls[extra_call_ret_count++] =
        builder.make_decl(hfa_name, hfa_type, nullptr, {}, 0u, input.entry_block, false);
  }
  if (gp2_ret) {
    extra_call_ret_decls[extra_call_ret_count++] =
        builder.make_decl(gp2_name, gp2_type, nullptr, {}, 0u, input.entry_block, false);
  }

  bool jumpout_used = false;
  CStmt*** blk_stmts = hex::arena_alloc_zeroed<CStmt**>(scratch_arena, input.block_count);
  uint32_t* blk_stmt_written = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, input.block_count);
  if (!blk_stmts || !blk_stmt_written) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  for (uint32_t b = 0u; b < input.block_count; ++b) {
    sblocks[b].id = b;
    sblocks[b].addr = input.block_addrs ? input.block_addrs[b] : 0ULL;
    sblocks[b].term_addr = input.block_terms[b].pc;
    if (blk_stmt_counts[b] > 0u) {
      blk_stmts[b] = hex::arena_alloc_zeroed<CStmt*>(scratch_arena, blk_stmt_counts[b] + 2u);
      if (!blk_stmts[b]) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
    }
  }

  const bool multi_step_frame = frame_steps && frame_gp_mask && lctx.private_stack_bytes;
  // D8-R1-005 (test_ir_c_validate_native): a function named __at_ptr_3
  // must not be hidden by an RMW temporary. Apply the same suffix search
  // to every min/max and CAS name, and reject an exhausted name space.
  auto atomic_temp_name = [&](const char* prefix, uint32_t id, char (&buf)[32], uint32_t& n) {
    auto decimal = [&](uint32_t v) {
      char digits[10];
      uint32_t count = 0u;
      do { digits[count++] = static_cast<char>('0' + v % 10u); v /= 10u; } while (v);
      while (count) buf[n++] = digits[--count];
    };
    n = 0u;
    while (prefix[n]) {
      if (n >= 17u) return false;  // 10 id digits, '_', 3 suffix digits, NUL
      buf[n] = prefix[n];
      ++n;
    }
    decimal(id);
    const uint32_t base = n;
    for (uint32_t suffix = 0u; suffix < 1000u; ++suffix) {
      n = base;
      if (suffix) {
        buf[n++] = '_';
        decimal(suffix);
      }
      buf[n] = '\0';
      if (!name_table_has_name(&name_table, buf, n)) return true;
    }
    return false;
  };
  const bool epilogue_frame = frame_epilogue && frame_gp_mask && lctx.private_stack_bytes && !multi_step_frame;
  const bool use_gp2_return = leaf_gp2_ret || (gp2_ret && epilogue_frame);
  const bool terminal_frame = frame_gp_mask && lctx.private_stack_bytes && !multi_step_frame && !epilogue_frame;
  const bool entry_frame = resume_frame || terminal_frame || multi_step_frame || epilogue_frame || (guard_prefix && lctx.private_stack_bytes);
  for (uint32_t i = 0u; i < inst_count; ++i) {
    const IrInst& ins = input.insts[i];
    if (ins.dead != 0u || ins.block >= input.block_count) continue;
    // The shim executes the proven epilogue after the actual BL.
    if (terminal_frame && (i == frame_result_load || i == frame_tail || i == frame_mask_bool || i == frame_mask_trunc)) continue;
    const uint32_t b = ins.block;
    if (sblocks[b].addr == 0ULL && ins.pc != 0ULL) {
      sblocks[b].addr = ins.pc;
    }

    CStmt* stmt = nullptr;
    if (is_elided_callee_store(ins) || elided_spill_inst[i] != 0u) continue;
    if (ins.op == OP_EXCLUSIVE_CLEAR && llsc_drop_clrex) {
      const uint32_t monitor = follow_copies(input.insts, inst_count, ins.mem_token);
      if (monitor < inst_count && llsc_role[monitor] != kLlscNone) continue;
    }
    if (llsc_role[i] == kLlscLoad) {
      char nb[32];
      const uint32_t n = format_llsc_old_name(&name_table, i, nb, sizeof(nb));
      const hex::StringView nm = builder.clone_str(hex::StringView(nb, n));
      const CType old_ty = ctype_for_mem_bytes(ins.mem_bytes, false, false);
      extra_atomic_decls[extra_atomic_count++] = builder.make_decl(nm, old_ty, nullptr, {}, ins.pc, b, false);
      CExpr* load = lctx.build_atomic_access(i, 0u);
      blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
          builder.make_var(nm, old_ty, ins.pc, b), load, CASSIGN_EQ, ins.pc, b);
      if (use_counts[i] != 0u) {
        stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b),
            builder.make_var(nm, old_ty, ins.pc, b), CASSIGN_EQ, ins.pc, b);
      }
    } else if (ins.op == OP_EXCLUSIVE_CLEAR) {
      // CLREX is an observable monitor effect, not a NOP or a portable C
      // fence. Keep it explicit in diagnostic text and reject executable C.
      lctx.count_named_unmodeled(kNoteExclusive);
      CExpr* args[2] = {
          builder.make_const_int(ins.imm, CType::u(32u), false, false, ins.pc, b),
          builder.make_const_int(i, CType::u(32u), false, false, ins.pc, b)};
      CExpr* expr = builder.make_call(hex::StringView("__hex_clrex", 11u),
                                     args, config.display_abi_gaps ? 0u : 2u, CType::void_t(), ins.pc, b);
      stmt = builder.make_expr_stmt(expr, ins.pc, b);
    } else if (!use_counts[i] && (detail::neon_fp_effect(ins) ||
               (!config.printer.ambiguous_return &&
                detail::ordered_fp_effect(ins, config.printer.reduction_display_width)))) {
      // REG-DECLARED-FP-EFFECTS (test_fp_reduction_views). Evaluate an
      // unused FDIV at its original block, even on a branch returning X0.
      materialized[i] = 0u;
      CExpr* effect = lctx.build_inst_rhs(i, 0u);
      // #10308 (test_fp_reduction_views): the lane helpers are joined
      // by bitwise OR. Discard that packed result explicitly.
      if (ins.op == OP_NEON_INTRINSIC && ins.subop == IR_NEON_FP_UNOP)
        effect = builder.make_cast(CType::void_t(), effect, ins.pc, b);
      stmt = builder.make_expr_stmt(effect, ins.pc, b);
    } else if (ins.op == OP_MEM_LOAD && (ins.call_arg_flags & IR_MEM_DISPLAY_EVAL) &&
               !use_counts[i]) {
      // #10212 (test_objc_dispatch_display_native): LDR X0,[X0,#8]; RET
      // still reads memory in a void method. A consumed load already
      // belongs to its user or materialized assignment, so emit it once.
      materialized[i] = 0u;
      stmt = builder.make_expr_stmt(lctx.build_inst_rhs(i, 0u), ins.pc, b);
    } else if (ins.op == OP_ATOMIC_STORE || ins.op == OP_ATOMIC_LOAD) {
      // Emit the transaction exactly once even when its result is discarded.
      // A pair's unused second value has no additional side effect.
      if (ins.op == OP_ATOMIC_LOAD && ins.imm != 0ULL && use_counts[i] == 0u) continue;
      CExpr* expr = lctx.build_atomic_access(i, 0u);
      if (materialized[i] != 0u && use_counts[i] != 0u) {
        stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), expr, CASSIGN_EQ, ins.pc, b);
      } else {
        // If a value-producing atom could not be materialized, its use
        // would inline and re-execute the access. Reject that output.
        if (ir_op_produces_value(ins) && use_counts[i] != 0u) ++res.unhandled_op_count;
        stmt = builder.make_expr_stmt(expr, ins.pc, b);
      }
    } else if (ins.op == OP_ATOMIC_RMW) {
      if (LoweringCtx::is_atomic_rmw_minmax(ins.subop)) {
        const uint8_t bytes = ins.mem_bytes
                                  ? ins.mem_bytes
                                  : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
        const CType elem_ty = ctype_for_mem_bytes(bytes, false, false);
        const bool is_signed = (ins.subop == ATOMIC_LDSMAX || ins.subop == ATOMIC_LDSMIN);
        const bool is_max = (ins.subop == ATOMIC_LDSMAX || ins.subop == ATOMIC_LDUMAX);
        const CType cmp_ty = ctype_for_mem_bytes(bytes, is_signed, false);
        const CType ptr_ty = CType::ptr_to(elem_ty);

        auto mk_temp = [&](const char* prefix, CType ty) -> hex::StringView {
          char nb[32];
          uint32_t n = 0u;
          if (!atomic_temp_name(prefix, i, nb, n)) ++res.unhandled_op_count;
          hex::StringView sv = builder.clone_str(hex::StringView(nb, n));
          if (extra_atomic_decls && extra_atomic_count < extra_atomic_cap) {
            extra_atomic_decls[extra_atomic_count++] = builder.make_decl(sv, ty, nullptr, {}, ins.pc, b, false);
          }
          return sv;
        };

        const hex::StringView ptr_nm = mk_temp("__at_ptr_", ptr_ty);
        const hex::StringView rhs_nm = mk_temp("__at_rhs_", elem_ty);
        const hex::StringView old_nm = mk_temp("__at_old_", elem_ty);
        const hex::StringView new_nm = mk_temp("__at_new_", elem_ty);

        CExpr* ptr_val = lctx.build_atomic_ptr_expr(i, ins.src0, elem_ty, ins.pc, b, 0u);
        CExpr* rhs_val = builder.make_cast(elem_ty, lctx.build_val_expr(ins.src1, 0u), ins.pc, b);
        blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
            builder.make_var(ptr_nm, ptr_ty, ins.pc, b), ptr_val, CASSIGN_EQ, ins.pc, b);
        blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
            builder.make_var(rhs_nm, elem_ty, ins.pc, b), rhs_val, CASSIGN_EQ, ins.pc, b);

        CExpr* load_args[2] = {
            builder.make_var(ptr_nm, ptr_ty, ins.pc, b),
            builder.make_var(hex::StringView("__ATOMIC_RELAXED", 16u), CType::u(32u), ins.pc, b)};
        CExpr* init_old = builder.make_call(hex::StringView("__atomic_load_n", 15u), load_args, 2u, elem_ty, ins.pc, b);
        blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
            builder.make_var(old_nm, elem_ty, ins.pc, b), init_old, CASSIGN_EQ, ins.pc, b);

        CExpr* old_cmp = builder.make_var(old_nm, elem_ty, ins.pc, b);
        CExpr* rhs_cmp = builder.make_var(rhs_nm, elem_ty, ins.pc, b);
        if (is_signed) {
          old_cmp = builder.make_cast(cmp_ty, old_cmp, ins.pc, b);
          rhs_cmp = builder.make_cast(cmp_ty, rhs_cmp, ins.pc, b);
        }
        CExpr* cmp_e = builder.make_compare(is_max ? CCMP_GT : CCMP_LT, old_cmp, rhs_cmp, ins.pc, b);
        CExpr* sel_e = builder.make_ternary(
            cmp_e, builder.make_var(old_nm, elem_ty, ins.pc, b),
            builder.make_var(rhs_nm, elem_ty, ins.pc, b), elem_ty, ins.pc, b);
        CStmt* loop_body = builder.make_assign(
            builder.make_var(new_nm, elem_ty, ins.pc, b), sel_e, CASSIGN_EQ, ins.pc, b);

        CExpr* cas_args[6] = {
            builder.make_var(ptr_nm, ptr_ty, ins.pc, b),
            builder.make_addr_of(builder.make_var(old_nm, elem_ty, ins.pc, b), ins.pc, b),
            builder.make_var(new_nm, elem_ty, ins.pc, b),
            builder.make_const_int(1ULL, CType::i(32u), true, false, ins.pc, b),
            builder.make_var(LoweringCtx::atomic_mem_order_name(ins.mem_flags), CType::u(32u), ins.pc, b),
            builder.make_var(hex::StringView("__ATOMIC_RELAXED", 16u), CType::u(32u), ins.pc, b)};
        CExpr* cas_call = builder.make_call(
            hex::StringView("__atomic_compare_exchange_n", 27u), cas_args, 6u, CType::bool_t(), ins.pc, b);
        CExpr* loop_cond = builder.make_unary(CUN_LOG_NOT, cas_call, CType::bool_t(), ins.pc, b);
        blk_stmts[b][blk_stmt_written[b]++] = builder.make_do_while(loop_body, loop_cond, ins.pc, b);

        if (materialized[i] != 0u && use_counts[i] != 0u) {
          stmt = builder.make_assign(
              lctx.make_var_for_inst(i, ins.pc, b),
              builder.make_var(old_nm, elem_ty, ins.pc, b), CASSIGN_EQ, ins.pc, b);
        }
      } else {
        CExpr* expr = lctx.build_atomic_rmw_expr(i, 0u);
        if (materialized[i] != 0u && use_counts[i] != 0u) {
          stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), expr, CASSIGN_EQ, ins.pc, b);
        } else {
          if (use_counts[i] != 0u) ++res.unhandled_op_count;
          stmt = builder.make_expr_stmt(expr, ins.pc, b);
        }
      }
    } else if (ins.op == OP_ATOMIC_CAS) {
      uint8_t bytes = 0u;
      bool cas_sound =
          LoweringCtx::atomic_cas_sound_for_c(input.insts, inst_count, i, &bytes) &&
          extra_atomic_decls != nullptr && extra_atomic_count < extra_atomic_cap &&
          (use_counts[i] == 0u || materialized[i] != 0u);
      char nb[32];
      uint32_t n = 0u;
      if (cas_sound) cas_sound = atomic_temp_name("__cas_exp_", i, nb, n);
      if (!cas_sound) {
        CExpr* diag = lctx.build_atomic_diag_expr(i, 0u);
        if (materialized[i] != 0u && use_counts[i] != 0u) {
          stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), diag, CASSIGN_EQ, ins.pc, b);
        } else {
          stmt = builder.make_expr_stmt(diag, ins.pc, b);
        }
      } else {
        const CType elem_ty = ctype_for_mem_bytes(bytes, false, false);
        const hex::StringView exp_nm = builder.clone_str(hex::StringView(nb, n));
        extra_atomic_decls[extra_atomic_count++] = builder.make_decl(exp_nm, elem_ty, nullptr, {}, ins.pc, b, false);

        CExpr* ptr = lctx.build_atomic_ptr_expr(i, ins.src0, elem_ty, ins.pc, b, 0u);
        CExpr* cmp_val = builder.make_cast(elem_ty, lctx.build_val_expr(ins.src1, 0u), ins.pc, b);
        CExpr* new_val = builder.make_cast(elem_ty, lctx.build_val_expr(ins.src2, 0u), ins.pc, b);

        blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
            builder.make_var(exp_nm, elem_ty, ins.pc, b), cmp_val, CASSIGN_EQ, ins.pc, b);

        CExpr* cas_args[6] = {
            ptr,
            builder.make_addr_of(builder.make_var(exp_nm, elem_ty, ins.pc, b), ins.pc, b),
            new_val,
            builder.make_const_int(0ULL, CType::i(32u), true, false, ins.pc, b),
            builder.make_var(LoweringCtx::atomic_mem_order_name(ins.mem_flags), CType::u(32u), ins.pc, b),
            builder.make_var(LoweringCtx::atomic_cas_fail_order_name(ins.mem_flags), CType::u(32u), ins.pc, b)};
        CExpr* cas_call = builder.make_call(
            hex::StringView("__atomic_compare_exchange_n", 27u), cas_args, 6u, CType::bool_t(), ins.pc, b);

        if (materialized[i] != 0u && use_counts[i] != 0u) {
          blk_stmts[b][blk_stmt_written[b]++] = builder.make_expr_stmt(cas_call, ins.pc, b);
          stmt = builder.make_assign(
              lctx.make_var_for_inst(i, ins.pc, b),
              builder.make_var(exp_nm, elem_ty, ins.pc, b), CASSIGN_EQ, ins.pc, b);
        } else {
          stmt = builder.make_expr_stmt(cas_call, ins.pc, b);
        }
      }
    } else if (ins.op == OP_MEM_STORE && mem_bytes_of(ins) == 16u) {
      const uint32_t sid = follow_copies(input.insts, inst_count, ins.src1);
      const uint8_t bits = scalar_load_zero_ext_bits(sid);
      CExpr* value = lctx.build_val_expr(ins.src1);
      if (bits != 0u) {
        // Preserve the object representation (including signed zero and NaN
        // payloads), rather than numerically converting float to integer.
        if (!value || value->type.ptr_depth != 0u || value->type.width_bits != bits) {
          ++res.unhandled_op_count;
        } else if (value->type.kind == CTYPE_FLOAT) {
          value = builder.make_bit_cast(CType::u(bits), value, ins.pc, b);
        } else if (value->type.kind == CTYPE_UINT || value->type.kind == CTYPE_INT) {
          value = lctx.required_cast(CType::u(bits), value, ins.pc, b);
        } else {
          ++res.unhandled_op_count;
        }
      }
      CExpr* args[2] = {
          lctx.required_cast(CType::ptr_to(CType::void_t()), lctx.build_val_expr(ins.src0), ins.pc, b),
          lctx.required_cast(CType::u(128u), value, ins.pc, b)};
      stmt = builder.make_expr_stmt(builder.make_call(hex::StringView("__hex_a64_store_q", 17u),
          args, 2u, CType::void_t(), ins.pc, b), ins.pc, b);
    } else if (ins.op == OP_MEM_STORE) {
      const uint8_t bytes = ins.mem_bytes ? ins.mem_bytes : static_cast<uint8_t>((ins.width ? ins.width : 64u) / 8u);
      const bool is_s = ((ins.mem_flags & IR_MEM_SIGNED) != 0u) || (ins.is_signed_hint != 0u);
      const uint32_t s1_id = follow_copies(input.insts, inst_count, ins.src1);
      bool is_fp = ((ins.mem_flags & IR_MEM_FP_SIMD) != 0u) || (ins.reg_class == REG_CLASS_VEC);
      CExpr* rhs = nullptr;
      if (is_fp && (bytes == 1u || bytes == 2u)) {
        // STR B/H copies the low register bits, not a converted float.
        rhs = lctx.required_cast(CType::u(static_cast<uint8_t>(bytes * 8u)),
                                 lctx.vec_u128_operand(ins.src1, ins.pc, b, 0u), ins.pc, b);
        // Keep the SIMD flag for selecting the unsigned exact-width lvalue.
      } else if ((bytes == 4u || bytes == 8u) && s1_id < inst_count && vec128_wide[s1_id] != 0u) {
        rhs = is_fp ? lctx.vec128_extract_scalar_fp(ins.src1, static_cast<uint8_t>(bytes * 8u), ins.pc, b, 0u)
                    : lctx.required_cast(CType::u(static_cast<uint8_t>(bytes * 8u)),
                                         lctx.vec_u128_operand(ins.src1, ins.pc, b, 0u), ins.pc, b);
      } else {
        rhs = lctx.build_val_expr(ins.src1, 0u);
        const bool rhs_is_int = rhs && rhs->type.ptr_depth == 0u &&
            (rhs->type.kind == CTYPE_UINT || rhs->type.kind == CTYPE_INT);
        is_fp = is_fp && !rhs_is_int;
        if (is_fp && (bytes == 4u || bytes == 8u) && rhs && rhs->type.ptr_depth == 0u) {
          const uint8_t dst_bits = static_cast<uint8_t>(bytes * 8u);
          if (rhs->type.kind == CTYPE_FLOAT && rhs->type.width_bits != dst_bits) {
            // Storing Sn of a Dn value (or Dn of an Sn value) writes the raw lane
            // bits (low 32 bits or zero-extended 64 bits), never a float<->double cast.
            rhs = lctx.bridge_scalar_fp_bits(rhs, dst_bits, ins.pc, b);
          } else if (rhs->type.kind == CTYPE_CUSTOM &&
                     (rhs->type.custom_name == hex::StringView("hex_vec64_t", 11u) ||
                      rhs->type.custom_name == hex::StringView("hex_vec128_t", 12u))) {
            const uint8_t vb =
                (rhs->type.custom_name == hex::StringView("hex_vec64_t", 11u)) ? 64u : 128u;
            CExpr* vbits = builder.make_bit_cast(CType::u(vb), rhs, ins.pc, b);
            CExpr* dst_u = (vb == dst_bits) ? vbits
                                            : lctx.required_cast(CType::u(dst_bits), vbits, ins.pc, b);
            rhs = builder.make_bit_cast(CType::f(dst_bits), dst_u, ins.pc, b);
          }
        }
      }
      CType vp_override = CType::ptr_to(CType::void_t());
      const CType* store_override = nullptr;
      if (bytes == 8u && !is_fp && rhs && rhs->type.ptr_depth > 0u) {
        uint32_t base_v = ins.src0;
        if (lctx.ptr_accesses && i < inst_count) {
          const PtrAccessInfo& pa = lctx.ptr_accesses->get(i);
          if ((pa.kind == PTR_EXPR_STRUCT_FIELD || pa.kind == PTR_EXPR_ARRAY_INDEX) && pa.base_val != kNoVal) {
            base_v = pa.base_val;
          }
        }
        const CType base_ct = resolve_inst_ctype(builder, input.insts, inst_count, base_v, input.types, input.call_abi, false);
        if (base_ct.kind == CTYPE_VOID && base_ct.ptr_depth == 2u) {
          vp_override.is_const = base_ct.is_const;
          store_override = &vp_override;
        }
      }
      // REG-RETURN-POINTER-JOIN (test_joined_library_pointers). A caller
      // reads char* elements through char**. Writing a uint64_t lvalue
      // establishes a conflicting effective type in allocated storage.
      if (config.ret_type.ptr_depth == 2u && bytes == 8u && !is_fp && rhs) {
        for (const auto store : config.returned_pointer_stores) {
          if (store != i) continue;
          vp_override = config.ret_type;
          --vp_override.ptr_depth;
          store_override = &vp_override;
          if (!rhs->type.equals(vp_override))
            rhs = lctx.required_cast(vp_override, rhs, ins.pc, b);
          break;
        }
      }
      CExpr* lhs = lctx.build_mem_lvalue(i, ins.src0, bytes, is_s, is_fp, ins.pc, b, 0u, store_override, true);
      // Guard PR2-VOID-SLOT-CONST (PR #10061 Devin review):
      // Never reinterpret a `void**` slot as `const void**` (strict-aliasing UB).
      // When storing a `const T*` (ptr_depth == 1, is_const) into a non-const `void*`
      // slot, cast rhs to `(void*)` while preserving `*a1` as `void*`.
      if (!is_fp && lhs && lhs->type.kind == CTYPE_VOID && lhs->type.ptr_depth == 1u &&
          !lhs->type.is_const && rhs && rhs->type.ptr_depth == 1u && rhs->type.is_const) {
        rhs = builder.make_cast(CType::ptr_to(CType::void_t()), rhs, ins.pc, b);
      }
      // A GP store writes the low bytes of the register, even when its value
      // was inferred as a pointer from a different use. A raw integer memory
      // lvalue needs the address bits, not an implicit pointer assignment.
      // PR #10061 review 4905999489: the preserved `long` spellings are
      // CTYPE_CUSTOM integers and need the same explicit conversion.
      if (!is_fp && lhs && lhs->type.ptr_depth == 0u &&
          (lhs->type.kind == CTYPE_UINT || lhs->type.kind == CTYPE_INT ||
           (lhs->type.kind == CTYPE_CUSTOM && is_preserved_long_spelling(lhs->type.custom_name))) &&
          rhs && (rhs->type.ptr_depth > 0u || rhs->type.kind == CTYPE_PTR)) {
        rhs = lctx.integer_register_bits(rhs, ins.pc, b);
      }
      CExpr* copy = is_fp ? lctx.scalar_vector_copy(ins, lhs, bytes, rhs) : nullptr;
      stmt = copy ? builder.make_expr_stmt(copy, ins.pc, b)
                  : builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
    } else if (ins.op == OP_TAILCALL) {
      const bool local = ins.subop == 1u && indirect_branch_targets_own_code(input, inst_count, ins.src0);
      if (local && config.display_abi_gaps && is_relative_table_branch(input, inst_count, ins.src0)) {
        // A BR has no call arguments or return. Preserve the actual
        // target SSA value, including the load and its sign extension.
        CExpr* target = lctx.integer_register_bits(lctx.build_val_expr(ins.src0), ins.pc, b);
        CExpr* jump = builder.make_call("__hex_jumpout", &target, 1u, CType::void_t(), ins.pc, b);
        stmt = builder.make_expr_stmt(jump, ins.pc, b);
        jumpout_used = true;
      } else {
        if (local) ++res.unhandled_op_count;
        CExpr* call_e = lctx.build_call_expr(i, 0u);
        if (multi_step_frame && frame_tail_step) {
          if (!call_e || call_e->kind != CEXPR_CALL || !(call_e->flags & kCExprFlagFrameStep))
            ++res.unhandled_op_count;
          stmt = builder.make_expr_stmt(call_e, ins.pc, b);
        } else if (function_returns_void(input, config)) {
          // A void tail call needs a separate return statement.
          CStmt* pair[2] = {builder.make_expr_stmt(call_e, ins.pc, b), builder.make_return(nullptr, ins.pc, b)};
          stmt = builder.make_block(pair, 2u, ins.pc, b);
        } else if (call_e && call_e->type.equals(CType::void_t()) &&
                   verified_void_library_call(find_call_site(input.call_abi, i))) {
          // REG-MACHO-VOID-SIBLING: keep the side effect once and mark
          // X0 unknown only for a scalar GP wrapper. Strict validation
          // rejects post-call holes. Do not invent a bank for other types.
          const auto* ctx = input.user_ctx;
          const auto result = ctx && ctx->has_ret_type()
              ? ctype_from_ir_type(builder, parse_c_type(ctx->ret_type, ctx->ret_type_len))
              : config.ret_type;
          const bool gp = result.ptr_depth || result.kind == CTYPE_PTR ||
              ((result.kind == CTYPE_INT || result.kind == CTYPE_UINT || result.kind == CTYPE_BOOL) &&
               result.width_bits <= 64u);
          if (!gp || input.hfa_count || use_gp2_return) ++res.unhandled_op_count;
          CExpr* value = lctx.unknown_post_call_gp(ins.pc, 0u, ins.pc, b);
          CStmt* pair[2] = {builder.make_expr_stmt(call_e, ins.pc, b), builder.make_return(value, ins.pc, b)};
          stmt = builder.make_block(pair, 2u, ins.pc, b);
        } else {
          stmt = builder.make_return(call_e, ins.pc, b);
        }
      }
    } else if (ins.op == OP_CALL || ins.op == OP_ICALL) {
      CExpr* call_e = lctx.build_call_expr(i, 0u);
      const SsaCallSite* call_site = find_call_site(input.call_abi, i);
      const CallReturnPlan& rp = call_ret_plans->get(i);
      if (terminal_frame && i == last_frame_transfer) {
        // #10016 / 4938781432, test_frame_result_reload. The target
        // executes only after this private C activation has returned.
        if (!call_e || call_e->kind != CEXPR_CALL ||
            !call_e->call_sig || call_e->outgoing_stack_bytes != frame_size ||
            rp.kind != kRetPlanNone) ++res.unhandled_op_count;
        stmt = builder.make_expr_stmt(call_e, ins.pc, b);
      } else if (epilogue_frame) {
        if (i != last_frame_transfer || !call_e || call_e->kind != CEXPR_CALL ||
            !call_e->call_sig || call_e->outgoing_stack_bytes != frame_size ||
            rp.kind != kRetPlanNone) ++res.unhandled_op_count;
        if (use_counts[i] != 0u)
          stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), call_e, CASSIGN_EQ, ins.pc, b);
        else
          stmt = builder.make_expr_stmt(call_e, ins.pc, b);
      } else if (multi_step_frame) {
        const bool is_first = (input.call_abi && input.call_abi->count && i == input.call_abi->sites[0].call_inst_id);
        const bool is_gp_multi = (rp.kind == kRetPlanGpMulti);
        const CExpr* raw_call = (call_e && call_e->kind == CEXPR_CAST && call_e->lhs) ? call_e->lhs : call_e;
        const bool valid_call = raw_call && raw_call->kind == CEXPR_CALL &&
            (rp.kind == kRetPlanNone || is_gp_multi) &&
            raw_call->outgoing_stack_bytes == frame_size &&
            (is_first ? (raw_call->call_sig != nullptr) : ((raw_call->flags & kCExprFlagFrameStep) != 0u));
        if (!valid_call) ++res.unhandled_op_count;
        const bool is_last = (input.call_abi && input.call_abi->count &&
                              i == input.call_abi->sites[input.call_abi->count - 1u].call_inst_id);
        if (!is_last && is_gp_multi) {
          char rnb[32];
          const char* rpre = "__ret_";
          uint32_t rn = 0u;
          while (rpre[rn] != '\0') { rnb[rn] = rpre[rn]; ++rn; }
          char rdb[12]; uint32_t rnd = 0u; uint32_t rv = i;
          do { rdb[rnd++] = static_cast<char>('0' + (rv % 10u)); rv /= 10u; } while (rv != 0u);
          while (rnd > 0u) rnb[rn++] = rdb[--rnd];
          const hex::StringView ret_nm = builder.clone_str(hex::StringView(rnb, rn));
          if (extra_call_ret_decls && extra_call_ret_count < extra_call_ret_cap) {
            extra_call_ret_decls[extra_call_ret_count++] =
                builder.make_decl(ret_nm, rp.call_ret_type, nullptr, {}, ins.pc, b, false);
          }
          blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
              builder.make_var(ret_nm, rp.call_ret_type, ins.pc, b), call_e, CASSIGN_EQ, ins.pc, b);
          for (uint8_t p = 0u; p < rp.piece_count; ++p) {
            const uint32_t pid = rp.piece_ids[p];
            if (pid == kNoVal || pid >= inst_count || use_counts[pid] == 0u) continue;
            char fnb[4] = {'r', static_cast<char>('0' + p), '\0', '\0'};
            CExpr* fld = builder.make_field(
                builder.make_var(ret_nm, rp.call_ret_type, ins.pc, b),
                builder.clone_str(hex::StringView(fnb, 2u)), false, rp.elem_type, ins.pc, b);
            CExpr* piece_lhs = lctx.make_var_for_inst(pid, ins.pc, b);
            if (piece_lhs) fld = lctx.coerce_assign_rhs(piece_lhs->type, fld, ins.pc, b);
            blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
                piece_lhs, fld, CASSIGN_EQ, ins.pc, b);
          }
        } else if (!is_last && use_counts[i] != 0u) {
          stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), call_e, CASSIGN_EQ, ins.pc, b);
        } else {
          stmt = builder.make_expr_stmt(call_e, ins.pc, b);
        }
      } else if (call_site && call_site->has_proto && call_site->abi.uses_x8_sret &&
          call_site->sret_value_id != kNoVal && call_site->sret_value_id < inst_count) {
        if ((call_site->library_proto || call_site->proven_sret_x8) && config.display_abi_gaps) {
          stmt = builder.make_expr_stmt(call_e, ins.pc, b);
        } else {
          const CType sret_val_ty = resolve_inst_ctype(
              builder, input.insts, inst_count, i, effective_types, input.call_abi, true);
          // PR #10194 D4-R6-001. A void SRET_X8 call cannot be assigned to
          // *x8. Keep diagnostic output, but reject it even for zero arguments
          // (test_ir_c_abi_restoration_native.cpp).
          const bool unknown_sret = sret_val_ty.kind == CTYPE_VOID && sret_val_ty.ptr_depth == 0u;
          if (unknown_sret) ++res.unhandled_op_count;
          const CType pointee_ty = unknown_sret ? CType::u(64u) : sret_val_ty;
          CExpr* sret_ptr = builder.make_cast(
              CType::ptr_to(pointee_ty), lctx.build_val_expr(call_site->sret_value_id, 0u), ins.pc, b);
          CExpr* lhs = builder.make_deref(sret_ptr, pointee_ty, ins.pc, b);
          stmt = builder.make_assign(lhs, call_e, CASSIGN_EQ, ins.pc, b);
        }
      } else if (rp.kind == kRetPlanSingleFp || rp.kind == kRetPlanVec128) {
        CExpr* lhs = lctx.make_var_for_inst(rp.piece_ids[0], ins.pc, b);
        CExpr* rhs = (rp.kind == kRetPlanVec128) ? builder.make_bit_cast(rp.elem_type, call_e, ins.pc, b) : call_e;
        stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
      } else if (rp.kind != kRetPlanNone) {
        char rnb[32];
        const char* rpre = "__ret_";
        uint32_t rn = 0u;
        while (rpre[rn] != '\0') { rnb[rn] = rpre[rn]; ++rn; }
        char rdb[12]; uint32_t rnd = 0u; uint32_t rv = i;
        do { rdb[rnd++] = static_cast<char>('0' + (rv % 10u)); rv /= 10u; } while (rv != 0u);
        while (rnd > 0u) rnb[rn++] = rdb[--rnd];
        const hex::StringView ret_nm = builder.clone_str(hex::StringView(rnb, rn));
        if (extra_call_ret_decls && extra_call_ret_count < extra_call_ret_cap) {
          extra_call_ret_decls[extra_call_ret_count++] =
              builder.make_decl(ret_nm, rp.call_ret_type, nullptr, {}, ins.pc, b, false);
        }
        blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
            builder.make_var(ret_nm, rp.call_ret_type, ins.pc, b), call_e, CASSIGN_EQ, ins.pc, b);
        for (uint8_t p = 0u; p < rp.piece_count; ++p) {
          const uint32_t pid = rp.piece_ids[p];
          if (pid == kNoVal || pid >= inst_count || use_counts[pid] == 0u) continue;
          char fnb[4];
          fnb[0] = (rp.kind == kRetPlanGpMulti) ? 'r' : ((rp.kind == kRetPlanHvaV128) ? 'v' : 'f');
          fnb[1] = static_cast<char>('0' + p);
          // HVA members are hex_vec128_t (q0..q3); the body keeps unsigned __int128.
          const bool hva_v128 = rp.kind == kRetPlanHvaV128;
          const CType fty = hva_v128 ? CType::custom(hex::StringView("hex_vec128_t", 12u), 128u) : rp.elem_type;
          CExpr* fld = builder.make_field(
              builder.make_var(ret_nm, rp.call_ret_type, ins.pc, b),
              builder.clone_str(hex::StringView(fnb, 2u)), false, fty, ins.pc, b);
          if (hva_v128) fld = builder.make_bit_cast(rp.elem_type, fld, ins.pc, b);
          CExpr* piece_lhs = lctx.make_var_for_inst(pid, ins.pc, b);
          if (piece_lhs) fld = lctx.coerce_assign_rhs(piece_lhs->type, fld, ins.pc, b);
          blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(
              piece_lhs, fld, CASSIGN_EQ, ins.pc, b);
        }
      } else if (materialized[i] != 0u && use_counts[i] > 0u) {
        // PR #10186, test_verified_bl_returns: for a direct RET the
        // temporary and call must agree with the declaration, otherwise
        // a negative memcmp result passes through an unsigned temporary.
        // Shared allocator results require a separate proof for every use.
        if (config.forwards_library_gp && call_site && call_site->library_proto && call_e && call_e->call_sig &&
            ((use_counts[i] == 1u && input.block_terms[b].op == TERM_RET && input.block_terms[b].val == i) ||
             forwarded_allocator_temp(i, *call_site, *call_e))) {
          const auto& type = call_e->call_sig->ret_type;
          if (!upgraded_var_types_map.set(scratch_arena, i, type, &upgraded_oom)) {
            res.arena_oom = true;
            res.arena_bytes_used = out_arena.used() - arena_start;
            return res;
          }
          call_e->type = type;
        }
        CExpr* lhs = lctx.make_var_for_inst(i, ins.pc, b);
        if (void_call_gp_use(i)) {
          blk_stmts[b][blk_stmt_written[b]++] = builder.make_expr_stmt(call_e, ins.pc, b);
          call_e = lctx.unknown_post_call_gp(ins.pc, 0u, ins.pc, b);
        }
        if (lhs) call_e = lctx.coerce_assign_rhs(lhs->type, call_e, ins.pc, b);
        stmt = builder.make_assign(lhs, call_e, CASSIGN_EQ, ins.pc, b);
      } else {
        stmt = builder.make_expr_stmt(call_e, ins.pc, b);
      }
    } else if (ins.op == OP_PAC_INTRINSIC) {
      // Opaque operations must not disappear when their result is unused.
      // Reject the complete C result even for an otherwise dead output,
      // such as a standalone authenticate+return or an LR signing hint.
      lctx.count_named_unmodeled(kNotePac);
      CExpr* effect = lctx.build_inst_rhs(i, 0u);
      if (materialized[i] != 0u && use_counts[i] != 0u) {
        stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), effect, CASSIGN_EQ, ins.pc, b);
      } else {
        stmt = builder.make_expr_stmt(effect, ins.pc, b);
      }
    } else if (ins.op == OP_SYS_INTRINSIC &&
               (ins.subop == IR_SYS_BARRIER || ins.subop == IR_SYS_SVC || ins.subop == IR_SYS_MSR)) {
      // SVC reads x0..x8/x16 and writes x0 (and NZCV on Darwin) under an
      // OS-specific ABI that the IR does not model. Fail closed.
      // DSB/DMB/ISB are not interchangeable with a portable C fence.
      // REG-MSR-SILENTLY-DROPPED: `msr tpidr_el0, x0; ret` published an empty
      // body with no loss, because the write has no value to materialize.
      // See test_display_unmodeled_effects_native.
      const bool fp_env = ins.imm == kSysRegFpcr || ins.imm == kSysRegFpsr;
      if (ins.subop == IR_SYS_SVC) ++res.unhandled_op_count;
      else lctx.count_named_unmodeled(ins.subop == IR_SYS_BARRIER ? kNoteBarrier
                                      : fp_env ? kNoteFpEnv : kNoteSysReg);
      CExpr* effect = lctx.build_inst_rhs(i, 0u);
      if (materialized[i] != 0u && use_counts[i] != 0u) {
        stmt = builder.make_assign(lctx.make_var_for_inst(i, ins.pc, b), effect, CASSIGN_EQ, ins.pc, b);
      } else {
        stmt = builder.make_expr_stmt(effect, ins.pc, b);
      }
    } else if (ins.op == OP_NEON_INTRINSIC && is_lowered_neon_store_subop(ins.subop)) {
      stmt = builder.make_expr_stmt(lctx.build_inst_rhs(i, 0u), ins.pc, b);
    } else if (ins.op == OP_TRAP && ins.subop == TRAP_UNDECODED) {
      // REG-DISPLAY-UNDECODED-WORD: not a BRK. Keep the address and raw word.
      lctx.count_named_unmodeled(kNoteUndecoded);
      CExpr* args[] = {builder.make_const_int(ins.pc, CType::u(64u), false, true, ins.pc, b),
                       builder.make_const_int(ins.imm, CType::u(32u), false, true, ins.pc, b)};
      stmt = builder.make_expr_stmt(builder.make_call(hex::StringView("__hex_undecoded"), args, 2u,
                                                      CType::void_t(), ins.pc, b), ins.pc, b);
    } else if (ins.op == OP_TRAP) {
      CExpr* trap_call = builder.make_call(hex::StringView("__builtin_trap", 14u),
                                           nullptr, 0u, CType::void_t(), ins.pc, b);
      stmt = builder.make_expr_stmt(trap_call, ins.pc, b);
    } else if (materialized[i] != 0u && ins.op != OP_PARAM && ins.op != OP_CALLEE_SAVED && ins.op != OP_PHI &&
               (ins.op != OP_CALL_CLOBBER || (annotate_clobber && annotate_clobber[i] == kScalarSnapshot))) {
      if (ins.op == OP_SYS_INTRINSIC && ins.subop == IR_SYS_MRS &&
          (ins.imm == kSysRegFpcr || ins.imm == kSysRegFpsr)) lctx.count_named_unmodeled(kNoteFpEnv);
      CExpr* lhs = lctx.make_var_for_inst(i, ins.pc, b);
      CExpr* rhs = lctx.build_inst_rhs(i, 0u);
      if (lhs) rhs = lctx.coerce_assign_rhs(lhs->type, rhs, ins.pc, b, i);
      stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, ins.pc, b);
    }

    if (resume_frame && stmt && i < input.call_abi->resume_inst_count)
      stmt->resume_write = input.call_abi->resume_writes[i];
    if (stmt && blk_stmts[b]) {
      blk_stmts[b][blk_stmt_written[b]++] = stmt;
    }
  }

  // PHI copies are emitted only by the edge-aware Stage 4b below. Emitting
  // them here would clobber values before conditional branches and duplicate
  // assignments (including cyclic copies).

  const bool ret_is_void = function_returns_void(input, config);
  IrOp* last_live_ops = nullptr;  // per block; built for the first open-ended block
  for (uint32_t b = 0u; b < input.block_count; ++b) {
    const BlockTerm& term = input.block_terms[b];
    if (sblocks[b].addr == 0ULL) sblocks[b].addr = term.pc;
    if ((term.op == TERM_TRAP && term.val == kNoVal) ||
        (term.op == TERM_NONE && !ret_is_void)) {
      bool emit_trap = false;
      if (term.op == TERM_NONE) {
        if (!last_live_ops) {
          last_live_ops = scratch_arena.alloc<IrOp>(input.block_count);
          if (!last_live_ops) {
            res.arena_oom = true;
            res.arena_bytes_used = out_arena.used() - arena_start;
            return res;
          }
          for (uint32_t k = 0u; k < input.block_count; ++k) last_live_ops[k] = OP_NOP;
          for (uint32_t i = 0u; i < inst_count; ++i) {
            const IrInst& ins = input.insts[i];
            if (ins.dead == 0u && ins.block < input.block_count && ins.op != OP_NOP &&
                ins.op != OP_CALL_CLOBBER) last_live_ops[ins.block] = ins.op;
          }
        }
        const IrOp last_live_op = last_live_ops[b];
        emit_trap = (last_live_op != OP_CALL && last_live_op != OP_ICALL);
      }
      const hex::StringView builtin_name =
          emit_trap ? hex::StringView("__builtin_trap", 14u)
                    : hex::StringView("__builtin_unreachable", 21u);
      CExpr* unreach_call = builder.make_call(builtin_name,
                                              nullptr, 0u, CType::void_t(), term.pc, b);
      CStmt* unreach_stmt =
          unreach_call ? builder.make_expr_stmt(unreach_call, term.pc, b) : nullptr;
      if (!blk_stmts[b] || !unreach_stmt) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      blk_stmts[b][blk_stmt_written[b]++] = unreach_stmt;
    }
    // #10016, test_display_local_hfa_candidates: assign every S/D
    // field before returning the aggregate. Unresolved Display candidates
    // retain the diagnostic pseudo-operation.
    if (input.fp_returns && input.fp_returns[b].count) {
      const auto& pieces = input.fp_returns[b];
      if (input.hfa_count) {
        if (pieces.count != input.hfa_count || pieces.width != config.ret_type.width_bits ||
            term.op != TERM_RET || term.val != kNoVal) {
          ++res.unhandled_op_count;
        } else {
          for (uint32_t i = 0u; i < pieces.count; ++i) {
            const char field[] = {'f', static_cast<char>('0' + i)};
            auto* lhs = builder.make_field(builder.make_var(hfa_name, hfa_type, term.pc, b),
                builder.clone_str(hex::StringView(field, 2u)), false, config.ret_type, term.pc, b);
            auto* rhs = lctx.fp_scalar_operand(pieces.ids[i], pieces.width, term.pc, b, 0u);
            blk_stmts[b][blk_stmt_written[b]++] =
                builder.make_assign(lhs, rhs, CASSIGN_EQ, term.pc, b);
          }
          sblocks[b].ret_expr = builder.make_var(hfa_name, hfa_type, term.pc, b);
        }
      } else if (!config.display_abi_gaps || !res.ambiguous_return || term.op != TERM_RET ||
          pieces.count > 4u ||
          (pieces.width != 32u && pieces.width != 64u)) {
        ++res.unhandled_op_count;
      } else {
        CExpr* args[4]{};
        for (uint32_t i = 0u; i < pieces.count; ++i) {
          args[i] = lctx.fp_scalar_operand(pieces.ids[i], pieces.width, term.pc, b, 0u);
        }
        const auto name = pieces.count == 1u ? hex::StringView("__possible_fp_return", 20u)
                                            : hex::StringView("__possible_hfa", 14u);
        CExpr* tuple = builder.make_call(name, args, pieces.count, CType::void_t(), term.pc, b);
        CStmt* stmt = tuple ? builder.make_expr_stmt(tuple, term.pc, b) : nullptr;
        if (!stmt) {
          res.arena_oom = true;
          res.arena_bytes_used = out_arena.used() - arena_start;
          return res;
        }
        blk_stmts[b][blk_stmt_written[b]++] = stmt;
      }
    }
    if (term.op == TERM_RET && term.val != kNoVal && !terminal_frame && use_gp2_return) {
      CExpr* r0_val = lctx.coerce_assign_rhs(CType::u(64u), lctx.build_val_expr(term.val, 0u), term.pc, b, term.val);
      CExpr* r1_val = lctx.coerce_assign_rhs(CType::u(64u), lctx.build_val_expr(input.ret_gp_x1, 0u), term.pc, b, input.ret_gp_x1);
      auto* f0 = builder.make_field(builder.make_var(gp2_name, gp2_type, term.pc, b),
          hex::StringView("r0", 2u), false, CType::u(64u), term.pc, b);
      auto* f1 = builder.make_field(builder.make_var(gp2_name, gp2_type, term.pc, b),
          hex::StringView("r1", 2u), false, CType::u(64u), term.pc, b);
      blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(f0, r0_val, CASSIGN_EQ, term.pc, b);
      blk_stmts[b][blk_stmt_written[b]++] = builder.make_assign(f1, r1_val, CASSIGN_EQ, term.pc, b);
      sblocks[b].ret_expr = builder.make_var(gp2_name, gp2_type, term.pc, b);
    }
    sblocks[b].stmts = blk_stmts[b];
    sblocks[b].stmt_count = blk_stmt_written[b];
    sblocks[b].term_op = term.op;
    sblocks[b].succ_true = term.succ_true;
    sblocks[b].succ_false = term.succ_false;

    if (term.op == TERM_COND_FLAG || term.op == TERM_COND_ZERO ||
        term.op == TERM_COND_BIT || term.op == TERM_SWITCH) {
      sblocks[b].cond = build_term_cond(lctx, term, &block_cmps[b], b);
    } else if (term.op == TERM_RET && term.val != kNoVal && !terminal_frame && !use_gp2_return) {
      if (ret_is_void) {
        // The return type was decided as void: x0 at the RET is not a result.
        ++res.void_ret_value_drops;
      } else {
        const CType& ret_ty = config.ret_type;
        const uint32_t ret_id = follow_copies(input.insts, inst_count, term.val);
        CExpr* value = nullptr;
        if (ret_id < inst_count && vec128_wide[ret_id] != 0u) {
          if (ret_ty.kind == CTYPE_FLOAT && (ret_ty.width_bits == 32u || ret_ty.width_bits == 64u)) {
            value = lctx.vec128_extract_scalar_fp(term.val, ret_ty.width_bits, term.pc, b, 0u);
          } else if (ret_ty.kind == CTYPE_CUSTOM &&
                     ret_ty.custom_name == hex::StringView("hex_vec128_t", 12u)) {
            value = builder.make_bit_cast(ret_ty, lctx.vec_u128_operand(term.val, term.pc, b, 0u), term.pc, b);
          } else {
            value = lctx.vec_u128_operand(term.val, term.pc, b, 0u);
          }
        } else if (ret_ty.ptr_depth == 0u && ret_ty.kind == CTYPE_FLOAT &&
                   (ret_ty.width_bits == 32u || ret_ty.width_bits == 64u)) {
          value = lctx.fp_scalar_operand(term.val, ret_ty.width_bits, term.pc, b, 0u);
        } else {
          // A scalar S/D return from a 128-bit vector PHI carrier takes the
          // FP branch above (fp_scalar_operand reads the low bits), so no
          // FLOAT return reaches here (PR #10016 review thread 4839285615).
          value = lctx.build_val_expr(term.val, 0u);
        }
        if ((!input.user_ctx || !input.user_ctx->has_ret_type()) &&
            ret_ty.ptr_depth == 0u && ret_ty.width_bits > 0u && ret_ty.width_bits <= 64u &&
            (ret_ty.kind == CTYPE_INT || ret_ty.kind == CTYPE_UINT) &&
            value && (value->type.ptr_depth > 0u || value->type.kind == CTYPE_PTR)) {
          // The inferred prototype returns GP register bits, even when uses
          // within this function led the value to be rendered as a pointer.
          const CType uptr_ty = CType::custom(hex::StringView("uintptr_t", 9u), 64u);
          value = lctx.required_cast(ret_ty, lctx.required_cast(uptr_ty, value, term.pc, b), term.pc, b);
        } else if ((ret_ty.ptr_depth > 0u || ret_ty.kind == CTYPE_PTR) && value) {
          // The saved PHI can have a uint64_t* carrier. It is not
          // assignment-compatible with the recovered pointer-to-pointer.
          if (!config.returned_pointer_stores.empty() && !value->type.equals(ret_ty))
            value = lctx.required_cast(ret_ty, value, term.pc, b);
          else
            value = lctx.coerce_assign_rhs(ret_ty, value, term.pc, b, term.val);
        }
        if (config.display_abi_gaps && value && !ret_ty.ptr_depth &&
            (ret_ty.kind == CTYPE_UINT || ret_ty.kind == CTYPE_INT) &&
            (ret_ty.width_bits == 32u || ret_ty.width_bits == 64u)) {
          // REG-DISPLAY-RETURN: C comparisons and &&/|| yield int 0 or 1.
          // The return conversion preserves both. Keep casts inside shifts
          // (1 << 31 needs unsigned arithmetic). See cast-expr-simplify-proof.py.
          if (config.printer.elide_redundant_casts && value->kind == CEXPR_CAST &&
              value->type.equals(ret_ty) && value->lhs &&
              (value->lhs->kind == CEXPR_COMPARE ||
               (value->lhs->kind == CEXPR_BINARY &&
                (value->lhs->op == CBIN_LOG_AND || value->lhs->op == CBIN_LOG_OR)))) {
            value = value->lhs;
          }
          // REG-DISPLAY-RETURN: LDR W0,[X0]; RET can return *a1.
          // LDR W8,[X0]; STR WZR,[X0]; MOV W0,W8; RET must return the
          // pre-store value. Only consume a final, single-use, same-typed
          // load into an autogenerated local (test_arm64_select_roundtrip_native).
          if (term.val < inst_count && value->kind == CEXPR_VAR && value->type.equals(ret_ty) &&
              materialized[term.val] && use_counts[term.val] == 1u && sblocks[b].stmt_count &&
              !input.user_ctx && !resume_frame) {
            const IrInst& def = input.insts[term.val];
            const auto* local = name_table.find_var_by_inst(term.val);
            const CStmt* last = sblocks[b].stmts[sblocks[b].stmt_count - 1u];
            if ((def.op == OP_MEM_LOAD || def.op == OP_LOAD) && def.block == b &&
                !(def.mem_flags & IR_MEM_VOLATILE) && local && local->kind == IR_VAR_LOCAL &&
                !local->renamed_by_user && !local->named_by_til &&
                last && last->kind == CSTMT_ASSIGN && last->assign_op == CASSIGN_EQ &&
                last->expr && last->expr->kind == CEXPR_VAR && last->expr->text == value->text &&
                last->expr->type.equals(ret_ty) && last->rhs && last->rhs->kind == CEXPR_DEREF &&
                last->comment.empty() && !last->resume_write) {
              value = last->rhs;
              --sblocks[b].stmt_count;
              materialized[term.val] = 0u;
            }
          }
        }
        sblocks[b].ret_expr = value;
      }
    }

    if (term.op == TERM_SWITCH && input.switch_targets && input.switch_target_counts) {
      sblocks[b].switch_targets = input.switch_targets[b];
      sblocks[b].switch_target_count = input.switch_target_counts[b];
      sblocks[b].switch_default = input.switch_defaults ? input.switch_defaults[b] : -1;
    }
  }

  if (builder.oom()) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  // ---------------------------------------------------------------------------
  // Stage 4b: Out-of-SSA. Every PHI becomes assignments on its incoming edges.
  //   - Predecessor with one successor: copies go at the end of that block.
  //   - Predecessor with several successors (critical edge): the edge is split
  //     into a new block that holds the copies, so the branch condition and the
  //     other successors still see the old values.
  //   - Copies on one edge are a parallel copy. If an incoming value reads
  //     another PHI variable of the same batch, all values go through temps.
  // ---------------------------------------------------------------------------
  uint32_t total_blocks = input.block_count;
  uint32_t effective_entry_block = input.entry_block;
  struct PhiTemp {
    char name[24];
    uint16_t name_len;
    CType type;
  };
  PhiTemp* phi_temps = nullptr;
  uint32_t phi_temp_cap = 0u;
  {
    const uint32_t bc = input.block_count;
    uint8_t* blk_has_phi = hex::arena_alloc_zeroed<uint8_t>(scratch_arena, bc > 0u ? bc : 1u);
    if (!blk_has_phi) {
      res.arena_oom = true;
      res.arena_bytes_used = out_arena.used() - arena_start;
      return res;
    }
    uint32_t phi_total = 0u;
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (phi_copyable(i)) {
        const IrInst& phi = input.insts[i];
        if (phi.slot == kSlotFlags) {
          for (uint32_t k = 0u; k < phi.phi_cnt; ++k) {
            const uint32_t arg = phi.phi_off + k;
            if (!input.phi_args || arg >= input.phi_arg_count ||
                input.phi_args[arg].val >= inst_count) {
              ++res.unassigned_phi_count;
            }
          }
        }
        blk_has_phi[phi.block] = 1u;
        ++phi_total;
      }
    }
    // Index PHIs by destination block: avoid rescanning the entire SSA stream
    // for every CFG edge in a large function. Reverse insertion keeps SSA
    // definition order deterministic within each destination.
    uint32_t* phi_head = nullptr;
    uint32_t* phi_next = nullptr;
    uint32_t* pred_count = nullptr;
    uint32_t* last_pred = nullptr;
    uint32_t* seen = nullptr;
    if (phi_total > 0u) {
      phi_head = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      phi_next = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count);
      pred_count = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      last_pred = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      seen = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
      if (!phi_head || !phi_next || !pred_count || !last_pred || !seen) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t b = 0u; b < bc; ++b) phi_head[b] = last_pred[b] = kNoVal;
      for (uint32_t i = inst_count; i > 0u;) {
        --i;
        if (!phi_copyable(i)) continue;
        const uint32_t b = input.insts[i].block;
        phi_next[i] = phi_head[b];
        phi_head[b] = i;
      }
      for (uint32_t p = 0u; p < bc; ++p) {
        const StructurerBlock& sb = sblocks[p];
        auto add_pred = [&](int32_t target) {
          if (target < 0 || static_cast<uint32_t>(target) >= bc) return;
          if (last_pred[target] == p) return;  // duplicate switch cases, same predecessor
          last_pred[target] = p;
          ++pred_count[target];
        };
        if (sb.term_op == TERM_BR) {
          add_pred(sb.succ_true);
        } else if (sb.term_op == TERM_COND_FLAG || sb.term_op == TERM_COND_ZERO ||
                   sb.term_op == TERM_COND_BIT) {
          add_pred(sb.succ_true);
          add_pred(sb.succ_false);
        } else if (sb.term_op == TERM_SWITCH) {
          add_pred(sb.switch_default);
          for (uint32_t k = 0u; k < sb.switch_target_count; ++k) {
            add_pred(sb.switch_targets[k].target_block);
          }
        }
      }
      for (uint32_t b = 0u; b < bc; ++b) seen[b] = kNoVal;
    }

    // A missing or invalid incoming argument is not fixed by declaring
    // the PHI local. Validate every live PHI before emitting copies.
    for (uint32_t i = 0u; i < inst_count; ++i) {
      const IrInst& ph = input.insts[i];
      if (!phi_copyable(i)) continue;
      if (!input.phi_args || ph.phi_cnt == 0u ||
          ph.phi_off > input.phi_arg_count ||
          ph.phi_cnt > input.phi_arg_count - ph.phi_off) {
        ++res.unassigned_phi_count;
        continue;
      }
      bool has_definition = false;
      bool seen_virtual_entry = false;
      uint32_t valid_pred_count = 0u;
      for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
        const PhiArg& arg = input.phi_args[ph.phi_off + k];
        const uint32_t v = follow_copies(input.insts, inst_count, arg.val);
        if (ph.block == input.entry_block && arg.pred_blk == kNoVal) {
          if (seen_virtual_entry || v == kNoVal || v >= inst_count || input.insts[v].dead != 0u) {
            ++res.unassigned_phi_count;
          } else {
            seen_virtual_entry = true;
            if (v != i) has_definition = true;
          }
          continue;
        }
        if (arg.pred_blk >= bc || v == kNoVal || v >= inst_count || input.insts[v].dead != 0u) {
          ++res.unassigned_phi_count;
          continue;
        }
        if (seen[arg.pred_blk] == i) {
          ++res.unassigned_phi_count;
          continue;
        }
        seen[arg.pred_blk] = i;
        const StructurerBlock& pred = sblocks[arg.pred_blk];
        bool is_edge = false;
        if (pred.term_op == TERM_BR) {
          is_edge = pred.succ_true == static_cast<int32_t>(ph.block);
        } else if (pred.term_op == TERM_COND_FLAG || pred.term_op == TERM_COND_ZERO ||
                   pred.term_op == TERM_COND_BIT) {
          is_edge = pred.succ_true == static_cast<int32_t>(ph.block) ||
                    pred.succ_false == static_cast<int32_t>(ph.block);
        } else if (pred.term_op == TERM_SWITCH) {
          is_edge = pred.switch_default == static_cast<int32_t>(ph.block);
          for (uint32_t t = 0u; t < pred.switch_target_count && !is_edge; ++t) {
            is_edge = pred.switch_targets[t].target_block == static_cast<int32_t>(ph.block);
          }
        }
        if (!is_edge) {
          // Only ignore the exact edge actually removed by this simplification.
          if (pred.term_op == TERM_BR &&
              pruned_conditional_targets[arg.pred_blk] == static_cast<int32_t>(ph.block)) continue;
          ++res.unassigned_phi_count;
        } else {
          ++valid_pred_count;
          if (v != i) has_definition = true;
        }
      }
      if (!has_definition || valid_pred_count != pred_count[ph.block]) ++res.unassigned_phi_count;
    }

    // Count copies on edge p -> s.
    auto edge_copy_count = [&](uint32_t p, uint32_t s) -> uint32_t {
      uint32_t n = 0u;
      if (!input.phi_args || !phi_head) return 0u;
      for (uint32_t i = phi_head[s]; i != kNoVal; i = phi_next[i]) {
        const IrInst& ph = input.insts[i];
        for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
          const uint32_t a = ph.phi_off + k;
          if (a >= input.phi_arg_count) break;
          if (input.phi_args[a].pred_blk != p) continue;
          const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[a].val);
          if (v != kNoVal && v < inst_count && v != i) ++n;
          break;
        }
      }
      return n;
    };

    auto is_multi_succ = [&](const StructurerBlock& sb) -> bool {
      return sb.term_op == TERM_COND_FLAG || sb.term_op == TERM_COND_ZERO ||
             sb.term_op == TERM_COND_BIT || sb.term_op == TERM_SWITCH;
    };

    // Pass A: count split blocks.
    uint32_t split_needed = 0u;
    const bool entry_has_virtual_copies =
        (phi_total > 0u && input.entry_block < bc && blk_has_phi[input.entry_block] &&
         edge_copy_count(kNoVal, input.entry_block) > 0u);
    if (entry_has_virtual_copies) ++split_needed;
    if (phi_total > 0u) {
      for (uint32_t p = 0u; p < bc; ++p) {
        const StructurerBlock& sb = sblocks[p];
        if (!is_multi_succ(sb)) continue;
        if (sb.term_op == TERM_SWITCH) {
          for (uint32_t t = 0u; t < sb.switch_target_count; ++t) {
            const int32_t tg = sb.switch_targets[t].target_block;
            if (tg >= 0 && static_cast<uint32_t>(tg) < bc && blk_has_phi[tg]) ++split_needed;
          }
          if (sb.switch_default >= 0 && static_cast<uint32_t>(sb.switch_default) < bc &&
              blk_has_phi[sb.switch_default]) {
            ++split_needed;
          }
        } else {
          if (sb.succ_true >= 0 && static_cast<uint32_t>(sb.succ_true) < bc && blk_has_phi[sb.succ_true]) ++split_needed;
          if (sb.succ_false >= 0 && sb.succ_false != sb.succ_true &&
              static_cast<uint32_t>(sb.succ_false) < bc && blk_has_phi[sb.succ_false]) {
            ++split_needed;
          }
        }
      }
    }

    if (phi_total > 0u) {
      StructurerBlock* nb = hex::arena_alloc_zeroed<StructurerBlock>(scratch_arena, bc + split_needed);
      phi_temp_cap = phi_total;
      phi_temps = hex::arena_alloc_zeroed<PhiTemp>(scratch_arena, phi_temp_cap);
      uint32_t* phi_temp_for_inst = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, inst_count > 0u ? inst_count : 1u);
      uint32_t* batch_dst = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, phi_total);
      uint32_t* batch_val = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, phi_total);
      uint32_t* batch_tmp = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, phi_total);
      if (!nb || !phi_temps || !phi_temp_for_inst || !batch_dst || !batch_val || !batch_tmp) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t i = 0u; i < inst_count; ++i) phi_temp_for_inst[i] = kNoVal;
      for (uint32_t b = 0u; b < bc; ++b) nb[b] = sblocks[b];
      sblocks = nb;

      // Does the inlined expression of value v read any batch destination
      // other than `self`? Materialized values are plain variables.
      auto reads_batch_dst = [&](auto&& self_fn, uint32_t v, uint32_t n, uint32_t self, uint32_t depth) -> bool {
        const uint32_t id = follow_copies(input.insts, inst_count, v);
        if (id == kNoVal || id >= inst_count) return false;
        for (uint32_t j = 0u; j < n; ++j) {
          if (batch_dst[j] == id && id != self) return true;
        }
        const IrInst& vi = input.insts[id];
        if (materialized[id] != 0u || vi.op == OP_CONST || vi.op == OP_ADDR_GLOBAL ||
            vi.op == OP_PARAM || vi.op == OP_CALLEE_SAVED || vi.op == OP_PHI) {
          return false;
        }
        if (depth >= kMaxExprBuildDepth) return true;  // conservative
        return self_fn(self_fn, vi.src0, n, self, depth + 1u) ||
               self_fn(self_fn, vi.src1, n, self, depth + 1u) ||
               self_fn(self_fn, vi.src2, n, self, depth + 1u);
      };

      // #10016, test_x8_capture_through_branches. BL followed by B
      // can reach a PHI via a call-free block (2356, 2412, 3613).
      // A join, the entry block or a later call stops the search.
      uint32_t* last_call = nullptr;
      auto reaching_call = [&](uint32_t b) {
        if (!last_call) {
          // PHI validation has finished with the duplicate-edge marks.
          last_call = seen;
          for (uint32_t j = 0u; j < bc; ++j)
            last_call[j] = j != input.entry_block && pred_count[j] == 1u ? 0u : kNoVal;
          for (uint32_t j = 0u; j < inst_count; ++j) {
            const auto& op = input.insts[j];
            if (!op.dead && op.block < bc && (op.op == OP_CALL || op.op == OP_ICALL))
              last_call[op.block] = j + 1u;
          }
        }
        // Mark cycles unknown and cache each chain once, even when
        // many outgoing edges read the same saved bank.
        uint32_t origin = b;
        uint32_t hops = 0u;
        while (!last_call[origin]) {
          last_call[origin] = kNoVal;
          origin = last_pred[origin];
          ++hops;
        }
        const uint32_t result = last_call[origin];
        for (uint32_t j = 0u; j < hops; ++j) {
          last_call[b] = result;
          b = last_pred[b];
        }
        return result;
      };
      // Build the copy statements for edge p -> s into a new array that starts
      // with `prefix` (prefix_count statements). Returns nullptr on OOM.
      auto build_edge_copies = [&](uint32_t p, uint32_t s, uint32_t stmt_blk, uint64_t pc,
                                   CStmt* const* prefix, uint32_t prefix_count,
                                   uint32_t* out_count) -> CStmt** {
        uint32_t n = 0u;
        for (uint32_t i = phi_head[s]; input.phi_args && i != kNoVal; i = phi_next[i]) {
          const IrInst& ph = input.insts[i];
          for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
            const uint32_t a = ph.phi_off + k;
            if (a >= input.phi_arg_count) break;
            if (input.phi_args[a].pred_blk != p) continue;
            const uint32_t v = follow_copies(input.insts, inst_count, input.phi_args[a].val);
            if (v != kNoVal && v < inst_count && v != i && n < phi_total) {
              const IrInst& source = input.insts[v];
              if (ph.slot == kSlotFlags &&
                  (source.op == OP_PARAM || source.op == OP_CALLEE_SAVED ||
                   source.op == OP_CALL_CLOBBER)) {
                ++res.unhandled_op_count;
              }
              batch_dst[n] = i;
              batch_val[n] = v;
              ++n;
            }
            break;
          }
        }
        bool conflict = false;
        for (uint32_t k = 0u; k < n && !conflict; ++k) {
          conflict = reads_batch_dst(reads_batch_dst, batch_val[k], n, batch_dst[k], 0u);
        }
        const uint32_t extra = conflict ? 2u * n : n;
        CStmt** arr = hex::arena_alloc_zeroed<CStmt*>(scratch_arena, prefix_count + extra + 1u);
        if (!arr) return nullptr;
        for (uint32_t k = 0u; k < prefix_count; ++k) arr[k] = prefix[k];
        uint32_t w = prefix_count;
        auto build_phi_rhs = [&](uint32_t dst_id, uint32_t val_id, const CType& lhs_ty) -> CExpr* {
          // #10016, test_x8_capture_join. The incoming X8 is the
          // actual post-BL register on this edge, not the value passed
          // into the call. Read it only if the last call saved it.
          const auto& v = input.insts[val_id];
          if (!config.display_abi_gaps && v.op == OP_CALL_CLOBBER && v.subop == CLOBBER_FULL &&
              v.imm == 8u && v.reg_class == REG_CLASS_GP && v.width == 64u &&
              v.src0 < val_id && v.block < bc && input.insts[v.src0].block == v.block &&
              input.insts[dst_id].width == 64u && input.insts[dst_id].reg_class == REG_CLASS_GP &&
              p < input.block_count) {
            const auto* src = find_call_site(input.call_abi, v.src0);
            // #10016, test_stack_x8_capture_join. A conditional BL
            // can replace X8 before the next stack call (1712).
            // Require the same private frame as the emitting bridge.
            // #10016, test_local_x8_capture_join (2384, 2437, 4123).
            // ADD X8,SP,#8 binds an input buffer, not the post-BL X8.
            // The direct bridge restoring a saved GP suffix also saves
            // this output. Only read the last writer on the selected edge.
            const bool local_x8 = src && src->indirect_result_unknown && src->vector_bank_inout &&
                src->indirect_result_offset < 0 && lctx.register_gp_bank(v.src0, *src);
            if (src && !src->has_proto && (src->capture_call_outputs || local_x8) && src->pass_entry_vectors &&
                (!src->outgoing_frame_bytes || (lctx.private_stack_bytes &&
                 src->outgoing_frame_bytes == frame_size)) && !input.insts[v.src0].dead &&
                // #10016 / 4937295517, test_forward_captured_x8.
                // Both bridge kinds save X8. The edge-specific check
                // below must still identify the last bank writer.
                (local_x8 || src->captured_x8 == SsaCallSite::CapturedX8::LoadedTarget ||
                 src->captured_x8 == SsaCallSite::CapturedX8::Direct ||
                 (src->sret_value_id < inst_count && !input.insts[src->sret_value_id].dead) ||
                 // #10016 (test_aapcs64_x8_phi_inframe_and_clobber_source): a captured
                 // AAPCS64 local-sret call writes post-call X8 into hex_gp[8], so a
                 // downstream PHI arm reading its X8 clobber can materialize hex_gp[8].
                 (src->capture_call_outputs && src->indirect_result_offset < 0)) &&
                (lhs_ty.ptr_depth || lhs_ty.kind == CTYPE_PTR || (lhs_ty.width_bits == 64u &&
                 (lhs_ty.kind == CTYPE_INT || lhs_ty.kind == CTYPE_UINT)))) {
              if (reaching_call(p) == v.src0 + 1u) {
                // The final bank name is chosen after all local and
                // external declarations are known.
                lctx.needs_gp_bank = true;
                if (!lctx.captured_gp)
                  lctx.captured_gp = builder.make_var(hex::StringView("hex_gp"), CType::ptr_to(CType::u(64u)), pc, stmt_blk);
                if (!lctx.captured_gp) { res.arena_oom = true; return nullptr; }
                auto* lane = builder.make_const_int(8u, CType::u(32u), false, false, pc, stmt_blk);
                auto* bits = builder.make_index(lctx.captured_gp, lane, CType::u(64u), pc, stmt_blk);
                return lctx.required_cast(lhs_ty, bits, pc, stmt_blk);
              }
            }
          }
          const bool dst_vec64 = lhs_ty.ptr_depth == 0u && lhs_ty.kind == CTYPE_CUSTOM &&
              lhs_ty.custom_name == hex::StringView("hex_vec64_t", 11u);
          const bool dst_vec128 = lhs_ty.ptr_depth == 0u && lhs_ty.kind == CTYPE_CUSTOM &&
              lhs_ty.custom_name == hex::StringView("hex_vec128_t", 12u);
          if (dst_vec64 || dst_vec128) {
            CExpr* rhs = lctx.build_val_expr(val_id, 0u);
            if (rhs && rhs->type.equals(lhs_ty)) return rhs;
            CExpr* raw = lctx.vec_u128_operand(val_id, pc, stmt_blk, 0u);
            if (dst_vec64) raw = lctx.required_cast(CType::u(64u), raw, pc, stmt_blk);
            return builder.make_bit_cast(lhs_ty, raw, pc, stmt_blk);
          }
          if (dst_id < inst_count && vec128_wide[dst_id] != 0u) {
            if (lhs_ty.ptr_depth == 0u && lhs_ty.kind == CTYPE_FLOAT &&
                (lhs_ty.width_bits == 32u || lhs_ty.width_bits == 64u)) {
              return lctx.fp_scalar_operand(val_id, lhs_ty.width_bits, pc, stmt_blk, 0u);
            }
            return lctx.vec_u128_operand(val_id, pc, stmt_blk, 0u);
          }
          const uint32_t vid = follow_copies(input.insts, inst_count, val_id);
          // A narrow NEON arm and an ordinary scalar/vector arm must use the
          // same representation-preserving conversion on every PHI edge.
          if (dst_id < inst_count && input.insts[dst_id].reg_class == REG_CLASS_VEC &&
              lhs_ty.ptr_depth == 0u) {
            if ((lhs_ty.kind == CTYPE_UINT || lhs_ty.kind == CTYPE_INT) &&
                (lhs_ty.width_bits == 32u || lhs_ty.width_bits == 64u || lhs_ty.width_bits == 128u)) {
              return lctx.required_cast(lhs_ty, lctx.vec_u128_operand(val_id, pc, stmt_blk, 0u), pc, stmt_blk);
            }
            if (lhs_ty.kind == CTYPE_FLOAT &&
                (lhs_ty.width_bits == 32u || lhs_ty.width_bits == 64u)) {
              return lctx.fp_scalar_operand(val_id, lhs_ty.width_bits, pc, stmt_blk, 0u);
            }
          }
          if (vid < inst_count && vec128_wide[vid] != 0u) {
            if (lhs_ty.ptr_depth == 0u && lhs_ty.kind == CTYPE_FLOAT &&
                (lhs_ty.width_bits == 32u || lhs_ty.width_bits == 64u)) {
              return lctx.vec128_extract_scalar_fp(val_id, lhs_ty.width_bits, pc, stmt_blk, 0u);
            }
            return lctx.required_cast(lhs_ty, lctx.vec_u128_operand(val_id, pc, stmt_blk, 0u), pc, stmt_blk);
          }
          CExpr* rhs = lctx.build_val_expr(val_id, 0u);
          return lctx.coerce_assign_rhs(lhs_ty, rhs, pc, stmt_blk, val_id);
        };
        if (!conflict) {
          for (uint32_t k = 0u; k < n; ++k) {
            CExpr* lhs = lctx.make_var_for_inst(batch_dst[k], pc, stmt_blk);
            const CType lhs_ty = lhs ? lhs->type : CType::unknown();
            CExpr* rhs = build_phi_rhs(batch_dst[k], batch_val[k], lhs_ty);
            if (lhs && lhs->type.ptr_depth == 0u && lhs->type.kind == CTYPE_FLOAT) {
              rhs = lctx.bridge_scalar_fp_bits(rhs, lhs->type.width_bits, pc, stmt_blk);
            }
            CStmt* copy_stmt = builder.make_assign(lhs, rhs, CASSIGN_EQ, pc, stmt_blk);
            if (resume_frame && copy_stmt && batch_dst[k] < input.call_abi->resume_inst_count &&
                input.call_abi->resume_writes[batch_dst[k]]) {
              copy_stmt->resume_write = input.call_abi->resume_writes[batch_dst[k]];
              copy_stmt->source_addr = input.insts[batch_dst[k]].pc;
            }
            arr[w++] = copy_stmt;
          }
        } else {
          for (uint32_t k = 0u; k < n; ++k) {
            const uint32_t dst_id = batch_dst[k];
            uint32_t ti = phi_temp_for_inst[dst_id];
            if (ti == kNoVal) {
              if (res.phi_temp_count >= phi_temp_cap) {
                batch_tmp[k] = kNoVal;
                ++res.unassigned_phi_count;
                continue;
              }
              ti = res.phi_temp_count++;
              PhiTemp& t = phi_temps[ti];
              const char* pre = "__phi_tmp";
              uint32_t len = 0u;
              while (pre[len] != '\0') { t.name[len] = pre[len]; ++len; }
              uint32_t num = ti + 1u;
              char digits[12];
              uint32_t nd = 0u;
              do { digits[nd++] = static_cast<char>('0' + (num % 10u)); num /= 10u; } while (num != 0u && nd < 10u);
              while (nd > 0u && len + 1u < sizeof(t.name)) t.name[len++] = digits[--nd];
              t.name[len] = '\0';
              t.name_len = static_cast<uint16_t>(len);
              const CType dst_upg = (dst_id < inst_count) ? upgraded_var_types_map.get(dst_id) : CType::unknown();
              t.type = (dst_upg.kind != CTYPE_UNKNOWN)
                           ? dst_upg
                           : ((dst_id < inst_count && vec128_wide[dst_id] != 0u &&
                               upgraded_var_types_map.idx[dst_id] == 0u)
                                  ? CType::u(128u)
                                  : resolve_inst_ctype(builder, input.insts, inst_count, dst_id, effective_types, input.call_abi, false));
              phi_temp_for_inst[dst_id] = ti;
            }
            batch_tmp[k] = ti;
            const PhiTemp& t = phi_temps[ti];
            CExpr* tv = builder.make_var(hex::StringView(t.name, t.name_len), t.type, pc, stmt_blk);
            CExpr* rhs = build_phi_rhs(dst_id, batch_val[k], t.type);
            if (t.type.ptr_depth == 0u && t.type.kind == CTYPE_FLOAT) {
              rhs = lctx.bridge_scalar_fp_bits(rhs, t.type.width_bits, pc, stmt_blk);
            }
            arr[w++] = builder.make_assign(tv, rhs, CASSIGN_EQ, pc, stmt_blk);
          }
          for (uint32_t k = 0u; k < n; ++k) {
            if (batch_tmp[k] == kNoVal) continue;
            const PhiTemp& t = phi_temps[batch_tmp[k]];
            CExpr* lhs = lctx.make_var_for_inst(batch_dst[k], pc, stmt_blk);
            CExpr* tv = builder.make_var(hex::StringView(t.name, t.name_len), t.type, pc, stmt_blk);
            CStmt* copy_stmt = builder.make_assign(lhs, tv, CASSIGN_EQ, pc, stmt_blk);
            if (resume_frame && copy_stmt && batch_dst[k] < input.call_abi->resume_inst_count &&
                input.call_abi->resume_writes[batch_dst[k]]) {
              copy_stmt->resume_write = input.call_abi->resume_writes[batch_dst[k]];
              copy_stmt->source_addr = input.insts[batch_dst[k]].pc;
            }
            arr[w++] = copy_stmt;
          }
        }
        res.phi_copy_count += n;
        *out_count = w;
        return arr;
      };

      auto split_edge = [&](uint32_t p, uint32_t s) -> int32_t {
        if (total_blocks >= bc + split_needed) return -1;
        const uint32_t e = total_blocks++;
        StructurerBlock& eb = sblocks[e];
        eb = StructurerBlock{};
        eb.id = e;
        const uint64_t pc = (p < bc)
                                ? (sblocks[p].term_addr != 0ULL ? sblocks[p].term_addr : sblocks[p].addr)
                                : sblocks[s].addr;
        eb.addr = pc;
        eb.term_addr = pc;
        eb.term_op = TERM_BR;
        eb.succ_true = static_cast<int32_t>(s);
        uint32_t cnt = 0u;
        CStmt** arr = build_edge_copies(p, s, e, pc, nullptr, 0u, &cnt);
        if (!arr) return -2;
        eb.stmts = arr;
        eb.stmt_count = cnt;
        ++res.phi_split_edges;
        return static_cast<int32_t>(e);
      };

      bool oom = false;
      if (entry_has_virtual_copies) {
        const int32_t pre = split_edge(kNoVal, input.entry_block);
        if (pre == -2) {
          oom = true;
        } else if (pre >= 0) {
          effective_entry_block = static_cast<uint32_t>(pre);
        } else {
          ++res.unassigned_phi_count;
        }
      }
      uint32_t* phi_args_from = nullptr;  // PHI arguments per predecessor; built on first use
      for (uint32_t p = 0u; p < bc && !oom; ++p) {
        StructurerBlock& sb = sblocks[p];
        if (sb.term_op == TERM_BR) {
          if (sb.succ_true < 0 || static_cast<uint32_t>(sb.succ_true) >= bc || !blk_has_phi[sb.succ_true]) continue;
          if (edge_copy_count(p, static_cast<uint32_t>(sb.succ_true)) == 0u) continue;
          const uint64_t pc = sb.term_addr != 0ULL ? sb.term_addr : sb.addr;
          uint32_t cnt = 0u;
          CStmt** arr = build_edge_copies(p, static_cast<uint32_t>(sb.succ_true), p, pc,
                                          sb.stmts, sb.stmt_count, &cnt);
          if (!arr) { oom = true; break; }
          sb.stmts = arr;
          sb.stmt_count = cnt;
        } else if (sb.term_op == TERM_SWITCH) {
          bool any = false;
          for (uint32_t t = 0u; t < sb.switch_target_count; ++t) {
            const int32_t tg = sb.switch_targets[t].target_block;
            if (tg >= 0 && static_cast<uint32_t>(tg) < bc && blk_has_phi[tg] &&
                edge_copy_count(p, static_cast<uint32_t>(tg)) > 0u) any = true;
          }
          if (sb.switch_default >= 0 && static_cast<uint32_t>(sb.switch_default) < bc &&
              blk_has_phi[sb.switch_default] && edge_copy_count(p, static_cast<uint32_t>(sb.switch_default)) > 0u) {
            any = true;
          }
          if (!any) continue;
          StructurerSwitchTarget* nt = hex::arena_alloc_zeroed<StructurerSwitchTarget>(
              scratch_arena, sb.switch_target_count > 0u ? sb.switch_target_count : 1u);
          if (!nt) { oom = true; break; }
          for (uint32_t t = 0u; t < sb.switch_target_count; ++t) {
            nt[t] = sb.switch_targets[t];
            const int32_t tg = nt[t].target_block;
            if (tg >= 0 && static_cast<uint32_t>(tg) < bc && blk_has_phi[tg] &&
                edge_copy_count(p, static_cast<uint32_t>(tg)) > 0u) {
              const int32_t e = split_edge(p, static_cast<uint32_t>(tg));
              if (e == -2) { oom = true; break; }
              if (e >= 0) nt[t].target_block = e; else ++res.unassigned_phi_count;
            }
          }
          if (oom) break;
          if (sb.switch_default >= 0 && static_cast<uint32_t>(sb.switch_default) < bc &&
              blk_has_phi[sb.switch_default] && edge_copy_count(p, static_cast<uint32_t>(sb.switch_default)) > 0u) {
            const int32_t e = split_edge(p, static_cast<uint32_t>(sb.switch_default));
            if (e == -2) { oom = true; break; }
            if (e >= 0) sblocks[p].switch_default = e; else ++res.unassigned_phi_count;
          }
          sblocks[p].switch_targets = nt;
        } else if (is_multi_succ(sb)) {
          const int32_t st = sb.succ_true;
          const int32_t sf = sb.succ_false;
          int32_t new_t = st;
          int32_t new_f = sf;
          if (st >= 0 && static_cast<uint32_t>(st) < bc && blk_has_phi[st] &&
              edge_copy_count(p, static_cast<uint32_t>(st)) > 0u) {
            const int32_t e = split_edge(p, static_cast<uint32_t>(st));
            if (e == -2) { oom = true; break; }
            if (e >= 0) new_t = e; else ++res.unassigned_phi_count;
            if (sf == st) new_f = new_t;
          }
          if (sf >= 0 && sf != st && static_cast<uint32_t>(sf) < bc && blk_has_phi[sf] &&
              edge_copy_count(p, static_cast<uint32_t>(sf)) > 0u) {
            const int32_t e = split_edge(p, static_cast<uint32_t>(sf));
            if (e == -2) { oom = true; break; }
            if (e >= 0) new_f = e; else ++res.unassigned_phi_count;
          }
          sblocks[p].succ_true = new_t;
          sblocks[p].succ_false = new_f;
        } else {
          // RET / TAILCALL / TRAP / NONE: no successors. A PHI argument that
          // names such a block as predecessor cannot be honoured.
          if (!phi_args_from) {
            phi_args_from = hex::arena_alloc_zeroed<uint32_t>(scratch_arena, bc);
            if (!phi_args_from) { oom = true; break; }
            for (uint32_t i = 0u; i < inst_count; ++i) {
              const IrInst& ph = input.insts[i];
              if (!phi_copyable(i) || !input.phi_args) continue;
              for (uint32_t k = 0u; k < ph.phi_cnt; ++k) {
                const uint32_t a = ph.phi_off + k;
                if (a < input.phi_arg_count && input.phi_args[a].pred_blk < bc &&
                    input.phi_args[a].val != kNoVal) {
                  ++phi_args_from[input.phi_args[a].pred_blk];
                }
              }
            }
          }
          res.unassigned_phi_count += phi_args_from[p];
        }
      }
      if (oom || builder.oom()) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
    }
  }

  // Patch recursive self-calls with any callee-saved in_x*/in_v* parameters
  // that the function body reads as data. Runs after out-of-SSA and before
  // Stage 6 local declarations so referenced values are declared 1-to-1.
  if (self_call_count > 0u && self_calls) {
    auto find_call_snap = [&](uint32_t call_inst) -> const SsaCallRegSnapshot* {
      if (!input.call_snaps) return nullptr;
      for (uint32_t s = 0u; s < input.call_snap_count; ++s) {
        if (input.call_snaps[s].call_inst == call_inst) return &input.call_snaps[s];
      }
      return nullptr;
    };

    uint8_t prev_used[kSlotV0 + 32u] = {};
    for (uint32_t iter = 0u; iter <= kSlotV0 + 32u; ++iter) {
      for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) prev_used[sl] = callee_in_used[sl];
      uint32_t extra = 0u;
      for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
        if (callee_in_used[sl] != 0u) ++extra;
      }
      if (extra == 0u) break;

      // Probe build_val_expr for each self_call to stabilize callee_in_used first.
      bool changed = false;
      for (uint32_t c = 0u; c < self_call_count; ++c) {
        const SsaCallRegSnapshot* snap = find_call_snap(self_calls[c].call_inst_idx);
        if (!snap) continue;
        for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
          if (prev_used[sl] == 0u) continue;
          uint32_t v_id = kNoVal;
          if (sl >= kSlotX0 && sl < kSlotX0 + kCallSnapGpRegs) v_id = snap->gp[sl - kSlotX0];
          else if (sl >= kSlotV0 && sl < kSlotV0 + kCallSnapVecRegs) v_id = snap->vec[sl - kSlotV0];
          if (v_id != kNoVal && v_id < inst_count && input.insts[v_id].dead == 0u &&
              input.insts[v_id].op != OP_CALL_CLOBBER) {
            (void)lctx.build_val_expr(v_id, 0u);
          }
        }
      }
      for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
        if (callee_in_used[sl] != prev_used[sl]) { changed = true; break; }
      }
      if (!changed) break;
    }

    uint32_t extra = 0u;
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
      if (callee_in_used[sl] != 0u) ++extra;
    }
    if (extra > 0u) {
      for (uint32_t c = 0u; c < self_call_count; ++c) {
        CExpr* ce = self_calls[c].call_expr;
        if (!ce) continue;
        const SsaCallRegSnapshot* snap = find_call_snap(self_calls[c].call_inst_idx);
        const uint32_t old_argc = ce->arg_count;
        CExpr** new_args = builder.alloc_zero<CExpr*>(old_argc + extra);
        if (!new_args) {
          res.arena_oom = true;
          res.arena_bytes_used = out_arena.used() - arena_start;
          return res;
        }
        for (uint32_t a = 0u; a < old_argc; ++a) new_args[a] = ce->args[a];
        uint32_t w = old_argc;
        const uint64_t pc = ce->source_addr;
        const uint32_t blk = ce->source_block;
        for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
          if (callee_in_used[sl] == 0u) continue;
          uint32_t v_id = kNoVal;
          if (snap) {
            if (sl >= kSlotX0 && sl < kSlotX0 + kCallSnapGpRegs) v_id = snap->gp[sl - kSlotX0];
            else if (sl >= kSlotV0 && sl < kSlotV0 + kCallSnapVecRegs) v_id = snap->vec[sl - kSlotV0];
          }
          if (v_id == kNoVal || v_id >= inst_count || input.insts[v_id].dead != 0u ||
              input.insts[v_id].op == OP_CALL_CLOBBER) {
            // #10016, corpus 4377, test_wp4_fp_gap_nonrecursive_and_self_arity_with_callee_in.
            // A recursive invocation may lack a snapshot of an incoming
            // saved GP register. Keep its argument position explicit in
            // Display without claiming it still contains the entry value.
            ++res.unknown_arg_count;
            if (config.display_abi_gaps && sl >= kSlotX0 + 19u && sl <= kSlotX0 + 28u) {
              lctx.unknown_gp_arg = true;
              ++res.annotated_arg_count;
              new_args[w++] = builder.make_var("__unknown_gp", CType::u(64u), pc, blk);
            } else if (config.display_abi_gaps && sl >= kSlotV0 + 8u && sl <= kSlotV0 + 15u) {
              // #10016 / 4934517615, test_display_local_hfa_candidates.
              // BL self after changing D10 cannot reuse the entry D10.
              ++res.annotated_arg_count;
              new_args[w++] = builder.make_var(lctx.unknown_fp_label(64u), CType::f(64u), pc, blk);
            } else {
              new_args[w++] = builder.make_var(hex::StringView("?", 1u), CType::unknown(), pc, blk);
            }
            continue;
          }
          CExpr* arg_e = lctx.build_val_expr(v_id, 0u);
          if (!reg_slot_is_vec(sl)) {
            arg_e = lctx.integer_register_bits(arg_e, pc, blk);
            arg_e = lctx.required_cast(CType::u(64u), arg_e, pc, blk);
          } else {
            if (arg_e && arg_e->type.ptr_depth == 0u && arg_e->type.kind == CTYPE_FLOAT &&
                arg_e->type.width_bits == 64u) {
              // Exact double match for in_v*.
            } else if (arg_e && arg_e->type.ptr_depth == 0u &&
                       (arg_e->type.kind == CTYPE_UINT || arg_e->type.kind == CTYPE_INT) &&
                       arg_e->type.width_bits == 64u) {
              arg_e = builder.make_bit_cast(CType::f(64u), arg_e, pc, blk);
            } else {
              ++res.unknown_arg_count;
              arg_e = builder.make_var(hex::StringView("?", 1u), CType::unknown(), pc, blk);
            }
          }
          new_args[w++] = arg_e;
        }
        ce->args = new_args;
        ce->arg_count = w;
      }
      if (self_arity != kNoVal) self_arity += extra;
    }
  }

  // ---------------------------------------------------------------------------
  // Stage 5: Region-Based CFG Structuring
  // ---------------------------------------------------------------------------
  StructurerCfg scfg{};
  scfg.blocks = sblocks;
  scfg.block_count = total_blocks;
  scfg.entry_block = effective_entry_block;

  auto structure_options = config.structurer;
  structure_options.compact_display = config.display_abi_gaps;
  res.structurer = structure_cfg(builder, scfg, structure_options);
  if (builder.oom() || !res.structurer.ok) {
    res.arena_oom = builder.oom() || (res.structurer.degrade_reason == STRUCT_DEGRADE_ARENA_OOM);
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  // ---------------------------------------------------------------------------
  // Stage 6: Assemble CFuncAst (header + params + materialized locals) & Print
  // ---------------------------------------------------------------------------
  // REG-UNUSED-CALL-LOCAL (test_ir_emit_dependencies_native): BL f; MOV
  // W0,#0; RET emits the call but never constructs its result variable.
  // Keep materialization through out-of-SSA so an implicit read cannot
  // inline a second call. Only now omit untouched generated declarations.
  // Frame shims also read carry names directly, outside make_var_for_inst.
  auto declare_local = [&](const IrVarNameEntry& ve) {
    const uint32_t id = ve.inst_idx;
    if (ve.kind != IR_VAR_LOCAL || id >= inst_count || !materialized[id]) return false;
    if (entry_frame || local_refs[id] != LocalRef::None || use_counts[id] ||
        ve.renamed_by_user || ve.named_by_til || (input.user_ctx && input.user_ctx->var_type_count)) return true;
    const auto& ins = input.insts[id];
    if (ins.op == OP_CALL || ins.op == OP_ICALL) {
      // REG-AGGREGATE-CALL-LOCAL (test_ir_c_abi_restoration_native):
      // BL returning three vectors, then BL overwriting V0. The printer
      // withholds unsupported aggregate prototypes, so this local may be
      // the only record of the ABI return type in diagnostic output.
      const auto* site = find_call_site(input.call_abi, id);
      using Kind = hex::decomp::ir::CallReturnKind;
      return site && site->has_proto &&
          (site->abi.ret.kind == Kind::HFA_HVA || site->abi.ret.kind == Kind::GPR2 || site->abi.ret.is_aggregate);
    }
    return !(ins.op == OP_NEON_INTRINSIC && is_lowered_neon_store_subop(ins.subop));
  };
  uint32_t unnamed_local_count = 0u;
  if (local_refs) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (local_refs[i] == LocalRef::Unnamed) ++unnamed_local_count;
    }
  }
  // #10016, test_x8_active_fp_input. STR D0,[X2] before BL reads
  // D0 locally and also forwards it. Binding both a scalar and an HVA
  // parameter shifts the physical bank. Extract local views once at entry.
  auto bank_view = [&](const IrVarNameEntry& ve) {
    return lctx.forward_entry_vectors && ve.kind == IR_VAR_PARAM &&
           ve.slot >= kSlotV0 && ve.slot < kSlotV0 + 8u;
  };
  // #10016 / 4937306206, test_loaded_x8_paths. LDR X8; BLR X8
  // needs no entry X8, but a conditional STR X0,[X19] still needs
  // the physical X19. Appending a C parameter would read caller SP.
  if (!self_call_count && !recursive_entry && lctx.forward_entry_vectors &&
      lctx.needs_gp_bank && (lctx.captured_gp || lctx.forward_captured_x8)) {
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl)
      if (callee_in_used[sl]) lctx.entry_stub_saves_x8 = true;
  }
  // #10016 (Round 4 Priority 1, corpus 526 / x8.tsv / inspect.csv 53/53):
  // In Recompile mode, physical X8 is never passed in X0..X7 or [sp,#0] by
  // AAPCS64/Darwin callers. Route entry X8 through hex_entry_x8 + __asm__
  // entry stub for non-recursive functions even without forward_entry_vectors.
  if (!config.display_abi_gaps && !self_call_count && !recursive_entry && !input.hfa_count && !resume_frame) {
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.kind == IR_VAR_PARAM && ve.slot == kSlotX0 + 8u &&
          ve.inst_idx < inst_count && input.insts[ve.inst_idx].op == OP_PARAM &&
          input.insts[ve.inst_idx].reg_class == REG_CLASS_GP &&
          input.insts[ve.inst_idx].imm == 8u) {
        lctx.entry_stub_saves_x8 = true;
        break;
      }
    }
  }
  // #10016 / 4936074143, test_vector_entry_x8_local_view.
  // STR X0,[X8] and a BL may both read the original X8 (corpus
  // 2334). A ninth integer parameter would read the caller's stack.
  auto entry_x8_view = [&](const IrVarNameEntry& ve) {
    return lctx.entry_stub_saves_x8 && ve.kind == IR_VAR_PARAM && ve.slot == kSlotX0 + 8u &&
           ve.inst_idx < inst_count && input.insts[ve.inst_idx].op == OP_PARAM &&
           input.insts[ve.inst_idx].reg_class == REG_CLASS_GP && input.insts[ve.inst_idx].imm == 8u;
  };
  uint32_t param_count = lctx.forward_entry_vectors ? 2u : 0u;
  if (lctx.void_receiver != kNoVal) ++param_count;
  uint32_t extra_saved_locals = 0u;
  for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
    if (lctx.entry_value_used[sl]) ++extra_saved_locals;
    if (callee_saved_local_used[sl] != 0u) ++extra_saved_locals;
  }
  uint32_t local_count = (promote_sp ? stack_slot_count : 0u) +
                         res.phi_temp_count + (frame_size != 0u && !entry_frame ? 1u : 0u) +
                         unnamed_local_count + extra_atomic_count + extra_call_ret_count + extra_saved_locals;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    if (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) {
      if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) continue;
      if (bank_view(ve) || entry_x8_view(ve)) ++local_count;
      else ++param_count;
    } else if (declare_local(ve)) {
      ++local_count;
    }
  }

  // A Q-register parameter crosses the function boundary as hex_vec128_t, which
  // AAPCS64 passes in q0..q7. unsigned __int128 would be passed in an X pair.
  // The body keeps its unsigned __int128 view in a local copy of the bits.
  auto is_vec128_param = [&](uint32_t idx) -> bool {
    return idx < inst_count && input.insts[idx].op == OP_PARAM &&
           input.insts[idx].reg_class == REG_CLASS_VEC && input.insts[idx].width == 128u;
  };
  // #10016 (R15 Role P, corpus 1920): A narrow GP parameter (<64-bit) forwarded
  // through arm64_x8_gp_inputs must cross the AAPCS64 boundary as uint64_t so the
  // upper 32 bits are preserved for the bridge callee, while the body reads a
  // narrowed local alias with the inferred type.
  auto resolve_param_ty = [&](uint32_t idx) -> CType {
    const CType idx_upg = (idx < inst_count) ? upgraded_var_types_map.get(idx) : CType::unknown();
    return (idx_upg.kind != CTYPE_UNKNOWN)
               ? idx_upg
               : ((idx < inst_count && vec128_wide[idx] != 0u &&
                   upgraded_var_types_map.idx[idx] == 0u)
                      ? CType::u(128u)
                      : resolve_inst_ctype(builder, input.insts, inst_count, idx, input.types, input.call_abi, false));
  };
  auto is_narrow_bridge_gp_param = [&](const IrVarNameEntry& ve, const CType& ty) -> bool {
    if (config.display_abi_gaps || resume_frame || self_call_count ||
        ve.kind != IR_VAR_PARAM || bank_view(ve) || entry_x8_view(ve))
      return false;
    if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) return false;
    if (ve.slot < kSlotX0 || ve.slot > kSlotX0 + 7u) return false;
    if ((lctx.bridge_gp_inputs & (1u << (ve.slot - kSlotX0))) == 0u) return false;
    return ty.ptr_depth == 0u && (ty.kind == CTYPE_INT || ty.kind == CTYPE_UINT) &&
           ty.width_bits < 64u;
  };
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    if (ve.kind == IR_VAR_PARAM && !bank_view(ve) && is_vec128_param(ve.inst_idx)) {
      ++local_count;
    } else if (ve.kind == IR_VAR_PARAM && !bank_view(ve) && !entry_x8_view(ve) &&
               ve.slot >= kSlotX0 && ve.slot <= kSlotX0 + 7u &&
               (lctx.bridge_gp_inputs & (1u << (ve.slot - kSlotX0))) != 0u &&
               is_narrow_bridge_gp_param(ve, resolve_param_ty(ve.inst_idx))) {
      ++local_count;
    }
  }
  CDecl* params = (param_count > 0u) ? builder.alloc_zero<CDecl>(param_count) : nullptr;
  CDecl* locals = (local_count > 0u) ? builder.alloc_zero<CDecl>(local_count) : nullptr;
  if ((param_count > 0u && !params) || (local_count > 0u && !locals)) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  uint32_t next_hfa_slot = kSlotX0;
  uint32_t pi = 0u;
  uint32_t li = 0u;
  for (uint32_t i = 0u; i < name_table.var_count; ++i) {
    const IrVarNameEntry& ve = name_table.vars[i];
    const uint32_t idx = ve.inst_idx;
    if ((promote_sp || frame_size != 0u) && (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) &&
        idx == entry_sp_id) {
      continue;
    }
    const CType idx_upg = (idx < inst_count) ? upgraded_var_types_map.get(idx) : CType::unknown();
    const CType ty = (idx_upg.kind != CTYPE_UNKNOWN)
                         ? idx_upg
                         : ((idx < inst_count && vec128_wide[idx] != 0u &&
                             upgraded_var_types_map.idx[idx] == 0u)
                                ? CType::u(128u)
                                : resolve_inst_ctype(builder, input.insts, inst_count, idx, effective_types, input.call_abi, false));
    const uint64_t pc = (idx < inst_count) ? input.insts[idx].pc : 0ULL;
    const uint32_t blk = (idx < inst_count) ? input.insts[idx].block : kNoVal;
    const hex::StringView nm(ve.final_name, ve.final_name_len);

    // #10016 / 4933824706, test_display_local_hfa_candidates.
    // STR Q0,[X0]; LDR X1,[SP] leaves in_sp in the C signature.
    // Neither X1 nor the stub's adjusted SP is the incoming SP.
    // Before padding gaps, require ordered X0..7 and V0..7 inputs in
    // their original banks. Captured D8..15 are appended separately.
    if (input.hfa_count && (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL)) {
      const bool gp = ve.slot <= kSlotX0 + 7u &&
          (ty.ptr_depth || ty.kind == CTYPE_PTR ||
           ((ty.kind == CTYPE_UINT || ty.kind == CTYPE_INT) && ty.width_bits <= 64u));
      const bool fp = ve.slot >= kSlotV0 && ve.slot <= kSlotV0 + 7u && !ty.ptr_depth &&
          (ty.kind == CTYPE_FLOAT || (is_vec128_param(idx) && ty.kind == CTYPE_UINT && ty.width_bits == 128u));
      if (ve.kind != IR_VAR_PARAM || idx == entry_sp_id || ve.slot < next_hfa_slot ||
          (!gp && !fp)) ++res.unhandled_op_count;
      next_hfa_slot = ve.slot + 1u;
    }
    if (entry_x8_view(ve)) {
      if (!ty.ptr_depth && ty.kind != CTYPE_PTR &&
          !((ty.kind == CTYPE_INT || ty.kind == CTYPE_UINT) && ty.width_bits == 64u)) {
        ++res.unhandled_op_count;
        continue;
      }
      auto* raw = builder.make_var(hex::StringView("hex_entry_x8"), CType::ptr_to(CType::void_t()), pc, blk);
      // #10016 / 4936351945, test_entry_symbol_collisions. Only the
      // private input follows a rename, never an external symbol.
      if (raw) raw->flags |= kCExprFlagEntryX8;
      locals[li++] = builder.make_decl(nm, ty, lctx.required_cast(ty, raw, pc, blk), {}, pc, blk, false);
    } else if (bank_view(ve)) {
      if (ty.ptr_depth || (ty.width_bits != 32u && ty.width_bits != 64u && ty.width_bits != 128u)) {
        ++res.unhandled_op_count;
        continue;
      }
      uint16_t bit = 0u;
      const auto group = ret_struct_ctype(kRetPlanHvaV128, 4u, &bit);
      const uint32_t r = ve.slot - kSlotV0;
      const char field[] = {'v', static_cast<char>('0' + r % 4u)};
      auto* bank = builder.make_var(LoweringCtx::entry_vectors[r / 4u], group, pc, blk);
      auto* lane = builder.make_field(bank, hex::StringView(field, 2u), false,
          CType::custom(hex::StringView("hex_vec128_t", 12u), 128u), pc, blk);
      CExpr* view = builder.make_bit_cast(CType::u(128u), lane, pc, blk);
      if (ty.width_bits < 128u) view = lctx.required_cast(CType::u(ty.width_bits), view, pc, blk);
      if (ty.kind != CTYPE_UINT) view = builder.make_bit_cast(ty, view, pc, blk);
      locals[li++] = builder.make_decl(nm, ty, view, {}, pc, blk, false);
    } else if (ve.kind == IR_VAR_PARAM && is_vec128_param(idx) &&
        ty.ptr_depth == 0u && ty.kind == CTYPE_UINT && ty.width_bits == 128u) {
      const CType vty = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
      char qb[96];
      uint32_t qn = 0u;
      for (; qn < nm.size() && qn + 3u < sizeof(qb); ++qn) qb[qn] = nm.data()[qn];
      qb[qn++] = '_'; qb[qn++] = 'q';
      if (name_table_has_name(&name_table, qb, qn)) {
        ++res.unhandled_op_count;
        params[pi++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, true);
        continue;
      }
      const hex::StringView qname = builder.clone_str(hex::StringView(qb, qn));
      params[pi++] = builder.make_decl(qname, vty, nullptr, {}, pc, blk, true);
      CExpr* bits = builder.make_bit_cast(ty, builder.make_var(qname, vty, pc, blk), pc, blk);
      locals[li++] = builder.make_decl(nm, ty, bits, {}, pc, blk, false);
    } else if (is_narrow_bridge_gp_param(ve, ty)) {
      char gb[96];
      uint32_t gn = 0u;
      for (; gn < nm.size() && gn + 4u < sizeof(gb); ++gn) gb[gn] = nm.data()[gn];
      gb[gn++] = '_'; gb[gn++] = 'g'; gb[gn++] = 'p';
      if (name_table_has_name(&name_table, gb, gn)) {
        ++res.unhandled_op_count;
        params[pi++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, true);
        continue;
      }
      const hex::StringView gname = builder.clone_str(hex::StringView(gb, gn));
      params[pi++] = builder.make_decl(gname, CType::u(64u), nullptr, {}, pc, blk, true);
      CExpr* narrowed = lctx.required_cast(ty, builder.make_var(gname, CType::u(64u), pc, blk), pc, blk);
      locals[li++] = builder.make_decl(nm, ty, narrowed, {}, pc, blk, false);
    } else if (lctx.void_receiver != kNoVal && idx == lctx.void_receiver) {
      const auto receiver_type = ve.renamed_by_user ? ty : CType::custom("id", 64u);
      params[pi++] = builder.make_decl(nm, receiver_type, nullptr, {}, pc, blk, true);
      params[pi++] = builder.make_decl(lctx.void_selector, CType::custom("SEL", 64u), nullptr, {}, pc, blk, true);
    } else if (ve.kind == IR_VAR_PARAM || ve.kind == IR_VAR_SWIFT_SPECIAL) {
      params[pi++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, true);
    } else if (declare_local(ve)) {
      locals[li++] = builder.make_decl(nm, ty, nullptr, {}, pc, blk, false);
    }
  }
  if (lctx.forward_entry_vectors) {
    uint16_t bit = 0u;
    const CType group = ret_struct_ctype(kRetPlanHvaV128, 4u, &bit);
    ret_typedef_mask |= bit;
    for (const auto& name : LoweringCtx::entry_vectors) {
      if (name_table_has_name(&name_table, name.data(), name.size())) ++res.unhandled_op_count;
      params[pi++] = builder.make_decl(name, group, nullptr, {}, 0u, input.entry_block, true);
    }
  }
  if (promote_sp && stack_slots) {
    for (uint32_t s = 0u; s < stack_slot_count; ++s) {
      const hex::StringView nm(stack_slots[s].name, stack_slots[s].name_len);
      locals[li++] = builder.make_decl(nm, stack_slots[s].type, nullptr, {}, 0ULL, input.entry_block, false);
    }
  }
  if (frame_size != 0u && !entry_frame) {
    // #10016 / 4931960300, 4932158615, 4932158867, test_sparse_stack_window.
    // The bridge already reserves the entire logical frame. A second
    // large array can exhaust SP, and longjmp bypasses heap cleanup.
    // Keep just the proven private prefix in automatic storage.
    const uint64_t storage = lctx.compact_frame() ? lctx.private_stack_bytes : frame_size;
    char fbuf[40];
    const char* pre = "stack_frame[";
    uint32_t n = 0u;
    while (pre[n] != '\0') { fbuf[n] = pre[n]; ++n; }
    char d[24]; uint32_t nd = 0u; uint64_t v = storage;
    do { d[nd++] = static_cast<char>('0' + (v % 10u)); v /= 10u; } while (v != 0u && nd < 20u);
    while (nd > 0u) fbuf[n++] = d[--nd];
    fbuf[n++] = ']';
    locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(fbuf, n)), CType::u(8u), nullptr, {}, 0ULL,
                                     input.entry_block, false);
  }
  for (uint32_t t = 0u; t < res.phi_temp_count && phi_temps; ++t) {
    const hex::StringView nm(phi_temps[t].name, phi_temps[t].name_len);
    locals[li++] = builder.make_decl(nm, phi_temps[t].type, nullptr, {}, 0ULL, input.entry_block, false);
  }
  if (local_refs) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (local_refs[i] != LocalRef::Unnamed) continue;
      char ubuf[32];
      const uint32_t un = format_unique_temp_name(&name_table, i, ubuf, sizeof(ubuf));
      const CType i_upg = upgraded_var_types_map.get(i);
      const CType uty = (i_upg.kind != CTYPE_UNKNOWN)
                            ? i_upg
                            : ((vec128_wide[i] != 0u && upgraded_var_types_map.idx[i] == 0u)
                                   ? CType::u(128u)
                                   : resolve_inst_ctype(builder, input.insts, inst_count, i, effective_types, input.call_abi, false));
      locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(ubuf, un)), uty, nullptr, {}, input.insts[i].pc, input.insts[i].block, false);
    }
  }
  if (extra_atomic_decls) {
    for (uint32_t k = 0u; k < extra_atomic_count; ++k) {
      locals[li++] = extra_atomic_decls[k];
    }
  }
  if (extra_call_ret_decls) {
    for (uint32_t k = 0u; k < extra_call_ret_count; ++k) {
      locals[li++] = extra_call_ret_decls[k];
    }
  }
  for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
    if (!lctx.entry_value_used[sl]) continue;
    const bool vec = reg_slot_is_vec(sl);
    const uint32_t num = vec ? sl - kSlotV0 : sl - kSlotX0;
    const CType raw = vec ? CType::f(64u) : CType::u(64u);
    const CType ty = !vec && callee_in_types[sl].is_known() ? callee_in_types[sl] : raw;
    CExpr* reg = builder.make_const_int(num, CType::u(32u), false, false, 0ULL, input.entry_block);
    char nb[8] = {'i', 'n', '_', vec ? 'v' : 'x'};
    uint32_t n = 4u;
    if (num >= 10u) nb[n++] = static_cast<char>('0' + num / 10u);
    nb[n++] = static_cast<char>('0' + num % 10u);
    const hex::StringView local(nb, n);
    const auto helper = vec ? hex::StringView("__hex_entry_fp_register") : hex::StringView("__hex_entry_register");
    if (name_table_has_name(&name_table, helper.data(), helper.size()) ||
        name_table_has_name(&name_table, local.data(), local.size())) {
      ++res.unhandled_op_count; // Never rebind an existing identifier to an implicit input.
    }
    CExpr* entry = builder.make_call(helper, &reg, 1u, raw, 0ULL, input.entry_block);
    if (!ty.equals(raw)) entry = lctx.required_cast(ty, entry, 0ULL, input.entry_block);
    locals[li++] = builder.make_decl(local, ty, entry, {}, 0ULL, input.entry_block, false);
  }
  if (extra_saved_locals > 0u) {
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
      if (callee_saved_local_used[sl] == 0u) continue;
      char nb[20];
      uint32_t n = 0u;
      const bool vec = reg_slot_is_vec(sl);
      nb[n++] = 's'; nb[n++] = 'a'; nb[n++] = 'v'; nb[n++] = 'e'; nb[n++] = 'd'; nb[n++] = '_';
      nb[n++] = vec ? 'v' : 'x';
      uint32_t num = vec ? (sl - kSlotV0) : (sl - kSlotX0);
      if (num >= 10u) nb[n++] = static_cast<char>('0' + num / 10u);
      nb[n++] = static_cast<char>('0' + num % 10u);
      const CType sty = vec ? CType::f(64u) : CType::u(64u);
      locals[li++] = builder.make_decl(builder.clone_str(hex::StringView(nb, n)), sty,
                                       builder.make_const_int(0ULL, sty, false, false, 0ULL, input.entry_block),
                                       {}, 0ULL, input.entry_block, false);
    }
  }

  // Keep argument positions: if a1..aN are missing below the highest used
  // GP argument register, add unused placeholders so a2 stays the 2nd param.
  {
    uint32_t max_gp = 0u;   // highest x-register index + 1 among params
    // #10016, test_frame_gp_alias. If X7 holds an address, the
    // private FP/LR inputs still follow eight public GP positions.
    if (frame_gp_mask && lctx.private_stack_bytes) max_gp = 8u;
    uint32_t have_mask = 0u;
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.kind != IR_VAR_PARAM || ve.slot > kSlotX0 + 7u) continue;
      if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) continue;
      const uint32_t r = ve.slot - kSlotX0;
      have_mask |= (1u << r);
      if (r + 1u > max_gp) max_gp = r + 1u;
    }
    // #10016 / 4927999910: a loop can reach BL with entry X7 on
    // the first iteration only. Preserve its position even after DCE.
    for (uint32_t r = max_gp; r < 8u; ++r)
      if (lctx.bridge_gp_inputs & (1u << r)) max_gp = r + 1u;
    uint32_t gaps = 0u;
    for (uint32_t r = 0u; r < max_gp; ++r) {
      if ((have_mask & (1u << r)) == 0u) ++gaps;
    }
    if (gaps > 0u) {
      CDecl* np = builder.alloc_zero<CDecl>(pi + gaps);
      if (!np) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      uint32_t w = 0u;
      uint32_t next_existing = 0u;
      for (uint32_t r = 0u; r < max_gp; ++r) {
        if ((have_mask & (1u << r)) != 0u) {
          np[w++] = params[next_existing++];
        } else {
          char nb[8];
          nb[0] = 'a';
          nb[1] = static_cast<char>('1' + r);
          np[w++] = builder.make_decl(builder.clone_str(hex::StringView(nb, 2u)), CType::u(64u), nullptr, {},
                                      0ULL, input.entry_block, true);
        }
      }
      while (next_existing < pi) np[w++] = params[next_existing++];
      params = np;
      pi = w;
    }
  }

  // Preserve FP register positions. A missing scalar width is supported
  // only when all recursive call operands provide consistent evidence.
  uint32_t deferred_display_fp_unk = 0u;
  {
    uint32_t gp_count = 0u, fp_count = 0u, fp_mask = 0u;
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.kind != IR_VAR_PARAM || bank_view(ve)) continue;
      if (ve.slot <= kSlotX0 + 7u) {
        const uint32_t n = ve.slot - kSlotX0 + 1u;
        if (n > gp_count) gp_count = n;
      } else if (ve.slot >= kSlotV0 && ve.slot <= kSlotV0 + 7u) {
        const uint32_t r = ve.slot - kSlotV0;
        fp_mask |= 1u << r;
        if (r + 1u > fp_count) fp_count = r + 1u;
      }
    }
    uint32_t gaps = 0u;
    for (uint32_t r = 0u; r < fp_count; ++r)
      if ((fp_mask & (1u << r)) == 0u) ++gaps;
    if (gaps > 0u) {
      CDecl* np = builder.alloc_zero<CDecl>(pi + gaps);
      if (!np) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      uint32_t w = 0u, existing = 0u;
      while (existing < gp_count && existing < pi) np[w++] = params[existing++];
      for (uint32_t r = 0u; r < fp_count; ++r) {
        if ((fp_mask & (1u << r)) != 0u) {
          if (existing < pi) np[w++] = params[existing++];
          else ++res.unknown_arg_count;
        } else {
          const uint8_t width = self_fp_widths[r];
          CType pty = CType::f(64u);
          if (width == 32u || width == 64u) {
            pty = CType::f(width);
          } else if (width == 128u) {
            pty = CType::custom(hex::StringView("hex_vec128_t", 12u), 128u);
          } else if (width == 164u) {
            pty = CType::custom(hex::StringView("hex_vec64_t", 11u), 64u);
          } else if (self_arity != kNoVal) {
            ++res.unknown_arg_count;
          }
          char nb[32];
          nb[0] = 'f'; nb[1] = 'a'; nb[2] = static_cast<char>('1' + r);
          uint32_t n = 3u;
          if (name_table_has_name(&name_table, nb, n))
            n = format_unique_temp_name(&name_table, kSlotV0 + r, nb, sizeof(nb));
          np[w++] = builder.make_decl(builder.clone_str(hex::StringView(nb, n)),
                                      pty, nullptr, {},
                                      0ULL, input.entry_block, true);
        }
      }
      while (existing < pi) np[w++] = params[existing++];
      params = np;
      pi = w;
    }
    // C implicit conversion of a mismatched FP argument can change register
    // bits. Check occupied positions as well as the inferred placeholders.
    if (self_arity != kNoVal) {
      for (uint32_t r = 0u; r < fp_count; ++r) {
        if (gp_count + r >= pi) { ++res.unknown_arg_count; continue; }
        const CType& ty = params[gp_count + r].type;
        const uint8_t sw = self_fp_widths[r];
        const bool fp_ok =
            ty.ptr_depth == 0u &&
            ((sw == 32u || sw == 64u)
                 ? (ty.kind == CTYPE_FLOAT && ty.width_bits == sw)
                 : (sw == 128u
                        ? ((ty.kind == CTYPE_UINT && ty.width_bits == 128u) ||
                           (ty.kind == CTYPE_CUSTOM && ty.width_bits == 128u &&
                            ty.custom_name == hex::StringView("hex_vec128_t", 12u)))
                        : (sw == 164u && ty.kind == CTYPE_CUSTOM && ty.width_bits == 64u &&
                           ty.custom_name == hex::StringView("hex_vec64_t", 11u))));
        if (!fp_ok) {
          if (config.display_abi_gaps && sw == 0u) {
            ++deferred_display_fp_unk;
          } else {
            ++res.unknown_arg_count;
          }
        }
      }
    }
  }

  // Entry values of callee-saved registers that the body reads as data.
  {
    uint32_t extra = 0u;
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) extra += callee_in_used[sl] != 0u ? 1u : 0u;
    if (extra > 0u) {
      CDecl* np = builder.alloc_zero<CDecl>(pi + extra);
      if (!np) {
        res.arena_oom = true;
        res.arena_bytes_used = out_arena.used() - arena_start;
        return res;
      }
      for (uint32_t k = 0u; k < pi; ++k) np[k] = params[k];
      uint32_t w = pi;
      for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
        if (callee_in_used[sl] == 0u) continue;
        char nb[16];
        uint32_t n = 0u;
        const bool vec = reg_slot_is_vec(sl);
        nb[n++] = 'i'; nb[n++] = 'n'; nb[n++] = '_'; nb[n++] = vec ? 'v' : 'x';
        uint32_t num = vec ? (sl - kSlotV0) : (sl - kSlotX0);
        if (num >= 10u) nb[n++] = static_cast<char>('0' + num / 10u);
        nb[n++] = static_cast<char>('0' + num % 10u);
        const CType in_ty = (!vec && callee_in_types[sl].is_known())
                                ? callee_in_types[sl]
                                : (vec ? CType::f(64u) : CType::u(64u));
        np[w++] = builder.make_decl(builder.clone_str(hex::StringView(nb, n)),
                                    in_ty, nullptr, {}, 0ULL, input.entry_block, true);
      }
      params = np;
      pi = w;
    }
  }

  // #10016 (Display-only): when a self-recursive function reads non-ABI entry
  // registers (e.g. in_x8, in_x11, in_sp), those parameters sit between the ABI
  // params and trailing callee-saved in_x*/in_v* params. Insert explicit
  // __unknown_gp/__unknown_fp placeholders at those positions so self-calls
  // align 1-to-1 with params and report explicit unknown-argument loss.
  if (config.display_abi_gaps && self_arity != kNoVal && self_arity < pi &&
      self_calls && self_call_count > 0u && params) {
    uint32_t callee_extra = 0u;
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
      if (callee_in_used[sl] != 0u) ++callee_extra;
    }
    uint32_t non_abi_entry = 0u;
    uint32_t abi_gp = 0u, abi_fp = 0u;
    for (uint32_t i = 0u; i < name_table.var_count; ++i) {
      const IrVarNameEntry& ve = name_table.vars[i];
      if (ve.kind != IR_VAR_PARAM || bank_view(ve)) continue;
      if ((promote_sp || frame_size != 0u) && ve.inst_idx == entry_sp_id) continue;
      if (ve.slot <= kSlotX0 + 7u) {
        const uint32_t n = ve.slot - kSlotX0 + 1u;
        if (n > abi_gp) abi_gp = n;
        continue;
      }
      if (ve.slot >= kSlotV0 && ve.slot <= kSlotV0 + 7u) {
        const uint32_t n = ve.slot - kSlotV0 + 1u;
        if (n > abi_fp) abi_fp = n;
        continue;
      }
      ++non_abi_entry;
    }
    if (frame_gp_mask && lctx.private_stack_bytes && abi_gp < 8u) abi_gp = 8u;
    for (uint32_t r = abi_gp; r < 8u; ++r)
      if (lctx.bridge_gp_inputs & (1u << r)) abi_gp = r + 1u;
    const uint32_t missing = pi - self_arity;
    const bool can_pad_missing =
        (non_abi_entry > 0u && self_arity + non_abi_entry == pi) ||
        (self_arity >= callee_extra && missing <= abi_gp + abi_fp + non_abi_entry &&
         (abi_fp > 0u || non_abi_entry > 0u || self_arity - callee_extra < abi_gp));
    if (can_pad_missing && callee_extra + missing <= pi) {
      const uint32_t prefix = pi - callee_extra - missing;
      bool types_ok = true;
      for (uint32_t j = 0u; j < missing; ++j) {
        const CType& pty = params[prefix + j].type;
        const bool is_gp_or_ptr = pty.ptr_depth > 0u ||
            ((pty.kind == CTYPE_UINT || pty.kind == CTYPE_INT) && pty.width_bits <= 64u);
        const bool is_scalar_fp = pty.ptr_depth == 0u && pty.kind == CTYPE_FLOAT &&
            (pty.width_bits == 32u || pty.width_bits == 64u);
        const bool is_vec_param = pty.ptr_depth == 0u && pty.kind == CTYPE_CUSTOM &&
            ((pty.width_bits == 128u && pty.custom_name == hex::StringView("hex_vec128_t", 12u)) ||
             (pty.width_bits == 64u && pty.custom_name == hex::StringView("hex_vec64_t", 11u)));
        if (!is_gp_or_ptr && !is_scalar_fp && !is_vec_param) {
          types_ok = false;
          break;
        }
      }
      if (types_ok) {
        bool all_aligned = true;
        for (uint32_t c = 0u; c < self_call_count; ++c) {
          CExpr* ce = self_calls[c].call_expr;
          if (!ce || ce->arg_count != self_arity || ce->arg_count < callee_extra) {
            all_aligned = false;
            break;
          }
        }
        if (all_aligned) {
          for (uint32_t c = 0u; c < self_call_count; ++c) {
            CExpr* ce = self_calls[c].call_expr;
            CExpr** new_args = builder.alloc_zero<CExpr*>(pi);
            if (!new_args) {
              res.arena_oom = true;
              res.arena_bytes_used = out_arena.used() - arena_start;
              return res;
            }
            for (uint32_t a = 0u; a < prefix; ++a) new_args[a] = ce->args[a];
            for (uint32_t j = 0u; j < missing; ++j) {
              const CType& pty = params[prefix + j].type;
              ++res.unknown_arg_count;
              ++res.annotated_arg_count;
              if (pty.ptr_depth == 0u && pty.kind == CTYPE_FLOAT &&
                  (pty.width_bits == 32u || pty.width_bits == 64u)) {
                const uint8_t fw = static_cast<uint8_t>(pty.width_bits);
                new_args[prefix + j] = builder.make_var(
                    lctx.unknown_fp_label(fw), CType::f(fw), ce->source_addr, ce->source_block);
              } else if (pty.ptr_depth == 0u && pty.kind == CTYPE_CUSTOM &&
                         ((pty.width_bits == 128u && pty.custom_name == hex::StringView("hex_vec128_t", 12u)) ||
                          (pty.width_bits == 64u && pty.custom_name == hex::StringView("hex_vec64_t", 11u)))) {
                lctx.unknown_gp_arg = true;
                CExpr* unk = builder.make_var("__unknown_gp", CType::u(64u), ce->source_addr, ce->source_block);
                if (pty.width_bits == 128u) {
                  unk = builder.make_cast(CType::u(128u), unk, ce->source_addr, ce->source_block);
                }
                new_args[prefix + j] = builder.make_bit_cast(pty, unk, ce->source_addr, ce->source_block);
              } else {
                lctx.unknown_gp_arg = true;
                new_args[prefix + j] = builder.make_var(
                    "__unknown_gp", CType::u(64u), ce->source_addr, ce->source_block);
              }
            }
            for (uint32_t a = 0u; a < callee_extra; ++a) {
              new_args[prefix + missing + a] = ce->args[prefix + a];
            }
            ce->args = new_args;
            ce->arg_count = pi;
          }
          self_arity = pi;
          deferred_display_fp_unk = 0u;
          lctx.deferred_display_self_unk = 0u;
        }
      }
    }
  }
  if (deferred_display_fp_unk > 0u) {
    res.unknown_arg_count += deferred_display_fp_unk;
  }
  if (lctx.deferred_display_self_unk > 0u) {
    res.unknown_arg_count += lctx.deferred_display_self_unk;
  }

  // Coerce self-recursive call arguments against finalized parameter types so
  // GP integer <-> pointer mismatches never rely on implicit C int-conversion.
  if (self_calls && self_call_count > 0u && params && pi > 0u) {
    for (uint32_t c = 0u; c < self_call_count; ++c) {
      CExpr* ce = self_calls[c].call_expr;
      if (!ce || !ce->args) continue;
      const uint32_t lim = (ce->arg_count < pi) ? ce->arg_count : pi;
      for (uint32_t k = 0u; k < lim; ++k) {
        if (!ce->args[k]) continue;
        const uint32_t src = k < self_calls[c].arg_src_count ? self_calls[c].arg_src[k] : kNoVal;
        ce->args[k] = lctx.coerce_assign_rhs(params[k].type, ce->args[k], ce->source_addr,
                                             ce->source_block, src);
      }
    }
  }

  CFuncAst func_ast{};
  // REG-NEON-HELPER-SUBSETS (test_ir_emit_dependencies_native): FADD
  // needs no conversion support. FMUL by element calls the binary helper,
  // and even FNEG uses a unary body containing calls to fp_to_int. Resolve
  // these dependencies before both symbol validation and code generation.
  if (neon_helper_mask & kNeonFpElem.bit) neon_helper_mask |= kNeonFpBinop.bit;
  if (neon_helper_mask & (kNeonTailBinop.bit | kNeonTailUnop.bit | kNeonTailShift.bit))
    neon_helper_mask |= kNeonTailBits.bit;
  func_ast.arm64_fp_to_int_helper = uses_arm64_fp_to_int || (neon_helper_mask & kNeonFpUnop.bit);
  func_ast.arm64_fp_minmax_helper = uses_arm64_fp_minmax;
  func_ast.arm64_svc_helper = uses_arm64_svc;
  for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
    if (!lctx.entry_value_used[sl]) continue;
    (reg_slot_is_vec(sl) ? func_ast.arm64_entry_fp_register_helper : func_ast.arm64_entry_register_helper) = true;
  }
  func_ast.unknown_gp_arg = lctx.unknown_gp_arg;
  func_ast.unknown_fp_arg_bits = lctx.unknown_fp_arg_bits;
  func_ast.mixed_fp_arg_holes = lctx.mixed_fp_arg_holes;
  auto helper_conflict = [&](hex::StringView name) {
    return name_table_has_name(&name_table, name.data(), name.size());
  };
  if ((lctx.unknown_gp_arg && helper_conflict("__unknown_gp")) ||
      (lctx.unknown_fp_arg_bits && helper_conflict("__unknown_fp")) ||
      (lctx.mixed_fp_arg_holes && helper_conflict("__unknown_fp_alt"))) ++res.unhandled_op_count;
  // #10308 / 5120583455: a function named __hex_a64_load_s is
  // macro-expanded in its own definition. Reject only colliding enabled
  // helper/guard names (test_arm64_neon_fp_struct_ldst_native).
  // PR10308-FRINT-HELPER-NAMES: FRINTP V0.2S,V0.2S; RET named
  // HEX_A64_FRINT_S lost its function identifier to an empty macro
  // despite returning HEX_OK. Include both rounding macros and the
  // FABD helper in the same enabled-prelude collision check.
  const struct { uint32_t bit; hex::StringView name; } helpers[] = {
      {kNeonLoadS, "__hex_a64_load_s"}, {kNeonLoadS, "HEX_A64_LOAD_S"},
      {kNeonStoreS, "__hex_a64_store_s"}, {kNeonStoreS, "HEX_A64_STORE_S"},
      {kNeonLoadD, "__hex_a64_load_d"}, {kNeonLoadD, "HEX_A64_LOAD_D"},
      {kNeonStoreD, "__hex_a64_store_d"}, {kNeonStoreD, "HEX_A64_STORE_D"},
      {kNeonFrintS, "__hex_frint_s"}, {kNeonFrintS, "__hex_frint_arg_s"},
      // PR10308-FRINT-MACRO-LOCAL: renaming fa1 to __hex_lane_s/d
      // makes the raw lane operand read the macro's own union binding
      // instead of the original integer variable. The store helper's
      // __auto_type initializer has no such early binding.
      {kNeonFrintS, "HEX_A64_FRINT_S"}, {kNeonFrintS, "__hex_lane_s"},
      {kNeonFrintD, "__hex_frint_d"}, {kNeonFrintD, "__hex_frint_arg_d"},
      {kNeonFrintD, "HEX_A64_FRINT_D"}, {kNeonFrintD, "__hex_lane_d"},
      {kNeonHelperFabd, "__hex_neon_fabd"}, {kNeonHelperFabd, "HEX_A64_NEON_FABD"}};
  for (const auto& h : helpers)
    if ((neon_helper_mask & h.bit) && helper_conflict(h.name))
      ++res.unhandled_op_count;
  // Reject actual function collisions. The split helper guards expand
  // to themselves, so they need no reservation (REG-NEON-GUARD-NAME).
  static constexpr NeonHelper split_helpers[] = {
      kNeonDup, kNeonLaneGet, kNeonLaneSet,
      kNeonFpBinop, kNeonFpElem, kNeonFpUnop,
      kNeonWiden, kNeonXtn,
      kNeonTbl, kNeonTblStep,
      kNeonLd1r, kNeonLdLane, kNeonStLane, kNeonLdStruct, kNeonStStruct,
      kNeonTailBits, kNeonTailBinop, kNeonTailUnop, kNeonTailShift,
  };
  if (neon_helper_mask) {
    for (const auto& h : split_helpers)
      if ((neon_helper_mask & h.bit) && helper_conflict(h.symbol))
        ++res.unhandled_op_count;
    if ((neon_helper_mask & kNeonTailBits.bit) && helper_conflict("__hex_mask_u64"))
      ++res.unhandled_op_count;
  }
  // REG-FP-CONVERSION-SYMBOL (test_ir_emit_dependencies_native):
  // FCVTZS X0,D0 also emits this helper, even without a single NEON op.
  if (func_ast.arm64_fp_to_int_helper && helper_conflict("__hex_a64_fp_to_int"))
    ++res.unhandled_op_count;
  if (lctx.reads_tpidr_el0) {
    // REG-TPIDR-EL0. Never bind an MRS to a program symbol of the same name.
    if (helper_conflict("__hex_read_tpidr_el0") || helper_conflict("HEX_A64_TPIDR_EL0"))
      ++res.unhandled_op_count;
    func_ast.arm64_tpidr_el0_helper = true;
  }
  if (lctx.post_call_s_used) {
    if (helper_conflict("__hex_unknown_post_call_s")) ++res.unhandled_op_count;
    func_ast.arm64_post_call_s_helper = true;
  }
  if (lctx.post_call_d_used) {
    if (helper_conflict("__hex_unknown_post_call_d")) ++res.unhandled_op_count;
    func_ast.arm64_post_call_d_helper = true;
  }
  if (lctx.post_call_q_used) {
    if (helper_conflict("__hex_unknown_post_call_q")) ++res.unhandled_op_count;
    func_ast.arm64_post_call_q_helper = true;
  }
  if (lctx.unmodeled_notes) {
    // A program symbol must not be readable as one of the unresolved helpers.
    const auto reserved = [](const char* p, uint32_t n) {
      static constexpr char kPrefix[] = "__hex_";
      if (!p || n < sizeof(kPrefix) - 1u) return false;
      for (uint32_t i = 0u; i < sizeof(kPrefix) - 1u; ++i) if (p[i] != kPrefix[i]) return false;
      return true;
    };
    bool clash = reserved(name_table.func_name, name_table.func_name_len);
    for (uint32_t i = 0u; i < name_table.call_count; ++i)
      clash = clash || reserved(name_table.calls[i].name, name_table.calls[i].name_len);
    if (clash) ++res.unhandled_op_count;
  }
  if (jumpout_used) {
    if (helper_conflict("__hex_jumpout") ||
        hex::StringView(name_table.func_name, name_table.func_name_len) == hex::StringView("__hex_jumpout"))
      ++res.unhandled_op_count;
    func_ast.arm64_jumpout_helper = true;
  }
  if (lctx.post_call_gp_used) {
    if (helper_conflict("__hex_unknown_post_call_x")) ++res.unhandled_op_count;
    func_ast.arm64_post_call_gp_helper = true;
  }
  // #10016 / 4928663950, test_x8_restored_argument_and_symbol.
  // A local named hex_gp would shadow a target of the same name,
  // turning its function address into the address of stack storage.
  if (lctx.needs_gp_bank) {
    hex::StringView bank("hex_gp");
    char candidate[32];
    for (uint32_t suffix = 1u; helper_conflict(bank); ++suffix) {
      const auto length = format_prefixed_hex("hex_gp_", suffix, candidate, sizeof(candidate));
      bank = hex::StringView(candidate, length);
    }
    func_ast.arm64_x8_gp_name = builder.clone_str(bank);
    if (lctx.captured_gp || lctx.forward_captured_x8) {
      func_ast.arm64_capture_x8 = true;
      if (lctx.captured_gp) lctx.captured_gp->text = func_ast.arm64_x8_gp_name;
      if (lctx.private_stack_bytes &&
          (helper_conflict("hex_capture_stack_gp8") || helper_conflict("hex_capture_stack_call")))
        ++res.unhandled_op_count;
      char helper[] = "hex_capture_x8_gp0";
      for (uint32_t r = 0u; r <= 8u; ++r) {
        helper[sizeof(helper) - 2u] = static_cast<char>('0' + r);
        if (helper_conflict(hex::StringView(helper, sizeof(helper) - 1u))) ++res.unhandled_op_count;
      }
    }
    func_ast.arm64_x8_gp_inputs = lctx.seed_gp_inputs;
  }
  func_ast.arm64_bridge_overrides = lctx.bridge_overrides;
  if (lctx.private_stack_bytes && frame_gp_mask) {
    if (func_ast.arm64_capture_x8 || helper_conflict("hex_frame_call"))
      ++res.unhandled_op_count;
    func_ast.arm64_frame_bytes = lctx.private_stack_bytes;
    func_ast.arm64_frame_vecs = lctx.frame_vecs;
    func_ast.arm64_frame_vec_count = lctx.frame_vec_count;
    if (multi_step_frame && input.call_abi) {
      func_ast.arm64_frame_steps = input.call_abi->count;
      func_ast.arm64_frame_tail_step = frame_tail_step;
      if (frame_carry_count > 0u) {
        bool carry_ok = true;
        for (uint32_t c = 0u; c < frame_carry_count; ++c) {
          const uint32_t u = frame_carry_vals[c];
          hex::StringView vname{};
          CType vty = CType::unknown();
          bool is_p = (u < inst_count && input.insts[u].op == OP_PARAM);
          for (uint32_t vi = 0u; vi < name_table.var_count; ++vi) {
            if (name_table.vars[vi].inst_idx == u) {
              vname = hex::StringView(name_table.vars[vi].final_name, name_table.vars[vi].final_name_len);
              const CType upg = (u < inst_count) ? upgraded_var_types_map.get(u) : CType::unknown();
              vty = (upg.kind != CTYPE_UNKNOWN)
                  ? upg
                  : resolve_inst_ctype(builder, input.insts, inst_count, u, input.types, input.call_abi, false);
              break;
            }
          }
          if (vname.empty() || vty.kind == CTYPE_UNKNOWN || vty.kind == CTYPE_FLOAT || vty.width_bits > 64u) {
            carry_ok = false;
            break;
          }
          auto& fc = func_ast.arm64_frame_carries[c];
          fc.var_name = vname;
          fc.type = vty;
          fc.phys_reg = frame_carry_regs[c];
          fc.slot_idx = frame_carry_slot_idx[c];
          fc.restore_off = frame_carry_offs[c];
          fc.def_step = frame_carry_def_steps[c];
          fc.last_use_step = frame_carry_last_use[c];
          fc.is_param = is_p;
          fc.is_call_ret = frame_carry_is_call_ret[c];
        }
        if (carry_ok) {
          func_ast.arm64_frame_carry_count = frame_carry_count;
          func_ast.arm64_frame_carry_slots = frame_carry_slots;
          for (uint8_t s = 0u; s < frame_carry_slots; ++s) {
            func_ast.arm64_frame_carry_slot_regs[s] = frame_carry_slot_regs[s];
            func_ast.arm64_frame_carry_slot_offs[s] = frame_carry_slot_offs[s];
          }
        } else {
          ++res.unhandled_op_count;
        }
      }
      func_ast.arm64_frame_skip_begin = frame_skip_begin;
      func_ast.arm64_frame_skip_end = frame_skip_end;
      func_ast.arm64_frame_skip_cond_reg = frame_skip_cond_reg;
      func_ast.arm64_frame_skip_nz = frame_skip_nz;
      func_ast.arm64_frame_ret_carry_reg = frame_ret_carry_reg;
    }
    if (frame_tail != kNoVal) {
      // #10016 / 4939159354, test_frame_tail_transfer. The tail of
      // BL; LDP; ADD; B target_func needs the resolved name. A truncated
      // or sanitized label and a second address with the same spelling
      // cannot identify an external branch destination.
      const auto* cs = name_table.find_call_by_inst(frame_tail);
      const auto addr = input.insts[frame_tail].imm;
      char buf[40];
      const auto symbol = cs && cs->name_len ? hex::StringView(cs->name, cs->name_len)
          : hex::StringView(buf, format_prefixed_hex("sub_", addr, buf, sizeof(buf)));
      const bool conflict = (cs && (cs->from_user_ctx || cs->from_til) && !cs->exact_identifier) ||
          symbol == func_ast.name || name_table_has_name(&name_table, symbol.data(), symbol.size(), &addr);
      if (conflict) ++res.unhandled_op_count;
      else func_ast.arm64_frame_tail = builder.clone_str(symbol);
    }
    if (frame_result_load != kNoVal)
      func_ast.arm64_frame_reload = static_cast<uint32_t>(static_cast<int64_t>(frame_size) +
          sp_off[input.insts[frame_result_load].src0]);
    if (frame_mask_bool != kNoVal) func_ast.arm64_frame_mask_bool = true;
    if (epilogue_frame) {
      const bool scalar_gp_ret = !ret_is_void &&
          (config.ret_type.ptr_depth > 0u || config.ret_type.kind == CTYPE_PTR ||
           ((config.ret_type.kind == CTYPE_INT || config.ret_type.kind == CTYPE_UINT) &&
            config.ret_type.width_bits <= 64u));
      if (!scalar_gp_ret && !gp2_ret) ++res.unhandled_op_count;
      else func_ast.arm64_frame_epilogue = true;
    }
  } else if (lctx.private_stack_bytes && guard_prefix) {
    func_ast.arm64_guard_frame_bytes = lctx.private_stack_bytes;
    // #10016 / 4939453155. No gap or substitute frame record at
    // SP+48. Both lanes must come from the original entry registers.
    if (lctx.private_stack_bytes != frame_size || !callee_in_used[kSlotX0 + 29u] ||
        !callee_in_used[kSlotX0 + 30u]) ++res.unhandled_op_count;
  } else if (lctx.private_stack_bytes) {
    func_ast.arm64_stack_padding = static_cast<uint32_t>(frame_size) - 16u - lctx.private_stack_bytes;
    if (lctx.caller_stack_in_sp) {
      bool in_sp_conflict = false;
      for (uint32_t vi = 0u; vi < name_table.var_count; ++vi) {
        if (name_table.vars[vi].inst_idx == entry_sp_id) continue;
        if (hex::StringView(name_table.vars[vi].final_name, name_table.vars[vi].final_name_len) ==
            hex::StringView("in_sp", 5u)) {
          in_sp_conflict = true;
          break;
        }
      }
      if (in_sp_conflict) ++res.unhandled_op_count;
      else func_ast.arm64_caller_stack_in_sp = true;
    }
  } else if (lctx.caller_stack_in_sp) {
    ++res.unhandled_op_count;
  }
  // #10016 / 4936074143, test_vector_entry_x8_execution. A vector
  // entry stub must also pass the original X29/X30 for a frame record
  // exposed to the second call. These are not caller stack arguments.
  if (resume_frame) {
    func_ast.resume_sites = lctx.resume_sites;
    func_ast.resume_count = input.call_abi->count;
    for (uint32_t i = 0u; i < input.call_abi->resume_inst_count; ++i)
      if (input.call_abi->resume_writes[i]) ++func_ast.resume_write_count;
    func_ast.resume_bytes = input.call_abi->resume_bytes;
    func_ast.resume_general = input.call_abi->resume_general;
    func_ast.resume_fp_depth = input.call_abi->resume_fp_depth;
    func_ast.resume_saved_gp = input.call_abi->resume_saved_gp;
    for (uint32_t ri = 0u; ri < 10u; ++ri)
      func_ast.resume_saved_off[ri] = input.call_abi->resume_saved_off[ri];
    func_ast.resume_x8_general = input.call_abi->resume_x8_general;
    func_ast.resume_recursive_gp = recursive_entry && input.call_abi->resume_x8_general &&
        (config.ret_type.ptr_depth || config.ret_type.kind == CTYPE_PTR ||
         config.ret_type.kind == CTYPE_INT || config.ret_type.kind == CTYPE_UINT) &&
        config.ret_type.width_bits <= 64u;
    func_ast.resume_preserve_x21 = input.call_abi->resume_preserve_x21;
    func_ast.resume_record_q_offset = input.call_abi->resume_record_q_offset;
    func_ast.resume_result_x1_offset = input.call_abi->resume_result_x1_offset;
    func_ast.resume_no_caller_stack = input.call_abi->resume_no_caller_stack;
    func_ast.resume_error_slot = input.call_abi->error_slot;
    func_ast.resume_split_base_save = input.call_abi->split_base_save;
    func_ast.resume_bank_receiver = input.call_abi->bank_receiver;
    for (uint32_t c = 0u; c < input.call_abi->count; ++c)
      if (input.call_abi->sites[c].resume_error_checked) ++func_ast.resume_test_count;
    func_ast.resume_physical_error = input.call_abi->error_test_pc &&
        !input.call_abi->error_slot && !input.call_abi->error_carrier_slot;
    func_ast.resume_error_carrier_slot = input.call_abi->error_carrier_slot;
    func_ast.resume_allocated_error = input.call_abi->allocated_error;
    func_ast.resume_outgoing_error = input.call_abi->resume_outgoing_error;
    func_ast.resume_mixed_receiver = input.call_abi->mixed_receiver;
    func_ast.resume_dual_error = input.call_abi->second_error_test_pc != 0u;
    func_ast.resume_odd_error_frame = input.call_abi->error_carrier_slot &&
        !input.call_abi->error_test_pc && !func_ast.resume_outgoing_error && !func_ast.resume_allocated_error;
    func_ast.resume_receiver_slot = input.call_abi->receiver_slot;
    func_ast.resume_pair_count = input.call_abi->resume_pair_count;
    for (uint32_t p = 0u; p < input.call_abi->resume_pair_count && p < 5u; ++p) {
      func_ast.resume_pairs[p][0] = input.call_abi->resume_pairs[p][0];
      func_ast.resume_pairs[p][1] = input.call_abi->resume_pairs[p][1];
      func_ast.resume_pair_offs[p] = input.call_abi->resume_pair_offs[p];
    }
    func_ast.resume_fp_pair_count = input.call_abi->resume_fp_pair_count;
    for (uint32_t p = 0u; p < input.call_abi->resume_fp_pair_count && p < 4u; ++p) {
      func_ast.resume_fp_pairs[p][0] = input.call_abi->resume_fp_pairs[p][0];
      func_ast.resume_fp_pairs[p][1] = input.call_abi->resume_fp_pairs[p][1];
      func_ast.resume_fp_pair_offs[p] = input.call_abi->resume_fp_pair_offs[p];
    }
  }
  if ((resume_frame || lctx.private_stack_bytes || lctx.entry_stub_saves_x8) && !self_call_count) {
    for (uint32_t r = 19u; r <= 30u; ++r)
      if (callee_in_used[kSlotX0 + r]) func_ast.arm64_stack_saved_gp |= 1u << r;
    for (uint32_t r = 8u; r <= 15u; ++r)
      if (callee_in_used[kSlotV0 + r]) func_ast.arm64_stack_saved_fp |= 1u << (r - 8u);
  }
  if (input.hfa_count) {
    // #10016 / 4933638775, test_display_local_hfa_candidates.
    // BL self after changing D10 would re-enter the stub and overwrite
    // the snapshot argument with physical D10. Enforce the SSA leaf
    // restriction here too, including direct users of the C backend.
    for (uint32_t sl = 0u; sl < kSlotV0 + 32u; ++sl) {
      if (!callee_in_used[sl]) continue;
      if (sl < kSlotV0 + 8u || sl > kSlotV0 + 15u) ++res.unhandled_op_count;
      else func_ast.arm64_hfa_saved_fp |= 1u << (sl - kSlotV0 - 8u);
    }
    // #10016 / 4934370197. A full HFA has no suffix to restore,
    // but the private body still needs its saved FP inputs.
    if (input.hfa_count < 4u || func_ast.arm64_hfa_saved_fp) {
      if (self_call_count || recursive_entry) ++res.unhandled_op_count;
      func_ast.arm64_hfa_prefix = input.hfa_count;
    }
  }
  func_ast.arm64_q_helpers = q_helpers;
  func_ast.arm64_math_header = uses_math_header;
  func_ast.arm64_ret_typedef_mask = ret_typedef_mask;
  func_ast.arm64_neon_helper_mask = neon_helper_mask;
  if (effective_types != nullptr) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (input.insts[i].dead) continue;
      const IrType t = effective_types->type_of(i);
      if (t.kind == TypeKind::VEC && t.bit_width == 64u)
        func_ast.arm64_vec64_typedef = true;
      if (t.kind == TypeKind::VEC && t.bit_width == 128u &&
          input.insts[i].op == OP_PARAM && !vec128_wide[i]) ++res.unhandled_op_count;
    }
  }
  {
    auto scan_ct_rec = [&](auto&& self_ct, const CType& ct, bool& v64, bool& v128, uint32_t d) -> void {
      if (d > 16u || (v64 && v128)) return;
      if (ct.kind == CTYPE_FUNC_PTR && ct.func_sig) {
        self_ct(self_ct, ct.func_sig->ret_type, v64, v128, d + 1u);
        for (uint32_t i = 0u; i < ct.func_sig->param_count && ct.func_sig->param_types; ++i) {
          self_ct(self_ct, ct.func_sig->param_types[i], v64, v128, d + 1u);
        }
        return;
      }
      if (ct.kind != CTYPE_CUSTOM) return;
      if (ct.custom_name == hex::StringView("hex_vec64_t", 11u)) v64 = true;
      else if (ct.custom_name == hex::StringView("hex_vec128_t", 12u)) v128 = true;
    };
    auto scan_ct = [&](const CType& ct, bool& v64, bool& v128) {
      scan_ct_rec(scan_ct_rec, ct, v64, v128, 0u);
    };
    constexpr uint32_t kSeenCap = 16384u;
    const CExpr** seen_exprs = hex::arena_alloc_zeroed<const CExpr*>(scratch_arena, kSeenCap);
    uint32_t seen_cnt = 0u;
    auto mark_seen_expr = [&](const CExpr* e) -> bool {
      if (!seen_exprs || seen_cnt >= (kSeenCap * 3u) / 4u) return true;
      uintptr_t h = reinterpret_cast<uintptr_t>(e) >> 4u;
      h ^= h >> 16u;
      uint32_t slot = static_cast<uint32_t>(h) & (kSeenCap - 1u);
      for (uint32_t probe = 0u; probe < kSeenCap; ++probe) {
        const CExpr* cur = seen_exprs[slot];
        if (cur == e) return false;
        if (cur == nullptr) { seen_exprs[slot] = e; ++seen_cnt; return true; }
        slot = (slot + 1u) & (kSeenCap - 1u);
      }
      return true;
    };
    uint32_t scan_steps = 0u;
    auto scan_expr = [&](auto&& self, const CExpr* e, uint32_t d, bool& v64, bool& v128) -> void {
      if (!e || d > 64u || (v64 && v128) || ++scan_steps > 65536u || !mark_seen_expr(e)) return;
      scan_ct(e->type, v64, v128);
      self(self, e->lhs, d + 1u, v64, v128);
      self(self, e->rhs, d + 1u, v64, v128);
      self(self, e->third, d + 1u, v64, v128);
      for (uint32_t i = 0u; i < e->arg_count && e->args; ++i) {
        self(self, e->args[i], d + 1u, v64, v128);
      }
    };
    auto scan_stmt = [&](auto&& self, const CStmt* st, uint32_t d, bool& v64, bool& v128) -> void {
      if (!st || d > 64u || (v64 && v128)) return;
      scan_expr(scan_expr, st->expr, 0u, v64, v128);
      scan_expr(scan_expr, st->rhs, 0u, v64, v128);
      scan_expr(scan_expr, st->cond, 0u, v64, v128);
      self(self, st->body, d + 1u, v64, v128);
      self(self, st->else_body, d + 1u, v64, v128);
      if (st->stmts) {
        for (uint32_t i = 0u; i < st->stmt_count; ++i) {
          self(self, st->stmts[i], d + 1u, v64, v128);
        }
      }
      if (st->cases) {
        for (uint32_t i = 0u; i < st->case_count; ++i) {
          self(self, st->cases[i].body, d + 1u, v64, v128);
        }
      }
    };
    bool need_vec64 = false;
    bool need_vec128 = false;
    scan_ct(config.ret_type, need_vec64, need_vec128);
    for (uint32_t k = 0u; k < pi && !(need_vec64 && need_vec128); ++k) {
      scan_ct(params[k].type, need_vec64, need_vec128);
    }
    for (uint32_t k = 0u; k < li && !(need_vec64 && need_vec128); ++k) {
      scan_ct(locals[k].type, need_vec64, need_vec128);
      scan_expr(scan_expr, locals[k].init, 0u, need_vec64, need_vec128);
    }
    if (!(need_vec64 && need_vec128) && res.structurer.root_block) {
      scan_stmt(scan_stmt, res.structurer.root_block, 0u, need_vec64, need_vec128);
      for (const CBridgeOverrideNode* ov = func_ast.arm64_bridge_overrides; ov; ov = ov->next) {
        for (uint32_t r = 0u; r < 8u; ++r) {
          if (ov->vec_mask & (1u << r)) scan_expr(scan_expr, ov->vec_exprs[r], 0u, need_vec64, need_vec128);
          if (ov->gp_mask & (1u << r)) scan_expr(scan_expr, ov->gp_exprs[r], 0u, need_vec64, need_vec128);
        }
      }
    }
    func_ast.arm64_vec64_typedef = need_vec64;
    func_ast.arm64_vec128_typedef =
        need_vec128 || (ret_typedef_mask & (kRetTypedefV128x2 | kRetTypedefV128x3 | kRetTypedefV128x4)) != 0u;
  }
  func_ast.name = builder.clone_str(naming_cfg.objc_method && !name_table.func_named_by_til &&
      !name_table.func_renamed_by_user && !self_call_count ? method :
      hex::StringView(name_table.func_name, name_table.func_name_len));
  if (ret_is_void) {
    func_ast.ret_type = CType::void_t();
  } else if (input.user_ctx && input.user_ctx->has_ret_type()) {
    func_ast.ret_type = CType::custom(
        builder.clone_str(hex::StringView(input.user_ctx->ret_type, input.user_ctx->ret_type_len)));
  } else {
    func_ast.ret_type = input.hfa_count ? hfa_type : (use_gp2_return ? gp2_type : config.ret_type);
  }
  func_ast.params = params;
  func_ast.param_count = pi;
  // Match the public signature printed by the entry shim. Only the
  // registers actually captured by that shim are private parameters.
  const uint32_t hidden = resume_frame ? __builtin_popcount(func_ast.arm64_stack_saved_gp) +
                                        __builtin_popcount(func_ast.arm64_stack_saved_fp) : 0u;
  if (self_arity != kNoVal && (pi < hidden || self_arity != pi - hidden)) ++res.unknown_arg_count;
  // Coerce self-recursive call pointer arguments when a parameter received a
  // refined pointer type (e.g. uint32_t*) that differs from the call-site arg.
  if (self_call_count > 0u && self_calls && params) {
    auto is_void_ptr = [](const CType& t) -> bool {
      return t.kind == CTYPE_VOID && t.ptr_depth == 1u;
    };
    for (uint32_t c = 0u; c < self_call_count; ++c) {
      CExpr* ce = self_calls[c].call_expr;
      if (!ce || !ce->args) continue;
      const uint32_t lim = ce->arg_count < pi ? ce->arg_count : pi;
      for (uint32_t k = 0u; k < lim; ++k) {
        CExpr* arg = ce->args[k];
        if (!arg) continue;
        const CType& pty = params[k].type;
        const CType& aty = arg->type;
        if (pty.ptr_depth > 0u) {
          const bool compat_void_param = is_void_ptr(pty) && (!aty.is_const || pty.is_const);
          if (aty.ptr_depth == 0u || (!pty.equals(aty) && !compat_void_param)) {
            ce->args[k] = builder.make_cast(pty, arg, arg->source_addr, arg->source_block);
          }
        } else if (aty.ptr_depth > 0u && (pty.kind == CTYPE_UINT || pty.kind == CTYPE_INT)) {
          CExpr* bits = (pty.width_bits < 64u)
                            ? builder.make_cast(CType::custom(hex::StringView("uintptr_t", 9u), 64u),
                                                arg, arg->source_addr, arg->source_block)
                            : arg;
          ce->args[k] = builder.make_cast(pty, bits, arg->source_addr, arg->source_block);
        }
      }
    }
  }
  func_ast.locals = locals;
  func_ast.local_count = li;
  if (multi_step_frame && frame_skip_begin > 0u && input.block_count == 3u) {
    uint32_t total_s = 0u;
    for (uint32_t b = 0u; b < 3u; ++b) total_s += blk_stmt_written[b];
    CStmt** flat = total_s ? hex::arena_alloc_zeroed<CStmt*>(out_arena, total_s) : nullptr;
    uint32_t wi = 0u;
    for (uint32_t b = 0u; b < 3u && flat; ++b) {
      for (uint32_t si = 0u; si < blk_stmt_written[b]; ++si) {
        if (blk_stmts[b][si]) flat[wi++] = blk_stmts[b][si];
      }
    }
    func_ast.body = builder.make_block(flat, wi, sblocks[0].addr, 0u);
  } else {
    func_ast.body = res.structurer.root_block;
  }
  func_ast.entry_addr = (input.entry_block < input.block_count) ? sblocks[input.entry_block].addr : 0ULL;
  func_ast.entry_block = input.entry_block;
  func_ast.degraded_to_goto = res.structurer.degraded_to_goto ? 1u : 0u;
  func_ast.degrade_reason = static_cast<uint8_t>(res.structurer.degrade_reason);
  // The named helpers have no C declaration, so an annotated operation alone
  // must not change how the remaining calls are declared.
  func_ast.diagnostic_unsupported_calls = res.unhandled_op_count != res.annotated_op_count;
  func_ast.display_abi_gaps = lctx.display_abi_gaps;
  func_ast.arm64_unmodeled_notes = lctx.unmodeled_notes;

  if (builder.oom()) {
    res.arena_oom = true;
    res.arena_bytes_used = out_arena.used() - arena_start;
    return res;
  }

  if (effective_types != nullptr) {
    for (uint32_t i = 0u; i < inst_count; ++i) {
      if (input.insts[i].dead == 0u && !effective_types->type_of(i).is_unknown()) {
        ++res.typed_value_count;
      }
    }
  }

  // Display: name the frame's slots. A bridge or a resumable frame addresses
  // `stack_frame` outside this AST and keeps the byte array.
  if (config.display_abi_gaps && !entry_frame && !lctx.private_stack_bytes && !resume_frame &&
      !func_ast.arm64_bridge_overrides && !func_ast.arm64_frame_vecs && (frame_size != 0u || promote_sp))
    name_frame_objects(scratch_arena, out_arena, &func_ast, frame_size);
  // Restore messages in operand-first order. If a rewritten argument
  // exceeds the formatting limit, keep the structured dispatch call.
  DisplayFolder::MessageUses* message_uses = nullptr;
  for (auto* m = lctx.messages; m; m = m->next) {
    CExpr* call = m->call;
    CExpr* operands[1u + kMaxObjcMsgArgs] = {call->args[0]};
    for (uint32_t a = 0; a < m->info->msg_arg_count; ++a) operands[a + 1u] = call->args[a + 2u];
    if (CExpr* expr = format_objc_message_expr(builder, *m->info, operands, 1u + m->info->msg_arg_count,
                                              call->type, *m->ins)) {
      // Keep the original operand trees for use-counting, even after
      // they disappear into the opaque Objective-C spelling.
      auto* uses = builder.alloc_zero<DisplayFolder::MessageUses>(1u);
      if (!uses) return res;
      *uses = {call->args, call->arg_count, message_uses};
      message_uses = uses;
      *call = *expr;
    }
  }
  if (config.fold_global_addresses && config.display_abi_gaps)
    fold_global_addresses(scratch_arena, &func_ast, input.insts, inst_count, &name_table);

  // REG-DISPLAY-FOLD (corpus v1 #3181). Recompile text is not touched.
  if (config.display_abi_gaps)
    DisplayFolder(func_ast, builder, scratch_arena).run(name_table, input.insts, inst_count, message_uses);

  if (!config.fold_global_addresses && config.display_abi_gaps && !config.display_elf.empty())
    resolve_linked_storage(scratch_arena, &func_ast, input.insts, inst_count, &name_table, config.display_elf);

  // REG-ELF-DISPLAY-STRINGS: inserting a long printf format before
  // DisplayFolder's text budget creates four extra argument temporaries.
  // Annotate the final operands after the folding decisions are made.
  if (config.fold_global_addresses && config.display_abi_gaps && !config.display_elf.empty())
    display_elf_strings(scratch_arena, &func_ast, input.insts, inst_count, &name_table, config.display_elf);

  if (config.display_abi_gaps && config.fold_global_addresses && config.display_objc_void_method &&
      !self_call_count && !recursive_entry && !config.objc_c_syntax)
    display_objc_void_method(func_ast, builder, name_table, input.user_ctx);

  // REG-DWARF-GP-FORMAL-BITS: trusted signed declaration does not
  // change the inferred unsigned register view. For MOV W0,W0; RET
  // returning uint64_t, directly changing uint32_t a1 to int32_t a1
  // exposes sign extension on -1 (0xffffffffffffffff instead of
  // 0x00000000ffffffff). Preserve the body and initialize an equal-width
  // unsigned alias: C conversion to unsigned is modulo 2^width for every
  // admitted signed input. No arithmetic/SSA rewrite is involved.
  const auto* decl = input.user_ctx;
  if (decl && decl->integer_formal_count > 0u &&
      decl->integer_formal_count == func_ast.param_count &&
      func_ast.param_count <= 8u && !decl->var_type_count &&
      !decl->var_rename_count && !decl->has_cxx_this_class() &&
      // #10314 (test_integer_formal_raw_view): requesting C calls must
      // still retain word_as_u's signed formal. Calls are excluded below.
      !self_call_count && !recursive_entry &&
      !input.hfa_count && !use_gp2_return && !resume_frame &&
      !func_ast.arm64_frame_bytes && !func_ast.arm64_bridge_overrides &&
      !func_ast.arm64_guard_frame_bytes && !func_ast.arm64_capture_x8 &&
      !func_ast.arm64_x8_gp_inputs && !func_ast.arm64_entry_register_helper &&
      !func_ast.arm64_entry_fp_register_helper &&
      (!input.call_abi || input.call_abi->count == 0u)) {
    bool admissible = true;
    for (uint32_t i = 0; i < inst_count && admissible; ++i) {
      const auto& ins = input.insts[i];
      if (ins.dead) continue;
      // This slice is a numeric leaf, not a frame adapter, aggregate ABI,
      // external call, intrinsic or global-data projection.
      if (ins.op == OP_ADDR_GLOBAL || ins.op == OP_CALL || ins.op == OP_TAILCALL ||
          ins.op == OP_ICALL || ins.op == OP_SYS_INTRINSIC || ins.op == OP_NEON_INTRINSIC)
        admissible = false;
    }
    uint32_t matched = 0u;
    for (uint32_t i = 0; i < name_table.var_count && admissible; ++i) {
      const auto& ve = name_table.vars[i];
      if (ve.kind != IR_VAR_PARAM && ve.kind != IR_VAR_SWIFT_SPECIAL) continue;
      if ((promote_sp || frame_size) && ve.inst_idx == entry_sp_id) continue;
      if (ve.kind != IR_VAR_PARAM || ve.slot < kSlotX0 ||
          ve.slot - kSlotX0 >= func_ast.param_count ||
          ve.inst_idx >= inst_count || input.insts[ve.inst_idx].op != OP_PARAM ||
          input.insts[ve.inst_idx].reg_class != REG_CLASS_GP ||
          input.insts[ve.inst_idx].imm != ve.slot - kSlotX0) {
        admissible = false;
        break;
      }
      const uint32_t k = ve.slot - kSlotX0;
      if ((matched & (1u << k)) || func_ast.params[k].name !=
          hex::StringView(ve.final_name, ve.final_name_len)) {
        admissible = false;
        break;
      }
      matched |= 1u << k;
    }
    admissible = admissible && matched == ((1u << func_ast.param_count) - 1u);
    uint32_t mask = 0u;
    for (uint32_t k = 0; k < func_ast.param_count && admissible; ++k) {
      const auto& ty = func_ast.params[k].type;
      const auto kind = decl->integer_formal_kind[k];
      const bool signed_type = (kind & 0x80u) != 0;
      if (ty.ptr_depth || ty.is_const || ty.width_bits != (kind & 0x7fu) ||
          (ty.kind != CTYPE_INT && ty.kind != CTYPE_UINT) ||
          (!signed_type && ty.kind != CTYPE_UINT)) admissible = false;
      else if (signed_type && ty.kind == CTYPE_UINT) mask |= 1u << k;
    }
    if (admissible && mask) {
      // Collect potential name conflicts from the final AST, including
      // any identifiers introduced by the display passes.
      static constexpr const char* formals[] = {
        "hex_formal_1","hex_formal_2","hex_formal_3","hex_formal_4",
        "hex_formal_5","hex_formal_6","hex_formal_7","hex_formal_8"
      };
      auto conflicts = [&](hex::StringView name) {
        for (uint32_t k = 0u; k < func_ast.param_count; ++k)
          if ((mask & (1u << k)) && name == hex::StringView(formals[k], 12u)) return true;
        return false;
      };
      uint32_t visits = 0u;
      auto expr = [&](auto&& self, const CExpr* e, uint32_t depth) -> bool {
        if (!e) return false;
        if (++visits > 100000u || depth > 96u || conflicts(e->text)) return true;
        if (self(self, e->lhs, depth + 1u) || self(self, e->rhs, depth + 1u) ||
            self(self, e->third, depth + 1u)) return true;
        for (uint32_t i = 0; e->args && i < e->arg_count; ++i)
          if (self(self, e->args[i], depth + 1u)) return true;
        return false;
      };
      auto stmt = [&](auto&& self, const CStmt* st, uint32_t depth) -> bool {
        if (!st) return false;
        if (++visits > 100000u || depth > 96u ||
            expr(expr, st->cond, 0u) || expr(expr, st->expr, 0u) ||
            expr(expr, st->rhs, 0u) ||
            self(self, st->body, depth + 1u) || self(self, st->else_body, depth + 1u)) return true;
        for (uint32_t i = 0; st->kind == CSTMT_BLOCK && st->stmts && i < st->stmt_count; ++i)
          if (self(self, st->stmts[i], depth + 1u)) return true;
        for (uint32_t i = 0; st->cases && i < st->case_count; ++i)
          if (self(self, st->cases[i].body, depth + 1u)) return true;
        return false;
      };
      for (uint32_t k = 0; k < func_ast.param_count; ++k)
        if ((mask & (1u << k)) && name_table_has_name(&name_table, formals[k], 12u))
          admissible = false;
      for (uint32_t i = 0; i < func_ast.local_count && admissible; ++i)
        if (conflicts(func_ast.locals[i].name) || expr(expr, func_ast.locals[i].init, 0u)) admissible = false;
      if (admissible && !stmt(stmt, func_ast.body, 0u)) {
        const uint32_t count = __builtin_popcount(mask);
        CDecl* new_locals = builder.alloc_zero<CDecl>(func_ast.local_count + count);
        if (!new_locals) { res.arena_oom = true; return res; }
        uint32_t n = 0u;
        for (uint32_t k = 0; k < func_ast.param_count; ++k) {
          if (!(mask & (1u << k))) continue;
          auto& p = func_ast.params[k];
          const auto old = p;
          const CType signed_ty = CType::i(static_cast<uint8_t>(old.type.width_bits));
          const auto name = hex::StringView(formals[k], 12u);
          CExpr* value = builder.make_var(name, signed_ty, old.source_addr, old.source_block);
          CExpr* bits = value ? builder.make_cast(old.type, value, old.source_addr, old.source_block) : nullptr;
          if (!bits) { res.arena_oom = true; return res; }
          p = builder.make_decl(name, signed_ty, nullptr, {}, old.source_addr, old.source_block, true);
          new_locals[n++] = builder.make_decl(old.name, old.type, bits, {}, old.source_addr, old.source_block, false);
        }
        // #10314 (test_integer_formal_oom): make_decl clones the names.
        // Losing "a1" after a successful cast would print "uint32_t = ...".
        if (builder.oom()) { res.arena_oom = true; return res; }
        for (uint32_t i = 0; i < func_ast.local_count; ++i) new_locals[n++] = func_ast.locals[i];
        func_ast.locals = new_locals;
        func_ast.local_count = n;
      }
    }
  }

  res.func_ast = func_ast;
  auto print_options = config.printer;
  print_options.compact_zero_tests = config.display_abi_gaps;
  res.printed = print_c_function(out_arena, func_ast, print_options, &scratch_arena);
  res.ok = res.printed.ok;
  res.arena_oom = !res.printed.ok && !res.printed.declaration_conflict;
  res.arena_bytes_used = out_arena.used() - arena_start;
  return res;
}

}  // namespace hex::decompiler::ir
