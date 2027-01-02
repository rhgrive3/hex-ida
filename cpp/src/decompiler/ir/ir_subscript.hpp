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

// REG-INDEXED-SPLIT-SAVE (test_indexed_split_save, ir-subscript-proof.py).
// A W mask containing bit 31 can yield a negative SXTW index. With
// that bit clear and at most four scale bits the displacement fits X.
// Include the last access's entire width, even for overlapping elements.
constexpr bool indexed_frame_end(int64_t lo, uint64_t mask, uint64_t shift,
                                 unsigned bytes, int64_t& hi) {
  if (lo >= 0 || mask > 0x7fffffffULL || shift > 4 ||
      (bytes != 1 && bytes != 2 && bytes != 4 && bytes != 8)) return false;
  const int64_t extent = static_cast<int64_t>(mask << shift) + bytes;
  return !__builtin_add_overflow(lo, extent, &hi) && hi <= 0;
}

// PR #10139 (test_ir_type_env_native, ir-subscript-proof.py):
// only a power-of-two stride divides every wrapped 64-bit displacement.
// TIL object sizes are uint32_t. Zero is the byte-address fallback.
constexpr uint32_t reversible_til_stride(uint64_t scale) {
  return scale && scale <= UINT32_MAX && (scale & (scale - 1u)) == 0u
      ? static_cast<uint32_t>(scale) : 0u;
}

// REG-SSA-MIXED-SIGN: for a signed load through unsigned storage,
// cast the value at its actual width before extension. A cast to int64_t
// would zero-extend 0x80000000. See ir-subscript-proof.py.
constexpr unsigned signed_load_cast_bits(unsigned bytes, unsigned storage_bits) {
  if (bytes != 1u && bytes != 2u && bytes != 4u) return 0u;
  return storage_bits == bytes * 8u ? storage_bits : 0u;
}

}  // namespace hex::decompiler::ir
