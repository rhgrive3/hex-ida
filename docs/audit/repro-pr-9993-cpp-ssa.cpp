// Isolated batch checks for #9993: compile via repro-pr-9993-cpp-ssa.sh.
// PHASE 0 is the historical base, 1 is that batch's ir_ssa.cpp, 2 is live.
#include <bit>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <initializer_list>
#include <vector>
#include "decompiler/ir/ir_ssa.hpp"

using namespace hex::decompiler::ir;
alignas(16) static unsigned char storage[8u << 20];
static constexpr uint32_t ret = 0xD65F03C0u;

static HexStatus build(SsaFunction& fn, std::vector<uint32_t> words, bool optimize,
                       const SsaSwitchHint* hint = nullptr) {
  hex::Arena arena;
  arena.init_fixed(storage,sizeof(storage));
  SsaBuildOptions opts{};
  opts.run_optimize = optimize;
  opts.switch_hints = hint;
  opts.switch_hint_count = hint ? 1u : 0u;
  fn = {};
  return build_and_optimize_arm64_ssa(arena,words.data(),words.size(),0x1000,&opts,&fn);
}
static void check_switch(unsigned count, bool entry, HexStatus expected) {
  // The labels all share ONE destination. Only the CFG, not the case table,
  // can deduplicate them. Target 0 adds a loop with a call and virtual edge.
  std::vector<uint32_t> targets(count,entry ? 0u : 2u);
  SsaSwitchHint hint{};
  hint.br_word_idx = 1; hint.target_idxs = targets.data(); hint.target_count = count;
  SsaFunction fn{};
  auto rc = build(fn,{0x94000008u,0xD61F0260u,ret},false,&hint);
  assert(rc == expected);
  if (rc != HEX_OK) return;
  assert(fn.num_edges == 1 && fn.terms[0].op == TERM_SWITCH);
  bool seen = false;
  for (unsigned id = 0; id < fn.num_insts; ++id) {
    const auto& sw = fn.insts[id];
    if (sw.op != OP_SWITCH) continue;
    assert(!seen && sw.phi_cnt == count && sw.phi_off + count == fn.num_phi_args);
    assert(sw.phi_off == 0 || entry);
    if (entry && PHASE != 0) assert(sw.phi_off != 0);
    for (unsigned i = 0; i < count; ++i) {
      const auto& arg = fn.phi_args[sw.phi_off+i];
      assert(arg.pred_blk == i && arg.val == (entry ? 0u : 1u));
    }
    seen = true;
  }
  assert(seen);
}

#if BATCH == 4 || PHASE == 2
static void b4() {
  SsaFunction fn{};
  unsigned correct = 0;
  for (unsigned mode : {0u,1u}) {
    const unsigned w = mode ? 64 : 32;
    for (unsigned negative : {0u,1u}) {
      for (unsigned val : {0u,1u,15u,0x8001u,0xffffu}) {
        for (unsigned cls : {0u,1u}) {
          const auto mov = ((negative ? 0x12800000u : 0x52800000u) | (mode<<31) | (val<<5));
          const auto cnt = 0x5AC01000u | (mode<<31) | (cls<<10);
          assert(build(fn,{mov,cnt,ret},true) == HEX_OK);
          const int lz = std::countl_zero(val) + int(w) - 32;
          const auto expected = cls ? lz-1 : (negative ? 0 : lz);
          const auto id = fn.terms[0].val;
          assert(id < fn.num_insts && !fn.insts[id].dead);
          const auto& value = fn.insts[id];
          assert(value.op == OP_CONST && value.imm == static_cast<uint64_t>(
              PHASE == 0 ? (negative ? 0 : lz) : expected));
          correct += value.imm == uint64_t(expected);
        }
      }
    }
  }
  assert(build(fn,{ret,ret},true) == HEX_OK && fn.num_blocks == 2);
  const auto& unused = fn.terms[1];
  assert(!fn.cfg.reachable_mask[1] && unused.val == (PHASE == 0 ? 0u : kNoVal));
  assert(unused.succ_true == (PHASE == 0 ? 0 : -1) && unused.succ_false == unused.succ_true);
  assert(build(fn,{0xAA0103E0u,ret},true) == HEX_OK);
  const auto id = fn.terms[0].val;
  assert(id < fn.num_insts && !fn.insts[id].dead &&
         fn.insts[id].op == OP_PARAM && fn.insts[id].imm == 1);
  std::vector<uint32_t> padded(512,0xD503201Fu);
  padded.back() = ret;
  assert(build(fn,padded,false) == HEX_OK);
  assert(fn.inst_cap == (PHASE == 0 ? 5376u : 512u));
  assert(fn.phi_arg_cap == (PHASE == 0 ? 4352u : 512u));
  std::printf("69 phase=%d CLZ/CLS=%u/40 nop-cap=%u/%u\n",
              PHASE,correct,fn.inst_cap,fn.phi_arg_cap);
  check_switch(1,false,HEX_OK);
  check_switch(525,false,PHASE == 2 ? HEX_OK : HEX_ERR_OOM);
  check_switch(65535,false,PHASE == 2 ? HEX_OK : HEX_ERR_OOM);
  check_switch(65536,false,PHASE == 0 ? HEX_ERR_OOM : HEX_ERR_RESOURCE_LIMIT);
}
#endif

#if BATCH == 7 || BATCH == 8 || PHASE == 2
static void loops() {
  SsaFunction fn{};
  unsigned seeded = 0;
  for (bool optimize : {false,true}) {
    for (bool call : {false,true}) {
      const auto words = call
        ? std::vector<uint32_t>{0x94000008u,0xD1000673u,0xB5FFFFD3u,ret}
        : std::vector<uint32_t>{0xD1000400u,0xB5FFFFE0u,ret};
      assert(build(fn,words,optimize) == HEX_OK);
      const unsigned slot = call ? 19 : 0;
      unsigned sub = kNoVal, phi = kNoVal;
      for (unsigned i=0; i<fn.num_insts; ++i) {
        const auto& ins = fn.insts[i];
        if (ins.op == OP_SUB) sub = i;
        if (ins.op == OP_PHI && ins.slot == slot && ins.block == 0) phi = i;
      }
      assert(sub < fn.num_insts);
      const auto input = fn.insts[sub].src0;
      const auto entryKind = call ? OP_CALLEE_SAVED : OP_PARAM;
      if (PHASE == 0) {
        assert(phi == kNoVal && input < fn.num_insts && fn.insts[input].op == entryKind);
      } else {
        assert(phi < fn.num_insts && input == phi && !fn.insts[phi].dead);
        const auto& p = fn.insts[phi];
        assert(p.phi_cnt == 2 && p.phi_off + 2 <= fn.num_phi_args);
        const auto& entry = fn.phi_args[p.phi_off];
        const auto& back = fn.phi_args[p.phi_off+1];
        assert(entry.pred_blk == kNoVal && entry.val < fn.num_insts &&
               fn.insts[entry.val].op == entryKind);
        assert(back.pred_blk == 0 && back.val == sub);
        ++seeded;
      }
    }
  }
  std::printf("70/71 batch=%d phase=%d loop-seeds=%u/4\n",BATCH,PHASE,seeded);
  check_switch(420,true,BATCH == 8 && PHASE == 1 ? HEX_ERR_OOM : HEX_OK);
  check_switch(600,true,PHASE == 2 ? HEX_OK : HEX_ERR_OOM);
  if (PHASE == 2) {
    check_switch(65535,true,HEX_OK);
    check_switch(65536,true,HEX_ERR_RESOURCE_LIMIT);
  }
}
#endif

#if BATCH == 8 || PHASE == 2
static void rounding() {
  SsaFunction fn{};
  unsigned agree = 0;
  for (unsigned w : {0u,1u}) for (unsigned v : {0u,1u}) {
    for (unsigned uns : {0u,1u}) for (unsigned r : {0u,1u,2u,3u,4u}) {
      // N, P, M, Z, A: base loses the mode, B8 stores rmode/opcode,
      // current canonicalizes to nearest, up, down, zero and ties-away.
      const auto packed = (r == 4 ? 4 : (r<<3)) | uns;
      const auto word = 0x1E200000u | (w<<31) | (v<<22) | (packed<<16);
      assert(build(fn,{word,ret},false) == HEX_OK);
      const auto id = fn.terms[0].val;
      assert(id < fn.num_insts);
      const auto& ins = fn.insts[id];
      assert(ins.op == (uns ? OP_FP_FCVTZU : OP_FP_FCVTZS));
      const unsigned canonical[] = {1,2,3,0,4};
      assert(ins.width == (w ? 64u : 32u) && ins.imm == (v ? 64u : 32u));
      assert(ins.subop == (PHASE == 0 ? 0 : PHASE == 1 ? packed : canonical[r]));
      const unsigned decoded = PHASE == 1
        ? ((ins.subop & 4u) ? 4u : canonical[ins.subop >> 3]) : ins.subop;
      agree += decoded == canonical[r];
    }
  }
  assert(agree == (PHASE == 0 ? 8u : 40u));
  std::printf("71 phase=%d FCVT rounding modes preserved=%u/40\n",PHASE,agree);
}
#endif
int main() {
#if BATCH == 4 || PHASE == 2
  b4();
#endif
#if BATCH == 7 || BATCH == 8 || PHASE == 2
  loops();
#endif
#if BATCH == 8 || PHASE == 2
  rounding();
#endif
}
