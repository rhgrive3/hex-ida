// Functions above 32 KB: whole output, bounded memory, linear work, and two
// value forms that only large real functions had shown.
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

#define CHECK(c) do { if (!(c)) { std::fprintf(stderr, "line %d: %s\n%.4000s\n", __LINE__, #c, last.c_str()); std::abort(); } } while (0)

namespace {
constexpr uint32_t kRet = 0xd65f03c0u;
// One WASM engine may use 80 MiB. These arenas are what is left for the C.
alignas(64) uint8_t g_out[4u * 1024u * 1024u];
alignas(64) uint8_t g_scratch[64u * 1024u * 1024u];
std::string last;

IrV2Result run(const std::vector<uint32_t>& words, size_t scratch = sizeof(g_scratch)) {
  hex::Arena a, b;
  a.init_fixed(g_out, sizeof(g_out));
  b.init_fixed(g_scratch, scratch);
  IrV2Inputs in{};
  in.words = words.data();
  in.word_count = static_cast<uint32_t>(words.size());
  in.base_addr = 0x1000u;
  in.name = "f";
  in.name_len = 1u;
  in.output_intent = IrV2OutputIntent::Display;
  IrV2Result r{};
  (void)decompile_arm64_ir_v2(a, b, in, &r);
  last = r.text ? std::string(r.text, r.text_len) : std::string();
  return r;
}

size_t count(const std::string& needle) {
  size_t n = 0u;
  for (size_t p = last.find(needle); p != std::string::npos; p = last.find(needle, p + needle.size())) ++n;
  return n;
}

// n groups of: ldr w8,[x0,#4*(i%1024)]; cbz w8,+12; add w8,w8,#(i%4096); str w8,[x0,...]
std::vector<uint32_t> branchy(uint32_t groups) {
  std::vector<uint32_t> w;
  for (uint32_t i = 0u; i < groups; ++i) {
    const uint32_t slot = (i % 1024u) << 10u;
    w.push_back(0xb9400008u | slot);
    w.push_back(0x34000068u);
    w.push_back(0x11000108u | ((1u + i % 4000u) << 10u));
    w.push_back(0xb9000008u | slot);
  }
  w.push_back(0x52800540u);  // mov w0,#42
  w.push_back(kRet);
  return w;
}
}  // namespace

int main() {
  // REG-LARGE-FUNCTION-LINEAR: 16,002 words used to be refused (limit 8,192).
  // Every store and the final return must be present, and nothing is lost.
  {
    const IrV2Result r = run(branchy(4000u));
    CHECK(r.status == HEX_OK && r.failed_stage == IRV2_OK && r.validate.ok);
    CHECK(r.loss_flags == HEX_DECOMP_LOSS_NONE);
    CHECK(count("if (") == 4000u);
    CHECK(count(" = ") >= 4000u && last.find("return 42;") != std::string::npos);
  }
  // REG-LARGE-FUNCTION-MEMORY: 8,002 words must not reserve ten IR
  // instructions per word: the old layout needed 34 MiB, this one 20 MiB.
  {
    const IrV2Result r = run(branchy(2000u), 24u * 1024u * 1024u);
    CHECK(r.status == HEX_OK && count("if (") == 2000u);
  }
  // Above 8,192 words the first reservation is four IR instructions per word.
  // LDP X8,X9,[X10],#16 needs more: the second, larger reservation must run,
  // and an overflow must never reach the text as a shorter function.
  {
    std::vector<uint32_t> w;
    for (uint32_t i = 0u; i < 400u; ++i) {
      w.push_back(0x9100000au | (i << 10u));  // add x10,x0,#i
      w.push_back(0x9100002bu | (i << 10u));  // add x11,x1,#i
      for (uint32_t k = 0u; k < 10u; ++k) {
        w.push_back(0xa8c12548u);  // ldp x8,x9,[x10],#16
        w.push_back(0xa8812568u);  // stp x8,x9,[x11],#16
      }
      w.push_back(0x34000028u);  // cbz w8,+4
    }
    w.push_back(0xf900004au);  // str x10,[x2]
    w.push_back(kRet);
    const IrV2Result r = run(w);
    CHECK(w.size() > 8192u && r.status == HEX_OK && r.validate.ok);
    // The last pair: x0 + 399 + 9 * 16 and the word 8 bytes later.
    CHECK(last.find("a1 + 0x21F, 8)") != std::string::npos && last.find("a1 + 0x227, 8)") != std::string::npos);
    // #10308: every pair snapshots both inputs before writing. Check all
    // 8,000 stores, and reject the shortest but undefined scalar copy
    // when input and output overlap at different byte addresses.
    CHECK(count("__builtin_memmove((uint8_t*)a2 + ") + count("__builtin_memmove(a2, ") == 4000u);
    CHECK(count("__builtin_memcpy((uint8_t*)a2 + ") == 4000u);
    CHECK(count("__builtin_memmove(&v") == 4000u);
    CHECK(last.find(" = *(__hex_alias_u64*)") == std::string::npos);
  }
  // The limit itself stays closed.
  CHECK(run(std::vector<uint32_t>(kMaxSsaWords + 1u, 0xd503201fu)).status == HEX_ERR_RESOURCE_LIMIT);

  // REG-DISPLAY-POST-CALL-LR: compilers use X30 as a scratch register.
  // stp x29,x30,[sp,#-16]!; cbz x0,+12; bl g; b +8; mov x30,x1; str x30,[x2];
  // ldp x29,x30,[sp],#16; ret. The value after BL is unknown, not X1.
  {
    const IrV2Result r = run({0xa9bf7bfdu, 0xb4000060u, 0x94000040u, 0x14000002u, 0xaa0103feu,
                              0xf900005eu, 0xa8c17bfdu, kRet});
    CHECK(r.status == HEX_OK && r.validate.ok);
    CHECK((r.loss_flags & HEX_DECOMP_LOSS_POST_CALL_VALUE) != 0u);
    CHECK(last.find("__hex_unknown_post_call_x(0x1008, 30)") != std::string::npos);
  }
  // REG-GUESSED-Q-JOIN: add v0.2s,v0.2s,v1.2s; cbz w0,+8; fadd s0,s1,s2; bl g.
  // Both arms clear the rest of V0, so all 128 bits are known at the call.
  {
    const IrV2Result r = run({0xa9bf7bfdu, 0x0ea18400u, 0x34000040u, 0x1e222820u, 0x94000040u,
                              0xa8c17bfdu, kRet});
    CHECK(r.status == HEX_OK && r.validate.ok);
    CHECK((r.loss_flags & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    CHECK(last.find("hex_vec128_t") != std::string::npos && last.find(" + ") != std::string::npos);
  }
  std::puts("large function: ok");
  return 0;
}
