// Display must show a function that contains an operation without C semantics:
// the operation is printed in place under its own helper name and the loss flag
// is set. Recompile must keep rejecting every one of these inputs.
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

#define CHECK(c) do { if (!(c)) { std::fprintf(stderr, "line %d: %s\n%s\n", __LINE__, #c, last.c_str()); std::abort(); } } while (0)

namespace {
constexpr uint32_t kRet = 0xd65f03c0u;
constexpr uint32_t kJunk = 0x252de7f7u;  // corpus 4278, word at +0x70c
alignas(64) uint8_t g_out[4 * 1024 * 1024];
alignas(64) uint8_t g_scratch[16 * 1024 * 1024];
std::string last;

IrV2Result run(const std::vector<uint32_t>& words, IrV2OutputIntent intent,
               const std::string& name = "f") {
  hex::Arena a, b;
  a.init_fixed(g_out, sizeof(g_out));
  b.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words.data();
  in.word_count = static_cast<uint32_t>(words.size());
  in.base_addr = 0x1000u;
  in.name = name.c_str();
  in.name_len = static_cast<uint32_t>(name.size());
  in.output_intent = intent;
  IrV2Result r{};
  (void)decompile_arm64_ir_v2(a, b, in, &r);
  last = r.text ? std::string(r.text, r.text_len) : std::string();
  return r;
}

bool has(const char* s) { return last.find(s) != std::string::npos; }
size_t at(const char* s) { return last.find(s); }

// Leaves the Display text in `last`.
void marked(const std::vector<uint32_t>& words) {
  const IrV2Result strict = run(words, IrV2OutputIntent::Recompile);
  CHECK(strict.status == HEX_ERR_UNSUPPORTED);
  const IrV2Result r = run(words, IrV2OutputIntent::Display);
  CHECK(r.status == HEX_OK && r.failed_stage == IRV2_OK && r.validate.ok);
  CHECK((r.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  CHECK(has("unresolved"));
}
}  // namespace

int main() {
  // REG-RETURN-REASON: conditional BLs lose return class, not instruction effects.
  {
    const IrV2Result r = run({
      0xa9be4ff4, 0xa9017bfd, 0x910043fd, 0xaa0003f4, 0xf9404000, 0xeb01001f,
      0x54000120, 0xaa0103f3, 0xb4000081, 0xaa1303e0, 0x945f226e, 0xf9404280,
      0xb4000040, 0x945f2262, 0xf9004293, 0xa9417bfd, 0xa8c24ff4, 0xd65f03c0},
      IrV2OutputIntent::Display);
    CHECK(r.status == HEX_OK);
    CHECK(r.loss_flags & HEX_DECOMP_LOSS_AMBIGUOUS_RETURN);
    CHECK(!(r.loss_flags & HEX_DECOMP_LOSS_UNMODELED_OPERATION));
    CHECK(r.uncertain_call_pc == 0x1028u);
  }
  // Barriers keep their kind, option and order.
  marked({0xd50339bfu, 0xd5033fdfu, 0xd5033b9fu, kRet});  // dmb ishld; isb; dsb ish
  CHECK(at("__hex_dmb_ishld()") < at("__hex_isb_sy()") && at("__hex_isb_sy()") < at("__hex_dsb_ish()"));
  CHECK(has("__hex_dsb_ish()"));

  // Exclusives outside the retry idiom, and CLREX.
  marked({0xc85f7c23u, 0xd5033f5fu, 0xc8007c22u, kRet});  // ldxr x3,[x1]; clrex; stxr w0,x2,[x1]
  CHECK(has("__hex_ldxr(") && has("__hex_clrex()") && has("__hex_stxr_monitor_cleared("));
  marked({0xc87f8440u, 0xca010000u, kRet});  // ldaxp x0,x1,[x2]; eor x0,x0,x1
  CHECK(has("__hex_ldaxp(") && has("__hex_ldaxp_second(") && has("+ 8") && has(" ^ "));

  // Pointer authentication.
  marked({0xd503233fu, 0xd50323bfu, 0xd2800020u, kRet});  // paciasp; autiasp; mov x0,#1
  CHECK(has("__hex_paciasp(") && has("__hex_autiasp(") && has("return 1;"));

  // REG-DISPLAY-FP-ENVIRONMENT. The first sum belongs before the FPCR write.
  marked({0x1e612800u, 0xd51b4400u, 0x1e612800u, kRet});  // fadd; msr fpcr,x0; fadd
  CHECK(at("fa1 + fa2;") < at("__hex_write_fpcr(a1);") && has("__hex_write_fpcr(a1);"));
  CHECK(last.find(" + fa2)", at("__hex_write_fpcr(a1);")) != std::string::npos);
  marked({0xd53b4400u, kRet});  // mrs x0, fpcr
  CHECK(has("return (uint64_t)__hex_read_fpcr();"));

  // REG-DISPLAY-FPCR-ROUNDING: FRINTN ignores FPCR, FRINTI follows it. With
  // round-up set by X0, 1.25 becomes 1.0 and 2.0: the text must differ.
  marked({0xd51b4400u, 0x1e644000u, kRet});  // msr fpcr,x0; frintn d0,d0
  CHECK(has("roundeven(") && !has("nearbyint("));
  marked({0xd51b4400u, 0x1e244000u, kRet});  // msr fpcr,x0; frintn s0,s0
  CHECK(has("roundevenf(") && !has("nearbyint"));
  marked({0xd51b4400u, 0x1e67c000u, kRet});  // msr fpcr,x0; frinti d0,d0
  CHECK(has("nearbyint(") && !has("roundeven"));
  run({0x1e644000u, kRet}, IrV2OutputIntent::Display);  // frintn alone
  CHECK(has("nearbyint("));

  // REG-DISPLAY-FPSR-FLAGS: fdiv d2,d0,d1; mrs x0,fpsr; ret returns the
  // divide-by-zero flag. The unused quotient must not vanish from the text.
  CHECK(run({0x1e611802u, 0xd53b4420u, kRet}, IrV2OutputIntent::Display).status == HEX_ERR_UNSUPPORTED);
  CHECK(run({0x4e61d402u, 0xd53b4420u, kRet}, IrV2OutputIntent::Display).status == HEX_ERR_UNSUPPORTED);
  marked({0xd53b4420u, kRet});  // mrs x0, fpsr alone
  CHECK(has("return (uint64_t)__hex_read_fpsr();"));

  // REG-TPIDR-EL0. MRS X8,TPIDR_EL0 followed by LDR W0,[X8,#16]
  // needs a 64-bit thread base, even when inferred as a word pointer.
  for (const auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    for (uint32_t rt = 0; rt < 31; ++rt) {
      const auto r = run({0xd53bd040u | rt, 0xb9401000u | (rt << 5), kRet}, intent);
      CHECK(r.status == HEX_OK && r.validate.ok && r.loss_flags == HEX_DECOMP_LOSS_NONE);
      CHECK(has("__hex_read_tpidr_el0()") && !has("__hex_sys_op"));
      CHECK(has("mrs %0, tpidr_el0") && has("extern uint64_t __hex_read_tpidr_el0(void);"));
    }
    // REG-TPIDR-C-BODY. A leading inline helper hid the real function's
    // parameters and control flow from standalone C consumers. Keep the
    // register read local to each use and the user function first.
    const auto diamond = run({0xb4000060u, 0xd53bd048u, 0x14000002u,
                              0xaa0103e8u, 0xaa0803e0u, kRet}, intent, "select_base");
    CHECK(diamond.status == HEX_OK && diamond.validate.ok && !diamond.loss_flags);
    CHECK(has("#define __hex_read_tpidr_el0() ") && !has("static inline"));
    CHECK(at(" select_base(") < at("if (a1 == 0)") && has(" = a2;"));
    CHECK(last.find("__hex_read_tpidr_el0()", at("if (a1 == 0)")) != std::string::npos);
    const auto loop = run({0xaa0003e8u, 0xaa1f03e0u, 0xb40000a8u, 0xd53bd049u,
                           0xca090000u, 0xf1000508u, 0x54ffffa1u, kRet}, intent, "xor_bases");
    CHECK(loop.status == HEX_OK && loop.validate.ok && !loop.loss_flags);
    CHECK(at(" xor_bases(") < at("while (") && has("while ("));
    CHECK(last.find("__hex_read_tpidr_el0()", at("while (")) != std::string::npos);
    CHECK(run({0xd53bd040u, kRet}, intent, "__hex_read_tpidr_el0").status == HEX_ERR_UNSUPPORTED);
    CHECK(run({0xd53bd040u, kRet}, intent, "HEX_A64_TPIDR_EL0").status == HEX_ERR_UNSUPPORTED);
    // TPIDRRO_EL0 and TPIDR2_EL0 are distinct even in the same register group.
    for (uint32_t other : {0xd53bd060u, 0xd53bd0a0u}) {
      CHECK(run({other, kRet}, intent).status == HEX_OK);
      CHECK(has("__hex_sys_op(0, ") && !has("__hex_read_tpidr_el0"));
    }
  }

  // REG-MSR-SILENTLY-DROPPED: used to publish an empty body with loss 0.
  marked({0xd51bd040u, kRet});  // msr tpidr_el0, x0
  CHECK(has("__hex_sys_op(1, 0xDE82, a1);"));
  CHECK(!has("__hex_read_tpidr_el0"));

  // REG-DISPLAY-SVC-OPAQUE-CALL. The compare reads the kernel's result.
  marked({0xd28004f0u, 0xd28000e0u, 0xd4001001u, 0x7100041fu, 0x1a9f17e0u, kRet});
  // mov x16,#39; mov x0,#7; svc #0x80; cmp w0,#1; cset w0,eq
  CHECK(has("(uint32_t)(uint64_t)__hex_svc(0x80, 39, 7) == 1"));
  // Flags and scratch registers do not survive: mov x9,#5; svc; mov x0,x9.
  marked({0xd28004f0u, 0xd28000a9u, 0xd4001001u, 0xaa0903e0u, kRet});
  CHECK(has("__hex_unknown_post_call_x(0x1008, 9)") && !has("return 5;"));

  // svc #0 passes the number in X8 (Linux). No convention is known for svc #1.
  marked({0xd2800808u, 0xd4000001u, kRet});  // mov x8,#64; svc #0
  CHECK(has("__hex_svc(0x0, 64"));
  CHECK(run({0xd2800808u, 0xd4000021u, kRet}, IrV2OutputIntent::Display).status == HEX_ERR_UNSUPPORTED);

  // REG-DISPLAY-UNDECODED-WORD. cbz x0,+12; mov x0,#1; ret; junk; junk.
  marked({0xb4000060u, 0xd2800020u, kRet, kJunk, 0x83dfa1f3u});
  CHECK(has("__hex_undecoded(0x100C, 0x252DE7F7);") && has("return 1;"));
  CHECK(!has("__builtin_trap") && !has("0x83DFA1F3"));
  // Unreachable data after the return is not code and not a loss.
  for (const auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile}) {
    const IrV2Result r = run({0xd2800020u, kRet, 0x428a2f98u, kJunk}, intent);
    CHECK(r.status == HEX_OK && r.loss_flags == HEX_DECOMP_LOSS_NONE && !has("__hex_undecoded"));
  }
  // REG-DISPLAY-UNDECODED-MOST-LOST: the marker must not replace the function.
  {
    const IrV2Result r = run({kJunk, 0xd2800020u, 0x91000400u, kRet}, IrV2OutputIntent::Display);
    CHECK(r.status == HEX_ERR_UNSUPPORTED && r.text == nullptr);
  }

  // REG-DISPLAY-POST-CALL-GP-SNAPSHOT: bl g; cmp x26,x12; ccmp x0,x12,#4,ne;
  // csel x0,x12,x0,eq. Every use reads the same named unknown.
  marked({0xa9bf7bfdu, 0x94000040u, 0xeb0c035fu, 0xfa4c1004u, 0x9a800180u, 0xa8c17bfdu, kRet});
  const size_t snap = at("= __hex_unknown_post_call_x(0x1004, 12)");
  const size_t cast_snap = at("= (void*)__hex_unknown_post_call_x(0x1004, 12)");
  CHECK((snap != std::string::npos) != (cast_snap != std::string::npos));

  // REG-DISPLAY-NOTE-FORM: "// ..." above the signature stopped the JS style pass.
  marked({0xd50339bfu, kRet});
  CHECK(has("/* unresolved: __hex_dmb_") && !has("// unresolved"));

  // A program function with a helper's name is not published next to it.
  CHECK(run({0xd50339bfu, kRet}, IrV2OutputIntent::Display, "__hex_dmb_ishld").status == HEX_ERR_UNSUPPORTED);

  // An unhandled operation that is not annotated still rejects Display.
  IrCBackendResult bad{};
  bad.unhandled_op_count = 2u;
  bad.annotated_op_count = 1u;
  CHECK(!validate_ir_v2_c_output(bad, IrV2OutputIntent::Display).ok);
  bad.annotated_op_count = 2u;
  CHECK(validate_ir_v2_c_output(bad, IrV2OutputIntent::Display).ok);
  CHECK(!validate_ir_v2_c_output(bad, IrV2OutputIntent::Recompile).ok);

  std::puts("test_display_unmodeled_effects_native: ALL PASS");
}
