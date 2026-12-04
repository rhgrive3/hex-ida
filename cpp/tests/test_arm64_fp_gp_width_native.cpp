#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"
extern "C" uint32_t hex_engine_decompile_get_loss_flags();

namespace {
constexpr uint32_t kRet = 0xd65f03c0u;

template<size_t N>
std::string emit(const char* name, const uint32_t (&words)[N]) {
  assert(hex_engine_init() == HEX_OK);
  const HexStatus st = hex_engine_decompile_arm64(
      words, N, 0x2000u, name, static_cast<uint32_t>(std::strlen(name)), HEX_EMIT_FLAG_NONE);
  assert(st == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  assert(hex_engine_decompile_get_loss_flags() == HEX_DECOMP_LOSS_NONE);
  const char* text = hex_engine_decompile_get_text_ptr();
  assert(text && hex_engine_decompile_get_text_len() > 0u);
  return {text, hex_engine_decompile_get_text_len()};
}
}  // namespace

int main() {
  // cbz w0, narrow; fmov d0,x1; b joined; narrow: scvtf d0,w1;
  // joined: fcmp d0,#0; b.lt signed; fcvtzu x0,d0; ret; signed: fcvtns x0,d0; ret
  const uint32_t mixed[] = {
      0x34000060u, 0x9e670020u, 0x14000002u, 0x1e620020u, 0x1e602008u,
      0x5400006bu, 0x9e790000u, kRet, 0x9e600000u, kRet,
  };
  const std::string c_mixed = emit("mixed_width", mixed);
  const size_t mixed_name = c_mixed.find("mixed_width(");
  assert(mixed_name != std::string::npos);
  const size_t sig_end = c_mixed.find(")", mixed_name);
  assert(sig_end != std::string::npos);
  const std::string signature = c_mixed.substr(mixed_name, sig_end - mixed_name + 1u);
  if (signature.find("uint64_t a2") == std::string::npos) std::fprintf(stderr, "%s\n", signature.c_str());
  assert(signature.find("uint64_t a2") != std::string::npos);
  assert(c_mixed.find("(int32_t)(uint32_t)a2") != std::string::npos);

  // W1 is a 32-bit signed conversion result, but the physical X1 read
  // observes the zero-extended bits, not a sign-extended C promotion.
  const uint32_t move[] = {0x1e780001u, 0x9e670021u, 0x9e660020u, kRet};
  const uint32_t numeric[] = {0x1e780001u, 0x9e620021u, 0x9e660020u, kRet};
  const std::string c_move = emit("from_w_move", move);
  const std::string c_numeric = emit("from_w_numeric", numeric);
  assert(c_move.find("(uint64_t)(uint32_t)") != std::string::npos);
  assert(c_numeric.find("(int64_t)(uint32_t)") != std::string::npos);

  const char* dump_path = std::getenv("HEX_DUMP_ARM64_GP_WIDTH_C");
  if (dump_path) {
    std::FILE* dump = std::fopen(dump_path, "w");
    assert(dump);
    std::fprintf(dump, "%s\n%s\n%s\n", c_mixed.c_str(), c_move.c_str(), c_numeric.c_str());
    assert(std::fclose(dump) == 0);
  }
}
