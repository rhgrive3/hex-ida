#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

namespace {

constexpr uint32_t kRet = 0xd65f03c0u;

std::string emit(const char* name, const uint32_t* words, uint32_t count) {
  assert(hex_engine_init() == HEX_OK);
  const auto status = hex_engine_decompile_arm64(
      words, count, 0x2000u, name, static_cast<uint32_t>(std::strlen(name)), HEX_EMIT_FLAG_NONE);
  const char* text = hex_engine_decompile_get_text_ptr();
  assert(status == HEX_OK && hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  assert(text && hex_engine_decompile_get_text_len() > 0u);
  return {text, hex_engine_decompile_get_text_len()};
}

}  // namespace

int main() {
  // All test inputs are ordinary scalar A64 instructions assembled independently.
  const uint32_t fmov64[] = {0x9e670001u, 0x9e660020u, kRet};  // d1 <- x0, x0 <- d1
  const uint32_t fmov32[] = {0x1e270001u, 0x1e260020u, kRet};  // s1 <- w0, w0 <- s1
  const uint32_t scvtf[] = {0x1e620001u, 0x9e660020u, kRet};   // d1 <- signed w0
  const uint32_t ucvtf[] = {0x1e630001u, 0x9e660020u, kRet};   // d1 <- unsigned w0
  const uint32_t fmov64_to_d[] = {0x9e670000u, kRet};         // d0 <- x0 (non-round-trip bitcast)
  const uint32_t fmov32_to_s[] = {0x1e270000u, kRet};         // s0 <- w0 (non-round-trip bitcast)
  auto signed_c = emit("signed_bits", scvtf, 3);
  auto unsigned_c = emit("unsigned_bits", ucvtf, 3);
  auto move64_c = emit("move64", fmov64, 3);
  auto move32_c = emit("move32", fmov32, 3);
  auto fmov64_d_c = emit("fmov64_to_d", fmov64_to_d, 2);
  auto fmov32_s_c = emit("fmov32_to_s", fmov32_to_s, 2);
  assert(signed_c.find("int32_t") != std::string::npos);
  assert(unsigned_c.find("uint32_t") != std::string::npos);
  // Round-trip GP->FP->GP bitcasts collapse to identity (Z3/C11 scalar identity).
  assert(move64_c.find("return a1;") != std::string::npos);
  assert(move32_c.find("return (uint32_t)a1;") != std::string::npos);
  // Non-round-trip GP->FP bitcasts still emit explicit C11 union bitcasts (no legacy helper).
  assert(fmov64_d_c.find("union {") != std::string::npos);
  assert(fmov32_s_c.find("union {") != std::string::npos);
  assert(move64_c.find("__hex_bits_to_f") == std::string::npos);
  assert(move32_c.find("__hex_bits_to_f") == std::string::npos);
  assert(fmov64_d_c.find("__hex_bits_to_f") == std::string::npos);
  assert(fmov32_s_c.find("__hex_bits_to_f") == std::string::npos);
  const char* dump_path = std::getenv("HEX_DUMP_ARM64_CONVERSION_C");
  std::FILE* dump = dump_path ? std::fopen(dump_path, "w") : nullptr;
  assert(!dump_path || dump);
  if (dump) std::fprintf(dump, "%s\n%s\n%s\n%s\n", signed_c.c_str(), unsigned_c.c_str(),
                       move64_c.c_str(), move32_c.c_str());
  struct RoundingCase { const char* name; uint32_t opcode; unsigned mode; };
  const RoundingCase cases[] = {
      {"nearest", 0x9e600000u, 1}, {"upward", 0x9e680000u, 2},
      {"downward", 0x9e700000u, 3}, {"toward_zero", 0x9e780000u, 0},
      {"ties_away", 0x9e640000u, 4},
  };
  for (const auto& c : cases) {
    const uint32_t words[] = {c.opcode, kRet};
    std::string actual = emit(c.name, words, 2);
    const size_t call = actual.rfind("__hex_a64_fp_to_int(");
    assert(call != std::string::npos);
    assert(actual.find(", 64, 1, " + std::to_string(c.mode) + ")", call) != std::string::npos);
    if (dump) std::fprintf(dump, "%s\n", actual.c_str());
  }
  if (dump) assert(std::fclose(dump) == 0);
  std::fprintf(stderr, "[PASS] test_arm64_fp_conversion_native\n");
}
