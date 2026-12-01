#include "decompiler/arm64_ssa_types.hpp"

namespace hex {
namespace decompiler {

namespace {

static constexpr uint32_t kMaxFixedPointIterations = 16u;

inline int64_t sign_extend(uint32_t val, uint32_t bits) noexcept {
  const uint32_t shift = 64u - bits;
  return static_cast<int64_t>(static_cast<uint64_t>(val) << shift) >> shift;
}

inline bool is_valid_elem_bytes(uint8_t b) noexcept {
  return b == 1u || b == 2u || b == 4u || b == 8u || b == 16u;
}

inline bool offset_aligned_to(int64_t off, uint8_t elem_bytes) noexcept {
  if (elem_bytes == 0u) return false;
  const int64_t m = static_cast<int64_t>(elem_bytes);
  return (off % m) == 0;
}

// Tracks local intra-block/linear pointer derivation so dereferences through
// derived address registers (e.g. `add x8, x0, x1, lsl #2; ldr w2, [x8]`)
// propagate uniform element width and pointer-ness back to their base register.
struct PtrOrigin {
  uint8_t base = 31u;          // 0..30 if derived from a GPR, 31 if none
  int64_t byte_offset = 0;     // Constant byte offset from base
  bool has_scaled = false;     // True if scaled index added
  uint8_t scale_bytes = 0;     // Scale factor in bytes (0 if unknown/unscaled)
};

// Tracks the most recent flag-setting comparison (`CMP`/`CMN`/`SUBS`/`ADDS`)
// to attach signed/unsigned evidence when a subsequent `B.cond`/`CSEL` executes.
struct LastCmpState {
  uint8_t reg_a = 31u;
  uint8_t reg_b = 31u;
  bool is_64 = false;
  bool valid = false;
};

inline bool is_signed_cond(uint32_t cond) noexcept {
  // GE(0xA), LT(0xB), GT(0xC), LE(0xD)
  return cond >= 0xAu && cond <= 0xDu;
}

inline bool is_unsigned_cond(uint32_t cond) noexcept {
  // CS/HS(0x2), CC/LO(0x3), HI(0x8), LS(0x9)
  return cond == 0x2u || cond == 0x3u || cond == 0x8u || cond == 0x9u;
}

}  // namespace

const char* RegTypeInfo::c_type_name() const noexcept {
  if (kind == RegTypeKind::Ptr) {
    if (uniform_elem && !elem_conflict) {
      switch (elem_bytes) {
        case 1u:
          return is_signed ? "int8_t *" : "uint8_t *";
        case 2u:
          return is_signed ? "int16_t *" : "uint16_t *";
        case 4u:
          return is_signed ? "int32_t *" : "uint32_t *";
        case 8u:
          return is_signed ? "int64_t *" : "uint64_t *";
        case 16u:
          return "uint128 *";
        default:
          break;
      }
    }
    return "void *";
  }
  if (must_be_64) {
    return (kind == RegTypeKind::Int64) ? "int64_t" : "uint64_t";
  }
  switch (kind) {
    case RegTypeKind::Int32:
      return "int32_t";
    case RegTypeKind::UInt32:
      return "uint32_t";
    case RegTypeKind::Int64:
      return "int64_t";
    case RegTypeKind::UInt64:
      return "uint64_t";
    case RegTypeKind::Top:
      return "uint64_t";
    case RegTypeKind::Unknown:
    default:
      return "uint64_t";
  }
}

Arm64TypeLattice::Arm64TypeLattice() noexcept {
  reset(kArm64IntParamMax);
}

void Arm64TypeLattice::reset(uint32_t int_param_count) noexcept {
  int_param_count_ =
      int_param_count > kArm64IntParamMax ? kArm64IntParamMax : int_param_count;
  for (uint32_t i = 0; i < kArm64GprCount; ++i) {
    regs_[i] = bottom();
    reg_signed_hint_[i] = false;
    reg_unsigned_hint_[i] = false;
  }
  for (uint32_t i = 0; i < kArm64IntParamMax; ++i) {
    params_[i] = bottom();
    param_signed_hint_[i] = false;
    param_unsigned_hint_[i] = false;
  }
}

bool Arm64TypeLattice::equals(const RegTypeInfo& a,
                              const RegTypeInfo& b) noexcept {
  return a.kind == b.kind &&
         a.elem_bytes == b.elem_bytes &&
         a.is_signed == b.is_signed &&
         a.uniform_elem == b.uniform_elem &&
         a.elem_conflict == b.elem_conflict &&
         a.must_be_64 == b.must_be_64 &&
         a.deref_count == b.deref_count;
}

RegTypeInfo Arm64TypeLattice::join(const RegTypeInfo& a,
                                   const RegTypeInfo& b) noexcept {
  if (a.kind == RegTypeKind::Unknown && !a.must_be_64) return b;
  if (b.kind == RegTypeKind::Unknown && !b.must_be_64) return a;

  RegTypeInfo out{};
  out.must_be_64 = a.must_be_64 || b.must_be_64;
  out.deref_count = a.deref_count > b.deref_count ? a.deref_count : b.deref_count;

  if (a.kind == RegTypeKind::Top || b.kind == RegTypeKind::Top) {
    out.kind = RegTypeKind::Top;
    out.must_be_64 = true;
    out.elem_conflict = true;
    return out;
  }

  // Pointer soundness: Ptr joined with any non-Top type stays Ptr (64-bit).
  if (a.kind == RegTypeKind::Ptr || b.kind == RegTypeKind::Ptr) {
    out.kind = RegTypeKind::Ptr;
    out.must_be_64 = true;
    const bool a_has_deref = (a.kind == RegTypeKind::Ptr) &&
                             (a.elem_bytes != 0u || a.elem_conflict);
    const bool b_has_deref = (b.kind == RegTypeKind::Ptr) &&
                             (b.elem_bytes != 0u || b.elem_conflict);

    if (a.elem_conflict || b.elem_conflict) {
      out.elem_conflict = true;
      out.elem_bytes = 0u;
      out.uniform_elem = false;
      out.is_signed = false;
    } else if (a_has_deref && b_has_deref) {
      if (a.elem_bytes == b.elem_bytes && is_valid_elem_bytes(a.elem_bytes)) {
        out.elem_bytes = a.elem_bytes;
        out.uniform_elem = a.uniform_elem && b.uniform_elem;
        out.is_signed = a.is_signed || b.is_signed;
      } else {
        out.elem_conflict = true;
        out.elem_bytes = 0u;
        out.uniform_elem = false;
        out.is_signed = false;
      }
    } else if (a_has_deref) {
      out.elem_bytes = a.elem_bytes;
      out.uniform_elem = a.uniform_elem;
      out.is_signed = a.is_signed;
    } else if (b_has_deref) {
      out.elem_bytes = b.elem_bytes;
      out.uniform_elem = b.uniform_elem;
      out.is_signed = b.is_signed;
    }
    return out;
  }

  // 64-bit integer kinds dominate 32-bit integer kinds (zero truncation).
  const bool a64 = a.kind == RegTypeKind::Int64 || a.kind == RegTypeKind::UInt64;
  const bool b64 = b.kind == RegTypeKind::Int64 || b.kind == RegTypeKind::UInt64;
  if (a64 || b64 || out.must_be_64) {
    out.must_be_64 = true;
    if (a.kind == RegTypeKind::UInt64 || b.kind == RegTypeKind::UInt64) {
      out.kind = RegTypeKind::UInt64;
      out.is_signed = false;
    } else if (a.kind == RegTypeKind::Int64 || b.kind == RegTypeKind::Int64) {
      out.kind = RegTypeKind::Int64;
      out.is_signed = true;
    } else {
      out.kind = RegTypeKind::UInt64;
      out.is_signed = false;
    }
    return out;
  }

  // Both are 32-bit integer kinds (or Unknown).
  if (a.kind == RegTypeKind::UInt32 || b.kind == RegTypeKind::UInt32) {
    out.kind = RegTypeKind::UInt32;
    out.is_signed = false;
    return out;
  }
  if (a.kind == RegTypeKind::Int32 || b.kind == RegTypeKind::Int32) {
    out.kind = RegTypeKind::Int32;
    out.is_signed = true;
    return out;
  }

  out.kind = RegTypeKind::Unknown;
  return out;
}

bool Arm64TypeLattice::join_reg(uint32_t reg,
                                const RegTypeInfo& incoming) noexcept {
  if (reg >= kArm64GprCount) return false;
  const RegTypeInfo merged = join(regs_[reg], incoming);
  if (equals(regs_[reg], merged)) return false;
  regs_[reg] = merged;
  return true;
}

bool Arm64TypeLattice::join_param(uint32_t param_idx,
                                  const RegTypeInfo& incoming) noexcept {
  if (param_idx >= int_param_count_) return false;
  const RegTypeInfo merged = join(params_[param_idx], incoming);
  if (equals(params_[param_idx], merged)) return false;
  params_[param_idx] = merged;
  return true;
}

bool Arm64TypeLattice::mark_64bit(uint32_t reg, bool is_signed) noexcept {
  if (reg >= kArm64GprCount) return false;
  return join_reg(reg, is_signed ? make_int64() : make_uint64());
}

bool Arm64TypeLattice::mark_ptr(uint32_t reg) noexcept {
  if (reg >= kArm64GprCount) return false;
  return join_reg(reg, make_ptr());
}

bool Arm64TypeLattice::mark_32bit_neutral(uint32_t reg) noexcept {
  if (reg >= kArm64GprCount) return false;
  return join_reg(reg, make_uint32());
}

bool Arm64TypeLattice::mark_signed_hint(uint32_t reg, bool is_64bit) noexcept {
  if (reg >= kArm64GprCount) return false;
  bool changed = false;
  if (!reg_signed_hint_[reg]) {
    reg_signed_hint_[reg] = true;
    changed = true;
  }
  if (join_reg(reg, is_64bit ? make_int64() : make_int32())) changed = true;
  return changed;
}

bool Arm64TypeLattice::mark_unsigned_hint(uint32_t reg,
                                          bool is_64bit) noexcept {
  if (reg >= kArm64GprCount) return false;
  bool changed = false;
  if (!reg_unsigned_hint_[reg]) {
    reg_unsigned_hint_[reg] = true;
    changed = true;
  }
  if (join_reg(reg, is_64bit ? make_uint64() : make_uint32())) changed = true;
  return changed;
}

bool Arm64TypeLattice::record_deref_into(RegTypeInfo& dst,
                                         uint8_t elem_bytes,
                                         bool elem_signed,
                                         int64_t byte_offset,
                                         bool has_scaled_index,
                                         uint8_t index_scale_bytes) noexcept {
  RegTypeInfo next = dst;
  next.kind = RegTypeKind::Ptr;
  next.must_be_64 = true;
  if (next.deref_count < 255u) {
    next.deref_count = static_cast<uint8_t>(next.deref_count + 1u);
  }

  const bool valid_w = is_valid_elem_bytes(elem_bytes);
  const bool off_ok = valid_w && offset_aligned_to(byte_offset, elem_bytes);
  const bool scale_ok =
      !has_scaled_index ||
      (valid_w && index_scale_bytes != 0u &&
       (index_scale_bytes % elem_bytes) == 0u);

  if (!valid_w || !off_ok || !scale_ok) {
    next.elem_conflict = true;
    next.elem_bytes = 0u;
    next.uniform_elem = false;
    next.is_signed = false;
  } else if (!next.elem_conflict) {
    if (next.elem_bytes == 0u) {
      next.elem_bytes = elem_bytes;
      next.uniform_elem = true;
      next.is_signed = elem_signed;
    } else if (next.elem_bytes == elem_bytes) {
      next.uniform_elem = true;
      if (elem_signed) next.is_signed = true;
    } else {
      next.elem_conflict = true;
      next.elem_bytes = 0u;
      next.uniform_elem = false;
      next.is_signed = false;
    }
  }

  if (equals(dst, next)) return false;
  dst = next;
  return true;
}

bool Arm64TypeLattice::record_deref(uint32_t base_reg,
                                    uint8_t elem_bytes,
                                    bool elem_signed,
                                    int64_t byte_offset,
                                    bool has_scaled_index,
                                    uint8_t index_scale_bytes) noexcept {
  if (base_reg >= kArm64GprCount) return false;
  return record_deref_into(regs_[base_reg], elem_bytes, elem_signed,
                           byte_offset, has_scaled_index, index_scale_bytes);
}

const RegTypeInfo& Arm64TypeLattice::reg(uint32_t r) const noexcept {
  static const RegTypeInfo kEmpty{};
  return r < kArm64GprCount ? regs_[r] : kEmpty;
}

const RegTypeInfo& Arm64TypeLattice::param(uint32_t p) const noexcept {
  static const RegTypeInfo kEmpty{};
  return p < kArm64IntParamMax ? params_[p] : kEmpty;
}

void Arm64TypeLattice::finalize_hints() noexcept {
  for (uint32_t r = 0; r < kArm64GprCount; ++r) {
    RegTypeInfo& info = regs_[r];
    if (info.must_be_64) {
      if (info.kind == RegTypeKind::Unknown ||
          info.kind == RegTypeKind::Int32 ||
          info.kind == RegTypeKind::UInt32) {
        info.kind = (reg_signed_hint_[r] && !reg_unsigned_hint_[r])
                        ? RegTypeKind::Int64
                        : RegTypeKind::UInt64;
        info.is_signed = (info.kind == RegTypeKind::Int64);
      } else if (info.kind == RegTypeKind::UInt64 &&
                 reg_signed_hint_[r] && !reg_unsigned_hint_[r]) {
        info.kind = RegTypeKind::Int64;
        info.is_signed = true;
      }
    } else if (info.kind == RegTypeKind::UInt32 &&
               reg_signed_hint_[r] && !reg_unsigned_hint_[r]) {
      info.kind = RegTypeKind::Int32;
      info.is_signed = true;
    }
  }
  for (uint32_t p = 0; p < int_param_count_; ++p) {
    RegTypeInfo& info = params_[p];
    if (info.must_be_64) {
      if (info.kind == RegTypeKind::Unknown ||
          info.kind == RegTypeKind::Int32 ||
          info.kind == RegTypeKind::UInt32) {
        info.kind = (param_signed_hint_[p] && !param_unsigned_hint_[p])
                        ? RegTypeKind::Int64
                        : RegTypeKind::UInt64;
        info.is_signed = (info.kind == RegTypeKind::Int64);
      } else if (info.kind == RegTypeKind::UInt64 &&
                 param_signed_hint_[p] && !param_unsigned_hint_[p]) {
        info.kind = RegTypeKind::Int64;
        info.is_signed = true;
      }
    } else if (info.kind == RegTypeKind::UInt32 &&
               param_signed_hint_[p] && !param_unsigned_hint_[p]) {
      info.kind = RegTypeKind::Int32;
      info.is_signed = true;
    }
  }
}

void Arm64TypeLattice::analyze(const uint32_t* words,
                               uint32_t word_count,
                               uint32_t int_param_count,
                               Arm64RegTypeResult* out,
                               const RegTypeInfo* seeded_params,
                               uint32_t seeded_param_count) noexcept {
  reset(int_param_count);
  if (seeded_params != nullptr) {
    const uint32_t n = seeded_param_count < int_param_count_
                           ? seeded_param_count
                           : int_param_count_;
    for (uint32_t i = 0; i < n; ++i) {
      if (seeded_params[i].kind != RegTypeKind::Unknown || seeded_params[i].must_be_64) {
        join_param(i, seeded_params[i]);
        join_reg(i, seeded_params[i]);
        if (seeded_params[i].kind == RegTypeKind::Int32 || seeded_params[i].kind == RegTypeKind::Int64) {
          reg_signed_hint_[i] = true;
          param_signed_hint_[i] = true;
        } else if (seeded_params[i].kind == RegTypeKind::UInt32 || seeded_params[i].kind == RegTypeKind::UInt64) {
          reg_unsigned_hint_[i] = true;
          param_unsigned_hint_[i] = true;
        }
      }
    }
  }

  if (words == nullptr || word_count == 0u) {
    if (out != nullptr) {
      out->int_param_count = int_param_count_;
      out->iterations = 0u;
      out->converged = true;
      for (uint32_t i = 0; i < kArm64GprCount; ++i) out->regs[i] = regs_[i];
      for (uint32_t i = 0; i < kArm64IntParamMax; ++i) {
        out->params[i] = params_[i];
      }
    }
    return;
  }

  uint32_t iter = 0u;
  bool converged = false;

  for (; iter < kMaxFixedPointIterations; ++iter) {
    bool changed = false;

    // Snapshot states without deref_count growth so convergence checks are
    // strictly on lattice type / alignment / signedness stability.
    RegTypeInfo prev_regs[kArm64GprCount];
    RegTypeInfo prev_params[kArm64IntParamMax];
    for (uint32_t i = 0; i < kArm64GprCount; ++i) prev_regs[i] = regs_[i];
    for (uint32_t i = 0; i < kArm64IntParamMax; ++i) prev_params[i] = params_[i];

    PtrOrigin origins[kArm64GprCount];
    int8_t param_alias[kArm64GprCount];
    for (uint32_t i = 0; i < kArm64GprCount; ++i) {
      origins[i] = PtrOrigin{};
      param_alias[i] = (i < int_param_count_) ? static_cast<int8_t>(i) : -1;
    }

    LastCmpState last_cmp{};
    static constexpr uint32_t kMaxStackSlots = 64u;
    struct StackSlotType {
      int64_t off = 0;
      uint8_t bytes = 0;
      RegTypeInfo info{};
      bool signed_hint = false;
      bool unsigned_hint = false;
      bool valid = false;
    };
    StackSlotType stack_slots[kMaxStackSlots]{};

    auto store_stack_slot = [&](int64_t off, uint8_t bytes, uint32_t rt) {
      if (rt >= kArm64GprCount) return;
      int32_t free_idx = -1;
      for (uint32_t i = 0; i < kMaxStackSlots; ++i) {
        if (stack_slots[i].valid && stack_slots[i].off == off && stack_slots[i].bytes == bytes) {
          stack_slots[i].info = join(stack_slots[i].info, regs_[rt]);
          if (reg_signed_hint_[rt]) stack_slots[i].signed_hint = true;
          if (reg_unsigned_hint_[rt]) stack_slots[i].unsigned_hint = true;
          return;
        }
        if (!stack_slots[i].valid && free_idx < 0) free_idx = static_cast<int32_t>(i);
      }
      if (free_idx >= 0) {
        stack_slots[free_idx] = StackSlotType{
            off, bytes, regs_[rt], reg_signed_hint_[rt], reg_unsigned_hint_[rt], true};
      }
    };

    auto load_stack_slot = [&](int64_t off, uint8_t bytes, uint32_t rt) {
      if (rt >= kArm64GprCount) return;
      for (uint32_t i = 0; i < kMaxStackSlots; ++i) {
        if (stack_slots[i].valid && stack_slots[i].off == off && stack_slots[i].bytes == bytes) {
          if (stack_slots[i].info.kind != RegTypeKind::Unknown || stack_slots[i].info.must_be_64) {
            if (join_reg(rt, stack_slots[i].info)) changed = true;
          }
          if (stack_slots[i].signed_hint && !stack_slots[i].unsigned_hint) {
            if (mark_signed_hint(rt, bytes == 8u)) changed = true;
          }
          return;
        }
      }
    };

    auto note_param_use = [&](uint32_t r, const RegTypeInfo& info) {
      if (r < kArm64GprCount && param_alias[r] >= 0) {
        const uint32_t p = static_cast<uint32_t>(param_alias[r]);
        if (join_param(p, info)) changed = true;
      }
    };

    auto note_param_signed = [&](uint32_t r, bool is64) {
      if (r < kArm64GprCount && param_alias[r] >= 0) {
        const uint32_t p = static_cast<uint32_t>(param_alias[r]);
        if (!param_signed_hint_[p]) {
          param_signed_hint_[p] = true;
          changed = true;
        }
        if (join_param(p, is64 ? make_int64() : make_int32())) changed = true;
      }
    };

    auto note_param_unsigned = [&](uint32_t r, bool is64) {
      if (r < kArm64GprCount && param_alias[r] >= 0) {
        const uint32_t p = static_cast<uint32_t>(param_alias[r]);
        if (!param_unsigned_hint_[p]) {
          param_unsigned_hint_[p] = true;
          changed = true;
        }
        if (join_param(p, is64 ? make_uint64() : make_uint32())) changed = true;
      }
    };

    auto note_deref_with_chain = [&](uint32_t base_reg,
                                     uint8_t elem_bytes,
                                     bool elem_signed,
                                     int64_t byte_offset,
                                     bool has_scaled,
                                     uint8_t scale_bytes) {
      if (base_reg >= kArm64GprCount) return;
      // Record on direct base register and its live parameter alias.
      record_deref_into(regs_[base_reg], elem_bytes, elem_signed, byte_offset,
                        has_scaled, scale_bytes);
      if (param_alias[base_reg] >= 0) {
        record_deref_into(params_[static_cast<uint32_t>(param_alias[base_reg])],
                          elem_bytes, elem_signed, byte_offset, has_scaled,
                          scale_bytes);
      }

      // Walk derived pointer origins (up to depth 4, cycle-guarded) to
      // propagate pointer-ness and uniform element width back to root base.
      uint32_t cur = base_reg;
      int64_t acc_off = byte_offset;
      bool acc_scaled = has_scaled;
      uint8_t acc_scale = scale_bytes;
      for (uint32_t depth = 0; depth < 4u; ++depth) {
        const PtrOrigin& o = origins[cur];
        if (o.base >= kArm64GprCount || o.base == cur) break;
        acc_off += o.byte_offset;
        if (o.has_scaled) {
          if (!acc_scaled) {
            acc_scaled = true;
            acc_scale = o.scale_bytes;
          } else if (acc_scale != o.scale_bytes) {
            // Multiple different strides: only keep gcd-compatible if divisible
            if (o.scale_bytes == 0u || acc_scale == 0u ||
                (o.scale_bytes % elem_bytes) != 0u ||
                (acc_scale % elem_bytes) != 0u) {
              acc_scale = 0u;
            }
          }
        }
        cur = o.base;
        record_deref_into(regs_[cur], elem_bytes, elem_signed, acc_off,
                          acc_scaled, acc_scale);
        if (param_alias[cur] >= 0) {
          record_deref_into(params_[static_cast<uint32_t>(param_alias[cur])],
                            elem_bytes, elem_signed, acc_off, acc_scaled,
                            acc_scale);
        }
      }
    };

    auto kill_def = [&](uint32_t rd) {
      if (rd >= kArm64GprCount) return;
      origins[rd] = PtrOrigin{};
      param_alias[rd] = -1;
    };

    for (uint32_t pc = 0; pc < word_count; ++pc) {
      const uint32_t w = words[pc];

      // 1. ADR / ADRP: PC-relative address formation -> always Ptr
      if ((w & 0x1F000000u) == 0x10000000u) {
        const uint32_t rd = w & 31u;
        kill_def(rd);
        if (rd < kArm64GprCount) {
          if (mark_ptr(rd)) changed = true;
        }
        continue;
      }

      // 2. BL / BLR: function calls
      if ((w & 0xFC000000u) == 0x94000000u) {
        // BL: x0 return must NEVER be truncated to 32-bit
        for (uint32_t c = 0; c < 18u; ++c) {
          if (c < kArm64GprCount) {
            origins[c] = PtrOrigin{};
            param_alias[c] = -1;
          }
        }
        if (mark_64bit(0u, false)) changed = true;
        last_cmp.valid = false;
        continue;
      }
      if ((w & 0xFFFFFC1Fu) == 0xD63F0000u) {
        // BLR Xn: indirect call target is a function pointer
        const uint32_t rn = (w >> 5) & 31u;
        if (rn < kArm64GprCount) {
          if (mark_ptr(rn)) changed = true;
          note_param_use(rn, make_ptr());
        }
        for (uint32_t c = 0; c < 18u; ++c) {
          if (c < kArm64GprCount) {
            origins[c] = PtrOrigin{};
            param_alias[c] = -1;
          }
        }
        if (mark_64bit(0u, false)) changed = true;
        last_cmp.valid = false;
        continue;
      }

      // 3. B.cond: attach signed/unsigned evidence to last CMP/SUBS operands
      if ((w & 0xFF000010u) == 0x54000000u) {
        const uint32_t cond = w & 0xFu;
        if (last_cmp.valid) {
          if (is_signed_cond(cond)) {
            if (last_cmp.reg_a < kArm64GprCount) {
              if (mark_signed_hint(last_cmp.reg_a, last_cmp.is_64)) {
                changed = true;
              }
              note_param_signed(last_cmp.reg_a, last_cmp.is_64);
            }
            if (last_cmp.reg_b < kArm64GprCount) {
              if (mark_signed_hint(last_cmp.reg_b, last_cmp.is_64)) {
                changed = true;
              }
              note_param_signed(last_cmp.reg_b, last_cmp.is_64);
            }
          } else if (is_unsigned_cond(cond)) {
            if (last_cmp.reg_a < kArm64GprCount) {
              if (mark_unsigned_hint(last_cmp.reg_a, last_cmp.is_64)) {
                changed = true;
              }
              note_param_unsigned(last_cmp.reg_a, last_cmp.is_64);
            }
            if (last_cmp.reg_b < kArm64GprCount) {
              if (mark_unsigned_hint(last_cmp.reg_b, last_cmp.is_64)) {
                changed = true;
              }
              note_param_unsigned(last_cmp.reg_b, last_cmp.is_64);
            }
          }
        }
        continue;
      }

      // 4. CBZ / CBNZ
      if ((w & 0x7E000000u) == 0x34000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t rt = w & 31u;
        if (rt < kArm64GprCount) {
          if (sf) {
            if (mark_64bit(rt, false)) changed = true;
            note_param_use(rt, make_uint64());
          } else {
            if (mark_32bit_neutral(rt)) changed = true;
            note_param_use(rt, make_uint32());
          }
        }
        continue;
      }

      // 5. Conditional select (CSEL/CSINC/CSINV/CSNEG)
      if ((w & 0x1FE00C00u) == 0x1A800000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t rm = (w >> 16) & 31u;
        const uint32_t cond = (w >> 12) & 0xFu;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;
        if (last_cmp.valid) {
          if (is_signed_cond(cond)) {
            if (last_cmp.reg_a < kArm64GprCount) {
              if (mark_signed_hint(last_cmp.reg_a, last_cmp.is_64)) {
                changed = true;
              }
              note_param_signed(last_cmp.reg_a, last_cmp.is_64);
            }
            if (last_cmp.reg_b < kArm64GprCount) {
              if (mark_signed_hint(last_cmp.reg_b, last_cmp.is_64)) {
                changed = true;
              }
              note_param_signed(last_cmp.reg_b, last_cmp.is_64);
            }
          } else if (is_unsigned_cond(cond)) {
            if (last_cmp.reg_a < kArm64GprCount) {
              if (mark_unsigned_hint(last_cmp.reg_a, last_cmp.is_64)) {
                changed = true;
              }
              note_param_unsigned(last_cmp.reg_a, last_cmp.is_64);
            }
            if (last_cmp.reg_b < kArm64GprCount) {
              if (mark_unsigned_hint(last_cmp.reg_b, last_cmp.is_64)) {
                changed = true;
              }
              note_param_unsigned(last_cmp.reg_b, last_cmp.is_64);
            }
          }
        }
        if (sf) {
          if (rn < kArm64GprCount) {
            if (mark_64bit(rn, false)) changed = true;
            note_param_use(rn, make_uint64());
          }
          if (rm < kArm64GprCount) {
            if (mark_64bit(rm, false)) changed = true;
            note_param_use(rm, make_uint64());
          }
          kill_def(rd);
          if (rd < kArm64GprCount) {
            if (mark_64bit(rd, false)) changed = true;
            if (rn < kArm64GprCount && regs_[rn].is_pointer()) {
              if (join_reg(rd, regs_[rn])) changed = true;
            }
            if (rm < kArm64GprCount && regs_[rm].is_pointer()) {
              if (join_reg(rd, regs_[rm])) changed = true;
            }
          }
        } else {
          if (rn < kArm64GprCount) {
            if (mark_32bit_neutral(rn)) changed = true;
            note_param_use(rn, make_uint32());
          }
          if (rm < kArm64GprCount) {
            if (mark_32bit_neutral(rm)) changed = true;
            note_param_use(rm, make_uint32());
          }
          const bool both_signed =
              (rn < kArm64GprCount && reg_signed_hint_[rn] && !reg_unsigned_hint_[rn]) &&
              (rm >= kArm64GprCount || (reg_signed_hint_[rm] && !reg_unsigned_hint_[rm]));
          kill_def(rd);
          if (rd < kArm64GprCount) {
            if (both_signed) {
              if (mark_signed_hint(rd, false)) changed = true;
            } else if (mark_32bit_neutral(rd)) {
              changed = true;
            }
          }
        }
        continue;
      }

      // 6. Load/Store Pair (LDP/STP/LDPSW, integer & SIMD/FP)
      if ((w & 0x3A000000u) == 0x28000000u) {
        const uint32_t opc = (w >> 30) & 3u;
        const bool is_vec = ((w >> 26) & 1u) != 0u;
        const bool is_load = ((w >> 22) & 1u) != 0u;
        const int64_t simm7 = sign_extend((w >> 15) & 0x7Fu, 7u);
        const uint32_t rt2 = (w >> 10) & 31u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rt = w & 31u;

        uint8_t elem_bytes = 0u;
        if (is_vec) {
          elem_bytes = (opc <= 2u) ? static_cast<uint8_t>(4u << opc) : 0u;
        } else {
          elem_bytes = (opc == 2u) ? 8u : 4u;
        }
        const bool is_signed_load = (!is_vec && opc == 1u && is_load);
        const int64_t byte_off = simm7 * static_cast<int64_t>(elem_bytes);

        if (rn < kArm64GprCount && elem_bytes != 0u) {
          note_deref_with_chain(rn, elem_bytes, is_signed_load, byte_off, false,
                                0u);
        }
        if (!is_vec) {
          if (is_load) {
            kill_def(rt);
            kill_def(rt2);
            if (opc == 2u) {
              if (rt < kArm64GprCount && mark_64bit(rt, false)) changed = true;
              if (rt2 < kArm64GprCount && mark_64bit(rt2, false)) {
                changed = true;
              }
            } else if (opc == 1u) {
              if (rt < kArm64GprCount && mark_signed_hint(rt, true)) {
                changed = true;
              }
              if (rt2 < kArm64GprCount && mark_signed_hint(rt2, true)) {
                changed = true;
              }
            } else {
              if (rt < kArm64GprCount && mark_32bit_neutral(rt)) changed = true;
              if (rt2 < kArm64GprCount && mark_32bit_neutral(rt2)) {
                changed = true;
              }
            }
          } else {
            if (opc == 2u) {
              if (rt < kArm64GprCount) {
                if (mark_64bit(rt, false)) changed = true;
                note_param_use(rt, make_uint64());
              }
              if (rt2 < kArm64GprCount) {
                if (mark_64bit(rt2, false)) changed = true;
                note_param_use(rt2, make_uint64());
              }
            } else {
              if (rt < kArm64GprCount) {
                if (mark_32bit_neutral(rt)) changed = true;
                note_param_use(rt, make_uint32());
              }
              if (rt2 < kArm64GprCount) {
                if (mark_32bit_neutral(rt2)) changed = true;
                note_param_use(rt2, make_uint32());
              }
            }
          }
          if (rn == 31u && (opc == 0u || opc == 2u)) {
            const uint8_t b = (opc == 2u) ? 8u : 4u;
            if (is_load) {
              load_stack_slot(byte_off, b, rt);
              load_stack_slot(byte_off + static_cast<int64_t>(b), b, rt2);
            } else {
              store_stack_slot(byte_off, b, rt);
              store_stack_slot(byte_off + static_cast<int64_t>(b), b, rt2);
            }
          }
        }
        continue;
      }

      // 7. Single Load/Store (unsigned imm, unscaled/pre/post, register offset)
      const bool is_ls_uimm = (w & 0x3B000000u) == 0x39000000u;
      const bool is_ls_unscaled_or_idx =
          (w & 0x3B200000u) == 0x38000000u && (((w >> 10) & 3u) != 2u);
      const bool is_ls_regoff = (w & 0x3B200C00u) == 0x38200800u;
      if (is_ls_uimm || is_ls_unscaled_or_idx || is_ls_regoff) {
        const uint32_t size = (w >> 30) & 3u;
        const bool is_vec = ((w >> 26) & 1u) != 0u;
        const uint32_t opc = (w >> 22) & 3u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rt = w & 31u;

        uint8_t elem_bytes = static_cast<uint8_t>(1u << size);
        bool is_store = false;
        bool is_signed_load = false;
        if (is_vec) {
          if (size == 0u && (opc & 2u) != 0u) elem_bytes = 16u;
          is_store = ((opc & 1u) == 0u);
        } else {
          is_store = (opc == 0u);
          is_signed_load = (opc == 2u || opc == 3u);
        }

        int64_t byte_off = 0;
        bool has_scaled = false;
        uint8_t scale_bytes = 0u;
        if (is_ls_uimm) {
          const uint32_t imm12 = (w >> 10) & 0xFFFu;
          byte_off =
              static_cast<int64_t>(imm12) * static_cast<int64_t>(elem_bytes);
        } else if (is_ls_unscaled_or_idx) {
          byte_off = sign_extend((w >> 12) & 0x1FFu, 9u);
        } else {
          // Register offset: [Xn, Xm/Wm, extend/LSL #S]
          const uint32_t rm = (w >> 16) & 31u;
          const uint32_t option = (w >> 13) & 7u;
          const bool s_flag = ((w >> 12) & 1u) != 0u;
          has_scaled = true;
          scale_bytes = s_flag ? elem_bytes : 1u;
          if (rm < kArm64GprCount) {
            if (option == 6u) {
              // SXTW
              if (mark_signed_hint(rm, false)) changed = true;
              note_param_signed(rm, false);
            } else if (option == 2u) {
              // UXTW
              if (mark_unsigned_hint(rm, false)) changed = true;
              note_param_unsigned(rm, false);
            } else if (option == 3u) {
              // LSL / UXTX (64-bit index)
              if (mark_64bit(rm, false)) changed = true;
              note_param_use(rm, make_uint64());
            } else if (option == 7u) {
              // SXTX
              if (mark_signed_hint(rm, true)) changed = true;
              note_param_signed(rm, true);
            }
          }
        }

        // Process base pointer use BEFORE killing Rt (handles `ldr w0, [x0]`).
        if (rn < kArm64GprCount) {
          note_deref_with_chain(rn, elem_bytes, is_signed_load, byte_off,
                                has_scaled, scale_bytes);
        }

        if (!is_vec) {
          if (is_store) {
            if (rt < kArm64GprCount) {
              if (size == 3u) {
                if (mark_64bit(rt, false)) changed = true;
                note_param_use(rt, make_uint64());
              } else {
                if (mark_32bit_neutral(rt)) changed = true;
                note_param_use(rt, make_uint32());
              }
            }
          } else {
            kill_def(rt);
            if (rt < kArm64GprCount) {
              if (size == 3u) {
                // 64-bit LDR -> NEVER truncate to 32-bit!
                if (mark_64bit(rt, false)) changed = true;
              } else if (opc == 2u) {
                // LDRSW X / LDRSH X / LDRSB X
                if (mark_signed_hint(rt, true)) changed = true;
              } else if (opc == 3u) {
                // LDRSH W / LDRSB W
                if (mark_signed_hint(rt, false)) changed = true;
              } else {
                // LDR W / LDRH W / LDRB W
                if (mark_32bit_neutral(rt)) changed = true;
              }
            }
          }
          if (rn == 31u && !has_scaled && (elem_bytes == 4u || elem_bytes == 8u) && !is_signed_load) {
            if (is_store) store_stack_slot(byte_off, elem_bytes, rt);
            else load_stack_slot(byte_off, elem_bytes, rt);
          }
        }
        continue;
      }

      // 8. ADD/SUB (immediate) — includes MOV Xd, SP and CMP/CMN imm
      if ((w & 0x1F800000u) == 0x11000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const bool is_sub = ((w >> 30) & 1u) != 0u;
        const bool sets_flags = ((w >> 29) & 1u) != 0u;
        const bool sh = ((w >> 22) & 1u) != 0u;
        const uint32_t imm12 = (w >> 10) & 0xFFFu;
        const int64_t imm =
            static_cast<int64_t>(sh ? (imm12 << 12) : imm12);
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;

        if (sets_flags) {
          last_cmp.reg_a = static_cast<uint8_t>(rn);
          last_cmp.reg_b = 31u;
          last_cmp.is_64 = sf;
          last_cmp.valid = (rn < kArm64GprCount);
        }

        if (sf) {
          if (rn == 31u && !sets_flags) {
            // ADD/SUB Xd, SP, #imm or MOV Xd, SP -> Ptr
            if (rd < kArm64GprCount) {
              kill_def(rd);
              if (mark_ptr(rd)) changed = true;
            }
          } else {
            if (rn < kArm64GprCount) {
              if (mark_64bit(rn, false)) changed = true;
              note_param_use(rn, make_uint64());
            }
            if (!(sets_flags && rd == 31u) && rd < kArm64GprCount) {
              const int8_t src_param =
                  (rn < kArm64GprCount) ? param_alias[rn] : -1;
              const bool src_is_ptr =
                  (rn < kArm64GprCount) && regs_[rn].is_pointer();
              const RegTypeInfo src_info =
                  (rn < kArm64GprCount) ? regs_[rn] : bottom();
              const PtrOrigin prev_origin =
                  (rn < kArm64GprCount) ? origins[rn] : PtrOrigin{};
              kill_def(rd);
              if (mark_64bit(rd, false)) changed = true;
              if (src_is_ptr) {
                const int64_t step = is_sub ? -imm : imm;
                const bool keep_elem = src_info.uniform_elem && !src_info.elem_conflict &&
                                       offset_aligned_to(step, src_info.elem_bytes);
                const RegTypeInfo prop = keep_elem
                    ? make_ptr(src_info.elem_bytes, src_info.is_signed, true)
                    : make_ptr();
                if (join_reg(rd, prop)) changed = true;
              }
              if (rn < kArm64GprCount && rn != rd) {
                origins[rd].base = static_cast<uint8_t>(rn);
                origins[rd].byte_offset = is_sub ? -imm : imm;
                origins[rd].has_scaled = false;
                origins[rd].scale_bytes = 0u;
                if (imm == 0 && !is_sub) {
                  param_alias[rd] = src_param;
                  if (src_is_ptr && join_reg(rd, src_info)) changed = true;
                }
              } else if (rn == rd && src_is_ptr) {
                // Preserve root pointer origin & param alias on in-place pointer bump (`add x0, x0, #4`).
                origins[rd] = prev_origin;
                origins[rd].byte_offset += (is_sub ? -imm : imm);
                param_alias[rd] = src_param;
              }
            }
          }
        } else {
          if (rn < kArm64GprCount) {
            if (mark_32bit_neutral(rn)) changed = true;
            note_param_use(rn, make_uint32());
          }
          if (!(sets_flags && rd == 31u) && rd < kArm64GprCount) {
            const bool rn_signed =
                (rn < kArm64GprCount) && reg_signed_hint_[rn] && !reg_unsigned_hint_[rn];
            kill_def(rd);
            if (rn_signed) {
              if (mark_signed_hint(rd, false)) changed = true;
            } else if (mark_32bit_neutral(rd)) {
              changed = true;
            }
          }
        }
        continue;
      }

      // 9. ADD/SUB (shifted register) — includes CMP/CMN reg & `add x, ptr, idx, lsl #k`
      if ((w & 0x1F200000u) == 0x0B000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const bool is_sub = ((w >> 30) & 1u) != 0u;
        const bool sets_flags = ((w >> 29) & 1u) != 0u;
        const uint32_t shift_type = (w >> 22) & 3u;
        const uint32_t rm = (w >> 16) & 31u;
        const uint32_t imm6 = (w >> 10) & 0x3Fu;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;

        if (sets_flags) {
          last_cmp.reg_a = static_cast<uint8_t>(rn);
          last_cmp.reg_b = static_cast<uint8_t>(rm);
          last_cmp.is_64 = sf;
          last_cmp.valid = (rn < kArm64GprCount || rm < kArm64GprCount);
        }

        if (shift_type == 2u && rm < kArm64GprCount) {
          // ASR shift -> signed hint on Rm
          if (mark_signed_hint(rm, sf)) changed = true;
          note_param_signed(rm, sf);
        }

        if (sf) {
          if (rn < kArm64GprCount) {
            if (mark_64bit(rn, false)) changed = true;
            note_param_use(rn, make_uint64());
          }
          if (rm < kArm64GprCount) {
            if (mark_64bit(rm, false)) changed = true;
            note_param_use(rm, make_uint64());
          }
          if (!(sets_flags && rd == 31u) && rd < kArm64GprCount) {
            const bool rn_ptr = (rn < kArm64GprCount) && regs_[rn].is_pointer();
            const bool rm_ptr = (rm < kArm64GprCount) && regs_[rm].is_pointer();
            kill_def(rd);
            if (mark_64bit(rd, false)) changed = true;
            if (!is_sub && shift_type == 0u) {
              const uint8_t scale =
                  (imm6 <= 4u) ? static_cast<uint8_t>(1u << imm6) : 0u;
              if (rn < kArm64GprCount && rn != rd && (rn_ptr || imm6 > 0u)) {
                origins[rd].base = static_cast<uint8_t>(rn);
                origins[rd].byte_offset = 0;
                origins[rd].has_scaled = true;
                origins[rd].scale_bytes = scale;
                if (rn_ptr && join_reg(rd, make_ptr())) changed = true;
              } else if (rm < kArm64GprCount && rm != rd && rm_ptr &&
                         imm6 == 0u) {
                origins[rd].base = static_cast<uint8_t>(rm);
                origins[rd].byte_offset = 0;
                origins[rd].has_scaled = true;
                origins[rd].scale_bytes = 1u;
                if (join_reg(rd, make_ptr())) changed = true;
              }
            } else if (rn_ptr) {
              if (join_reg(rd, make_ptr())) changed = true;
            }
          }
        } else {
          if (rn < kArm64GprCount) {
            if (mark_32bit_neutral(rn)) changed = true;
            note_param_use(rn, make_uint32());
          }
          if (rm < kArm64GprCount) {
            if (mark_32bit_neutral(rm)) changed = true;
            note_param_use(rm, make_uint32());
          }
          if (!(sets_flags && rd == 31u) && rd < kArm64GprCount) {
            const bool rn_s = (rn >= kArm64GprCount) || (reg_signed_hint_[rn] && !reg_unsigned_hint_[rn]);
            const bool rm_s = (rm >= kArm64GprCount) || (reg_signed_hint_[rm] && !reg_unsigned_hint_[rm]);
            const bool any_s = ((rn < kArm64GprCount && reg_signed_hint_[rn]) || (rm < kArm64GprCount && reg_signed_hint_[rm]));
            kill_def(rd);
            if (any_s && rn_s && rm_s) {
              if (mark_signed_hint(rd, false)) changed = true;
            } else if (mark_32bit_neutral(rd)) {
              changed = true;
            }
          }
        }
        continue;
      }

      // 10. ADD/SUB (extended register)
      if ((w & 0x1F200000u) == 0x0B200000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const bool is_sub = ((w >> 30) & 1u) != 0u;
        const bool sets_flags = ((w >> 29) & 1u) != 0u;
        const uint32_t rm = (w >> 16) & 31u;
        const uint32_t option = (w >> 13) & 7u;
        const uint32_t imm3 = (w >> 10) & 7u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;

        if (sets_flags) {
          last_cmp.reg_a = static_cast<uint8_t>(rn);
          last_cmp.reg_b = static_cast<uint8_t>(rm);
          last_cmp.is_64 = sf;
          last_cmp.valid = (rn < kArm64GprCount || rm < kArm64GprCount);
        }

        if (rm < kArm64GprCount) {
          if (option >= 4u && option <= 6u) {
            // SXTB, SXTH, SXTW
            if (mark_signed_hint(rm, false)) changed = true;
            note_param_signed(rm, false);
          } else if (option == 7u) {
            // SXTX
            if (mark_signed_hint(rm, true)) changed = true;
            note_param_signed(rm, true);
          } else if (option <= 2u) {
            // UXTB, UXTH, UXTW
            if (mark_unsigned_hint(rm, false)) changed = true;
            note_param_unsigned(rm, false);
          } else {
            // UXTX
            if (mark_unsigned_hint(rm, true)) changed = true;
            note_param_unsigned(rm, true);
          }
        }

        if (sf) {
          if (rn == 31u && !sets_flags) {
            if (rd < kArm64GprCount) {
              kill_def(rd);
              if (mark_ptr(rd)) changed = true;
            }
          } else {
            if (rn < kArm64GprCount) {
              if (mark_64bit(rn, false)) changed = true;
              note_param_use(rn, make_uint64());
            }
            if (!(sets_flags && rd == 31u) && rd < kArm64GprCount) {
              const bool rn_ptr =
                  (rn < kArm64GprCount) && regs_[rn].is_pointer();
              kill_def(rd);
              if (mark_64bit(rd, false)) changed = true;
              if (!is_sub && rn < kArm64GprCount && rn != rd) {
                const uint8_t scale =
                    (imm3 <= 4u) ? static_cast<uint8_t>(1u << imm3) : 0u;
                origins[rd].base = static_cast<uint8_t>(rn);
                origins[rd].byte_offset = 0;
                origins[rd].has_scaled = true;
                origins[rd].scale_bytes = scale;
                if (rn_ptr && join_reg(rd, make_ptr())) changed = true;
              }
            }
          }
        } else {
          if (rn < kArm64GprCount) {
            if (mark_32bit_neutral(rn)) changed = true;
            note_param_use(rn, make_uint32());
          }
          if (!(sets_flags && rd == 31u) && rd < kArm64GprCount) {
            const bool rn_s = (rn < kArm64GprCount) && reg_signed_hint_[rn] && !reg_unsigned_hint_[rn];
            const bool rm_s = (rm >= kArm64GprCount) || (option >= 4u && option <= 7u);
            kill_def(rd);
            if (rn_s && rm_s) {
              if (mark_signed_hint(rd, false)) changed = true;
            } else if (mark_32bit_neutral(rd)) {
              changed = true;
            }
          }
        }
        continue;
      }

      // 11. Logical (shifted register) — includes MOV Xd, Xm / MOV Wd, Wm
      if ((w & 0x1F000000u) == 0x0A000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t opc = (w >> 29) & 3u;
        const bool n_bit = ((w >> 21) & 1u) != 0u;
        const uint32_t rm = (w >> 16) & 31u;
        const uint32_t imm6 = (w >> 10) & 0x3Fu;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;

        const bool is_mov = (opc == 1u && !n_bit && rn == 31u && imm6 == 0u);
        if (is_mov) {
          if (sf) {
            if (rm < kArm64GprCount) {
              if (mark_64bit(rm, false)) changed = true;
              note_param_use(rm, make_uint64());
            }
            if (rd < kArm64GprCount) {
              const RegTypeInfo src_info =
                  (rm < kArm64GprCount) ? regs_[rm] : make_uint64();
              const bool src_signed =
                  (rm < kArm64GprCount) && reg_signed_hint_[rm] && !reg_unsigned_hint_[rm];
              const int8_t src_param =
                  (rm < kArm64GprCount) ? param_alias[rm] : -1;
              kill_def(rd);
              if (join_reg(rd, src_info.kind == RegTypeKind::Unknown
                                   ? make_uint64()
                                   : src_info)) {
                changed = true;
              }
              if (src_signed && !src_info.is_pointer()) {
                if (mark_signed_hint(rd, true)) changed = true;
              }
              if (rm < kArm64GprCount && rm != rd) {
                origins[rd].base = static_cast<uint8_t>(rm);
                origins[rd].byte_offset = 0;
                origins[rd].has_scaled = false;
                origins[rd].scale_bytes = 0u;
                param_alias[rd] = src_param;
              }
            }
          } else {
            if (rm < kArm64GprCount) {
              if (mark_32bit_neutral(rm)) changed = true;
              note_param_use(rm, make_uint32());
            }
            if (rd < kArm64GprCount) {
              const RegTypeInfo src_info =
                  (rm < kArm64GprCount) ? regs_[rm] : make_uint32();
              const bool src_signed =
                  (rm < kArm64GprCount) && reg_signed_hint_[rm] && !reg_unsigned_hint_[rm];
              const int8_t src_param =
                  (rm < kArm64GprCount) ? param_alias[rm] : -1;
              kill_def(rd);
              if (src_signed) {
                if (mark_signed_hint(rd, false)) changed = true;
              } else if (join_reg(rd, src_info.is_32bit() ? src_info : make_uint32())) {
                changed = true;
              }
              if (rm < kArm64GprCount && rm != rd) {
                param_alias[rd] = src_param;
              }
            }
          }
          continue;
        }

        if (sf) {
          if (rn < kArm64GprCount) {
            if (mark_64bit(rn, false)) changed = true;
            note_param_use(rn, make_uint64());
          }
          if (rm < kArm64GprCount) {
            if (mark_64bit(rm, false)) changed = true;
            note_param_use(rm, make_uint64());
          }
          if (!(opc == 3u && rd == 31u) && rd < kArm64GprCount) {
            kill_def(rd);
            if (mark_64bit(rd, false)) changed = true;
          }
        } else {
          if (rn < kArm64GprCount) {
            if (mark_32bit_neutral(rn)) changed = true;
            note_param_use(rn, make_uint32());
          }
          if (rm < kArm64GprCount) {
            if (mark_32bit_neutral(rm)) changed = true;
            note_param_use(rm, make_uint32());
          }
          if (!(opc == 3u && rd == 31u) && rd < kArm64GprCount) {
            kill_def(rd);
            if (mark_32bit_neutral(rd)) changed = true;
          }
        }
        continue;
      }

      // 12. Bitfield (SBFM / BFM / UBFM: SXTW, SXTH, SXTB, ASR, LSL, LSR)
      if ((w & 0x1F800000u) == 0x13000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t opc = (w >> 29) & 3u;
        const uint32_t immr = (w >> 16) & 0x3Fu;
        const uint32_t imms = (w >> 10) & 0x3Fu;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;

        if (opc == 0u) {
          // SBFM: SXTW / SXTH / SXTB / ASR
          const bool is_sxtw = (sf && immr == 0u && imms == 31u);
          const bool is_sxth_b = (immr == 0u && (imms == 15u || imms == 7u));
          const bool is_asr = (sf && imms == 63u) || (!sf && imms == 31u);
          if (is_sxtw || is_sxth_b) {
            if (rn < kArm64GprCount) {
              if (mark_signed_hint(rn, false)) changed = true;
              note_param_signed(rn, false);
            }
            kill_def(rd);
            if (rd < kArm64GprCount) {
              if (mark_signed_hint(rd, sf)) changed = true;
            }
          } else if (is_asr) {
            if (rn < kArm64GprCount) {
              if (mark_signed_hint(rn, sf)) changed = true;
              note_param_signed(rn, sf);
            }
            kill_def(rd);
            if (rd < kArm64GprCount) {
              if (mark_signed_hint(rd, sf)) changed = true;
            }
          } else {
            if (rn < kArm64GprCount) {
              if (mark_signed_hint(rn, sf)) changed = true;
              note_param_signed(rn, sf);
            }
            kill_def(rd);
            if (rd < kArm64GprCount) {
              if (mark_signed_hint(rd, sf)) changed = true;
            }
          }
        } else if (opc == 2u) {
          // UBFM: LSL / LSR / UXTB / UXTH
          const bool is_lsr = (sf && imms == 63u) || (!sf && imms == 31u);
          const bool is_lsl =
              (sf && imms != 63u && ((imms + 1u) == immr)) ||
              (!sf && imms != 31u && ((imms + 1u) == immr));
          if (is_lsr) {
            if (rn < kArm64GprCount) {
              if (mark_unsigned_hint(rn, sf)) changed = true;
              note_param_unsigned(rn, sf);
            }
            kill_def(rd);
            if (rd < kArm64GprCount) {
              if (mark_unsigned_hint(rd, sf)) changed = true;
            }
          } else if (is_lsl) {
            if (sf) {
              if (rn < kArm64GprCount) {
                if (mark_64bit(rn, false)) changed = true;
                note_param_use(rn, make_uint64());
              }
              kill_def(rd);
              if (rd < kArm64GprCount) {
                if (mark_64bit(rd, false)) changed = true;
              }
            } else {
              if (rn < kArm64GprCount) {
                if (mark_32bit_neutral(rn)) changed = true;
                note_param_use(rn, make_uint32());
              }
              kill_def(rd);
              if (rd < kArm64GprCount) {
                if (mark_32bit_neutral(rd)) changed = true;
              }
            }
          } else {
            if (rn < kArm64GprCount) {
              if (mark_unsigned_hint(rn, sf)) changed = true;
              note_param_unsigned(rn, sf);
            }
            kill_def(rd);
            if (rd < kArm64GprCount) {
              if (mark_unsigned_hint(rd, sf)) changed = true;
            }
          }
        } else {
          // BFM
          if (rn < kArm64GprCount) {
            if (sf ? mark_64bit(rn, false) : mark_32bit_neutral(rn)) {
              changed = true;
            }
          }
          kill_def(rd);
          if (rd < kArm64GprCount) {
            if (sf ? mark_64bit(rd, false) : mark_32bit_neutral(rd)) {
              changed = true;
            }
          }
        }
        continue;
      }

      // 13. Data-processing (2 source): UDIV, SDIV, LSLV, LSRV, ASRV, RORV
      if ((w & 0x5FE00000u) == 0x1AC00000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t rm = (w >> 16) & 31u;
        const uint32_t opcode = (w >> 10) & 0x3Fu;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;

        if (opcode == 3u) {
          // SDIV
          if (rn < kArm64GprCount) {
            if (mark_signed_hint(rn, sf)) changed = true;
            note_param_signed(rn, sf);
          }
          if (rm < kArm64GprCount) {
            if (mark_signed_hint(rm, sf)) changed = true;
            note_param_signed(rm, sf);
          }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_signed_hint(rd, sf)) changed = true;
        } else if (opcode == 2u) {
          // UDIV
          if (rn < kArm64GprCount) {
            if (mark_unsigned_hint(rn, sf)) changed = true;
            note_param_unsigned(rn, sf);
          }
          if (rm < kArm64GprCount) {
            if (mark_unsigned_hint(rm, sf)) changed = true;
            note_param_unsigned(rm, sf);
          }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_unsigned_hint(rd, sf)) changed = true;
        } else if (opcode == 10u) {
          // ASRV
          if (rn < kArm64GprCount) {
            if (mark_signed_hint(rn, sf)) changed = true;
            note_param_signed(rn, sf);
          }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_signed_hint(rd, sf)) changed = true;
        } else if (opcode == 9u) {
          // LSRV
          if (rn < kArm64GprCount) {
            if (mark_unsigned_hint(rn, sf)) changed = true;
            note_param_unsigned(rn, sf);
          }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_unsigned_hint(rd, sf)) changed = true;
        } else {
          // LSLV / RORV
          if (sf) {
            if (rn < kArm64GprCount) {
              if (mark_64bit(rn, false)) changed = true;
              note_param_use(rn, make_uint64());
            }
            kill_def(rd);
            if (rd < kArm64GprCount && mark_64bit(rd, false)) changed = true;
          } else {
            if (rn < kArm64GprCount) {
              if (mark_32bit_neutral(rn)) changed = true;
              note_param_use(rn, make_uint32());
            }
            kill_def(rd);
            if (rd < kArm64GprCount && mark_32bit_neutral(rd)) changed = true;
          }
        }
        continue;
      }

      // 13b. TBZ / TBNZ: test bit and branch
      if ((w & 0x7E000000u) == 0x36000000u) {
        const bool is_64 = ((w >> 31) & 1u) != 0u;
        const uint32_t b40 = (w >> 19) & 0x1Fu;
        const uint32_t rt = w & 31u;
        if (rt < kArm64GprCount) {
          if (is_64) {
            if (b40 == 31u) {
              if (mark_signed_hint(rt, true)) changed = true;
              note_param_signed(rt, true);
            } else {
              if (mark_64bit(rt, false)) changed = true;
              note_param_use(rt, make_uint64());
            }
          } else {
            if (b40 == 31u) {
              if (mark_signed_hint(rt, false)) changed = true;
              note_param_signed(rt, false);
            } else {
              if (mark_32bit_neutral(rt)) changed = true;
              note_param_use(rt, make_uint32());
            }
          }
        }
        continue;
      }

      // 13c. Logical (immediate): AND / ORR / EOR / ANDS (TST)
      if ((w & 0x1F800000u) == 0x12000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t opc = (w >> 29) & 3u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;
        if (sf) {
          if (rn < kArm64GprCount) {
            if (mark_64bit(rn, false)) changed = true;
            note_param_use(rn, make_uint64());
          }
          if (!(opc == 3u && rd == 31u) && rd < kArm64GprCount) {
            kill_def(rd);
            if (mark_64bit(rd, false)) changed = true;
          }
        } else {
          if (rn < kArm64GprCount) {
            if (mark_32bit_neutral(rn)) changed = true;
            note_param_use(rn, make_uint32());
          }
          if (!(opc == 3u && rd == 31u) && rd < kArm64GprCount) {
            kill_def(rd);
            if (mark_32bit_neutral(rd)) changed = true;
          }
        }
        continue;
      }

      // 13d. Data-processing (3 source): MADD / MSUB / SMADDL / UMADDL / SMULH / UMULH
      if ((w & 0x1F000000u) == 0x1B000000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t op31 = (w >> 21) & 7u;
        const uint32_t rm = (w >> 16) & 31u;
        const uint32_t ra = (w >> 10) & 31u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;
        if (op31 == 0u) {
          if (sf) {
            if (rn < kArm64GprCount) { if (mark_64bit(rn, false)) changed = true; note_param_use(rn, make_uint64()); }
            if (rm < kArm64GprCount) { if (mark_64bit(rm, false)) changed = true; note_param_use(rm, make_uint64()); }
            if (ra < kArm64GprCount) { if (mark_64bit(ra, false)) changed = true; note_param_use(ra, make_uint64()); }
            kill_def(rd);
            if (rd < kArm64GprCount && mark_64bit(rd, false)) changed = true;
          } else {
            const bool rn_s = (rn >= kArm64GprCount) || (reg_signed_hint_[rn] && !reg_unsigned_hint_[rn]);
            const bool rm_s = (rm >= kArm64GprCount) || (reg_signed_hint_[rm] && !reg_unsigned_hint_[rm]);
            const bool ra_s = (ra >= kArm64GprCount) || (reg_signed_hint_[ra] && !reg_unsigned_hint_[ra]);
            const bool any_s = (rn < kArm64GprCount && reg_signed_hint_[rn]) ||
                               (rm < kArm64GprCount && reg_signed_hint_[rm]) ||
                               (ra < kArm64GprCount && reg_signed_hint_[ra]);
            if (rn < kArm64GprCount) { if (mark_32bit_neutral(rn)) changed = true; note_param_use(rn, make_uint32()); }
            if (rm < kArm64GprCount) { if (mark_32bit_neutral(rm)) changed = true; note_param_use(rm, make_uint32()); }
            if (ra < kArm64GprCount) { if (mark_32bit_neutral(ra)) changed = true; note_param_use(ra, make_uint32()); }
            kill_def(rd);
            if (rd < kArm64GprCount) {
              if (any_s && rn_s && rm_s && ra_s) {
                if (mark_signed_hint(rd, false)) changed = true;
              } else if (mark_32bit_neutral(rd)) {
                changed = true;
              }
            }
          }
        } else if (sf && (op31 == 1u || op31 == 5u)) {
          // SMADDL / SMSUBL / UMADDL / UMSUBL: 32-bit inputs, 64-bit accumulator/output
          const bool is_s = (op31 == 1u);
          if (rn < kArm64GprCount) {
            if (is_s ? mark_signed_hint(rn, false) : mark_unsigned_hint(rn, false)) changed = true;
            if (is_s) note_param_signed(rn, false); else note_param_unsigned(rn, false);
          }
          if (rm < kArm64GprCount) {
            if (is_s ? mark_signed_hint(rm, false) : mark_unsigned_hint(rm, false)) changed = true;
            if (is_s) note_param_signed(rm, false); else note_param_unsigned(rm, false);
          }
          if (ra < kArm64GprCount) { if (mark_64bit(ra, is_s)) changed = true; }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_64bit(rd, is_s)) changed = true;
        } else if (sf && (op31 == 2u || op31 == 6u)) {
          // SMULH / UMULH
          const bool is_s = (op31 == 2u);
          if (rn < kArm64GprCount) { if (mark_64bit(rn, is_s)) changed = true; }
          if (rm < kArm64GprCount) { if (mark_64bit(rm, is_s)) changed = true; }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_64bit(rd, is_s)) changed = true;
        }
        continue;
      }

      // 13e. Data-processing (1 source): RBIT / REV16 / REV32 / REV / CLZ / CLS
      if ((w & 0x5FE00000u) == 0x5AC00000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;
        if (sf) {
          if (rn < kArm64GprCount) { if (mark_64bit(rn, false)) changed = true; note_param_use(rn, make_uint64()); }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_64bit(rd, false)) changed = true;
        } else {
          if (rn < kArm64GprCount) { if (mark_32bit_neutral(rn)) changed = true; note_param_use(rn, make_uint32()); }
          kill_def(rd);
          if (rd < kArm64GprCount && mark_32bit_neutral(rd)) changed = true;
        }
        continue;
      }

      // 13f. ADC / ADCS / SBC / SBCS, CCMP / CCMN, EXTR
      if ((w & 0x1FE0FC00u) == 0x1A000000u ||
          (w & 0x1FE00400u) == 0x3A400000u ||
          (w & 0x1F800000u) == 0x13800000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const bool is_ccmp = (w & 0x1FE00400u) == 0x3A400000u;
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rd = w & 31u;
        if (rn < kArm64GprCount) {
          if (sf ? mark_64bit(rn, false) : mark_32bit_neutral(rn)) changed = true;
          note_param_use(rn, sf ? make_uint64() : make_uint32());
        }
        if (!is_ccmp && rd < kArm64GprCount) {
          kill_def(rd);
          if (sf ? mark_64bit(rd, false) : mark_32bit_neutral(rd)) changed = true;
        }
        continue;
      }

      // 13g. Exclusive / Acquire-Release / LSE Atomics base pointer deref
      if ((w & 0x3F000000u) == 0x08000000u || (w & 0x3F200000u) == 0x38200000u) {
        const uint32_t size = (w >> 30) & 3u;
        const uint8_t elem_bytes = static_cast<uint8_t>(1u << size);
        const uint32_t rn = (w >> 5) & 31u;
        const uint32_t rt = w & 31u;
        if (rn < kArm64GprCount) {
          note_deref_with_chain(rn, elem_bytes, false, 0, false, 0u);
        }
        if (rt < kArm64GprCount) {
          kill_def(rt);
          if (size == 3u) { if (mark_64bit(rt, false)) changed = true; }
          else { if (mark_32bit_neutral(rt)) changed = true; }
        }
        continue;
      }

      // 14. Move wide immediate (MOVZ / MOVN / MOVK)
      if ((w & 0x1F800000u) == 0x12800000u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t opc = (w >> 29) & 3u;
        const uint32_t rd = w & 31u;
        kill_def(rd);
        if (rd < kArm64GprCount) {
          if (opc == 0u) {
            // MOVN: bitwise NOT of imm16 -> negative constant (-1 / 0xFFFFFFFF)
            if (mark_signed_hint(rd, sf)) changed = true;
          } else if (sf ? mark_64bit(rd, false) : mark_32bit_neutral(rd)) {
            changed = true;
          }
        }
        continue;
      }

      // 15. FP <-> GPR conversions & moves: FCVTZS / FCVTZU / FMOV (to GPR)
      if ((w & 0x5F200000u) == 0x1E200000u && ((w >> 10) & 0x3Fu) == 0u) {
        const bool sf = ((w >> 31) & 1u) != 0u;
        const uint32_t rmode = (w >> 19) & 3u;
        const uint32_t opcode = (w >> 16) & 7u;
        const uint32_t rd = w & 31u;
        // rmode==3 && opcode in {0: FCVTZS, 1: FCVTZU} or rmode==0 && opcode in {4: FCVTZS, 5: FCVTZU, 6: FMOV}
        if ((rmode == 3u && (opcode == 0u || opcode == 1u)) ||
            (rmode == 0u && (opcode == 4u || opcode == 5u || opcode == 6u))) {
          kill_def(rd);
          if (rd < kArm64GprCount) {
            if (opcode == 0u || opcode == 4u) {
              if (mark_signed_hint(rd, sf)) changed = true;
            } else if (opcode == 1u || opcode == 5u) {
              if (mark_unsigned_hint(rd, sf)) changed = true;
            } else {
              if (sf ? mark_64bit(rd, false) : mark_32bit_neutral(rd)) changed = true;
            }
          }
        }
        continue;
      }

      // 16. NEON SMOV / UMOV to GPR
      if ((w & 0xBFE0BC00u) == 0x0E002C00u || (w & 0xBFE0BC00u) == 0x0E003C00u) {
        const bool is_64 = ((w >> 30) & 1u) != 0u;
        const bool is_signed = ((w & 0xBFE0BC00u) == 0x0E002C00u);
        const uint32_t rd = w & 31u;
        kill_def(rd);
        if (rd < kArm64GprCount) {
          if (is_signed) {
            if (mark_signed_hint(rd, is_64)) changed = true;
          } else {
            if (mark_unsigned_hint(rd, is_64)) changed = true;
          }
        }
        continue;
      }
    }

    // Check convergence ignoring deref_count saturation increments
    if (!changed) {
      bool structural_change = false;
      for (uint32_t i = 0; i < kArm64GprCount; ++i) {
        RegTypeInfo a = prev_regs[i];
        RegTypeInfo b = regs_[i];
        a.deref_count = 0u;
        b.deref_count = 0u;
        if (!equals(a, b)) {
          structural_change = true;
          break;
        }
      }
      if (!structural_change) {
        for (uint32_t i = 0; i < kArm64IntParamMax; ++i) {
          RegTypeInfo a = prev_params[i];
          RegTypeInfo b = params_[i];
          a.deref_count = 0u;
          b.deref_count = 0u;
          if (!equals(a, b)) {
            structural_change = true;
            break;
          }
        }
      }
      if (!structural_change) {
        converged = true;
        ++iter;
        break;
      }
    }
  }

  finalize_hints();

  if (out != nullptr) {
    out->int_param_count = int_param_count_;
    out->iterations = iter;
    out->converged = converged;
    out->ret_type = regs_[0];
    for (uint32_t i = 0; i < kArm64GprCount; ++i) out->regs[i] = regs_[i];
    for (uint32_t i = 0; i < kArm64IntParamMax; ++i) {
      out->params[i] = params_[i];
    }
  }
}

bool infer_arm64_reg_types(const uint32_t* words,
                           uint32_t word_count,
                           uint32_t int_param_count,
                           Arm64RegTypeResult* out,
                           const RegTypeInfo* seeded_params,
                           uint32_t seeded_param_count) noexcept {
  if (out == nullptr) return false;
  Arm64TypeLattice lattice;
  lattice.analyze(words, word_count, int_param_count, out, seeded_params, seeded_param_count);
  return out->converged;
}

}  // namespace decompiler
}  // namespace hex
