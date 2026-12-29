#include "hex_abi.hpp"
#include "auto_graphics_text.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using B = uint8_t;

enum VisEngine : U {
  kEngineNone = 0,
  kEngineUnity = 1,
  kEngineUnreal = 2,
  kEngineGl = 3,
  kEngineMetal = 4,
  kEngineD3d = 5,
  kEngineVulkan = 6,
  kEngineRaylib = 7,
  kEngineGeneric = 8,
};

enum VisKind : U {
  kKindNone = 0,
  kKindOcclusionQuery = 1,
  kKindFrustumCull = 2,
  kKindLineOfSight = 3,
  kKindVisibilityState = 4,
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

bool itanium_mangled_match_gl_api(const B* s, U len, const char* base, size_t blen) {
  if (blen == 0 || blen > len) return false;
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
        if (val == blen && hex::graphics::equal_bytes(s + j, base, blen)) return true;
        if (val == blen + 1 && s[j] == '_' && hex::graphics::equal_bytes(s + j + 1, base, blen)) return true;
        if (val == blen + 5 && hex::graphics::equal_bytes(s + j, "glad_", 5) && hex::graphics::equal_bytes(s + j + 5, base, blen)) return true;
        if (val == blen + 6 && hex::graphics::equal_bytes(s + j, "_glad_", 6) && hex::graphics::equal_bytes(s + j + 6, base, blen)) return true;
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

bool match_gl_api(const B* s, U len, const char* base, size_t blen) {
  if (blen > len) return false;
  if (itanium_mangled_match_gl_api(s, len, base, blen)) return true;
  for (U i = 0; i <= len - blen; ++i) {
    if (!hex::graphics::equal_bytes(s + i, base, blen)) continue;
    const bool right_ok = (i + blen == len) || !is_ident_char(s[i + blen]);
    if (!right_ok) continue;
    if (i == 0 || !is_ident_char(s[i - 1])) return true;
    if (i >= 1 && s[i - 1] == '_' && (i == 1 || !is_ident_char(s[i - 2]))) return true;
    if (i >= 5 && hex::graphics::equal_bytes(s + i - 5, "glad_", 5)) {
      if (i == 5 || !is_ident_char(s[i - 6])) return true;
      if (i >= 6 && s[i - 6] == '_' && (i == 6 || !is_ident_char(s[i - 7]))) return true;
    }
  }
  return false;
}

inline bool has_unreal_context(const B* s, U len) {
  return has_tok(s, len, "AController") ||
         has_tok(s, len, "APlayerController") ||
         has_tok(s, len, "UWorld") ||
         has_tok(s, len, "UPrimitiveComponent") ||
         has_tok(s, len, "USceneComponent") ||
         has_tok(s, len, "AActor");
}

inline bool has_unity_context(const B* s, U len) {
  return has_tok(s, len, "UnityEngine") ||
         has_tok(s, len, "GeometryUtility");
}

inline bool has_occlusion_context(const B* s, U len) {
  return has_tok(s, len, "Occlusion") ||
         has_tok(s, len, "occlusion") ||
         has_tok(s, len, "Visibility") ||
         has_tok(s, len, "visibility") ||
         has_tok(s, len, "SAMPLES_PASSED") ||
         has_tok(s, len, "GL_SAMPLES_PASSED") ||
         has_tok(s, len, "GL_ANY_SAMPLES_PASSED") ||
         has_tok(s, len, "VK_QUERY_TYPE_OCCLUSION");
}

struct Match {
  U engine;
  U kind;
};

// Classifies visibility / occlusion culling / line-of-sight symbols and strings
// across OpenGL/GLES, Metal, Direct3D, Vulkan, Unity, Unreal, raylib, and generic 3D.
Match classify_visibility_name(const B* s, U len) {
  if (!s || len == 0) return {kEngineNone, kKindNone};

  const bool is_unreal = has_unreal_context(s, len);
  const bool is_unity = has_unity_context(s, len);

  const bool has_occ_ctx = has_occlusion_context(s, len);

  // OpenGL / OpenGL ES occlusion queries (bare glBeginQuery/glEndQuery require occlusion context
  // to avoid matching GPU timer/transform-feedback queries such as GL_TIME_ELAPSED).
  if (has_tok(s, len, "GL_ANY_SAMPLES_PASSED") ||
      has_tok(s, len, "GL_SAMPLES_PASSED") ||
      has_tok(s, len, "GL_ANY_SAMPLES_PASSED_CONSERVATIVE") ||
      has_tok(s, len, "GLAD_GL_ARB_occlusion_query") ||
      has_tok(s, len, "GLAD_GL_ARB_occlusion_query2") ||
      has_tok(s, len, "GL_ARB_occlusion_query") ||
      (has_occ_ctx && (match_gl_api(s, len, "glBeginQuery", 12) ||
                       match_gl_api(s, len, "glEndQuery", 10) ||
                       match_gl_api(s, len, "glGetQueryObjectuiv", 19)))) {
    return {kEngineGl, kKindOcclusionQuery};
  }

  // Metal visibility result / occlusion queries
  if (has_tok(s, len, "setVisibilityResultMode") ||
      has_tok(s, len, "MTLVisibilityResultMode") ||
      has_tok(s, len, "visibilityResultBuffer")) {
    return {kEngineMetal, kKindOcclusionQuery};
  }

  // Direct3D occlusion queries
  if (has_tok(s, len, "D3D11_QUERY_OCCLUSION") ||
      has_tok(s, len, "D3D11_QUERY_OCCLUSION_PREDICATE") ||
      has_tok(s, len, "D3D12_QUERY_TYPE_OCCLUSION") ||
      has_tok(s, len, "D3D12_QUERY_TYPE_BINARY_OCCLUSION")) {
    return {kEngineD3d, kKindOcclusionQuery};
  }

  // Vulkan occlusion queries (bare vkCmdBeginQuery/vkCmdEndQuery require occlusion context
  // to avoid matching timestamp or pipeline-statistics queries).
  if (has_tok(s, len, "VK_QUERY_TYPE_OCCLUSION") ||
      (has_occ_ctx && (has_tok(s, len, "vkCmdBeginQuery") ||
                       has_tok(s, len, "vkCmdEndQuery")))) {
    return {kEngineVulkan, kKindOcclusionQuery};
  }

  // Unreal Engine visibility & line-of-sight
  if (has_tok(s, len, "LineOfSightTo") ||
      has_tok(s, len, "LineTraceSingleByChannel") ||
      has_tok(s, len, "LineTraceSingleByObjectType") ||
      has_tok(s, len, "LineTraceSingleByProfile")) {
    return {kEngineUnreal, kKindLineOfSight};
  }
  if (has_tok(s, len, "WasRecentlyRendered") ||
      has_tok(s, len, "bHiddenInGame") ||
      has_tok(s, len, "SetActorHiddenInGame")) {
    return {kEngineUnreal, kKindVisibilityState};
  }
  if (has_tok(s, len, "HZBOcclusion")) {
    return {kEngineUnreal, kKindOcclusionQuery};
  }
  if (has_tok(s, len, "OcclusionQueries")) {
    return {is_unreal ? kEngineUnreal : kEngineGeneric, kKindOcclusionQuery};
  }

  // Unity visibility / frustum / linecast
  if (has_tok(s, len, "TestPlanesAABB") || has_tok(s, len, "CalculateFrustumPlanes")) {
    return {kEngineUnity, kKindFrustumCull};
  }
  if (has_tok(s, len, "OnBecameVisible") || has_tok(s, len, "OnBecameInvisible")) {
    return {kEngineUnity, kKindVisibilityState};
  }
  if (is_unity && (has_tok(s, len, "Linecast") || has_tok(s, len, "Raycast") ||
                   has_tok(s, len, "get_isVisible"))) {
    return {kEngineUnity, has_tok(s, len, "get_isVisible") ? kKindVisibilityState : kKindLineOfSight};
  }

  // raylib raycast visibility checks
  if (has_tok(s, len, "GetRayCollisionMesh") ||
      has_tok(s, len, "GetRayCollisionBox") ||
      has_tok(s, len, "GetRayCollisionSphere") ||
      has_tok(s, len, "GetRayCollisionTriangle") ||
      has_tok(s, len, "GetRayCollisionQuad")) {
    return {kEngineRaylib, kKindLineOfSight};
  }

  // Generic 3D occlusion / frustum / line-of-sight
  if (has_tok(s, len, "OcclusionQuery") || has_tok(s, len, "OcclusionCulling") ||
      has_tok(s, len, "BeginOcclusionQuery") || has_tok(s, len, "IsOccluded")) {
    return {kEngineGeneric, kKindOcclusionQuery};
  }
  if (has_tok(s, len, "FrustumCull") || has_tok(s, len, "IsInFrustum") ||
      has_tok(s, len, "CheckBoxInFrustum") || has_tok(s, len, "IntersectFrustum") ||
      has_tok(s, len, "FrustumPlanes") || has_tok(s, len, "ViewFrustum")) {
    return {kEngineGeneric, kKindFrustumCull};
  }
  if (has_tok(s, len, "CheckLineOfSight") || has_tok(s, len, "HasLineOfSight") ||
      has_tok(s, len, "IsLineOfSightClear") || has_tok(s, len, "TraceVisibility")) {
    return {is_unreal ? kEngineUnreal : kEngineGeneric, kKindLineOfSight};
  }

  // REG-3D-WORDS (auto_graphics_text.hpp): names of other engines. "Ambient
  // occlusion" is a shading effect and must not match.
  static constexpr hex::graphics::Phrase kPhrases[] = {
      {"occlusion query", kKindOcclusionQuery}, {"occlusion queries", kKindOcclusionQuery},
      {"occlusion cull", kKindOcclusionQuery}, {"occlusion culling", kKindOcclusionQuery},
      {"occlusion culled", kKindOcclusionQuery}, {"occlusion culler", kKindOcclusionQuery},
      {"occlusion test", kKindOcclusionQuery}, {"occlusion callback", kKindOcclusionQuery},
      {"cull occluders", kKindOcclusionQuery},
      {"frustum cull", kKindFrustumCull}, {"frustum culling", kKindFrustumCull},
      {"frustum culled", kKindFrustumCull}, {"frustum culler", kKindFrustumCull},
      {"frustum plane", kKindFrustumCull}, {"frustum planes", kKindFrustumCull},
      {"frustum test", kKindFrustumCull}, {"in frustum", kKindFrustumCull},
      {"view frustum", kKindFrustumCull}, {"cull frustum", kKindFrustumCull},
      {"line.of.sight", kKindLineOfSight},
  };
  if (const U kind = hex::graphics::phrase_kind(s, len, kPhrases))
    return {is_unreal ? kEngineUnreal : is_unity ? kEngineUnity : kEngineGeneric, kind};
  return {kEngineNone, kKindNone};
}

}  // namespace

/**
 * Batch classifier for 3D visibility / occlusion / frustum-culling symbols and strings.
 *
 * Buffer layout (base 8-byte aligned, offsets/total 4-byte aligned):
 *   [0 .. entries_offset)        : concatenated UTF-8 name bytes
 *   [entries_offset .. out_off)  : uint32_t[item_count * 2] = { byte_offset, byte_len }
 *   [out_off .. total_bytes)     : uint32_t[item_count * 2] = { engine_id, kind_id }
 *
 * engine_id: 0=none, 1=unity, 2=unreal, 3=gl, 4=metal, 5=d3d, 6=vulkan, 7=raylib, 8=generic
 * kind_id  : 0=none, 1=occlusionQuery, 2=frustumCull, 3=lineOfSight, 4=visibilityState
 */
extern "C" HEX_WASM_EXPORT("hex_auto_visibility")
HexStatus hex_auto_visibility(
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
    const Match m = classify_visibility_name(buf + off, len);
    out[i * 2] = m.engine;
    out[i * 2 + 1] = m.kind;
  }

  return HEX_OK;
}
