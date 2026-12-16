// Compile with repro-pr-9993-cpp-front.sh. PHASE: 0=base, 1=original, 2=current.
#include <cassert>
#include <cstdint>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <string>

#if ROW == 30
#include "arm64_ptr_array_pass.hpp"
using namespace hex::decompiler;

static std::string emit(std::string ty, std::string element, std::string offset, bool readable) {
  std::string src = "uint64_t get(" + ty + " *p, uint32_t x, uint64_t y) {\n    return *("
                  + element + " *)((uintptr_t)p + " + offset + ");\n}\n";
  char out[1024]{};
  uint32_t len = 0;
  const auto st = rewrite_typed_pointers_c_ex(src.c_str(), src.size(), out, sizeof(out), &len, readable);
  assert(st == PtrArrayRewriteStatus::Rewritten || st == PtrArrayRewriteStatus::Unchanged);
  if (st == PtrArrayRewriteStatus::Unchanged) return "";
  const std::string s(out, len);
  const auto pos = s.find("return p[");
  assert(pos != std::string::npos && s.substr(s.find(']', pos)) == "];\n}\n");
  return s.substr(pos + 9, s.find(']', pos) - pos - 9);
}

// Exact wire mapping: only logical shifts, truncation, zero extension and
// element scaling occur. Each output bit is either constant 0 or one input
// bit. Checking that map proves the machine byte offset for every operand,
// not that a C pointer is in bounds. Reject any unrecognized emission.
static bool equal_offset(const std::string& expr, bool nested, unsigned lg, unsigned shift) {
  const unsigned rem = shift - lg;
  const std::string a = nested ? "(uint64_t)(uint32_t)y" : "(uint64_t)x";
  const std::string residual = rem ? " << " + std::to_string(rem) : "";
  unsigned source = 32, width = 64;
  if (expr == (rem ? "(" + a + ")" : a) + residual) {
    // 64-bit shift of a zero-extended low word.
  } else if (expr == (nested ? "y" : "x") + residual) {
    width = source = nested ? 64 : 32;
  } else if (nested && !rem && expr == "(uint32_t)y") {
    width = 32;
  } else {
    std::fprintf(stderr, "unrecognized index: %s\n", expr.c_str());
    std::abort();
  }
  if (rem >= width) return false;
  for (int bit = 0; bit < 64; ++bit) {
    const int j = bit - int(shift);
    const int k = bit - int(lg);
    const int before = j >= 0 && j < 32 ? j : -1;
    const int after = k >= int(rem) && k < int(width) && k - int(rem) < int(source)
        ? k - int(rem) : -1;
    if (before != after) return false;
  }
  return true;
}
int main() {
  int lost = 0, mismatches = 0, checked = 0;
  for (bool readable : {false, true}) {
    for (auto* x : {"x", "(uint32_t)y", "9u", "z"}) {
      const auto index = emit("uint32_t", "uint32_t", "(" + std::string(x) + " << 2)", readable);
      assert(index.empty() == (PHASE != 0));
      lost += !index.empty();
    }
    for (auto* x : {"4", "(y << 2)"}) {
      const auto index = emit("uint32_t", "int32_t", x, readable);
      assert(index.empty() == !(readable && PHASE == 0));
      lost += !index.empty();
    }
    assert(emit("uint32_t", "uint32_t", "(y << 2)", readable) == "y");
    assert(emit("uint32_t", "uint32_t", "(9ULL << 2)", readable) == "9ULL");
    for (unsigned lg : {1u, 2u, 3u}) {
      const auto ty = "uint" + std::to_string(8u << lg) + "_t";
      for (bool nested : {false, true}) {
        for (unsigned k = lg; k < 64; ++k) {
          std::string offset = nested ? "((uint64_t)(uint32_t)y" : "((uint64_t)x";
          const auto index = emit(ty, ty, offset + " << " + std::to_string(k) + ")", readable);
          assert(!index.empty());
          ++checked;
          mismatches += !equal_offset(index, nested, lg, k);
        }
      }
    }
  }
  std::printf("30 phase=%d guard-loss=%d incorrect-or-undefined-offsets=%d/%d\n",
              PHASE, lost, mismatches, checked);
  assert(checked == 744 && ((mismatches == 0) == (PHASE == 2)));
}

#elif ROW == 43
#include "hex_ida_stages.hpp"

// Only a dirty byte per node is requested; the RD algorithm is unmodified.
extern "C" void* hex_engine_scratch_alloc(uint32_t bytes) {
  static uint8_t dirty[2];
  return bytes <= sizeof dirty ? dirty : nullptr;
}
static int rd(int32_t d, uint32_t words) {
  uint32_t rpo[]{1}, predOff[]{0,0,1}, pred[]{0}, succOff[]{0,1,1}, succ[]{1};
  uint32_t ids[33]{}, mask[]{~0u, ~0u}, in[4]{}, out[4]{};
  int32_t defs[]{-1,d};
  HexWebsRdArgs a{};
  a.node_count = 2; a.var_count = 1; a.word_count = words;
  a.rpo_count = 1; a.rpo_no_entry = rpo;
  a.pred_off = predOff; a.pred_ids = pred; a.succ_off = succOff; a.succ_ids = succ;
  a.node_def_id = defs; a.def_var = ids; a.var_mask = mask;
  a.in_bits = in; a.out_bits = out;
#if PHASE == 2
  a.def_count = 33;
#endif
  const int status = hex_webs_run_rd(&a);
  if (d < int(words * 32) && d < 33) {
    assert(status == 0 && out[words + d / 32] == (1u << (d % 32)));
  }
  return status;
}
int main() {
  const int invalid = -static_cast<int>(HEX_ERR_INVALID_ARG);
  assert(rd(31, 1) == 0 && rd(32, 2) == 0);
  const auto bad = rd(32, 1);
  assert(bad == (PHASE == 0 ? 0 : invalid));
#if PHASE == 2
  assert(rd(33, 2) == invalid);
#endif
  int truncated = 0;
  for (unsigned n : {65534u, 65535u, 65536u, 65537u}) {
    const auto s = "*(int *)a + *(unsigned" + std::string(n - 11, ' ') + "int *)b + *(char *)c;";
    HexPtrSpan spans[3]{};
    int count = hex_ptr_scan_spans(s.data(), s.size(), spans, 3);
    if (n <= 65535 || PHASE == 0) {
      assert(count == 3 && spans[1].type_len == uint16_t(n));
      assert(spans[1].op_start == s.find("b +") && spans[2].type_len == 4);
      truncated += spans[1].type_len != n;
    } else {
      assert(count == invalid);
    }
  }
  std::printf("43 phase=%d d32/W1=%d truncated=%d/4\n", PHASE, bad, truncated);
}

#elif ROW == 50
#include "ida_webs_common.hpp"
using namespace hex_webs;
static Str str(const char* s) { return {s, static_cast<uint32_t>(std::strlen(s))}; }
static uint8_t copy(bool address) {
  WebsCtx ctx;
  ctx.var_map.init(ctx.arena, 64); ctx.label_map.init(ctx.arena, 64);
  ctx.cand_set.init(ctx.arena, 64); ctx.param_names.init(ctx.arena, 32);
  ctx.extern_writes.init(ctx.arena, 32); ctx.taken_set.init(ctx.arena, 128);
  for (const char* line : {"uint64_t src;", "uint16_t dst;", "dst = (uint16_t)src;",
                           address ? "visit(&src);" : "visit(src);", "return dst;"}) {
    ctx.live.push(ctx.arena, {ctx.live.len, str(line), 0, 0, 0});
  }
  build_webs_cfg(ctx);
  assert(!ctx.arena.oom);
  for (unsigned i = 0; i < ctx.nodes.len; ++i) {
    const auto& node = ctx.nodes[i];
    if (node.live_idx == 2) {
      assert(node.copy_src_vid == (address ? kNoId : 0u));
      return node.copy_flags;
    }
  }
  assert(false);
}
int main() {
  Str label{};
  const int quotes = match_if_break(str("if (x == ')') break;"))
      + match_if_cont(str("if (x == '(') continue;"))
      + match_if_ret(str("if (f(\"\\\")\")) return x;"))
      + match_if_goto(str("if (f(\"(\")) goto L;"), &label);
  assert(quotes == (PHASE == 0 ? 0 : 4));
  assert(match_if_break(str("if (x) break;")) && !match_if_cont(str("if (x) continue_x;")));
  assert(copy(false) == CF_COPY_LOW32_ONLY);
  auto flags = copy(true);
  assert(flags == (PHASE == 0 ? CF_COPY_LOW32_ONLY : CF_NONE));
  WebsCtx ctx;
  StrHashSet s{}; StrIdMap m{};
  s.init(ctx.arena, 17); m.init(ctx.arena, 17);
  assert(!ctx.arena.oom && s.cap == 32 && m.cap == 32);
#if PHASE != 0
  // The historical base has no upper bound on its doubling loop.
  // Do not invoke it there for unrepresentable powers of two.
  s.init(ctx.arena, 0x80000001u);
  assert(ctx.arena.oom && !s.cap && !s.len && !s.keys);
  WebsCtx ctx2;
  m.init(ctx2.arena, UINT32_MAX);
  assert(ctx2.arena.oom && !m.cap && !m.len && !m.keys && !m.vals);
#endif
  std::printf("50 phase=%d quoted=%d/4 address-taken-copy-flags=%d capacity-guard=%s\n",
              PHASE, quotes, flags, PHASE ? "pass" : "not-run");
}
#else
#error unsupported audit row
#endif
