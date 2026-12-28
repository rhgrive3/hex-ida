#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

extern "C" HexStatus hex_auto_bone_coords(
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

  const HexStatus st = hex_auto_bone_coords(buf.data(), total, entries_off, out_off, item_count);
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
  // PR #10225. A qualified owner does not erase the specific operation.
  const auto methods = run_batch({"USkinnedMeshComponent::GetBoneTransform",
                                  "SkinnedMeshRenderer::BakeMesh",
                                  "SkinnedMeshRenderer::get_bindposes",
                                  "GetBoneTransform"});
  assert(methods[0].engine == 2 && methods[0].kind == 1);
  assert(methods[1].engine == 1 && methods[1].kind == 4);
  assert(methods[2].engine == 1 && methods[2].kind == 2);
  assert(methods[3].engine == 4 && methods[3].kind == 1);
  // #10225/5078673006: preserve unambiguous class evidence for generic operations.
  const auto owners = run_batch({"SkinnedMeshRenderer: boneWeights",
                                 "USkeletalMeshComponent: BoneTransforms",
                                 "UnityEngine::GetBonePosition",
                                 "Mesh: boneIndices",
                                 "USkeletalMeshComponent SkinnedMeshRenderer boneMatrices"});
  assert(owners[0].engine == 1 && owners[0].kind == 4);
  assert(owners[1].engine == 2 && owners[1].kind == 2);
  assert(owners[2].engine == 1 && owners[2].kind == 1);
  assert(owners[3].engine == 4 && owners[3].kind == 4);
  assert(owners[4].engine == 4 && owners[4].kind == 2);

  const std::vector<std::string> names = {
      // Unreal
      "USkinnedMeshComponent::GetBoneLocation",
      "USkinnedMeshComponent::GetBoneMatrix",
      "ComponentToWorld",
      "FBoneContainer",
      "USkinnedMeshComponent::GetSocketTransform",
      // Unity
      "UnityEngine.Animator::GetBoneTransform",
      "HumanBodyBones",
      "SkinnedMeshRenderer::get_bones",
      "Mesh::get_bindposes",
      "Mesh::get_boneWeights",
      // raylib
      "UpdateModelAnimationBones",
      "UpdateModelAnimation",
      "LoadModelAnimations",
      "keyframePoses",
      "UpdateModelAnimationBonesEx",
      "LoadModelAnimationsGLTF",
      // Generic 3D / glTF / Assimp
      "GetBoneWorldPosition",
      "boneMatrices",
      "inverseBindMatrices",
      "jointMatrices",
      "boneCount",
      // Negatives
      "printf",
      "bonehead_flag",
      "my_boneMatrices_v2",
      "target_bones",
      "CustomSkeleton::GetBoneMatrix",
      "",
  };

  const auto res = run_batch(names);
  // Unreal
  assert(res[0].engine == 2 && res[0].kind == 1);
  assert(res[1].engine == 2 && res[1].kind == 2);
  assert(res[2].engine == 2 && res[2].kind == 2);
  assert(res[3].engine == 2 && res[3].kind == 3);
  assert(res[4].engine == 2 && res[4].kind == 1);
  // Unity
  assert(res[5].engine == 1 && res[5].kind == 1);
  assert(res[6].engine == 1 && res[6].kind == 3);
  assert(res[7].engine == 1 && res[7].kind == 3);
  assert(res[8].engine == 1 && res[8].kind == 2);
  assert(res[9].engine == 1 && res[9].kind == 4);
  // raylib
  assert(res[10].engine == 3 && res[10].kind == 1);
  assert(res[11].engine == 3 && res[11].kind == 4);
  assert(res[12].engine == 3 && res[12].kind == 4);
  assert(res[13].engine == 3 && res[13].kind == 1);
  assert(res[14].engine == 3 && res[14].kind == 1); // UpdateModelAnimationBonesEx
  assert(res[15].engine == 3 && res[15].kind == 4); // LoadModelAnimationsGLTF
  // Generic
  assert(res[16].engine == 4 && res[16].kind == 1);
  assert(res[17].engine == 4 && res[17].kind == 2);
  assert(res[18].engine == 4 && res[18].kind == 2);
  assert(res[19].engine == 4 && res[19].kind == 2);
  assert(res[20].engine == 4 && res[20].kind == 4);
  // Negatives + non-Unreal generic attribution
  assert(res[21].engine == 0 && res[21].kind == 0); // printf
  assert(res[22].engine == 0 && res[22].kind == 0); // bonehead_flag
  assert(res[23].engine == 0 && res[23].kind == 0); // my_boneMatrices_v2
  assert(res[24].engine == 0 && res[24].kind == 0); // target_bones
  assert(res[25].engine == 4 && res[25].kind == 2); // CustomSkeleton::GetBoneMatrix -> generic
  assert(res[26].engine == 0 && res[26].kind == 0); // empty

  // Boundary / invalid argument checks
  alignas(8) uint8_t tiny[32] = {};
  assert(hex_auto_bone_coords(nullptr, 32, 0, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_bone_coords(tiny, 32, 1, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_bone_coords(tiny, 32, 20, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_bone_coords(tiny, 16, 0, 8, 2) == HEX_ERR_INVALID_ARG);
  auto* e = reinterpret_cast<uint32_t*>(tiny + 8);
  e[0] = 4;
  e[1] = 8;
  assert(hex_auto_bone_coords(tiny, 32, 8, 16, 1) == HEX_ERR_INVALID_ARG);

  // Itanium mangled name + newly recovered raylib ARM64 symbols
  {
    const std::vector<std::string> extra_names = {
        "_ZN21USkinnedMeshComponent13GetBoneMatrixEi",
        "BuildPoseFromParentJoints",
        "LoadBoneInfoGLTF.isra.0",
        "boneNormalMatrices.0",
        "vertexBoneWeights",
        "_Z16GetBoneMatrixFooi",
    };
    const auto er = run_batch(extra_names);
    assert(er[0].engine == 2 && er[0].kind == 2); // unreal boneMatrix (mangled)
    assert(er[1].engine == 3 && er[1].kind == 1); // BuildPoseFromParentJoints
    assert(er[2].engine == 3 && er[2].kind == 3); // LoadBoneInfoGLTF.isra.0
    assert(er[3].engine == 3 && er[3].kind == 2); // boneNormalMatrices.0
    assert(er[4].engine == 4 && er[4].kind == 4); // vertexBoneWeights
    assert(er[5].engine == 0 && er[5].kind == 0); // mangled false-positive guard
  }

  std::puts("test_auto_bone_coords_native: PASS");
  return 0;
}
