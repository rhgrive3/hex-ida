// A direct BL to a callee that never returns ends its basic block.
//
// Compilers emit `bl __stack_chk_fail` (or abort, exit, ...) in the middle of a
// function and then fall into the shared epilogue. The architectural fall-through
// reads registers the call clobbered (here x1), which cannot be lowered to C and
// made the whole function fail closed. Once the callee is known not to return,
// the fall-through edge does not exist; an ordinary returning callee keeps the
// fail-closed result.
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <initializer_list>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {
constexpr uint64_t kBase = 0x2000u;
constexpr uint64_t kCallee = 0x2408u;  // BL at word 2 with imm26 = 0x100
uint8_t g_out[1024 * 1024];
uint8_t g_scratch[2 * 1024 * 1024];
const char* g_callee_name = nullptr;

const char* callee_name(void*, uint64_t target, uint32_t* len) {
  if (target != kCallee || g_callee_name == nullptr) return nullptr;
  *len = static_cast<uint32_t>(std::strlen(g_callee_name));
  return g_callee_name;
}

bool contains(const IrV2Result& r, const char* needle) {
  if (!r.text) return false;
  const size_t n = std::strlen(needle);
  for (uint32_t i = 0; i + n <= r.text_len; ++i) {
    if (std::memcmp(r.text + i, needle, n) == 0) return true;
  }
  return false;
}

// mov w1, #7 ; cbz w0, +8 ; bl <callee> ; mov w0, w1 ; ret
// x1 is 7 on the cbz path and clobbered on the fall-through after the call.
constexpr uint32_t kMovW1_7 = 0x528000e1u;
constexpr uint32_t kCbzW0Skip = 0x34000040u;
constexpr uint32_t kBlCallee = 0x94000100u;
constexpr uint32_t kMovW0W1 = 0x2a0103e0u;
constexpr uint32_t kRet = 0xd65f03c0u;

HexStatus run(const uint32_t* words, uint32_t count, const char* name, IrV2Result* out) {
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scratch_arena.init_fixed(g_scratch, sizeof(g_scratch));
  g_callee_name = name;
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = kBase;
  in.name = "func0";
  in.name_len = 5;
  in.callee_name = name ? callee_name : nullptr;
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, out);
  assert(st == out->status);
  return st;
}
}  // namespace

int main() {
  const uint32_t words[] = {kMovW1_7, kCbzW0Skip, kBlCallee, kMovW0W1, kRet};

  // Callees whose non-return is documented: the call ends its block, and the
  // value read by the epilogue is the one from the other path.
  struct Named { const char* name; const char* call; };
  const Named noreturn_names[] = {
      {"__stack_chk_fail", "__stack_chk_fail("}, {"abort", "abort("}, {"exit", "exit("},
      {"_exit", "_exit("}, {"_Exit", "_Exit("}, {"__assert_fail", "__assert_fail("},
      {"longjmp", "longjmp("}, {"__cxa_throw", "__cxa_throw("},
      {"pthread_exit", "pthread_exit("}, {"abort@plt", "abort_plt("},
  };
  for (const Named& n : noreturn_names) {
    IrV2Result r{};
    const HexStatus st = run(words, 5, n.name, &r);
    if (st != HEX_OK) std::fprintf(stderr, "%s: status %d stage %d\n", n.name, st, r.failed_stage);
    assert(st == HEX_OK);
    assert(r.failed_stage == IRV2_OK);
    assert(contains(r, "return 7;"));
    assert(contains(r, n.call));
  }

  // A callee that may return keeps its fall-through. The call is modeled as
  // returning the x0/x1 pair, so the epilogue reads the x1 the callee left,
  // as the binary does; the call is never treated as an exit.
  const char* const returning_names[] = {"puts", "my_abort", "exit_handler", "abort_hook", "stack_chk_fail_x", "report_fatal_error", nullptr};
  for (const char* name : returning_names) {
    IrV2Result r{};
    const HexStatus st = run(words, 5, name, &r);
    if (st != HEX_OK) std::fprintf(stderr, "%s: status %d stage %d\n", name ? name : "(unnamed)", st, r.failed_stage);
    assert(st == HEX_OK);
    assert(contains(r, "hex_ret_gp2_t"));
    assert(contains(r, ".r1;"));
  }

  // The noreturn call may also be the last word of the function; its block has
  // no successor and the other path still returns its own value.
  // Dynamic W0 exercises a reachable last-word abort. Separately,
  // MOV W0,#5 makes that edge impossible: emit return 5 and no abort call.
  for (const bool dynamic : {true, false}) {
    const uint32_t last_call[] = {
        dynamic ? 0xD503201Fu : 0x528000A0u, 0x34000040u, kRet,
        0x94000100u /* bl (base+0xC)+0x400 */,
    };
    IrV2Result r{};
    // Target of the BL at word 3 is 0x200c + 0x400 = 0x240c.
    g_callee_name = "abort";
    hex::Arena out_arena;
    hex::Arena scratch_arena;
    out_arena.init_fixed(g_out, sizeof(g_out));
    scratch_arena.init_fixed(g_scratch, sizeof(g_scratch));
    IrV2Inputs in{};
    in.words = last_call;
    in.word_count = 4;
    in.base_addr = kBase;
    in.name = "func0";
    in.name_len = 5;
    in.callee_name = [](void*, uint64_t target, uint32_t* len) -> const char* {
      if (target != 0x240cu) return nullptr;
      *len = 5;
      return "abort";
    };
    assert(decompile_arm64_ir_v2(out_arena, scratch_arena, in, &r) == HEX_OK);
    assert(contains(r, "abort(") == dynamic);
    if (!dynamic) assert(contains(r, "return 5"));
  }
  std::puts("test_arm64_noreturn_call_native: OK");
  return 0;
}
