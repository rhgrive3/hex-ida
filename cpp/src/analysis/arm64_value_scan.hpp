#pragma once
#include "targets/arm64_decode.hpp"
#include "arm64_insn_bits.hpp"

// ARM64 value-scan ABI. The caller owns the register file across blocks,
// so interleaved scans never share a static register or scratch pointer.
namespace hex::value_scan {
constexpr uint32_t kBlockWords = 16384;
enum Flag : uint32_t { Decrease=1, Increase=2, Clamp=4, Cross=8, Scaled=16, Atomic=32 };
enum Amount : uint32_t { None=0, Field=1, Immediate=2, Call=3 };
struct Register {
  uint32_t base, disp, size, direction, clamp;
  uint32_t amount, amount_base, amount_disp, scaled, amount_size, amount_span;
};
struct State {
  Register reg[32];
  uint32_t span[32];
};
static_assert(sizeof(State) == 384 * sizeof(uint32_t));

struct Event {
  uint32_t index, disp, size, flags, amount, amount_disp, span, amount_size, amount_span;
};
static_assert(sizeof(Event) == 9 * sizeof(uint32_t));

inline void forget(State& s, uint32_t r) {
  if (r == 31) return;
  s.reg[r] = {};
  s.span[r] = 0;
}
// REG-PAC-BASE (test_auto_scan_edges_native.cpp): LDR/ADD using X0,
// PACIA X0,X2, STR [X0,#8] cannot prove an RMW. Drop both the target
// and the amount when their address depends on the changed register.
inline void invalidate_base(State& s, uint32_t base) {
  forget(s, base);
  s.span[base] = 0;
  for (auto& reg : s.reg)
    if (reg.base == base + 1 || reg.amount_base == base + 1) reg = {};
}
inline void copy(State& s, uint32_t d, uint32_t src) {
  if (d == 31) return;
  s.reg[d] = s.reg[src];
  s.span[d] = s.span[src];
}
inline void set_amount(Register& dst, const Register& src, const State& s) {
  if (dst.amount != None || !src.base || src.base > 32) return;
  dst.amount = Field;
  dst.amount_base = src.base;
  dst.amount_disp = src.disp;
  dst.amount_size = src.size;
  dst.amount_span = s.span[src.base - 1];
}

// The parallel index uses the same projection as Words.classifyWordJs.
// NEON structure transfers are outside the scalar field model. ERETAA/B
// and EXTR, ADC and SBC retain their original control and register effects here.
inline bool structure_transfer(uint32_t w) {
  return (w & 0xbe000000U) == 0x0c000000U;
}
inline uint8_t scan_kind(uint32_t w) {
  if ((w & 0x1fe0fc00U) == 0x1a000000U || structure_transfer(w) || (w & 0xfffffbffU) == 0xd69f0bffU ||
      (w & 0x7f800000U) == 0x13800000U) return HEX_ARM64_KIND_OTHER;
  return hex_arm64_classify_word(w);
}

// Base registers use r+1 so a zero-filled State means "no known field".
inline bool step(State& s, uint32_t w, uint32_t index, Event& out) {
  const uint8_t kind = scan_kind(w);
  if (kind == HEX_ARM64_KIND_CALL || kind == HEX_ARM64_KIND_INDCALL) {
    for (unsigned i = 0; i <= 18; ++i) forget(s, i);
    forget(s, 30);  // REG-SHAPE-LR: BL/BLR write the return PC into LR.
    s.reg[0].amount = Call;
    return false;
  }
  if (kind == HEX_ARM64_KIND_BRANCH || kind == HEX_ARM64_KIND_RET) {
    for (auto& r : s.reg) r = {};
    for (auto& span : s.span) span = 0;
    return false;
  }
  if (kind == HEX_ARM64_KIND_CONDBR) return false;

  HexArm64MemAccess mem;
  if (!structure_transfer(w) && hex_arm64_memory_access(w, &mem) && !mem.indexed && mem.has_disp) {
    // DEC-D2-007: LDR D1,literal (0x5c000081) has a PC-relative
    // displacement, not a register span (test_auto_scan_edges_native).
    if (mem.base >= 32) return false;
    if (mem.mode == HEX_ARM64_MEM_MODE_PRE || mem.mode == HEX_ARM64_MEM_MODE_POST) {
      // HEX-AUDIT-R2-B-01 / B9-003: STR [X1],#8 changes X1. Neither
      // X1 nor fields identified by its old value can prove a later RMW
      // (arm64_value_contracts). Also covers LDAPR and pair writeback.
      if (mem.load && !mem.vector) {
        forget(s, mem.reg);
        if (mem.pair) forget(s, mem.reg2);
      }
      invalidate_base(s, mem.base);
      return false;
    }
    const uint32_t base = mem.base, disp = static_cast<uint32_t>(mem.disp);
    if (mem.disp > s.span[base]) s.span[base] = disp;
    if (mem.pair && !mem.rmw) return false;
    if (mem.rmw) {
      out = {index, disp, mem.size, Atomic, None, 0, s.span[base], 0, 0};
    }
    if (mem.load || mem.rmw) {
      const uint32_t r = mem.rmw ? mem.result_reg : mem.reg;
      if (r < 31 && !mem.vector && !mem.prefetch) {
        forget(s, r);
        s.reg[r].base = base + 1;
        s.reg[r].disp = disp;
        s.reg[r].size = mem.size;
      }
      return mem.rmw != 0;
    }
    // REG-SHAPE-STORE (scan-parallel-equivalence): PRFM's prfop and a
    // SIMD store's source number must never stand for a tracked GPR.
    if (!mem.store || mem.vector) return false;
    const auto& src = s.reg[mem.reg];
    if (mem.reg == 31 || !src.direction || src.base != base + 1 || src.disp != disp) return false;
    uint32_t flags = src.direction;
    if (src.clamp) flags |= Clamp;
    if (src.scaled) flags |= Scaled;
    if (src.amount == Field && src.amount_base && src.amount_base != base + 1) flags |= Cross;
    out = {index, disp, mem.size, flags, src.amount, src.amount == Field ? src.amount_disp : 0,
           s.span[base], src.amount_size, src.amount_span};
    return true;
  }

  // REG-PAC-REGS: PACIA1716 changes X17 even though Rd bits are 31.
  if (kind == HEX_ARM64_KIND_SYS) {
    const uint32_t pac = hex::arm64::pauth_destination(w);
    if (pac < 31) { invalidate_base(s, pac); return false; }
  }
  const uint32_t d = w & 31, a = (w >> 5) & 31, m = (w >> 16) & 31;
  // B9-001 (arm64_value_contracts): ADD XZR,X1,X0 discards its
  // result. No arithmetic destination may attach a Call amount to XZR.
  if (d == 31) return false;
  auto& dst = s.reg[d];
  if ((w & 0x1f20fc00U) == 0x0b000000U || (w & 0x1f000000U) == 0x11000000U) {
    if (!s.reg[a].base) { forget(s, d); return false; }
    const Register rhs = s.reg[m];
    copy(s, d, a);
    dst.direction = (w & (1U << 30)) ? Decrease : Increase;
    if ((w & 0x1f000000U) == 0x11000000U) {
      if (dst.amount == None) {
        dst.amount = Immediate;
        dst.amount_base = dst.amount_size = dst.amount_span = dst.scaled = 0;
        dst.amount_disp = ((w >> 10) & 4095U) << ((w & (1U << 22)) ? 12 : 0);
      }
    } else if (rhs.base) {
      if (dst.amount == None) {
        set_amount(dst, rhs, s);
        dst.scaled = rhs.scaled;
        dst.amount_size = s.reg[m].size;
      }
    } else if (s.reg[m].amount == Call && dst.amount == None) {
      dst.amount = Call;
      dst.amount_base = dst.amount_disp = dst.amount_size = dst.amount_span = dst.scaled = 0;
    }
  } else if ((w & 0x1fe00000U) == 0x1b000000U) {
    const uint32_t acc = (w >> 10) & 31;
    if (acc == 31 || !s.reg[acc].base) { forget(s, d); return false; }
    const uint32_t src = s.reg[a].base ? a : m;
    const bool has_src = s.reg[src].base != 0;
    copy(s, d, acc);
    dst.direction = (w & (1U << 15)) ? Decrease : Increase;
    if (has_src && dst.amount == None) {
      set_amount(dst, s.reg[src], s);
      dst.scaled = 1;
    }
  } else if (kind == HEX_ARM64_KIND_MUL || kind == HEX_ARM64_KIND_DIV ||
             // REG-SCAN-BATCH: REV w25,w8 is a bit operation, not a scale.
             (kind == HEX_ARM64_KIND_SHIFT && (w & 0x7fe00000U) != 0x5ac00000U)) {
    const uint32_t src = s.reg[a].base ? a : m;
    if (s.reg[src].base) { copy(s, d, src); dst.scaled = 1; }
    else forget(s, d);
  } else if ((w & 0x1f200000U) == 0x0a200000U) {
    if (a == m && ((w >> 22) & 3) == 2 && ((w >> 10) & 63) == 31 && s.reg[a].base) {
      copy(s, d, a); dst.clamp = 1;
    } else forget(s, d);
  } else if ((w & 0x1fe00000U) == 0x1a800000U) {
    const uint32_t src = s.reg[a].base ? a : m;
    if (s.reg[src].base) { copy(s, d, src); dst.clamp = 1; }
    else forget(s, d);
  } else if ((w & 0x7fe0ffe0U) == 0x2a0003e0U) {
    if (s.reg[m].base) copy(s, d, m);
    else forget(s, d);
  } else if (kind != HEX_ARM64_KIND_CMP && kind != HEX_ARM64_KIND_NOP) {
    forget(s, d);
  }
  return false;
}
}  // namespace hex::value_scan

extern "C" {
HEX_WASM_EXPORT("hex_arm64_value_shapes")
int32_t hex_arm64_value_shapes(const uint32_t* words, uint32_t n, hex::value_scan::State* state,
                               hex::value_scan::Event* events, uint32_t cap) {
  if (!words || !state || !events || n > hex::value_scan::kBlockWords || cap > n) return -1;
  uint32_t count = 0;
  for (uint32_t i = 0; i < n && count < cap; ++i) {
    if (hex::value_scan::step(*state, words[i], i, events[count])) ++count;
  }
  return static_cast<int32_t>(count);
}

// One compact descriptor per matching instruction. The caller handles the
// requested sizes, per-offset caps and pair expansion in encounter order.
HEX_WASM_EXPORT("hex_arm64_field_accesses")
int32_t hex_arm64_field_accesses(const uint32_t* words, uint32_t n, uint32_t* events, uint32_t cap) {
  // REG-FIELD-CAP (scan-parallel-equivalence): cap counts four-word events.
  // An older JS caller omits cap, which WASM receives as zero. Return an
  // error for nonempty input so it retries in JS instead of losing matches.
  if (!words || !events || n > hex::value_scan::kBlockWords || cap > n || (n && !cap)) return -1;
  uint32_t count = 0;
  for (uint32_t i = 0; i < n && count < cap; ++i) {
    const auto w = words[i];
    const auto kind = hex::value_scan::scan_kind(w);
    if (kind != HEX_ARM64_KIND_LOAD && kind != HEX_ARM64_KIND_STORE && kind != HEX_ARM64_KIND_ATOMIC) continue;
    HexArm64MemAccess m;
    if (!hex_arm64_memory_access(w, &m) || !m.has_disp || m.indexed) continue;
    uint32_t* e = events + count++ * 4;
    e[0] = i;
    e[1] = m.mode == HEX_ARM64_MEM_MODE_POST ? 0 : static_cast<uint32_t>(m.disp);
    e[2] = m.size | (uint32_t(m.pair ? m.element_size : 0) << 8);
    e[3] = m.base | (uint32_t(m.load) << 8) | (uint32_t(m.rmw) << 9) | (uint32_t(m.atomic) << 10);
  }
  return static_cast<int32_t>(count);
}
}
