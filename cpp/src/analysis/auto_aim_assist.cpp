#include "hex_abi.hpp"
#include "auto_graphics_text.hpp"

#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif

namespace {

using U = uint32_t;
using B = uint8_t;

enum AimEngine : U {
  kEngineNone = 0,
  kEngineUnity = 1,
  kEngineUnreal = 2,
  kEngineGeneric = 3,
};

enum AimKind : U {
  kKindNone = 0,
  kKindAimAssistCore = 1,
  kKindAimMagnetism = 2,
  kKindAimFriction = 3,
  kKindAimGeometry = 4,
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
         has_tok(s, len, "UPlayerInput") ||
         has_tok(s, len, "UAimAssistTargetManagerComponent") ||
         has_tok(s, len, "UAimAssistInputModifier") ||
         has_tok(s, len, "FAimAssistSettings") ||
         has_tok(s, len, "FAimAssistFilter") ||
         has_tok(s, len, "FAimAssistTargetOptions") ||
         has_tok(s, len, "ULyraAimAssistTargetComponent");
}

inline bool has_unity_context(const B* s, U len) {
  return has_tok(s, len, "UnityEngine") ||
         has_tok(s, len, "Cinemachine");
}

struct Match {
  U engine;
  U kind;
};

// Classifies aim-assist settings, magnetism/adhesion, friction/slowdown,
// and cone/range/FOV geometry symbols and strings.
// Intentionally excludes bare generic tokens (`Friction`, `Magnetism`,
// `Slowdown`, `FOV`, `Range`, `Radius`, `Sensitivity`, `Assist`) to prevent
// false positives on physics, camera, or UI code.
Match classify_aim_assist_name(const B* s, U len) {
  if (!s || len == 0) return {kEngineNone, kKindNone};

  const bool is_unreal = has_unreal_context(s, len);
  const bool is_unity = has_unity_context(s, len);
  const U resolved_engine = is_unreal ? kEngineUnreal : (is_unity ? kEngineUnity : kEngineGeneric);

  // 1. Geometry: FOV, cone, angle, range, radius
  if (has_tok(s, len, "AimAssistRange") ||
      has_tok(s, len, "AimAssistMaxRange") ||
      has_tok(s, len, "AimAssistDistance") ||
      has_tok(s, len, "AimAssistAngle") ||
      has_tok(s, len, "AimAssistFOV") ||
      has_tok(s, len, "AimAssistFov") ||
      has_tok(s, len, "AimAssistCone") ||
      has_tok(s, len, "AimAssistRadius") ||
      has_tok(s, len, "InnerAimAssistRadius") ||
      has_tok(s, len, "OuterAimAssistRadius") ||
      has_tok(s, len, "MagnetismRange") ||
      has_tok(s, len, "MagnetismRadius") ||
      has_tok(s, len, "MagnetismAngle") ||
      has_tok(s, len, "ReticleFrictionRange") ||
      has_tok(s, len, "aim_assist_range") ||
      has_tok(s, len, "aim_assist_fov") ||
      has_tok(s, len, "aim_assist_angle")) {
    return {resolved_engine, kKindAimGeometry};
  }

  // 2. Magnetism / adhesion / sticky aim / auto-aim pull / lock-on
  if (has_tok(s, len, "AimMagnetism") ||
      has_tok(s, len, "AimAssistMagnetism") ||
      has_tok(s, len, "MagnetismStrength") ||
      has_tok(s, len, "StickyAim") ||
      has_tok(s, len, "StickyAimStrength") ||
      has_tok(s, len, "AutoAim") ||
      has_tok(s, len, "AutoAimStrength") ||
      has_tok(s, len, "AimLock") ||
      has_tok(s, len, "LockOnAssist") ||
      has_tok(s, len, "TrackingAssist") ||
      has_tok(s, len, "AimAssistPull") ||
      has_tok(s, len, "AimAssistSnap") ||
      has_tok(s, len, "SnapAim") ||
      has_tok(s, len, "AimAssistAdhesion") ||
      has_tok(s, len, "ReticleAdhesion") ||
      has_tok(s, len, "TargetAdhesion") ||
      has_tok(s, len, "aim_magnetism") ||
      has_tok(s, len, "sticky_aim") ||
      has_tok(s, len, "auto_aim")) {
    return {resolved_engine, kKindAimMagnetism};
  }

  // 3. Friction / slowdown / strength / damping multipliers
  if (has_tok(s, len, "AimFriction") ||
      has_tok(s, len, "ReticleFriction") ||
      has_tok(s, len, "AimAssistFriction") ||
      has_tok(s, len, "AimSlowdown") ||
      has_tok(s, len, "AimAssistSlowdown") ||
      has_tok(s, len, "AimAssistDamping") ||
      has_tok(s, len, "AimAssistStrength") ||
      has_tok(s, len, "AimAssistWeight") ||
      has_tok(s, len, "AimAssistScale") ||
      has_tok(s, len, "AimAssistFactor") ||
      has_tok(s, len, "AimAssistSensitivity") ||
      has_tok(s, len, "aim_friction") ||
      has_tok(s, len, "aim_slowdown") ||
      has_tok(s, len, "aim_assist_strength")) {
    return {resolved_engine, kKindAimFriction};
  }

  // 4. Core aim-assist settings, toggles, and entry points
  if (has_tok(s, len, "bEnableAimAssist") ||
      has_tok(s, len, "UAimAssistTargetManagerComponent") ||
      has_tok(s, len, "UAimAssistInputModifier") ||
      has_tok(s, len, "FAimAssistSettings") ||
      has_tok(s, len, "FAimAssistFilter") ||
      has_tok(s, len, "FAimAssistTargetOptions") ||
      has_tok(s, len, "ULyraAimAssistTargetComponent")) {
    return {kEngineUnreal, kKindAimAssistCore};
  }
  if (has_tok(s, len, "AimAssist") ||
      has_tok(s, len, "aimAssist") ||
      has_tok(s, len, "aim_assist") ||
      has_tok(s, len, "AimAssistEnabled") ||
      has_tok(s, len, "enableAimAssist") ||
      has_tok(s, len, "SetAimAssistEnabled") ||
      has_tok(s, len, "IsAimAssistEnabled") ||
      has_tok(s, len, "AimAssistSettings") ||
      has_tok(s, len, "AimAssistConfig") ||
      has_tok(s, len, "UpdateAimAssist") ||
      has_tok(s, len, "ApplyAimAssist") ||
      has_tok(s, len, "CalcAimAssist") ||
      has_tok(s, len, "ComputeAimAssist") ||
      has_tok(s, len, "ProcessAimAssist")) {
    return {resolved_engine, kKindAimAssistCore};
  }

  return {kEngineNone, kKindNone};
}

}  // namespace

/**
 * Batch classifier for 3D game aim-assist parameters, settings, and logic symbols/strings.
 *
 * Buffer layout (base 8-byte aligned, offsets/total 4-byte aligned):
 *   [0 .. entries_offset)        : concatenated UTF-8 name bytes
 *   [entries_offset .. out_off)  : uint32_t[item_count * 2] = { byte_offset, byte_len }
 *   [out_off .. total_bytes)     : uint32_t[item_count * 2] = { engine_id, kind_id }
 *
 * engine_id: 0=none, 1=unity, 2=unreal, 3=generic
 * kind_id  : 0=none, 1=aimAssistCore, 2=aimMagnetism, 3=aimFriction, 4=aimGeometry
 */
extern "C" HEX_WASM_EXPORT("hex_auto_aim_assist")
HexStatus hex_auto_aim_assist(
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
    const Match m = classify_aim_assist_name(buf + off, len);
    out[i * 2] = m.engine;
    out[i * 2 + 1] = m.kind;
  }

  return HEX_OK;
}
