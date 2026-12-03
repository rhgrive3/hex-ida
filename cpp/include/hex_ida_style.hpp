#ifndef HEX_IDA_STYLE_HPP
#define HEX_IDA_STYLE_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"
#include "hex_ida_frame.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phase 15: Full-Body `idaStyleCore` + Direct In-WASM Stage Chaining C ABI
// ============================================================================
// Return code convention for `hex_ida_style_core`:
//   1 : transformed (*out_meta populated)
//   0 : unchanged / not a function / bail (JS returns null)
//  <0 : -HexStatus (-HEX_ERR_INVALID_ARG = -1, -HEX_ERR_OOM = -2)

// Execution phase mask
static const uint32_t HEX_STYLE_PHASE_PRE_NAMES  = 1u << 0; // Raw lines -> while(1) polish (stops before stringAt / annotateNames)
static const uint32_t HEX_STYLE_PHASE_POST_NAMES = 1u << 1; // Trailing return; -> polishLayout -> unmask
static const uint32_t HEX_STYLE_PHASE_ALL        = HEX_STYLE_PHASE_PRE_NAMES | HEX_STYLE_PHASE_POST_NAMES;

// Option flags
static const uint32_t HEX_STYLE_OPT_REEXECUTABLE       = 1u << 0;
static const uint32_t HEX_STYLE_OPT_HIDE_PRELUDE       = 1u << 1;
static const uint32_t HEX_STYLE_OPT_STRUCTURE          = 1u << 2;
static const uint32_t HEX_STYLE_OPT_PROMOTE_FRAME      = 1u << 3;
static const uint32_t HEX_STYLE_OPT_SPLIT_VARS         = 1u << 4;
static const uint32_t HEX_STYLE_OPT_TIDY_EXPR          = 1u << 5;
static const uint32_t HEX_STYLE_OPT_ALLMAN_BRACES      = 1u << 6;
static const uint32_t HEX_STYLE_OPT_NEON_DUP           = 1u << 7;
static const uint32_t HEX_STYLE_OPT_SKIP_FLATTEN_ELSE  = 1u << 8;
static const uint32_t HEX_STYLE_OPT_ALIGN_COMMENTS     = 1u << 9;
static const uint32_t HEX_STYLE_OPT_ELIDE_BRACES       = 1u << 10;
static const uint32_t HEX_STYLE_OPT_FOLD_DECL_INIT     = 1u << 11;
static const uint32_t HEX_STYLE_OPT_SORT_DECLS         = 1u << 12;
static const uint32_t HEX_STYLE_OPT_GROUP_INIT_DECLS   = 1u << 13;
static const uint32_t HEX_STYLE_OPT_HAS_BODY_INDENT    = 1u << 14;
static const uint32_t HEX_STYLE_OPT_INPUT_PREMASKED    = 1u << 15; // true for POST_NAMES call
static const uint32_t HEX_STYLE_OPT_CAN_SKIP_NAMES     = 1u << 16; // allow PRE_NAMES to auto-chain POST_NAMES when the deterministic work budget is exceeded (no line-count gate)
static const uint32_t HEX_STYLE_OPT_HAS_WORK_BUDGET    = 1u << 17;
static const uint32_t HEX_STYLE_OPT_INFER_STRUCTS      = 1u << 18;

// Record kind codes
static const uint8_t HEX_STYLE_KIND_NONE    = 0u;
static const uint8_t HEX_STYLE_KIND_SIG     = 1u;
static const uint8_t HEX_STYLE_KIND_DECL    = 2u;
static const uint8_t HEX_STYLE_KIND_STMT    = 3u;
static const uint8_t HEX_STYLE_KIND_BLANK   = 4u;
static const uint8_t HEX_STYLE_KIND_COMMENT = 5u;
static const uint8_t HEX_STYLE_KIND_LABEL   = 6u;

// Record flags
static const uint8_t HEX_STYLE_REC_BLANK      = 1u << 0;
static const uint8_t HEX_STYLE_REC_SYNTHETIC  = 1u << 1;
static const uint8_t HEX_STYLE_REC_IS_DECL    = 1u << 2; // belongs to declRecs set
static const uint8_t HEX_STYLE_REC_KEEP_CODE  = 1u << 3;
static const uint8_t HEX_STYLE_REC_KEEP_CMT   = 1u << 4;
static const uint8_t HEX_STYLE_REC_KEEP_LITS  = 1u << 5;

// Output metadata flags
static const uint32_t HEX_STYLE_OUT_COMPLETED_ALL = 1u << 0; // POST_NAMES was also executed in-WASM
static const uint32_t HEX_STYLE_OUT_OVER_BUDGET   = 1u << 1;

struct alignas(4) HexStyleLitSpan {
  uint32_t off;  // +0x00 offset into lits_buf / out_lits_buf
  uint32_t len;  // +0x04 byte length
};

struct alignas(4) HexStyleKV {
  uint32_t key_off;  // +0x00
  uint32_t key_len;  // +0x04
  uint32_t val_off;  // +0x08
  uint32_t val_len;  // +0x0C
};

struct alignas(4) HexStyleInRec {
  uint32_t code_off;   // +0x00 (raw line text if !INPUT_PREMASKED; masked code if INPUT_PREMASKED)
  uint32_t code_len;   // +0x04
  uint32_t cmt_off;    // +0x08
  uint32_t cmt_len;    // +0x0C
  int32_t  indent;     // +0x10
  uint32_t lit_start;  // +0x14
  uint16_t lit_count;  // +0x18
  uint8_t  kind;       // +0x1A
  uint8_t  flags;      // +0x1B
};

struct alignas(4) HexStyleOutRec {
  int32_t  src_idx;      // +0x00 index into input recs (-1 = synthetic / new)
  int32_t  indent;       // +0x04
  uint32_t code_off;     // +0x08 offset into out_str_buf
  uint32_t code_len;     // +0x0C
  uint32_t cmt_off;      // +0x10 offset into out_str_buf
  uint32_t cmt_len;      // +0x14
  uint32_t lit_start;    // +0x18 start index in out_lit_spans
  uint16_t lit_count;    // +0x1C
  uint8_t  kind;         // +0x1E
  uint8_t  flags;        // +0x1F
};

struct alignas(4) HexStyleOutMeta {
  uint32_t out_rec_count;        // +0x00
  uint32_t out_str_len;          // +0x04
  uint32_t out_lit_span_count;   // +0x08
  uint32_t out_lits_buf_len;     // +0x0C
  uint32_t out_work_used;        // +0x10
  int32_t  out_body_indent;      // +0x14
  int32_t  out_sig_idx;          // +0x18 index of sigRec in out_recs (-1 if none)
  int32_t  out_open_idx;         // +0x1C index of openRec in out_recs (-1 if none)
  int32_t  out_close_idx;        // +0x20 index of closeRec in out_recs (-1 if none)
  uint32_t out_float_names_off;  // +0x24 offset in out_str_buf (newline-separated)
  uint32_t out_float_names_len;  // +0x28
  uint32_t out_flags;            // +0x2C HEX_STYLE_OUT_*
};

struct alignas(4) HexStyleArgs {
  // Input buffers
  const char*                  text_buf;          // +0x00
  uint32_t                     text_buf_len;      // +0x04
  const struct HexStyleInRec*  recs;              // +0x08
  uint32_t                     rec_count;         // +0x0C
  const char*                  lits_buf;          // +0x10
  uint32_t                     lits_buf_len;      // +0x14
  const struct HexStyleLitSpan* lit_spans;        // +0x18
  uint32_t                     lit_span_count;    // +0x1C
  const char*                  kv_buf;            // +0x20
  uint32_t                     kv_buf_len;        // +0x24
  const struct HexStyleKV*     global_types;      // +0x28
  uint32_t                     global_type_count; // +0x2C
  const char*                  float_names_buf;   // +0x30 (for POST_NAMES: newline-separated)
  uint32_t                     float_names_len;   // +0x34

  // Control / options
  uint32_t                     phase_mask;        // +0x38
  uint32_t                     opt_flags;         // +0x3C
  uint32_t                     work_budget;       // +0x40
  uint32_t                     initial_work;      // +0x44 (for POST_NAMES continuation)
  uint32_t                     max_vars_per_line; // +0x48
  int32_t                      body_indent;       // +0x4C
  int32_t                      in_sig_idx;        // +0x50 (for POST_NAMES)
  int32_t                      in_open_idx;       // +0x54 (for POST_NAMES)
  int32_t                      in_close_idx;      // +0x58 (for POST_NAMES)

  // Output buffers
  struct HexStyleOutRec*       out_recs;          // +0x5C
  uint32_t                     out_recs_cap;      // +0x60
  char*                        out_str_buf;       // +0x64
  uint32_t                     out_str_cap;       // +0x68
  struct HexStyleLitSpan*      out_lit_spans;     // +0x6C
  uint32_t                     out_lit_spans_cap; // +0x70
  char*                        out_lits_buf;      // +0x74
  uint32_t                     out_lits_buf_cap;  // +0x78
  struct HexStyleOutMeta*      out_meta;          // +0x7C

  // Optional DWARF stack locals & inferred struct typedef output
  const char*                    dwarf_str_buf;     // +0x80
  uint32_t                       dwarf_str_len;     // +0x84
  const struct HexFrameDwarfVar* dwarf_vars;        // +0x88
  uint32_t                       dwarf_var_count;   // +0x8C
  char*                          out_typedef_buf;   // +0x90
  uint32_t                       out_typedef_cap;   // +0x94
  uint32_t*                      out_typedef_len;   // +0x98
};

#ifdef __cplusplus
static_assert(sizeof(HexStyleLitSpan) == 8 && alignof(HexStyleLitSpan) == 4,
              "HexStyleLitSpan must be 8B POD");
static_assert(sizeof(HexStyleKV) == 16 && alignof(HexStyleKV) == 4,
              "HexStyleKV must be 16B POD");
static_assert(sizeof(HexStyleInRec) == 28 && alignof(HexStyleInRec) == 4,
              "HexStyleInRec must be 28B POD");
static_assert(sizeof(HexStyleOutRec) == 32 && alignof(HexStyleOutRec) == 4,
              "HexStyleOutRec must be 32B POD");
static_assert(sizeof(HexStyleOutMeta) == 48 && alignof(HexStyleOutMeta) == 4,
              "HexStyleOutMeta must be 48B POD");
#if defined(__wasm32__)
static_assert(sizeof(HexStyleArgs) == 156 && alignof(HexStyleArgs) == 4,
              "HexStyleArgs must be 156B POD on wasm32");
#endif
#endif

HEX_WASM_EXPORT("hex_ida_style_core")
int32_t hex_ida_style_core(const struct HexStyleArgs* args);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_STYLE_HPP
