#ifndef HEX_IDA_FRAME_HPP
#define HEX_IDA_FRAME_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// Input record flags (HexFrameInRec::flags)
static const uint8_t HEX_FRAME_IN_BLANK   = 1u << 0;
static const uint8_t HEX_FRAME_IN_REMOVED = 1u << 1;
static const uint8_t HEX_FRAME_IN_IS_DECL = 1u << 2; // r.kind === 'decl'

// dropStackProtector actions (out_actions[i])
static const uint8_t HEX_FRAME_ACT_KEEP   = 0u;
static const uint8_t HEX_FRAME_ACT_DROP   = 1u;
static const uint8_t HEX_FRAME_ACT_DEDENT = 2u;

// promoteStackSlots record edit flags (HexFrameRecEdit::edit_flags)
static const uint8_t HEX_FRAME_EF_CODE    = 1u << 0; // body[rec_idx].code = out_str_buf[..]
static const uint8_t HEX_FRAME_EF_REMOVED = 1u << 1; // body[rec_idx].removed = true (and omitted from out)
static const uint8_t HEX_FRAME_EF_OMIT    = 1u << 2; // omitted from out only (r.removed stays false)

// promoteStackSlots new decl flags (HexFrameNewDecl::decl_flags)
static const uint8_t HEX_FRAME_DECL_HAS_SLOT = 1u << 0; // attach frameSlot property

struct alignas(4) HexFrameInRec {
  uint32_t code_off;   // +0x00 offset in text_buf (provided even for blank/removed for `used` scan)
  uint32_t code_len;   // +0x04
  uint16_t indent;     // +0x08
  uint8_t  flags;      // +0x0A HEX_FRAME_IN_*
  uint8_t  reserved;   // +0x0B
};

struct alignas(4) HexFrameDropArgs {
  const char*                 text_buf;        // +0x00
  uint32_t                    text_buf_len;    // +0x04
  const struct HexFrameInRec* recs;            // +0x08
  uint32_t                    rec_count;       // +0x0C
  uint8_t*                    out_actions;     // +0x10 len >= rec_count
  uint32_t                    out_actions_cap; // +0x14
};

struct alignas(4) HexFrameRecEdit {
  uint32_t rec_idx;     // +0x00 index into input body[]
  uint32_t str_off;     // +0x04 offset in out_str_buf (when HEX_FRAME_EF_CODE)
  uint32_t str_len;     // +0x08
  uint8_t  edit_flags;  // +0x0C HEX_FRAME_EF_*
  uint8_t  reserved[3]; // +0x0D
};

struct alignas(4) HexFrameNewDecl {
  uint32_t code_off;    // +0x00
  uint32_t code_len;    // +0x04
  uint32_t cmt_off;     // +0x08
  uint32_t cmt_len;     // +0x0C
  int32_t  frame_slot;  // +0x10 s.key + mainD (valid when HEX_FRAME_DECL_HAS_SLOT)
  uint8_t  decl_flags;  // +0x14 HEX_FRAME_DECL_*
  uint8_t  reserved[3]; // +0x15
};

struct alignas(4) HexFramePromoteArgs {
  const char*                 text_buf;        // +0x00
  uint32_t                    text_buf_len;    // +0x04
  const struct HexFrameInRec* recs;            // +0x08
  uint32_t                    rec_count;       // +0x0C
  uint32_t                    body_indent;     // +0x10
  struct HexFrameRecEdit*     out_edits;       // +0x14
  uint32_t                    out_edits_cap;   // +0x18
  struct HexFrameNewDecl*     out_decls;       // +0x1C final insertion order: subRegions -> region -> chosen
  uint32_t                    out_decls_cap;   // +0x20
  char*                       out_str_buf;     // +0x24
  uint32_t                    out_str_cap;     // +0x28
  uint32_t*                   out_edit_count;  // +0x2C
  uint32_t*                   out_decl_count;  // +0x30
  uint32_t*                   out_str_len;     // +0x34
  uint32_t*                   out_sp_at;       // +0x38 decls insertion index & template body[spAt]
  uint32_t*                   out_sp_left;     // +0x3C 1=keep body[spAt] & insert after, 0=replace
};

// Return codes:
//   1 : modified / promoted
//   0 : no-op / bailed (return null, zero mutations)
//  <0 : -HEX_ERR_INVALID_ARG (-1) or -HEX_ERR_OOM (-2) -> JS fallback
HEX_WASM_EXPORT("hex_frame_drop_protector")
int32_t hex_frame_drop_protector(const struct HexFrameDropArgs* args);

HEX_WASM_EXPORT("hex_frame_promote")
int32_t hex_frame_promote(const struct HexFramePromoteArgs* args);

#ifdef __cplusplus
}
static_assert(sizeof(HexFrameInRec) == 12 && alignof(HexFrameInRec) == 4, "HexFrameInRec layout");
static_assert(sizeof(HexFrameRecEdit) == 16 && alignof(HexFrameRecEdit) == 4, "HexFrameRecEdit layout");
static_assert(sizeof(HexFrameNewDecl) == 24 && alignof(HexFrameNewDecl) == 4, "HexFrameNewDecl layout");
#if defined(__wasm32__)
static_assert(sizeof(HexFrameDropArgs) == 24 && alignof(HexFrameDropArgs) == 4, "HexFrameDropArgs layout");
static_assert(sizeof(HexFramePromoteArgs) == 64 && alignof(HexFramePromoteArgs) == 4, "HexFramePromoteArgs layout");
#endif
#endif

#endif // HEX_IDA_FRAME_HPP
