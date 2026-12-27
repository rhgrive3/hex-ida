#ifndef HEX_BRIDGE_PHASE1_HPP
#define HEX_BRIDGE_PHASE1_HPP

#include <stdint.h>
#include <stddef.h>
#include "hex_abi.hpp"

#ifdef __cplusplus
extern "C" {
#endif

// ============================================================================
// 1. ARM64 Callee Entry Argument Register Scanner
// ============================================================================
// Packed uint32_t return value (0u == null / unable to determine):
//   bits  0..7 : read_int mask (x0..x7 read before write)
//   bits  8..15: read_fp mask  (d0..d7 / v0..v7 read before write)
//   bit  16    : reserved (x8 sret, currently 0)
//   bit  17    : is_tail_thunk (1 if stopped on BR/BLR/B after an arg read)
//   bit  31    : valid (1 = non-null result)
static const uint32_t HEX_SCAN_ARG_VALID_BIT      = 0x80000000u;
static const uint32_t HEX_SCAN_ARG_TAIL_THUNK_BIT = 1u << 17;

HEX_WASM_EXPORT("hex_scan_arm64_entry_arg_regs")
uint32_t hex_scan_arm64_entry_arg_regs(const uint8_t* code, uint32_t byte_len);

// ============================================================================
// 2. Caller-Defined Argument Register Inference (C Text Scanner)
// ============================================================================
// Packed uint32_t return value:
//   bits  0..7 : int_count (0..8)
//   bits  8..15: fp_count  (0..8)
//   bit  16    : found (1 if any x0..x7 or d0..d7 def found before barrier)
//   bit  17    : contiguous selector arguments. Since the last barrier,
//                all x2..x(int_count-1) and d0..d(fp_count-1) are written.
//                Empty ranges pass. x0 and x1 do not affect this bit.
//   bit  18    : explicit x0 write since last barrier (receiver evidence)
//   bit  19    : selector evidence available. Without this bit older engines
//                may supply counts alone, so unset bits 17 and 18 are unknown.
static const uint32_t HEX_CALLER_ARG_EVIDENCE_BIT = 1u << 19;
static const uint32_t HEX_CALLER_ARG_RECEIVER_BIT = 1u << 18;
static const uint32_t HEX_CALLER_ARG_FOUND_BIT = 1u << 16;
static const uint32_t HEX_CALLER_ARG_CONTIGUOUS_BIT = 1u << 17;

HEX_WASM_EXPORT("hex_infer_caller_arg_regs")
uint32_t hex_infer_caller_arg_regs(
    const char* c_text_utf8,
    uint32_t c_text_len,
    uint32_t call_byte_offset);

// ============================================================================
// 3. Variadic Format Specifier Parser (printf / scanf / ObjC %@ / positional)
// ============================================================================
typedef enum HexFmtArgKind : uint8_t {
  HEX_FMT_ARG_NONE     = 0,
  HEX_FMT_ARG_INT32    = 1,
  HEX_FMT_ARG_INT64    = 2,
  HEX_FMT_ARG_FP64     = 3,
  HEX_FMT_ARG_PTR_CSTR = 4,
  HEX_FMT_ARG_PTR_VOID = 5,
  HEX_FMT_ARG_PTR_INT  = 6,
  HEX_FMT_ARG_OBJC_ID  = 7,
} HexFmtArgKind;

static const uint32_t HEX_FMT_FLAG_SCANF            = 1u << 0;
static const uint32_t HEX_FMT_FLAG_ALLOW_OBJC_AT    = 1u << 1;
static const uint32_t HEX_FMT_FLAG_DARWIN_ARM64_STK = 1u << 2;

static const uint32_t HEX_FMT_STATUS_TRUNCATED       = 1u << 0;
static const uint32_t HEX_FMT_STATUS_MALFORMED       = 1u << 1;
static const uint32_t HEX_FMT_STATUS_OVERFLOW_CAP    = 1u << 2;
static const uint32_t HEX_FMT_STATUS_HAS_POSITIONAL  = 1u << 3;
static const uint32_t HEX_FMT_STATUS_POSITIONAL_HOLE = 1u << 4;
static const uint32_t HEX_FMT_STATUS_DARWIN_STACK    = 1u << 5;

// Returns number of argument kinds written to out_kinds (>= 0), or -HEX_ERR_*.
HEX_WASM_EXPORT("hex_parse_format_specifiers")
int32_t hex_parse_format_specifiers(
    const uint8_t* fmt_utf8,
    uint32_t fmt_len,
    uint32_t flags,
    uint8_t* out_kinds,
    uint32_t out_cap,
    uint32_t* out_total_count,
    uint32_t* out_status_flags);

// ============================================================================
// 4. Lexical Void Tail-Return Rewriter (Zero-Regex, Brace-Safe)
// ============================================================================
static const uint32_t HEX_VOID_TAIL_FLAG_WRAP_CASE_LABELS = 1u << 0;

HEX_WASM_EXPORT("hex_rewrite_void_tail_returns")
HexStatus hex_rewrite_void_tail_returns(
    const char* src_utf8, uint32_t src_len,
    const char* old_call_utf8, uint32_t old_call_len,
    const char* new_call_utf8, uint32_t new_call_len,
    const char* tail_ret_utf8, uint32_t tail_ret_len,
    uint32_t flags,
    char* out_buf, uint32_t out_cap,
    uint32_t* out_len);

// ============================================================================
// 5. Unified Call ABI Lookup Table (Libc / POSIX / C++ / ObjC Runtime)
// ============================================================================
typedef enum HexCallRetKind : uint8_t {
  HEX_CALL_RET_UNKNOWN = 0,
  HEX_CALL_RET_VOID    = 1,
  HEX_CALL_RET_X0      = 2,
  HEX_CALL_RET_D0      = 3,
} HexCallRetKind;

static const uint8_t HEX_CALL_FLAG_VARIADIC        = 1u << 0;
static const uint8_t HEX_CALL_FLAG_FMT_PRINTF      = 1u << 1;
static const uint8_t HEX_CALL_FLAG_FMT_SCANF       = 1u << 2;
static const uint8_t HEX_CALL_FLAG_STD_DECLARED    = 1u << 3;
static const uint8_t HEX_CALL_FLAG_VOID_RETURN     = 1u << 4;
static const uint8_t HEX_CALL_FLAG_IN_LIBC_SPECS   = 1u << 5;
static const uint8_t HEX_CALL_FLAG_OBJC_MSGSEND_STUB = 1u << 6;

struct alignas(4) HexCallAbiSpec {
  uint16_t name_off;       // +0x00: offset into packed canonical name pool (0xFFFF if synthetic stub)
  uint8_t  name_len;       // +0x02: canonical name length
  uint8_t  ret_kind;       // +0x03: HexCallRetKind
  uint8_t  fixed_int_args; // +0x04: 0..8
  uint8_t  fixed_fp_args;  // +0x05: 0..8
  uint8_t  flags;          // +0x06: HEX_CALL_FLAG_*
  int8_t   format_arg_idx; // +0x07: -1 if none, else 0..7
};

#ifdef __cplusplus
static_assert(sizeof(HexCallAbiSpec) == 8 && alignof(HexCallAbiSpec) == 4,
              "HexCallAbiSpec must be 8B POD");
#endif

// Returns 1 if matched (table entry or _objc_msgSend$ stub), 0 if unknown, <0 on invalid args.
HEX_WASM_EXPORT("hex_lookup_call_abi")
int32_t hex_lookup_call_abi(
    const char* name_ptr,
    uint32_t name_len,
    struct HexCallAbiSpec* out_spec);

// ============================================================================
// 6. Unified ELF / Mach-O / Generic Section Classifier
// ============================================================================
static const uint32_t HEX_SEC_HINT_NOBITS         = 1u << 0;
static const uint32_t HEX_SEC_HINT_ZEROFILL       = 1u << 1;
static const uint32_t HEX_SEC_HINT_HAS_FILE_SIZE  = 1u << 2;
static const uint32_t HEX_SEC_HINT_HAS_ELF_META   = 1u << 3;
static const uint32_t HEX_SEC_HINT_WRITABLE_TRUE  = 1u << 4;
static const uint32_t HEX_SEC_HINT_WRITABLE_FALSE = 1u << 5;
static const uint32_t HEX_SEC_HINT_EXECUTABLE     = 1u << 6;
static const uint32_t HEX_SEC_HINT_READONLY       = 1u << 7;

static const uint32_t HEX_SEC_CLASS_ZEROFILL      = 1u << 0;
static const uint32_t HEX_SEC_CLASS_RODATA        = 1u << 1;
static const uint32_t HEX_SEC_CLASS_WRITABLE_DATA = 1u << 2;
static const uint32_t HEX_SEC_CLASS_STRING_DATA   = 1u << 3;

HEX_WASM_EXPORT("hex_classify_section")
uint32_t hex_classify_section(
    const char* name_ptr, uint32_t name_len,
    uint32_t elf_type,
    uint32_t macho_flags,
    uint64_t elf_flags,
    uint64_t file_size,
    uint32_t hints);

#ifdef __cplusplus
}  // extern "C"
#endif

#endif  // HEX_BRIDGE_PHASE1_HPP
