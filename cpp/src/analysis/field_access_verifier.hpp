#ifndef HEX_ANALYSIS_FIELD_ACCESS_VERIFIER_HPP
#define HEX_ANALYSIS_FIELD_ACCESS_VERIFIER_HPP

#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

static const uint32_t HEX_FIELD_VERIFIER_ABI_VERSION = 1u;
static const uint8_t HEX_FIELD_REG_DEFAULT = 0xFFu;
static const uint32_t HEX_FIELD_DEFAULT_MAX_INSNS = 64u;
static const uint32_t HEX_FIELD_NO_MATCH_OFF = 0xFFFFFFFFu;

typedef enum HexFieldArch {
  HEX_FIELD_ARCH_ARM64 = 0u,
  HEX_FIELD_ARCH_ARM64E = 1u,
  HEX_FIELD_ARCH_X86_64 = 2u,
} HexFieldArch;

typedef enum HexFieldCallConv {
  HEX_FIELD_CC_DARWIN_ARM64 = 0u,
  HEX_FIELD_CC_SYSV_X86_64 = 1u,
  HEX_FIELD_CC_WIN64_X86_64 = 2u,
  HEX_FIELD_CC_SWIFT = 3u,
  HEX_FIELD_CC_CXX_THIS = 4u,
  HEX_FIELD_CC_CXX_WIN64 = 5u,
} HexFieldCallConv;

typedef enum HexFieldVerifyMode {
  HEX_FIELD_MODE_ANY = 0u,
  HEX_FIELD_MODE_GETTER = 1u,
  HEX_FIELD_MODE_SETTER = 2u,
} HexFieldVerifyMode;

typedef enum HexFieldHelperId {
  HEX_HELPER_NONE = 0u,
  HEX_HELPER_OBJC_GET_PROPERTY = 1u,
  HEX_HELPER_OBJC_SET_PROPERTY = 2u,
  HEX_HELPER_OBJC_SET_PROPERTY4 = 3u,
  HEX_HELPER_OBJC_STORE_STRONG = 4u,
  HEX_HELPER_OBJC_LOAD_WEAK = 5u,
  HEX_HELPER_OBJC_STORE_WEAK = 6u,
  HEX_HELPER_OBJC_COPY_STRUCT = 7u,
  HEX_HELPER_ARC_IDENTITY = 8u,
  HEX_HELPER_ARC_RELEASE = 9u,
} HexFieldHelperId;

typedef enum HexFieldAccessVia {
  HEX_VIA_NONE = 0u,
  HEX_VIA_DIRECT = 1u,
  HEX_VIA_INDEXED_IVAR = 2u,
  HEX_VIA_GET_PROPERTY = 3u,
  HEX_VIA_SET_PROPERTY = 4u,
  HEX_VIA_SET_PROPERTY4 = 5u,
  HEX_VIA_STORE_STRONG = 6u,
  HEX_VIA_LOAD_WEAK = 7u,
  HEX_VIA_STORE_WEAK = 8u,
  HEX_VIA_COPY_STRUCT = 9u,
  HEX_VIA_SWIFT_SELF = 10u,
  HEX_VIA_CXX_THIS = 11u,
} HexFieldAccessVia;

typedef enum HexFieldCompleteness {
  HEX_COMPLETENESS_EXACT = 0u,
  HEX_COMPLETENESS_PARTIAL = 1u,
  HEX_COMPLETENESS_UNSUPPORTED = 2u,
  HEX_COMPLETENESS_TRUNCATED = 3u,
} HexFieldCompleteness;

// Result detail bitflags in HexFieldVerifyRes::flags
static const uint32_t HEX_FIELD_RES_FLAG_TAIL_CALL = 1u << 0;
static const uint32_t HEX_FIELD_RES_FLAG_PAC_PRESENT = 1u << 1;
static const uint32_t HEX_FIELD_RES_FLAG_ARC_PASSTHROUGH = 1u << 2;
static const uint32_t HEX_FIELD_RES_FLAG_INDEXED_RESOLVED = 1u << 3;
static const uint32_t HEX_FIELD_RES_FLAG_INDIRECT_HELPER = 1u << 4;

// Helper stub VA -> runtime helper ID entry (16 bytes, fixed v1 layout).
typedef struct HexFieldHelperEntry {
  uint64_t stub_va;
  uint16_t helper_id;
  uint16_t flags;
  uint32_t reserved;
} HexFieldHelperEntry;

// Non-fragile ivar offset global VA -> constant field offset entry (16 bytes, fixed v1 layout).
typedef struct HexFieldIvarOffsetEntry {
  uint64_t var_va;
  int64_t const_offset;
} HexFieldIvarOffsetEntry;

// Per-function verification request (40 bytes, fixed v1 layout).
typedef struct HexFieldVerifyReq {
  uint64_t func_va;
  uint32_t code_off;
  uint32_t code_len;
  int64_t target_offset;
  uint32_t target_size;
  uint8_t arch;
  uint8_t call_conv;
  uint8_t self_reg;
  uint8_t mode;
  uint32_t max_insns;
  uint32_t flags;
} HexFieldVerifyReq;

// Per-function verification result (32 bytes, fixed v1 layout).
typedef struct HexFieldVerifyRes {
  uint8_t getter;
  uint8_t setter;
  uint8_t exclusive;
  uint8_t from_argument;
  uint8_t via;
  uint8_t completeness;
  uint16_t measured_size;
  uint32_t other_offsets;
  uint32_t insns_scanned;
  uint32_t match_insn_off;
  uint32_t flags;
  uint64_t match_va;
} HexFieldVerifyRes;

HEX_WASM_EXPORT("hex_field_verifier_abi_version")
uint32_t hex_field_verifier_abi_version(void);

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
    uint32_t out_cap_count);

#ifdef __cplusplus
}  // extern "C"

// v1 ABI fixed-layout assertions (identical across wasm32 and x86_64/arm64 hosts).
static_assert(sizeof(HexFieldHelperEntry) == 16u, "HexFieldHelperEntry must be 16 bytes");
static_assert(offsetof(HexFieldHelperEntry, stub_va) == 0u, "stub_va offset mismatch");
static_assert(offsetof(HexFieldHelperEntry, helper_id) == 8u, "helper_id offset mismatch");
static_assert(offsetof(HexFieldHelperEntry, flags) == 10u, "flags offset mismatch");
static_assert(offsetof(HexFieldHelperEntry, reserved) == 12u, "reserved offset mismatch");

static_assert(sizeof(HexFieldIvarOffsetEntry) == 16u, "HexFieldIvarOffsetEntry must be 16 bytes");
static_assert(offsetof(HexFieldIvarOffsetEntry, var_va) == 0u, "var_va offset mismatch");
static_assert(offsetof(HexFieldIvarOffsetEntry, const_offset) == 8u, "const_offset offset mismatch");

static_assert(sizeof(HexFieldVerifyReq) == 40u, "HexFieldVerifyReq must be 40 bytes");
static_assert(offsetof(HexFieldVerifyReq, func_va) == 0u, "func_va offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, code_off) == 8u, "code_off offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, code_len) == 12u, "code_len offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, target_offset) == 16u, "target_offset offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, target_size) == 24u, "target_size offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, arch) == 28u, "arch offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, call_conv) == 29u, "call_conv offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, self_reg) == 30u, "self_reg offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, mode) == 31u, "mode offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, max_insns) == 32u, "max_insns offset mismatch");
static_assert(offsetof(HexFieldVerifyReq, flags) == 36u, "flags offset mismatch");

static_assert(sizeof(HexFieldVerifyRes) == 32u, "HexFieldVerifyRes must be 32 bytes");
static_assert(offsetof(HexFieldVerifyRes, getter) == 0u, "getter offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, setter) == 1u, "setter offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, exclusive) == 2u, "exclusive offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, from_argument) == 3u, "from_argument offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, via) == 4u, "via offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, completeness) == 5u, "completeness offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, measured_size) == 6u, "measured_size offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, other_offsets) == 8u, "other_offsets offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, insns_scanned) == 12u, "insns_scanned offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, match_insn_off) == 16u, "match_insn_off offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, flags) == 20u, "flags offset mismatch");
static_assert(offsetof(HexFieldVerifyRes, match_va) == 24u, "match_va offset mismatch");
#endif

#endif  // HEX_ANALYSIS_FIELD_ACCESS_VERIFIER_HPP
