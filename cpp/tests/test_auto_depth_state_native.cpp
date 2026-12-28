#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

extern "C" HexStatus hex_auto_depth_state(
    uint8_t* buf,
    uint32_t total_bytes,
    uint32_t entries_offset,
    uint32_t out_offset,
    uint32_t item_count);

namespace {

uint32_t align4(uint32_t n) { return (n + 3u) & ~3u; }

struct Pair {
  uint32_t api;
  uint32_t kind;
};

std::vector<Pair> run_batch(const std::vector<std::string>& names) {
  uint32_t name_bytes = 0;
  for (const auto& s : names) name_bytes += static_cast<uint32_t>(s.size());

  const uint32_t item_count = static_cast<uint32_t>(names.size());
  const uint32_t entries_off = align4(name_bytes);
  const uint32_t out_off = entries_off + item_count * 8u;
  const uint32_t total = out_off + item_count * 8u;

  std::vector<uint8_t> buf(total, 0);
  uint32_t cursor = 0;
  auto* entries = reinterpret_cast<uint32_t*>(buf.data() + entries_off);
  for (uint32_t i = 0; i < item_count; ++i) {
    const auto& s = names[i];
    if (!s.empty()) std::memcpy(buf.data() + cursor, s.data(), s.size());
    entries[i * 2] = cursor;
    entries[i * 2 + 1] = static_cast<uint32_t>(s.size());
    cursor += static_cast<uint32_t>(s.size());
  }

  const HexStatus st = hex_auto_depth_state(buf.data(), total, entries_off, out_off, item_count);
  assert(st == HEX_OK);

  const auto* out = reinterpret_cast<const uint32_t*>(buf.data() + out_off);
  std::vector<Pair> res(item_count);
  for (uint32_t i = 0; i < item_count; ++i) {
    res[i] = {out[i * 2], out[i * 2 + 1]};
  }
  return res;
}

}  // namespace

int main() {
  // 1. All 4 graphics APIs + glad_ / raylib depth-specific wrappers + negative controls
  const std::vector<std::string> names = {
      "GL_DEPTH_TEST",
      "glad_glDepthFunc",
      "_glDepthMask",
      "rlEnableDepthTest",
      "rlDisableDepthTest",
      "rlEnableDepthMask",
      "rlDisableDepthMask",
      "setDepthCompareFunction:",
      "isDepthWriteEnabled",
      "setDepthStencilState:",
      "DepthEnable",
      "DepthWriteMask",
      "DepthFunc",
      "OMSetDepthStencilState",
      "vkCmdSetDepthTestEnable",
      "vkCmdSetDepthWriteEnable",
      "vkCmdSetDepthCompareOp",
      "VkPipelineDepthStencilStateCreateInfo",
      // Negative controls (PR #10225 review guard: generic glEnable/glDisable must not match)
      "glEnable",
      "glDisable",
      "printf",
      "my_glDepthFunc_helper",
      "resetDepthWriteEnabled",
      "",
  };

  const auto res = run_batch(names);
  // OpenGL / raylib
  assert(res[0].api == 2 && res[0].kind == 1);   // GL_DEPTH_TEST
  assert(res[1].api == 2 && res[1].kind == 3);   // glad_glDepthFunc
  assert(res[2].api == 2 && res[2].kind == 2);   // _glDepthMask
  assert(res[3].api == 2 && res[3].kind == 1);   // rlEnableDepthTest
  assert(res[4].api == 2 && res[4].kind == 1);   // rlDisableDepthTest
  assert(res[5].api == 2 && res[5].kind == 2);   // rlEnableDepthMask
  assert(res[6].api == 2 && res[6].kind == 2);   // rlDisableDepthMask
  // Metal
  assert(res[7].api == 3 && res[7].kind == 3);   // setDepthCompareFunction:
  assert(res[8].api == 3 && res[8].kind == 2);   // isDepthWriteEnabled
  assert(res[9].api == 3 && res[9].kind == 4);   // setDepthStencilState:
  // Direct3D
  assert(res[10].api == 1 && res[10].kind == 1); // DepthEnable
  assert(res[11].api == 1 && res[11].kind == 2); // DepthWriteMask
  assert(res[12].api == 1 && res[12].kind == 3); // DepthFunc
  assert(res[13].api == 1 && res[13].kind == 4); // OMSetDepthStencilState
  // Vulkan
  assert(res[14].api == 4 && res[14].kind == 1); // vkCmdSetDepthTestEnable
  assert(res[15].api == 4 && res[15].kind == 2); // vkCmdSetDepthWriteEnable
  assert(res[16].api == 4 && res[16].kind == 3); // vkCmdSetDepthCompareOp
  assert(res[17].api == 4 && res[17].kind == 4); // VkPipelineDepthStencilStateCreateInfo
  // Negatives
  assert(res[18].api == 0 && res[18].kind == 0); // glEnable
  assert(res[19].api == 0 && res[19].kind == 0); // glDisable
  assert(res[20].api == 0 && res[20].kind == 0); // printf
  assert(res[21].api == 0 && res[21].kind == 0); // my_glDepthFunc_helper
  assert(res[22].api == 0 && res[22].kind == 0); // resetDepthWriteEnabled
  assert(res[23].api == 0 && res[23].kind == 0); // empty

  // 2. Boundary / invalid argument rejections
  alignas(8) uint8_t tiny[32] = {};
  assert(hex_auto_depth_state(nullptr, 32, 0, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_depth_state(tiny, 32, 1, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_depth_state(tiny, 32, 20, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_depth_state(tiny, 16, 0, 8, 2) == HEX_ERR_INVALID_ARG);
  auto* e = reinterpret_cast<uint32_t*>(tiny + 8);
  e[0] = 4;
  e[1] = 8;
  assert(hex_auto_depth_state(tiny, 32, 8, 16, 1) == HEX_ERR_INVALID_ARG);

  std::puts("test_auto_depth_state_native: PASS");
  return 0;
}
