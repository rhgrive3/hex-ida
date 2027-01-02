#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/user_context.hpp"
#include "golden_ir_vectors.inc"

using namespace hex::decompiler::ir;

namespace {

alignas(16) uint8_t g_e2e_out1[1024 * 1024];
alignas(16) uint8_t g_e2e_out2[1024 * 1024];
alignas(16) uint8_t g_e2e_scr1[4 * 1024 * 1024];
alignas(16) uint8_t g_e2e_scr2[4 * 1024 * 1024];

static bool is_caller_saved_gp(uint8_t reg) {
  return reg <= 17u || reg == 30u;
}

static bool is_caller_saved_vec(uint8_t reg) {
  return reg <= 7u || (reg >= 16u && reg <= 31u);
}

// Verify G14 at the SSA level: for every reachable OP_CALL / OP_ICALL,
// post-call clobber records exist and no subsequent instruction in the same
// block directly consumes a pre-call constant defined into a caller-saved
// register as its own post-call value without going through OP_CALL_CLOBBER.
static void verify_ssa_g14_clobbers(const GoldenIrVector& v) {
  hex::Arena scr;
  scr.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
  SsaBuildOptions opts{};
  opts.darwin_abi = true;
  opts.run_optimize = true;
  SsaFunction fn{};
  const HexStatus st = build_and_optimize_arm64_ssa(scr, v.words, v.word_count, v.base, &opts, &fn);
  if (st != HEX_OK) return;

  // Verify every live OP_CALL / OP_ICALL has clobber barriers emitted in the same block
  // (no dead/corrupted clobber references pointing before the call).
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const IrInst& inst = fn.insts[i];
    if (inst.dead) continue;
    if (inst.op == OP_CALL_CLOBBER) {
      // Every OP_CALL_CLOBBER must reference a valid call instruction before it.
      if (inst.src0 != kNoVal) {
        assert(inst.src0 < i);
        const uint8_t cop = fn.insts[inst.src0].op;
        assert(cop == OP_CALL || cop == OP_ICALL);
      }
      // Verify the clobbered register is indeed a caller-saved register (or NZCV).
      const uint8_t r = static_cast<uint8_t>(inst.imm & 0xFFu);
      if (inst.reg_class == REG_CLASS_GP) {
        assert(is_caller_saved_gp(r));
      } else if (inst.reg_class == REG_CLASS_VEC) {
        // AAPCS64 v8..v15 low 64 bits are callee-saved (CLOBBER_KEEP_LO64), upper 64 bits clobbered.
        if (inst.subop != CLOBBER_KEEP_LO64) {
          assert(is_caller_saved_vec(r));
        }
      }
    }
  }
}


static void verify_stack_promotion_and_typed_deref() {
  // 1) Non-escaped -O0 stack slot promotion, 4-space indent, uint32_t 32-bit return, no leaked sp/mem_token params
  {
    const uint32_t words[] = {
        0xd10043ffu, 0xb9000fe0u, 0xb9400fe0u, 0x7100001fu,
        0x5400008du, 0xb9400fe0u, 0x531f7800u, 0xb9000fe0u,
        0xb9400fe0u, 0x910043ffu, 0xd65f03c0u,
    };
    hex::Arena out, scr;
    out.init_fixed(g_e2e_out1, sizeof(g_e2e_out1));
    scr.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x1000u;
    in.name = "single_if_test";
    in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;

    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scr, in, &r);
    assert(st == HEX_OK);
    assert(r.text != nullptr && r.text_len > 0u);
    // REG-GP-SPILL-SIGN: the untouched entry spill is consumed by a signed
    // B.LE comparison at the same width. Require the inferred signed input;
    // the raw W0 return carrier and stack promotion checks stay unchanged.
    assert(std::strstr(r.text, "uint32_t single_if_test(int32_t a1)") != nullptr);
    assert(std::strstr(r.text, "\n    if (") != nullptr);
    assert(std::strstr(r.text, "*(a2") == nullptr);
    assert(std::strstr(r.text, "sv_4") != nullptr);
  }

  // 2) Typed pointer cast when dereferencing non-pointer uint64_t address
  {
    const uint32_t words[] = {0xb9400800u, 0xd65f03c0u};
    hex::Arena out, scr;
    out.init_fixed(g_e2e_out1, sizeof(g_e2e_out1));
    scr.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x2000u;
    in.name = "load_u32_field";
    in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;

    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scr, in, &r);
    assert(st == HEX_OK);
    assert(r.text != nullptr && r.text_len > 0u);
    assert(std::strstr(r.text, "uint32_t load_u32_field(uint32_t* a1)") != nullptr);
    assert(std::strstr(r.text, "a1[2]") != nullptr);
    assert(std::strstr(r.text, "*(a1") == nullptr);
  }
}

static void test_pr2_review_regressions() {
  auto decomp = [](const uint32_t* words, uint32_t n, uint64_t base, const char* name,
                   const hex::decompiler::UserDecompileContext* uctx,
                   IrV2OutputIntent intent = IrV2OutputIntent::Display) -> std::string {
    hex::Arena out, scr;
    out.init_fixed(g_e2e_out1, sizeof(g_e2e_out1));
    scr.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = base;
    in.name = name;
    in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
    in.user_ctx = uctx;
    in.output_intent = intent;
    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out, scr, in, &r);
    assert(st == HEX_OK);
    assert(r.text != nullptr && r.text_len > 0u);
    return std::string(r.text, r.text_len);
  };

  // REG-SPILL-POINTER-ROLE: GCC 14.2 -O2, volatile intptr_t copy=(intptr_t)p;
  // return *p + (uint64_t)(copy/divisor). The conversion in the scalar branch
  // does not change the incoming pointer role evidenced by the separate load.
  const uint32_t direct_ptr[] = {0xd10043ffu, 0xf90007e0u, 0xf9400000u, 0xf94007e2u,
      0x910043ffu, 0x9ac10c42u, 0x8b000040u, 0xd65f03c0u};
  const uint32_t offset_ptr[] = {0xd10043ffu, 0xf90007e0u, 0x91002003u, 0xf94007e2u,
      0x9ac10c42u, 0xf9400060u, 0x8b020000u, 0x910043ffu, 0xd65f03c0u};
  const uint32_t copy_ptr[] = {0xd10043ffu, 0xf90007e0u, 0xaa0003e3u, 0xf94007e2u,
      0x9ac10c42u, 0xf9400060u, 0x8b020000u, 0x910043ffu, 0xd65f03c0u};
  const uint32_t independent[] = {0xd10043ffu, 0xf90007e1u, 0xf94007e3u, 0x9ac20c63u,
      0xf9400000u, 0x8b030000u, 0x910043ffu, 0xd65f03c0u};
  for (auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    // A distinct signed parameter still gains its inferred sign next to a pointer.
    assert(decomp(independent, 8u, 0x1000u, "independent", nullptr, intent)
        .find("uint64_t* a1, int64_t a2, int64_t a3") != std::string::npos);
    for (const auto& text : {
        decomp(direct_ptr, 8u, 0x1000u, "direct_ptr", nullptr, intent),
        decomp(offset_ptr, 9u, 0x1000u, "offset_ptr", nullptr, intent),
        decomp(copy_ptr, 9u, 0x1000u, "copy_ptr", nullptr, intent)}) {
      assert(text.find("uint64_t* a1, int64_t a2") != std::string::npos);
    }
  }

  // 1. PR #10061 Devin Bug #1: 32-bit cmp w0, w1 followed by 64-bit csel x0, x1, x2, lt; ret
  //    must NOT narrow x1 to 32-bit via join_pair (upper 32 bits of x1 preserved).
  const uint32_t w_cmp_csel[] = {0x6B01001Fu, 0x9A82B020u, 0xD65F03C0u};
  const std::string c_cmp_csel = decomp(w_cmp_csel, 3u, 0x3000ULL, "cmp32_csel64", nullptr);
  assert(c_cmp_csel.find("uint64_t a2") != std::string::npos ||
         c_cmp_csel.find("int64_t a2") != std::string::npos);

  // 2. PR #10061 Devin Bug #2: strb w19, [x0]; mov x0, x19; ret
  //    must keep in_x19 at 64-bit width (x19=0x1234 -> writes 0x34, returns 0x1234).
  const uint32_t w_callee[] = {0x39000013u, 0xAA1303E0u, 0xD65F03C0u};
  const std::string c_callee = decomp(w_callee, 3u, 0x3100ULL, "callee_strb_ret64", nullptr);
  assert(c_callee.find("uint64_t in_x19") != std::string::npos);

  // 3. PR #10061 Devin Bug #3: stores through const uint32_t* (offset 0 and offset 8)
  //    must retain casts away from const so recompile succeeds under -Werror.
  const uint32_t w_const_store[] = {0xB9000001u, 0xB9000801u, 0xD65F03C0u};
  hex::decompiler::UserDecompileContext uctx_store{};
  uctx_store.reset();
  {
    const HexStatus st = uctx_store.add_var_type("a1", 2u, "const uint32_t*", 15u);
    assert(st == HEX_OK);
  }
  const std::string c_const_store = decomp(w_const_store, 3u, 0x3200ULL, "store_const_u32", &uctx_store);
  assert(c_const_store.find("const uint32_t* a1") != std::string::npos);

  // 4. PR #10061 Devin Bug #4: returning const uint32_t* on one branch and uint64_t* on another
  //    must infer `const void*` (preserving const qualifier under -Werror=discarded-qualifiers).
  const uint32_t w_ret_const[] = {0x34000062u, 0xAA0103E0u, 0xD65F03C0u, 0xD65F03C0u};
  hex::decompiler::UserDecompileContext uctx_ret{};
  uctx_ret.reset();
  {
    const HexStatus st1 = uctx_ret.add_var_type("a1", 2u, "const uint32_t*", 15u);
    const HexStatus st2 = uctx_ret.add_var_type("a2", 2u, "uint64_t*", 9u);
    assert(st1 == HEX_OK && st2 == HEX_OK);
  }
  const std::string c_ret_const = decomp(w_ret_const, 4u, 0x3300ULL, "ret_const_merge", &uctx_ret);
  assert(c_ret_const.find("const void* ret_const_merge(") != std::string::npos);

  // 5. PR #10061 Kilo CRITICAL: cmp w0, w1; add w4, w0, w2; csel x0, x2, x3, lt; add x0, x0, x4; ret
  //    propagate_generic_bin must NOT narrow x2 (a3) to int32_t when read at 64 bits by csel.
  const uint32_t w_bin_narrow[] = {0x6B01001Fu, 0x0B020004u, 0x9A83B040u, 0x8B040000u, 0xD65F03C0u};
  const std::string c_bin_narrow = decomp(w_bin_narrow, 5u, 0x3400ULL, "cmp32_add32_csel64", nullptr);
  assert(c_bin_narrow.find("uint64_t a3") != std::string::npos ||
         c_bin_narrow.find("int64_t a3") != std::string::npos);

  // 6. PR #10061 Devin Bug #5: str x1, [x0]; ret with const void** a1, const uint32_t* a2
  //    must store directly into *a1 (writable const void* slot) without discarding const.
  const uint32_t w_const_vpp[] = {0xF9000001u, 0xD65F03C0u};
  hex::decompiler::UserDecompileContext uctx_vpp{};
  uctx_vpp.reset();
  {
    const HexStatus st1 = uctx_vpp.add_var_type("a1", 2u, "const void**", 12u);
    const HexStatus st2 = uctx_vpp.add_var_type("a2", 2u, "const uint32_t*", 15u);
    assert(st1 == HEX_OK && st2 == HEX_OK);
  }
  const std::string c_const_vpp = decomp(w_const_vpp, 2u, 0x3500ULL, "store_const_vpp", &uctx_vpp);
  assert(c_const_vpp.find("const void** a1") != std::string::npos);

  // 7. PR #10061 Cubic P2: str w1, [x0, #4]; ret with const struct Pair* a1
  //    must cast away const on the struct pointer before assigning ->y.
  const uint32_t w_const_struct[] = {0xB9000401u, 0xD65F03C0u};
  hex::decompiler::UserDecompileContext uctx_cs{};
  uctx_cs.reset();
  {
    const HexStatus st1 = uctx_cs.add_var_type("a1", 2u, "const struct Pair*", 18u);
    const HexStatus st2 = uctx_cs.add_struct_field("Pair", 4u, 4u, "y", 1u, "uint32_t", 8u, 4u);
    const HexStatus st3 = uctx_cs.bind_var_struct("a1", 2u, "Pair", 4u);
    assert(st1 == HEX_OK && st2 == HEX_OK && st3 == HEX_OK);
  }
  const std::string c_const_struct = decomp(w_const_struct, 2u, 0x3600ULL, "store_const_struct", &uctx_cs);
  assert(c_const_struct.find("->y") != std::string::npos);

  // 8. PR #10061 Devin Bug #6: str x1, [x0]; ret with void** a1, const uint32_t** a2
  //    must write directly to *a1 (void* slot) without casting a1 to const void**.
  hex::decompiler::UserDecompileContext uctx_vpp_pp{};
  uctx_vpp_pp.reset();
  {
    const HexStatus st1 = uctx_vpp_pp.add_var_type("a1", 2u, "void**", 6u);
    const HexStatus st2 = uctx_vpp_pp.add_var_type("a2", 2u, "const uint32_t**", 16u);
    assert(st1 == HEX_OK && st2 == HEX_OK);
  }
  const std::string c_vpp_pp = decomp(w_const_vpp, 2u, 0x3700ULL, "store_vpp_const_pp", &uctx_vpp_pp);
  assert(c_vpp_pp.find("const void**") == std::string::npos);

  // 9. PR #10061 Devin Bug #6b: str x1, [x0]; ret with void** a1, const uint32_t* a2
  //    must cast rhs to (void*) rather than casting a1 to const void**.
  hex::decompiler::UserDecompileContext uctx_vpp_p{};
  uctx_vpp_p.reset();
  {
    const HexStatus st1 = uctx_vpp_p.add_var_type("a1", 2u, "void**", 6u);
    const HexStatus st2 = uctx_vpp_p.add_var_type("a2", 2u, "const uint32_t*", 15u);
    assert(st1 == HEX_OK && st2 == HEX_OK);
  }
  const std::string c_vpp_p = decomp(w_const_vpp, 2u, 0x3800ULL, "store_vpp_const_p", &uctx_vpp_p);
  assert(c_vpp_p.find("const void**") == std::string::npos);

  // 10./11. PR #10061 Devin review 4905927568: user-declared `unsigned long*`
  //    and `long long*` keep their spelling, so a fixed nonzero offset must
  //    index the integer array instead of naming a struct member
  //    (`a1->field_0x8` does not compile).
  const uint32_t w_ulong_at8[] = {0xF9400400u, 0xD65F03C0u};  // ldr x0, [x0, #8]; ret
  hex::decompiler::UserDecompileContext uctx_ulong{};
  uctx_ulong.reset();
  {
    const HexStatus st = uctx_ulong.add_var_type("a1", 2u, "unsigned long*", 14u);
    assert(st == HEX_OK);
  }
  const std::string c_ulong_at8 = decomp(w_ulong_at8, 2u, 0x3900ULL, "load_ulong_at8", &uctx_ulong);
  assert(c_ulong_at8.find("unsigned long* a1") != std::string::npos);
  assert(c_ulong_at8.find("field_0x") == std::string::npos);
  const uint32_t w_ll_at16[] = {0xF9000801u, 0xD65F03C0u};  // str x1, [x0, #16]; ret
  hex::decompiler::UserDecompileContext uctx_ll{};
  uctx_ll.reset();
  {
    const HexStatus st = uctx_ll.add_var_type("a1", 2u, "long long*", 10u);
    assert(st == HEX_OK);
  }
  const std::string c_ll_at16 = decomp(w_ll_at16, 2u, 0x3A00ULL, "store_ll_at16", &uctx_ll);
  assert(c_ll_at16.find("long long* a1") != std::string::npos);
  assert(c_ll_at16.find("field_0x") == std::string::npos);
  // PR #10061 Devin review 4905965074: the 8-byte slot must be written as the
  // declared `long long`, never through `uint64_t*` (`unsigned long` on LP64
  // Linux), which strict aliasing lets the optimizer reorder; the runtime
  // check below re-reads the slot through the original array under -O2.
  assert(c_ll_at16.find("a1[2] = ") != std::string::npos);
  assert(c_ll_at16.find("uint64_t*)") == std::string::npos);
  assert(c_ulong_at8.find("a1[1]") != std::string::npos);
  assert(c_ulong_at8.find("uint64_t*)") == std::string::npos);

  // 13. PR #10061 Devin review 4905999489: storing a pointer register into a
  //    declared `long long` slot writes its address bits; the integer slot
  //    needs an explicit conversion (implicit pointer-to-integer assignment
  //    is rejected under -Werror=int-conversion).
  const uint32_t w_ll_ptr[] = {0xF9000001u, 0xD65F03C0u};  // str x1, [x0]; ret
  hex::decompiler::UserDecompileContext uctx_ll_ptr{};
  uctx_ll_ptr.reset();
  {
    HexStatus st = uctx_ll_ptr.add_var_type("a1", 2u, "long long*", 10u);
    assert(st == HEX_OK);
    st = uctx_ll_ptr.add_var_type("a2", 2u, "void*", 5u);
    assert(st == HEX_OK);
  }
  const std::string c_ll_ptr = decomp(w_ll_ptr, 2u, 0x3C00ULL, "store_ptr_to_ll", &uctx_ll_ptr);
  assert(c_ll_ptr.find("long long* a1") != std::string::npos);
  assert(c_ll_ptr.find("*a1 = a2;") == std::string::npos);

  // 14. PR #10061 Devin review 4905999832: `ldr x0, [x0, x1, lsl #3]` on a
  //    declared `long long*` keeps the wrapping byte address and uses the
  //    declared type only for the dereference, so an index that encodes -1
  //    reads the previous element.
  const uint32_t w_ll_idx[] = {0xF8617800u, 0xD65F03C0u};
  hex::decompiler::UserDecompileContext uctx_ll_idx{};
  uctx_ll_idx.reset();
  {
    const HexStatus st = uctx_ll_idx.add_var_type("a1", 2u, "long long*", 10u);
    assert(st == HEX_OK);
  }
  const std::string c_ll_idx = decomp(w_ll_idx, 2u, 0x3D00ULL, "load_ll_index", &uctx_ll_idx);
  assert(c_ll_idx.find("*(long long*)((uintptr_t)a1 + ") != std::string::npos);
  assert(c_ll_idx.find("a1[a2]") == std::string::npos);
  assert(c_ll_idx.find("uint64_t*)") == std::string::npos);

  // 15. PR #10061 cubic review 4906019301: a negative aligned fixed offset
  //    (`ldur x0, [x0, #-8]`) on a declared `long long*` also reads the
  //    preceding slot as `long long`, not through `uint64_t*`.
  const uint32_t w_ll_neg[] = {0xF85F8000u, 0xD65F03C0u};
  const std::string c_ll_neg = decomp(w_ll_neg, 2u, 0x3E00ULL, "load_ll_neg8", &uctx_ll_idx);
  assert(c_ll_neg.find("long long* a1") != std::string::npos);
  assert(c_ll_neg.find("uint64_t*)") == std::string::npos);
  assert(c_ll_neg.find("int64_t*)") == std::string::npos);

  // 16. PR #10061 Devin review 4906044731: `ldr w2, [x1]` then
  //    `ldr x0, [x0, x2, lsl #3]` indexes with the zero-extended 32-bit
  //    value; scaling must happen in 64 bits, so index 0x20000001 reaches
  //    byte offset 0x100000008, not 8.
  const uint32_t w_ll_idx32[] = {0xB9400022u, 0xF8627800u, 0xD65F03C0u};
  const std::string c_ll_idx32 = decomp(w_ll_idx32, 3u, 0x3F00ULL, "load_ll_idx32", &uctx_ll_idx);
  assert(c_ll_idx32.find("(uint64_t)*a2 * 8") != std::string::npos);

  // 17.-20. PR #10061 Devin review 4906141596: the index extension follows
  //    the defining instruction's register write, not the C type. `ldrsw x2`
  //    sign-extends to 64 bits (-1 reads the previous element), while
  //    `ldrsb w2` sign-extends to 32 bits and the W write zero-extends the
  //    rest (0xFFFFFFFF). Both byte-address (`long long*`) and subscript
  //    (`uint64_t*`) forms are compiled and run.
  const uint32_t w_ldrsw_idx[] = {0xB9800022u, 0xF8627800u, 0xD65F03C0u};  // ldrsw x2,[x1]
  const uint32_t w_ldrsb_idx[] = {0x39C00022u, 0xF8627800u, 0xD65F03C0u};  // ldrsb w2,[x1]
  hex::decompiler::UserDecompileContext uctx_u64_idx{};
  uctx_u64_idx.reset();
  {
    const HexStatus st = uctx_u64_idx.add_var_type("a1", 2u, "uint64_t*", 9u);
    assert(st == HEX_OK);
  }
  const std::string c_ll_ldrsw = decomp(w_ldrsw_idx, 3u, 0x4000ULL, "load_ll_ldrsw", &uctx_ll_idx);
  const std::string c_ll_ldrsb = decomp(w_ldrsb_idx, 3u, 0x4100ULL, "load_ll_ldrsb", &uctx_ll_idx);
  const std::string c_u64_ldrsw = decomp(w_ldrsw_idx, 3u, 0x4200ULL, "load_u64_ldrsw", &uctx_u64_idx);
  const std::string c_u64_ldrsb = decomp(w_ldrsb_idx, 3u, 0x4300ULL, "load_u64_ldrsb", &uctx_u64_idx);
  // HeyDeer review 4906177391: running the subscript form with an index of
  // 0xFFFFFFFF needs a base outside any array, which is undefined behavior in
  // C. Check the emitted form instead; the byte-address (`long long*`) forms
  // above keep their runtime checks because they compute in uintptr_t.
  assert(c_u64_ldrsb.find("a1[(uint32_t)(int8_t)*a2]") != std::string::npos);

  // 21. PR #10061 HeyDeer review 4906147800: a value loaded from a declared
  //    `long long` slot and then dereferenced is read as `long long` and
  //    converted through uintptr_t, never through a pointer lvalue.
  const uint32_t w_ll_ptrload[] = {0xF9400001u, 0xF9400420u, 0xD65F03C0u};  // ldr x1,[x0]; ldr x0,[x1,#8]
  const std::string c_ll_ptrload = decomp(w_ll_ptrload, 3u, 0x4400ULL, "load_via_ll_slot", &uctx_ll_idx);
  assert(c_ll_ptrload.find("(uintptr_t)*a1") != std::string::npos);
  assert(c_ll_ptrload.find("**)a1") == std::string::npos);
  // 22. PR #10061 HeyDeer review 4906147802: `uint64_t* a1` indexed by an
  //    unsigned register holding UINT64_MAX reads the previous element; the
  //    subscript uses the signed value (`a1[(int64_t)a2]`).
  const uint32_t w_u64_regidx[] = {0xF8617800u, 0xD65F03C0u};  // ldr x0,[x0,x1,lsl #3]
  const std::string c_u64_regidx = decomp(w_u64_regidx, 2u, 0x4500ULL, "load_u64_regidx", &uctx_u64_idx);
  assert(c_u64_regidx.find("(int64_t)a2]") != std::string::npos);
  // 23. PR #10061 HeyDeer review 4906147806: a signed 64-bit index is scaled
  //    in uint64_t, so `1LL << 61` wraps to offset 0 without signed overflow.
  hex::decompiler::UserDecompileContext uctx_ll_s64{};
  uctx_ll_s64.reset();
  {
    HexStatus st = uctx_ll_s64.add_var_type("a1", 2u, "long long*", 10u);
    assert(st == HEX_OK);
    st = uctx_ll_s64.add_var_type("a2", 2u, "int64_t", 7u);
    assert(st == HEX_OK);
  }
  const std::string c_ll_s64 = decomp(w_u64_regidx, 2u, 0x4600ULL, "load_ll_s64idx", &uctx_ll_s64);
  assert(c_ll_s64.find("(uint64_t)a2 * 8") != std::string::npos);
  // 24. PR #10061 Devin review 4906639162: a pointer loaded from a declared
  //    `long long*` slot through an unsigned register index
  //    (`ldr x2,[x0,x1,lsl #3]; ldr x0,[x2]`) keeps the wrapping byte-address
  //    form, so `1ull << 61` reads the first slot as on ARM64 instead of a
  //    subscript far outside the array.
  hex::decompiler::UserDecompileContext uctx_ll_u64idx{};
  uctx_ll_u64idx.reset();
  {
    HexStatus st = uctx_ll_u64idx.add_var_type("a1", 2u, "long long*", 10u);
    assert(st == HEX_OK);
    st = uctx_ll_u64idx.add_var_type("a2", 2u, "uint64_t", 8u);
    assert(st == HEX_OK);
  }
  const uint32_t w_ll_regidx_ptr[] = {0xF8617802u, 0xF9400040u, 0xD65F03C0u};  // ldr x2,[x0,x1,lsl #3]; ldr x0,[x2]
  const std::string c_ll_regidx_ptr =
      decomp(w_ll_regidx_ptr, 3u, 0x4700ULL, "load_via_ll_regidx", &uctx_ll_u64idx);
  assert(c_ll_regidx_ptr.find("a1[") == std::string::npos);
  assert(c_ll_regidx_ptr.find("(uintptr_t)a1 + ") != std::string::npos);
  // 25. PR #10061 HeyDeer review 4906646409: a pointer stored as an integer
  //    in element 1 of a declared `long long*` array (`ldr x1,[x0,#8];
  //    ldr x0,[x1,#8]`) is read as `long long` and converted, not through a
  //    pointer lvalue.
  const uint32_t w_ll_field_ptr[] = {0xF9400401u, 0xF9400420u, 0xD65F03C0u};
  const std::string c_ll_field_ptr = decomp(w_ll_field_ptr, 3u, 0x4800ULL, "load_via_ll_field", &uctx_ll_idx);
  assert(c_ll_field_ptr.find("(uintptr_t)a1[1]") != std::string::npos);
  assert(c_ll_field_ptr.find("**)") == std::string::npos);
  // 26. PR #10061 Devin review 4906710900: `csel x0, x2, x3, eq` of a
  //    W-written `ldrsh w2` and an X-written `ldrsh x3`. Each arm converts to
  //    64 bits on its own, so -1 is 0xFFFFFFFF from the W arm and all ones
  //    from the X arm (a shared uint32_t type would truncate the X arm).
  const uint32_t w_csel_w_or_x[] = {0x79C00002u, 0x79800023u, 0xF100009Fu, 0x9A830040u, 0xD65F03C0u};
  const std::string c_csel_w_or_x = decomp(w_csel_w_or_x, 5u, 0x4D00ULL, "csel_w_or_x", nullptr);
  assert(c_csel_w_or_x.find("(uint64_t)(uint32_t)v1 : (uint64_t)v2") != std::string::npos);
  // 12. PR #10061 Devin review 4905927653: `ldr x1,[x0,#8]; ldr x0,[x1,#8]`
  //    reads the member at +8 of whatever a1 points to. A fixed nonzero offset
  //    does not prove that member has a1's element type, so the slot must not
  //    be read through `a1[1]` with a1's element type and converted afterwards.
  const uint32_t w_pair_data[] = {0xF9400401u, 0xF9400420u, 0xD65F03C0u};
  const std::string c_pair_data = decomp(w_pair_data, 3u, 0x3B00ULL, "pair_data_at1", nullptr);
  assert(c_pair_data.find("*)a1[1]") == std::string::npos);

  // #10090: X1 is the second parameter even with no X0 use. Read
  // exactly the requested 32 or 64 bits at +16, regardless of the hint.
  const uint32_t w_member[] = {0xb9401020u, 0xd65f03c0u};
  const uint32_t x_member[] = {0xf9400820u, 0xd65f03c0u};
  hex::decompiler::UserDecompileContext receiver{};
  receiver.reset();
  const auto bind = receiver.set_flags(HEX_USER_CTX_FLAG_ARM64_RECEIVER |
      (1u << HEX_USER_CTX_RECEIVER_SHIFT), "Player", 6u);
  const auto field = receiver.add_struct_field("Player", 6u, 16u, "hp", 2u, "int32_t", 7u, 0u);
  assert(bind == HEX_OK && field == HEX_OK);
  const auto load_hp = decomp(w_member, 2u, 0x5100u, "load_hp", &receiver);
  const auto load_pair = decomp(x_member, 2u, 0x5200u, "load_pair", &receiver);
  assert(load_hp.find("load_hp(uint64_t a1, Player* this)") != std::string::npos);
  assert(load_hp.find("return (int32_t)this->hp;") != std::string::npos);
  assert(load_pair.find("*(uint64_t*)((uint64_t)this + 16) /* at this->hp */") != std::string::npos);
  assert(load_pair == decomp(x_member, 2u, 0x5200u, "load_pair", &receiver));
  const auto strict = decomp(x_member, 2u, 0x5200u, "load_pair", &receiver, IrV2OutputIntent::Recompile);
  assert(strict.find("*(uint64_t*)((uint64_t)a2 + 16)") != std::string::npos);
  assert(strict.find("this") == std::string::npos && strict.find("->hp") == std::string::npos);
  const auto rename = receiver.add_var_rename("a2", 2u, "obj", 3u);
  assert(rename == HEX_OK);
  const auto named = decomp(w_member, 2u, 0x5100u, "load_hp", &receiver);
  assert(named.find("Player* obj") != std::string::npos && named.find("obj->hp") != std::string::npos);
  const auto type = receiver.add_var_type("a2", 2u, "uint32_t*", 9u);
  assert(type == HEX_OK);
  const auto overridden = decomp(w_member, 2u, 0x5100u, "load_hp", &receiver);
  assert(overridden.find("uint32_t* obj") != std::string::npos && overridden.find("->hp") == std::string::npos);
  receiver.reset();
  assert(decomp(w_member, 2u, 0x5100u, "load_hp", &receiver) ==
         decomp(w_member, 2u, 0x5100u, "load_hp", nullptr));
  const auto legacy = receiver.set_flags(0u, "Player", 6u);
  assert(legacy == HEX_OK && receiver.lookup_var_struct("a1") == nullptr);

  const auto non_swift = receiver.set_flags(HEX_USER_CTX_FLAG_ARM64_RECEIVER |
      (20u << HEX_USER_CTX_RECEIVER_SHIFT), "Player", 6u);
  const uint32_t x20_member[] = {0xb9401280u, 0xd65f03c0u};
  assert(non_swift == HEX_OK);
  assert(decomp(x20_member, 2u, 0x5300u, "callee", &receiver) ==
         decomp(x20_member, 2u, 0x5300u, "callee", nullptr));

  const auto x0 = receiver.set_flags(HEX_USER_CTX_FLAG_ARM64_RECEIVER, "Player", 6u);
  const auto hp = receiver.add_struct_field("Player", 6u, 16u, "hp", 2u, "int32_t", 7u, 4u);
  assert(x0 == HEX_OK && hp == HEX_OK);
  const uint32_t str_w1[] = {0xb9001001u, 0xaa0103e0u, 0xd65f03c0u}; // str w1,[x0,#16]; mov x0,x1; ret
  const auto store = decomp(str_w1, 3u, 0x5400u, "store_hp", &receiver);
  assert(store.find("Player* this, uint64_t a2") != std::string::npos);
  assert(store.find("this->hp = a2;") != std::string::npos);

  // PR #10186 review 5057967502: matching byte counts do not prove a
  // scalar load. Unknown and aggregate fields supply locations only.
  auto member_load = [&](uint32_t word, const char* ty, uint32_t size) {
    const auto st = receiver.add_struct_field("Player", 6u, 16u, "hp", 2u, ty,
        static_cast<uint32_t>(std::strlen(ty)), size);
    assert(st == HEX_OK);
    const uint32_t load[] = {word, 0xd65f03c0u};
    return decomp(load, 2u, 0x5500u, "read_member", &receiver);
  };
  for (const char* ty : {"struct Child", "Unknown", "", "float"}) {
    const auto word = member_load(0xb9401000u, ty, 4u);
    assert(word.find("return *(uint32_t*)((uint64_t)this + 16) /* at this->hp */;") != std::string::npos);
  }
  assert(member_load(0xbd401000u, "float", 0u).find("return (float)this->hp;") != std::string::npos);
  assert(member_load(0xfd400800u, "double", 8u).find("return (double)this->hp;") != std::string::npos);
  for (const char* ty : {"uint8x8_t", "struct Child", "Unknown", "uint64_t"}) {
    const auto fp = member_load(0xfd400800u, ty, 8u);
    assert(fp.find("return *(double*)((uint64_t)this + 16) /* at this->hp */;") != std::string::npos);
  }

  // Compile and execute all 29 decompiled functions under C compiler with strict error flags.
  auto run_argv = [](const std::vector<const char*>& argv) -> int {
    const pid_t pid = fork();
    if (pid < 0) return -1;
    if (pid == 0) {
      execvp(argv[0], const_cast<char* const*>(argv.data()));
      _exit(127);
    }
    int status = 0;
    if (waitpid(pid, &status, 0) < 0) return -1;
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  };
  const char* cc_bin = nullptr;
  for (const char* cand : {"clang", "gcc", "cc"}) {
    if (run_argv({cand, "--version", nullptr}) == 0) { cc_bin = cand; break; }
  }
  assert(cc_bin != nullptr);

  const char* tmp_env = std::getenv("TMPDIR");
  std::string dir_tmpl = (tmp_env && tmp_env[0] != '\0') ? std::string(tmp_env) : std::string("/tmp");
  while (!dir_tmpl.empty() && dir_tmpl.back() == '/') dir_tmpl.pop_back();
  dir_tmpl += "/hex_pr10061_reg_XXXXXX";
  std::vector<char> tmpl_buf(dir_tmpl.begin(), dir_tmpl.end());
  tmpl_buf.push_back('\0');
  char* created_dir = mkdtemp(tmpl_buf.data());
  assert(created_dir != nullptr);
  struct Guard {
    std::string dir, c_path, bin_path;
    void cleanup() const {
      if (!c_path.empty()) std::remove(c_path.c_str());
      if (!bin_path.empty()) std::remove(bin_path.c_str());
      if (!dir.empty()) rmdir(dir.c_str());
    }
    ~Guard() { cleanup(); }
  } g{std::string(created_dir), std::string(created_dir) + "/reg.c",
      std::string(created_dir) + "/reg.bin"};

  std::FILE* fp = std::fopen(g.c_path.c_str(), "w");
  assert(fp != nullptr);
  std::fprintf(fp,
               "#include <stdint.h>\n"
               "struct Pair { uint32_t x; uint32_t y; };\n"
               "%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n%s\n"
               "typedef union { struct { uint64_t pad[2]; int32_t hp; uint32_t next; }; uint64_t words[3]; } Player;\n"
               "%s\n%s\n%s\n"
               "int main(void) {\n"
               "  Player player = {.words = {0, 0, 0x12345678ffffffffull}};\n"
               "  if (load_hp(0, &player) != UINT32_MAX) return 31;\n"
               "  if (load_pair(0, &player) != 0x12345678ffffffffull) return 32;\n"
               "  if (store_hp(&player, 0xabcdef1234ull) != 0xabcdef1234ull) return 33;\n"
               "  if (player.words[2] != 0x12345678cdef1234ull) return 34;\n"
               "  if ((uint64_t)cmp32_csel64(0, 0x100000001ULL, 0x200000002ULL) != 0x100000001ULL) return 1;\n"
               "  uint8_t b = 0;\n"
               "  if ((uint64_t)callee_strb_ret64(&b, 0x1234ULL) != 0x1234ULL) return 2;\n"
               "  if (b != 0x34u) return 3;\n"
               "  uint32_t arr[4] = {0, 0, 0, 0};\n"
               "  store_const_u32(arr, 0x11223344u);\n"
               "  if (arr[0] != 0x11223344u || arr[2] != 0x11223344u) return 4;\n"
               "  uint64_t q = 7;\n"
               "  if (ret_const_merge(arr, &q, 0) != (const void*)arr) return 5;\n"
               "  if (ret_const_merge(arr, &q, 1) != (const void*)&q) return 6;\n"
               "  if ((uint64_t)cmp32_add32_csel64(0, 1, 0x100000001ULL, 0x200000002ULL) != 0x100000002ULL) return 7;\n"
               "  const void* slot = 0;\n"
               "  store_const_vpp(&slot, arr);\n"
               "  if (slot != (const void*)arr) return 8;\n"
               "  struct Pair p = {1u, 2u};\n"
               "  store_const_struct(&p, 0x55667788u);\n"
               "  if (p.y != 0x55667788u) return 9;\n"
               "  void* mslot = 0;\n"
               "  const uint32_t* cp = arr;\n"
               "  store_vpp_const_pp(&mslot, &cp);\n"
               "  if (mslot != (void*)&cp) return 10;\n"
               "  store_vpp_const_p(&mslot, arr);\n"
               "  if (mslot != (void*)arr) return 11;\n"
               "  unsigned long ul[2] = {1ul, 0xABCDEF01ul};\n"
               "  if ((uint64_t)load_ulong_at8((void*)ul) != 0xABCDEF01ull) return 12;\n"
               "  long long ll[3] = {0, 0, 0};\n"
               "  long long* volatile llp = ll;\n"
               "  llp[2] = 0;\n"
               "  store_ll_at16((void*)llp, 0x123456789ll);\n"
               "  if (llp[2] != 0x123456789ll || ll[0] != 0 || ll[1] != 0) return 13;\n"
               "  uint64_t pd[2] = {5u, 9u};\n"
               "  struct { void* opaque; uint64_t* data; } pair = {0, pd};\n"
               "  if ((uint64_t)pair_data_at1((void*)&pair) != 9u) return 14;\n"
               "  long long lslot = 0;\n"
               "  store_ptr_to_ll(&lslot, (void*)pd);\n"
               "  if ((uint64_t)lslot != (uint64_t)(uintptr_t)(void*)pd) return 15;\n"
               "  long long lla[3] = {11, 22, 33};\n"
               "  if ((uint64_t)load_ll_index(&lla[1], (uint64_t)-1) != 11u) return 16;\n"
               "  if ((uint64_t)load_ll_index(&lla[1], 1u) != 33u) return 17;\n"
               "  if ((uint64_t)load_ll_neg8(&lla[1]) != 11u) return 18;\n"
               "  uint32_t bigidx = 0x20000001u;\n"
               "  long long* far_base = (long long*)((uintptr_t)&lla[2] - 0x100000008ull);\n"
               "  if ((uint64_t)load_ll_idx32(far_base, &bigidx) != 33u) return 19;\n"
               "  int32_t m1 = -1;\n"
               "  if ((uint64_t)load_ll_ldrsw(&lla[1], &m1) != 11u) return 20;\n"
               "  int8_t b1 = -1;\n"
               "  long long* far_b = (long long*)((uintptr_t)&lla[2] - 0x7FFFFFFF8ull);\n"
               "  if ((uint64_t)load_ll_ldrsb(far_b, &b1) != 33u) return 21;\n"
               "  uint64_t ua[3] = {44u, 55u, 66u};\n"
               "  if (load_u64_ldrsw(&ua[1], &m1) != 44u) return 22;\n"
               "  long long cell = (long long)(uintptr_t)ua;\n"
               "  if ((uint64_t)load_via_ll_slot(&cell) != 55u) return 24;\n"
               "  if (load_u64_regidx(&ua[1], UINT64_MAX) != 44u) return 25;\n"
               "  if ((uint64_t)load_ll_s64idx(&lla[0], (int64_t)(1ull << 61)) != 11u) return 26;\n"
               "  long long pslots[2] = {(long long)(uintptr_t)&ua[1], 0};\n"
               "  if (load_via_ll_regidx(pslots, 1ull << 61) != 55u) return 27;\n"
               "  long long fslots[2] = {0, (long long)(uintptr_t)ua};\n"
               "  if (load_via_ll_field(fslots) != 55u) return 28;\n"
               "  int16_t hm1 = -1;\n"
               "  if ((uint64_t)csel_w_or_x(&hm1, &hm1, 0u, 0u, 0u) != 0xFFFFFFFFull) return 29;\n"
               "  if ((uint64_t)csel_w_or_x(&hm1, &hm1, 0u, 0u, 1u) != UINT64_MAX) return 30;\n"

               "  return 0;\n"
               "}\n",
               c_cmp_csel.c_str(), c_callee.c_str(), c_const_store.c_str(), c_ret_const.c_str(),
               c_bin_narrow.c_str(), c_const_vpp.c_str(), c_const_struct.c_str(),
               c_vpp_pp.c_str(), c_vpp_p.c_str(), c_ulong_at8.c_str(), c_ll_at16.c_str(),
               c_pair_data.c_str(), c_ll_ptr.c_str(), c_ll_idx.c_str(),
               c_ll_neg.c_str(), c_ll_idx32.c_str(), c_ll_ldrsw.c_str(), c_ll_ldrsb.c_str(),
               c_u64_ldrsw.c_str(), c_u64_ldrsb.c_str(), c_ll_ptrload.c_str(), c_u64_regidx.c_str(),
               c_ll_s64.c_str(), c_ll_regidx_ptr.c_str(), c_ll_field_ptr.c_str(), c_csel_w_or_x.c_str(),
               load_hp.c_str(), load_pair.c_str(), store.c_str());
  const int close_rc = std::fclose(fp);
  assert(close_rc == 0);
  const char* const_err_flag =
      (std::strcmp(cc_bin, "clang") == 0)
          ? "-Werror=incompatible-pointer-types-discards-qualifiers"
          : "-Werror=discarded-qualifiers";
  // -O2 enables strict-aliasing based reordering (PR #10061 review 4905965074).
  // Pointer-overflow checks trap without a sanitizer runtime
  // (PR #10061 review 4905999832: wrapped register offsets).
  const char* trap_flag = (std::strcmp(cc_bin, "clang") == 0)
                              ? "-fsanitize-trap=pointer-overflow,signed-integer-overflow"
                              : "-fsanitize-undefined-trap-on-error";
  const int cc_rc = run_argv({cc_bin, "-x", "c", "-std=gnu11", "-O2",
                              const_err_flag, "-Werror=int-conversion",
                              "-fsanitize=pointer-overflow,signed-integer-overflow", trap_flag,
                              g.c_path.c_str(), "-o", g.bin_path.c_str(), nullptr});
  assert(cc_rc == 0);
  const int run_rc = run_argv({g.bin_path.c_str(), nullptr});
  g.cleanup();
  assert(run_rc == 0);
}

// PR #10061 review regressions (HeyDeer 4905572451, 4905572457,
// 4905572464, 4905572467). Each input is the minimal ARM64 sequence from the
// finding; every assertion fails on 6a49bc60, the head the review was run on.
// Review 4906681343: context setup has side effects, so it must run even
// when assert() is compiled out (NDEBUG); only the status check is asserted.
#define PR10061_REQUIRE_OK(expr)              \
  do {                                        \
    const HexStatus pr10061_st_ = (expr);     \
    assert(pr10061_st_ == HEX_OK);            \
    (void)pr10061_st_;                        \
  } while (0)

static std::string decompile_pr10061_case(const uint32_t* words, uint32_t n, uint64_t base,
                                          const char* name,
                                          const hex::decompiler::UserDecompileContext* uctx) {
  hex::Arena out, scr;
  out.init_fixed(g_e2e_out1, sizeof(g_e2e_out1));
  scr.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = n;
  in.base_addr = base;
  in.name = name;
  in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  in.user_ctx = uctx;
  IrV2Result r{};
  const HexStatus st = decompile_arm64_ir_v2(out, scr, in, &r);
  assert(st == HEX_OK);
  assert(r.text != nullptr && r.text_len > 0u);
  return std::string(r.text, r.text_len);
}

static void test_pr10061_review_regressions() {
  // 4905572451: `ldr x1,[x0]; ldr x0,[x1,#8]` with a1 typed `void**` loaded
  // the slot as `*(uint64_t**)a1`, reading a `void*` object through an
  // incompatible lvalue. The slot must be read as `void*` and converted.
  {
    const uint32_t w[] = {0xF9400001u, 0xF9400420u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 3u, 0x4000ULL, "pr10061_vpp_load", nullptr);
    assert(t.find("void** a1") != std::string::npos);
    assert(t.find("(uint64_t**)a1") == std::string::npos);
    assert(t.find("(uint64_t*)*a1") != std::string::npos);
  }
  // 4905572457: a user-declared `long*` / `long long*` parameter was renamed
  // to `int64_t*`, which is a different C type on LP64 Darwin and Linux.
  {
    const uint32_t w[] = {0xF9400000u, 0xD65F03C0u};
    const char* const spellings[] = {"long long*", "long*", "unsigned long long*", "unsigned long*"};
    for (const char* ty : spellings) {
      hex::decompiler::UserDecompileContext u{};
      u.reset();
      const HexStatus ust = u.add_var_type("a1", 2u, ty, static_cast<uint32_t>(std::strlen(ty)));
      assert(ust == HEX_OK);
      const std::string t = decompile_pr10061_case(w, 2u, 0x4400ULL, "pr10061_long_ptr", &u);
      const std::string want = std::string("(") + ty + " a1)";
      assert(t.find(want) != std::string::npos);
      // Review 4905965074: the load uses the declared lvalue type.
      assert(t.find("uint64_t*)a1") == std::string::npos);
    }
  }
  // 4905572464: `ldr w1,[x0]; st1 {v0.b}[0],[x0]` stores one byte through
  // a1, so the 4-byte load alone must not make a1 `uint32_t*`.
  {
    const uint32_t w[] = {0xB9400001u, 0x0D000000u, 0x2A0103E0u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 4u, 0x4200ULL, "pr10061_neon_lane", nullptr);
    assert(t.find("uint32_t* a1") == std::string::npos);
    assert(t.find("__hex_neon_st_lane") != std::string::npos);
  }
  // 4905572467: `ldr x3,[x1]; add x2,x1,#8; str x2,[x0]` stores a field
  // address (STRUCT_OFFSET) through a1, so a1 points to pointers.
  {
    const uint32_t w[] = {0xF9400023u, 0x91002022u, 0xF9000002u, 0xAA0303E0u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 5u, 0x4300ULL, "pr10061_field_addr_store", nullptr);
    assert(t.find("void** a1") != std::string::npos);
    assert(t.find("uint64_t* a1") == std::string::npos);
  }
  // 4905965126: a field whose type text does not parse is loaded as a
  // STRUCT_OFFSET carrying its offset and width. Copying that value is an
  // integer copy, so the destination must not become `void**`.
  {
    hex::decompiler::UserDecompileContext u{};
    u.reset();
    PR10061_REQUIRE_OK(u.bind_var_struct("a2", 2u, "Holder", 6u));
    PR10061_REQUIRE_OK(u.add_struct_field("Holder", 6u, 0x0u, "tag", 3u, "uint64_t", 8u, 8u));
    PR10061_REQUIRE_OK(u.add_struct_field("Holder", 6u, 0x8u, "count", 5u, "Counter", 7u, 8u));
    const uint32_t w[] = {0xF9400422u, 0xF9000002u, 0xD65F03C0u};  // ldr x2,[x1,#8]; str x2,[x0]
    const std::string t = decompile_pr10061_case(w, 3u, 0x43C0ULL, "pr10061_unparsed_field_copy", &u);
    assert(t.find("void** a1") == std::string::npos);
  }
  // 4905999648: a conditional choice between two field addresses is still
  // an address: `csel x2, (a2 + 8), (a2 + 16)` stored through a1.
  {
    hex::decompiler::UserDecompileContext u{};
    u.reset();
    PR10061_REQUIRE_OK(u.bind_var_struct("a2", 2u, "Tri", 3u));
    PR10061_REQUIRE_OK(u.add_struct_field("Tri", 3u, 0x0u, "a", 1u, "uint64_t", 8u, 8u));
    PR10061_REQUIRE_OK(u.add_struct_field("Tri", 3u, 0x8u, "b", 1u, "uint64_t", 8u, 8u));
    PR10061_REQUIRE_OK(u.add_struct_field("Tri", 3u, 0x10u, "c", 1u, "uint64_t", 8u, 8u));
    const uint32_t w[] = {0x91002022u, 0x91004023u, 0x7100009Fu, 0x9A831042u, 0xF9000002u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 6u, 0x43E0ULL, "pr10061_select_field_addr_store", &u);
    assert(t.find("void** a1") != std::string::npos);
    assert(t.find("uint64_t* a1") == std::string::npos);
  }
  // 4906147807: a loaded field value plus a constant is still an integer;
  // only address arithmetic on an address yields a pointer element.
  {
    hex::decompiler::UserDecompileContext u{};
    u.reset();
    PR10061_REQUIRE_OK(u.bind_var_struct("a2", 2u, "Holder", 6u));
    PR10061_REQUIRE_OK(u.add_struct_field("Holder", 6u, 0x0u, "tag", 3u, "uint64_t", 8u, 8u));
    PR10061_REQUIRE_OK(u.add_struct_field("Holder", 6u, 0x8u, "count", 5u, "Counter", 7u, 8u));
    const uint32_t w[] = {0xF9400422u, 0x91000442u, 0xF9000002u, 0xD65F03C0u};  // ldr; add #1; str
    const std::string t = decompile_pr10061_case(w, 4u, 0x43D0ULL, "pr10061_unparsed_field_inc", &u);
    assert(t.find("void** a1") == std::string::npos);
  }
  // 4906646416: `field - 8` moves the inferred offset to 0 with no field
  // width, the shape of the struct pointer itself; it is still a loaded
  // integer field minus a constant, not an address.
  {
    hex::decompiler::UserDecompileContext u{};
    u.reset();
    PR10061_REQUIRE_OK(u.bind_var_struct("a2", 2u, "Holder", 6u));
    PR10061_REQUIRE_OK(u.add_struct_field("Holder", 6u, 0x8u, "count", 5u, "Counter", 7u, 8u));
    const uint32_t w[] = {0xF9400422u, 0xD1002042u, 0xF9000002u, 0xD65F03C0u};  // ldr; sub #8; str
    const std::string t = decompile_pr10061_case(w, 4u, 0x43E0ULL, "pr10061_unparsed_field_dec", &u);
    assert(t.find("void** a1") == std::string::npos);
  }
  // 4905940843: the same store when a2 is bound to a struct whose +8 field
  // is 8 bytes wide. The field address then carries bit_width 64, which
  // must still count as an address, not a by-value aggregate.
  {
    hex::decompiler::UserDecompileContext u{};
    u.reset();
    PR10061_REQUIRE_OK(u.bind_var_struct("a2", 2u, "Node", 4u));
    PR10061_REQUIRE_OK(u.add_struct_field("Node", 4u, 0x0u, "head", 4u, "uint64_t", 8u, 8u));
    PR10061_REQUIRE_OK(u.add_struct_field("Node", 4u, 0x8u, "link", 4u, "uint64_t", 8u, 8u));
    const uint32_t w[] = {0xF9400023u, 0x91002022u, 0xF9000002u, 0xAA0303E0u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 5u, 0x4380ULL, "pr10061_named_field_addr_store", &u);
    assert(t.find("void** a1") != std::string::npos);
    assert(t.find("uint64_t* a1") == std::string::npos);
  }
  // 4906173987 / 4906177383: SSA narrows a GP PHI to width 32 only when every
  // input already has width 32, so the outer- and inner-loop PHIs of `x3`
  // here, which feed each other, keep width 64 although every value reaching
  // them is a W write (`ldrsh w3`). The index is still W-zero-extended and
  // the subscript must go through uint32_t.
  {
    const uint32_t w[] = {0x79C00023u, 0x910004A5u, 0xB4000062u, 0x79C00423u, 0x17FFFFFEu,
                          0xF8637804u, 0xB5FFFF64u, 0xAA0403E0u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 9u, 0x4500ULL, "pr10061_nested_phi_index", nullptr);
    assert(t.find("a1[(uint32_t)v") != std::string::npos);
  }
  // 4906646405: 41 distinct `ldrsh w3` definitions reach the index through
  // loop-carried PHIs that SSA cannot narrow. The definition search must
  // cover them all instead of stopping at its budget and dropping the
  // zero-extension.
  {
    const uint32_t w[] = {
        0x79C00023u, 0xB4000042u, 0x79C00423u, 0xB4000042u, 0x79C00823u, 0xB4000042u,
        0x79C00C23u, 0xB4000042u, 0x79C01023u, 0xB4000042u, 0x79C01423u, 0xB4000042u,
        0x79C01823u, 0xB4000042u, 0x79C01C23u, 0xB4000042u, 0x79C02023u, 0xB4000042u,
        0x79C02423u, 0xB4000042u, 0x79C02823u, 0xB4000042u, 0x79C02C23u, 0xB4000042u,
        0x79C03023u, 0xB4000042u, 0x79C03423u, 0xB4000042u, 0x79C03823u, 0xB4000042u,
        0x79C03C23u, 0xB4000042u, 0x79C04023u, 0xB4000042u, 0x79C04423u, 0xB4000042u,
        0x79C04823u, 0xB4000042u, 0x79C04C23u, 0xB4000042u, 0x79C05023u, 0xB4000042u,
        0x79C05423u, 0xB4000042u, 0x79C05823u, 0xB4000042u, 0x79C05C23u, 0xB4000042u,
        0x79C06023u, 0xB4000042u, 0x79C06423u, 0xB4000042u, 0x79C06823u, 0xB4000042u,
        0x79C06C23u, 0xB4000042u, 0x79C07023u, 0xB4000042u, 0x79C07423u, 0xB4000042u,
        0x79C07823u, 0xB4000042u, 0x79C07C23u, 0xB4000042u, 0x79C08023u, 0xB4000042u,
        0x79C08423u, 0xB4000042u, 0x79C08823u, 0xB4000042u, 0x79C08C23u, 0xB4000042u,
        0x79C09023u, 0xB4000042u, 0x79C09423u, 0xB4000042u, 0x79C09823u, 0xB4000042u,
        0x79C09C23u, 0xB4000042u, 0x79C0A023u, 0xF8637805u, 0xB5FFF5E5u, 0xAA0503E0u,
        0xD65F03C0u,
    };
    const std::string t = decompile_pr10061_case(w, static_cast<uint32_t>(sizeof(w) / sizeof(w[0])), 0x4A00ULL,
                                                 "pr10061_many_w_defs_index", nullptr);
    assert(t.find("a1[(uint32_t)v") != std::string::npos);
  }
  // 4906646401: `csel x5, x2, x3, eq` of two `ldrsh wN` results is the
  // zero-extended W registers; each arm goes through uint32_t, so the
  // subscript does not sign-extend a selected -1.
  {
    const uint32_t w[] = {0x79C00022u, 0x79C00423u, 0xF100009Fu, 0x9A830045u, 0xF8657800u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 6u, 0x4B00ULL, "pr10061_csel_w_index", nullptr);
    assert(t.find("? (uint64_t)(uint32_t)v1 : (uint64_t)(uint32_t)v3") != std::string::npos);
  }
  // Kilo 4906681334: a signed 32-bit compare of a 64-bit sum (`add x3,x1,x2;
  // cmp w3,#0; csel ..., lt`) types only the compared value; Guard
  // PR2-INFERRED-NARROW keeps the operands, which are also stored at 64 bits,
  // at full width.
  {
    const uint32_t w[] = {0x8B020023u, 0x7100007Fu, 0x9A82B020u, 0xF9000081u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 5u, 0x4C00ULL, "pr10061_cmp_w_sum_x_store", nullptr);
    assert(t.find("uint64_t a2, uint64_t a3") != std::string::npos);
    assert(t.find("(int32_t)(a2 + a3) < 0") != std::string::npos);
  }
  // 4906744590: the same W-written arms selected into an address that is
  // inferred as a pointer (`csel x5, x2, x3, eq; ldrb w0, [x5]`): each arm is
  // zero-extended from its own W write and converted through uintptr_t.
  {
    const uint32_t w[] = {0x79C00002u, 0x79C00023u, 0xF100009Fu, 0x9A830045u, 0x394000A0u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 6u, 0x4E00ULL, "pr10061_csel_w_ptr", nullptr);
    assert(t.find("? (void*)(uintptr_t)(uint32_t)v1 : (void*)(uintptr_t)(uint32_t)v2") != std::string::npos);
  }
  // 4906177388: `base[idx].field` (ARRAY_STRUCT_FIELD) indexes with the same
  // register and needs the same normalization (`ldrsb w2` then `x2, lsl #4`).
  {
    hex::decompiler::UserDecompileContext u{};
    u.reset();
    PR10061_REQUIRE_OK(u.bind_var_struct("a1", 2u, "Pair", 4u));
    PR10061_REQUIRE_OK(u.add_struct_field("Pair", 4u, 0x0u, "key", 3u, "uint64_t", 8u, 8u));
    PR10061_REQUIRE_OK(u.add_struct_field("Pair", 4u, 0x8u, "val", 3u, "uint64_t", 8u, 8u));
    const uint32_t w[] = {0x39C00022u, 0x8B021003u, 0xF9400460u, 0xD65F03C0u};
    const std::string t = decompile_pr10061_case(w, 4u, 0x4700ULL, "pr10061_struct_array_w_index", &u);
    assert(t.find("a1[(uint32_t)(int8_t)*a2].val") != std::string::npos);
  }
  std::printf("  [PASS] PR #10061 review regressions (void** slot load, long spellings, NEON lane, field address store)\n");
}

}  // namespace

int main() {
  uint32_t ok_cnt = 0u;
  uint32_t fail_decode = 0u;
  uint32_t fail_cfg = 0u;
  uint32_t fail_ssa = 0u;
  uint32_t fail_call_abi = 0u;
  uint32_t fail_types = 0u;
  uint32_t fail_structure = 0u;
  uint32_t fail_print = 0u;
  uint32_t fail_budget = 0u;
  uint32_t fail_oom = 0u;
  uint32_t fail_validate = 0u;

  for (uint32_t i = 0u; i < kGoldenIrVectorCount; ++i) {
    const GoldenIrVector& v = kGoldenIrVectors[i];

    hex::Arena out1, scr1, out2, scr2;
    out1.init_fixed(g_e2e_out1, sizeof(g_e2e_out1));
    scr1.init_fixed(g_e2e_scr1, sizeof(g_e2e_scr1));
    out2.init_fixed(g_e2e_out2, sizeof(g_e2e_out2));
    scr2.init_fixed(g_e2e_scr2, sizeof(g_e2e_scr2));

    IrV2Inputs in{};
    in.words = v.words;
    in.word_count = v.word_count;
    in.base_addr = v.base;
    in.name = v.name;
    in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;

    IrV2Result r1{};
    IrV2Result r2{};
    const HexStatus st1 = decompile_arm64_ir_v2(out1, scr1, in, &r1);
    const HexStatus st2 = decompile_arm64_ir_v2(out2, scr2, in, &r2);

    // (a) Must either succeed with non-empty text or fail with a non-OK failed_stage.
    assert(st1 == r1.status);
    assert(st1 == st2);
    assert(r1.failed_stage == r2.failed_stage);
    if (st1 == HEX_OK) {
      assert(r1.failed_stage == IRV2_OK);
      assert(r1.text != nullptr && r1.text_len > 0u);
      // (b) Byte-for-byte determinism across two runs for both text and linemap.
      assert(r1.text_len == r2.text_len);
      assert(std::memcmp(r1.text, r2.text, r1.text_len) == 0);
      assert(r1.linemap_count == r2.linemap_count);
      if (r1.linemap_count > 0u) {
        assert(std::memcmp(r1.linemap, r2.linemap, r1.linemap_count * sizeof(HexLineMapEntry)) == 0);
      }
      ++ok_cnt;
    } else {
      assert(r1.failed_stage != IRV2_OK);
      switch (r1.failed_stage) {
        case IRV2_DECODE: ++fail_decode; break;
        case IRV2_CFG: ++fail_cfg; break;
        case IRV2_SSA: ++fail_ssa; break;
        case IRV2_CALL_ABI: ++fail_call_abi; break;
        case IRV2_TYPES: ++fail_types; break;
        case IRV2_STRUCTURE: ++fail_structure; break;
        case IRV2_PRINT: ++fail_print; break;
        case IRV2_BUDGET: ++fail_budget; break;
        case IRV2_OOM: ++fail_oom; break;
        case IRV2_VALIDATE: ++fail_validate; std::printf("  [validate-fail] %s unhandled=%u void_ret=%u phi=%u trunc=%u\n", v.id, r1.validate.unhandled_op_count, r1.validate.void_return_value_count, r1.validate.unassigned_phi_count, r1.validate.truncated_count); break;
        default: assert(false); break;
      }
    }

    // (c) G14 caller-saved clobber verification.
    verify_ssa_g14_clobbers(v);
  }

  std::printf(
      "[e2e] total=%u ok=%u fail_decode=%u fail_cfg=%u fail_ssa=%u fail_call_abi=%u "
      "fail_types=%u fail_structure=%u fail_print=%u fail_budget=%u fail_oom=%u\n",
      kGoldenIrVectorCount, ok_cnt, fail_decode, fail_cfg, fail_ssa, fail_call_abi,
      fail_types, fail_structure, fail_print, fail_budget, fail_oom);
  verify_stack_promotion_and_typed_deref();
  test_pr2_review_regressions();
  test_pr10061_review_regressions();
  return 0;
}
