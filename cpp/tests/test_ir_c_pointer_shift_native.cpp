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

std::string shell_quote(const std::string& path) {
  std::string quoted = "'";
  for (char c : path) {
    if (c == '\'') quoted += "'\\''";
    else quoted += c;
  }
  return quoted + "'";
}

void emit(std::ostream& generated, const char* name, uint32_t shift) {
  // cbz x1, +8; str x2, [x0]; lsr/asr w0, w0, #4|w3; ret.
  // The store establishes that x0 is a pointer, but the not-taken store
  // permits exercising low-bit patterns without dereferencing that pointer.
  const uint32_t words[] = {0xb4000041u, 0xf9000002u, shift, 0xd65f03c0u};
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

void emit_words(std::ostream& generated, const char* name, const uint32_t* words, uint32_t count) {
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

// Regression PR #10014 review (ir_ssa_types.cpp:812/822, ir_c_backend.cpp:2382):
// x0 is a store address (PTR) and is also read by a 32-bit LSR/ASR. The shift
// operand must become the 64-bit register bits before the W-width cast; a
// direct (uint32_t)p / (int32_t)p is rejected by -Werror=pointer-to-int-cast.
// Expected for p=0x0000123480000010: lsr #4 -> 0x08000001, asr #4 -> 0xf8000001.
int main() {
  const char* env_tmp = std::getenv("TMPDIR");
  std::string base_tmp = (env_tmp && env_tmp[0] != '\0') ? env_tmp : "/tmp";
  while (base_tmp.size() > 1u && base_tmp.back() == '/') base_tmp.pop_back();
  std::string tmp_tmpl = base_tmp + "/hex-pointer-shift-XXXXXX";
  if (!mkdtemp(tmp_tmpl.data())) return 1;
  const std::string root(tmp_tmpl);
  const std::string source = root + "/generated.c";
  const std::string binary = root + "/test";
  std::ofstream generated(source);
  if (!generated) return 1;
  emit(generated, "lsr_imm_w", 0x53047c00u);
  emit(generated, "asr_imm_w", 0x13047c00u);
  emit(generated, "lsr_reg_w", 0x1ac32400u);
  emit(generated, "asr_reg_w", 0x1ac32800u);
  emit(generated, "ror_imm_w", 0x13801000u);
  emit(generated, "ror_zero_w", 0x13800000u);
  emit(generated, "extr_hi_w", 0x13821000u);
  emit(generated, "extr_lo_w", 0x13801040u);
  emit(generated, "extr_zero_w", 0x13800040u);
  emit(generated, "mvn_w", 0x2a2003e0u);
  {
    const uint32_t ldrsb_ror_x_words[] = {0x39c00000u, 0x93c01000u, 0xd65f03c0u};
    emit_words(generated, "ldrsb_ror_x", ldrsb_ror_x_words, 3u);
    const uint32_t ldrsb_extr_x_words[] = {0x39c00000u, 0x93c11000u, 0xd65f03c0u};
    emit_words(generated, "ldrsb_extr_x", ldrsb_extr_x_words, 3u);
  }
  generated << R"C(
#include <stdio.h>

int main(void) {
  const uint64_t lows[] = {0, 0x10, 0x7fffffff, 0x80000010, 0xffffffff};
  for (unsigned i = 0; i < sizeof(lows) / sizeof(lows[0]); ++i) {
    uint64_t *p = (uint64_t *)(uintptr_t)(UINT64_C(0x0000123400000000) | lows[i]);
    const uint32_t w = (uint32_t)lows[i];
    for (unsigned s = 0; s < 40; ++s) {
      const unsigned m = s & 31u;
      if ((uint32_t)lsr_reg_w(p, 0, 0, s) != (w >> m)) return 1;
      if ((uint32_t)asr_reg_w(p, 0, 0, s) != (uint32_t)((int32_t)w >> m)) return 2;
    }
    if ((uint32_t)lsr_imm_w(p, 0, 0) != (w >> 4)) return 3;
    if ((uint32_t)asr_imm_w(p, 0, 0) != (uint32_t)((int32_t)w >> 4)) return 4;
    const uint32_t other = UINT32_C(0x89abcdef);
    if ((uint32_t)ror_imm_w(p, 0, 0) != ((w >> 4) | (w << 28))) return 5;
    if ((uint32_t)ror_zero_w(p, 0, 0) != w) return 6;
    if ((uint32_t)extr_hi_w(p, 0, other) != ((other >> 4) | (w << 28))) return 7;
    if ((uint32_t)extr_lo_w(p, 0, other) != ((w >> 4) | (other << 28))) return 8;
    if ((uint32_t)extr_zero_w(p, 0, other) != w) return 9;
    if ((uint32_t)mvn_w(p, 0, 0) != ~w) return 10;
  }
  {
    int8_t neg = -1;
    if ((uint64_t)ldrsb_ror_x(&neg) != UINT64_C(0xf00000000fffffff)) return 11;
    if ((uint64_t)ldrsb_extr_x(&neg, UINT64_C(0x1122334455667788)) != UINT64_C(0xf112233445566778)) return 12;
  }
  puts("pointer shift: W LSR/ASR of a shared address carrier pass");
  return 0;
}
)C";
  generated.close();
  if (!generated) return 1;
  const std::string build = "cc -std=c11 -O2 -Werror=pointer-to-int-cast -Werror=int-conversion "
                            "-Werror=implicit-function-declaration "
                            "-fsanitize=undefined -fno-sanitize-recover=undefined " + shell_quote(source) +
                            " -o " + shell_quote(binary);
  if (std::system(build.c_str()) != 0 || std::system(shell_quote(binary).c_str()) != 0) return 1;
  unlink(binary.c_str());
  unlink(source.c_str());
  rmdir(root.c_str());
  return 0;
}
