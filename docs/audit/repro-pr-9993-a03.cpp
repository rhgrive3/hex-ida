// Exercise sorted PHI use slots through public graph construction, above 255.
#include "semantics/resident_ir.hpp"
#include <cstdio>
#include <cstdlib>
#include <initializer_list>

static int checks, failed;
static void test(bool value) {
  ++checks;
  if (!value && ++failed < 4) std::fprintf(stderr, "failed check %d\n", checks);
}
static void ok(HexStatus code) {
  if (code != HEX_OK) {
    std::fprintf(stderr, "graph construction failed: %d\n", code);
    std::exit(2);
  }
}

int main() {
  using hex::ir::kNone;
  for (unsigned n : {2u, 255u, 256u, 257u, 300u}) {
    HexIrHandle h = 0;
    ok(hex_ir_create(0, &h));
    for (unsigned b = 0; b <= n+1; ++b) ok(hex_ir_add_block(h, nullptr));
    for (unsigned b = n; b > 0; --b) {
      ok(hex_ir_add_edge(h, 0, b));
      ok(hex_ir_add_edge(h, b, n + 1));
      ok(hex_ir_add_inst(h, b, HEX_IR_OP_CONST, 0, 2, kNone, kNone, kNone, b, nullptr));
    }
    ok(hex_ir_add_inst(h, n + 1, HEX_IR_OP_RET, 0, kNone, 2, kNone, kNone, 0, nullptr));
    ok(hex_ir_run_cfg_and_ssa(h));
    auto fn = hex::ir::default_store().lookup(h);
    if (!fn || fn->phis.size() != 1 || fn->phis[0].incoming_count != n) return 3;
    const auto& phi = fn->phis[0];
    for (unsigned i = 0; i < n; ++i) {
      const auto& edge = fn->phi_incoming[phi.incoming_offset + i];
      const auto v = edge.ssa_value_id;
      test(edge.pred_block_id == i+1 && v == fn->inst_ssa_dst[n-1-i]);
      test(fn->use_off[v+1] == fn->use_off[v]+1);
      const auto& use = fn->uses[fn->use_off[v]];
      test(use.user_kind == HEX_IR_USER_PHI && use.user_index == 0 && use.operand_slot == i);
    }
    ok(hex_ir_release(h));
    std::printf("incoming=%u checks=%d failed=%d\n", n, checks, failed);
  }
  return failed ? 1 : 0;
}
