#include "hex_abi.hpp"
#include "auto_graphics_text.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using B = uint8_t;

enum DepthApi : U {
  kApiNone = 0,
  kApiD3d = 1,
  kApiGl = 2,
  kApiMetal = 3,
  kApiVulkan = 4,
};

enum DepthKind : U {
  kKindNone = 0,
  kKindDepthEnable = 1,
  kKindDepthWrite = 2,
  kKindDepthFunc = 3,
  kKindDepthStateBind = 4,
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

struct Match {
  U api;
  U kind;
};

// Note: Generic `glEnable` / `glDisable` are intentionally NOT matched by name alone
// because they also toggle non-depth capabilities such as GL_BLEND / GL_CULL_FACE
// (PR #10225 review guard). Depth-specific symbols (`GL_DEPTH_TEST`, `glDepthFunc`,
// `glDepthMask`, `glClearDepth*`, `glDepthRange*`, `rlEnableDepthTest`/`rlDisableDepthTest`,
// `DepthTest`, `ZTest`, `ZWrite`, etc.) are matched instead.
Match classify_depth_name(const B* s, U len) {
  if (!s || len == 0) return {kApiNone, kKindNone};

  // OpenGL / OpenGL ES (+ glad_ / raylib depth-specific wrappers)
  if (match_gl_api(s, len, "glDepthFunc", 11)) return {kApiGl, kKindDepthFunc};
  if (match_gl_api(s, len, "glDepthMask", 11) ||
      match_gl_api(s, len, "glClearDepth", 12) ||
      match_gl_api(s, len, "glClearDepthf", 13) ||
      match_gl_api(s, len, "glDepthRange", 12) ||
      match_gl_api(s, len, "glDepthRangef", 13)) {
    return {kApiGl, kKindDepthWrite};
  }
  if (has_tok(s, len, "GL_DEPTH_TEST") ||
      has_tok(s, len, "rlEnableDepthTest") || has_tok(s, len, "rlDisableDepthTest")) {
    return {kApiGl, kKindDepthEnable};
  }
  if (has_tok(s, len, "rlEnableDepthMask") || has_tok(s, len, "rlDisableDepthMask")) {
    return {kApiGl, kKindDepthWrite};
  }

  // Metal (Objective-C / Swift selectors & descriptor properties — exact token boundaries)
  if (has_tok(s, len, "setDepthCompareFunction") || has_tok(s, len, "depthCompareFunction")) {
    return {kApiMetal, kKindDepthFunc};
  }
  if (has_tok(s, len, "setDepthWriteEnabled") || has_tok(s, len, "isDepthWriteEnabled") ||
      has_tok(s, len, "depthWriteEnabled")) {
    return {kApiMetal, kKindDepthWrite};
  }
  if (has_tok(s, len, "setDepthStencilState") || has_tok(s, len, "MTLDepthStencilDescriptor") ||
      has_tok(s, len, "MTLDepthStencilState") || has_tok(s, len, "newDepthStencilStateWithDescriptor")) {
    return {kApiMetal, kKindDepthStateBind};
  }

  // Direct3D 11 / 12 & shader depth-test / z-buffer state tokens
  if (has_tok(s, len, "OMSetDepthStencilState") || has_tok(s, len, "CreateDepthStencilState") ||
      has_tok(s, len, "D3D11_DEPTH_STENCIL_DESC") || has_tok(s, len, "D3D12_DEPTH_STENCIL_DESC") ||
      has_tok(s, len, "OMSetDepthBounds")) {
    return {kApiD3d, kKindDepthStateBind};
  }
  if (has_tok(s, len, "DepthEnable") || has_tok(s, len, "DepthTest") || has_tok(s, len, "ZTest")) {
    return {kApiD3d, kKindDepthEnable};
  }
  if (has_tok(s, len, "DepthWriteMask") || has_tok(s, len, "ZWrite")) {
    return {kApiD3d, kKindDepthWrite};
  }
  if (has_tok(s, len, "DepthFunc")) return {kApiD3d, kKindDepthFunc};

  // Vulkan
  if (has_tok(s, len, "vkCmdSetDepthTestEnable") || has_tok(s, len, "depthTestEnable") ||
      has_tok(s, len, "vkCmdSetDepthBoundsTestEnable") || has_tok(s, len, "depthBoundsTestEnable")) {
    return {kApiVulkan, kKindDepthEnable};
  }
  if (has_tok(s, len, "vkCmdSetDepthWriteEnable") || has_tok(s, len, "depthWriteEnable") ||
      has_tok(s, len, "vkCmdSetDepthBounds") || has_tok(s, len, "vkCmdSetDepthBias")) {
    return {kApiVulkan, kKindDepthWrite};
  }
  if (has_tok(s, len, "vkCmdSetDepthCompareOp") || has_tok(s, len, "depthCompareOp")) {
    return {kApiVulkan, kKindDepthFunc};
  }
  if (has_tok(s, len, "VkPipelineDepthStencilStateCreateInfo")) {
    return {kApiVulkan, kKindDepthStateBind};
  }

  return {kApiNone, kKindNone};
}

}  // namespace

/**
 * Batch classifier for graphics depth-state & depth-test symbols/imports/strings.
 *
 * Buffer layout (base 8-byte aligned, offsets/total 4-byte aligned):
 *   [0 .. entries_offset)        : concatenated UTF-8 name bytes
 *   [entries_offset .. out_off)  : uint32_t[item_count * 2] = { byte_offset, byte_len }
 *   [out_off .. total_bytes)     : uint32_t[item_count * 2] = { api_id, kind_id }
 *
 * api_id : 0=none, 1=d3d, 2=gl, 3=metal, 4=vulkan
 * kind_id: 0=none, 1=depthEnable, 2=depthWrite, 3=depthFunc, 4=depthStateBind
 */
extern "C" HEX_WASM_EXPORT("hex_auto_depth_state")
HexStatus hex_auto_depth_state(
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
    const Match m = classify_depth_name(buf + off, len);
    out[i * 2] = m.api;
    out[i * 2 + 1] = m.kind;
  }

  return HEX_OK;
}
