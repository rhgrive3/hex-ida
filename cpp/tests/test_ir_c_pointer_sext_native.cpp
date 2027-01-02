#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <string>

#include <unistd.h>

#include "decompiler/ir/ir_decompile.hpp"

namespace {
using namespace hex::decompiler::ir;
alignas(64) uint8_t scratch[8u * 1024u * 1024u];
alignas(64) uint8_t output[4u * 1024u * 1024u];

void emit_words(std::ostream& generated, const char* name, const uint32_t* words, uint32_t count,
                IrV2OutputIntent intent = IrV2OutputIntent::Display,
                const char* explicit_ret = nullptr,
                bool raw_gp_carrier = false) {
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = 0x1000u;
  in.name = name;
  in.name_len = std::strlen(name);
  in.emit_stdint_header = true;
  in.output_intent = intent;
  in.raw_gp_return_carrier = raw_gp_carrier;
  hex::decompiler::UserDecompileContext user{};
  if (explicit_ret) {
    user.reset();
    std::strcpy(user.ret_type, explicit_ret);
    user.ret_type_len = std::strlen(explicit_ret);
    in.user_ctx = &user;
  }
  IrV2Result res{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
  if (status != HEX_OK || !res.validate.ok || res.loss_flags || !res.text || !res.text_len) {
    std::fprintf(stderr, "%s did not decompile faithfully: status=%d stage=%d loss=%u\n",
                 name, status, res.failed_stage, res.loss_flags);
    std::abort();
  }
  generated.write(res.text, res.text_len) << '\n';
}
void emit(std::ostream& generated, const char* name, uint32_t extend) {
  // cbz x1, +8; str x2, [x0]; sxtb/sxth/sxtw; ret.
  // The store establishes that x0 is a pointer, but the not-taken store
  // permits exercising low-bit patterns without dereferencing that pointer.
  const uint32_t words[] = {0xb4000041u, 0xf9000002u, extend, 0xd65f03c0u};
  emit_words(generated, name, words, 4u);
}

// AUDIT-R1-D-004: run the emitted C while intercepting CAS to inspect the
// proposed address without dereferencing it. W and X inputs share the
// low byte, but differ for a negative byte. An ADD/SUB writing W wraps
// at 32 bits, while one writing X operates on the full 64 register bits.
void emit_atomic_cases(std::ostream& generated) {
  generated << "#include <stdint.h>\nstatic uintptr_t observed_atomic_address;\n"
               "#define __atomic_compare_exchange_n(p, ...) (observed_atomic_address = (uintptr_t)(p), 0)\n";
  constexpr uint32_t load_w = 0x39c0000au, load_x = 0x3980000au; // ldrsb w/x10,[x0]
  constexpr uint32_t add_w = 0x1100054au, sub_w = 0x5100054au, add_x = 0x9100054au;
  constexpr uint32_t casal = 0xc8e4fd43u, ret = 0xd65f03c0u; // casal x4,x3,[x10]
  const uint32_t direct_w[] = {load_w, casal, ret};
  const uint32_t direct_x[] = {load_x, casal, ret};
  const uint32_t word_add[] = {load_w, add_w, casal, ret};
  const uint32_t word_sub[] = {load_w, sub_w, casal, ret};
  const uint32_t wide_add_word[] = {load_w, add_x, casal, ret};
  const uint32_t wide_add_wide[] = {load_x, add_x, casal, ret};
  emit_words(generated, "atomic_word_address", direct_w, 3u);
  emit_words(generated, "atomic_wide_address", direct_x, 3u);
  emit_words(generated, "atomic_word_add", word_add, 4u);
  emit_words(generated, "atomic_word_sub", word_sub, 4u);
  emit_words(generated, "atomic_wide_add_word", wide_add_word, 4u);
  emit_words(generated, "atomic_wide_add_wide", wide_add_wide, 4u);
  generated << "#undef __atomic_compare_exchange_n\n";
}

// Review 4854692717: execute both incoming edges of the Q-store PHI.
// A D1 load followed by FMOV S0,S1 must truncate to the low word, then
// zero the remaining 96 bits; the independent MOVI edge must keep all 128.
void emit_cross_width_fmov(std::ostream& generated) {
  const uint32_t words[] = {
      0xfd400001u, 0xb4000062u, 0x4f02e6a0u, 0x14000002u,
      0x1e204020u, 0x3d800020u, 0xd65f03c0u,
  };
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = 0x2000u;
  in.name = "mixed_cross_width_fmov_q_phi";
  in.name_len = std::strlen(in.name);
  in.emit_stdint_header = true;
  IrV2Result res{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
  if (status != HEX_OK || !res.validate.ok || res.loss_flags != 0u || !res.text || !res.text_len) {
    std::fprintf(stderr, "cross-width FMOV failed: status=%d stage=%d loss=%u\n",
                 status, res.failed_stage, res.loss_flags);
    std::abort();
  }
  generated.write(res.text, res.text_len) << '\n';
}

// PR #10016 review threads 4838360536 / 4838360572: a narrow signed load
// used as an address keeps the decoded extension and register width. For
// *x0 == -1, `ldrsw x10,[x0]; ldr x0,[x10]` reads 0xffffffffffffffff and
// `ldrsb w10,[x0]` leaves 0x00000000ffffffff; the old lowering widened the
// C value through uint32_t / uint8_t and produced 0x00000000ffffffff / 0xff.
// Such addresses cannot be dereferenced in a test process, so the emitted
// widening chain is checked.
void check_text(const char* name, const uint32_t* words, uint32_t count, const char* want,
                const char* forbidden = nullptr) {
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = 0x1000u;
  in.name = name;
  in.name_len = std::strlen(name);
  IrV2Result res{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
  if (status != HEX_OK || !res.validate.ok || !res.text ||
      std::strstr(res.text, want) == nullptr ||
      (forbidden && std::strstr(res.text, forbidden) != nullptr)) {
    std::fprintf(stderr, "%s: status=%d, expected '%s' in:\n%s\n", name, status, want,
                 res.text ? res.text : "(none)");
    std::abort();
  }
}

void test_signed_load_address_bits() {
  const uint32_t ldrsw_x[] = {0xb980000au, 0xf9400140u, 0xd65f03c0u};  // ldrsw x10; ldr x0,[x10]
  // The load is read through a pointer of its own width and signedness, so a
  // cast to that type is omitted; the pointer type is checked instead.
  check_text("ldrsw_x_addr", ldrsw_x, 3u, "(int32_t* a1)", "uint32_t");
  check_text("ldrsw_x_addr", ldrsw_x, 3u, "*(uint64_t*)(uint64_t)*a1;");
  const uint32_t ldrsb_w[] = {0x39c0000au, 0xf9400140u, 0xd65f03c0u};  // ldrsb w10
  check_text("ldrsb_w_addr", ldrsb_w, 3u, "(int8_t* a1)", "uint8_t");
  check_text("ldrsb_w_addr", ldrsb_w, 3u, "*(uint64_t*)(uint64_t)(uint32_t)(int8_t)*a1;");
  const uint32_t ldrsb_x[] = {0x3980000au, 0xf9400140u, 0xd65f03c0u};  // ldrsb x10
  check_text("ldrsb_x_addr", ldrsb_x, 3u, "(int8_t* a1)", "uint8_t");
  check_text("ldrsb_x_addr", ldrsb_x, 3u, "*(uint64_t*)(uint64_t)(int8_t)*a1;");
  // rec(n, p): if (n) { r = *p; return rec(n - 1, <ldrsb w1,[x1]>) + r; } return n;
  const uint32_t rec[] = {
      0xb4000160u,  // cbz x0, ret
      0xa9be7bfdu, 0xf9000bf3u, 0x910003fdu,
      0xf9400033u,  // ldr x19, [x1]
      0x39c00021u,  // ldrsb w1, [x1]
      0xd1000400u,  // sub x0, x0, #1
      0x97fffff9u,  // bl rec
      0x8b130000u,  // add x0, x0, x19
      0xf9400bf3u, 0xa8c27bfdu, 0xd65f03c0u,
  };
  check_text("rec", rec, 12u, "rec(a1 - 1, (void*)(uint64_t)(uint32_t)(int32_t)*(int8_t*)a2)", "uint8_t");
  // PR #10016 regression (G-RECOMPILE corpus idx 4854 and 41 others after
  // 46d593e0d): a full-width `ldr x1, [x1, #8]` argument needs no widening;
  // it was emitted as `(void*)(uint64_t)(uint64_t)v7`.
  const uint32_t rec64[] = {
      0xb4000160u,  // cbz x0, ret
      0xa9be7bfdu, 0xf9000bf3u, 0x910003fdu,
      0xf9400033u,  // ldr x19, [x1]
      0xf9400421u,  // ldr x1, [x1, #8]
      0xd1000400u,  // sub x0, x0, #1
      0x97fffff9u,  // bl rec
      0x8b130000u,  // add x0, x0, x19
      0xf9400bf3u, 0xa8c27bfdu, 0xd65f03c0u,
  };
  check_text("rec", rec64, 12u, "rec(a1 - 1, (uint64_t*)a2[1])");
}
}  // namespace

int main() {
  test_signed_load_address_bits();
  const char* env_tmp = std::getenv("TMPDIR");
  std::string base_tmp = (env_tmp && env_tmp[0] != '\0') ? env_tmp : "/tmp";
  while (base_tmp.size() > 1u && base_tmp.back() == '/') base_tmp.pop_back();
  std::string tmp_tmpl = base_tmp + "/hex-pointer-sext-XXXXXX";
  if (!mkdtemp(tmp_tmpl.data())) return 1;
  const std::string root(tmp_tmpl);
  const std::string source = root + "/generated.c";
  const std::string binary = root + "/test";
  std::ofstream generated(source);
  if (!generated) return 1;
  emit(generated, "signed_byte_x", 0x93401c00u);
  emit(generated, "signed_half_x", 0x93403c00u);
  emit(generated, "signed_word_x", 0x93407c00u);
  emit(generated, "signed_byte_w", 0x13001c00u);
  emit(generated, "signed_half_w", 0x13003c00u);
  // REG-FUSED-NARROW-RETURN: loading a signed byte/half into W0 must
  // express the same 32-bit result as an unsigned load followed by SXTB/H.
  // A source declaration may still be narrower; do not shrink the ABI carrier.
  const uint32_t fused8[] = {0x39c00000u, 0xd65f03c0u};
  const uint32_t split8[] = {0x39400000u, 0x13001c00u, 0xd65f03c0u};
  const uint32_t fused16[] = {0x79c00000u, 0xd65f03c0u};
  const uint32_t split16[] = {0x79400000u, 0x13003c00u, 0xd65f03c0u};
  const uint32_t unsigned8[] = {0x39400000u, 0xd65f03c0u};
  emit_words(generated, "load_signed_byte", fused8, 2u);
  emit_words(generated, "load_then_sxtb", split8, 3u);
  emit_words(generated, "load_signed_half", fused16, 2u);
  emit_words(generated, "load_then_sxth", split16, 3u);
  emit_words(generated, "load_unsigned_byte", unsigned8, 2u);
  emit_words(generated, "raw_signed_byte", fused8, 2u, IrV2OutputIntent::Recompile);
  emit_words(generated, "raw_then_sxtb", split8, 3u, IrV2OutputIntent::Recompile);
  emit_words(generated, "raw_signed_half", fused16, 2u, IrV2OutputIntent::Recompile);
  emit_words(generated, "raw_then_sxth", split16, 3u, IrV2OutputIntent::Recompile);
  emit_words(generated, "declared_signed_byte", fused8, 2u, IrV2OutputIntent::Recompile, "int32_t");
  emit_words(generated, "declared_unsigned_byte", fused8, 2u, IrV2OutputIntent::Display, "uint32_t");
  emit_words(generated, "display_raw_byte", fused8, 2u, IrV2OutputIntent::Display, nullptr, true);
  emit_words(generated, "display_declared_byte", fused8, 2u, IrV2OutputIntent::Display, "int32_t", true);
  emit_cross_width_fmov(generated);
  emit_atomic_cases(generated);
  generated << R"C(
#include <stdio.h>
#include <string.h>

static int64_t expected(const void *p, unsigned bits) {
  const uint64_t modulus = UINT64_C(1) << bits;
  const uint64_t low = (uint64_t)(uintptr_t)p & (modulus - 1);
  return low < modulus / 2 ? (int64_t)low : -(int64_t)(modulus - low);
}

int main(void) {
  for (int32_t i = INT16_MIN; i <= INT16_MAX; ++i) {
    int16_t sh = (int16_t)i;
    uint16_t uh = (uint16_t)i;
    if ((int64_t)load_signed_half(&sh) != i || (int64_t)load_then_sxth(&uh) != i)
      return 12;
    if ((uint64_t)raw_signed_half(&sh) != (uint64_t)(uint32_t)i ||
        (uint64_t)raw_then_sxth(&uh) != (uint64_t)(uint32_t)i) return 14;
    if (i < INT8_MIN || i > INT8_MAX) continue;
    int8_t sb = (int8_t)i;
    uint8_t ub = (uint8_t)i;
    if ((int64_t)load_signed_byte(&sb) != i || (int64_t)load_then_sxtb(&ub) != i ||
        (uint32_t)load_unsigned_byte(&ub) != ub) return 13;
    if ((uint64_t)raw_signed_byte(&sb) != (uint64_t)(uint32_t)i ||
        (uint64_t)raw_then_sxtb(&ub) != (uint64_t)(uint32_t)i ||
        (int64_t)declared_signed_byte(&sb) != i ||
        (uint64_t)display_raw_byte(&sb) != (uint64_t)(uint32_t)i ||
        (int64_t)display_declared_byte(&sb) != i ||
        (uint64_t)declared_unsigned_byte(&sb) != (uint64_t)(uint32_t)i) return 15;
  }
  _Static_assert(_Generic(load_signed_byte((int8_t*)0), int32_t: 1, default: 0) &&
                 _Generic(load_signed_half((int16_t*)0), int32_t: 1, default: 0),
                 "Display hypothesizes a signed W result");
  _Static_assert(_Generic(raw_signed_byte((int8_t*)0), uint32_t: 1, default: 0) &&
                 _Generic(raw_signed_half((int16_t*)0), uint32_t: 1, default: 0) &&
                 _Generic(raw_then_sxtb((uint8_t*)0), uint32_t: 1, default: 0) &&
                 _Generic(raw_then_sxth((uint16_t*)0), uint32_t: 1, default: 0) &&
                 _Generic(display_raw_byte((int8_t*)0), uint32_t: 1, default: 0) &&
                 _Generic(display_declared_byte((int8_t*)0), int32_t: 1, default: 0) &&
                 _Generic(declared_signed_byte((int8_t*)0), int32_t: 1, default: 0) &&
                 _Generic(declared_unsigned_byte((int8_t*)0), uint32_t: 1, default: 0),
                 "Recompile preserves the raw W carrier unless explicitly typed");
  const uintptr_t high = (uintptr_t)UINT64_C(0x0000123400000000);
  for (unsigned bits = 8; bits <= 32; bits *= 2) {
    const uint64_t sign = UINT64_C(1) << (bits - 1);
    const uint64_t low[] = {0, sign - 1, sign, sign + 1, 2 * sign - 1};
    for (unsigned i = 0; i < sizeof(low) / sizeof(low[0]); ++i) {
      uint64_t *p = (uint64_t *)(high | (uintptr_t)low[i]);
      const int64_t want = expected(p, bits);
      const uint64_t x = bits == 8 ? signed_byte_x(p, 0, 0)
                         : bits == 16 ? signed_half_x(p, 0, 0) : signed_word_x(p, 0, 0);
      if (x != (uint64_t)want) return 1;
      if (bits < 32) {
        const uint32_t w = bits == 8 ? signed_byte_w(p, 0, 0) : signed_half_w(p, 0, 0);
        if (w != (uint32_t)want) return 2;
      }
    }
  }
  uint64_t slots[2] = {0, UINT64_C(0x0123456789abcdef)};
  const uint64_t written = UINT64_C(0xfedcba9876543210);
  if (signed_word_x(slots, 1, written) != (uint64_t)expected(slots, 32) ||
      slots[0] != written || slots[1] != UINT64_C(0x0123456789abcdef)) return 3;
  const uint64_t patterns[] = {
      UINT64_C(0x3ff0000000000000), UINT64_C(0x3ff000003f800000),
      UINT64_C(0x4000000080000000), UINT64_C(0x0123456789abcdef)
  };
  for (unsigned i = 0; i < sizeof(patterns) / sizeof(patterns[0]); ++i) {
    double input;
    memcpy(&input, &patterns[i], sizeof(input));
    for (unsigned branch = 0; branch <= 1; ++branch) {
      uint64_t dst[2] = {UINT64_MAX, UINT64_MAX};
      mixed_cross_width_fmov_q_phi((void*)&input, (void*)dst, branch);
      const uint64_t want0 = branch ? UINT64_C(0x5555555555555555)
                                    : (uint64_t)(uint32_t)patterns[i];
      const uint64_t want1 = branch ? UINT64_C(0x5555555555555555) : 0;
      if (dst[0] != want0 || dst[1] != want1) return 4;
    }
  }
  for (int i = INT8_MIN; i <= INT8_MAX; ++i) {
    int8_t value = (int8_t)i;
    const uint32_t word = (uint32_t)i;
    const uint64_t wide = (uint64_t)(int64_t)i;
    atomic_word_address(&value, 0, 0, 0, 0);
    if (observed_atomic_address != (uint64_t)word) return 5;
    atomic_wide_address(&value, 0, 0, 0, 0);
    if (observed_atomic_address != wide) return 6;
    atomic_word_add(&value, 0, 0, 0, 0);
    if (observed_atomic_address != (uint32_t)(word + 1u)) return 7;
    atomic_word_sub(&value, 0, 0, 0, 0);
    if (observed_atomic_address != (uint32_t)(word - 1u)) return 8;
    atomic_wide_add_word(&value, 0, 0, 0, 0);
    if (observed_atomic_address != (uint64_t)word + 1u) return 9;
    atomic_wide_add_wide(&value, 0, 0, 0, 0);
    if (observed_atomic_address != wide + 1u) return 10;
  }
  puts("atomic addresses: 1536 direct/add/sub results match ARM64 register widths");
  puts("pointer SEXT: 25 signed low-bit boundaries and aligned store pass");
  puts("cross-width FMOV: both Q-store PHI edges preserve exact bits");
  return 0;
}
)C";
  generated.close();
  if (!generated) return 1;
  const std::string build = "cc -std=c11 -O2 -Werror=pointer-to-int-cast -Werror=int-to-pointer-cast -Werror=int-conversion "
                            "-fsanitize=undefined -fno-sanitize-recover=undefined " + source +
                            " -o " + binary;
  if (std::system(build.c_str()) != 0 || std::system(binary.c_str()) != 0) return 1;
  unlink(binary.c_str());
  unlink(source.c_str());
  rmdir(root.c_str());
  return 0;
}
