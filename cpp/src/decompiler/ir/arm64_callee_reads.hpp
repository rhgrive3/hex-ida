#pragma once

#include <stdint.h>

#include "decompiler/ir/arm64_decode.hpp"
#include "hex_abi.hpp"
#include "hex_core/arena.hpp"

namespace hex::decompiler::ir {

// Machine code of the analyzed program, mapped at its virtual address.
struct Arm64CodeRegion {
  uint64_t va = 0u;
  const uint32_t* words = nullptr;
  uint32_t count = 0u;
};

struct Arm64RodataRegion {
  uint64_t va = 0u;
  const uint8_t* bytes = nullptr;
  uint32_t size = 0u;
};

// What one direct callee may observe of its caller's state at entry.
// `reads` over-approximates: a clear bit proves that no path of the callee, or
// of anything it calls, reads that entry register. X0..X30 are bits 0..30 and
// V0..V31 are bits 32..63. `stack` clear proves that no path forms an address
// at or above the entry SP.
struct Arm64CalleeReads {
  uint64_t target = 0u;
  uint64_t reads = ~0ULL;
  bool stack = true;
  // X0..X7 witnessed as operands in the straight-line entry prefix, before
  // any possible write. Unlike reads, a set bit here is positive evidence.
  uint8_t entry_gp_inputs = 0u;
  // A display-only prefix proof, independent of reads and stack.
  bool replaces_x0 = false;
  bool overwrites_void_x0 = false;
  bool word_accessor = false;  // Exact machine input X0 and a fresh X0 at every RET.
  // Display-only machine-code contract: contiguous GP prefix X0..X(k-1) and
  // contiguous FP/vector prefix V0..V(m-1), no X8/stack reads, callee-saved
  // regs and SP preserved, and consistent return definition across all
  // reachable conforming RETs.
  bool proven_gp_contract = false;
  bool proven_sparse_gp_contract = false;  // Non-contiguous GP mask (unused param holes).
  bool proven_fixed_stack_contract = false;  // Bounded fixed stack args [0, proven_stack_hi).
  uint32_t proven_stack_hi = 0u;
  bool proven_sret_x8 = false;        // Display-only X8 indirect-result contract.
  bool proven_noreturn = false;       // Verified noreturn contract (all paths reach trap/noreturn).
  uint8_t proven_gp_argc = 0u;
  uint8_t proven_gp_mask = 0u;
  bool proven_gp_returns_x0 = false;
  bool proven_gp_returns_x0_x1 = false;   // Both X0 and X1 defined on every conforming RET.
  bool proven_gp_passthrough_x0 = false;  // All returning paths preserve entry X0 (e.g. C++ ctors).
  uint8_t proven_vec_argc = 0u;
  uint8_t proven_vec_ret = 0u;       // 0=none, 32=float (s0), 64=double (d0)
  uint8_t proven_vec_arg_bits[8]{};  // 32=float, 64=double, 128=hex_vec128_t

  bool never_reads_gp(uint32_t r) const { return r < 31u && ((reads >> r) & 1ULL) == 0ULL; }
  bool never_reads_vec_args() const { return (reads & (0xFFULL << 32u)) == 0ULL; }
};

// Externally proven fixed-ABI callee summary (non-variadic, non-inferred,
// X8 included for indirect results, no stack arguments, preserves callee-saved regs and SP).
struct Arm64KnownCallee {
  uint64_t target = 0u;
  uint64_t reads = 0u;
  uint64_t written = 0u;  // Bit 0: GP/pointer return in X0; bit 32: FP return in V0.
  bool noreturn = false;
  uint8_t v0_ret_bits = 0u;  // 0=unknown/128/poison, 1=float(32), 2=double(64)
  bool darwin_variadic = false;  // Darwin ARM64 variadic: fixed args in regs, varargs strictly on [sp+0..].
  bool writes_x0_buf = false;    // Known memory-writing buffer routine (e.g. memcpy/memmove/memset) writing [X0].
  uint16_t vec_arg_widths = 0u;  // Two bits per V0..7: 0=unknown, 1=float, 2=double, 3=vector.
};

// Architectural register effects of one decoded instruction. `reads` is a
// superset and `writes` a subset (full-register definitions only) of the real
// sets; `may_write` is a superset. SP is reported by none of them.
struct Arm64RegEffects {
  uint64_t reads = 0u;
  uint64_t writes = 0u;
  uint64_t may_write = 0u;
};
Arm64RegEffects arm64_reg_effects(uint32_t word, const DecInsn& d);

// Also check the contiguous body supplied to leaf inference before
// the caller decides whether to request interprocedural analysis.
bool verify_arm64_word_accessor(const Arm64CodeRegion& body);

// Resolves `targets` interprocedurally over `regions`. Unmapped code, an
// undecodable instruction or an exhausted limit yields "may read everything".
// The addresses of unmapped code that a proof still needs are stored in
// `missing` (at most `missing_cap`), so a caller can map them and retry.
HexStatus analyze_arm64_callee_reads(hex::Arena& scratch, const Arm64CodeRegion* regions, uint32_t region_count,
                                     const uint64_t* targets, uint32_t target_count, Arm64CalleeReads* out,
                                     uint64_t* missing, uint32_t missing_cap, uint32_t* missing_count,
                                     const Arm64KnownCallee* known = nullptr, uint32_t known_count = 0u,
                                     const Arm64RodataRegion* rodata = nullptr, uint32_t rodata_count = 0u);

// Collects the distinct direct BL / external B targets of one function.
uint32_t collect_arm64_direct_targets(const uint32_t* words, uint32_t word_count, uint64_t base,
                                      uint64_t* out, uint32_t cap);

const Arm64CalleeReads* find_callee_reads(const Arm64CalleeReads* table, uint32_t count, uint64_t target);

}  // namespace hex::decompiler::ir
