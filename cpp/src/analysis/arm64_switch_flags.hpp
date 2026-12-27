#pragma once
#include <stdint.h>

namespace hex::arm64 {
// B1-002/003 (arm64_switch_contracts): ADDS or FCCMP between CMP W0,#4
// and B.HI replaces NZCV. Neither switch scanner may infer five targets.
inline bool sets_nzcv_flags(uint32_t w) {
  // ADDS/SUBS imm (CMP/CMN imm)
  if ((w & 0x3F800000u) == 0x31000000u) return true;
  // ADDS/SUBS shifted/extended reg (CMP/CMN reg)
  if ((w & 0x3F000000u) == 0x2B000000u) return true;
  // ANDS imm/reg (TST)
  if ((w & 0x7F800000u) == 0x72000000u || (w & 0x7F000000u) == 0x6A000000u) return true;
  // ADCS/SBCS
  if ((w & 0x3FE0FC00u) == 0x3A000000u) return true;
  // CCMP/CCMN
  if ((w & 0x3FE00000u) == 0x3A400000u) return true;
  // FCMP/FCMPE
  if ((w & 0xFF20FC07u) == 0x1E202000u) return true;
  // FCCMP/FCCMPE, MSR NZCV and FEAT_FlagM.
  return (w & 0x5F200C00u) == 0x1E200400u ||
         (w & 0xFFFFFFE0u) == 0xD51B4200u ||
         (w & 0xFFE07C10u) == 0xBA000400u ||
         (w & 0xFFFFBC1Fu) == 0x3A00080Du ||
         w == 0xD500401Fu || w == 0xD500403Fu || w == 0xD500405Fu;
}
}  // namespace hex::arm64
