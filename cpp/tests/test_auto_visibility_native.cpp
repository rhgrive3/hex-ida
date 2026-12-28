#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

extern "C" HexStatus hex_auto_visibility(
    uint8_t* buf,
    uint32_t total_bytes,
    uint32_t entries_offset,
    uint32_t out_offset,
    uint32_t item_count);

namespace {

uint32_t align4(uint32_t n) { return (n + 3u) & ~3u; }

struct Pair {
  uint32_t engine;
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

  const HexStatus st = hex_auto_visibility(buf.data(), total, entries_off, out_off, item_count);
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
  const std::vector<std::string> names = {
      // OpenGL / GLES occlusion queries (unambiguous tokens or occlusion-contextualized query calls)
      "GL_ANY_SAMPLES_PASSED",
      "GL_SAMPLES_PASSED",
      "glad_glBeginQuery(Occlusion)",
      "_glEndQuery occlusion",
      "glGetQueryObjectuiv visibility",
      // Metal
      "setVisibilityResultMode:offset:",
      "MTLVisibilityResultMode",
      // Direct3D
      "D3D11_QUERY_OCCLUSION",
      "D3D12_QUERY_TYPE_BINARY_OCCLUSION",
      // Vulkan
      "VK_QUERY_TYPE_OCCLUSION",
      "vkCmdBeginQuery Occlusion",
      // Unreal
      "AController::LineOfSightTo",
      "UWorld::LineTraceSingleByChannel",
      "AActor::WasRecentlyRendered",
      "bHiddenInGame",
      "HZBOcclusion",
      // Unity
      "UnityEngine::GeometryUtility::TestPlanesAABB",
      "OnBecameVisible",
      "UnityEngine::Physics::Linecast",
      "UnityEngine::Renderer::get_isVisible",
      // raylib
      "GetRayCollisionMesh",
      "GetRayCollisionBox",
      // Generic
      "OcclusionCulling",
      "IsInFrustum",
      "CheckLineOfSight",
      "OcclusionQueries",
      // Negative controls (bare ambiguous query/profiler/non-Unity tokens must NOT match)
      "glBeginQuery",
      "glEndQuery",
      "vkCmdBeginQuery",
      "vkCmdEndQuery",
      "Camera::Raycast",
      "Physics::Linecast",
      "Raycast",
      "Linecast",
      "get_isVisible",
      "printf",
      "my_glBeginQuery_wrapper",
      "",
  };

  const auto res = run_batch(names);
  // engine: 1=unity, 2=unreal, 3=gl, 4=metal, 5=d3d, 6=vulkan, 7=raylib, 8=generic
  // kind  : 1=occlusionQuery, 2=frustumCull, 3=lineOfSight, 4=visibilityState
  assert(res[0].engine == 3 && res[0].kind == 1);   // GL_ANY_SAMPLES_PASSED
  assert(res[1].engine == 3 && res[1].kind == 1);   // GL_SAMPLES_PASSED
  assert(res[2].engine == 3 && res[2].kind == 1);   // glad_glBeginQuery(Occlusion)
  assert(res[3].engine == 3 && res[3].kind == 1);   // _glEndQuery occlusion
  assert(res[4].engine == 3 && res[4].kind == 1);   // glGetQueryObjectuiv visibility
  assert(res[5].engine == 4 && res[5].kind == 1);   // setVisibilityResultMode:offset:
  assert(res[6].engine == 4 && res[6].kind == 1);   // MTLVisibilityResultMode
  assert(res[7].engine == 5 && res[7].kind == 1);   // D3D11_QUERY_OCCLUSION
  assert(res[8].engine == 5 && res[8].kind == 1);   // D3D12_QUERY_TYPE_BINARY_OCCLUSION
  assert(res[9].engine == 6 && res[9].kind == 1);   // VK_QUERY_TYPE_OCCLUSION
  assert(res[10].engine == 6 && res[10].kind == 1); // vkCmdBeginQuery Occlusion
  assert(res[11].engine == 2 && res[11].kind == 3); // AController::LineOfSightTo
  assert(res[12].engine == 2 && res[12].kind == 3); // UWorld::LineTraceSingleByChannel
  assert(res[13].engine == 2 && res[13].kind == 4); // AActor::WasRecentlyRendered
  assert(res[14].engine == 2 && res[14].kind == 4); // bHiddenInGame
  assert(res[15].engine == 2 && res[15].kind == 1); // HZBOcclusion
  assert(res[16].engine == 1 && res[16].kind == 2); // TestPlanesAABB
  assert(res[17].engine == 1 && res[17].kind == 4); // OnBecameVisible
  assert(res[18].engine == 1 && res[18].kind == 3); // UnityEngine::Physics::Linecast
  assert(res[19].engine == 1 && res[19].kind == 4); // UnityEngine::Renderer::get_isVisible
  assert(res[20].engine == 7 && res[20].kind == 3); // GetRayCollisionMesh
  assert(res[21].engine == 7 && res[21].kind == 3); // GetRayCollisionBox
  assert(res[22].engine == 8 && res[22].kind == 1); // OcclusionCulling
  assert(res[23].engine == 8 && res[23].kind == 2); // IsInFrustum
  assert(res[24].engine == 8 && res[24].kind == 3); // CheckLineOfSight
  assert(res[25].engine == 8 && res[25].kind == 1); // OcclusionQueries (generic unless Unreal ctx)
  // Negatives
  for (size_t i = 26; i < res.size(); ++i) {
    assert(res[i].engine == 0 && res[i].kind == 0);
  }

  // Boundary / invalid argument rejections & zero partial writes on invalid later entry
  alignas(8) uint8_t tiny[64] = {};
  assert(hex_auto_visibility(nullptr, 32, 0, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_visibility(tiny, 32, 1, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_visibility(tiny, 32, 20, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_visibility(tiny, 16, 0, 8, 2) == HEX_ERR_INVALID_ARG);
  // Entry 0 valid ("IsInFrustum"), Entry 1 out-of-bounds -> must leave out[0..3] untouched
  std::memcpy(tiny, "IsInFrustum", 11);
  auto* e2 = reinterpret_cast<uint32_t*>(tiny + 16);
  e2[0] = 0;
  e2[1] = 11;
  e2[2] = 12;
  e2[3] = 8; // 12 + 8 > 16
  auto* o2 = reinterpret_cast<uint32_t*>(tiny + 32);
  o2[0] = 0xdeadbeefu;
  o2[1] = 0xcafebabeu;
  assert(hex_auto_visibility(tiny, 64, 16, 32, 2) == HEX_ERR_INVALID_ARG);
  assert(o2[0] == 0xdeadbeefu && o2[1] == 0xcafebabeu);

  // Itanium mangled names + GL_ARB_occlusion_query extensions
  {
    const std::vector<std::string> extra_names = {
        "_ZN11UnityEngine15GeometryUtility14TestPlanesAABBEPNS_5PlaneERKNS_6BoundsE",
        "_ZN11UnityEngine7Physics8LinecastERKNS_7Vector3ES3_",
        "_ZN11UnityEngine8Renderer13get_isVisibleEv",
        "_ZN11AController13LineOfSightToEPK6AActor7FVectorb",
        "_Z18GetRayCollisionBox3Ray11BoundingBox",
        "GLAD_GL_ARB_occlusion_query",
        "GLAD_GL_ARB_occlusion_query2",
        "GL_ARB_occlusion_query",
        "_Z21glBeginQueryOcclusionjv",
    };
    const auto er = run_batch(extra_names);
    assert(er[0].engine == 1 && er[0].kind == 2);
    assert(er[1].engine == 1 && er[1].kind == 3);
    assert(er[2].engine == 1 && er[2].kind == 4);
    assert(er[3].engine == 2 && er[3].kind == 3);
    assert(er[4].engine == 7 && er[4].kind == 3);
    assert(er[5].engine == 3 && er[5].kind == 1);
    assert(er[6].engine == 3 && er[6].kind == 1);
    assert(er[7].engine == 3 && er[7].kind == 1);
    assert(er[8].engine == 0 && er[8].kind == 0);
  }

  std::puts("test_auto_visibility_native: PASS");
  return 0;
}
