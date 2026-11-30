#ifndef HEX_IDA_STRUCTURE_HPP
#define HEX_IDA_STRUCTURE_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phase 6: IDA Control-Flow Structuring Hot Kernels (ida-structure.js)
// ============================================================================

static const uint8_t HEX_STRUCT_CMP_NONE = 0u;
static const uint8_t HEX_STRUCT_CMP_EQ   = 1u;  // ==
static const uint8_t HEX_STRUCT_CMP_NE   = 2u;  // !=
static const uint8_t HEX_STRUCT_CMP_LT   = 3u;  // <
static const uint8_t HEX_STRUCT_CMP_LE   = 4u;  // <=
static const uint8_t HEX_STRUCT_CMP_GT   = 5u;  // >
static const uint8_t HEX_STRUCT_CMP_GE   = 6u;  // >=

struct alignas(4) HexStructTopCmp {
  uint32_t op_off;    // +0x00: byte offset of operator in expr
  uint8_t  op_len;    // +0x04: 1 or 2
  uint8_t  op_code;   // +0x05: HEX_STRUCT_CMP_*
  uint16_t reserved;  // +0x06
};

static const uint32_t HEX_STRUCT_NEG_FORCE_FLOAT   = 1u << 0;
static const uint32_t HEX_STRUCT_NEG_HAS_CUSTOM_CB = 1u << 1;

static const int32_t HEX_STRUCT_NEG_OK           = 1;
static const int32_t HEX_STRUCT_NEG_NEEDS_CUSTOM = 2;

HEX_WASM_EXPORT("hex_struct_find_top_cmp")
int32_t hex_struct_find_top_cmp(
    const char* expr,
    uint32_t expr_len,
    struct HexStructTopCmp* out_cmp);

HEX_WASM_EXPORT("hex_struct_negate_cond")
int32_t hex_struct_negate_cond(
    const char* cond,
    uint32_t cond_len,
    const char* float_names_blob,
    uint32_t float_names_len,
    uint32_t flags,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

// ----------------------------------------------------------------------------
// Numeric CFG Jump-Threading & Dominator / Reducibility Analysis
// ----------------------------------------------------------------------------
static const uint8_t HEX_CFG_TERM_NONE = 0u;
static const uint8_t HEX_CFG_TERM_GOTO = 1u;
static const uint8_t HEX_CFG_TERM_IF   = 2u;
static const uint8_t HEX_CFG_TERM_END  = 3u;

static const uint8_t HEX_CFG_BLK_EMPTY_ITEMS      = 1u << 0;
static const uint8_t HEX_CFG_BLK_COND_SIDE_EFFECT = 1u << 1;
static const uint8_t HEX_CFG_BLK_THREADED_TO_GOTO = 1u << 2;

static const uint32_t HEX_CFG_FLAG_THREAD_JUMPS = 1u << 0;

struct alignas(4) HexCfgBlock {
  int32_t  succ0;      // +0x00: GOTO.to or IF.a, else -1
  int32_t  succ1;      // +0x04: IF.b, else -1
  uint8_t  term_kind;  // +0x08: HEX_CFG_TERM_*
  uint8_t  flags;      // +0x09: HEX_CFG_BLK_*
  uint16_t reserved;   // +0x0A
};

struct alignas(4) HexCfgAnalyseIo {
  struct HexCfgBlock* blocks;        // +0x00
  uint32_t block_count;              // +0x04
  int32_t  entry;                    // +0x08 (in/out)
  uint32_t flags;                    // +0x0C
  int32_t* out_rpo;                  // +0x10 [block_count]
  int32_t* out_rpo_index;            // +0x14 [block_count]
  int32_t* out_idom;                 // +0x18 [block_count]
  int32_t* out_tin;                  // +0x1C [block_count]
  int32_t* out_tout;                 // +0x20 [block_count]
  uint32_t out_rpo_count;            // +0x24
  uint8_t  out_reducible;            // +0x28
  uint8_t  reserved[3];              // +0x29
};

HEX_WASM_EXPORT("hex_struct_analyse_cfg")
int32_t hex_struct_analyse_cfg(struct HexCfgAnalyseIo* io);

#ifdef __cplusplus
static_assert(sizeof(HexStructTopCmp) == 8 && alignof(HexStructTopCmp) == 4,
              "HexStructTopCmp must be 8B POD");
static_assert(sizeof(HexCfgBlock) == 12 && alignof(HexCfgBlock) == 4,
              "HexCfgBlock must be 12B POD");
#if defined(__wasm32__)
static_assert(sizeof(HexCfgAnalyseIo) == 44 && alignof(HexCfgAnalyseIo) == 4,
              "HexCfgAnalyseIo must be 44B on wasm32");
#endif
#endif

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_STRUCTURE_HPP
