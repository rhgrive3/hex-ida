#include "hex_abi.hpp"
#include "auto_graphics_text.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using B = uint8_t;

enum VpEngine : U {
  kEngineNone = 0,
  kEngineUnity = 1,
  kEngineUnreal = 2,
  kEngineRaylib = 3,
  kEngineDirectX = 4,
  kEngineGlm = 5,
  kEngineGeneric = 6,
};

enum VpKind : U {
  kKindNone = 0,
  kKindWorldToScreen = 1,
  kKindViewMatrix = 2,
  kKindProjectionMatrix = 3,
  kKindViewProjMatrix = 4,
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
  return has_tok(s, len, "APlayerController") ||
         has_tok(s, len, "UGameplayStatics") ||
         has_tok(s, len, "FSceneView") ||
         has_tok(s, len, "FViewMatrices") ||
         has_tok(s, len, "ULocalPlayer");
}

inline bool has_unity_context(const B* s, U len) {
  return has_tok(s, len, "UnityEngine");
}

struct Match {
  U engine;
  U kind;
};

// Classifies 3D View / Projection / MVP matrix & WorldToScreen projection symbols
// across Unity, Unreal, raylib, DirectXMath, GLM, and generic 3D engines.
Match classify_view_proj_name(const B* s, U len) {
  if (!s || len == 0) return {kEngineNone, kKindNone};

  const bool is_unreal = has_unreal_context(s, len);
  const bool is_unity = has_unity_context(s, len);

  // Unreal Engine projection & view matrices
  if (has_tok(s, len, "ProjectWorldLocationToScreen") ||
      has_tok(s, len, "ProjectWorldToScreen") ||
      has_tok(s, len, "DeprojectScreenPositionToWorld")) {
    return {kEngineUnreal, kKindWorldToScreen};
  }

  // Unity Camera projection / view matrices
  if (has_tok(s, len, "WorldToScreenPoint") ||
      has_tok(s, len, "WorldToViewportPoint") ||
      has_tok(s, len, "ScreenToWorldPoint")) {
    return {kEngineUnity, kKindWorldToScreen};
  }
  if (has_tok(s, len, "get_worldToCameraMatrix") || has_tok(s, len, "set_worldToCameraMatrix")) {
    return {kEngineUnity, kKindViewMatrix};
  }
  if (has_tok(s, len, "get_projectionMatrix") || has_tok(s, len, "set_projectionMatrix") ||
      has_tok(s, len, "GetGPUProjectionMatrix")) {
    return {kEngineUnity, kKindProjectionMatrix};
  }

  // raylib camera & projection matrix APIs
  if (has_tok(s, len, "GetWorldToScreen") || has_tok(s, len, "GetWorldToScreenEx")) {
    return {kEngineRaylib, kKindWorldToScreen};
  }
  if (has_tok(s, len, "GetCameraMatrix") || has_tok(s, len, "MatrixLookAt") ||
      has_tok(s, len, "rlGetMatrixModelview") || has_tok(s, len, "rlSetMatrixModelview")) {
    return {kEngineRaylib, kKindViewMatrix};
  }
  if (has_tok(s, len, "MatrixPerspective") || has_tok(s, len, "MatrixOrtho") ||
      has_tok(s, len, "MatrixFrustum") || has_tok(s, len, "rlFrustum") ||
      has_tok(s, len, "rlGetMatrixProjection") || has_tok(s, len, "rlGetMatrixProjectionStereo") ||
      has_tok(s, len, "rlSetMatrixProjection") || has_tok(s, len, "rlSetMatrixProjectionStereo")) {
    return {kEngineRaylib, kKindProjectionMatrix};
  }

  // DirectXMath
  if (has_tok(s, len, "XMMatrixLookAtLH") || has_tok(s, len, "XMMatrixLookAtRH") ||
      has_tok(s, len, "XMMatrixLookToLH") || has_tok(s, len, "XMMatrixLookToRH")) {
    return {kEngineDirectX, kKindViewMatrix};
  }
  if (has_tok(s, len, "XMMatrixPerspectiveFovLH") || has_tok(s, len, "XMMatrixPerspectiveFovRH") ||
      has_tok(s, len, "XMMatrixOrthographicLH") || has_tok(s, len, "XMMatrixOrthographicRH")) {
    return {kEngineDirectX, kKindProjectionMatrix};
  }

  // GLM (only when `glm` namespace token is present to avoid matching generic English words)
  if (has_tok(s, len, "glm")) {
    if (has_tok(s, len, "lookAt") || has_tok(s, len, "lookAtRH") || has_tok(s, len, "lookAtLH")) {
      return {kEngineGlm, kKindViewMatrix};
    }
    if (has_tok(s, len, "perspective") || has_tok(s, len, "perspectiveRH") ||
        has_tok(s, len, "perspectiveLH") || has_tok(s, len, "ortho")) {
      return {kEngineGlm, kKindProjectionMatrix};
    }
  }

  // Generic 3D engines / shader uniforms
  if (has_tok(s, len, "WorldToScreen") || has_tok(s, len, "ScreenToWorld")) {
    return {is_unity ? kEngineUnity : (is_unreal ? kEngineUnreal : kEngineGeneric), kKindWorldToScreen};
  }
  if (has_tok(s, len, "ViewProjectionMatrix") || has_tok(s, len, "viewProjectionMatrix") ||
      has_tok(s, len, "ViewProjection") || has_tok(s, len, "MVPMatrix") ||
      has_tok(s, len, "ModelViewProjection") || has_tok(s, len, "mvpMatrix") ||
      has_tok(s, len, "matMVP") || has_tok(s, len, "GetViewProjectionMatrix") ||
      has_tok(s, len, "CalcViewProjectionMatrix")) {
    return {is_unreal ? kEngineUnreal : kEngineGeneric, kKindViewProjMatrix};
  }
  if (has_tok(s, len, "ViewMatrix") || has_tok(s, len, "viewMatrix") ||
      has_tok(s, len, "matView") || has_tok(s, len, "GetViewMatrix") ||
      has_tok(s, len, "CalcViewMatrix")) {
    return {is_unreal ? kEngineUnreal : kEngineGeneric, kKindViewMatrix};
  }
  if (has_tok(s, len, "ProjectionMatrix") || has_tok(s, len, "projectionMatrix") ||
      has_tok(s, len, "matProj") || has_tok(s, len, "GetProjectionMatrix") ||
      has_tok(s, len, "CalcProjectionMatrix") || has_tok(s, len, "GetCameraProjectionMatrix")) {
    return {is_unreal ? kEngineUnreal : kEngineGeneric, kKindProjectionMatrix};
  }

  if (has_tok(s, len, "FViewMatrices") || has_tok(s, len, "FSceneView")) {
    return {kEngineUnreal, kKindViewProjMatrix};
  }

  // REG-3D-WORDS (auto_graphics_text.hpp): names of other engines and of the
  // built-in matrices in a GLSL source. WorldToScreen stays a whole name
  // (myWorldToScreenHelper in test_auto_view_proj_native.cpp).
  // REG-3D-PROSE (auto-graphics-words.test.mjs): without the word "matrix" these
  // are everyday words, and an option text says "Choose the view projection of
  // the map". They count only as a name (ViewProj), not with spaces.
  static constexpr hex::graphics::Phrase kPhrases[] = {
      {"world.to.viewport", kKindWorldToScreen},
      {"view projection matrix", kKindViewProjMatrix}, {"view proj matrix", kKindViewProjMatrix},
      {"view.projection", kKindViewProjMatrix}, {"view.proj", kKindViewProjMatrix},
      {"mvp matrix", kKindViewProjMatrix},
      {"projection matrix", kKindProjectionMatrix}, {"proj matrix", kKindProjectionMatrix},
      {"projection matrices", kKindProjectionMatrix}, {"perspective matrix", kKindProjectionMatrix},
      {"view matrix", kKindViewMatrix}, {"modelview matrix", kKindViewMatrix},
      {"camera matrix", kKindViewMatrix},
  };
  if (const U kind = hex::graphics::phrase_kind(s, len, kPhrases))
    return {is_unreal ? kEngineUnreal : is_unity ? kEngineUnity : kEngineGeneric, kind};
  return {kEngineNone, kKindNone};
}

}  // namespace

/**
 * Batch classifier for 3D View / Projection / MVP matrix & WorldToScreen symbols.
 *
 * Buffer layout (base 8-byte aligned, offsets/total 4-byte aligned):
 *   [0 .. entries_offset)        : concatenated UTF-8 name bytes
 *   [entries_offset .. out_off)  : uint32_t[item_count * 2] = { byte_offset, byte_len }
 *   [out_off .. total_bytes)     : uint32_t[item_count * 2] = { engine_id, kind_id }
 *
 * engine_id: 0=none, 1=unity, 2=unreal, 3=raylib, 4=directx, 5=glm, 6=generic
 * kind_id  : 0=none, 1=worldToScreen, 2=viewMatrix, 3=projectionMatrix, 4=viewProjMatrix
 */
extern "C" HEX_WASM_EXPORT("hex_auto_view_proj")
HexStatus hex_auto_view_proj(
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
    const Match m = classify_view_proj_name(buf + off, len);
    out[i * 2] = m.engine;
    out[i * 2 + 1] = m.kind;
  }

  return HEX_OK;
}
