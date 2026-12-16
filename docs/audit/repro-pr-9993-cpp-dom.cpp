// B4/80: exercise actual pre/post Euler queries, not a replacement algorithm.
// Only expose the internal phase boundary in this translation unit.
#include <cassert>
#include <cstdio>
#include "decompiler/ir/ir_structurer.hpp"
#if PHASE == 2
#include "decompiler/ir/ir_structure_loops.hpp"
#endif
#define private public
#include "decompiler/ir/ir_structurer.cpp"
#undef private

using namespace hex::decompiler::ir;
static constexpr unsigned N = 4;
alignas(16) static unsigned char storage[65536];

// An independent path-deletion oracle. Vertex a dominates b iff removing a
// makes b unreachable from the entry. Unreachable blocks only dominate self.
static unsigned reachable(unsigned mask, unsigned entry, unsigned removed) {
  unsigned seen = (1u << entry) & ~removed;
  for (unsigned n = 0; n < N; ++n) {
    for (unsigned u = 0; u < N; ++u) {
      if (seen & (1u << u)) seen |= ((mask >> (N * u)) & 15u) & ~removed;
    }
  }
  return seen;
}
int main() {
  unsigned checks = 0;
  for (unsigned mask = 0; mask < (1u << (N*N)); ++mask) {
    StructurerBlock blocks[N]{};
    StructurerSwitchTarget edges[N][N]{};
    for (unsigned i = 0; i < N; ++i) {
      auto& b = blocks[i];
      b.id = i;
      b.term_op = TERM_SWITCH;
      b.switch_targets = edges[i];
      for (unsigned j = 0; j < N; ++j) {
        if ((mask >> (i*N + j)) & 1u) edges[i][b.switch_target_count++].target_block = j;
      }
      if (!b.switch_target_count) b.term_op = TERM_RET;
    }
    for (unsigned entry = 0; entry < N; ++entry) {
      hex::Arena arena;
      arena.init_fixed(storage, sizeof(storage));
      CAstBuilder builder(&arena);
      StructurerCfg cfg{blocks,N,entry};
      StructurerOptions opts{};
      CfgStructurer engine(builder,cfg,opts);
      engine.n_ = N;
      assert(engine.build_graph());
#if PHASE != 2
      assert(engine.compute_rpo());
#endif
      assert(engine.compute_dominators());
      unsigned all = reachable(mask, entry, 0);
      for (unsigned a = 0; a < N; ++a) {
        unsigned removed = reachable(mask, entry, 1u << a);
        for (unsigned b = 0; b < N; ++b) {
          bool expected = a == b || ((all & ~removed) & (1u << b));
          if (engine.dominates(a,b) != expected) {
            std::fprintf(stderr, "mask=%04x entry=%u a=%u b=%u\n", mask,entry,a,b);
            return 1;
          }
          ++checks;
        }
      }
    }
  }
  std::printf("80 phase=%d cfgs=%u dominance-queries=%u\n", PHASE, checks/(N*N), checks);
}
