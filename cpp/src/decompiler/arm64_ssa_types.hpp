#ifndef HEX_DECOMPILER_ARM64_SSA_TYPES_HPP
#define HEX_DECOMPILER_ARM64_SSA_TYPES_HPP

#include <stddef.h>
#include <stdint.h>

namespace hex {
namespace decompiler {

// AArch64 general-purpose registers x0..x30 (31 is SP/XZR, not tracked as GPR).
static constexpr uint32_t kArm64GprCount = 31u;
static constexpr uint32_t kArm64IntParamMax = 8u;

enum class RegTypeKind : uint8_t {
  Unknown = 0,
  Int32 = 1,
  UInt32 = 2,
  Int64 = 3,
  UInt64 = 4,
  Ptr = 5,
  Top = 6,
};

struct RegTypeInfo {
  RegTypeKind kind = RegTypeKind::Unknown;
  uint8_t elem_bytes = 0;      // 1, 2, 4, 8, or 16 when uniform_elem (or known)
  bool is_signed = false;      // Signedness of integer or pointed-to element
  bool uniform_elem = false;   // True iff all derefs use one aligned element width
  bool elem_conflict = false;  // Latched true once conflicting/unaligned deref seen
  bool must_be_64 = false;     // Soundness latch: NEVER narrow to Int32/UInt32
  uint8_t deref_count = 0;     // Saturating count of dereferences via this base

  constexpr bool is_pointer() const noexcept {
    return kind == RegTypeKind::Ptr;
  }

  constexpr bool is_64bit() const noexcept {
    return must_be_64 ||
           kind == RegTypeKind::Int64 ||
           kind == RegTypeKind::UInt64 ||
           kind == RegTypeKind::Ptr ||
           kind == RegTypeKind::Top;
  }

  constexpr bool is_32bit() const noexcept {
    return !must_be_64 &&
           (kind == RegTypeKind::Int32 || kind == RegTypeKind::UInt32);
  }

  // Returns a standard freestanding C type spelling for this lattice state.
  const char* c_type_name() const noexcept;
};

struct Arm64RegTypeResult {
  RegTypeInfo regs[kArm64GprCount];
  RegTypeInfo params[kArm64IntParamMax];
  RegTypeInfo ret_type{};
  uint32_t int_param_count = 0;
  uint32_t iterations = 0;
  bool converged = false;
};

// Freestanding C++20 ARM64 register & parameter type-inference lattice.
// Enforces the pointer soundness invariant: any register ever written by
// ADRP/ADR, ADD/SUB Xd SP, MOV Xd SP, 64-bit LDR, BL return (x0), used as a
// memory base register, or participating in 64-bit ADD/SUB/LSL address
// arithmetic joins to Ptr or UInt64 (never Int32/UInt32).
class Arm64TypeLattice {
 public:
  Arm64TypeLattice() noexcept;

  static constexpr RegTypeInfo bottom() noexcept { return RegTypeInfo{}; }

  static constexpr RegTypeInfo make_int32() noexcept {
    RegTypeInfo info{};
    info.kind = RegTypeKind::Int32;
    info.is_signed = true;
    return info;
  }

  static constexpr RegTypeInfo make_uint32() noexcept {
    RegTypeInfo info{};
    info.kind = RegTypeKind::UInt32;
    info.is_signed = false;
    return info;
  }

  static constexpr RegTypeInfo make_int64() noexcept {
    RegTypeInfo info{};
    info.kind = RegTypeKind::Int64;
    info.is_signed = true;
    info.must_be_64 = true;
    return info;
  }

  static constexpr RegTypeInfo make_uint64() noexcept {
    RegTypeInfo info{};
    info.kind = RegTypeKind::UInt64;
    info.is_signed = false;
    info.must_be_64 = true;
    return info;
  }

  static constexpr RegTypeInfo make_ptr(uint8_t elem_bytes = 0,
                                        bool is_signed = false,
                                        bool uniform = false) noexcept {
    RegTypeInfo info{};
    info.kind = RegTypeKind::Ptr;
    info.elem_bytes = elem_bytes;
    info.is_signed = is_signed;
    info.uniform_elem = uniform && elem_bytes != 0;
    info.must_be_64 = true;
    return info;
  }

  static constexpr RegTypeInfo top() noexcept {
    RegTypeInfo info{};
    info.kind = RegTypeKind::Top;
    info.elem_conflict = true;
    info.must_be_64 = true;
    return info;
  }

  // Monotone, associative, commutative, idempotent lattice join.
  static RegTypeInfo join(const RegTypeInfo& a, const RegTypeInfo& b) noexcept;

  static bool equals(const RegTypeInfo& a, const RegTypeInfo& b) noexcept;

  static constexpr bool is_safe_32bit(const RegTypeInfo& info) noexcept {
    return info.is_32bit();
  }

  void reset(uint32_t int_param_count = kArm64IntParamMax) noexcept;

  bool join_reg(uint32_t reg, const RegTypeInfo& incoming) noexcept;
  bool join_param(uint32_t param_idx, const RegTypeInfo& incoming) noexcept;

  bool mark_64bit(uint32_t reg, bool is_signed = false) noexcept;
  bool mark_ptr(uint32_t reg) noexcept;
  bool mark_32bit_neutral(uint32_t reg) noexcept;
  bool mark_signed_hint(uint32_t reg, bool is_64bit) noexcept;
  bool mark_unsigned_hint(uint32_t reg, bool is_64bit) noexcept;

  bool record_deref(uint32_t base_reg,
                    uint8_t elem_bytes,
                    bool elem_signed,
                    int64_t byte_offset,
                    bool has_scaled_index,
                    uint8_t index_scale_bytes) noexcept;

  const RegTypeInfo& reg(uint32_t r) const noexcept;
  const RegTypeInfo& param(uint32_t p) const noexcept;

  void analyze(const uint32_t* words,
               uint32_t word_count,
               uint32_t int_param_count,
               Arm64RegTypeResult* out,
               const RegTypeInfo* seeded_params = nullptr,
               uint32_t seeded_param_count = 0u) noexcept;

 private:
  static bool record_deref_into(RegTypeInfo& dst,
                                uint8_t elem_bytes,
                                bool elem_signed,
                                int64_t byte_offset,
                                bool has_scaled_index,
                                uint8_t index_scale_bytes) noexcept;

  void finalize_hints() noexcept;

  RegTypeInfo regs_[kArm64GprCount];
  RegTypeInfo params_[kArm64IntParamMax];
  bool reg_signed_hint_[kArm64GprCount];
  bool reg_unsigned_hint_[kArm64GprCount];
  bool param_signed_hint_[kArm64IntParamMax];
  bool param_unsigned_hint_[kArm64IntParamMax];
  uint32_t int_param_count_ = kArm64IntParamMax;
};

// Top-level freestanding entry point for ARM64 register & parameter type
// inference over a sequence of little-endian AArch64 instruction words.
bool infer_arm64_reg_types(const uint32_t* words,
                           uint32_t word_count,
                           uint32_t int_param_count,
                           Arm64RegTypeResult* out,
                           const RegTypeInfo* seeded_params = nullptr,
                           uint32_t seeded_param_count = 0u) noexcept;

}  // namespace decompiler
}  // namespace hex

#endif  // HEX_DECOMPILER_ARM64_SSA_TYPES_HPP
