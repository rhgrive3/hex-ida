#pragma once
#include "hex_abi.hpp"

namespace hex::analysis {
// ProgramIndex.statsOf uses the scan's KIND ordinals as counter slots,
// followed by total, numeric and memory (including across page boundaries).
inline void addKindCounts(uint32_t* p, const uint8_t* bytes, uint32_t n) {
  for (uint32_t i=0;i<n;++i) if (bytes[i]<27) ++p[bytes[i]];
  p[27]+=n;
  p[28]=p[6]+p[7]+p[10]+p[11];
  p[29]=p[14]+p[15];
}
}  // namespace hex::analysis
