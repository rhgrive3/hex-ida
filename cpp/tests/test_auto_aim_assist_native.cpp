#include "hex_abi.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

extern "C" HexStatus hex_auto_aim_assist(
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

  const HexStatus st = hex_auto_aim_assist(buf.data(), total, entries_off, out_off, item_count);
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
      // Unreal (demangled + Itanium mangled)
      "FAimAssistSettings",
      "bEnableAimAssist",
      "UAimAssistTargetManagerComponent::AimAssistRange",
      "_ZN17APlayerController14ApplyAimAssistEf",
      "_ZN18FAimAssistSettings17AimAssistStrengthE",
      // Unity
      "UnityEngine::AimAssistSettings",
      "_ZN11UnityEngine11Cinemachine11AimFrictionEv",
      // Generic across all 4 kinds
      "AimAssist",
      "UpdateAimAssist",
      "AimMagnetism",
      "StickyAimStrength",
      "ReticleAdhesion",
      "AimFriction",
      "ReticleFriction",
      "AimAssistSlowdown",
      "AimAssistStrength",
      "AimAssistFOV",
      "AimAssistRange",
      "MagnetismRadius",
      "aim_assist_strength",
      // Negative controls (generic physics/camera/UI terms must NOT match)
      "Friction",
      "Magnetism",
      "Slowdown",
      "FOV",
      "Range",
      "Radius",
      "Sensitivity",
      "Assist",
      "Physics::Friction",
      "Camera::FOV",
      "myAimAssistHelper",
      "_Z17myAimAssistHelperv",
      "printf",
      "",
  };

  const auto res = run_batch(names);
  // engine: 1=unity, 2=unreal, 3=generic
  // kind  : 1=aimAssistCore, 2=aimMagnetism, 3=aimFriction, 4=aimGeometry
  assert(res[0].engine == 2 && res[0].kind == 1);   // FAimAssistSettings
  assert(res[1].engine == 2 && res[1].kind == 1);   // bEnableAimAssist
  assert(res[2].engine == 2 && res[2].kind == 4);   // UAimAssistTargetManagerComponent::AimAssistRange
  assert(res[3].engine == 2 && res[3].kind == 1);   // _ZN17APlayerController14ApplyAimAssistEf
  assert(res[4].engine == 2 && res[4].kind == 3);   // _ZN18FAimAssistSettings17AimAssistStrengthE
  assert(res[5].engine == 1 && res[5].kind == 1);   // UnityEngine::AimAssistSettings
  assert(res[6].engine == 1 && res[6].kind == 3);   // _ZN11UnityEngine11Cinemachine11AimFrictionEv
  assert(res[7].engine == 3 && res[7].kind == 1);   // AimAssist
  assert(res[8].engine == 3 && res[8].kind == 1);   // UpdateAimAssist
  assert(res[9].engine == 3 && res[9].kind == 2);   // AimMagnetism
  assert(res[10].engine == 3 && res[10].kind == 2); // StickyAimStrength
  assert(res[11].engine == 3 && res[11].kind == 2); // ReticleAdhesion
  assert(res[12].engine == 3 && res[12].kind == 3); // AimFriction
  assert(res[13].engine == 3 && res[13].kind == 3); // ReticleFriction
  assert(res[14].engine == 3 && res[14].kind == 3); // AimAssistSlowdown
  assert(res[15].engine == 3 && res[15].kind == 3); // AimAssistStrength
  assert(res[16].engine == 3 && res[16].kind == 4); // AimAssistFOV
  assert(res[17].engine == 3 && res[17].kind == 4); // AimAssistRange
  assert(res[18].engine == 3 && res[18].kind == 4); // MagnetismRadius
  assert(res[19].engine == 3 && res[19].kind == 3); // aim_assist_strength
  // Negatives
  for (size_t i = 20; i < res.size(); ++i) {
    assert(res[i].engine == 0 && res[i].kind == 0);
  }

  // Boundary / invalid argument rejections & zero partial writes on invalid later entry
  alignas(8) uint8_t tiny[64] = {};
  assert(hex_auto_aim_assist(nullptr, 32, 0, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_aim_assist(tiny, 32, 1, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_aim_assist(tiny, 32, 20, 16, 1) == HEX_ERR_INVALID_ARG);
  assert(hex_auto_aim_assist(tiny, 16, 0, 8, 2) == HEX_ERR_INVALID_ARG);
  std::memcpy(tiny, "AimAssist", 9);
  auto* e2 = reinterpret_cast<uint32_t*>(tiny + 16);
  e2[0] = 0;
  e2[1] = 9;
  e2[2] = 12;
  e2[3] = 8; // 12 + 8 > 16
  auto* o2 = reinterpret_cast<uint32_t*>(tiny + 32);
  o2[0] = 0xdeadbeefu;
  o2[1] = 0xcafebabeu;
  assert(hex_auto_aim_assist(tiny, 64, 16, 32, 2) == HEX_ERR_INVALID_ARG);
  assert(o2[0] == 0xdeadbeefu && o2[1] == 0xcafebabeu);

  // Precedence & Mach-O __Z mangling check
  {
    const std::vector<std::string> extra = {
        "FAimAssistSettings::AimAssistRange",
        "__ZN17APlayerController14ApplyAimAssistEf",
    };
    const auto er = run_batch(extra);
    assert(er[0].engine == 2 && er[0].kind == 4); // unreal + aimGeometry
    assert(er[1].engine == 2 && er[1].kind == 1); // unreal + aimAssistCore (Mach-O __Z)
  }

  std::puts("test_auto_aim_assist_native: PASS");
  return 0;
}
