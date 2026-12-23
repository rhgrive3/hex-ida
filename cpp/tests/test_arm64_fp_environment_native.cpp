#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {
constexpr uint32_t kRet = 0xd65f03c0u;
constexpr uint32_t kFaddD0D0D1 = 0x1e612800u;
constexpr uint32_t kFcmpeD0Zero = 0x1e602018u;
constexpr uint32_t kCmpX0Zero = 0xf100001fu;
constexpr uint32_t kFccmpD0D1Eq5 = 0x1e610405u;
constexpr uint32_t kFccmpeD0D1Eq5 = 0x1e610415u;
constexpr uint32_t kCsetW0Vs = 0x1a9f77e0u;
constexpr uint32_t kFnmulD0D0D1 = 0x1e618800u;
constexpr uint32_t kMrsFpcr = 0xd53b4400u;    // MRS X0, FPCR
constexpr uint32_t kMrsFpsr = 0xd53b4420u;    // MRS X0, FPSR
constexpr uint32_t kMsrFpcr = 0xd51b4400u;    // MSR FPCR, X0
constexpr uint32_t kMsrFpsr = 0xd51b443fu;    // MSR FPSR, XZR
constexpr uint32_t kScvtfD0X1 = 0x9e620020u;
uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];

template<size_t N>
void check(const uint32_t (&words)[N], const char* name, IrV2Stage expected_stage,
           bool display_rejects = false) {
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scratch_arena.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = 0x2000u;
  in.name = name;
  in.name_len = std::strlen(name);
  if (expected_stage == IRV2_VALIDATE && !display_rejects) {
    // Display keeps the access as a named helper with the loss flag.
    IrV2Result shown{};
    assert(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &shown) == HEX_OK);
    assert((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    assert(std::string(shown.text, shown.text_len).find("/* unresolved: __hex_read/write_fpcr/fpsr") !=
           std::string::npos);
    out_arena.init_fixed(g_out, sizeof(g_out));
    scratch_arena.init_fixed(g_scratch, sizeof(g_scratch));
    in.output_intent = IrV2OutputIntent::Recompile;
  }
  // REG-DISPLAY-FPSR-FLAGS: with display_rejects this is still the Display run.
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out);
  const HexStatus expected = expected_stage == IRV2_OK ? HEX_OK : HEX_ERR_UNSUPPORTED;
  if (st != expected) {
    std::fprintf(stderr, "%s: status %d expected %d; loss=0x%x stage=%d\n",
                 name, st, expected, out.loss_flags, out.failed_stage);
  }
  assert(st == out.status);
  assert(st == expected);
  assert(out.failed_stage == expected_stage);
  if (expected != HEX_OK) {
    if (expected_stage == IRV2_VALIDATE) {
      assert((out.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    }
    assert(out.text == nullptr && out.text_len == 0u);
  } else {
    assert(out.loss_flags == HEX_DECOMP_LOSS_NONE);
    assert(out.text != nullptr && out.text_len != 0u);
  }
}
}  // namespace

int main() {
  // A dynamic FPCR write changes rounding for the following SCVTF.
  const uint32_t rounding[] = {kMsrFpcr, kScvtfD0X1, kRet};
  check(rounding, "changes_rounding", IRV2_VALIDATE);

  // This read can observe FCMPE's cumulative exception flag even though
  // its NZCV result is unused.
  const uint32_t observe_exceptions[] = {kFcmpeD0Zero, kMrsFpsr, kRet};
  check(observe_exceptions, "observes_exceptions", IRV2_VALIDATE, true);

  // Even without FP arithmetic, these observable state operations cannot
  // be represented as complete portable C.
  const uint32_t read_control[] = {kMrsFpcr, kRet};
  check(read_control, "reads_fpcr", IRV2_VALIDATE);
  const uint32_t clear_exceptions[] = {kMsrFpsr, kRet};
  check(clear_exceptions, "clears_exceptions", IRV2_VALIDATE);

  // FCCMP/FCCMPE must not become a pure compare: a taken compare with a quiet
  // NaN sets the same NZCV but only FCCMPE raises IOC. The caller can observe
  // that distinction even when this function returns just a condition.
  const uint32_t quiet_compare[] = {kCmpX0Zero, kFccmpD0D1Eq5, kCsetW0Vs, kRet};
  const uint32_t signal_compare[] = {kCmpX0Zero, kFccmpeD0D1Eq5, kCsetW0Vs, kRet};
  check(quiet_compare, "conditional_quiet_compare", IRV2_OK);
  check(signal_compare, "conditional_signaling_compare", IRV2_SSA);
  const uint32_t read_quiet[] = {kCmpX0Zero, kFccmpD0D1Eq5, kMrsFpsr, kRet};
  const uint32_t read_signaling[] = {kCmpX0Zero, kFccmpeD0D1Eq5, kMrsFpsr, kRet};
  check(read_quiet, "observes_quiet_conditional_exceptions", IRV2_VALIDATE, true);
  check(read_signaling, "observes_signaling_conditional_exceptions", IRV2_SSA);

  // FNMUL is not safely expressible as -(a * b) in ordinary C: a compiler
  // can negate before multiplying, changing a NaN's sign and rounded bits.
  const uint32_t fnmul[] = {kFnmulD0D0D1, kRet};
  const uint32_t read_fnmul[] = {kFnmulD0D0D1, kMrsFpsr, kRet};
  check(fnmul, "negated_multiply_result", IRV2_OK);
  check(read_fnmul, "observes_negated_multiply_exceptions", IRV2_VALIDATE, true);

  // Ordinary scalar routines keep the default environment contract.
  const uint32_t add[] = {kFaddD0D0D1, kRet};
  check(add, "default_environment_add", IRV2_OK);
  const uint32_t branch[] = {kFcmpeD0Zero, 0x54000066u, 0x52800020u, kRet, 0x52800040u, kRet};
  check(branch, "default_environment_compare", IRV2_OK);

  // An encoding in a dead basic block does not affect this function.
  const uint32_t dead_write[] = {0x14000002u, kMsrFpcr, kFaddD0D0D1, kRet};
  check(dead_write, "unreachable_fpcr_write", IRV2_OK);
}
