// PR9993 round 96, rows 6-7 (cpp/src/analysis/abi_param_scanner.cpp): stack-argument
// accounting probe. Run via docs/audit/repro-pr-9993-round96.sh.
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <vector>
extern "C" uint32_t hex_infer_arm64_abi_v2(const uint8_t*, uint32_t, uint8_t*, uint32_t);
struct V { uint32_t magic, version, size, gp, fp, ptr, fpret, gpret, frame, stackarg, scanned, total; uint8_t rk, rc, flags, gpc, fpc, var, comp, res; uint32_t pad[4]; };
static void run(const char* id, std::initializer_list<uint32_t> ws) {
  std::vector<uint8_t> c; for (uint32_t w : ws) for (int i = 0; i < 4; ++i) c.push_back((w >> (8 * i)) & 0xff);
  V v{}; uint32_t ok = hex_infer_arm64_abi_v2(c.data(), (uint32_t)c.size(), (uint8_t*)&v, sizeof v);
  std::printf("%s ok=%u frame=%u stack_arg_bytes=%u flags=%u\n", id, ok, v.frame, v.stackarg, v.flags);
}
int main() {
  run("P1_ldr_post16", {0xf84107e9u, 0xd65f03c0u});
  run("P2_ldp_post16", {0xa8c12be9u, 0xd65f03c0u});
  run("P3_ldr_off16", {0xf9400be9u, 0xd65f03c0u});
  run("P4_ldr_pre16", {0xf8410fe9u, 0xd65f03c0u});
  run("P5_ldr_w_post4", {0xb84047e9u, 0xd65f03c0u});
  run("P6_stp_pre32_then_ldr_off48", {0xa9be7bfdu, 0xf9401be9u, 0xd65f03c0u});
  return 0;
}
