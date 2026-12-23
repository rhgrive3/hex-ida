#include <cassert>
#include <cstdint>
#include <cstdio>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;
namespace {
constexpr uint32_t ret = 0xd65f03c0u;
constexpr uint32_t ldxr = 0xc85f7c23u;     // ldxr x3,[x1]
constexpr uint32_t stxr = 0xc8007c22u;     // stxr w0,x2,[x1]
constexpr uint32_t clrex = 0xd5033f5fu;
alignas(64) uint8_t scratch[8 * 1024 * 1024];
alignas(64) uint8_t out_buf[4 * 1024 * 1024];

template <size_t N>
SsaFunction build(const uint32_t (&words)[N]) {
  hex::Arena a;
  a.init_fixed(scratch, sizeof(scratch));
  SsaFunction fn{};
  assert(build_and_optimize_arm64_ssa(a, words, N, 0x1000u, nullptr, &fn) == HEX_OK);
  return fn;
}

uint32_t at(const SsaFunction& fn, uint32_t offset, IrOp op, uint64_t imm = UINT64_MAX) {
  for (uint32_t i = 0u; i < fn.num_insts; ++i) {
    const auto& v = fn.insts[i];
    if (!v.dead && v.pc == 0x1000u + offset && v.op == op &&
        (imm == UINT64_MAX || imm == v.imm)) return i;
  }
  assert(false && "expected live instruction");
  return kNoVal;
}

template <size_t N>
std::string diagnostic(const uint32_t (&words)[N]) {
  hex::Arena a, b;
  a.init_fixed(out_buf, sizeof(out_buf));
  b.init_fixed(scratch, sizeof(scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = 0x1000u;
  IrV2Result shown{};
  assert(decompile_arm64_ir_v2(a, b, in, &shown) == HEX_OK);  // Display: marked loss
  assert((shown.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  assert(std::string(shown.text, shown.text_len).find("/* unresolved: ") != std::string::npos);
  a.init_fixed(out_buf, sizeof(out_buf));
  b.init_fixed(scratch, sizeof(scratch));
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result out{};
  assert(decompile_arm64_ir_v2(a, b, in, &out) == HEX_ERR_UNSUPPORTED);
  assert(out.failed_stage == IRV2_VALIDATE && !out.validate.ok);
  assert((out.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u);
  assert(out.text && out.text_len != 0u);
  return {out.text, out.text_len};
}
}  // namespace

int main() {
  {
    // A single acquired 16-byte transaction supplies both lane values.
    // The matching pair-store is only a candidate, not known to succeed.
    const uint32_t words[] = {0xc87f9023u, 0xca040062u, 0xc8209422u, ret};
    const auto fn = build(words);
    const uint32_t ld = at(fn, 0u, OP_ATOMIC_LOAD, 0u);
    const uint32_t hi = at(fn, 0u, OP_ATOMIC_LOAD, 8u);
    const uint32_t st = at(fn, 8u, OP_ATOMIC_STORE);
    assert(fn.insts[hi].src1 == ld && fn.insts[hi].src0 == fn.insts[ld].src0);
    assert(fn.insts[hi].mem_token == ld && fn.insts[st].mem_token == ld);
    assert(fn.insts[st].imm == ld && fn.insts[st].src0 == fn.insts[ld].src0);
    assert(fn.insts[st].src2 != kNoVal && fn.insts[st].mem_bytes == 8u);
    assert(fn.insts[st].width == 32u && fn.terms[0].val == st);
    const auto c = diagnostic(words);
    assert(c.find("__hex_exclusive_pair_load(") != c.npos);
    assert(c.find("__hex_exclusive_pair_second(") != c.npos);
    assert(c.find("+ 8") != c.npos);
    assert(c.find("__hex_exclusive_pair_store(") != c.npos);
  }
  {
    const uint32_t words[] = {ldxr, 0xd503335fu, stxr, ret};  // CLREX #3
    const auto fn = build(words);
    const uint32_t ld = at(fn, 0u, OP_ATOMIC_LOAD);
    const uint32_t x = at(fn, 4u, OP_EXCLUSIVE_CLEAR, 3u);
    const uint32_t st = at(fn, 8u, OP_ATOMIC_STORE);
    assert(fn.insts[x].mem_token == ld && fn.insts[st].mem_token == x);
    assert(fn.insts[st].imm == x);
    assert(fn.insts[st].width == 32u && fn.insts[st].mem_bytes == 8u);
    const auto c = diagnostic(words);
    assert(c.find("__hex_clrex(3, ") != c.npos);
    assert(c.find("__hex_exclusive_store_cleared(") != c.npos);
  }
  {
    // CBZ selects a load-exclusive or clear, then joins at a common STXR.
    const uint32_t words[] = {0xb4000060u, ldxr, 0x14000002u, clrex, stxr, ret};
    const auto fn = build(words);
    const uint32_t ld = at(fn, 4u, OP_ATOMIC_LOAD);
    const uint32_t x = at(fn, 12u, OP_EXCLUSIVE_CLEAR);
    const uint32_t st = at(fn, 16u, OP_ATOMIC_STORE);
    const auto& phi = fn.insts[fn.insts[st].imm];
    assert(phi.op == OP_PHI && phi.slot == kSlotExclusiveMonitor && phi.phi_cnt == 2u);
    assert(fn.insts[st].mem_token != fn.insts[st].imm);
    const uint32_t a = fn.phi_args[phi.phi_off].val, b = fn.phi_args[phi.phi_off + 1u].val;
    assert((a == ld && b == x) || (a == x && b == ld));
    assert(diagnostic(words).find("__hex_exclusive_store(") != std::string::npos);
  }
  {
    // Both an intervening STXR and a direct call replace old provenance.
    const uint32_t stores[] = {clrex, 0xc8037c44u, stxr, ret};
    const auto a = build(stores);
    const uint32_t s0 = at(a, 4u, OP_ATOMIC_STORE), s1 = at(a, 8u, OP_ATOMIC_STORE);
    assert(a.insts[s1].imm == s0);
    const uint32_t call[] = {ldxr, 0x94000040u, stxr, ret};
    const auto b = build(call);
    const uint32_t callee = at(b, 4u, OP_CALL), st = at(b, 8u, OP_ATOMIC_STORE);
    assert(b.insts[st].imm == callee);
  }
  {
    // LDXR x3,[x1]; STR x2,[x4]; STXR w3,w4,[x2]; STXR w0,x2,[x1].
    // The ordinary store advances memory without proving a monitor clear.
    // The first STXR may mismatch both the address and access size, so the
    // second must not claim failure solely because another STXR preceded it.
    const uint32_t words[] = {ldxr, 0xf9000082u, 0x88037c44u, stxr, ret};
    const auto fn = build(words);
    const uint32_t acquire = at(fn, 0u, OP_ATOMIC_LOAD);
    const uint32_t ordinary = at(fn, 4u, OP_MEM_STORE);
    const uint32_t s0 = at(fn, 8u, OP_ATOMIC_STORE), s1 = at(fn, 12u, OP_ATOMIC_STORE);
    assert(fn.insts[s0].imm == acquire && fn.insts[s0].mem_token == ordinary);
    assert(fn.insts[s0].src0 != fn.insts[acquire].src0 && fn.insts[s0].mem_bytes == 4u);
    assert(fn.insts[s1].imm == s0 && fn.insts[s1].src0 == fn.insts[acquire].src0);
    assert(fn.insts[s1].mem_bytes == 8u && fn.insts[s1].width == 32u);
    const auto c = diagnostic(words);
    const auto first = c.find("__hex_exclusive_store(");
    assert(first != c.npos && c.find("__hex_exclusive_store(", first + 1u) != c.npos);
    assert(c.find("__hex_exclusive_store_cleared(") == c.npos);
  }
  {
    // No monitor-specific state in unrelated functions; CLREX alone is a live
    // effect and must not reach the public C result as a successful empty body.
    const uint32_t simple[] = {0xd503201fu, ret};
    assert(build(simple).num_slots == kSlotExclusiveMonitor);
    const uint32_t clear[] = {clrex, ret};
    assert(diagnostic(clear).find("__hex_clrex(") != std::string::npos);
  }
  std::puts("test_arm64_atomic_monitor_native: ALL PASS");
}
