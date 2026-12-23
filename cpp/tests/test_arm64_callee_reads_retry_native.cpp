#include <cstdint>
#include <cstdio>
#include <memory>
#include <vector>

#include "decompiler/passes/arm64_ir_pipeline.hpp"

using hex::decompiler::ir::Arm64CodeRegion;

static constexpr uint64_t kVa = 0x100000ULL;
static uint32_t bl(uint32_t at, uint32_t to) { return 0x94000000u | ((to - at) & 0x3FFFFFFu); }
static uint32_t b(uint32_t at, uint32_t to) { return 0x14000000u | ((to - at) & 0x3FFFFFFu); }

// REG-CALLEE-READS-RETRY-SCRATCH: the attempt without a proof must reuse the
// memory of the rejected one. The smallest scratch that decides the function
// without callee code must (with room for the proof tables) decide it with it.
int main() {
  // void f(p) { g(p->a); return h(p->a, <X1 left by g>, p->b); } behind many
  // additions (test_arm64_callee_reads_native has the short form). h reads X1.
  constexpr uint32_t kPad = 600u;
  std::vector<uint32_t> f(kPad, 0x91000400u);  // add x0,x0,#1
  const uint32_t tail[] = {0xA9BE4FF4u, 0xA9017BFDu, 0x910043FDu, 0xAA0003F3u, 0xF9401000u, bl(kPad + 5u, 0x2000u),
                           0xA9420A60u, 0xA9417BFDu, 0xA8C24FF4u, b(kPad + 9u, 0x2010u)};
  f.insert(f.end(), tail, tail + 10);
  const uint32_t g[] = {0x91000400u, 0xD65F03C0u}, h[] = {0x8B010040u, 0xD65F03C0u};
  const Arm64CodeRegion regions[] = {{kVa + 0x8000u, g, 2u}, {kVa + 0x8040u, h, 2u}};
  const size_t max = 16u << 20;
  auto emit_mem = std::make_unique<uint8_t[]>(max);
  auto scratch_mem = std::make_unique<uint8_t[]>(max);
  auto smallest = [&](bool code) {
    size_t lo = 0u, hi = max;
    while (hi - lo > (64u << 10)) {
      const size_t mid = (lo + hi) / 2u;
      hex::Arena emit, scratch;
      emit.init_fixed(emit_mem.get(), max);
      scratch.init_fixed(scratch_mem.get(), mid);
      hex::decompiler::DecompSession session{};
      session.emit = &emit;
      session.scratch = &scratch;
      session.emit_flags = HEX_EMIT_FLAG_RECOMPILE_C;
      if (code) {
        session.callee_code.regions[0] = regions[0];
        session.callee_code.regions[1] = regions[1];
        session.callee_code.count = 2u;
      }
      const HexStatus st = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
          session, f.data(), static_cast<uint32_t>(f.size()), kVa, "f", 1u);
      if (st == HEX_ERR_UNSUPPORTED) hi = mid;
      else lo = mid;
    }
    return hi;
  };
  const size_t plain = smallest(false), proven = smallest(true);
  std::printf("scratch: %zu without callee code, %zu with it\n", plain, proven);
  if (plain >= max / 2u || proven >= plain + plain / 2u) {
    std::fprintf(stderr, "FAIL: the retry keeps the rejected attempt's memory\n");
    return 1;
  }
  return 0;
}
