#ifndef HEX_IDA_EXPR_HPP
#define HEX_IDA_EXPR_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phase 7 & Phase 9: ida-expr.js Full C++20 WASM Engine
// ============================================================================
// Status convention:
//   >= 0 : success (for tokenize: token count; for parse_type: 1; for tidy_function: changed count)
//     -1 : -HEX_ERR_INVALID_ARG
//     -2 : -HEX_ERR_OOM (caller output buffer or volatile arena too small)
//     -3 : HEX_EXPR_ERR_PARSE (lex/parse error matching JS `fail()` / ParseError)

static const int32_t HEX_EXPR_ERR_PARSE = -3;

// ----------------------------------------------------------------------------
// 1. Type Parser (`ida-expr.js: INT_SPELL L23-35, parseType L141-157`)
// ----------------------------------------------------------------------------
static const uint8_t HEX_EXPR_TYPE_UNKNOWN = 0u;
static const uint8_t HEX_EXPR_TYPE_INT     = 1u;
static const uint8_t HEX_EXPR_TYPE_FLOAT   = 2u;
static const uint8_t HEX_EXPR_TYPE_PTR     = 3u;
static const uint8_t HEX_EXPR_TYPE_OTHER   = 4u;

static const uint8_t HEX_EXPR_TF_SIGNED    = 1u << 0;
static const uint8_t HEX_EXPR_TF_PTR_FN    = 1u << 1;

struct alignas(4) HexExprTypeOut {
  uint8_t  kind;      // +0x00 HEX_EXPR_TYPE_*
  uint8_t  width;     // +0x01 bit width (0 for PTR/OTHER/UNKNOWN)
  uint8_t  flags;     // +0x02 HEX_EXPR_TF_*
  uint8_t  reserved;  // +0x03 0
  uint32_t str_len;   // +0x04 normalized `to`/`name` bytes written to out_buf
};

HEX_WASM_EXPORT("hex_expr_parse_type")
int32_t hex_expr_parse_type(
    const char* text,
    uint32_t text_len,
    char* out_buf,
    uint32_t out_cap,
    struct HexExprTypeOut* out_type);

// ----------------------------------------------------------------------------
// 2. Integer Literal Type Classifier (`ida-expr.js: literalType L177-194`)
// ----------------------------------------------------------------------------
static const uint32_t HEX_EXPR_LIT_UNKNOWN = 0u;
static const uint32_t HEX_EXPR_LIT_I32     = 1u;
static const uint32_t HEX_EXPR_LIT_U32     = 2u;
static const uint32_t HEX_EXPR_LIT_I64     = 3u;
static const uint32_t HEX_EXPR_LIT_U64     = 4u;

HEX_WASM_EXPORT("hex_expr_literal_type")
uint32_t hex_expr_literal_type(
    const char* text,
    uint32_t text_len);

// ----------------------------------------------------------------------------
// 3. C/C++ Expression Lexer (`ida-expr.js: TOKEN_RE L21, tokenize L201-219`)
// ----------------------------------------------------------------------------
static const uint32_t HEX_EXPR_TOK_NUM  = 0u;
static const uint32_t HEX_EXPR_TOK_FNUM = 1u;
static const uint32_t HEX_EXPR_TOK_STR  = 2u;
static const uint32_t HEX_EXPR_TOK_ID   = 3u;
static const uint32_t HEX_EXPR_TOK_OP   = 4u;

struct alignas(4) HexExprToken {
  uint32_t off;   // +0x00 byte offset within the expression slice
  uint32_t len;   // +0x04 byte length
  uint32_t kind;  // +0x08 HEX_EXPR_TOK_*
};

struct alignas(4) HexExprSpan {
  uint32_t off;   // +0x00 byte offset into batch exprs_buf
  uint32_t len;   // +0x04 byte length
};

static const uint32_t HEX_EXPR_BATCH_OK    = 0u;
static const uint32_t HEX_EXPR_BATCH_PARSE = 1u;
static const uint32_t HEX_EXPR_BATCH_OOM   = 2u;

struct alignas(4) HexExprBatchResult {
  uint32_t tok_off;    // +0x00 starting index in out_toks
  uint32_t tok_count;  // +0x04 token count for this expression
  uint32_t status;     // +0x08 HEX_EXPR_BATCH_*
};

HEX_WASM_EXPORT("hex_expr_tokenize")
int32_t hex_expr_tokenize(
    const char* expr,
    uint32_t expr_len,
    struct HexExprToken* out_toks,
    uint32_t out_toks_cap);

HEX_WASM_EXPORT("hex_expr_tokenize_batch")
int32_t hex_expr_tokenize_batch(
    const char* exprs_buf,
    uint32_t exprs_buf_len,
    const struct HexExprSpan* expr_spans,
    uint32_t expr_count,
    struct HexExprToken* out_toks,
    uint32_t out_toks_cap,
    struct HexExprBatchResult* out_results);

// ----------------------------------------------------------------------------
// 4. Phase 9: Full `tidyExpressions` Function Pass (1-shot WASM call)
// ----------------------------------------------------------------------------
static const uint8_t HEX_EXPR_REC_BLANK   = 1u << 0;
static const uint8_t HEX_EXPR_REC_REMOVED = 1u << 1;
static const uint8_t HEX_EXPR_REC_IS_DECL = 1u << 2;

static const uint8_t HEX_EXPR_EDIT_REC    = 0u;
static const uint8_t HEX_EXPR_EDIT_SIG    = 1u;

static const uint8_t HEX_EXPR_EF_CODE     = 1u << 0;
static const uint8_t HEX_EXPR_EF_REMOVED  = 1u << 1;
static const uint8_t HEX_EXPR_EF_CMT_X2W  = 1u << 2;

static const uint32_t HEX_EXPR_OPT_REEXECUTABLE = 1u << 0; // C99 types (int/uint32_t/long long/uint64) + compilability guards

struct alignas(4) HexExprTidyRec {
  uint32_t code_off;     // +0x00 offset into text_buf
  uint32_t code_len;     // +0x04 byte length
  uint32_t cmt_off;      // +0x08 offset into text_buf (0 if none)
  uint16_t cmt_len;      // +0x0C byte length (0 if none)
  uint8_t  indent;       // +0x0E record indent level (0..255)
  uint8_t  flags;        // +0x0F HEX_EXPR_REC_*
  uint32_t lit_start;    // +0x10 start index in args->lits[] (0 when no literals)
  uint16_t lit_count;    // +0x14 number of __hexlitN__ entries on this record
  uint16_t lit_reserved; // +0x16 0
};

struct alignas(4) HexExprTidyKv {
  uint32_t key_off;   // +0x00 offset into text_buf
  uint32_t key_len;   // +0x04
  uint32_t val_off;   // +0x08 offset into text_buf
  uint32_t val_len;   // +0x0C
};

struct alignas(4) HexExprTidyEdit {
  uint32_t target_idx;    // +0x00 recs[] index (0 for SIG)
  uint32_t new_code_off;  // +0x04 offset into out_code_buf
  uint32_t new_code_len;  // +0x08 byte length in out_code_buf
  uint8_t  target_kind;   // +0x0C HEX_EXPR_EDIT_*
  uint8_t  edit_flags;    // +0x0D HEX_EXPR_EF_*
  uint16_t reserved;      // +0x0E 0
};

struct alignas(sizeof(void*)) HexExprTidyArgs {
  const char*                  text_buf;       // +0x00
  uint32_t                     text_buf_len;   // +0x04
  uint32_t                     sig_off;        // +0x08
  uint32_t                     sig_len;        // +0x0C
  uint32_t                     ret_off;        // +0x10
  uint32_t                     ret_len;        // +0x14
  const struct HexExprTidyRec* recs;           // +0x18
  uint32_t                     rec_count;      // +0x1C
  const struct HexExprTidyKv*  params;         // +0x20
  uint32_t                     param_count;    // +0x24
  const struct HexExprTidyKv*  globals;        // +0x28
  uint32_t                     global_count;   // +0x2C
  char*                        out_code_buf;   // +0x30
  uint32_t                     out_code_cap;   // +0x34
  struct HexExprTidyEdit*      out_edits;      // +0x38
  uint32_t                     out_edits_cap;  // +0x3C
  uint32_t*                    out_edit_count; // +0x40
  uint32_t                     opt_flags;      // +0x44 HEX_EXPR_OPT_*
  const char*                  lit_text_buf;   // +0x48 optional masked literal text pool
  uint32_t                     lit_text_len;   // +0x4C
  const struct HexExprSpan*    lits;           // +0x50 optional array of HexExprSpan indexed by rec.lit_start + N
  uint32_t                     lit_count;      // +0x54 total spans in lits[]
};

HEX_WASM_EXPORT("hex_expr_tidy_function")
int32_t hex_expr_tidy_function(const struct HexExprTidyArgs* args);

#ifdef __cplusplus
static_assert(sizeof(HexExprTypeOut) == 8 && alignof(HexExprTypeOut) == 4,
              "HexExprTypeOut must be 8B POD");
static_assert(sizeof(HexExprToken) == 12 && alignof(HexExprToken) == 4,
              "HexExprToken must be 12B POD");
static_assert(sizeof(HexExprSpan) == 8 && alignof(HexExprSpan) == 4,
              "HexExprSpan must be 8B POD");
static_assert(sizeof(HexExprBatchResult) == 12 && alignof(HexExprBatchResult) == 4,
              "HexExprBatchResult must be 12B POD");
static_assert(sizeof(HexExprTidyRec) == 24 && alignof(HexExprTidyRec) == 4,
              "HexExprTidyRec must be 24B POD");
static_assert(sizeof(HexExprTidyKv) == 16 && alignof(HexExprTidyKv) == 4,
              "HexExprTidyKv must be 16B POD");
static_assert(sizeof(HexExprTidyEdit) == 16 && alignof(HexExprTidyEdit) == 4,
              "HexExprTidyEdit must be 16B POD");
#if defined(__wasm32__)
static_assert(sizeof(HexExprTidyArgs) == 88 && alignof(HexExprTidyArgs) == 4,
              "HexExprTidyArgs must be 88B POD on wasm32");
#endif
#endif

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_EXPR_HPP
