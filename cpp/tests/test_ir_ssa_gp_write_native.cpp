// Every backward reaching-definition scan over decoded ARM64 words asks
// dec_insn_may_write_gp_reg whether an instruction may change X<n>/W<n>.
// The expected sets below are written from the Arm ARM, not from the decoder:
// `writes` must be reported (soundness) and every register outside
// `writes | allowed` must not be (precision, so resolvable branches are kept).

#include <cassert>
#include <cstdint>
#include <cstdio>

#include "../src/decompiler/ir/arm64_decode.hpp"
#include "../src/decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

namespace {

struct WriteCase {
  uint32_t word;
  uint32_t writes;   // bit n: X<n>/W<n> is written
  uint32_t allowed;  // bit n: a conservative report of X<n> is accepted
  const char* text;
};

// Encodings produced by llvm-mc -triple=aarch64 -mattr=+v8.5a,+lse,+pauth,+neon,+fullfp16.
const WriteCase kCases[] = {
    {0xB4000023u, 0x00000000u, 0x00000000u, "cbz x3, .+4"},
    {0x35000023u, 0x00000000u, 0x00000000u, "cbnz w3, .+4"},
    {0xB6400023u, 0x00000000u, 0x00000000u, "tbz x3, #40, .+4"},
    {0x37180023u, 0x00000000u, 0x00000000u, "tbnz w3, #3, .+4"},
    {0x14000001u, 0x00000000u, 0x00000000u, "b .+4"},
    {0x54000020u, 0x00000000u, 0x00000000u, "b.eq .+4"},
    {0xD61F0060u, 0x00000000u, 0x00000000u, "br x3"},
    {0xD65F0060u, 0x00000000u, 0x00000000u, "ret x3"},
    {0xD4200020u, 0x00000000u, 0x00000000u, "brk #1"},
    {0x00000001u, 0x00000000u, 0x00000000u, "udf #1"},
    // A call writes X30; the callee may also clobber X0-X18 (and X16/X17 are
    // veneer scratch), so reporting those is accepted.
    {0x94000001u, 0x40000000u, 0x0007FFFFu, "bl .+4"},
    {0xD63F0060u, 0x40000000u, 0x0007FFFFu, "blr x3"},
    {0x91000483u, 0x00000008u, 0x00000000u, "add x3, x4, #1"},
    {0x11000483u, 0x00000008u, 0x00000000u, "add w3, w4, #1"},
    {0xF100047Fu, 0x00000000u, 0x00000000u, "cmp x3, #1"},
    {0x9100407Fu, 0x00000000u, 0x00000000u, "add sp, x3, #16"},
    {0x910003E3u, 0x00000008u, 0x00000000u, "mov x3, sp"},
    {0x9B051883u, 0x00000008u, 0x00000000u, "madd x3, x4, x5, x6"},
    {0x9B457C83u, 0x00000008u, 0x00000000u, "smulh x3, x4, x5"},
    {0x1AC50883u, 0x00000008u, 0x00000000u, "udiv w3, w4, w5"},
    {0x9A050083u, 0x00000008u, 0x00000000u, "adc x3, x4, x5"},
    {0x7A050083u, 0x00000008u, 0x00000000u, "sbcs w3, w4, w5"},
    {0x1A850083u, 0x00000008u, 0x00000000u, "csel w3, w4, w5, eq"},
    {0xFA410860u, 0x00000000u, 0x00000000u, "ccmp x3, #1, #0, eq"},
    {0x52A00023u, 0x00000008u, 0x00000000u, "movz w3, #1, lsl #16"},
    {0xF2E00023u, 0x00000008u, 0x00000000u, "movk x3, #1, lsl #48"},
    {0x92800003u, 0x00000008u, 0x00000000u, "movn x3, #0"},
    {0xD3442C83u, 0x00000008u, 0x00000000u, "ubfx x3, x4, #4, #8"},
    {0x331C1C83u, 0x00000008u, 0x00000000u, "bfi w3, w4, #4, #8"},
    {0xDAC01083u, 0x00000008u, 0x00000000u, "clz x3, x4"},
    {0x93C51C83u, 0x00000008u, 0x00000000u, "extr x3, x4, x5, #7"},
    {0x10000043u, 0x00000008u, 0x00000000u, "adr x3, #8"},
    {0xB0000003u, 0x00000008u, 0x00000000u, "adrp x3, #4096"},
    {0xD53BD043u, 0x00000008u, 0x00000000u, "mrs x3, TPIDR_EL0"},
    {0xD51BD043u, 0x00000000u, 0x00000000u, "msr TPIDR_EL0, x3"},
    {0xF9400083u, 0x00000008u, 0x00000000u, "ldr x3, [x4]"},
    {0xF8408C83u, 0x00000018u, 0x00000000u, "ldr x3, [x4, #8]!"},
    {0xF8408483u, 0x00000018u, 0x00000000u, "ldr x3, [x4], #8"},
    {0xB8657883u, 0x00000008u, 0x00000000u, "ldr w3, [x4, x5, lsl #2]"},
    {0xB9800083u, 0x00000008u, 0x00000000u, "ldrsw x3, [x4]"},
    {0x38401C83u, 0x00000018u, 0x00000000u, "ldrb w3, [x4, #1]!"},
    {0xFD400083u, 0x00000000u, 0x00000000u, "ldr d3, [x4]"},
    {0x3CC10C83u, 0x00000010u, 0x00000000u, "ldr q3, [x4, #16]!"},
    {0xBC404483u, 0x00000010u, 0x00000000u, "ldr s3, [x4], #4"},
    {0xF8408FE3u, 0x00000008u, 0x00000000u, "ldr x3, [sp, #8]!"},
    {0xF9000083u, 0x00000000u, 0x00000000u, "str x3, [x4]"},
    {0xF8008C83u, 0x00000010u, 0x00000000u, "str x3, [x4, #8]!"},
    {0xFC008483u, 0x00000010u, 0x00000000u, "str d3, [x4], #8"},
    {0x381FFC83u, 0x00000010u, 0x00000000u, "strb w3, [x4, #-1]!"},
    {0xA9401483u, 0x00000028u, 0x00000000u, "ldp x3, x5, [x4]"},
    {0xA9C11483u, 0x00000038u, 0x00000000u, "ldp x3, x5, [x4, #16]!"},
    {0x28C11483u, 0x00000038u, 0x00000000u, "ldp w3, w5, [x4], #8"},
    {0x69401483u, 0x00000028u, 0x00000000u, "ldpsw x3, x5, [x4]"},
    {0x6CC11483u, 0x00000010u, 0x00000000u, "ldp d3, d5, [x4], #16"},
    {0xAD401483u, 0x00000000u, 0x00000000u, "ldp q3, q5, [x4]"},
    {0xA9BF1483u, 0x00000010u, 0x00000000u, "stp x3, x5, [x4, #-16]!"},
    {0xA9001483u, 0x00000000u, 0x00000000u, "stp x3, x5, [x4]"},
    {0x6C811483u, 0x00000010u, 0x00000000u, "stp d3, d5, [x4], #16"},
    {0xC85F7C83u, 0x00000008u, 0x00000000u, "ldxr x3, [x4]"},
    {0xC87F9483u, 0x00000028u, 0x00000000u, "ldaxp x3, x5, [x4]"},
    {0xC8067C83u, 0x00000040u, 0x00000000u, "stxr w6, x3, [x4]"},
    {0xC8269483u, 0x00000040u, 0x00000000u, "stlxp w6, x3, x5, [x4]"},
    {0xC8DFFC83u, 0x00000008u, 0x00000000u, "ldar x3, [x4]"},
    {0xC89FFC83u, 0x00000000u, 0x00000008u, "stlr x3, [x4]"},
    {0xF8250083u, 0x00000008u, 0x00000020u, "ldadd x5, x3, [x4]"},
    {0xB8E58083u, 0x00000008u, 0x00000020u, "swpal w5, w3, [x4]"},
    {0xC8A57C83u, 0x00000020u, 0x00000008u, "cas x5, x3, [x4]"},
    {0xF825009Fu, 0x00000000u, 0x00000020u, "stadd x5, [x4]"},
    {0x9E660083u, 0x00000008u, 0x00000000u, "fmov x3, d4"},
    {0x1E260083u, 0x00000008u, 0x00000000u, "fmov w3, s4"},
    {0x9E670083u, 0x00000000u, 0x00000000u, "fmov d3, x4"},
    {0x9EAE0083u, 0x00000008u, 0x00000000u, "fmov x3, v4.d[1]"},
    {0x9EAF0083u, 0x00000000u, 0x00000000u, "fmov v3.d[1], x4"},
    {0x9E780083u, 0x00000008u, 0x00000000u, "fcvtzs x3, d4"},
    {0x1E390083u, 0x00000008u, 0x00000000u, "fcvtzu w3, s4"},
    {0x9E620083u, 0x00000000u, 0x00000000u, "scvtf d3, x4"},
    {0x1E230083u, 0x00000000u, 0x00000000u, "ucvtf s3, w4"},
    {0x4EE1B883u, 0x00000000u, 0x00000000u, "fcvtzs v3.2d, v4.2d"},
    {0x4E21D883u, 0x00000000u, 0x00000000u, "scvtf v3.4s, v4.4s"},
    {0x1E652883u, 0x00000000u, 0x00000000u, "fadd d3, d4, d5"},
    {0x1F451883u, 0x00000000u, 0x00000000u, "fmadd d3, d4, d5, d6"},
    {0x1E614083u, 0x00000000u, 0x00000000u, "fneg d3, d4"},
    {0x1E22C083u, 0x00000000u, 0x00000000u, "fcvt d3, s4"},
    {0x1E650C83u, 0x00000000u, 0x00000000u, "fcsel d3, d4, d5, eq"},
    {0x1E642060u, 0x00000000u, 0x00000000u, "fcmp d3, d4"},
    {0x1E640460u, 0x00000000u, 0x00000000u, "fccmp d3, d4, #0, eq"},
    {0x0E0C3C83u, 0x00000008u, 0x00000000u, "umov w3, v4.s[1]"},
    {0x4E083C83u, 0x00000008u, 0x00000000u, "mov x3, v4.d[0]"},
    {0x4E012C83u, 0x00000008u, 0x00000000u, "smov x3, v4.b[0]"},
    {0x4E0C1C83u, 0x00000000u, 0x00000000u, "ins v3.s[1], w4"},
    {0x6E0C0483u, 0x00000000u, 0x00000000u, "mov v3.s[1], v4.s[0]"},
    {0x4E040C83u, 0x00000000u, 0x00000000u, "dup v3.4s, w4"},
    {0x5E0C0483u, 0x00000000u, 0x00000000u, "dup s3, v4.s[1]"},
    {0x6F00E403u, 0x00000000u, 0x00000000u, "movi v3.2d, #0"},
    {0x4EA58483u, 0x00000000u, 0x00000000u, "add v3.4s, v4.4s, v5.4s"},
    {0x0E205883u, 0x00000000u, 0x00000000u, "cnt v3.8b, v4.8b"},
    {0x4E050083u, 0x00000000u, 0x00000000u, "tbl v3.16b, {v4.16b}, v5.16b"},
    {0x4EB1B883u, 0x00000000u, 0x00000000u, "addv s3, v4.4s"},
    {0x4EA50C83u, 0x00000000u, 0x00000000u, "sqadd v3.4s, v4.4s, v5.4s"},
    {0x4C407883u, 0x00000000u, 0x00000000u, "ld1 {v3.4s}, [x4]"},
    {0x4CDF7883u, 0x00000010u, 0x00000000u, "ld1 {v3.4s}, [x4], #16"},
    {0x4CC6A8A3u, 0x00000020u, 0x00000000u, "ld1 {v3.4s, v4.4s}, [x5], x6"},
    {0x4C9F7883u, 0x00000010u, 0x00000000u, "st1 {v3.4s}, [x4], #16"},
    {0x4DDFC883u, 0x00000010u, 0x00000000u, "ld1r {v3.4s}, [x4], #4"},
    {0x6E054083u, 0x00000000u, 0x00000018u, "ext v3.16b, v4.16b, v5.16b, #8"},
    {0x94000010u, 0x4007FFFFu, 0x00000000u, "bl #64"},
    {0xD63F0100u, 0x4007FFFFu, 0x00000000u, "blr x8"},
    {0xD73F0909u, 0x4007FFFFu, 0x00000000u, "blraa x8, x9"},
    {0xD63F091Fu, 0x4007FFFFu, 0x00000000u, "blraaz x8"},
    {0xD4001001u, 0x00000003u, 0x0007FFFCu, "svc #0x80"},
    {0xD503233Fu, 0x40000000u, 0x00000000u, "paciasp"},
    {0xD50323FFu, 0x40000000u, 0x00000000u, "autibsp"},
    {0xD50320FFu, 0x40000000u, 0x00000000u, "xpaclri"},
    {0xDAC10083u, 0x00000008u, 0x00000000u, "pacia x3, x4"},
    {0xDAC11883u, 0x00000008u, 0x00000000u, "autda x3, x4"},
    {0xDAC123E3u, 0x00000008u, 0x00000000u, "paciza x3"},
    {0xDAC143E3u, 0x00000008u, 0x00000000u, "xpaci x3"},
    {0x9AC53083u, 0x00000008u, 0x00000000u, "pacga x3, x4, x5"},
    {0xD503211Fu, 0x00020000u, 0x00000000u, "pacia1716"},
    {0xD503231Fu, 0x40000000u, 0x00000000u, "paciaz"},
    {0xD503201Fu, 0x00000000u, 0x00000000u, "nop"},
    {0xD5033BBFu, 0x00000000u, 0x00000000u, "dmb ish"},
    {0xD5033FDFu, 0x00000000u, 0x00000000u, "isb"},
    {0xD5033F5Fu, 0x00000000u, 0x00000000u, "clrex"},
    {0x4CDF88A3u, 0x00000020u, 0x00000000u, "ld2 {v3.4s, v4.4s}, [x5], #32"},
    {0x0DDF9083u, 0x00000010u, 0x00000000u, "ld1 {v3.s}[1], [x4], #4"},
    {0x4C0088A3u, 0x00000000u, 0x00000000u, "st2 {v3.4s, v4.4s}, [x5]"},
    {0x4CC608A0u, 0x00000020u, 0x00000000u, "ld4 {v0.4s, v1.4s, v2.4s, v3.4s}, [x5], x6"},
    {0x0D009083u, 0x00000000u, 0x00000000u, "st1 {v3.s}[1], [x4]"},
    {0xB8804483u, 0x00000018u, 0x00000000u, "ldrsw x3, [x4], #4"},
    {0xB865C883u, 0x00000008u, 0x00000000u, "ldr w3, [x4, w5, sxtw]"},
    {0x2A0403E3u, 0x00000008u, 0x00000000u, "mov w3, w4"},
    {0xCB0403E3u, 0x00000008u, 0x00000000u, "neg x3, x4"},
    {0x2A2403E3u, 0x00000008u, 0x00000000u, "mvn w3, w4"},
    {0xF240007Fu, 0x00000000u, 0x00000000u, "tst x3, #1"},
    {0x72000083u, 0x00000008u, 0x00000000u, "ands w3, w4, #1"},
    {0xDAC00C83u, 0x00000008u, 0x00000000u, "rev x3, x4"},
    {0x93407C83u, 0x00000008u, 0x00000000u, "sxtw x3, w4"},
    {0x910003FDu, 0x20000000u, 0x00000000u, "mov x29, sp"},
    {0x910043FDu, 0x20000000u, 0x00000000u, "add x29, sp, #16"},
    {0x910003BFu, 0x00000000u, 0x00000000u, "mov sp, x29"},
    {0xD10083FFu, 0x00000000u, 0x00000000u, "sub sp, sp, #32"},
    {0x1A9F17E3u, 0x00000008u, 0x00000000u, "cset w3, eq"},
    {0xF84107FEu, 0x40000000u, 0x00000000u, "ldr x30, [sp], #16"},
    {0xA8C17BFDu, 0x60000000u, 0x00000000u, "ldp x29, x30, [sp], #16"},
    {0xA9BF7BFDu, 0x00000000u, 0x00000000u, "stp x29, x30, [sp, #-16]!"},
    {0x9B251883u, 0x00000008u, 0x00000000u, "smaddl x3, w4, w5, x6"},
    {0x9AC52083u, 0x00000008u, 0x00000000u, "lsl x3, x4, x5"},
    {0x1E2E1003u, 0x00000000u, 0x00000000u, "fmov s3, #1.0"},
    {0x1EE70083u, 0x00000000u, 0x00000000u, "fmov h3, w4"},
    {0x1EE60083u, 0x00000008u, 0x00000000u, "fmov w3, h4"},
    {0x58000083u, 0x00000008u, 0x00000000u, "ldr x3, #16"},
    {0x5C000083u, 0x00000000u, 0x00000000u, "ldr d3, #16"},
    {0x9C000083u, 0x00000000u, 0x00000000u, "ldr q3, #16"},
    {0x3C9F0C83u, 0x00000010u, 0x00000000u, "str q3, [x4, #-16]!"},
    {0xF85F8083u, 0x00000008u, 0x00000000u, "ldur x3, [x4, #-8]"},
    {0xF8400883u, 0x00000008u, 0x00000000u, "ldtr x3, [x4]"},
};

}  // namespace

int main() {
  constexpr uint64_t kBase = 0x10000ULL;
  uint32_t checks = 0u;
  uint32_t failures = 0u;
  for (const WriteCase& c : kCases) {
    DecInsn d{};
    if (!decode_arm64_word(c.word, kBase, kBase, 64u, &d)) {
      std::fprintf(stderr, "decode failed: %s (0x%08X)\n", c.text, c.word);
      ++failures;
      continue;
    }
    for (uint32_t r = 0u; r < 31u; ++r) {
      const bool got = dec_insn_may_write_gp_reg(d, static_cast<uint8_t>(r));
      const bool must = ((c.writes >> r) & 1u) != 0u;
      const bool may = must || ((c.allowed >> r) & 1u) != 0u;
      ++checks;
      if (must && !got) {
        std::fprintf(stderr, "MISSED write of x%u: %s\n", r, c.text);
        ++failures;
      } else if (got && !may) {
        std::fprintf(stderr, "spurious write of x%u: %s\n", r, c.text);
        ++failures;
      }
    }
    // Register 31 is SP or XZR and is never a GP scan target.
    ++checks;
    if (dec_insn_may_write_gp_reg(d, 31u)) {
      std::fprintf(stderr, "reg 31 reported: %s\n", c.text);
      ++failures;
    }
  }
  if (failures != 0u) {
    std::fprintf(stderr, "test_ir_ssa_gp_write_native: %u failures\n", failures);
    return 1;
  }
  std::printf("test_ir_ssa_gp_write_native: %u checks passed\n", checks);
  return 0;
}
