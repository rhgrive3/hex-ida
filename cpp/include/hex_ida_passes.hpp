#ifndef HEX_IDA_PASSES_HPP
#define HEX_IDA_PASSES_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phases 3 & 5: IDA-Style Expression, Statement, Mask & Magic-Division Kernels
// ============================================================================
// Return code convention for rewriting exports:
//   > 0 : matched / modified (*out_len set)
//     0 : unmatched / unchanged (out_buf untouched; caller reuses input string)
//   < 0 : -HexStatus (-HEX_ERR_INVALID_ARG = -1, -HEX_ERR_OOM = -2)

// ----------------------------------------------------------------------------
// 1. Magic Division Recovery (ida-style.js: magicDivisor, matchMagicDivision)
// ----------------------------------------------------------------------------
static const uint32_t HEX_IDA_MAGIC_SIGNED   = 0u;
static const uint32_t HEX_IDA_MAGIC_UNSIGNED = 1u;

HEX_WASM_EXPORT("hex_ida_magic_divisor")
uint32_t hex_ida_magic_divisor(
    uint64_t magic_m,
    uint32_t shift_s,
    uint32_t is_unsigned);

HEX_WASM_EXPORT("hex_ida_match_magic_division")
int32_t hex_ida_match_magic_division(
    const char* expr,
    uint32_t expr_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

// ----------------------------------------------------------------------------
// 2. Expression, Type & Safety-Guard Predicates (ida-style.js)
// ----------------------------------------------------------------------------
static const uint32_t HEX_IDA_EXPR_IS_TYPE_NAME        = 1u << 0; // isTypeName
static const uint32_t HEX_IDA_EXPR_IS_FUNC_PTR_TYPE    = 1u << 1; // isFuncPtrType (Guard 1)
static const uint32_t HEX_IDA_EXPR_HAS_INDIRECT_CALL   = 1u << 2; // hasIndirectCall (Guard 1)
static const uint32_t HEX_IDA_EXPR_IS_PURE             = 1u << 3; // isPureExpr (Guard 1)
static const uint32_t HEX_IDA_EXPR_IS_ATOM             = 1u << 4; // isAtom
static const uint32_t HEX_IDA_EXPR_IS_POSTFIX          = 1u << 5; // isPostfixExpr
static const uint32_t HEX_IDA_EXPR_IS_UNARY            = 1u << 6; // isUnaryExpr
static const uint32_t HEX_IDA_EXPR_IS_PTR_NARROW_GUARD = 1u << 7; // 64-bit ptr local narrowing guard (Guard 3)
static const uint32_t HEX_IDA_EXPR_READS_MEMORY        = 1u << 8; // readsMemory (Phase 5)

HEX_WASM_EXPORT("hex_ida_classify_expr")
uint32_t hex_ida_classify_expr(
    const char* expr,
    uint32_t expr_len,
    uint32_t query_mask);

// ----------------------------------------------------------------------------
// 3. Identifier Counting, Write Detection & Substitution (ida-style.js / ida-expr.js)
// ----------------------------------------------------------------------------
HEX_WASM_EXPORT("hex_ida_count_ident")
uint32_t hex_ida_count_ident(
    const char* code,
    uint32_t code_len,
    const char* name,
    uint32_t name_len);

HEX_WASM_EXPORT("hex_ida_writes_anywhere")
uint32_t hex_ida_writes_anywhere(
    const char* code,
    uint32_t code_len,
    const char* name,
    uint32_t name_len);

struct alignas(4) HexIdaSubstPair {
  uint32_t from_off;  // +0x00
  uint32_t from_len;  // +0x04
  uint32_t to_off;    // +0x08
  uint32_t to_len;    // +0x0C
};

#ifdef __cplusplus
static_assert(sizeof(HexIdaSubstPair) == 16 && alignof(HexIdaSubstPair) == 4,
              "HexIdaSubstPair must be 16B POD");
#endif

static const uint32_t HEX_IDA_SUBST_SKIP_MEMBER = 1u << 0; // skip `.id` / `->id`

HEX_WASM_EXPORT("hex_ida_subst_ident")
int32_t hex_ida_subst_ident(
    const char* code,
    uint32_t code_len,
    const char* pairs_buf,
    uint32_t pairs_buf_len,
    const struct HexIdaSubstPair* pairs,
    uint32_t pair_count,
    uint32_t flags,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

// ----------------------------------------------------------------------------
// 4. Parenthesis Simplifier & NaN-Safe Negation Simplifier
// ----------------------------------------------------------------------------
HEX_WASM_EXPORT("hex_ida_drop_redundant_parens")
int32_t hex_ida_drop_redundant_parens(
    const char* code,
    uint32_t code_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

HEX_WASM_EXPORT("hex_ida_simplify_negations")
int32_t hex_ida_simplify_negations(
    const char* code,
    uint32_t code_len,
    uint32_t has_float_var,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

// ----------------------------------------------------------------------------
// 5. Phase 5: Type Info, Equality, Assign/Call Parsing & Literal Masking
// ----------------------------------------------------------------------------
struct alignas(4) HexIdaSpan {
  uint32_t off;  // +0x00
  uint32_t len;  // +0x04
};

struct alignas(4) HexIdaAssignSpan {
  uint32_t lhs_off;  // +0x00
  uint32_t lhs_len;  // +0x04
  uint32_t rhs_off;  // +0x08
  uint32_t rhs_len;  // +0x0C
};

struct alignas(4) HexIdaMaskOut {
  uint32_t code_len;   // +0x00
  uint32_t lit_count;  // +0x04
  uint32_t cmt_off;    // +0x08
  uint32_t cmt_len;    // +0x0C
};

static const uint32_t HEX_IDA_INT_SIGNED = 1u << 8;

// Packed uint32_t: bits 0..7 = width (8/16/32/64/128), bit 8 = signed, 0u = unknown.
HEX_WASM_EXPORT("hex_ida_int_info")
uint32_t hex_ida_int_info(
    const char* type,
    uint32_t type_len);

// Returns 1 if `a` and `b` normalize to the same type or identical (width, signed) intInfo.
HEX_WASM_EXPORT("hex_ida_same_type")
uint32_t hex_ida_same_type(
    const char* a,
    uint32_t a_len,
    const char* b,
    uint32_t b_len);

// Parses `lhs = rhs;` (rejecting `==` and embedded `;`). Returns 1 on match, 0 otherwise.
HEX_WASM_EXPORT("hex_ida_parse_assign")
uint32_t hex_ida_parse_assign(
    const char* code,
    uint32_t code_len,
    struct HexIdaAssignSpan* out_span);

// Strips up to 8 leading `(T)` casts and checks for a bare direct/indirect call.
HEX_WASM_EXPORT("hex_ida_bare_call")
uint32_t hex_ida_bare_call(
    const char* expr,
    uint32_t expr_len,
    struct HexIdaSpan* out_span);

// Masks string/char literals and `/*...*/` comments into `__hexlitN__` placeholders.
// Returns 1 if masked, 0 if plain (no quotes/comments), or -HEX_ERR_*.
HEX_WASM_EXPORT("hex_ida_mask")
int32_t hex_ida_mask(
    const char* text,
    uint32_t text_len,
    char* out_code_buf,
    uint32_t out_code_cap,
    struct HexIdaSpan* out_lits,
    uint32_t out_lits_cap,
    struct HexIdaMaskOut* out_meta);

// Replaces `__hexlitN__` placeholders in `code` using `lit_spans` into `lits_buf`.
// Returns 1 if modified, 0 if no `__hexlit` token present, or -HEX_ERR_*.
HEX_WASM_EXPORT("hex_ida_unmask")
int32_t hex_ida_unmask(
    const char* code,
    uint32_t code_len,
    const char* lits_buf,
    uint32_t lits_buf_len,
    const struct HexIdaSpan* lit_spans,
    uint32_t lit_count,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

// ----------------------------------------------------------------------------
// 6. Phase 5: Constant Ternary Folding & Statement Simplifier
// ----------------------------------------------------------------------------
// Folds `((cast)? LIT (!=|==) 0 ? a : b)` -> `(a)` / `(b)` (up to 16 passes).
// Returns 1 if folded, 0 if unchanged, or -HEX_ERR_*.
HEX_WASM_EXPORT("hex_ida_fold_const_ternaries")
int32_t hex_ida_fold_const_ternaries(
    const char* code,
    uint32_t code_len,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

static const uint8_t HEX_IDA_VAR_IS_INT    = 1u << 0;
static const uint8_t HEX_IDA_VAR_IS_SIGNED = 1u << 1;
static const uint8_t HEX_IDA_VAR_IS_FLOAT  = 1u << 2;

struct alignas(4) HexIdaVarInfo {
  uint32_t name_off;  // +0x00
  uint16_t name_len;  // +0x04
  uint8_t  width;     // +0x06: 0, 8, 16, 32, 64, 128
  uint8_t  flags;     // +0x07: HEX_IDA_VAR_*
};

static const uint32_t HEX_IDA_SIMPLIFY_REEXECUTABLE = 1u << 0;
static const uint32_t HEX_IDA_SIMPLIFY_HAS_RET      = 1u << 1;

struct alignas(4) HexIdaSimplifyCtx {
  const char*                 names_buf;     // +0x00
  uint32_t                    names_buf_len; // +0x04
  const struct HexIdaVarInfo* vars;          // +0x08
  uint32_t                    var_count;     // +0x0C
  uint32_t                    ret_int_info;  // +0x10: packed hex_ida_int_info(ctx.ret) or 0
  uint32_t                    flags;         // +0x14: bit 0 = reexecutable, bit 1 = has_ret
};

#ifdef __cplusplus
static_assert(sizeof(HexIdaSpan) == 8 && alignof(HexIdaSpan) == 4, "HexIdaSpan must be 8B POD");
static_assert(sizeof(HexIdaAssignSpan) == 16 && alignof(HexIdaAssignSpan) == 4, "HexIdaAssignSpan must be 16B POD");
static_assert(sizeof(HexIdaMaskOut) == 16 && alignof(HexIdaMaskOut) == 4, "HexIdaMaskOut must be 16B POD");
static_assert(sizeof(HexIdaVarInfo) == 8 && alignof(HexIdaVarInfo) == 4, "HexIdaVarInfo must be 8B POD");
#if defined(__wasm32__)
static_assert(sizeof(HexIdaSimplifyCtx) == 24 && alignof(HexIdaSimplifyCtx) == 4, "HexIdaSimplifyCtx must be 24B POD on wasm32");
#endif
#endif

// Runs `simplifyStatement(code, ctx)` (redundant LHS/return cast strip,
// `++V`/`--V`/`V op= E`, commutative op fold, signed 32-bit return literal).
// Returns 1 if modified, 0 if unchanged, or -HEX_ERR_*.
HEX_WASM_EXPORT("hex_ida_simplify_statement")
int32_t hex_ida_simplify_statement(
    const char* code,
    uint32_t code_len,
    const struct HexIdaSimplifyCtx* ctx,
    char* out_buf,
    uint32_t out_cap,
    uint32_t* out_len);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_PASSES_HPP
