#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {
constexpr uint32_t kRet = 0xd65f03c0u;
constexpr uint32_t kFaddD0D0D1 = 0x1e612800u;
constexpr uint32_t kFcmpeD0Zero = 0x1e602018u;
constexpr uint32_t kMrsFpcr = 0xd53b4400u;    // MRS X0, FPCR
constexpr uint32_t kMrsFpsr = 0xd53b4420u;    // MRS X0, FPSR
constexpr uint32_t kMsrFpcr = 0xd51b4400u;    // MSR FPCR, X0
constexpr uint32_t kMsrFpsr = 0xd51b443fu;    // MSR FPSR, XZR
constexpr uint32_t kScvtfD0X1 = 0x9e620020u;
uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];

template<size_t N>
void check(const uint32_t (&words)[N], const char* name, bool explicit_environment) {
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
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out);
  const HexStatus expected = explicit_environment ? HEX_ERR_UNSUPPORTED : HEX_OK;
  if (st != expected) {
    std::fprintf(stderr, "%s: status %d expected %d; loss=0x%x stage=%d\n",
                 name, st, expected, out.loss_flags, out.failed_stage);
  }
  assert(st == out.status);
  assert(st == expected);
  if (explicit_environment) {
    assert(out.failed_stage == IRV2_VALIDATE);
    assert((out.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    assert(out.text == nullptr && out.text_len == 0u);
  } else {
    assert(out.failed_stage == IRV2_OK);
    assert(out.loss_flags == HEX_DECOMP_LOSS_NONE);
    assert(out.text != nullptr && out.text_len != 0u);
  }
}
}  // namespace

int main() {
  // A dynamic FPCR write changes rounding for the following SCVTF.
  const uint32_t rounding[] = {kMsrFpcr, kScvtfD0X1, kRet};
  check(rounding, "changes_rounding", true);

  // This read can observe FCMPE's cumulative exception flag even though
  // its NZCV result is unused.
  const uint32_t observe_exceptions[] = {kFcmpeD0Zero, kMrsFpsr, kRet};
  check(observe_exceptions, "observes_exceptions", true);

  // Even without FP arithmetic, these observable state operations cannot
  // be represented as complete portable C.
  const uint32_t read_control[] = {kMrsFpcr, kRet};
  check(read_control, "reads_fpcr", true);
  const uint32_t clear_exceptions[] = {kMsrFpsr, kRet};
  check(clear_exceptions, "clears_exceptions", true);

  // Ordinary scalar routines keep the default environment contract.
  const uint32_t add[] = {kFaddD0D0D1, kRet};
  check(add, "default_environment_add", false);
  const uint32_t branch[] = {kFcmpeD0Zero, 0x54000066u, 0x52800020u, kRet, 0x52800040u, kRet};
  check(branch, "default_environment_compare", false);

  // An encoding in a dead basic block does not affect this function.
  const uint32_t dead_write[] = {0x14000002u, kMsrFpcr, kFaddD0D0D1, kRet};
  check(dead_write, "unreachable_fpcr_write", false);
}
