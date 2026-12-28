#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

extern "C" HexStatus hex_auto_view_proj(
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

  const HexStatus st = hex_auto_view_proj(buf.data(), total, entries_off, out_off, item_count);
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
      // Unreal (specific method kind takes precedence over class-level FViewMatrices fallback)
      "APlayerController::ProjectWorldLocationToScreen",
      "FViewMatrices::GetViewProjectionMatrix",
      "FViewMatrices::GetViewMatrix",
      "FViewMatrices::GetProjectionMatrix",
      "FSceneView",
      // Unity
      "UnityEngine::Camera::WorldToScreenPoint",
      "UnityEngine::Camera::get_worldToCameraMatrix",
      "UnityEngine::Camera::get_projectionMatrix",
      "UnityEngine::GL::GetGPUProjectionMatrix",
      // raylib
      "GetWorldToScreen",
      "GetWorldToScreenEx",
      "GetCameraMatrix",
      "MatrixLookAt",
      "MatrixPerspective",
      "MatrixOrtho",
      // DirectXMath
      "XMMatrixLookAtLH",
      "XMMatrixPerspectiveFovRH",
      // GLM (namespace-gated)
      "glm::lookAt",
      "glm::perspective",
      // Generic (Custom::Camera::WorldToScreen stays generic, not Unity)
      "WorldToScreen",
      "Custom::Camera::WorldToScreen",
      "ViewProjectionMatrix",
      "ViewMatrix",
      "ProjectionMatrix",
      "MVPMatrix",
      // Negative controls
      "lookAt",
      "perspective",
      "ortho",
      "printf",
      "myWorldToScreenHelper",
      "",
  };

  const auto res = run_batch(names);
  // engine: 1=unity, 2=unreal, 3=raylib, 4=directx, 5=glm, 6=generic
  // kind  : 1=worldToScreen, 2=viewMatrix, 3=projectionMatrix, 4=viewProjMatrix
  assert(res[0].engine == 2 && res[0].kind == 1);   // ProjectWorldLocationToScreen
  assert(res[1].engine == 2 && res[1].kind == 4);   // FViewMatrices::GetViewProjectionMatrix
  assert(res[2].engine == 2 && res[2].kind == 2);   // FViewMatrices::GetViewMatrix
  assert(res[3].engine == 2 && res[3].kind == 3);   // FViewMatrices::GetProjectionMatrix
  assert(res[4].engine == 2 && res[4].kind == 4);   // FSceneView
  assert(res[5].engine == 1 && res[5].kind == 1);   // WorldToScreenPoint
  assert(res[6].engine == 1 && res[6].kind == 2);   // get_worldToCameraMatrix
  assert(res[7].engine == 1 && res[7].kind == 3);   // get_projectionMatrix
  assert(res[8].engine == 1 && res[8].kind == 3);   // GetGPUProjectionMatrix
  assert(res[9].engine == 3 && res[9].kind == 1);   // GetWorldToScreen
  assert(res[10].engine == 3 && res[10].kind == 1); // GetWorldToScreenEx
  assert(res[11].engine == 3 && res[11].kind == 2); // GetCameraMatrix
  assert(res[12].engine == 3 && res[12].kind == 2); // MatrixLookAt
  assert(res[13].engine == 3 && res[13].kind == 3); // MatrixPerspective
  assert(res[14].engine == 3 && res[14].kind == 3); // MatrixOrtho
  assert(res[15].engine == 4 && res[15].kind == 2); // XMMatrixLookAtLH
  assert(res[16].engine == 4 && res[16].kind == 3); // XMMatrixPerspectiveFovRH
  assert(res[17].engine == 5 && res[17].kind == 2); // glm::lookAt
  assert(res[18].engine == 5 && res[18].kind == 3); // glm::perspective
  assert(res[19].engine == 6 && res[19].kind == 1); // WorldToScreen
  assert(res[20].engine == 6 && res[20].kind == 1); // Custom::Camera::WorldToScreen -> generic
  assert(res[21].engine == 6 && res[21].kind == 4); // ViewProjectionMatrix
  assert(res[22].engine == 6 && res[22].kind == 2); // ViewMatrix
  assert(res[23].engine == 6 && res[23].kind == 3); // ProjectionMatrix
  assert(res[24].engine == 6 && res[24].kind == 4); // MVPMatrix
  // Negatives
  for (size_t i = 25; i < res.size(); ++i) {
    assert(res[i].engine == 0 && res[i].kind == 0);
  }

  // Boundary / invalid argument rejections & zero partial writes
  alignas(8) uint8_t tiny[64] = {};
  assert(hex_auto_view_proj(nullptr, 32, 0, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_view_proj(tiny, 32, 1, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_view_proj(tiny, 32, 20, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_view_proj(tiny, 16, 0, 8, 2) == HEX_ERR_INVALID_ARG);
  std::memcpy(tiny, "ViewMatrix", 10);
  auto* e2 = reinterpret_cast<uint32_t*>(tiny + 16);
  e2[0] = 0;
  e2[1] = 10;
  e2[2] = 12;
  e2[3] = 8;
  auto* o2 = reinterpret_cast<uint32_t*>(tiny + 32);
  o2[0] = 0xdeadbeefu;
  o2[1] = 0xcafebabeu;
  assert(hex_auto_view_proj(tiny, 64, 16, 32, 2) == HEX_ERR_INVALID_ARG);
  assert(o2[0] == 0xdeadbeefu && o2[1] == 0xcafebabeu);

  // Itanium mangled names + raylib matrix helpers
  {
    const std::vector<std::string> extra_names = {
        "_ZN11UnityEngine6Camera18WorldToScreenPointERKNS_7Vector3E",
        "_ZN11UnityEngine6Camera23get_worldToCameraMatrixEv",
        "_ZN11UnityEngine6Camera20get_projectionMatrixEv",
        "_ZN17APlayerController28ProjectWorldLocationToScreenERK7FVectorR9FVector2Db",
        "_ZN13FViewMatrices13GetViewMatrixEv",
        "_ZN13FViewMatrices23GetViewProjectionMatrixEv",
        "_ZN3glm6lookAtIfLNS_9qualifierE0EEENS_3matILi4ELi4ET_XT0_EEERKNS_3vecILi3ES3_XT0_EEES8_S8_",
        "_ZN3glm11perspectiveIfEENS_3matILi4ELi4ET_LNS_9qualifierE0EEES2_S2_S2_S2_",
        "_ZN3glm5orthoIfEENS_3matILi4ELi4ET_LNS_9qualifierE0EEES2_S2_S2_S2_",
        "MatrixFrustum",
        "rlFrustum",
        "rlGetMatrixModelview",
        "rlSetMatrixModelview",
        "rlGetMatrixProjection",
        "rlGetMatrixProjectionStereo",
        "rlSetMatrixProjection",
        "rlSetMatrixProjectionStereo",
        "_Z16MatrixLookAtFuncv",
    };
    const auto er = run_batch(extra_names);
    assert(er[0].engine == 1 && er[0].kind == 1);
    assert(er[1].engine == 1 && er[1].kind == 2);
    assert(er[2].engine == 1 && er[2].kind == 3);
    assert(er[3].engine == 2 && er[3].kind == 1);
    assert(er[4].engine == 2 && er[4].kind == 2);
    assert(er[5].engine == 2 && er[5].kind == 4);
    assert(er[6].engine == 5 && er[6].kind == 2);
    assert(er[7].engine == 5 && er[7].kind == 3);
    assert(er[8].engine == 5 && er[8].kind == 3);
    assert(er[9].engine == 3 && er[9].kind == 3);
    assert(er[10].engine == 3 && er[10].kind == 3);
    assert(er[11].engine == 3 && er[11].kind == 2);
    assert(er[12].engine == 3 && er[12].kind == 2);
    assert(er[13].engine == 3 && er[13].kind == 3);
    assert(er[14].engine == 3 && er[14].kind == 3);
    assert(er[15].engine == 3 && er[15].kind == 3);
    assert(er[16].engine == 3 && er[16].kind == 3);
    assert(er[17].engine == 0 && er[17].kind == 0);
  }

  std::puts("test_auto_view_proj_native: PASS");
  return 0;
}
