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

struct alignas(sizeof(void*)) HexCfgAnalyseIo {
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

// ============================================================================
// Phase 10: Full-Body `ida-structure.js` 1-Shot WASM Exports
//   - hex_struct_state_machine (structureStateMachine full body)
//   - hex_struct_loops         (structureLoops full 20-pass fixpoint body)
// ============================================================================

// Input record flags (HexStructInRec::flags)
static const uint8_t HEX_STRUCT_IN_BLANK     = 1u << 0;
static const uint8_t HEX_STRUCT_IN_REMOVED   = 1u << 1;
static const uint8_t HEX_STRUCT_IN_HAS_LITS  = 1u << 2;
static const uint8_t HEX_STRUCT_IN_SYNTHETIC = 1u << 3;
// Bits 4..5 encode kind: 0=stmt, 1=ctrl, 2=label, 3=other
static const uint8_t HEX_STRUCT_KIND_STMT     = 0u;
static const uint8_t HEX_STRUCT_KIND_CTRL     = 1u;
static const uint8_t HEX_STRUCT_KIND_LABEL    = 2u;
static const uint8_t HEX_STRUCT_KIND_PRESERVE = 3u;

// Output record flags (HexStructOutRec::flags)
static const uint16_t HEX_STRUCT_OF_PASSTHROUGH   = 1u << 0; // original JS rec reference (lead)
static const uint16_t HEX_STRUCT_OF_CLONE_ORIG    = 1u << 1; // shallow clone { ...orig, indent }
static const uint16_t HEX_STRUCT_OF_MODIFIED_CODE = 1u << 2; // shallow clone with new code
static const uint16_t HEX_STRUCT_OF_SYNTHETIC     = 1u << 3; // create via makeRec(anchor?.src, ...)
static const uint16_t HEX_STRUCT_OF_SYNTH_PROP    = 1u << 4; // extra.synthetic = true
static const uint16_t HEX_STRUCT_OF_CLEAR_CMT     = 1u << 5; // cmt = ''
static const uint16_t HEX_STRUCT_OF_DROP_BLK_CMT  = 1u << 6; // drop cmt if starts with '/*'
static const uint16_t HEX_STRUCT_OF_SET_BLANK     = 1u << 7; // blank = true

// Function call flags (HexStructFuncArgs::flags)
static const uint32_t HEX_STRUCT_FN_IS_VOID           = 1u << 0;
static const uint32_t HEX_STRUCT_FN_SKIP_FLATTEN_ELSE = 1u << 1;
static const uint32_t HEX_STRUCT_FN_USE_SIMPLIFY_NEG  = 1u << 2;

struct alignas(4) HexStructInRec {
  uint32_t code_off;   // +0x00: offset in text_buf
  uint32_t code_len;   // +0x04
  uint32_t cmt_off;    // +0x08: offset in text_buf (0 if cmt_len == 0)
  uint16_t cmt_len;    // +0x0C
  uint8_t  indent;     // +0x0E: 0..255
  uint8_t  flags;      // +0x0F: HEX_STRUCT_IN_* | (kind << 4)
}; // 16B POD

struct alignas(4) HexStructOutRec {
  int32_t  orig_idx;   // +0x00: index into in_recs (-1 if no anchor)
  int32_t  lits_idx;   // +0x04: index into in_recs to inherit lits from (-1 = empty [])
  uint32_t code_off;   // +0x08: offset in out_code_buf (when MODIFIED_CODE or SYNTHETIC)
  uint32_t code_len;   // +0x0C: byte length in out_code_buf
  uint8_t  indent;     // +0x10: 0..255
  uint8_t  kind;       // +0x11: HEX_STRUCT_KIND_*
  uint16_t flags;      // +0x12: HEX_STRUCT_OF_*
}; // 20B POD

struct alignas(sizeof(void*)) HexStructFuncArgs {
  const char*                  text_buf;        // +0x00
  uint32_t                     text_len;        // +0x04
  const struct HexStructInRec* in_recs;         // +0x08
  uint32_t                     in_rec_count;    // +0x0C
  const char*                  float_names_buf; // +0x10: NUL-separated float var names
  uint32_t                     float_names_len; // +0x14
  const char*                  sig_params_buf;  // +0x18: NUL-separated pairs "name\0type\0..."
  uint32_t                     sig_params_len;  // +0x1C
  uint32_t                     body_indent;     // +0x20
  uint32_t                     flags;           // +0x24: HEX_STRUCT_FN_*
  char*                        out_code_buf;    // +0x28
  uint32_t                     out_code_cap;    // +0x2C
  uint32_t                     out_code_len;    // +0x30 (out)
  struct HexStructOutRec*      out_recs;        // +0x34
  uint32_t                     out_rec_cap;     // +0x38
  uint32_t                     out_rec_count;   // +0x3C (out)
}; // 64B POD on wasm32

// Return values:
//   1 : transformed; read out_recs[0..out_rec_count) & out_code_buf[0..out_code_len)
//   0 : unchanged / bailed cleanly (JS should return null without fallback)
//  <0 : -HEX_ERR_* (JS bridge records fallback and runs JS implementation)
HEX_WASM_EXPORT("hex_struct_state_machine")
int32_t hex_struct_state_machine(struct HexStructFuncArgs* args);

HEX_WASM_EXPORT("hex_struct_loops")
int32_t hex_struct_loops(struct HexStructFuncArgs* args);

#ifdef __cplusplus
static_assert(sizeof(HexStructTopCmp) == 8 && alignof(HexStructTopCmp) == 4,
              "HexStructTopCmp must be 8B POD");
static_assert(sizeof(HexCfgBlock) == 12 && alignof(HexCfgBlock) == 4,
              "HexCfgBlock must be 12B POD");
static_assert(sizeof(HexStructInRec) == 16 && alignof(HexStructInRec) == 4,
              "HexStructInRec must be 16B POD");
static_assert(sizeof(HexStructOutRec) == 20 && alignof(HexStructOutRec) == 4,
              "HexStructOutRec must be 20B POD");
#if defined(__wasm32__)
static_assert(sizeof(HexCfgAnalyseIo) == 44 && alignof(HexCfgAnalyseIo) == 4,
              "HexCfgAnalyseIo must be 44B on wasm32");
static_assert(sizeof(HexStructFuncArgs) == 64 && alignof(HexStructFuncArgs) == 4,
              "HexStructFuncArgs must be 64B on wasm32");
#endif
#endif

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_STRUCTURE_HPP
