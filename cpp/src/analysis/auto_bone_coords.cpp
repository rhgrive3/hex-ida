#include "hex_abi.hpp"
#include "auto_graphics_text.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using B = uint8_t;

enum BoneEngine : U {
  kEngineNone = 0,
  kEngineUnity = 1,
  kEngineUnreal = 2,
  kEngineRaylib = 3,
  kEngineGeneric = 4,
};

enum BoneKind : U {
  kKindNone = 0,
  kKindBoneTransform = 1,
  kKindBoneMatrix = 2,
  kKindSkeletonRef = 3,
  kKindSkinning = 4,
};

constexpr U kMaxBatchBytes = 8u * 1024u * 1024u;
constexpr U kMaxItems = 131072u;

bool valid_block(const void* block, U bytes) {
  const auto addr = reinterpret_cast<uintptr_t>(block);
  if (!block || (addr & 7u) != 0 || (bytes & 3u) != 0 || bytes > kMaxBatchBytes) return false;
#if defined(HEX_UNIFIED_WASM)
  const auto* a = hex::runtime::shared_scratch_arena();
  if (!a) return false;
  const auto start = reinterpret_cast<uintptr_t>(a->base());
  return addr >= start && bytes <= a->used() && (addr - start) <= (a->used() - bytes);
#elif defined(__wasm__)
  return uint64_t(addr) + uint64_t(bytes) <= uint64_t(__builtin_wasm_memory_size(0)) * 65536ull;
#else
  return true;
#endif
}

inline bool is_ident_char(B c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_';
}

bool contains_exact_token(const B* s, U len, const char* needle, size_t nlen) {
  if (nlen == 0 || nlen > len) return false;
  for (U i = 0; i <= len - nlen; ++i) {
    if (!hex::graphics::equal_bytes(s + i, needle, nlen)) continue;
    const bool left_ok = (i == 0) || !is_ident_char(s[i - 1]) || hex::graphics::after_escape(s, len, i);
    const bool right_ok = (i + nlen == len) || !is_ident_char(s[i + nlen]);
    if (left_ok && right_ok) return true;
  }
  return false;
}


// Parses length-prefixed identifier tokens inside Itanium C++ ABI mangled names
// (`_Z...` / Mach-O `__Z...`). Only matches when `<decimal_len><exact chars>`
// yields a complete identifier token matching `needle` verbatim.
bool itanium_mangled_has_token(const B* s, U len, const char* needle, size_t nlen) {
  if (nlen == 0 || nlen > len) return false;
  U start = 0;
  if (len >= 3 && s[0] == '_' && s[1] == 'Z') {
    start = 2;
  } else if (len >= 4 && s[0] == '_' && s[1] == '_' && s[2] == 'Z') {
    start = 3;
  } else {
    return false;
  }

  for (U i = start; i < len; ) {
    if (s[i] >= '1' && s[i] <= '9') {
      U val = 0;
      U j = i;
      while (j < len && s[j] >= '0' && s[j] <= '9') {
        const U digit = static_cast<U>(s[j] - '0');
        if (val > 6553u || (val == 6553u && digit > 5u)) {
          val = 0;
          break;
        }
        val = val * 10u + digit;
        ++j;
      }
      if (val > 0 && j <= len && val <= len - j) {
        if (val == nlen && hex::graphics::equal_bytes(s + j, needle, nlen)) {
          return true;
        }
        i = j + val;
        continue;
      }
    }
    ++i;
  }
  return false;
}

template <size_t N>
inline bool has_tok(const B* s, U len, const char (&needle)[N]) {
  return contains_exact_token(s, len, needle, N - 1) ||
         itanium_mangled_has_token(s, len, needle, N - 1);
}

inline bool has_unreal_context(const B* s, U len) {
  return has_tok(s, len, "USkinnedMeshComponent") ||
         has_tok(s, len, "USkeletalMeshComponent") ||
         has_tok(s, len, "FBoneContainer") ||
         has_tok(s, len, "UAnimInstance") ||
         has_tok(s, len, "FAnimInstanceProxy");
}

inline bool has_unity_context(const B* s, U len) {
  return has_tok(s, len, "UnityEngine") ||
         has_tok(s, len, "SkinnedMeshRenderer") ||
         has_tok(s, len, "HumanBodyBones");
}

struct Match {
  U engine;
  U kind;
};

// Classifies symbols, selectors, and strings related to 3D bone coordinates,
// skeleton poses, and skinning matrices across Unity, Unreal, raylib, and
// generic 3D engines (glTF / Assimp / custom renderers).
// Uses exact identifier-token boundaries (`has_tok`) to avoid substring false
// positives such as `target_bones` or `resetDepthWriteEnabled`.
Match classify_bone_name(const B* s, U len) {
  if (!s || len == 0) return {kEngineNone, kKindNone};

  const bool is_unreal = has_unreal_context(s, len);
  const bool is_unity = has_unity_context(s, len);
  // #10225/5078673006: SkinnedMeshRenderer: boneWeights is Unity skinning,
  // not generic skinning or a bare skeleton. Keep unclear or conflicting
  // owners generic (test_auto_bone_coords_native.cpp, auto-bone-coords-wasm.test.mjs).
  const BoneEngine owner = is_unreal == is_unity ? kEngineGeneric
      : is_unreal ? kEngineUnreal : kEngineUnity;

  // Unreal-specific structs / fields
  if (has_tok(s, len, "BoneSpaceTransforms") || has_tok(s, len, "CachedComponentSpaceTransforms")) {
    return {kEngineUnreal, kKindBoneTransform};
  }
  if (has_tok(s, len, "ComponentToWorld")) {
    return {kEngineUnreal, kKindBoneMatrix};
  }
  if (has_tok(s, len, "GetBoneLocation") || has_tok(s, len, "GetBoneQuaternion") ||
      has_tok(s, len, "GetSocketTransform") || has_tok(s, len, "GetSocketLocation")) {
    return {owner, kKindBoneTransform};
  }
  if (has_tok(s, len, "GetBoneMatrix") || has_tok(s, len, "GetRefPoseMatrix")) {
    return {owner, kKindBoneMatrix};
  }
  if (has_tok(s, len, "GetBoneIndex") || has_tok(s, len, "GetBoneName")) {
    return {owner, kKindSkeletonRef};
  }

  // Unity (IL2CPP / Animator / SkinnedMeshRenderer / Mesh)
  if (has_tok(s, len, "GetBoneTransform")) {
    // Animator.GetBoneTransform and Mesh.GetBoneTransform are recognized
    // method pairs. The words Animator or Mesh alone are not engine evidence.
    if (!is_unreal && !is_unity && (has_tok(s, len, "Animator") || has_tok(s, len, "Mesh")))
      return {kEngineUnity, kKindBoneTransform};
    return {owner, kKindBoneTransform};
  }
  if (has_tok(s, len, "get_bindposes")) {
    return {kEngineUnity, kKindBoneMatrix};
  }
  if (has_tok(s, len, "get_boneWeights") || has_tok(s, len, "BakeMesh")) {
    return {kEngineUnity, kKindSkinning};
  }

  // raylib (rmodels.c skeletal animation APIs, including Ex / GLTF / VertexBuffers variants)
  if (has_tok(s, len, "UpdateModelAnimationBones") ||
      has_tok(s, len, "UpdateModelAnimationBonesEx") ||
      has_tok(s, len, "BuildPoseFromParentJoints") ||
      has_tok(s, len, "keyframePoses")) {
    return {kEngineRaylib, kKindBoneTransform};
  }
  if (has_tok(s, len, "LoadBoneInfoGLTF")) {
    return {kEngineRaylib, kKindSkeletonRef};
  }
  if (has_tok(s, len, "boneNormalMatrices")) {
    return {kEngineRaylib, kKindBoneMatrix};
  }
  if (has_tok(s, len, "UpdateModelAnimation") ||
      has_tok(s, len, "UpdateModelAnimationEx") ||
      has_tok(s, len, "UpdateModelAnimationVertexBuffers") ||
      has_tok(s, len, "LoadModelAnimations") ||
      has_tok(s, len, "LoadModelAnimationsGLTF")) {
    return {kEngineRaylib, kKindSkinning};
  }

  // Generic 3D engines / glTF / Assimp / shader skinning uniforms
  if (has_tok(s, len, "GetBonePosition") || has_tok(s, len, "GetBoneWorldPosition") ||
      has_tok(s, len, "bonePoses") || has_tok(s, len, "skeletonPose")) {
    return {owner, kKindBoneTransform};
  }
  if (has_tok(s, len, "boneMatrices") || has_tok(s, len, "BoneMatrices") ||
      has_tok(s, len, "jointMatrices") || has_tok(s, len, "JointMatrices") ||
      has_tok(s, len, "skinMatrices") || has_tok(s, len, "SkinningMatrices") ||
      has_tok(s, len, "inverseBindMatrices") || has_tok(s, len, "boneTransforms") ||
      has_tok(s, len, "BoneTransforms") || has_tok(s, len, "CalcBoneMatrix") ||
      has_tok(s, len, "ComputeSkinningMatrix")) {
    return {owner, kKindBoneMatrix};
  }
  if (has_tok(s, len, "boneCount") || has_tok(s, len, "boneWeights") ||
      has_tok(s, len, "vertexBoneWeights") || has_tok(s, len, "boneIndices")) {
    return {owner, kKindSkinning};
  }

  // PR #10225: owner tokens alone are fallback evidence. Do not hide
  // SkinnedMeshRenderer::BakeMesh (test_auto_bone_coords_native.cpp).
  if (has_tok(s, len, "USkinnedMeshComponent") || has_tok(s, len, "USkeletalMeshComponent") ||
      has_tok(s, len, "FBoneContainer")) {
    return {kEngineUnreal, kKindSkeletonRef};
  }
  if (has_tok(s, len, "HumanBodyBones") || has_tok(s, len, "SkinnedMeshRenderer") ||
      has_tok(s, len, "get_rootBone") || has_tok(s, len, "get_bones")) {
    return {kEngineUnity, kKindSkeletonRef};
  }
  // REG-3D-WORDS (auto_graphics_text.hpp): names of other engines. boneMatrices
  // and GetBoneMatrix stay whole names (my_boneMatrices_v2 and GetBoneMatrixFoo
  // in test_auto_bone_coords_native.cpp).
  static constexpr hex::graphics::Phrase kPhrases[] = {
      {"joint matrix", kKindBoneMatrix}, {"joint matrices", kKindBoneMatrix},
      {"skin matrix", kKindBoneMatrix}, {"skin matrices", kKindBoneMatrix},
      {"skinning matrix", kKindBoneMatrix}, {"skinning matrices", kKindBoneMatrix},
      {"inverse bind", kKindBoneMatrix},
      {"bone transform", kKindBoneTransform}, {"bone transforms", kKindBoneTransform},
      {"bone position", kKindBoneTransform}, {"bone positions", kKindBoneTransform},
      {"bone rotation", kKindBoneTransform}, {"bone rotations", kKindBoneTransform},
      {"bone orientation", kKindBoneTransform}, {"bone offset", kKindBoneTransform},
      {"bone pose", kKindBoneTransform}, {"bone override", kKindBoneTransform},
      {"bone overrides", kKindBoneTransform}, {"skeleton pose", kKindBoneTransform},
      {"bone weight", kKindSkinning}, {"bone weights", kKindSkinning},
      {"skinned mesh", kKindSkinning}, {"hw skinning", kKindSkinning},
      {"gpu skinning", kKindSkinning}, {"vertex skinning", kKindSkinning},
      {"bone index", kKindSkeletonRef}, {"bone indices", kKindSkeletonRef},
      {"bone name", kKindSkeletonRef}, {"bone count", kKindSkeletonRef},
      {"bone node", kKindSkeletonRef}, {"bone scene", kKindSkeletonRef},
      {"bone cache", kKindSkeletonRef}, {"find bone", kKindSkeletonRef},
      {"skeletal animation", kKindSkeletonRef}, {"skeletal mesh", kKindSkeletonRef},
      {"skeletal model", kKindSkeletonRef}, {"skeleton instance", kKindSkeletonRef},
      {"parent skeleton", kKindSkeletonRef},
  };
  if (const U kind = hex::graphics::phrase_kind(s, len, kPhrases)) return {owner, kind};
  return {kEngineNone, kKindNone};
}

}  // namespace

/**
 * Batch classifier for 3D bone-coordinate / skeleton / skinning symbols and strings.
 *
 * Buffer layout (base 8-byte aligned, offsets/total 4-byte aligned):
 *   [0 .. entries_offset)        : concatenated UTF-8 name bytes
 *   [entries_offset .. out_off)  : uint32_t[item_count * 2] = { byte_offset, byte_len }
 *   [out_off .. total_bytes)     : uint32_t[item_count * 2] = { engine_id, kind_id }
 *
 * engine_id: 0=none, 1=unity, 2=unreal, 3=raylib, 4=generic
 * kind_id  : 0=none, 1=boneTransform, 2=boneMatrix, 3=skeletonRef, 4=skinning
 */
extern "C" HEX_WASM_EXPORT("hex_auto_bone_coords")
HexStatus hex_auto_bone_coords(
    B* buf,
    U total_bytes,
    U entries_offset,
    U out_offset,
    U item_count) {
  if (!valid_block(buf, total_bytes)) return HEX_ERR_INVALID_ARG;
  if (item_count > kMaxItems) return HEX_ERR_INVALID_ARG;
  if ((entries_offset & 3u) != 0 || (out_offset & 3u) != 0) return HEX_ERR_INVALID_ARG;
  if (entries_offset > out_offset || out_offset > total_bytes) return HEX_ERR_INVALID_ARG;

  const uint64_t table_bytes = uint64_t(item_count) * 8ull;
  if (uint64_t(entries_offset) + table_bytes > uint64_t(out_offset)) return HEX_ERR_INVALID_ARG;
  if (uint64_t(out_offset) + table_bytes > uint64_t(total_bytes)) return HEX_ERR_INVALID_ARG;

  const U* entries = reinterpret_cast<const U*>(buf + entries_offset);
  U* out = reinterpret_cast<U*>(buf + out_offset);

  // Pre-validate all entry spans before writing `out` (no partial writes on error).
  for (U i = 0; i < item_count; ++i) {
    const U off = entries[i * 2];
    const U len = entries[i * 2 + 1];
    if (uint64_t(off) + uint64_t(len) > uint64_t(entries_offset)) {
      return HEX_ERR_INVALID_ARG;
    }
  }

  for (U i = 0; i < item_count; ++i) {
    const U off = entries[i * 2];
    const U len = entries[i * 2 + 1];
    const Match m = classify_bone_name(buf + off, len);
    out[i * 2] = m.engine;
    out[i * 2 + 1] = m.kind;
  }

  return HEX_OK;
}
