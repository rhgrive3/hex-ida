#ifndef HEX_IDA_PASSES_HPP
#define HEX_IDA_PASSES_HPP

#include <stddef.h>
#include <stdint.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// Phase 3: IDA-Style Expression, Condition & Magic-Division Hot Kernels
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

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_IDA_PASSES_HPP
