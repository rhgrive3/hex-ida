#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "decompiler/ir/arm64_decode.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;

namespace {
constexpr uint64_t kBase = 0x1000ULL;
alignas(64) uint8_t scratch[8u * 1024u * 1024u];
alignas(64) uint8_t output[4u * 1024u * 1024u];
constexpr uint32_t ret = 0xD65F03C0u;

std::string emit(const uint32_t* words, uint32_t n, const char* name, bool exclusive) {
  hex::Arena out_arena, scratch_arena;
  out_arena.init_fixed(output, sizeof(output));
  scratch_arena.init_fixed(scratch, sizeof(scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = n;
  in.base_addr = kBase;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  if (exclusive) {
    // Display publishes the same access as a named helper with the loss flag.
    IrV2Result shown{};
    assert(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &shown) == HEX_OK);
    assert(shown.validate.unhandled_op_count != 0u);
    assert((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
    const std::string text(shown.text, shown.text_len);
    assert(text.find("/* unresolved: __hex_ldxr/stxr/clrex") != text.npos);
    out_arena.init_fixed(output, sizeof(output));
    scratch_arena.init_fixed(scratch, sizeof(scratch));
    in.output_intent = IrV2OutputIntent::Recompile;
  }
  IrV2Result out{};
  const HexStatus status = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out);
  assert(status == (exclusive ? HEX_ERR_UNSUPPORTED : HEX_OK));
  assert(out.validate.ok != exclusive);
  if (exclusive) {
    assert(out.failed_stage == IRV2_VALIDATE);
    assert(out.validate.unhandled_op_count != 0u);
    assert((out.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  } else {
    assert(out.loss_flags == HEX_DECOMP_LOSS_NONE);
  }
  assert(out.text && out.text_len > 0u);
  return {out.text, out.text_len};
}

SsaFunction build(const uint32_t* words, uint32_t n) {
  hex::Arena arena;
  arena.init_fixed(scratch, sizeof(scratch));
  SsaFunction out{};
  assert(build_arm64_ssa(arena, words, n, kBase, nullptr, &out) == HEX_OK);
  return out;
}

void check_pair(uint32_t opcode, uint32_t eor, uint8_t subop, uint8_t bytes) {
  const uint32_t words[] = {opcode, eor, ret};
  const SsaFunction fn = build(words, 3u);
  uint32_t first = kNoVal, second = kNoVal;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const auto& at = fn.insts[i];
    if (at.op != OP_ATOMIC_LOAD || at.dead) continue;
    assert(at.mem_bytes == bytes && at.width == bytes * 8u);
    assert(at.subop == subop);
    assert(((at.mem_flags & IR_MEM_ACQUIRE) != 0u) == (subop == ATOMIC_LDAXP));
    if (at.imm == 0u) {
      assert(first == kNoVal);
      first = i;
      assert(at.mem_token == fn.entry_mem_token);
    } else {
      assert(second == kNoVal && first != kNoVal);
      second = i;
      assert(at.imm == bytes);
      assert(at.src0 == fn.insts[first].src0 && at.src1 == first && at.mem_token == first);
    }
  }
  assert(first != kNoVal && second != kNoVal);
  const auto c = emit(words, 3u, "xor_pair", true);
  assert(c.find("__hex_exclusive_pair_load(") != c.npos);
  assert(c.find("__hex_exclusive_pair_second(") != c.npos);
  assert(c.find(bytes == 8u ? "+ 8" : "+ 4") != c.npos);
  assert(c.find(" ^ ") != c.npos);
}

void check_status(uint32_t opcode, uint8_t subop, bool pair) {
  const uint32_t words[] = {opcode, ret};
  const SsaFunction fn = build(words, 2u);
  uint32_t write = kNoVal;
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const auto& at = fn.insts[i];
    if (at.op != OP_ATOMIC_STORE || at.dead) continue;
    assert(write == kNoVal);
    write = i;
    assert(at.subop == subop && at.mem_bytes == 8u && at.width == 32u);
    assert(at.reg_class == REG_CLASS_GP);
    assert(((at.mem_flags & IR_MEM_RELEASE) != 0u) == (subop == ATOMIC_STLXP));
    assert((at.src2 != kNoVal) == pair);
  }
  assert(write != kNoVal && fn.terms[0].val == write);
  const auto c = emit(words, 2u, "write_exclusive", true);
  const char* helper = pair ? "__hex_exclusive_pair_store(" : "__hex_exclusive_store(";
  const auto at = c.find(helper);
  assert(at != c.npos && c.find(helper, at + 1u) == c.npos);
  assert(c.find("uint32_t write_exclusive(") != c.npos);
}
}  // namespace

int main(int argc, char** argv) {
  const uint32_t acquire[] = {0xC8DFFC40u, ret};  // ldar x0, [x2]; ret
  const uint32_t release[] = {0xC89FFC20u, ret};  // stlr x0, [x1]; ret
  const std::string load = emit(acquire, 2u, "load_acquire", false);
  const std::string store = emit(release, 2u, "store_release", false);
  assert(load.find("__atomic_load_n(") != load.npos && load.find("__ATOMIC_SEQ_CST") != load.npos);
  assert(store.find("__atomic_store_n(") != store.npos && store.find("__ATOMIC_SEQ_CST") != store.npos);
  if (argc == 2 && std::strcmp(argv[1], "--emit-ordered-c") == 0) {
    std::printf("#include <stdint.h>\n%s\n%s\n", load.c_str(), store.c_str());
    return 0;
  }

  const uint32_t discarded[] = {0x08DFFC3Fu, ret};  // ldarb wzr, [x1]; ret
  const std::string discard = emit(discarded, 2u, "discard_acquire", false);
  assert(discard.find("__atomic_load_n(") != discard.npos && discard.find("__ATOMIC_RELAXED") != discard.npos);
  assert(discard.find("uint8_t*") != discard.npos || discard.find("uint8_t *") != discard.npos);

  // Assembled from architectural AArch64 mnemonics, not hex-ida's encoder.
  check_pair(0xC87F8440u, 0xCA010000u, ATOMIC_LDAXP, 8u);  // ldaxp x0,x1,[x2]; eor x0,x0,x1
  check_pair(0x887F0041u, 0x4A010000u, ATOMIC_LDXP, 4u);   // ldxp w1,w0,[x2]; eor w0,w0,w1
  check_status(0xC8007C41u, ATOMIC_STXR, false);           // stxr w0,x1,[x2]
  check_status(0xC8208861u, ATOMIC_STLXP, true);            // stlxp w0,x1,x2,[x3]
  std::puts("test_arm64_atomic_semantics_native: ALL PASS");
}
