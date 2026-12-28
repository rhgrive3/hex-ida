#ifndef HEX_CLEAN_VIEW_HPP
#define HEX_CLEAN_VIEW_HPP

#include <stdint.h>
#include <stddef.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phase 2: Clean View + Apple/ObjC/Swift/ARC/4-ABI Demangle WASM Pipeline
// ============================================================================

// Pipeline feature flags (HexCleanViewIo::flags)
static const uint32_t HEX_CV_FLAG_HIDE_TYPEDEF_PRELUDE = 1u << 0;
static const uint32_t HEX_CV_FLAG_ELIDE_DEAD_SPILLS    = 1u << 1;
static const uint32_t HEX_CV_FLAG_FOLD_CALLEE_SAVED    = 1u << 2;
static const uint32_t HEX_CV_FLAG_REFINE_APPLE_SWIFT   = 1u << 3;
static const uint32_t HEX_CV_FLAG_COLLAPSE_DUP_ASM     = 1u << 4;
static const uint32_t HEX_CV_FLAG_USES_LINE_OBJECTS    = 1u << 5;
static const uint32_t HEX_CV_FLAG_APPLE_FOLD_ARC       = 1u << 6;
static const uint32_t HEX_CV_FLAG_APPLE_REWRITE_OBJC   = 1u << 7;
static const uint32_t HEX_CV_FLAG_APPLE_DEMANGLE       = 1u << 8;
static const uint32_t HEX_CV_FLAG_APPLE_ANNOTATE_SWIFT = 1u << 9;
static const uint32_t HEX_CV_FLAG_APPLE_LINE_BY_LINE   = 1u << 10;
static const uint32_t HEX_CV_FLAG_APPLE_NO_SUMMARY     = 1u << 11;

// Line kind codes
static const uint8_t HEX_CV_KIND_OTHER   = 0u;
static const uint8_t HEX_CV_KIND_STMT    = 1u;
static const uint8_t HEX_CV_KIND_DECL    = 2u;
static const uint8_t HEX_CV_KIND_COMMENT = 3u;

// Input line flags
static const uint8_t HEX_CV_IN_HAS_INDENT = 1u << 0;

// Output line flags
static const uint8_t HEX_CV_OUT_MODIFIED      = 1u << 0;
static const uint8_t HEX_CV_OUT_SYNTHETIC     = 1u << 1;
static const uint8_t HEX_CV_OUT_ORIG_IDX_NEG1 = 1u << 2;

struct alignas(4) HexCleanViewInLine {
  uint32_t text_off;  // +0x00
  uint32_t text_len;  // +0x04
  int16_t  indent;    // +0x08
  uint8_t  kind;      // +0x0A
  uint8_t  flags;     // +0x0B
};

struct alignas(4) HexCleanViewOutLine {
  int32_t  orig_idx;  // +0x00: original input line index, or -1 if synthetic
  uint32_t text_off;  // +0x04: byte offset into out_text_buf (valid when MODIFIED|SYNTHETIC)
  uint32_t text_len;  // +0x08: byte length
  int16_t  indent;    // +0x0C
  uint8_t  kind;      // +0x0E
  uint8_t  flags;     // +0x0F: HEX_CV_OUT_*
};

struct alignas(4) HexCleanViewStats {
  uint32_t typedefs_hidden;                // +0x00
  uint32_t dead_spills_elided;             // +0x04
  uint32_t dead_decls_elided;              // +0x08
  uint32_t callee_saved_spills_folded;     // +0x0C
  uint32_t objc_stubs_rewritten;           // +0x10
  uint32_t objc_direct_rewritten;          // +0x14
  uint32_t arc_ops_folded;                 // +0x18
  uint32_t arc_lines_removed;              // +0x1C
  uint32_t symbols_demangled;              // +0x20
  uint32_t duplicate_asm_collapsed;        // +0x24
  uint32_t swift_abi_signatures_annotated; // +0x28
  uint32_t reserved;                       // +0x2C
};

struct alignas(4) HexApplePassState {
  uint8_t in_block_comment;         // +0x00
  uint8_t prev_line_braceless_ctrl; // +0x01
  uint8_t prev_line_label;          // +0x02
  uint8_t reserved;                 // +0x03
};

struct alignas(void*) HexCleanViewIo {
  const char* in_text_buf;                 // +0x00
  uint32_t in_text_len;                    // +0x04
  const struct HexCleanViewInLine* in_lines; // +0x08
  uint32_t in_line_count;                  // +0x0C
  char* out_text_buf;                      // +0x10
  uint32_t out_text_cap;                   // +0x14
  uint32_t out_text_len;                   // +0x18
  struct HexCleanViewOutLine* out_lines;   // +0x1C
  uint32_t out_line_cap;                   // +0x20
  uint32_t out_line_count;                 // +0x24
  uint32_t flags;                          // +0x28
  struct HexApplePassState apple_state;    // +0x2C
  struct HexCleanViewStats* stats;         // +0x30
};

#ifdef __cplusplus
static_assert(sizeof(HexCleanViewInLine) == 12, "HexCleanViewInLine must be 12B");
static_assert(sizeof(HexCleanViewOutLine) == 16, "HexCleanViewOutLine must be 16B");
static_assert(sizeof(HexCleanViewStats) == 48, "HexCleanViewStats must be 48B");
static_assert(sizeof(HexApplePassState) == 4, "HexApplePassState must be 4B");
#if defined(__wasm32__)
static_assert(sizeof(HexCleanViewIo) == 52, "HexCleanViewIo must be 52B on wasm32");
#endif
#endif

// Standalone predicate: returns 1 if line is a fixed-width / id typedef prelude, else 0.
HEX_WASM_EXPORT("hex_clean_view_is_typedef_prelude")
uint32_t hex_clean_view_is_typedef_prelude(const char* text, uint32_t len);

// Executes the selected Clean View + Apple/Swift/ARC/Demangle passes in-WASM.
// Returns HEX_OK (0), HEX_ERR_INVALID_ARG (1), or HEX_ERR_OOM (2).
HEX_WASM_EXPORT("hex_clean_view_run")
int32_t hex_clean_view_run(struct HexCleanViewIo* io);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_CLEAN_VIEW_HPP
