#include "../src/targets/riscv64_decode.hpp"

#include <cstdio>
#include <cstring>

namespace {

int g_failures = 0;

void fail_msg(const char* expr, int line) {
  std::fprintf(stderr, "FAIL (line %d): %s\n", line, expr);
  ++g_failures;
}

#define CHECK(cond) \
  do { \
    if (!(cond)) fail_msg(#cond, __LINE__); \
  } while (0)

void put_u32_le(uint8_t out[4], uint32_t w) {
  out[0] = static_cast<uint8_t>(w & 0xffu);
  out[1] = static_cast<uint8_t>((w >> 8) & 0xffu);
  out[2] = static_cast<uint8_t>((w >> 16) & 0xffu);
  out[3] = static_cast<uint8_t>((w >> 24) & 0xffu);
}

HexRiscv64Decoded decode32(uint32_t w, uint64_t pc) {
  uint8_t buf[4];
  put_u32_le(buf, w);
  HexRiscv64Decoded d{};
  const uint32_t n = hex_riscv64_decode_one(buf, 4u, pc, &d);
  CHECK(n == 4u);
  CHECK(d.valid == 1u && d.length == 4u);
  CHECK(d.cap == HEX_RISCV64_CAP_FALLBACK);
  CHECK(hex_riscv64_is_decompiler_supported(buf, 4u) == HEX_RISCV64_CAP_FALLBACK);
  return d;
}

void expect_invalid32(uint32_t w) {
  uint8_t buf[4];
  put_u32_le(buf, w);
  HexRiscv64Decoded d{};
  CHECK(hex_riscv64_decode_one(buf, 4u, 0x1000ULL, &d) == 0u);
  CHECK(d.valid == 0u);
}

void test_rv64a_atomics() {
  // lr.w a0, (a1): funct5=00010, aq=0, rl=0, rs2=0, rs1=11, f3=2, rd=10, op=0x2f
  {
    const uint32_t w = (0x02u << 27) | (0u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x2fu;
    const auto d = decode32(w, 0x1000ULL);
    CHECK(d.opcode == 0x2fu && d.rd == 10u && d.rs1 == 11u);
    CHECK(std::strcmp(d.mn, "lr.w") == 0);
  }
  // lr.d a0, (a1) with aq=1, rl=1 -> invalid if rs2 != 0
  {
    const uint32_t w = (0x02u << 27) | (3u << 25) | (0u << 20) | (11u << 15) | (3u << 12) | (10u << 7) | 0x2fu;
    const auto d = decode32(w, 0x1004ULL);
    CHECK(std::strcmp(d.mn, "lr.d") == 0);
    // Negative control: lr.d with rs2=1 must fail closed.
    const uint32_t bad = (0x02u << 27) | (1u << 20) | (11u << 15) | (3u << 12) | (10u << 7) | 0x2fu;
    expect_invalid32(bad);
  }
  // sc.w a0, a2, (a1)
  {
    const uint32_t w = (0x03u << 27) | (12u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x2fu;
    const auto d = decode32(w, 0x1008ULL);
    CHECK(d.rd == 10u && d.rs1 == 11u && d.rs2 == 12u);
    CHECK(std::strcmp(d.mn, "sc.w") == 0);
  }
  // amoadd.d a0, a2, (a1)
  {
    const uint32_t w = (0x00u << 27) | (12u << 20) | (11u << 15) | (3u << 12) | (10u << 7) | 0x2fu;
    const auto d = decode32(w, 0x100cULL);
    CHECK(std::strcmp(d.mn, "amoadd.d") == 0);
  }
  // amoswap.w.aqrl a0, a2, (a1)
  {
    const uint32_t w = (0x01u << 27) | (3u << 25) | (12u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x2fu;
    const auto d = decode32(w, 0x1010ULL);
    CHECK(std::strcmp(d.mn, "amoswap.w") == 0);
  }
  // Invalid funct3 for AMO (f3=4)
  {
    const uint32_t bad = (0x00u << 27) | (12u << 20) | (11u << 15) | (4u << 12) | (10u << 7) | 0x2fu;
    expect_invalid32(bad);
  }
}

void test_rv64_zba() {
  // sh1add a0, a1, a2: f7=0x10, rs2=12, rs1=11, f3=2, rd=10, op=0x33
  {
    const uint32_t w = (0x10u << 25) | (12u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x33u;
    const auto d = decode32(w, 0x2000ULL);
    CHECK(d.kind == HEX_RISCV64_KIND_OP && std::strcmp(d.mn, "sh1add") == 0);
    CHECK(d.rd == 10u && d.rs1 == 11u && d.rs2 == 12u);
  }
  // sh2add / sh3add
  {
    const uint32_t w2 = (0x10u << 25) | (12u << 20) | (11u << 15) | (4u << 12) | (10u << 7) | 0x33u;
    CHECK(std::strcmp(decode32(w2, 0x2004ULL).mn, "sh2add") == 0);
    const uint32_t w3 = (0x10u << 25) | (12u << 20) | (11u << 15) | (6u << 12) | (10u << 7) | 0x33u;
    CHECK(std::strcmp(decode32(w3, 0x2008ULL).mn, "sh3add") == 0);
  }
  // add.uw a0, a1, a2: f7=0x04, f3=0, op=0x3b
  {
    const uint32_t w = (0x04u << 25) | (12u << 20) | (11u << 15) | (0u << 12) | (10u << 7) | 0x3bu;
    CHECK(std::strcmp(decode32(w, 0x200cULL).mn, "add.uw") == 0);
  }
  // sh1add.uw / sh2add.uw / sh3add.uw
  {
    const uint32_t w1 = (0x10u << 25) | (12u << 20) | (11u << 15) | (2u << 12) | (10u << 7) | 0x3bu;
    CHECK(std::strcmp(decode32(w1, 0x2010ULL).mn, "sh1add.uw") == 0);
    const uint32_t w2 = (0x10u << 25) | (12u << 20) | (11u << 15) | (4u << 12) | (10u << 7) | 0x3bu;
    CHECK(std::strcmp(decode32(w2, 0x2014ULL).mn, "sh2add.uw") == 0);
    const uint32_t w3 = (0x10u << 25) | (12u << 20) | (11u << 15) | (6u << 12) | (10u << 7) | 0x3bu;
    CHECK(std::strcmp(decode32(w3, 0x2018ULL).mn, "sh3add.uw") == 0);
  }
  // slli.uw a0, a1, 3: hi6=0x02, shamt=3, rs1=11, f3=1, rd=10, op=0x1b
  {
    const uint32_t w = (0x02u << 26) | (3u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x1bu;
    const auto d = decode32(w, 0x201cULL);
    CHECK(std::strcmp(d.mn, "slli.uw") == 0 && d.has_imm == 1u && d.imm == 3);
  }
}

void test_rv64_zbb() {
  // andn / orn / xnor (OP, f7=0x20, f3=7/6/4)
  CHECK(std::strcmp(decode32((0x20u << 25) | (12u << 20) | (11u << 15) | (7u << 12) | (10u << 7) | 0x33u, 0x3000ULL).mn, "andn") == 0);
  CHECK(std::strcmp(decode32((0x20u << 25) | (12u << 20) | (11u << 15) | (6u << 12) | (10u << 7) | 0x33u, 0x3004ULL).mn, "orn") == 0);
  CHECK(std::strcmp(decode32((0x20u << 25) | (12u << 20) | (11u << 15) | (4u << 12) | (10u << 7) | 0x33u, 0x3008ULL).mn, "xnor") == 0);
  // min / minu / max / maxu (OP, f7=0x05, f3=4/5/6/7)
  CHECK(std::strcmp(decode32((0x05u << 25) | (12u << 20) | (11u << 15) | (4u << 12) | (10u << 7) | 0x33u, 0x300cULL).mn, "min") == 0);
  CHECK(std::strcmp(decode32((0x05u << 25) | (12u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x33u, 0x3010ULL).mn, "minu") == 0);
  CHECK(std::strcmp(decode32((0x05u << 25) | (12u << 20) | (11u << 15) | (6u << 12) | (10u << 7) | 0x33u, 0x3014ULL).mn, "max") == 0);
  CHECK(std::strcmp(decode32((0x05u << 25) | (12u << 20) | (11u << 15) | (7u << 12) | (10u << 7) | 0x33u, 0x3018ULL).mn, "maxu") == 0);
  // rol / ror (OP, f7=0x30, f3=1/5)
  CHECK(std::strcmp(decode32((0x30u << 25) | (12u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x33u, 0x301cULL).mn, "rol") == 0);
  CHECK(std::strcmp(decode32((0x30u << 25) | (12u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x33u, 0x3020ULL).mn, "ror") == 0);
  // rolw / rorw / zext.h (OP_32)
  CHECK(std::strcmp(decode32((0x30u << 25) | (12u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x3bu, 0x3024ULL).mn, "rolw") == 0);
  CHECK(std::strcmp(decode32((0x30u << 25) | (12u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x3bu, 0x3028ULL).mn, "rorw") == 0);
  CHECK(std::strcmp(decode32((0x04u << 25) | (0u << 20) | (11u << 15) | (4u << 12) | (10u << 7) | 0x3bu, 0x302cULL).mn, "zext.h") == 0);
  // clz / ctz / cpop / sext.b / sext.h (OP_IMM, f3=1)
  CHECK(std::strcmp(decode32((0x600u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x13u, 0x3030ULL).mn, "clz") == 0);
  CHECK(std::strcmp(decode32((0x601u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x13u, 0x3034ULL).mn, "ctz") == 0);
  CHECK(std::strcmp(decode32((0x602u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x13u, 0x3038ULL).mn, "cpop") == 0);
  CHECK(std::strcmp(decode32((0x604u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x13u, 0x303cULL).mn, "sext.b") == 0);
  CHECK(std::strcmp(decode32((0x605u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x13u, 0x3040ULL).mn, "sext.h") == 0);
  // rori / orc.b / rev8 (OP_IMM, f3=5)
  const auto rori = decode32((0x18u << 26) | (7u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x13u, 0x3044ULL);
  CHECK(std::strcmp(rori.mn, "rori") == 0 && rori.has_imm == 1u && rori.imm == 7);
  CHECK(std::strcmp(decode32((0x287u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x13u, 0x3048ULL).mn, "orc.b") == 0);
  CHECK(std::strcmp(decode32((0x6b8u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x13u, 0x304cULL).mn, "rev8") == 0);
  // clzw / ctzw / cpopw / roriw (OP_IMM_32)
  CHECK(std::strcmp(decode32((0x600u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x1bu, 0x3050ULL).mn, "clzw") == 0);
  CHECK(std::strcmp(decode32((0x601u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x1bu, 0x3054ULL).mn, "ctzw") == 0);
  CHECK(std::strcmp(decode32((0x602u << 20) | (11u << 15) | (1u << 12) | (10u << 7) | 0x1bu, 0x3058ULL).mn, "cpopw") == 0);
  const auto roriw = decode32((0x30u << 25) | (5u << 20) | (11u << 15) | (5u << 12) | (10u << 7) | 0x1bu, 0x305cULL);
  CHECK(std::strcmp(roriw.mn, "roriw") == 0 && roriw.has_imm == 1u && roriw.imm == 5);
}

}  // namespace

int main() {
  test_rv64a_atomics();
  test_rv64_zba();
  test_rv64_zbb();
  if (g_failures != 0) {
    std::fprintf(stderr, "test_riscv64_ext_decode_native: %d FAILURE(S)\n", g_failures);
    return 1;
  }
  std::printf("test_riscv64_ext_decode_native: ALL PASS\n");
  return 0;
}
