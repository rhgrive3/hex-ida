#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "targets/x86_64_semantic_emit.hpp"

namespace {

static std::vector<uint8_t> hex_to_bytes(const std::string& hex) {
  assert((hex.size() % 2u) == 0u);
  std::vector<uint8_t> out;
  out.reserve(hex.size() / 2u);
  auto nibble = [](char c) -> uint8_t {
    if (c >= '0' && c <= '9') return static_cast<uint8_t>(c - '0');
    if (c >= 'a' && c <= 'f') return static_cast<uint8_t>(10 + (c - 'a'));
    if (c >= 'A' && c <= 'F') return static_cast<uint8_t>(10 + (c - 'A'));
    assert(false && "invalid hex char");
    return 0u;
  };
  for (size_t i = 0; i < hex.size(); i += 2u) {
    out.push_back(static_cast<uint8_t>((nibble(hex[i]) << 4u) | nibble(hex[i + 1u])));
  }
  return out;
}

// The fixture-shaped SysV function (push rbp; ...; cmp [rbp-0x10], imm; jle; ...; ret) that the
// old template matcher replayed with hard-coded SSA ids and `__asm("semantic-v2 intrinsic")`
// placeholders. The export must not fabricate semantic-v2 text for it any more.
static const char* const kFixtureShapeSysV =
    "554889e54088f048897df88845f7488b45f88b008945f00fb645f70345f08945f0"
    "837df02a0f8e0e0000008b4df0488b45f88908e90c0000008b4df083e903488b45"
    "f88908488b45f88b005dc3";

static void expect_no_output() {
  assert(hex_x86_64_semantic_get_text_ptr() == nullptr && hex_x86_64_semantic_get_text_len() == 0u);
  assert(hex_x86_64_semantic_get_linemap_ptr() == nullptr && hex_x86_64_semantic_get_linemap_count() == 0u);
}

static void test_fixture_shape_fails_closed_at_any_address() {
  const std::vector<uint8_t> fixture = hex_to_bytes(kFixtureShapeSysV);
  const uint64_t bases[] = {0x0ULL, 0x401000ULL, 0x402000ULL, 0x140001000ULL};
  for (uint64_t base : bases) {
    for (uint32_t abi = 0u; abi < 2u; ++abi) {
      assert(hex_engine_decompile_x86_64_semantic(
                 fixture.data(), static_cast<uint32_t>(fixture.size()), base, abi, 1u) ==
             HEX_ERR_UNSUPPORTED);
      expect_no_output();
    }
  }
  // Same shape with other immediates (previously "generalized" by the template).
  std::vector<uint8_t> mutated = fixture;
  mutated[36] = 0x07u;  // cmp imm 42 -> 7
  assert(hex_engine_decompile_x86_64_semantic(
             mutated.data(), static_cast<uint32_t>(mutated.size()), 0x402000ULL, 0u, 1u) ==
         HEX_ERR_UNSUPPORTED);
  expect_no_output();
  std::printf("  [PASS] fixture-shaped input: no template replay, fail closed\n");
}

static void test_args_and_arbitrary_code_fail_closed() {
  const std::vector<uint8_t> fixture = hex_to_bytes(kFixtureShapeSysV);
  // Invalid args: null bytes, zero len, oversized input, invalid abi_id
  assert(hex_engine_decompile_x86_64_semantic(nullptr, 10u, 0x1000ULL, 0u, 1u) == HEX_ERR_INVALID_ARG);
  expect_no_output();
  assert(hex_engine_decompile_x86_64_semantic(fixture.data(), 0u, 0x1000ULL, 0u, 1u) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_decompile_x86_64_semantic(
             fixture.data(), static_cast<uint32_t>(fixture.size()), 0x1000ULL, 2u, 1u) == HEX_ERR_INVALID_ARG);
  std::vector<uint8_t> big(1025u, 0x90u);
  assert(hex_engine_decompile_x86_64_semantic(
             big.data(), static_cast<uint32_t>(big.size()), 0x1000ULL, 0u, 1u) == HEX_ERR_INVALID_ARG);
  expect_no_output();

  // Valid but arbitrary code and truncated code: no semantic-v2 text is produced in C++.
  const uint8_t ret_only[1] = {0xC3u};
  assert(hex_engine_decompile_x86_64_semantic(ret_only, 1u, 0x1000ULL, 0u, 1u) == HEX_ERR_UNSUPPORTED);
  expect_no_output();
  const uint8_t trunc[3] = {0xE8u, 0x01u, 0x00u};
  assert(hex_engine_decompile_x86_64_semantic(trunc, 3u, 0x1000ULL, 0u, 1u) == HEX_ERR_UNSUPPORTED);
  expect_no_output();
  std::printf("  [PASS] argument validation unchanged; all inputs fail closed\n");
}

}  // namespace

int main() {
  test_fixture_shape_fails_closed_at_any_address();
  test_args_and_arbitrary_code_fail_closed();
  std::printf("test_x86_64_semantic_emit_native: ALL PASS\n");
  return 0;
}
