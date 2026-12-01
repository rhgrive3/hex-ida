#ifndef HEX_IDA_WEBS_HPP
#define HEX_IDA_WEBS_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// Input record flags (HexWebsInRec::flags)
static const uint8_t HEX_WEBS_IN_BLANK   = 1u << 0;
static const uint8_t HEX_WEBS_IN_REMOVED = 1u << 1;
static const uint8_t HEX_WEBS_IN_IS_DECL = 1u << 2; // pre-evaluated (isDecl ? isDecl(r) : r.kind === 'decl')
static const uint8_t HEX_WEBS_IN_HAS_CMT = 1u << 3; // Boolean(r.cmt)

// Output edit flags (HexWebsRecEdit::edit_flags)
static const uint8_t HEX_WEBS_EF_CODE    = 1u << 0; // r.code = out_str_buf[str_off..+str_len]
static const uint8_t HEX_WEBS_EF_REMOVED = 1u << 1; // r.removed = true
static const uint8_t HEX_WEBS_EF_SET_CMT = 1u << 2; // r.cmt = out_str_buf[str_off..+str_len]

struct alignas(4) HexWebsInRec {
  uint32_t code_off;   // +0x00 offset in text_buf
  uint32_t code_len;   // +0x04
  uint16_t indent;     // +0x08
  uint8_t  flags;      // +0x0A HEX_WEBS_IN_*
  uint8_t  reserved;   // +0x0B
};

struct alignas(4) HexWebsRecEdit {
  uint32_t rec_idx;     // +0x00 index into input recs[]
  uint32_t str_off;     // +0x04 offset in out_str_buf (code or cmt)
  uint32_t str_len;     // +0x08
  uint8_t  edit_flags;  // +0x0C HEX_WEBS_EF_*
  uint8_t  reserved[3]; // +0x0D
};

struct alignas(4) HexWebsAddedDecl {
  uint32_t base_off;   // +0x00 offset in out_str_buf
  uint32_t base_len;   // +0x04
  uint32_t name_off;   // +0x08 offset in out_str_buf (reverse order per base)
  uint32_t name_len;   // +0x0C
};

struct alignas(4) HexWebsNoEntry {
  uint32_t name_off;   // +0x00 offset in out_str_buf
  uint32_t name_len;   // +0x04
};

struct alignas(4) HexWebsSplitArgs {
  const char*                text_buf;            // +0x00 (wasm32)
  uint32_t                   text_buf_len;        // +0x04
  const struct HexWebsInRec* recs;                // +0x08
  uint32_t                   rec_count;           // +0x0C
  const char*                cand_blob;           // +0x10 NUL-delimited candidates
  uint32_t                   cand_blob_len;       // +0x14
  const char*                taken_blob;          // +0x18 NUL-delimited pre-checked taken names
  uint32_t                   taken_blob_len;      // +0x1C
  uint32_t                   body_indent;         // +0x20
  struct HexWebsRecEdit*     out_edits;           // +0x24
  uint32_t                   out_edits_cap;       // +0x28
  struct HexWebsAddedDecl*   out_added;           // +0x2C
  uint32_t                   out_added_cap;       // +0x30
  struct HexWebsNoEntry*     out_no_entry;        // +0x34
  uint32_t                   out_no_entry_cap;    // +0x38
  char*                      out_str_buf;         // +0x3C
  uint32_t                   out_str_cap;         // +0x40
  uint32_t*                  out_edit_count;      // +0x44
  uint32_t*                  out_added_count;     // +0x48
  uint32_t*                  out_no_entry_count;  // +0x4C
  uint32_t*                  out_str_len;         // +0x50
};

#if defined(__wasm32__)
static_assert(sizeof(struct HexWebsInRec) == 12, "HexWebsInRec size");
static_assert(sizeof(struct HexWebsRecEdit) == 16, "HexWebsRecEdit size");
static_assert(sizeof(struct HexWebsAddedDecl) == 16, "HexWebsAddedDecl size");
static_assert(sizeof(struct HexWebsNoEntry) == 8, "HexWebsNoEntry size");
static_assert(sizeof(struct HexWebsSplitArgs) == 84, "HexWebsSplitArgs size");
#endif

// Return codes:
//   1 : success (outputs populated; apply out_edits to recs[] and return { added, noEntry })
//   0 : bailed / empty / no tracked vars (return null, zero mutations to recs[])
//  <0 : -HEX_ERR_INVALID_ARG (-1) or -HEX_ERR_OOM (-2) -> bridge falls back to JS
HEX_WASM_EXPORT("hex_webs_split")
int32_t hex_webs_split(const struct HexWebsSplitArgs* args);

#ifdef __cplusplus
}
#endif

#endif // HEX_IDA_WEBS_HPP
