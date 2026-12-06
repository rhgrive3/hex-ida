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

void emit(std::ostream& generated, const char* name, uint32_t extend) {
  // cbz x1, +8; str x2, [x0]; sxtb/sxth/sxtw; ret.
  // The store establishes that x0 is a pointer, but the not-taken store
  // permits exercising low-bit patterns without dereferencing that pointer.
  const uint32_t words[] = {0xb4000041u, 0xf9000002u, extend, 0xd65f03c0u};
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = 4u;
  in.base_addr = 0x1000u;
  in.name = name;
  in.name_len = std::strlen(name);
  in.emit_stdint_header = true;
  IrV2Result res{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
  if (status != HEX_OK || !res.validate.ok || res.loss_flags || !res.text || !res.text_len) {
    std::fprintf(stderr, "%s did not decompile faithfully: status=%d stage=%d loss=%u\n",
                 name, status, res.failed_stage, res.loss_flags);
    std::abort();
  }
  generated.write(res.text, res.text_len) << '\n';
}
}  // namespace

int main() {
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
  generated << R"C(
#include <stdio.h>

static int64_t expected(const void *p, unsigned bits) {
  const uint64_t modulus = UINT64_C(1) << bits;
  const uint64_t low = (uint64_t)(uintptr_t)p & (modulus - 1);
  return low < modulus / 2 ? (int64_t)low : -(int64_t)(modulus - low);
}

int main(void) {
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
  puts("pointer SEXT: 25 signed low-bit boundaries and aligned store pass");
  return 0;
}
)C";
  generated.close();
  if (!generated) return 1;
  const std::string build = "cc -std=c11 -O2 -Werror=pointer-to-int-cast -Werror=int-conversion "
                            "-fsanitize=undefined -fno-sanitize-recover=undefined " + source +
                            " -o " + binary;
  if (std::system(build.c_str()) != 0 || std::system(binary.c_str()) != 0) return 1;
  unlink(binary.c_str());
  unlink(source.c_str());
  rmdir(root.c_str());
  return 0;
}
