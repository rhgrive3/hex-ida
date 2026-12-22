#pragma once
#include <stdint.h>

namespace hex::decompiler::ir {

enum SubscriptPlan { kByteAddress, kUxtwIndex, kSxtwIndex, kPreviousSlot };

// REG-IR-WINDEX: a full X register can have dirty upper bits. Only recover
// an exact W extension at the element's scale, or an aligned LDUR/STUR slot.
// See tools/validation/ir-subscript-proof.py and test_ir_c_semantics_native.
constexpr SubscriptPlan subscript_plan(unsigned bytes, unsigned shift, unsigned extension_bits,
                                      bool sign, int64_t delta) {
  if (bytes != 1 && bytes != 2 && bytes != 4 && bytes != 8) return kByteAddress;
  if (extension_bits == 32 && shift <= 3 && (1u << shift) == bytes && delta == 0)
    return sign ? kSxtwIndex : kUxtwIndex;
  if (!extension_bits && !shift && !sign && delta >= -256 && delta < 0 && delta % bytes == 0)
    return kPreviousSlot;
  return kByteAddress;
}

constexpr int64_t negative_subscript(int64_t delta, unsigned bytes) {
  return delta / static_cast<int64_t>(bytes);
}

}  // namespace hex::decompiler::ir
