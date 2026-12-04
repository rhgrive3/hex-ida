#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

namespace {
constexpr uint32_t kRet = 0xD65F03C0u;

std::string decompile(const uint32_t* words, uint32_t count, const char* name) {
  assert(hex_engine_init() == HEX_OK);
  assert(hex_engine_decompile_arm64(words, count, 0x1000ULL, name,
                                    static_cast<uint32_t>(std::strlen(name)),
                                    HEX_EMIT_FLAG_NONE) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  const char* text = hex_engine_decompile_get_text_ptr();
  assert(text != nullptr && hex_engine_decompile_get_text_len() != 0u);
  return std::string(text, hex_engine_decompile_get_text_len());
}
}  // namespace

int main(int argc, char** argv) {
  // --emit-c lets an independent verifier compile precisely the fixture code
  // emitted by this build, rather than any shipped WASM or hand-written proxy.
  const bool emit = argc == 2 && std::strcmp(argv[1], "--emit-c") == 0;
  const struct Shift {
    const char* name;
    uint32_t word;
    const char* mask;
  } shifts[] = {
      {"lsl32", 0x1AC12000u, "& 31"}, {"lsr32", 0x1AC12400u, "& 31"},
      {"asr32", 0x1AC12800u, "& 31"}, {"lsl64", 0x9AC12000u, "& 63"},
      {"lsr64", 0x9AC12400u, "& 63"}, {"asr64", 0x9AC12800u, "& 63"},
  };
  for (const Shift& shift : shifts) {
    const uint32_t words[] = {shift.word, kRet};
    const std::string c = decompile(words, 2u, shift.name);
    if (emit) std::puts(c.c_str());
    else assert(c.find(shift.mask) != std::string::npos);
  }

  // asrv w0, w0, w1; orr x0, x0, x2; ret. The signed shift result must
  // clear X0[63:32] before it becomes an input to the 64-bit OR.
  const uint32_t w_to_x[] = {0x1AC12800u, 0xAA020000u, kRet};
  const std::string widened = decompile(w_to_x, 3u, "asr32to64");
  if (emit) std::puts(widened.c_str());
  else assert(widened.find("(uint32_t)(") != std::string::npos);

  // mov w1, w1; mov w2, w2; add x0, x1, x2; ret. The W copies zero
  // extend first, then the X addition must carry across the 32-bit boundary.
  const uint32_t sum[] = {0x2A0103E1u, 0x2A0203E2u, 0x8B020020u, kRet};
  const std::string sum_c = decompile(sum, 4u, "ret64addw");
  if (emit) std::puts(sum_c.c_str());
  else {
    assert(sum_c.find("int64_t ret64addw") != std::string::npos);
    assert(sum_c.find("uint32_t a2, uint32_t a3") != std::string::npos);
    assert(sum_c.find("(uint64_t)a2 + (uint64_t)a3") != std::string::npos);
  }

  // lsr w1, w1, wzr; lsr w2, w2, wzr; add x0, x1, x2; ret. A count
  // proven zero can eliminate the shifts, but not their architectural W view.
  const uint32_t zero_count_sum[] = {0x1ADF2421u, 0x1ADF2442u, 0x8B020020u, kRet};
  const std::string zero_c = decompile(zero_count_sum, 4u, "ret64shiftw");
  if (emit) std::puts(zero_c.c_str());
  else {
    assert(zero_c.find("int64_t ret64shiftw") != std::string::npos);
    assert(zero_c.find("uint32_t a2, uint32_t a3") != std::string::npos);
    assert(zero_c.find("(uint64_t)a2 + (uint64_t)a3") != std::string::npos);
  }

  // lsr w1, w1, w3; lsr w2, w2, w3; add x0, x1, x2; ret. Even with
  // the valid, non-UB count of zero at runtime, the old C lost the carry
  // because both operands were unsigned 32-bit expressions.
  const uint32_t runtime_count_sum[] = {0x1AC32421u, 0x1AC32442u, 0x8B020020u, kRet};
  const std::string runtime_c = decompile(runtime_count_sum, 4u, "ret64runtime");
  if (emit) std::puts(runtime_c.c_str());
  else {
    assert(runtime_c.find("int64_t ret64runtime") != std::string::npos);
    assert(runtime_c.find("(uint64_t)(a2 >>") != std::string::npos);
    std::puts("test_arm64_integer_widths_native: PASS");
  }
}
