#include <cassert>
#include <cstdio>
#include <initializer_list>
#include <string>

#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "engine_runtime.hpp"

namespace {
using namespace hex::decompiler::ir;
constexpr uint32_t kReturn = 0xd65f03c0u;
constexpr uint32_t kMov = 0xd2800020u;  // mov x0, #1
alignas(16) unsigned char emit_buffer[1024 * 1024];
alignas(16) unsigned char scratch_buffer[1536 * 1024];

void check_partial(std::initializer_list<uint32_t> words, const char* encoding) {
  hex::Arena emit, scratch;
  emit.init_fixed(emit_buffer, sizeof(emit_buffer));
  scratch.init_fixed(scratch_buffer, sizeof(scratch_buffer));
  IrV2Inputs input{};
  input.words = words.begin();
  input.word_count = static_cast<uint32_t>(words.size());
  input.base_addr = 0x1000u;
  IrV2Result shown{};
  assert(decompile_arm64_ir_v2(emit, scratch, input, &shown) == HEX_OK);  // Display: marked loss
  assert((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  assert(std::string(shown.text, shown.text_len).find("/* unresolved: __hex_pac") != std::string::npos);
  emit.init_fixed(emit_buffer, sizeof(emit_buffer));
  scratch.init_fixed(scratch_buffer, sizeof(scratch_buffer));
  input.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result result{};
  assert(decompile_arm64_ir_v2(emit, scratch, input, &result) == HEX_ERR_UNSUPPORTED);
  assert(result.failed_stage == IRV2_VALIDATE);
  assert((result.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  assert(result.text && result.text_len > 0u);
  const std::string rejected(result.text, result.text_len);
  assert(rejected.find("__hex_pac_op") != std::string::npos);
  if (rejected.find(encoding) == std::string::npos) std::fprintf(stderr, "missing %s in %s\n", encoding, rejected.c_str());
  assert(rejected.find(encoding) != std::string::npos);
  assert(hex_engine_decompile_arm64(input.words, input.word_count, input.base_addr,
                                    nullptr, 0u, HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
  assert(hex_engine_decompile_get_text_len() == 0u);
}
}  // namespace

int main() {
  assert(hex_engine_init() == HEX_OK);
  check_partial({0xd503233fu, 0xd50323bfu, kMov, kReturn}, "0xD50323BF");  // PACIASP/AUTIASP
  check_partial({kMov, 0xd65f0bffu}, "0xD65F0BFF");  // RETAA
  check_partial({kMov, 0xd65f0fffu}, "0xD65F0FFF");  // RETAB
  check_partial({0xd50320ffu, kMov, kReturn}, "0xD50320FF");  // XPACLRI
  check_partial({0xdac143e0u, kReturn}, "0xDAC143E0");  // XPACI x0
  check_partial({0xdac10020u, 0xdac11020u, kReturn}, "0xDAC11020");  // PACIA/AUTIA x0,x1
  check_partial({0xd503211fu, kMov, kReturn}, "0xD503211F");  // PACIA1716
  check_partial({0xd503239fu, kMov, kReturn}, "0xD503239F");  // AUTIAZ
  check_partial({0xdac123e0u, kReturn}, "0xDAC123E0");  // PACIZA x0
  check_partial({0x9ac23020u, kReturn}, "0x9AC23020");  // PACGA x0,x1,x2

  DecInsn d{};
  assert(decode_arm64_word(0xd61f0c3fu, 0x1000u, 0x1000u, 1u, &d));  // BRABZ x1
  assert(d.kind == DEC_PAC && d.subop == PAC_BRABZ && d.rn == 1u);
  const uint32_t ordinary[] = {0xd503201fu, kMov, kReturn};  // NOP remains a real NOP.
  assert(hex_engine_decompile_arm64(ordinary, 3u, 0x1000u, nullptr, 0u,
                                    HEX_EMIT_FLAG_NONE) == HEX_OK);
  std::puts("[PASS] test_arm64_pac_partial_native");
}
