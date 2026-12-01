#pragma once

#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// Input record flags (HexLayoutInRec::flags)
static const uint8_t HEX_LAYOUT_IN_BLANK   = 1u << 0;
static const uint8_t HEX_LAYOUT_IN_REMOVED = 1u << 1;

// Input record kind (HexLayoutInRec::kind)
static const uint8_t HEX_LAYOUT_KIND_NONE  = 0u;
static const uint8_t HEX_LAYOUT_KIND_SIG   = 1u;
static const uint8_t HEX_LAYOUT_KIND_DECL  = 2u;
static const uint8_t HEX_LAYOUT_KIND_BLANK = 3u;
static const uint8_t HEX_LAYOUT_KIND_OTHER = 4u;

// Option flags (HexLayoutArgs::flags)
static const uint32_t HEX_LAYOUT_OPT_HAS_BODY_INDENT = 1u << 0;
static const uint32_t HEX_LAYOUT_OPT_ELIDE_BRACES    = 1u << 1;
static const uint32_t HEX_LAYOUT_OPT_FOLD_DECL_INIT  = 1u << 2;
static const uint32_t HEX_LAYOUT_OPT_SORT_DECLS      = 1u << 3;
static const uint32_t HEX_LAYOUT_OPT_GROUP_INIT_DECLS = 1u << 4;
static const uint32_t HEX_LAYOUT_OPT_ALIGN_COMMENTS  = 1u << 5;

// Output record flags (HexLayoutOutRec::flags)
static const uint8_t HEX_LAYOUT_OUT_BLANK         = 1u << 0;
static const uint8_t HEX_LAYOUT_OUT_SET_KIND_DECL = 1u << 1; // kind = src.kind ?? 'decl'
static const uint8_t HEX_LAYOUT_OUT_KEEP_CODE     = 1u << 2; // reuse input recs[src_idx].code
static const uint8_t HEX_LAYOUT_OUT_KEEP_CMT      = 1u << 3; // reuse input recs[src_idx].cmt

struct alignas(4) HexLayoutInRec {
  uint32_t code_off;   // +0x00 offset in text_buf
  uint32_t code_len;   // +0x04
  uint32_t cmt_off;    // +0x08 offset in text_buf
  uint32_t cmt_len;    // +0x0C
  int32_t  indent;     // +0x10
  uint32_t lit_start;  // +0x14 start index in lit_utf16_lens[]
  uint16_t lit_count;  // +0x18 number of entries in r.lits
  uint8_t  kind;       // +0x1A HEX_LAYOUT_KIND_*
  uint8_t  flags;      // +0x1B HEX_LAYOUT_IN_*
}; // sizeof == 28 (wasm32)

struct alignas(4) HexLayoutOutRec {
  int32_t  src_idx;      // +0x00 index into input recs[], or -1 for synthetic blank
  int32_t  lits_src_idx; // +0x04 index into input recs[] for lits copy, or -1 (same as src_idx)
  int32_t  indent;       // +0x08
  uint32_t code_off;     // +0x0C offset in out_str_buf (ignored if KEEP_CODE)
  uint32_t code_len;     // +0x10
  uint32_t cmt_off;      // +0x14 offset in out_str_buf (ignored if KEEP_CMT)
  uint32_t cmt_len;      // +0x18
  uint8_t  flags;        // +0x1C HEX_LAYOUT_OUT_*
  uint8_t  reserved[3];  // +0x1D
}; // sizeof == 32 (wasm32)

struct alignas(4) HexLayoutArgs {
  const char*                  text_buf;          // +0x00
  uint32_t                     text_buf_len;      // +0x04
  const struct HexLayoutInRec* recs;              // +0x08
  uint32_t                     rec_count;         // +0x0C
  const uint32_t*              lit_utf16_lens;    // +0x10 UTF-16 length of each literal
  uint32_t                     lit_count;         // +0x14
  int32_t                      body_indent;       // +0x18 used when HAS_BODY_INDENT set
  uint32_t                     max_vars_per_line; // +0x1C (>= 1, default 4)
  uint32_t                     flags;             // +0x20 HEX_LAYOUT_OPT_*
  struct HexLayoutOutRec*      out_recs;          // +0x24
  uint32_t                     out_recs_cap;      // +0x28
  char*                        out_str_buf;       // +0x2C
  uint32_t                     out_str_cap;       // +0x30
  uint32_t*                    out_rec_count;     // +0x34
  uint32_t*                    out_str_len;       // +0x38
}; // sizeof == 60 (wasm32)

#if defined(__cplusplus) && defined(__wasm32__)
static_assert(sizeof(HexLayoutInRec) == 28 && alignof(HexLayoutInRec) == 4, "HexLayoutInRec ABI");
static_assert(sizeof(HexLayoutOutRec) == 32 && alignof(HexLayoutOutRec) == 4, "HexLayoutOutRec ABI");
static_assert(sizeof(HexLayoutArgs) == 60 && alignof(HexLayoutArgs) == 4, "HexLayoutArgs ABI");
#endif

// Return:
//   1 : changed (out_recs[0..*out_rec_count-1] populated)
//   0 : unchanged or bailed (JS returns null)
//  <0 : -HEX_ERR_INVALID_ARG (-1) or -HEX_ERR_OOM (-2) -> JS fallback
HEX_WASM_EXPORT("hex_layout_polish")
int32_t hex_layout_polish(const struct HexLayoutArgs* args);

#ifdef __cplusplus
}
#endif
