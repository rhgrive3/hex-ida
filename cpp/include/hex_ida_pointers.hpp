#ifndef HEX_IDA_POINTERS_HPP
#define HEX_IDA_POINTERS_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// Input record flags (HexPtrInRec::flags)
static const uint8_t HEX_PTR_IN_BLANK   = 1u << 0;
static const uint8_t HEX_PTR_IN_REMOVED = 1u << 1;
static const uint8_t HEX_PTR_IN_IS_SIG  = 1u << 2; // r.kind === 'sig'

// Option flags (HexPtrRewriteArgs::flags)
static const uint32_t HEX_PTR_OPT_FALLBACK_STRUCT = 1u << 0; // options.fallbackStructPtrs !== false
static const uint32_t HEX_PTR_OPT_REEXECUTABLE    = 1u << 1; // C11-safe types & pointer-only (void*) elision
static const uint32_t HEX_PTR_OPT_INFER_STRUCTS   = 1u << 2; // emit deterministic hex_s_<hash8> structs

struct alignas(4) HexPtrInRec {
  uint32_t code_off;   // +0x00 offset in text_buf
  uint32_t code_len;   // +0x04
  uint32_t lit_start;  // +0x08 start index in lits[]
  uint16_t lit_count;  // +0x0C count in lits[]
  uint8_t  flags;      // +0x0E HEX_PTR_IN_*
  uint8_t  reserved;   // +0x0F
};

struct alignas(4) HexPtrLitSpan {
  uint32_t off;        // +0x00 offset in lit_text_buf
  uint32_t len;        // +0x04
};

struct alignas(8) HexPtrGlobalStr {
  uint64_t addr;       // +0x00 parsed BigInt('0x' + hex)
  uint32_t str_off;    // +0x08 offset in lit_text_buf (JSON.stringify(resolved))
  uint32_t str_len;    // +0x0C
};

struct alignas(4) HexPtrRecEdit {
  uint32_t rec_idx;    // +0x00 index into input recs[]
  uint32_t str_off;    // +0x04 offset in out_str_buf
  uint32_t str_len;    // +0x08
};

struct alignas(sizeof(void*)) HexPtrRewriteArgs {
  const char*                 text_buf;         // +0x00
  uint32_t                    text_buf_len;     // +0x04
  const struct HexPtrInRec*   recs;             // +0x08
  uint32_t                    rec_count;        // +0x0C
  const char*                 lit_text_buf;     // +0x10
  uint32_t                    lit_text_len;     // +0x14
  const struct HexPtrLitSpan* lits;             // +0x18
  uint32_t                    lit_count;        // +0x1C
  const struct HexPtrGlobalStr* global_strs;    // +0x20
  uint32_t                    global_str_count; // +0x24
  uint32_t                    flags;            // +0x28 HEX_PTR_OPT_*
  struct HexPtrRecEdit*       out_edits;        // +0x2C
  uint32_t                    out_edits_cap;    // +0x30
  char*                       out_str_buf;      // +0x34
  uint32_t                    out_str_cap;      // +0x38
  uint32_t*                   out_edit_count;   // +0x3C
  uint32_t*                   out_str_len;      // +0x40
  char*                       out_typedef_buf;  // +0x44 optional: receives guarded typedef struct hex_s_<hash8> blocks
  uint32_t                    out_typedef_cap;  // +0x48
  uint32_t*                   out_typedef_len;  // +0x4C
};

// Return codes:
//   1 : modified (apply out_edits[0..*out_edit_count) to shallow copy of recs)
//   0 : unchanged / bailed cleanly (return null)
//  <0 : -HEX_ERR_INVALID_ARG (-1) or -HEX_ERR_OOM (-2) -> JS fallback
HEX_WASM_EXPORT("hex_pointers_rewrite")
int32_t hex_pointers_rewrite(const struct HexPtrRewriteArgs* args);

#ifdef __cplusplus
}
static_assert(sizeof(HexPtrInRec) == 16 && alignof(HexPtrInRec) == 4, "HexPtrInRec layout");
static_assert(sizeof(HexPtrLitSpan) == 8 && alignof(HexPtrLitSpan) == 4, "HexPtrLitSpan layout");
#if !defined(HEX_IDA_STAGES_HPP) && !defined(HEX_NO_PTR_SPAN_ALIAS)
using HexPtrSpan = HexPtrLitSpan;
#endif
static_assert(sizeof(HexPtrGlobalStr) == 16 && alignof(HexPtrGlobalStr) == 8, "HexPtrGlobalStr layout");
static_assert(sizeof(HexPtrRecEdit) == 12 && alignof(HexPtrRecEdit) == 4, "HexPtrRecEdit layout");
#if defined(__wasm32__)
static_assert(sizeof(HexPtrRewriteArgs) == 80 && alignof(HexPtrRewriteArgs) == 4, "HexPtrRewriteArgs layout");
#endif
#endif

#endif // HEX_IDA_POINTERS_HPP
