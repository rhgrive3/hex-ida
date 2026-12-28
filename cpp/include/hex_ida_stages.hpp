#ifndef HEX_IDA_STAGES_HPP
#define HEX_IDA_STAGES_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phase 8: Hot Kernels for ida-webs, ida-frame, ida-pointers, ida-names
// ============================================================================

// ----------------------------------------------------------------------------
// 1. ida-webs.js: Reaching Definitions & Backward Liveness + Interference
// ----------------------------------------------------------------------------
struct HexWebsRdArgs {
  uint32_t node_count;          // +0x00: N
  uint32_t var_count;           // +0x04: V
  uint32_t word_count;          // +0x08: W = (D + 31) >>> 5
  uint32_t entry_id;            // +0x0C: ENTRY.id
  uint32_t rpo_count;           // +0x10: rpoNoEntry.length
  uint32_t max_iters;           // +0x14: 250
  const uint32_t* rpo_no_entry; // +0x18: [rpo_count]
  const uint32_t* pred_off;     // +0x1C: [N + 1]
  const uint32_t* pred_ids;     // +0x20: [pred_off[N]]
  const uint32_t* succ_off;     // +0x24: [N + 1]
  const uint32_t* succ_ids;     // +0x28: [succ_off[N]]
  const int32_t*  node_def_id;  // +0x2C: [N], -1 if no def
  const uint32_t* def_var;      // +0x30: [D]
  const uint32_t* var_mask;     // +0x34: [V * W]
  uint32_t*       in_bits;      // +0x38: [N * W] (out)
  uint32_t*       out_bits;     // +0x3C: [N * W] (out)
  uint32_t        def_count;    // +0x40: D = def_var.length
};

// Returns 0 on convergence, 1 if not converged within max_iters, or < 0 on error.
HEX_WASM_EXPORT("hex_webs_run_rd")
int32_t hex_webs_run_rd(const struct HexWebsRdArgs* args);

static const uint8_t HEX_WEBS_NODE_REMOVED = 1u << 0;
static const uint8_t HEX_WEBS_NODE_IS_FOR  = 1u << 1;

struct HexWebsLivenessArgs {
  uint32_t node_count;            // +0x00: N
  uint32_t web_count;             // +0x04: K
  uint32_t word_count;            // +0x08: Ww = (K + 31) >>> 5
  uint32_t po_count;              // +0x0C: po.length
  uint32_t rpo_count;             // +0x10: rpoNoEntry.length
  uint32_t max_iters;             // +0x14: 250
  const uint32_t* po;             // +0x18: [po_count]
  const uint32_t* rpo_no_entry;   // +0x1C: [rpo_count]
  const uint32_t* pred_off;       // +0x20: [N + 1]
  const uint32_t* pred_ids;       // +0x24: [pred_off[N]]
  const uint32_t* succ_off;       // +0x28: [N + 1]
  const uint32_t* succ_ids;       // +0x2C: [succ_off[N]]
  const uint8_t*  node_flags;     // +0x30: [N]
  const int32_t*  node_def_w;     // +0x34: [N], -1 if no def
  const int32_t*  node_skip_src;  // +0x38: [N], -1 if none
  const uint32_t* use_w_off;      // +0x3C: [N + 1]
  const uint32_t* use_ws;         // +0x40: [use_w_off[N]]
  uint32_t*       live_in;        // +0x44: [N * Ww] (out)
  uint32_t*       live_out;       // +0x48: [N * Ww] (out)
  uint32_t*       adj;            // +0x4C: [K * Ww] (out)
};

// Returns 0 on convergence, 1 if liveness did not converge, or < 0 on error.
HEX_WASM_EXPORT("hex_webs_run_liveness_adj")
int32_t hex_webs_run_liveness_adj(const struct HexWebsLivenessArgs* args);

// ----------------------------------------------------------------------------
// 2. ida-frame.js: Slot Reference Matcher & Stack-Protector Line Classifier
// ----------------------------------------------------------------------------
static const uint32_t HEX_FRAME_LINE_CHK_FAIL   = 1u << 0;
static const uint32_t HEX_FRAME_LINE_SPILL_CHK  = 1u << 1;
static const uint32_t HEX_FRAME_LINE_AFTER_DEAD = 1u << 2;
static const uint32_t HEX_FRAME_LINE_SP_MUT     = 1u << 3;
static const uint32_t HEX_FRAME_LINE_CTRL_LBL   = 1u << 4;

// Classifies a single trimmed statement line for ida-frame.js hot predicates.
HEX_WASM_EXPORT("hex_frame_classify_line")
uint32_t hex_frame_classify_line(const char* code, uint32_t code_len);

// Matches `slotRefMatches(code, base, off)` (ida-frame.js:638-647).
// base_is_x29: 0 for "sp", 1 for "x29". Returns 1 if matched, 0 otherwise.
HEX_WASM_EXPORT("hex_frame_slot_ref_matches")
uint32_t hex_frame_slot_ref_matches(
    const char* code,
    uint32_t code_len,
    uint32_t base_is_x29,
    int64_t target_off);

// ----------------------------------------------------------------------------
// 3. ida-pointers.js: Pointer Deref & Cast Span Scanner (L1014-1072)
// ----------------------------------------------------------------------------
static const uint8_t HEX_PTR_SPAN_DEREF  = 1u << 0;
static const uint8_t HEX_PTR_SPAN_CONST  = 1u << 1;
static const uint8_t HEX_PTR_SPAN_PARENS = 1u << 2;
static const uint8_t HEX_PTR_SPAN_SLOT_LOAD = 1u << 3; // full-width rvalue, still requires file evidence

struct alignas(4) HexPtrSpan {
  uint32_t start;      // +0x00: index of '*' (deref) or '(' (cast)
  uint32_t end;        // +0x04: opEnd (exclusive)
  uint32_t op_start;   // +0x08: operand start after optional u64/uintptr_t casts
  uint32_t type_off;   // +0x0C: start of rawType inside code
  uint16_t type_len;   // +0x10: raw byte length of rawType inside code
  uint8_t  elem_size;  // +0x12: 0 for void, else 1, 2, 4, 8, 16
  uint8_t  flags;      // +0x13: HEX_PTR_SPAN_*
};

HEX_WASM_EXPORT("hex_ptr_scan_spans")
int32_t hex_ptr_scan_spans(
    const char* code,
    uint32_t code_len,
    struct HexPtrSpan* out_spans,
    uint32_t out_cap);

// ----------------------------------------------------------------------------
// 4. ida-names.js: Hex Flag Scanner & Safe Pointer Hex Context (L190-239, 542-588)
// ----------------------------------------------------------------------------
static const uint32_t HEX_NAMES_ANY         = 1u << 0; // 1
static const uint32_t HEX_NAMES_2_PRINTABLE = 1u << 1; // 2
static const uint32_t HEX_NAMES_3_PLUS      = 1u << 2; // 4
static const uint32_t HEX_NAMES_LIMIT_CAND  = 1u << 3; // 8
static const uint32_t HEX_NAMES_16_ASCII    = 1u << 4; // 16

HEX_WASM_EXPORT("hex_names_scan_hex_flags")
uint32_t hex_names_scan_hex_flags(const char* code, uint32_t code_len);

HEX_WASM_EXPORT("hex_names_is_safe_ptr_hex")
uint32_t hex_names_is_safe_ptr_hex(
    const char* code,
    uint32_t code_len,
    uint32_t start,
    uint32_t end);

#ifdef __cplusplus
static_assert(sizeof(HexPtrSpan) == 20 && alignof(HexPtrSpan) == 4,
              "HexPtrSpan must be 20B POD");
#if defined(__wasm32__)
static_assert(sizeof(HexWebsRdArgs) == 68 && alignof(HexWebsRdArgs) == 4,
              "HexWebsRdArgs must be 68B POD on wasm32");
static_assert(sizeof(HexWebsLivenessArgs) == 80 && alignof(HexWebsLivenessArgs) == 4,
              "HexWebsLivenessArgs must be 80B POD on wasm32");
#endif
#endif

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_STAGES_HPP
