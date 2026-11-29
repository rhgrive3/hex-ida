#include "hex_abi.hpp"
#include "arm64_insn_bits.hpp"

#include <stddef.h>
#include <stdint.h>

namespace {

using hex::arm64::RmwHit;

static_assert(sizeof(RmwHit) == 20u, "RmwHit must be 20 bytes");
static_assert(offsetof(RmwHit, load_off) == 0u, "RmwHit::load_off offset mismatch");
static_assert(offsetof(RmwHit, store_off) == 4u, "RmwHit::store_off offset mismatch");
static_assert(offsetof(RmwHit, disp) == 8u, "RmwHit::disp offset mismatch");
static_assert(offsetof(RmwHit, base_reg) == 12u, "RmwHit::base_reg offset mismatch");
static_assert(offsetof(RmwHit, op_kind) == 13u, "RmwHit::op_kind offset mismatch");
static_assert(offsetof(RmwHit, flags) == 14u, "RmwHit::flags offset mismatch");
static_assert(offsetof(RmwHit, width) == 15u, "RmwHit::width offset mismatch");
static_assert(offsetof(RmwHit, arith_off) == 16u, "RmwHit::arith_off offset mismatch");

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_scan_arm64_rmw_fields")
uint32_t hex_scan_arm64_rmw_fields(
    const uint8_t* code_ptr,
    uint32_t code_len,
    uint8_t* out_ptr,
    uint32_t max_out) {
  if (code_ptr == nullptr || out_ptr == nullptr || code_len < 4u || max_out == 0u ||
      (reinterpret_cast<uintptr_t>(out_ptr) & 3u) != 0u) {
    return 0u;
  }

  // WASM32 is strictly little-endian and RmwHit layout is verified by static_asserts above.
  RmwHit* out_hits = reinterpret_cast<RmwHit*>(out_ptr);
  return hex::arm64::scan_arm64_rmw_core(
      code_ptr, code_len, out_hits, max_out, nullptr);
}

}  // extern "C"
