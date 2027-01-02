#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {

alignas(16) uint8_t g_out[2 * 1024 * 1024];
alignas(16) uint8_t g_scratch[8 * 1024 * 1024];

constexpr uint32_t kRet = 0xD65F03C0u;

template <size_t N>
std::string decompile_ok(const uint32_t (&words)[N], const char* name) {
  hex::Arena out_arena, scr_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scr_arena.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = static_cast<uint32_t>(N);
  in.base_addr = 0x1000ULL;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scr_arena, in, &out);
  if (st != HEX_OK) {
    std::fprintf(stderr, "[FAIL] %s: status=%d stage=%d unhandled=%u unknown_args=%u undeclared=%u unassigned_phi=%u loss=%u\n",
                 name, st, out.failed_stage, out.validate.unhandled_op_count,
                 out.validate.unknown_arg_count, out.validate.undeclared_ref_count,
                 out.validate.unassigned_phi_count, out.loss_flags);
  }
  assert(st == HEX_OK);
  assert(out.validate.ok);
  assert(out.text && out.text_len > 0u);
  return std::string(out.text, out.text_len);
}

template <size_t N>
void decompile_unsupported(const uint32_t (&words)[N], const char* name) {
  hex::Arena out_arena, scr_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scr_arena.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = static_cast<uint32_t>(N);
  in.base_addr = 0x1000ULL;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scr_arena, in, &out);
  assert(st == HEX_ERR_UNSUPPORTED);
}

// Recompile rejects the operation; Display names it and reports the loss.
template <size_t N>
void decompile_marked(const uint32_t (&words)[N], const char* name) {
  hex::Arena out_arena, scr_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scr_arena.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = static_cast<uint32_t>(N);
  in.base_addr = 0x1000ULL;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  IrV2Result shown{};
  assert(decompile_arm64_ir_v2(out_arena, scr_arena, in, &shown) == HEX_OK);
  assert((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  assert(std::string(shown.text, shown.text_len).find("/* unresolved: ") != std::string::npos);
  out_arena.init_fixed(g_out, sizeof(g_out));
  scr_arena.init_fixed(g_scratch, sizeof(g_scratch));
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scr_arena, in, &out);
  assert(st == HEX_ERR_UNSUPPORTED);
}

}  // namespace

int main() {
  // Cluster 4: Scalar FP extensions (FCCMP, FMAX/FMIN/FMAXNM/FMINNM, FNMUL, FRINT*)
  {
    DecInsn d{};
    assert(decode_arm64_word(0x1E610405u, 0x1000u, 0x1000u, 1u, &d));  // fccmp d0, d1, #5, eq
    assert(d.kind == DEC_FP_CCMP && d.width == 64u && d.subop == 0u && d.aux == 5u && d.aux2 == 0u);
    assert(decode_arm64_word(0x1E210418u, 0x1000u, 0x1000u, 1u, &d));  // fccmpe s0, s1, #8, eq
    assert(d.kind == DEC_FP_CCMP && d.width == 32u && d.aux == 8u && d.aux2 == 1u);

    assert(decode_arm64_word(0x1E614800u, 0x1000u, 0x1000u, 1u, &d));  // fmax d0, d0, d1
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_MAX && d.width == 64u);
    assert(decode_arm64_word(0x1E215800u, 0x1000u, 0x1000u, 1u, &d));  // fmin s0, s0, s1
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_MIN && d.width == 32u);
    assert(decode_arm64_word(0x1E216800u, 0x1000u, 0x1000u, 1u, &d));  // fmaxnm s0, s0, s1
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_MAXNM && d.width == 32u);
    assert(decode_arm64_word(0x1E617800u, 0x1000u, 0x1000u, 1u, &d));  // fminnm d0, d0, d1
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_MINNM && d.width == 64u);
    assert(decode_arm64_word(0x1E618800u, 0x1000u, 0x1000u, 1u, &d));  // fnmul d0, d0, d1
    assert(d.kind == DEC_FP_BINOP && d.subop == FP_NMUL && d.width == 64u);

    assert(decode_arm64_word(0x1E644000u, 0x1000u, 0x1000u, 1u, &d));  // frintn d0, d0
    assert(d.kind == DEC_FP_UNOP && d.subop == FP_RINTN);
    assert(decode_arm64_word(0x1E24C000u, 0x1000u, 0x1000u, 1u, &d));  // frintp s0, s0
    assert(d.kind == DEC_FP_UNOP && d.subop == FP_RINTP);
    assert(decode_arm64_word(0x1E654000u, 0x1000u, 0x1000u, 1u, &d));  // frintm d0, d0
    assert(d.kind == DEC_FP_UNOP && d.subop == FP_RINTM);
    assert(decode_arm64_word(0x1E25C000u, 0x1000u, 0x1000u, 1u, &d));  // frintz s0, s0
    assert(d.kind == DEC_FP_UNOP && d.subop == FP_RINTZ);
    assert(decode_arm64_word(0x1E664000u, 0x1000u, 0x1000u, 1u, &d));  // frinta d0, d0
    assert(d.kind == DEC_FP_UNOP && d.subop == FP_RINTA);

    // fcmp d0, d1; fccmp d0, d2, #4, eq; cset w0, eq; ret
    const uint32_t fccmp_fn[] = {0x1E612000u, 0x1E620404u, 0x1A9F17E0u, kRet};
    const std::string c_fccmp = decompile_ok(fccmp_fn, "test_fccmp");
    assert(c_fccmp.find("?") != std::string::npos);

    // fmax, fminnm, fnmul, frintm, frinta
    const uint32_t fp_ops[] = {
        0x1E614800u,  // fmax d0, d0, d1
        0x1E617800u,  // fminnm d0, d0, d1
        0x1E618800u,  // fnmul d0, d0, d1
        0x1E654000u,  // frintm d0, d0
        0x1E664000u,  // frinta d0, d0
        kRet
    };
    const std::string c_fp = decompile_ok(fp_ops, "test_fp_ext");
    assert(c_fp.find("__hex_a64_fmax(") != std::string::npos);
    assert(c_fp.find("fmin(") != std::string::npos);
    assert(c_fp.find("floor(") != std::string::npos);
    assert(c_fp.find("round(") != std::string::npos);
  }

  // Cluster 6: DMB ishld / DMB sy. A64 barriers have no portable C fence
  // equivalent (DMB ISHLD is not a C11 acquire fence), so they fail closed.
  {
    const uint32_t dmb_fn[] = {0xD50339BFu, kRet};  // dmb ishld; ret
    decompile_marked(dmb_fn, "test_dmb_ishld");

    const uint32_t dmb_sy[] = {0xD5033FBFu, kRet};  // dmb sy; ret
    decompile_marked(dmb_sy, "test_dmb_sy");
  }

  // Cluster 7: SVC, PAC and FPCR remain fail-closed (SVC register ABI is OS-specific)
  {
    const uint32_t pac_fn[] = {0xD503233Fu, 0xD2800020u, 0xD50323BFu, kRet};
    decompile_marked(pac_fn, "test_pac_fail_closed");

    const uint32_t mrs_fn[] = {0xD53B4400u, 0xD51B4400u, kRet};  // mrs x0, fpcr; msr fpcr, x0; ret
    decompile_marked(mrs_fn, "test_mrs_fpcr_fail_closed");

    const uint32_t svc_fn[] = {0xD4001001u, 0xD2800020u, kRet};  // svc #0x80; mov x0, #1; ret
    decompile_marked(svc_fn, "test_svc_fail_closed");
  }

  // Cluster 7b (PR #10016 / HeyDeer 4888750080): an opaque callee can
  // access either side of an escaped stack pointer. ABI-only proof of a
  // prologue save does not prove the bytes are unobservable. Require both
  // incoming register values to remain in the emitted frame stores.
  // Negative control: an ordinary nonescaping frame remains elidable.
  {
    const uint32_t fr_fn[] = {0xA9BB7BFDu, 0x910003FDu, 0x52800060u, 0x52800081u, 0x97FFFFD4u,
                              0xB90043E0u, 0x52800C80u, 0xB90033E0u, 0x910043E0u, 0x528000E1u,
                              0x97FFFFDAu, 0xB94043E0u, 0xA8C57BFDu, kRet};
    const std::string c_fr = decompile_ok(fr_fn, "test_frame_record_escape");
    const auto assert_observable_frame = [](const std::string& code) {
      const auto body = code.find(")\n{");
      assert(body != std::string::npos);
      assert(code.find("stack_frame", body) != std::string::npos);
      assert(code.find("in_x29", body) != std::string::npos);
      assert(code.find("in_x30", body) != std::string::npos);
      // #10016: entry FP/LR must be observable but never extra C parameters
      // in Display (wave10-frame-coverage, macho-sample-arm64::_main).
      assert(code.find("in_x29") > body && code.find("in_x30") > body);
      assert(code.find("extern uint64_t __hex_entry_register(uint32_t);") < body);
      assert(code.find("in_x29 = __hex_entry_register(29)", body) != std::string::npos);
      assert(code.find("in_x30 = __hex_entry_register(30)", body) != std::string::npos);
      // With SP + 0 escaping as v1, the first word is a byte array and its
      // store a strict-aliasing-safe copy. Require both exact stores, next
      // to each other, at offsets 0 and 8 of the frame, and only once.
      const bool bytes = code.find("struct stack_frame {\n        uint8_t local_50[8];\n        uint64_t local_48;\n", body) != std::string::npos;
      assert(bytes || code.find("struct stack_frame {\n        uint64_t saved_x29, saved_x30;\n", body) != std::string::npos);
      const std::string record = bytes ? "\n    v1 = frame.local_50;\n    __builtin_memcpy(v1, &(uint64_t){in_x29}, sizeof(uint64_t));\n    frame.local_48 = in_x30;\n"
                                       : "\n    frame.saved_x29 = in_x29;\n    frame.saved_x30 = in_x30;\n";
      const auto stored = code.find(record, body);
      assert(stored != std::string::npos && code.find(record, stored + 1u) == std::string::npos);
      assert(stored < code.find("sub_F60", body) && stored < code.find("sub_F90", body));
    };
    assert_observable_frame(c_fr);
    decompile_unsupported(fr_fn, "__hex_entry_register");
    decompile_unsupported(fr_fn, "in_x29");

    // At SP+8, a backward displacement can still reach saved X29.
    // At SP+0, both saved values can be read with nonnegative displacements.
    const uint32_t fr_low8_fn[] = {0xA9BB7BFDu, 0x910003FDu, 0x52800060u, 0x52800081u, 0x97FFFFD4u,
                                   0xB90043E0u, 0x52800C80u, 0xB90033E0u, 0x910023E0u /* add x0, sp, #8 */,
                                   0x528000E1u, 0x97FFFFDAu, 0xB94043E0u, 0xA8C57BFDu, kRet};
    const std::string c_low8 = decompile_ok(fr_low8_fn, "test_frame_record_low8_escape");
    assert_observable_frame(c_low8);

    const uint32_t fr_low0_fn[] = {0xA9BB7BFDu, 0x910003FDu, 0x52800060u, 0x52800081u, 0x97FFFFD4u,
                                   0xB90043E0u, 0x52800C80u, 0xB90033E0u, 0x910003E0u /* mov x0, sp */,
                                   0x528000E1u, 0x97FFFFDAu, 0xB94043E0u, 0xA8C57BFDu, kRet};
    const std::string c_low0 = decompile_ok(fr_low0_fn, "test_frame_record_low0_escape");
    assert_observable_frame(c_low0);

    // Negative regression (has_unbounded_sp_escape): dynamic SP offset (add x0, sp, x1)
    // must conservatively retain both x29 and x30 frame-record saves.
    const uint32_t fr_dyn_fn[] = {0xA9BB7BFDu, 0x910003FDu, 0x52800060u, 0x52800081u, 0x97FFFFD4u,
                                  0xB90043E0u, 0x52800C80u, 0xB90033E0u, 0x8B2163E0u /* add x0, sp, x1 */,
                                  0x528000E1u, 0x97FFFFDAu, 0xB94043E0u, 0xA8C57BFDu, kRet};
    const std::string c_dyn = decompile_ok(fr_dyn_fn, "test_frame_record_dyn_escape");
    assert_observable_frame(c_dyn);

    // Control: neither frame address nor saved value escapes or is observed.
    const uint32_t fr_private_fn[] = {0xA9BF7BFDu, 0x910003FDu, 0x52800020u,
                                      0xA8C17BFDu, kRet};
    const std::string c_private = decompile_ok(fr_private_fn, "test_frame_record_private");
    assert(c_private.find("in_x29") == std::string::npos);
    assert(c_private.find("in_x30") == std::string::npos);
    assert(c_private.find("__hex_entry_register") == std::string::npos);
  }

  // Cluster 7c: UMULL magic division on the low half of a 64-bit value
  // (add x1,x0,#1; mov/movk w4,#0xAAAAAAAB; umull x0,w1,w4; lsr x0,x0,#33).
  // The ZEXT bounds the dividend, so this is (uint32_t)x / 3, never a 32-bit
  // product that wraps before the shift.
  {
    const uint32_t ud_fn[] = {0x91000401u, 0x52955564u, 0x72B55544u, 0x9BA47C20u, 0xD361FC00u, kRet};
    const std::string c_ud = decompile_ok(ud_fn, "test_umull_udiv3");
    assert(c_ud.find("/ 3") != std::string::npos);
    assert(c_ud.find("0xAAAAAAAB") == std::string::npos);
  }

  // Cluster 8: ADCS, SBCS, NGCS (including XZR destination setting flags)
  {
    DecInsn d{};
    assert(decode_arm64_word(0xBA0D0108u, 0x1000u, 0x1000u, 1u, &d));  // adcs x8, x8, x13
    assert(d.kind == DEC_ADD_CARRY && d.width == 64u && (d.flags & DEC_FLAG_SETS_FLAGS));
    assert(decode_arm64_word(0xFA0C015Fu, 0x1000u, 0x1000u, 1u, &d));  // sbcs xzr, x10, x12
    assert(d.kind == DEC_ADD_CARRY && d.subop == 1u && d.rd == 31u && (d.flags & DEC_FLAG_SETS_FLAGS));
    assert(decode_arm64_word(0xFA0903FFu, 0x1000u, 0x1000u, 1u, &d));  // ngcs xzr, x9
    assert(d.kind == DEC_ADD_CARRY && d.subop == 1u && d.rn == 31u && d.rd == 31u);

    // cmp x0, x1; sbcs xzr, x2, x3; cset w0, cs; ret
    const uint32_t sbcs_fn[] = {0xEB01001Fu, 0xFA03005Fu, 0x1A9F37E0u, kRet};
    const std::string c_sbcs = decompile_ok(sbcs_fn, "test_sbcs_flags");
    assert(c_sbcs.find("return") != std::string::npos);

    // cmp w0, w1; adcs w0, w2, w3; cset w1, vs; add w0, w0, w1; ret
    const uint32_t adcs32_fn[] = {0x6B01001Fu, 0x3A030040u, 0x1A9F77E1u, 0x0B010000u, kRet};
    decompile_ok(adcs32_fn, "test_adcs32");
  }

  // Cluster 9: Unreachable inline data / jump tables vs. reachable DEC_INVALID
  {
    // Positive: ret followed by unreachable .inst 0xFFFFFEC4 and SVE-like data 0xE4C6F6CD
    const uint32_t unreach_fn[] = {0xD2800020u, kRet, 0xFFFFFEC4u, 0xE4C6F6CDu};
    const std::string c_unreach = decompile_ok(unreach_fn, "test_unreachable_data");
    assert(c_unreach.find("return 1") != std::string::npos);

    // Negative: reachable DEC_INVALID MUST still fail with HEX_ERR_UNSUPPORTED
    const uint32_t reach_bad[] = {0xFFFFFEC4u, kRet};
    decompile_unsupported(reach_bad, "test_reachable_invalid");
  }

  std::puts("[PASS] test_arm64_wave2_semantic_decode_native");
  return 0;
}
