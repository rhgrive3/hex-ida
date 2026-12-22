#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

namespace {

std::string decompile_ir(const uint32_t* words, uint32_t count, uint64_t base,
                         const char* name, uint32_t flags = HEX_EMIT_FLAG_NONE) {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t nlen = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
  assert(hex_engine_decompile_arm64(words, count, base, name, nlen, flags) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  const char* txt = hex_engine_decompile_get_text_ptr();
  const uint32_t len = hex_engine_decompile_get_text_len();
  assert(txt != nullptr && len > 0u);
  const std::string out(txt, len);
  int p = 0, b = 0;
  for (char c : out) {
    if (c == '(') ++p; else if (c == ')') { --p; assert(p >= 0); }
    if (c == '{') ++b; else if (c == '}') { --b; assert(b >= 0); }
  }
  assert(p == 0 && b == 0);
  return out;
}

}  // namespace

int main() {
  // 1. Mixed div + csel + ldnp + AND SP + PRFM + FCVTAU (golden p13_general_04 vector)
  {
    const uint32_t words[] = {
        0x9AC10C00u,  // sdiv x0, x0, x1
        0x9AC10802u,  // udiv x2, x0, x1
        0xF100005Fu,  // cmp x2, #0
        0x9A810000u,  // csel x0, x0, x1, eq
        0x9A811402u,  // csinc x2, x0, x1, ne
        0x9A81B003u,  // csel x3, x0, x1, lt
        0xA8400C04u,  // ldnp x4, x3, [x0]
        0xA8001004u,  // stnp x4, x4, [x0]
        0x8B040000u,  // add x0, x0, x4
        0x8B020000u,  // add x0, x0, x2
        0x910003EFu,  // mov x15, sp
        0x927CEDFFu,  // and sp, x15, #-16
        0xF9800000u,  // prfm pldl1keep, [x0]
        0x9E620000u,  // scvtf d0, x0
        0x1E650003u,  // fcvtau w3, d0
        0x8B030000u,  // add x0, x0, x3
        0xD65F03C0u,  // ret
    };
    const std::string c = decompile_ir(words, 17u, 0x10000ULL, "mixed_general_ops");
    assert(c.find("mixed_general_ops(") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Variable shifts + sdiv/udiv sequence
  {
    const uint32_t words[] = {
        0x1AC12000u,  // lsl w0, w0, w1
        0x1AC12400u,  // lsr w0, w0, w1
        0x9AC12800u,  // asr x0, x0, x1
        0x1AC12800u,  // asr w0, w0, w1
        0x1AC10800u,  // udiv w0, w0, w1
        0xD65F03C0u,  // ret
    };
    const std::string c = decompile_ir(words, 6u, 0x2000ULL, "shifts_and_div");
    assert(c.find("shifts_and_div(") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 3. Frame + ADRP + ADD + BL + movz + epilogue
  {
    const uint32_t words[] = {
        0xA9BF7BFDu, 0x910003FDu, 0xD00062A0u, 0x91066000u,
        0x941311A9u, 0xD2800001u, 0xA8C17BFDu, 0xD65F03C0u};
    const std::string c = decompile_ir(words, 8u, 0x100001000ULL, "adrp_bl_ret1");
    assert(c.find("sub_") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 4. Tiny ALU + load/store zero-reg + trailing NOP
  {
    const uint32_t tiny_alu[] = {0x0B010000u, 0xD65F03C0u};
    const uint32_t four_words[] = {0xF9400000u, 0xF900001Fu, 0xAA0003E0u, 0xD65F03C0u};
    const uint32_t trailing_nop[] = {0xB4000060u, 0xD2800020u, 0xD65F03C0u, 0xD503201Fu};
    assert(decompile_ir(tiny_alu, 2u, 0x3000ULL, "tiny_alu").find("+") != std::string::npos);
    assert(decompile_ir(four_words, 4u, 0x3100ULL, "four_words").find("return") != std::string::npos);
    assert(decompile_ir(trailing_nop, 4u, 0x3200ULL, "trailing_nop").find("if") != std::string::npos);
  }
  // 5. Rodata slice ABI exports remain callable without crashing
  {
    const uint8_t rodata[] = "hello";
    hex_engine_decompile_set_rodata_slice(0x1000u, 0u, rodata, 5u);
    hex_engine_decompile_clear_rodata_slice();
  }
  // REG-IR-RODATA: an out-of-line absolute address table at a high VA.
  // The bounds check jumps over the default return to an indexed BR.
  {
    constexpr uint64_t base = 0x100001000ULL;
    uint32_t code[] = {
      0x7100043fu, 0x54000069u, 0x12800000u, 0xd65f03c0u, // cmp w1,#1; b.ls; return -1
      0xb0000008u, 0x91002108u, 0xf861d908u, 0xd61f0100u, // adrp; add; ldr x8,[x8,w1,sxtw #3]; br x8
      0x528009a0u, 0xd65f03c0u, 0x52800c60u, 0xd65f03c0u, // return 77; return 99
    };
    const auto emit = [&]() {
      assert(hex_engine_decompile_arm64(code, 12u, base, "dispatch", 8u, 0u) == HEX_OK);
      return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    };
    const auto stage = [](uint32_t len, uint64_t target) {
      auto* table = static_cast<uint8_t*>(hex_engine_scratch_alloc(16u));
      assert(table);
      for (uint32_t i = 0; i < 8u; ++i) {
        table[i] = static_cast<uint8_t>(target >> (8u * i));
        table[i + 8u] = static_cast<uint8_t>((base + 32u) >> (8u * i));
      }
      hex_engine_decompile_set_rodata_slice(0x2008u, 1u, table, len);
    };
    const auto no_switch = [&]() { assert(emit().find("switch") == std::string::npos); };
    no_switch();
    stage(16u, base + 40u);
    const auto text = emit();
    assert(text.find("switch") != std::string::npos);
    const auto zero = text.find("case 0");
    const auto one = text.find("case 1");
    assert(zero < text.find("return 99;") && text.find("return 99;") < one);
    assert(one < text.find("return 77;") && text.find("return 77;") != std::string::npos);
    code[6] &= ~(1u << 12u);  // unscaled byte index cannot address a packed u64 table
    no_switch();
    code[6] |= 1u << 12u;
    hex_engine_decompile_clear_rodata_slice();
    no_switch();
    stage(15u, base + 40u);
    no_switch();
    stage(16u, base + 40u);
    hex_engine_decompile_set_rodata_slice(0x2008u, 1u, nullptr, 16u);
    no_switch();
    stage(16u, base + 41u);
    no_switch();
    stage(16u, base + 40u);
    hex_engine_scratch_reset();
    no_switch();
  }
  std::printf("test_arm64_general_emit_native (unified IR): ALL PASS\n");
  return 0;
}
