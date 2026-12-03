#include "analysis/field_access_verifier.hpp"

#include <stddef.h>
#include <stdint.h>

namespace {

constexpr uint32_t kMaxDistinctOtherOffsets = 32u;
constexpr uint32_t kHardMaxInsns = 1024u;

inline uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) |
         (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) |
         (static_cast<uint32_t>(p[3]) << 24);
}

inline int32_t read_i32_le(const uint8_t* p) {
  return static_cast<int32_t>(read_u32_le(p));
}

inline uint64_t read_u64_le(const uint8_t* p) {
  const uint64_t lo = static_cast<uint64_t>(read_u32_le(p));
  const uint64_t hi = static_cast<uint64_t>(read_u32_le(p + 4u));
  return lo | (hi << 32);
}

inline int64_t sign_extend(uint64_t val, uint32_t bits) {
  if (bits == 0u) return 0;
  if (bits >= 64u) return static_cast<int64_t>(val);
  const uint64_t mask = (1ULL << bits) - 1ULL;
  const uint64_t v = val & mask;
  const uint64_t sign_bit = 1ULL << (bits - 1u);
  if ((v & sign_bit) != 0ULL) {
    const uint64_t mag = (1ULL << bits) - v;
    return -static_cast<int64_t>(mag);
  }
  return static_cast<int64_t>(v);
}

inline bool add_va_signed(uint64_t base, int64_t delta, uint64_t& out) {
  if (delta < 0) {
    // Handle INT64_MIN safely without signed negation UB.
    const uint64_t mag = static_cast<uint64_t>(-(delta + 1)) + 1ULL;
    if (mag > base) return false;
    out = base - mag;
    return true;
  }
  const uint64_t pos = static_cast<uint64_t>(delta);
  if (pos > UINT64_MAX - base) return false;
  out = base + pos;
  return true;
}

inline int64_t wrapping_add_i64(int64_t a, int64_t b) {
  return static_cast<int64_t>(static_cast<uint64_t>(a) + static_cast<uint64_t>(b));
}

inline uint16_t lookup_helper(
    const HexFieldHelperEntry* helpers,
    uint32_t helper_count,
    uint64_t va) {
  if (helpers == nullptr || helper_count == 0u) return HEX_HELPER_NONE;
  for (uint32_t i = 0u; i < helper_count; ++i) {
    if (helpers[i].stub_va == va) {
      return helpers[i].helper_id;
    }
  }
  return HEX_HELPER_NONE;
}

inline bool lookup_ivar_offset(
    const HexFieldIvarOffsetEntry* ivar_offsets,
    uint32_t ivar_offset_count,
    uint64_t va,
    int64_t& out_offset) {
  if (ivar_offsets == nullptr || ivar_offset_count == 0u) return false;
  for (uint32_t i = 0u; i < ivar_offset_count; ++i) {
    if (ivar_offsets[i].var_va == va) {
      out_offset = ivar_offsets[i].const_offset;
      return true;
    }
  }
  return false;
}

struct OtherOffsetSet {
  int64_t target = 0;
  int64_t seen[kMaxDistinctOtherOffsets] = {};
  uint32_t count = 0u;

  void add(int64_t off) {
    if (off == target) return;
    for (uint32_t i = 0u; i < count && i < kMaxDistinctOtherOffsets; ++i) {
      if (seen[i] == off) return;
    }
    if (count < kMaxDistinctOtherOffsets) {
      seen[count] = off;
    }
    count++;
  }
};

enum class ValKind : uint8_t {
  kUnknown = 0u,
  kSelfPlusOff = 1u,
  kConstImm = 2u,
  kPageAddr = 3u,
  kLoadedFromVa = 4u,
  kArgValue = 5u,
  kArgPtr = 6u,
  kLoadedTargetField = 7u,
};

struct RegVal {
  ValKind kind = ValKind::kUnknown;
  int64_t val = 0;
  uint64_t va = 0ULL;
  uint16_t size = 0u;
  uint8_t via = HEX_VIA_NONE;
  uint8_t from_ivar = 0u;
};

inline RegVal make_unknown() { return RegVal{}; }

inline RegVal make_self(int64_t off, uint8_t from_ivar = 0u) {
  RegVal r{};
  r.kind = ValKind::kSelfPlusOff;
  r.val = off;
  r.from_ivar = from_ivar;
  return r;
}

inline RegVal make_const(int64_t imm, uint8_t from_ivar = 0u) {
  RegVal r{};
  r.kind = ValKind::kConstImm;
  r.val = imm;
  r.from_ivar = from_ivar;
  return r;
}

inline RegVal make_page_addr(uint64_t va) {
  RegVal r{};
  r.kind = ValKind::kPageAddr;
  r.va = va;
  return r;
}

inline RegVal make_loaded_va(uint64_t va) {
  RegVal r{};
  r.kind = ValKind::kLoadedFromVa;
  r.va = va;
  return r;
}

inline RegVal make_arg_val() {
  RegVal r{};
  r.kind = ValKind::kArgValue;
  return r;
}

inline RegVal make_arg_ptr() {
  RegVal r{};
  r.kind = ValKind::kArgPtr;
  return r;
}

inline RegVal make_loaded_target(uint16_t size, uint8_t via, uint8_t from_ivar = 0u) {
  RegVal r{};
  r.kind = ValKind::kLoadedTargetField;
  r.size = size;
  r.via = via;
  r.from_ivar = from_ivar;
  return r;
}

inline uint8_t direct_via_for_cc(uint8_t call_conv) {
  if (call_conv == HEX_FIELD_CC_SWIFT) return HEX_VIA_SWIFT_SELF;
  if (call_conv == HEX_FIELD_CC_CXX_THIS || call_conv == HEX_FIELD_CC_CXX_WIN64) {
    return HEX_VIA_CXX_THIS;
  }
  return HEX_VIA_DIRECT;
}

struct VerifyAccState {
  const HexFieldVerifyReq& req;
  const HexFieldHelperEntry* helpers;
  uint32_t helper_count;
  const HexFieldIvarOffsetEntry* ivar_offsets;
  uint32_t ivar_offset_count;

  OtherOffsetSet others;
  uint8_t getter = 0u;
  uint8_t setter = 0u;
  uint8_t from_argument = 0u;
  uint8_t via = HEX_VIA_NONE;
  uint16_t measured_size = 0u;
  uint32_t insns_scanned = 0u;
  uint32_t match_insn_off = HEX_FIELD_NO_MATCH_OFF;
  uint64_t match_va = 0ULL;
  uint32_t flags = 0u;
  bool hit_terminator = false;
  bool hit_partial = false;
  bool hit_truncated = false;

  void record_match_site(uint32_t insn_off, uint64_t va) {
    if (match_insn_off == HEX_FIELD_NO_MATCH_OFF) {
      match_insn_off = insn_off;
      match_va = va;
    }
  }

  void set_via_if_better(uint8_t candidate_via, uint16_t size) {
    if (candidate_via != HEX_VIA_NONE) {
      if (via == HEX_VIA_NONE || via == HEX_VIA_DIRECT) {
        via = candidate_via;
      }
    }
    if (measured_size == 0u && size != 0u) {
      measured_size = size;
    }
  }

  void note_getter(uint16_t size, uint8_t candidate_via, uint32_t insn_off, uint64_t va) {
    getter = 1u;
    set_via_if_better(candidate_via, size);
    record_match_site(insn_off, va);
  }

  void note_setter(
      uint16_t size,
      uint8_t candidate_via,
      bool from_arg,
      uint32_t insn_off,
      uint64_t va) {
    setter = 1u;
    if (from_arg) from_argument = 1u;
    set_via_if_better(candidate_via, size);
    record_match_site(insn_off, va);
  }

  // Evaluate a recognized runtime helper call with up to 4 ABI arguments.
  // Returns the abstract value placed into the integer return register (x0 / rax).
  RegVal apply_helper(
      uint16_t helper_id,
      const RegVal& arg0,
      const RegVal& arg1,
      const RegVal& arg2,
      const RegVal& arg3,
      bool is_tail_call,
      uint32_t insn_off,
      uint64_t insn_va) {
    if (is_tail_call) {
      flags |= HEX_FIELD_RES_FLAG_TAIL_CALL;
      hit_terminator = true;
    }

    switch (helper_id) {
      case HEX_HELPER_OBJC_GET_PROPERTY: {
        // id objc_getProperty(id self, SEL _cmd, ptrdiff_t offset, BOOL atomic)
        if (arg0.kind == ValKind::kSelfPlusOff && arg2.kind == ValKind::kConstImm) {
          const int64_t eff = wrapping_add_i64(arg0.val, arg2.val);
          if (arg0.from_ivar || arg2.from_ivar) {
            flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          }
          if (eff == req.target_offset) {
            record_match_site(insn_off, insn_va);
            if (is_tail_call) {
              note_getter(8u, HEX_VIA_GET_PROPERTY, insn_off, insn_va);
            }
            return make_loaded_target(8u, HEX_VIA_GET_PROPERTY, arg0.from_ivar | arg2.from_ivar);
          }
          others.add(eff);
        }
        return make_unknown();
      }

      case HEX_HELPER_OBJC_SET_PROPERTY: {
        // void objc_setProperty(id self, SEL _cmd, ptrdiff_t offset, id newValue, BOOL atomic, signed char copy)
        if (arg0.kind == ValKind::kSelfPlusOff && arg2.kind == ValKind::kConstImm) {
          const int64_t eff = wrapping_add_i64(arg0.val, arg2.val);
          if (arg0.from_ivar || arg2.from_ivar) {
            flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          }
          if (eff == req.target_offset) {
            const bool from_arg = (arg3.kind == ValKind::kArgValue);
            note_setter(8u, HEX_VIA_SET_PROPERTY, from_arg, insn_off, insn_va);
          } else {
            others.add(eff);
          }
        }
        return make_unknown();
      }

      case HEX_HELPER_OBJC_SET_PROPERTY4: {
        // void objc_setProperty_{atomic,nonatomic}[_copy](id self, SEL _cmd, id newValue, ptrdiff_t offset)
        if (arg0.kind == ValKind::kSelfPlusOff && arg3.kind == ValKind::kConstImm) {
          const int64_t eff = wrapping_add_i64(arg0.val, arg3.val);
          if (arg0.from_ivar || arg3.from_ivar) {
            flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          }
          if (eff == req.target_offset) {
            const bool from_arg = (arg2.kind == ValKind::kArgValue);
            note_setter(8u, HEX_VIA_SET_PROPERTY4, from_arg, insn_off, insn_va);
          } else {
            others.add(eff);
          }
        }
        return make_unknown();
      }

      case HEX_HELPER_OBJC_STORE_STRONG: {
        // void objc_storeStrong(id *location, id obj)
        if (arg0.kind == ValKind::kSelfPlusOff) {
          if (arg0.from_ivar) flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (arg0.val == req.target_offset) {
            const bool from_arg = (arg1.kind == ValKind::kArgValue);
            note_setter(8u, HEX_VIA_STORE_STRONG, from_arg, insn_off, insn_va);
          } else {
            others.add(arg0.val);
          }
        }
        return make_unknown();
      }

      case HEX_HELPER_OBJC_LOAD_WEAK: {
        // id objc_loadWeakRetained(id *location) / objc_loadWeak(id *location)
        if (arg0.kind == ValKind::kSelfPlusOff) {
          if (arg0.from_ivar) flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (arg0.val == req.target_offset) {
            record_match_site(insn_off, insn_va);
            if (is_tail_call) {
              note_getter(8u, HEX_VIA_LOAD_WEAK, insn_off, insn_va);
            }
            return make_loaded_target(8u, HEX_VIA_LOAD_WEAK, arg0.from_ivar);
          }
          others.add(arg0.val);
        }
        return make_unknown();
      }

      case HEX_HELPER_OBJC_STORE_WEAK: {
        // id objc_storeWeak(id *location, id obj) / objc_initWeak / objc_destroyWeak
        if (arg0.kind == ValKind::kSelfPlusOff) {
          if (arg0.from_ivar) flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (arg0.val == req.target_offset) {
            const bool from_arg = (arg1.kind == ValKind::kArgValue);
            note_setter(8u, HEX_VIA_STORE_WEAK, from_arg, insn_off, insn_va);
          } else {
            others.add(arg0.val);
          }
        }
        return make_unknown();
      }

      case HEX_HELPER_OBJC_COPY_STRUCT: {
        // void objc_copyStruct(void *dest, const void *src, ptrdiff_t size, BOOL atomic, BOOL hasStrong)
        uint16_t copy_sz = 0u;
        if (arg2.kind == ValKind::kConstImm && arg2.val > 0 && arg2.val <= 65535) {
          copy_sz = static_cast<uint16_t>(arg2.val);
        } else if (req.target_size > 0u && req.target_size <= 65535u) {
          copy_sz = static_cast<uint16_t>(req.target_size);
        }

        if (arg1.kind == ValKind::kSelfPlusOff) {
          if (arg1.from_ivar) flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (arg1.val == req.target_offset) {
            note_getter(copy_sz, HEX_VIA_COPY_STRUCT, insn_off, insn_va);
          } else {
            others.add(arg1.val);
          }
        } else if (arg0.kind == ValKind::kSelfPlusOff) {
          if (arg0.from_ivar) flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (arg0.val == req.target_offset) {
            const bool from_arg =
                (arg1.kind == ValKind::kArgValue || arg1.kind == ValKind::kArgPtr);
            note_setter(copy_sz, HEX_VIA_COPY_STRUCT, from_arg, insn_off, insn_va);
          } else {
            others.add(arg0.val);
          }
        }
        return make_unknown();
      }

      case HEX_HELPER_ARC_IDENTITY: {
        flags |= HEX_FIELD_RES_FLAG_ARC_PASSTHROUGH;
        if (is_tail_call && arg0.kind == ValKind::kLoadedTargetField) {
          note_getter(arg0.size, arg0.via, insn_off, insn_va);
        }
        return arg0;
      }

      case HEX_HELPER_ARC_RELEASE: {
        return make_unknown();
      }

      default:
        return make_unknown();
    }
  }

  HexFieldVerifyRes finalize() const {
    HexFieldVerifyRes res{};
    res.getter = getter;
    res.setter = setter;
    res.from_argument = from_argument;
    res.via = via;
    res.measured_size = measured_size;
    res.other_offsets = others.count;
    res.insns_scanned = insns_scanned;
    res.match_insn_off = match_insn_off;
    res.match_va = match_va;
    res.flags = flags;

    if (req.mode == HEX_FIELD_MODE_GETTER) {
      res.setter = 0u;
      res.from_argument = 0u;
      if (res.getter == 0u) {
        res.via = HEX_VIA_NONE;
        res.measured_size = 0u;
        res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
        res.match_va = 0ULL;
      }
    } else if (req.mode == HEX_FIELD_MODE_SETTER) {
      res.getter = 0u;
      if (res.setter == 0u) {
        res.via = HEX_VIA_NONE;
        res.measured_size = 0u;
        res.from_argument = 0u;
        res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
        res.match_va = 0ULL;
      }
    }

    res.exclusive = ((res.getter != 0u || res.setter != 0u) && res.other_offsets == 0u) ? 1u : 0u;

    if (hit_truncated) {
      res.completeness = HEX_COMPLETENESS_TRUNCATED;
    } else if (hit_partial) {
      res.completeness = HEX_COMPLETENESS_PARTIAL;
    } else if (hit_terminator) {
      res.completeness = HEX_COMPLETENESS_EXACT;
    } else {
      res.completeness = HEX_COMPLETENESS_PARTIAL;
    }
    return res;
  }
};

// ============================================================================
// ARM64 / ARM64E Verifier
// ============================================================================

inline bool is_arm64_pac_or_hint(uint32_t w, bool& is_pac) {
  is_pac = false;
  // PACIASP / PACIBSP / AUTIASP / AUTIBSP / PACIAZ / PACIBZ / AUTIAZ / AUTIBZ / XPACLRI
  if (w == 0xD503233Fu || w == 0xD503237Fu ||
      w == 0xD50323BFu || w == 0xD50323FFu ||
      w == 0xD503231Fu || w == 0xD503235Fu ||
      w == 0xD503239Fu || w == 0xD50323DFu ||
      w == 0xD50320FFu) {
    is_pac = true;
    return true;
  }
  // BTI / NOP / general HINT
  if ((w & 0xFFFFF01Fu) == 0xD503201Fu) {
    return true;
  }
  // PACIA / PACIB / AUTIA / AUTIB / XPACI / XPACD (data-processing 1-source PAC)
  if ((w & 0xFFFFE000u) == 0xDAC10000u || (w & 0xFFFFE000u) == 0xDAC12000u ||
      (w & 0xFFFFFC00u) == 0xDAC14000u || (w & 0xFFFFFC00u) == 0xDAC14400u) {
    is_pac = true;
    return true;
  }
  return false;
}

inline bool is_arm64_ret(uint32_t w, bool& is_pac) {
  if (w == 0xD65F0BFFu || w == 0xD65F0FFFu) {
    is_pac = true;
    return true;
  }
  if ((w & 0xFFFFFC1Fu) == 0xD65F0000u) {
    is_pac = false;
    return true;
  }
  return false;
}

inline bool resolve_arm64_b26(uint64_t pc, uint32_t w, uint64_t& out_target) {
  const int64_t disp = sign_extend(w & 0x03FFFFFFu, 26u) * 4;
  return add_va_signed(pc, disp, out_target);
}

inline void clobber_arm64_caller_saved(RegVal gp[32], RegVal fp[32]) {
  for (uint32_t r = 0u; r <= 18u; ++r) {
    gp[r] = make_unknown();
  }
  for (uint32_t r = 0u; r <= 7u; ++r) {
    fp[r] = make_unknown();
  }
  for (uint32_t r = 16u; r <= 31u; ++r) {
    fp[r] = make_unknown();
  }
}

HexFieldVerifyRes verify_arm64(
    const uint8_t* code,
    uint32_t code_len,
    const HexFieldVerifyReq& req,
    const HexFieldHelperEntry* helpers,
    uint32_t helper_count,
    const HexFieldIvarOffsetEntry* ivar_offsets,
    uint32_t ivar_offset_count) {
  VerifyAccState st{req, helpers, helper_count, ivar_offsets, ivar_offset_count, {req.target_offset}};

  if (code_len < 4u) {
    HexFieldVerifyRes res{};
    res.completeness = HEX_COMPLETENESS_UNSUPPORTED;
    res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
    return res;
  }

  const uint32_t max_insns =
      (req.max_insns == 0u) ? HEX_FIELD_DEFAULT_MAX_INSNS
                            : (req.max_insns > kHardMaxInsns ? kHardMaxInsns : req.max_insns);

  RegVal gp[32] = {};
  RegVal fp[32] = {};

  uint8_t self_reg = req.self_reg;
  if (self_reg == HEX_FIELD_REG_DEFAULT) {
    self_reg = (req.call_conv == HEX_FIELD_CC_SWIFT) ? 20u : 0u;
  }
  if (self_reg >= 31u) {
    HexFieldVerifyRes res{};
    res.completeness = HEX_COMPLETENESS_UNSUPPORTED;
    res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
    return res;
  }
  gp[self_reg] = make_self(0);

  // Set incoming setter value argument registers based on calling convention.
  if (req.call_conv == HEX_FIELD_CC_SWIFT) {
    gp[0] = make_arg_val();
    fp[0] = make_arg_val();
  } else if (req.call_conv == HEX_FIELD_CC_CXX_THIS) {
    gp[1] = make_arg_val();
    fp[0] = make_arg_val();
  } else {
    // Darwin ARM64 ObjC: (self=x0, _cmd=x1, value=x2/v0)
    gp[2] = make_arg_val();
    fp[0] = make_arg_val();
  }

  const uint8_t default_direct_via = direct_via_for_cc(req.call_conv);
  const uint32_t total_words = code_len / 4u;

  for (uint32_t idx = 0u; idx < total_words; ++idx) {
    if (st.insns_scanned >= max_insns) {
      st.hit_truncated = true;
      break;
    }

    const uint32_t insn_off = idx * 4u;
    const uint64_t pc = req.func_va + static_cast<uint64_t>(insn_off);
    const uint32_t w = read_u32_le(code + insn_off);
    st.insns_scanned++;

    // 1. PAC / HINT / NOP
    bool is_pac = false;
    if (is_arm64_pac_or_hint(w, is_pac)) {
      if (is_pac) st.flags |= HEX_FIELD_RES_FLAG_PAC_PRESENT;
      continue;
    }

    // 2. RET / RETAA / RETAB
    if (is_arm64_ret(w, is_pac)) {
      if (is_pac) st.flags |= HEX_FIELD_RES_FLAG_PAC_PRESENT;
      st.hit_terminator = true;
      if (gp[0].kind == ValKind::kLoadedTargetField) {
        st.note_getter(gp[0].size, gp[0].via, insn_off, pc);
      } else if (fp[0].kind == ValKind::kLoadedTargetField) {
        st.note_getter(fp[0].size, fp[0].via, insn_off, pc);
      }
      break;
    }

    // 3. Direct B (tail call) / BL (call)
    if ((w & 0xFC000000u) == 0x14000000u || (w & 0xFC000000u) == 0x94000000u) {
      const bool is_tail = ((w & 0x80000000u) == 0u);
      uint64_t target_va = 0ULL;
      if (resolve_arm64_b26(pc, w, target_va)) {
        const uint16_t hid = lookup_helper(helpers, helper_count, target_va);
        if (hid != HEX_HELPER_NONE) {
          const RegVal a0 = gp[0];
          const RegVal a1 = gp[1];
          const RegVal a2 = gp[2];
          const RegVal a3 = gp[3];
          const RegVal retv = st.apply_helper(hid, a0, a1, a2, a3, is_tail, insn_off, pc);
          if (is_tail) break;
          clobber_arm64_caller_saved(gp, fp);
          gp[0] = retv;
          continue;
        }
      }
      if (is_tail) {
        st.hit_partial = true;
        break;
      }
      clobber_arm64_caller_saved(gp, fp);
      st.hit_partial = true;
      continue;
    }

    // 4. Indirect BR / BLR / BRAA / BRAB / BLRAA / BLRAB / BRAAZ / BRABZ / BLRAAZ / BLRABZ
    const bool is_br = ((w & 0xFFFFFC1Fu) == 0xD61F0000u);
    const bool is_blr = ((w & 0xFFFFFC1Fu) == 0xD63F0000u);
    const bool is_pac_br = ((w & 0xFEFFF800u) == 0xD61F0800u);
    const bool is_pac_blr = ((w & 0xFEFFF800u) == 0xD63F0800u);
    if (is_br || is_blr || is_pac_br || is_pac_blr) {
      if (is_pac_br || is_pac_blr) st.flags |= HEX_FIELD_RES_FLAG_PAC_PRESENT;
      const bool is_tail = (is_br || is_pac_br);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      uint16_t hid = HEX_HELPER_NONE;
      if (rn < 31u && (gp[rn].kind == ValKind::kLoadedFromVa || gp[rn].kind == ValKind::kPageAddr)) {
        hid = lookup_helper(helpers, helper_count, gp[rn].va);
      }
      if (hid != HEX_HELPER_NONE) {
        st.flags |= HEX_FIELD_RES_FLAG_INDIRECT_HELPER;
        const RegVal a0 = gp[0];
        const RegVal a1 = gp[1];
        const RegVal a2 = gp[2];
        const RegVal a3 = gp[3];
        const RegVal retv = st.apply_helper(hid, a0, a1, a2, a3, is_tail, insn_off, pc);
        if (is_tail) break;
        clobber_arm64_caller_saved(gp, fp);
        gp[0] = retv;
        continue;
      }
      if (is_tail) {
        st.hit_partial = true;
        break;
      }
      clobber_arm64_caller_saved(gp, fp);
      st.hit_partial = true;
      continue;
    }

    // 5. Conditional branches (B.cond, CBZ/CBNZ, TBZ/TBNZ)
    if ((w & 0xFF000010u) == 0x54000000u ||
        (w & 0x7E000000u) == 0x34000000u ||
        (w & 0x7E000000u) == 0x36000000u) {
      st.hit_partial = true;
      continue;
    }

    // 6. ADRP / ADR
    if ((w & 0x9F000000u) == 0x90000000u || (w & 0x9F000000u) == 0x10000000u) {
      const bool is_adrp = ((w & 0x80000000u) != 0u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      const uint64_t immlo = static_cast<uint64_t>((w >> 29) & 3u);
      const uint64_t immhi = static_cast<uint64_t>((w >> 5) & 0x7FFFFu);
      const uint64_t imm21 = (immhi << 2) | immlo;
      const int64_t delta = sign_extend(imm21, 21u) * (is_adrp ? 4096LL : 1LL);
      const uint64_t base_pc = is_adrp ? (pc & ~0xFFFULL) : pc;
      uint64_t addr = 0ULL;
      if (rd < 31u) {
        if (add_va_signed(base_pc, delta, addr)) {
          gp[rd] = make_page_addr(addr);
        } else {
          gp[rd] = make_unknown();
        }
      }
      continue;
    }

    // 7. MOVZ / MOVK / MOVN
    if ((w & 0x7F800000u) == 0x52800000u ||
        (w & 0x7F800000u) == 0x72800000u ||
        (w & 0x7F800000u) == 0x12800000u) {
      const uint8_t sf = static_cast<uint8_t>((w >> 31) & 1u);
      const uint8_t opc = static_cast<uint8_t>((w >> 29) & 3u);
      const uint8_t hw = static_cast<uint8_t>((w >> 21) & 3u);
      const uint64_t imm16 = static_cast<uint64_t>((w >> 5) & 0xFFFFu);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u && (sf != 0u || hw < 2u)) {
        const uint32_t shift = static_cast<uint32_t>(hw) * 16u;
        if (opc == 2u) {
          // MOVZ
          gp[rd] = make_const(static_cast<int64_t>(imm16 << shift));
        } else if (opc == 0u) {
          // MOVN
          uint64_t v = ~(imm16 << shift);
          if (sf == 0u) v &= 0xFFFFFFFFULL;
          gp[rd] = make_const(static_cast<int64_t>(v));
        } else if (opc == 3u) {
          // MOVK
          if (gp[rd].kind == ValKind::kConstImm) {
            uint64_t cur = static_cast<uint64_t>(gp[rd].val);
            cur &= ~(0xFFFFULL << shift);
            cur |= (imm16 << shift);
            if (sf == 0u) cur &= 0xFFFFFFFFULL;
            gp[rd] = make_const(static_cast<int64_t>(cur), gp[rd].from_ivar);
          } else {
            gp[rd] = make_unknown();
          }
        }
      }
      continue;
    }

    // 8. ORR (shifted register): MOV rd, rm when rn == 31, shift == 0, imm6 == 0
    if ((w & 0x7F200000u) == 0x2A000000u) {
      const uint8_t sf = static_cast<uint8_t>((w >> 31) & 1u);
      const uint8_t shift_type = static_cast<uint8_t>((w >> 22) & 3u);
      const uint8_t rm = static_cast<uint8_t>((w >> 16) & 31u);
      const uint8_t imm6 = static_cast<uint8_t>((w >> 10) & 63u);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) {
        if (rn == 31u && shift_type == 0u && imm6 == 0u) {
          if (rm == 31u) {
            gp[rd] = make_const(0);
          } else if (sf == 0u && gp[rm].kind == ValKind::kSelfPlusOff) {
            gp[rd] = make_unknown();
          } else {
            gp[rd] = gp[rm];
          }
        } else {
          gp[rd] = make_unknown();
        }
      }
      continue;
    }

    // 9. ADD / SUB (immediate): (w & 0x3F800000u) == 0x11000000u (non-flag-setting)
    if ((w & 0x3F800000u) == 0x11000000u) {
      const bool is_sub = ((w & 0x40000000u) != 0u);
      const uint8_t sh = static_cast<uint8_t>((w >> 22) & 1u);
      const uint64_t imm12 = static_cast<uint64_t>((w >> 10) & 0xFFFu);
      const int64_t delta = static_cast<int64_t>(imm12 << (sh ? 12u : 0u)) * (is_sub ? -1LL : 1LL);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      if (rd < 31u) {
        if (rn == 31u) {
          // Pointer into stack frame (e.g. struct arg address for objc_copyStruct)
          gp[rd] = make_arg_ptr();
        } else if (gp[rn].kind == ValKind::kSelfPlusOff) {
          gp[rd] = make_self(wrapping_add_i64(gp[rn].val, delta), gp[rn].from_ivar);
        } else if (gp[rn].kind == ValKind::kConstImm) {
          gp[rd] = make_const(wrapping_add_i64(gp[rn].val, delta), gp[rn].from_ivar);
        } else if (gp[rn].kind == ValKind::kPageAddr) {
          uint64_t addr = 0ULL;
          if (add_va_signed(gp[rn].va, delta, addr)) {
            gp[rd] = make_page_addr(addr);
          } else {
            gp[rd] = make_unknown();
          }
        } else {
          gp[rd] = make_unknown();
        }
      }
      continue;
    }

    // 10. ADD (shifted register) or ADD (extended register)
    if ((w & 0x7F200000u) == 0x0B000000u || (w & 0x7FE00000u) == 0x0B200000u) {
      const uint8_t sf = static_cast<uint8_t>((w >> 31) & 1u);
      const bool is_ext = ((w & 0x00200000u) != 0u);
      const uint8_t rm = static_cast<uint8_t>((w >> 16) & 31u);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      const uint8_t sh = is_ext ? static_cast<uint8_t>((w >> 10) & 7u)
                                : static_cast<uint8_t>((w >> 10) & 63u);
      const uint8_t shift_type = static_cast<uint8_t>((w >> 22) & 3u);
      const uint8_t option = static_cast<uint8_t>((w >> 13) & 7u);
      if (rd < 31u) {
        const RegVal lhs = (rn < 31u) ? gp[rn] : make_unknown();
        const RegVal rhs = (rm < 31u) ? gp[rm] : make_const(0);

        auto eval_rhs_const = [&](int64_t raw_val, int64_t& out_scaled) -> bool {
          if (is_ext) {
            if (sh > 4u) return false;
            uint64_t ext_u64 = 0ULL;
            const uint64_t u = static_cast<uint64_t>(raw_val);
            switch (option) {
              case 0u: ext_u64 = u & 0xFFULL; break;                                   // UXTB
              case 1u: ext_u64 = u & 0xFFFFULL; break;                                 // UXTH
              case 2u: ext_u64 = u & 0xFFFFFFFFULL; break;                             // UXTW
              case 3u: ext_u64 = u; break;                                             // UXTX
              case 4u: ext_u64 = static_cast<uint64_t>(sign_extend(u, 8u)); break;     // SXTB
              case 5u: ext_u64 = static_cast<uint64_t>(sign_extend(u, 16u)); break;    // SXTH
              case 6u: ext_u64 = static_cast<uint64_t>(sign_extend(u, 32u)); break;    // SXTW
              case 7u: ext_u64 = u; break;                                             // SXTX
              default: return false;
            }
            const uint64_t shifted = ext_u64 << sh;
            out_scaled = static_cast<int64_t>(sf != 0u ? shifted : (shifted & 0xFFFFFFFFULL));
            return true;
          }
          if (shift_type == 3u) return false;
          if (sf == 0u) {
            if (sh >= 32u) return false;
            const uint32_t u32 = static_cast<uint32_t>(raw_val);
            uint32_t res = 0u;
            if (shift_type == 0u) {
              res = u32 << sh;
            } else if (shift_type == 1u) {
              res = u32 >> sh;
            } else {
              res = (u32 >> sh) | (((u32 & 0x80000000u) != 0u && sh > 0u) ? (~0u << (32u - sh)) : 0u);
            }
            out_scaled = static_cast<int64_t>(res);
            return true;
          }
          if (sh >= 64u) return false;
          const uint64_t u64 = static_cast<uint64_t>(raw_val);
          uint64_t res = 0ULL;
          if (shift_type == 0u) {
            res = u64 << sh;
          } else if (shift_type == 1u) {
            res = u64 >> sh;
          } else {
            res = (u64 >> sh) | (((u64 & (1ULL << 63)) != 0ULL && sh > 0u) ? (~0ULL << (64u - sh)) : 0ULL);
          }
          out_scaled = static_cast<int64_t>(res);
          return true;
        };

        int64_t scaled = 0;
        if (sf != 0u && lhs.kind == ValKind::kSelfPlusOff && rhs.kind == ValKind::kConstImm &&
            eval_rhs_const(rhs.val, scaled)) {
          gp[rd] = make_self(wrapping_add_i64(lhs.val, scaled), lhs.from_ivar | rhs.from_ivar);
        } else if (sf != 0u && rhs.kind == ValKind::kSelfPlusOff && lhs.kind == ValKind::kConstImm &&
                   sh == 0u && (!is_ext || option == 3u || option == 7u)) {
          gp[rd] = make_self(wrapping_add_i64(rhs.val, lhs.val), lhs.from_ivar | rhs.from_ivar);
        } else if (lhs.kind == ValKind::kConstImm && rhs.kind == ValKind::kConstImm &&
                   eval_rhs_const(rhs.val, scaled)) {
          int64_t sum = wrapping_add_i64(lhs.val, scaled);
          if (sf == 0u) sum = static_cast<int64_t>(static_cast<uint64_t>(sum) & 0xFFFFFFFFULL);
          gp[rd] = make_const(sum, lhs.from_ivar | rhs.from_ivar);
        } else {
          gp[rd] = make_unknown();
        }
      }
      continue;
    }

    // 11. FMOV (register) fp -> fp
    if ((w & 0xFF3FFC00u) == 0x1E204000u) {
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rd = static_cast<uint8_t>(w & 31u);
      fp[rd] = fp[rn];
      continue;
    }

    // 12. LDR/STR (unsigned offset), LDUR/STUR (unscaled), LDR/STR (register offset)
    const bool is_uimm_ls = ((w & 0x3B000000u) == 0x39000000u);
    const bool is_unscaled_ls = ((w & 0x3B200C00u) == 0x38000000u);
    const bool is_reg_ls = ((w & 0x3B200C00u) == 0x38200800u);
    if (is_uimm_ls || is_unscaled_ls || is_reg_ls) {
      const uint8_t size_bits = static_cast<uint8_t>((w >> 30) & 3u);
      const uint8_t is_fp = static_cast<uint8_t>((w >> 26) & 1u);
      const uint8_t opc = static_cast<uint8_t>((w >> 22) & 3u);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rt = static_cast<uint8_t>(w & 31u);

      // PRFM / PRFUM (prefetch): is_fp == 0, size_bits == 3, opc == 2 -> NOP
      if (is_fp == 0u && size_bits == 3u && opc == 2u) {
        continue;
      }

      bool is_store = false;
      uint32_t scale = size_bits;
      if (is_fp != 0u) {
        const bool is_128 = ((opc & 2u) != 0u && size_bits == 0u);
        is_store = ((opc & 1u) == 0u);
        scale = is_128 ? 4u : size_bits;
      } else {
        is_store = (opc == 0u);
      }
      const uint16_t width = static_cast<uint16_t>(1u << scale);

      // Compute effective address relative to self or global VA.
      bool is_self_mem = false;
      int64_t eff_off = 0;
      uint8_t from_ivar = 0u;
      bool is_global_mem = false;
      uint64_t global_va = 0ULL;

      if (rn < 31u) {
        if (is_uimm_ls) {
          const uint64_t imm12 = static_cast<uint64_t>((w >> 10) & 0xFFFu);
          const int64_t disp = static_cast<int64_t>(imm12 << scale);
          if (gp[rn].kind == ValKind::kSelfPlusOff) {
            is_self_mem = true;
            eff_off = wrapping_add_i64(gp[rn].val, disp);
            from_ivar = gp[rn].from_ivar;
          } else if (gp[rn].kind == ValKind::kPageAddr) {
            if (add_va_signed(gp[rn].va, disp, global_va)) {
              is_global_mem = true;
            }
          }
        } else if (is_unscaled_ls) {
          const int64_t disp = sign_extend((w >> 12) & 0x1FFu, 9u);
          if (gp[rn].kind == ValKind::kSelfPlusOff) {
            is_self_mem = true;
            eff_off = wrapping_add_i64(gp[rn].val, disp);
            from_ivar = gp[rn].from_ivar;
          } else if (gp[rn].kind == ValKind::kPageAddr) {
            if (add_va_signed(gp[rn].va, disp, global_va)) {
              is_global_mem = true;
            }
          }
        } else {
          // Register offset: [rn, rm{, extend/shift}]
          const uint8_t rm = static_cast<uint8_t>((w >> 16) & 31u);
          const uint8_t s_bit = static_cast<uint8_t>((w >> 12) & 1u);
          const uint32_t idx_shift = (s_bit != 0u) ? scale : 0u;
          const RegVal idx_val = (rm < 31u) ? gp[rm] : make_const(0);
          if (gp[rn].kind == ValKind::kSelfPlusOff && idx_val.kind == ValKind::kConstImm) {
            const int64_t disp = static_cast<int64_t>(static_cast<uint64_t>(idx_val.val) << idx_shift);
            is_self_mem = true;
            eff_off = wrapping_add_i64(gp[rn].val, disp);
            from_ivar = gp[rn].from_ivar | idx_val.from_ivar;
          }
        }
      }

      if (is_store) {
        if (is_self_mem) {
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const RegVal src = (is_fp != 0u) ? fp[rt] : (rt < 31u ? gp[rt] : make_const(0));
            const bool from_arg = (src.kind == ValKind::kArgValue);
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.note_setter(width, acc_via, from_arg, insn_off, pc);
          } else {
            st.others.add(eff_off);
          }
        }
      } else {
        // Load
        RegVal loaded = make_unknown();
        if (is_self_mem) {
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.record_match_site(insn_off, pc);
            loaded = make_loaded_target(width, acc_via, from_ivar);
          } else {
            st.others.add(eff_off);
          }
        } else if (is_global_mem && is_fp == 0u) {
          int64_t ivar_off = 0;
          if (lookup_ivar_offset(ivar_offsets, ivar_offset_count, global_va, ivar_off)) {
            loaded = make_const(ivar_off, 1u);
          } else {
            loaded = make_loaded_va(global_va);
          }
        }

        if (is_fp != 0u) {
          fp[rt] = loaded;
        } else if (rt < 31u) {
          gp[rt] = loaded;
        }
      }
      continue;
    }

    // 13. LDAR / STLR (acquire/release atomic load/store)
    if ((w & 0x3FFFFC00u) == 0x08DFFC00u || (w & 0x3FFFFC00u) == 0x089FFC00u) {
      const bool is_load = ((w & 0x00400000u) != 0u);
      const uint8_t size_bits = static_cast<uint8_t>((w >> 30) & 3u);
      const uint16_t width = static_cast<uint16_t>(1u << size_bits);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rt = static_cast<uint8_t>(w & 31u);
      if (rn < 31u && gp[rn].kind == ValKind::kSelfPlusOff) {
        const int64_t eff_off = gp[rn].val;
        const uint8_t from_ivar = gp[rn].from_ivar;
        if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
        if (is_load) {
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.record_match_site(insn_off, pc);
            if (rt < 31u) gp[rt] = make_loaded_target(width, acc_via, from_ivar);
          } else {
            st.others.add(eff_off);
            if (rt < 31u) gp[rt] = make_unknown();
          }
        } else {
          if (eff_off == req.target_offset) {
            const RegVal src = (rt < 31u) ? gp[rt] : make_const(0);
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.note_setter(width, acc_via, src.kind == ValKind::kArgValue, insn_off, pc);
          } else {
            st.others.add(eff_off);
          }
        }
      } else if (is_load && rt < 31u) {
        gp[rt] = make_unknown();
      }
      continue;
    }

    // 14. LDP / STP (load/store pair — ignore stack frame save/restore when rn == 31)
    if ((w & 0x3A000000u) == 0x28000000u) {
      const uint8_t opc = static_cast<uint8_t>((w >> 30) & 3u);
      const uint8_t is_fp = static_cast<uint8_t>((w >> 26) & 1u);
      const uint8_t is_load = static_cast<uint8_t>((w >> 22) & 1u);
      const uint8_t rt2 = static_cast<uint8_t>((w >> 10) & 31u);
      const uint8_t rn = static_cast<uint8_t>((w >> 5) & 31u);
      const uint8_t rt1 = static_cast<uint8_t>(w & 31u);
      const uint32_t scale = (is_fp != 0u) ? (opc + 2u) : ((opc == 2u) ? 3u : 2u);
      if (scale <= 4u) {
        const uint16_t width = static_cast<uint16_t>(1u << scale);
        const int64_t disp = sign_extend((w >> 15) & 0x7Fu, 7u) * static_cast<int64_t>(width);
        if (rn < 31u && gp[rn].kind == ValKind::kSelfPlusOff) {
          const int64_t off1 = wrapping_add_i64(gp[rn].val, disp);
          const int64_t off2 = wrapping_add_i64(off1, static_cast<int64_t>(width));
          const uint8_t from_ivar = gp[rn].from_ivar;
          const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
          if (is_load != 0u) {
            RegVal v1 = make_unknown();
            RegVal v2 = make_unknown();
            if (off1 == req.target_offset) {
              st.record_match_site(insn_off, pc);
              v1 = make_loaded_target(width, acc_via, from_ivar);
            } else {
              st.others.add(off1);
            }
            if (off2 == req.target_offset) {
              st.record_match_site(insn_off, pc);
              v2 = make_loaded_target(width, acc_via, from_ivar);
            } else {
              st.others.add(off2);
            }
            if (is_fp != 0u) {
              fp[rt1] = v1;
              fp[rt2] = v2;
            } else {
              if (rt1 < 31u) gp[rt1] = v1;
              if (rt2 < 31u) gp[rt2] = v2;
            }
          } else {
            const RegVal s1 = (is_fp != 0u) ? fp[rt1] : (rt1 < 31u ? gp[rt1] : make_const(0));
            const RegVal s2 = (is_fp != 0u) ? fp[rt2] : (rt2 < 31u ? gp[rt2] : make_const(0));
            if (off1 == req.target_offset) {
              st.note_setter(width, acc_via, s1.kind == ValKind::kArgValue, insn_off, pc);
            } else {
              st.others.add(off1);
            }
            if (off2 == req.target_offset) {
              st.note_setter(width, acc_via, s2.kind == ValKind::kArgValue, insn_off, pc);
            } else {
              st.others.add(off2);
            }
          }
        } else if (is_load != 0u && rn != 31u) {
          if (is_fp != 0u) {
            fp[rt1] = make_unknown();
            fp[rt2] = make_unknown();
          } else {
            if (rt1 < 31u) gp[rt1] = make_unknown();
            if (rt2 < 31u) gp[rt2] = make_unknown();
          }
        }
      }
      continue;
    }

    // 15. Any other GP data-processing instruction conservatively clobbers Rd.
    // Most ARM64 DP instructions place destination in bits 4..0.
    const uint8_t rd = static_cast<uint8_t>(w & 31u);
    if (rd < 31u && ((w & 0x1C000000u) == 0x10000000u || (w & 0x0E000000u) == 0x0A000000u)) {
      gp[rd] = make_unknown();
    }
  }

  return st.finalize();
}

// ============================================================================
// x86-64 Verifier (SysV / Win64 / Swift / C++ this)
// ============================================================================

constexpr uint8_t kX86Rax = 0u;
constexpr uint8_t kX86Rcx = 1u;
constexpr uint8_t kX86Rdx = 2u;
constexpr uint8_t kX86Rsp = 4u;
constexpr uint8_t kX86Rbp = 5u;
constexpr uint8_t kX86Rsi = 6u;
constexpr uint8_t kX86Rdi = 7u;
constexpr uint8_t kX86R8 = 8u;
constexpr uint8_t kX86R9 = 9u;
constexpr uint8_t kX86R13 = 13u;

struct X86Decoded {
  uint8_t len = 1u;
  bool valid = false;
  bool has_66 = false;
  bool has_rep = false;    // 0xF3
  bool has_repne = false;  // 0xF2
  bool has_rex = false;
  uint8_t rex_w = 0u;
  uint8_t rex_r = 0u;
  uint8_t rex_x = 0u;
  uint8_t rex_b = 0u;
  uint8_t map = 0u;        // 0 = 1B, 1 = 0F
  uint8_t opcode = 0u;
  bool has_modrm = false;
  uint8_t mod = 0u;
  uint8_t reg_field = 0u;
  uint8_t reg_num = 0u;
  uint8_t rm_reg = 0u;
  bool has_mem = false;
  bool is_rip_rel = false;
  bool has_base = false;
  bool has_index = false;
  uint8_t base_reg = 0u;
  uint8_t index_reg = 0u;
  uint8_t scale = 1u;
  int32_t disp = 0;
  bool has_imm = false;
  int64_t imm = 0;
};

inline bool is_x86_legacy_prefix(uint8_t b) {
  return b == 0xF0u || b == 0xF2u || b == 0xF3u ||
         b == 0x66u || b == 0x67u ||
         b == 0x26u || b == 0x2Eu || b == 0x36u || b == 0x3Eu ||
         b == 0x64u || b == 0x65u;
}

X86Decoded decode_x86_64(const uint8_t* code, uint32_t code_len, uint32_t pos) {
  X86Decoded d{};
  if (pos >= code_len) return d;

  const uint32_t rem = code_len - pos;
  const uint32_t max_end = pos + (rem < 15u ? rem : 15u);
  uint32_t cur = pos;

  while (cur < max_end && is_x86_legacy_prefix(code[cur])) {
    const uint8_t p = code[cur++];
    if (p == 0x66u) d.has_66 = true;
    else if (p == 0xF3u) d.has_rep = true;
    else if (p == 0xF2u) d.has_repne = true;
  }

  if (cur < max_end && (code[cur] & 0xF0u) == 0x40u) {
    const uint8_t rex = code[cur++];
    d.has_rex = true;
    d.rex_w = (rex >> 3) & 1u;
    d.rex_r = (rex >> 2) & 1u;
    d.rex_x = (rex >> 1) & 1u;
    d.rex_b = rex & 1u;
  }

  if (cur >= max_end) return d;

  uint8_t op = code[cur++];
  if (op == 0x0Fu) {
    if (cur >= max_end) return d;
    d.map = 1u;
    op = code[cur++];
    // endbr64: F3 0F 1E FA
    if (d.has_rep && op == 0x1Eu && cur < max_end && code[cur] == 0xFAu) {
      d.opcode = 0x1Eu;
      d.len = static_cast<uint8_t>((cur + 1u) - pos);
      d.valid = true;
      return d;
    }
  }
  d.opcode = op;

  bool need_modrm = false;
  uint32_t imm_size = 0u;
  const uint32_t imm_z = (!d.rex_w && d.has_66) ? 2u : 4u;
  const uint32_t imm_v = d.rex_w ? 8u : (d.has_66 ? 2u : 4u);

  if (d.map == 0u) {
    if (op == 0x90u || op == 0xC3u || op == 0xC9u || op == 0xCCu) {
      // nop, ret, leave, int3
    } else if (op == 0xC2u) {
      imm_size = 2u;
    } else if ((op >= 0x50u && op <= 0x5Fu)) {
      // push / pop r64
    } else if (op >= 0xB0u && op <= 0xB7u) {
      imm_size = 1u;
    } else if (op >= 0xB8u && op <= 0xBFu) {
      imm_size = imm_v;
    } else if (op == 0xE8u || op == 0xE9u) {
      imm_size = 4u;
    } else if (op == 0xEBu || (op >= 0x70u && op <= 0x7Fu)) {
      imm_size = 1u;
    } else if (op == 0x01u || op == 0x03u || op == 0x29u || op == 0x2Bu ||
               op == 0x31u || op == 0x33u || op == 0x39u || op == 0x3Bu ||
               op == 0x63u || op == 0x85u || op == 0x88u || op == 0x89u ||
               op == 0x8Au || op == 0x8Bu || op == 0x8Du || op == 0xFFu) {
      need_modrm = true;
    } else if (op == 0x80u || op == 0x83u || op == 0xC6u) {
      need_modrm = true;
      imm_size = 1u;
    } else if (op == 0x81u || op == 0xC7u) {
      need_modrm = true;
      imm_size = imm_z;
    } else {
      return d;
    }
  } else {
    // 0x0F map
    if (op == 0x10u || op == 0x11u || op == 0x1Fu || op == 0x28u || op == 0x29u ||
        op == 0xB6u || op == 0xB7u || op == 0xBEu || op == 0xBFu) {
      need_modrm = true;
    } else if (op >= 0x80u && op <= 0x8Fu) {
      imm_size = 4u;
    } else {
      return d;
    }
  }

  if (need_modrm) {
    if (cur >= max_end) return d;
    const uint8_t modrm = code[cur++];
    d.has_modrm = true;
    d.mod = (modrm >> 6) & 3u;
    d.reg_field = (modrm >> 3) & 7u;
    const uint8_t rm = modrm & 7u;
    d.reg_num = static_cast<uint8_t>((d.rex_r << 3) | d.reg_field);

    if (d.mod == 3u) {
      d.rm_reg = static_cast<uint8_t>((d.rex_b << 3) | rm);
    } else {
      d.has_mem = true;
      uint32_t disp_size = 0u;
      if (rm == 4u) {
        if (cur >= max_end) return d;
        const uint8_t sib = code[cur++];
        const uint8_t ss = (sib >> 6) & 3u;
        const uint8_t idx = (sib >> 3) & 7u;
        const uint8_t base = sib & 7u;
        d.scale = static_cast<uint8_t>(1u << ss);
        const uint8_t full_idx = static_cast<uint8_t>((d.rex_x << 3) | idx);
        if (full_idx != 4u) {
          d.has_index = true;
          d.index_reg = full_idx;
        }
        if (d.mod == 0u && base == 5u) {
          d.has_base = false;
          disp_size = 4u;
        } else {
          d.has_base = true;
          d.base_reg = static_cast<uint8_t>((d.rex_b << 3) | base);
          if (d.mod == 1u) disp_size = 1u;
          else if (d.mod == 2u) disp_size = 4u;
        }
      } else if (d.mod == 0u && rm == 5u) {
        d.is_rip_rel = true;
        disp_size = 4u;
      } else {
        d.has_base = true;
        d.base_reg = static_cast<uint8_t>((d.rex_b << 3) | rm);
        if (d.mod == 1u) disp_size = 1u;
        else if (d.mod == 2u) disp_size = 4u;
      }

      if (cur + disp_size > max_end) return d;
      if (disp_size == 1u) {
        d.disp = static_cast<int32_t>(static_cast<int8_t>(code[cur]));
      } else if (disp_size == 4u) {
        d.disp = read_i32_le(code + cur);
      }
      cur += disp_size;
    }
  }

  if (imm_size > 0u) {
    if (cur + imm_size > max_end) return d;
    d.has_imm = true;
    if (imm_size == 1u) {
      d.imm = static_cast<int64_t>(static_cast<int8_t>(code[cur]));
    } else if (imm_size == 2u) {
      const uint16_t u = static_cast<uint16_t>(code[cur]) |
                         static_cast<uint16_t>(static_cast<uint16_t>(code[cur + 1u]) << 8);
      d.imm = static_cast<int64_t>(static_cast<int16_t>(u));
    } else if (imm_size == 4u) {
      d.imm = static_cast<int64_t>(read_i32_le(code + cur));
    } else if (imm_size == 8u) {
      d.imm = static_cast<int64_t>(read_u64_le(code + cur));
    }
    cur += imm_size;
  }

  d.len = static_cast<uint8_t>(cur - pos);
  d.valid = true;
  return d;
}

inline void clobber_x86_caller_saved(RegVal gp[16], RegVal xmm[16], bool is_win64) {
  gp[kX86Rax] = make_unknown();
  gp[kX86Rcx] = make_unknown();
  gp[kX86Rdx] = make_unknown();
  gp[kX86R8] = make_unknown();
  gp[kX86R9] = make_unknown();
  gp[10] = make_unknown();
  gp[11] = make_unknown();
  if (!is_win64) {
    gp[kX86Rsi] = make_unknown();
    gp[kX86Rdi] = make_unknown();
    for (uint32_t i = 0u; i < 16u; ++i) xmm[i] = make_unknown();
  } else {
    for (uint32_t i = 0u; i < 6u; ++i) xmm[i] = make_unknown();
  }
}

HexFieldVerifyRes verify_x86_64(
    const uint8_t* code,
    uint32_t code_len,
    const HexFieldVerifyReq& req,
    const HexFieldHelperEntry* helpers,
    uint32_t helper_count,
    const HexFieldIvarOffsetEntry* ivar_offsets,
    uint32_t ivar_offset_count) {
  VerifyAccState st{req, helpers, helper_count, ivar_offsets, ivar_offset_count, {req.target_offset}};

  if (code_len < 1u) {
    HexFieldVerifyRes res{};
    res.completeness = HEX_COMPLETENESS_UNSUPPORTED;
    res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
    return res;
  }

  const uint32_t max_insns =
      (req.max_insns == 0u) ? HEX_FIELD_DEFAULT_MAX_INSNS
                            : (req.max_insns > kHardMaxInsns ? kHardMaxInsns : req.max_insns);

  const bool is_win64 =
      (req.call_conv == HEX_FIELD_CC_WIN64_X86_64 || req.call_conv == HEX_FIELD_CC_CXX_WIN64);

  RegVal gp[16] = {};
  RegVal xmm[16] = {};

  uint8_t self_reg = req.self_reg;
  if (self_reg == HEX_FIELD_REG_DEFAULT) {
    if (req.call_conv == HEX_FIELD_CC_SWIFT) {
      self_reg = kX86R13;
    } else if (is_win64) {
      self_reg = kX86Rcx;
    } else {
      self_reg = kX86Rdi;
    }
  }
  if (self_reg >= 16u) {
    HexFieldVerifyRes res{};
    res.completeness = HEX_COMPLETENESS_UNSUPPORTED;
    res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
    return res;
  }
  gp[self_reg] = make_self(0);

  // Incoming setter value argument registers based on calling convention.
  if (req.call_conv == HEX_FIELD_CC_SWIFT) {
    gp[kX86Rdi] = make_arg_val();
    xmm[0] = make_arg_val();
  } else if (is_win64) {
    gp[kX86Rdx] = make_arg_val();
    xmm[1] = make_arg_val();
  } else if (req.call_conv == HEX_FIELD_CC_CXX_THIS) {
    gp[kX86Rsi] = make_arg_val();
    xmm[0] = make_arg_val();
  } else {
    // SysV x86-64 ObjC: (self=rdi, _cmd=rsi, value=rdx/xmm0)
    gp[kX86Rdx] = make_arg_val();
    xmm[0] = make_arg_val();
  }

  const uint8_t default_direct_via = direct_via_for_cc(req.call_conv);
  uint32_t pos = 0u;

  while (pos < code_len) {
    if (st.insns_scanned >= max_insns) {
      st.hit_truncated = true;
      break;
    }

    const uint32_t insn_off = pos;
    const uint64_t pc = req.func_va + static_cast<uint64_t>(insn_off);
    const X86Decoded d = decode_x86_64(code, code_len, pos);
    pos += d.len;
    st.insns_scanned++;
    const uint64_t next_pc = req.func_va + static_cast<uint64_t>(pos);

    if (!d.valid) {
      st.hit_partial = true;
      continue;
    }

    // 1. NOP / ENDBR64 / PUSH / POP / LEAVE
    if ((d.map == 0u && (d.opcode == 0x90u || d.opcode == 0xC9u ||
                         (d.opcode >= 0x50u && d.opcode <= 0x5Fu))) ||
        (d.map == 1u && (d.opcode == 0x1Eu || d.opcode == 0x1Fu))) {
      continue;
    }

    // 2. RET
    if (d.map == 0u && (d.opcode == 0xC3u || d.opcode == 0xC2u)) {
      st.hit_terminator = true;
      if (gp[kX86Rax].kind == ValKind::kLoadedTargetField) {
        st.note_getter(gp[kX86Rax].size, gp[kX86Rax].via, insn_off, pc);
      } else if (xmm[0].kind == ValKind::kLoadedTargetField) {
        st.note_getter(xmm[0].size, xmm[0].via, insn_off, pc);
      }
      break;
    }

    // 3. Direct CALL rel32 (E8) / JMP rel32 (E9) / JMP rel8 (EB)
    if (d.map == 0u && (d.opcode == 0xE8u || d.opcode == 0xE9u || d.opcode == 0xEBu)) {
      const bool is_tail = (d.opcode != 0xE8u);
      uint64_t target_va = 0ULL;
      if (add_va_signed(next_pc, d.imm, target_va)) {
        const uint16_t hid = lookup_helper(helpers, helper_count, target_va);
        if (hid != HEX_HELPER_NONE) {
          const RegVal a0 = is_win64 ? gp[kX86Rcx] : gp[kX86Rdi];
          const RegVal a1 = is_win64 ? gp[kX86Rdx] : gp[kX86Rsi];
          const RegVal a2 = is_win64 ? gp[kX86R8] : gp[kX86Rdx];
          const RegVal a3 = is_win64 ? gp[kX86R9] : gp[kX86Rcx];
          const RegVal retv = st.apply_helper(hid, a0, a1, a2, a3, is_tail, insn_off, pc);
          if (is_tail) break;
          clobber_x86_caller_saved(gp, xmm, is_win64);
          gp[kX86Rax] = retv;
          continue;
        }
      }
      if (is_tail) {
        st.hit_partial = true;
        break;
      }
      clobber_x86_caller_saved(gp, xmm, is_win64);
      st.hit_partial = true;
      continue;
    }

    // 4. Indirect CALL/JMP (FF /2, FF /4) via [rip + disp32] or register
    if (d.map == 0u && d.opcode == 0xFFu && (d.reg_field == 2u || d.reg_field == 4u)) {
      const bool is_tail = (d.reg_field == 4u);
      uint64_t target_va = 0ULL;
      bool has_va = false;
      if (d.is_rip_rel) {
        has_va = add_va_signed(next_pc, static_cast<int64_t>(d.disp), target_va);
      } else if (!d.has_mem && (gp[d.rm_reg].kind == ValKind::kLoadedFromVa ||
                                gp[d.rm_reg].kind == ValKind::kPageAddr)) {
        target_va = gp[d.rm_reg].va;
        has_va = true;
      }
      if (has_va) {
        const uint16_t hid = lookup_helper(helpers, helper_count, target_va);
        if (hid != HEX_HELPER_NONE) {
          st.flags |= HEX_FIELD_RES_FLAG_INDIRECT_HELPER;
          const RegVal a0 = is_win64 ? gp[kX86Rcx] : gp[kX86Rdi];
          const RegVal a1 = is_win64 ? gp[kX86Rdx] : gp[kX86Rsi];
          const RegVal a2 = is_win64 ? gp[kX86R8] : gp[kX86Rdx];
          const RegVal a3 = is_win64 ? gp[kX86R9] : gp[kX86Rcx];
          const RegVal retv = st.apply_helper(hid, a0, a1, a2, a3, is_tail, insn_off, pc);
          if (is_tail) break;
          clobber_x86_caller_saved(gp, xmm, is_win64);
          gp[kX86Rax] = retv;
          continue;
        }
      }
      if (is_tail) {
        st.hit_partial = true;
        break;
      }
      clobber_x86_caller_saved(gp, xmm, is_win64);
      st.hit_partial = true;
      continue;
    }

    // 5. Conditional jumps (Jcc)
    if ((d.map == 0u && d.opcode >= 0x70u && d.opcode <= 0x7Fu) ||
        (d.map == 1u && d.opcode >= 0x80u && d.opcode <= 0x8Fu)) {
      st.hit_partial = true;
      continue;
    }

    // 6. MOV reg, imm (B0..BF)
    if (d.map == 0u && d.opcode >= 0xB0u && d.opcode <= 0xBFu) {
      if (d.opcode <= 0xB7u) {
        // MOV r8, imm8: partial 8-bit register write -> clobber enclosing GP reg.
        uint8_t reg = static_cast<uint8_t>((d.rex_b << 3) | (d.opcode & 7u));
        if (!d.has_rex && d.opcode >= 0xB4u) {
          reg = static_cast<uint8_t>(d.opcode - 0xB4u);  // ah/ch/dh/bh -> rax..rbx
        }
        if (reg != kX86Rsp) gp[reg] = make_unknown();
      } else {
        const uint8_t reg = static_cast<uint8_t>((d.rex_b << 3) | (d.opcode & 7u));
        if (d.has_66 && !d.rex_w) {
          // MOV r16, imm16: partial 16-bit write -> clobber.
          if (reg != kX86Rsp) gp[reg] = make_unknown();
        } else if (!d.rex_w) {
          // MOV r32, imm32: zero-extends 32-bit immediate to 64-bit register.
          const uint64_t zext = static_cast<uint64_t>(static_cast<uint32_t>(d.imm));
          gp[reg] = make_const(static_cast<int64_t>(zext));
        } else {
          gp[reg] = make_const(d.imm);
        }
      }
      continue;
    }

    // 7. XOR r, r (zeroing idiom: 31 /r, 33 /r)
    if (d.map == 0u && (d.opcode == 0x31u || d.opcode == 0x33u) && d.mod == 3u) {
      if (d.reg_num == d.rm_reg) {
        gp[d.rm_reg] = make_const(0);
      } else {
        const uint8_t dst = (d.opcode == 0x31u) ? d.rm_reg : d.reg_num;
        gp[dst] = make_unknown();
      }
      continue;
    }

    // 8. Helper to resolve memory operand against self or RIP-relative global VA
    auto eval_mem = [&](bool& is_self_mem, int64_t& eff_off, uint8_t& from_ivar,
                        bool& is_global_mem, uint64_t& global_va) {
      is_self_mem = false;
      eff_off = 0;
      from_ivar = 0u;
      is_global_mem = false;
      global_va = 0ULL;
      if (!d.has_mem) return;

      if (d.is_rip_rel) {
        if (add_va_signed(next_pc, static_cast<int64_t>(d.disp), global_va)) {
          is_global_mem = true;
        }
        return;
      }

      if (d.has_base && d.base_reg != kX86Rsp && gp[d.base_reg].kind == ValKind::kSelfPlusOff) {
        int64_t off = wrapping_add_i64(gp[d.base_reg].val, static_cast<int64_t>(d.disp));
        uint8_t iv = gp[d.base_reg].from_ivar;
        if (d.has_index) {
          if (gp[d.index_reg].kind != ValKind::kConstImm) return;
          const int64_t scaled = static_cast<int64_t>(
              static_cast<uint64_t>(gp[d.index_reg].val) * static_cast<uint64_t>(d.scale));
          off = wrapping_add_i64(off, scaled);
          iv |= gp[d.index_reg].from_ivar;
        }
        is_self_mem = true;
        eff_off = off;
        from_ivar = iv;
      } else if (d.has_index && d.scale == 1u && gp[d.index_reg].kind == ValKind::kSelfPlusOff) {
        int64_t off = wrapping_add_i64(gp[d.index_reg].val, static_cast<int64_t>(d.disp));
        uint8_t iv = gp[d.index_reg].from_ivar;
        if (d.has_base) {
          if (gp[d.base_reg].kind != ValKind::kConstImm) return;
          off = wrapping_add_i64(off, gp[d.base_reg].val);
          iv |= gp[d.base_reg].from_ivar;
        }
        is_self_mem = true;
        eff_off = off;
        from_ivar = iv;
      }
    };

    // 9. LEA reg, [mem] (0x8D)
    if (d.map == 0u && d.opcode == 0x8Du && d.has_mem) {
      bool is_self_mem = false;
      int64_t eff_off = 0;
      uint8_t from_ivar = 0u;
      bool is_global_mem = false;
      uint64_t global_va = 0ULL;
      eval_mem(is_self_mem, eff_off, from_ivar, is_global_mem, global_va);
      if (is_self_mem) {
        gp[d.reg_num] = make_self(eff_off, from_ivar);
      } else if (is_global_mem) {
        gp[d.reg_num] = make_page_addr(global_va);
      } else if (d.has_base && (d.base_reg == kX86Rsp || d.base_reg == kX86Rbp)) {
        gp[d.reg_num] = make_arg_ptr();
      } else {
        gp[d.reg_num] = make_unknown();
      }
      continue;
    }

    // 10. ALU reg, imm (81 /0..7, 83 /0..7)
    if (d.map == 0u && (d.opcode == 0x81u || d.opcode == 0x83u) && d.mod == 3u) {
      if (d.rm_reg == kX86Rsp) continue;  // stack frame adjust
      if (d.reg_field == 0u || d.reg_field == 5u) {
        const int64_t delta = (d.reg_field == 5u) ? -d.imm : d.imm;
        if (gp[d.rm_reg].kind == ValKind::kSelfPlusOff) {
          gp[d.rm_reg] = make_self(wrapping_add_i64(gp[d.rm_reg].val, delta), gp[d.rm_reg].from_ivar);
        } else if (gp[d.rm_reg].kind == ValKind::kConstImm) {
          gp[d.rm_reg] = make_const(wrapping_add_i64(gp[d.rm_reg].val, delta), gp[d.rm_reg].from_ivar);
        } else {
          gp[d.rm_reg] = make_unknown();
        }
      } else if (d.reg_field != 7u) {
        // /1=OR, /2=ADC, /3=SBB, /4=AND, /6=XOR modify dst register; /7=CMP only sets flags.
        gp[d.rm_reg] = make_unknown();
      }
      continue;
    }

    // 11. ADD reg, reg (01 /r, 03 /r)
    if (d.map == 0u && (d.opcode == 0x01u || d.opcode == 0x03u) && d.mod == 3u) {
      const uint8_t dst = (d.opcode == 0x01u) ? d.rm_reg : d.reg_num;
      const uint8_t src = (d.opcode == 0x01u) ? d.reg_num : d.rm_reg;
      if (dst == kX86Rsp) continue;
      if (gp[dst].kind == ValKind::kSelfPlusOff && gp[src].kind == ValKind::kConstImm) {
        gp[dst] = make_self(wrapping_add_i64(gp[dst].val, gp[src].val),
                            gp[dst].from_ivar | gp[src].from_ivar);
      } else if (gp[src].kind == ValKind::kSelfPlusOff && gp[dst].kind == ValKind::kConstImm) {
        gp[dst] = make_self(wrapping_add_i64(gp[src].val, gp[dst].val),
                            gp[dst].from_ivar | gp[src].from_ivar);
      } else if (gp[dst].kind == ValKind::kConstImm && gp[src].kind == ValKind::kConstImm) {
        gp[dst] = make_const(wrapping_add_i64(gp[dst].val, gp[src].val),
                             gp[dst].from_ivar | gp[src].from_ivar);
      } else {
        gp[dst] = make_unknown();
      }
      continue;
    }

    // 12. MOV r/m, imm (C6 /0, C7 /0)
    if (d.map == 0u && (d.opcode == 0xC6u || d.opcode == 0xC7u) && d.reg_field == 0u) {
      if (d.mod == 3u) {
        gp[d.rm_reg] = make_const(d.imm);
      } else if (d.has_mem) {
        bool is_self_mem = false;
        int64_t eff_off = 0;
        uint8_t from_ivar = 0u;
        bool is_global_mem = false;
        uint64_t global_va = 0ULL;
        eval_mem(is_self_mem, eff_off, from_ivar, is_global_mem, global_va);
        if (is_self_mem) {
          const uint16_t width = (d.opcode == 0xC6u) ? 1u : (d.rex_w ? 8u : (d.has_66 ? 2u : 4u));
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.note_setter(width, acc_via, false, insn_off, pc);
          } else {
            st.others.add(eff_off);
          }
        }
      }
      continue;
    }

    // 13. GP MOV / MOVZX / MOVSX / MOVSXD
    const bool is_gp_load =
        (d.map == 0u && (d.opcode == 0x8Au || d.opcode == 0x8Bu || d.opcode == 0x63u)) ||
        (d.map == 1u && (d.opcode == 0xB6u || d.opcode == 0xB7u || d.opcode == 0xBEu || d.opcode == 0xBFu));
    const bool is_gp_store = (d.map == 0u && (d.opcode == 0x88u || d.opcode == 0x89u));

    if (is_gp_load || is_gp_store) {
      if (d.mod == 3u) {
        const uint8_t dst = is_gp_store ? d.rm_reg : d.reg_num;
        const uint8_t src = is_gp_store ? d.reg_num : d.rm_reg;
        if (dst != kX86Rsp && dst != kX86Rbp) {
          gp[dst] = gp[src];
        }
        continue;
      }

      uint16_t width = 4u;
      if (d.map == 0u) {
        if (d.opcode == 0x88u || d.opcode == 0x8Au) width = 1u;
        else if (d.opcode == 0x63u) width = 4u;
        else width = d.rex_w ? 8u : (d.has_66 ? 2u : 4u);
      } else {
        width = (d.opcode == 0xB6u || d.opcode == 0xBEu) ? 1u : 2u;
      }

      bool is_self_mem = false;
      int64_t eff_off = 0;
      uint8_t from_ivar = 0u;
      bool is_global_mem = false;
      uint64_t global_va = 0ULL;
      eval_mem(is_self_mem, eff_off, from_ivar, is_global_mem, global_va);

      if (is_gp_store) {
        if (is_self_mem) {
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.note_setter(width, acc_via, gp[d.reg_num].kind == ValKind::kArgValue, insn_off, pc);
          } else {
            st.others.add(eff_off);
          }
        }
      } else {
        RegVal loaded = make_unknown();
        if (is_self_mem) {
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.record_match_site(insn_off, pc);
            loaded = make_loaded_target(width, acc_via, from_ivar);
          } else {
            st.others.add(eff_off);
          }
        } else if (is_global_mem) {
          int64_t ivar_off = 0;
          if (lookup_ivar_offset(ivar_offsets, ivar_offset_count, global_va, ivar_off)) {
            loaded = make_const(ivar_off, 1u);
          } else {
            loaded = make_loaded_va(global_va);
          }
        }
        gp[d.reg_num] = loaded;
      }
      continue;
    }

    // 14. SSE MOVSS / MOVSD / MOVAPS / MOVUPS (0F 10 / 0F 11 / 0F 28 / 0F 29)
    if (d.map == 1u && (d.opcode == 0x10u || d.opcode == 0x11u || d.opcode == 0x28u || d.opcode == 0x29u)) {
      const bool is_store = (d.opcode == 0x11u || d.opcode == 0x29u);
      if (d.mod == 3u) {
        const uint8_t dst = is_store ? d.rm_reg : d.reg_num;
        const uint8_t src = is_store ? d.reg_num : d.rm_reg;
        xmm[dst] = xmm[src];
        continue;
      }
      const uint16_t width = d.has_rep ? 4u : (d.has_repne ? 8u : 16u);
      bool is_self_mem = false;
      int64_t eff_off = 0;
      uint8_t from_ivar = 0u;
      bool is_global_mem = false;
      uint64_t global_va = 0ULL;
      eval_mem(is_self_mem, eff_off, from_ivar, is_global_mem, global_va);

      if (is_store) {
        if (is_self_mem) {
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.note_setter(width, acc_via, xmm[d.reg_num].kind == ValKind::kArgValue, insn_off, pc);
          } else {
            st.others.add(eff_off);
          }
        }
      } else {
        if (is_self_mem) {
          if (from_ivar != 0u) st.flags |= HEX_FIELD_RES_FLAG_INDEXED_RESOLVED;
          if (eff_off == req.target_offset) {
            const uint8_t acc_via = (from_ivar != 0u) ? HEX_VIA_INDEXED_IVAR : default_direct_via;
            st.record_match_site(insn_off, pc);
            xmm[d.reg_num] = make_loaded_target(width, acc_via, from_ivar);
          } else {
            st.others.add(eff_off);
            xmm[d.reg_num] = make_unknown();
          }
        } else {
          xmm[d.reg_num] = make_unknown();
        }
      }
      continue;
    }

    // 15. Fallback clobber for remaining decoded ALU/unary instructions that write a GP register.
    if (d.map == 0u) {
      if ((d.opcode == 0x29u || d.opcode == 0x01u || d.opcode == 0x31u) && d.mod == 3u) {
        if (d.rm_reg != kX86Rsp) gp[d.rm_reg] = make_unknown();
      } else if (d.opcode == 0x2Bu || d.opcode == 0x03u || d.opcode == 0x33u) {
        if (d.reg_num != kX86Rsp) gp[d.reg_num] = make_unknown();
      } else if (d.opcode == 0x80u && d.mod == 3u && d.reg_field != 7u) {
        uint8_t dst = d.rm_reg;
        if (!d.has_rex && dst >= 4u && dst <= 7u) {
          dst = static_cast<uint8_t>(dst - 4u);
        }
        if (dst != kX86Rsp) gp[dst] = make_unknown();
      } else if (d.opcode == 0xFFu && d.mod == 3u && (d.reg_field == 0u || d.reg_field == 1u)) {
        if (d.rm_reg != kX86Rsp) gp[d.rm_reg] = make_unknown();
      }
    }
  }

  return st.finalize();
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_field_verifier_abi_version")
uint32_t hex_field_verifier_abi_version(void) {
  return HEX_FIELD_VERIFIER_ABI_VERSION;
}

HEX_WASM_EXPORT("hex_verify_field_access_batch")
uint32_t hex_verify_field_access_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const HexFieldVerifyReq* reqs,
    uint32_t req_count,
    const HexFieldHelperEntry* helpers,
    uint32_t helper_count,
    const HexFieldIvarOffsetEntry* ivar_offsets,
    uint32_t ivar_offset_count,
    HexFieldVerifyRes* out_res,
    uint32_t out_cap_count) {
  if (code_buf == nullptr || reqs == nullptr || out_res == nullptr ||
      req_count == 0u || out_cap_count == 0u) {
    return 0u;
  }

  const uint32_t count = (req_count < out_cap_count) ? req_count : out_cap_count;
  for (uint32_t i = 0u; i < count; ++i) {
    const HexFieldVerifyReq& req = reqs[i];
    if (req.code_len == 0u || req.code_off > code_buf_len ||
        req.code_len > code_buf_len - req.code_off) {
      HexFieldVerifyRes res{};
      res.completeness = HEX_COMPLETENESS_UNSUPPORTED;
      res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
      out_res[i] = res;
      continue;
    }

    const uint8_t* fn_code = code_buf + req.code_off;
    if (req.arch == HEX_FIELD_ARCH_ARM64 || req.arch == HEX_FIELD_ARCH_ARM64E) {
      out_res[i] = verify_arm64(
          fn_code, req.code_len, req, helpers, helper_count, ivar_offsets, ivar_offset_count);
    } else if (req.arch == HEX_FIELD_ARCH_X86_64) {
      out_res[i] = verify_x86_64(
          fn_code, req.code_len, req, helpers, helper_count, ivar_offsets, ivar_offset_count);
    } else {
      HexFieldVerifyRes res{};
      res.completeness = HEX_COMPLETENESS_UNSUPPORTED;
      res.match_insn_off = HEX_FIELD_NO_MATCH_OFF;
      out_res[i] = res;
    }
  }

  return count;
}

}  // extern "C"
