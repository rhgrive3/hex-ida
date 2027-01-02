#ifndef HEX_ABI_ARM64_ABI_CLASSIFIER_HPP
#define HEX_ABI_ARM64_ABI_CLASSIFIER_HPP

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "hex_abi.hpp"

namespace hex {
namespace abi {

static constexpr uint32_t kMaxClassifierArgs = 64u;
static constexpr uint32_t kMaxClassifierSrcs = 64u;
static constexpr uint32_t kMaxClassifierPieces = 4u;
static constexpr uint32_t kMaxFlattenDepth = 16u;
static constexpr uint8_t kNoReg = 0xFFu;

enum class Arm64AbiVariant : uint8_t {
  AAPCS64 = 0,
  DARWIN_ARM64 = 1,
  DARWIN_SWIFT_ARM64 = 2,
};

enum class RegBank : uint8_t {
  NONE = 0,
  GP = 1,
  FP = 2,
};

struct RegRef {
  RegBank bank;
  uint8_t index;

  constexpr bool valid() const { return bank != RegBank::NONE && index != kNoReg; }
  constexpr bool operator==(const RegRef& o) const { return bank == o.bank && index == o.index; }
  constexpr bool operator!=(const RegRef& o) const { return !(*this == o); }
};

enum class ArgLocation : uint8_t {
  REGISTER = 0,
  REGISTERS = 1,
  STACK = 2,
  UNKNOWN = 3,
  UNSUPPORTED = 4,
};

enum class AbiClass : uint8_t {
  NONE = 0,
  VOID,
  INTEGER,
  WIDE_INTEGER,
  POINTER,
  FP,
  VECTOR,
  HFA,
  HVA,
  AGGREGATE,
  INTEGER_AGGREGATE,
  AGGREGATE_INDIRECT_COPY,
  INDIRECT_RESULT,
  VARIADIC_UNKNOWN_GP,
  VARIADIC_UNKNOWN_FP_VECTOR,
  UNKNOWN_GP,
  UNKNOWN_FP_VECTOR,
  HFA_UNPROVEN,
  HVA_UNPROVEN,
  AGGREGATE_UNPROVEN,
  AGGREGATE_METADATA_UNPROVEN,
  AGGREGATE_ALIGNMENT_UNPROVEN,
  AGGREGATE_PADDING_REGISTER_LAYOUT_UNPROVEN,
  ARGUMENT_LAYOUT_UNPROVEN,
  SCALAR_LAYOUT_UNPROVEN,
  DARWIN_LONG_DOUBLE_WIDTH_CONFLICT,
  SVE_SCALABLE_VECTOR,
  SVE_PREDICATE,
  SWIFT_SELF,
  SWIFT_ERROR,
  SWIFT_ASYNC,
  SWIFT_DIRECT_AGGREGATE_RETURN,
};

enum class CallerExtension : uint8_t {
  NONE = 0,
  SIGN_EXTEND_32 = 1,
  ZERO_EXTEND_32 = 2,
};

enum class SwiftParamRole : uint8_t {
  NONE = 0,
  SWIFT_SELF = 1,
  SWIFT_ERROR = 2,
  SWIFT_ASYNC = 3,
};

enum class TriBool : uint8_t {
  UNSET = 0,
  FALSE_VAL = 1,
  TRUE_VAL = 2,
  INVALID = 3,
};

struct MemberDesc {
  const char* type_name;
  uint32_t bits;
  uint32_t bytes;
  uint32_t byte_offset;
  uint32_t alignment;
  // Optional nested composite / array metadata for recursive HFA/HVA flattening.
  const MemberDesc* sub_members;
  uint32_t sub_member_count;
  uint32_t array_count;  // 0 or 1 = scalar/struct; >1 = fixed-size array
  uint32_t element_stride;
  // Explicit ABI metadata can contradict an otherwise FP-looking type name.
  bool explicit_non_fp = false;
  // Field name captured at the JSON bridge boundary (#9993). Ordinary HFA
  // members ignore it entirely (a field named 'uint64_t' is not an integer
  // type); only a parent the classifier itself proves complex may consult
  // it as the component type when type_name is absent. See
  // validate_canonical_layout in arm64_abi_classifier.cpp.
  const char* member_name = nullptr;
  // Explicit evidence contradicting a vector (HVA) lane, captured at the
  // JSON bridge boundary (#9993): an enum/integer/pointer/gp class hint,
  // an enum type spelling, or a known scalar type on the member or any
  // descendant. Kept separate from explicit_non_fp because
  // kind:'vector'/'hva' evidence is non-FP yet correct for an HVA lane.
  // Only the nested flatten path consults it (see
  // flatten_homogeneous_aggregate); flat legacy acceptance is unchanged.
  bool explicit_non_vector = false;
};

struct PaddingSpan {
  uint32_t byte_offset;
  uint32_t bytes;
};

struct TypeDesc {
  const char* type_name;
  const char* abi_class_hint;
  uint32_t bits;          // 0 = unset
  uint32_t bytes;         // 0 = unset
  uint32_t alignment;     // 0 = unset
  uint32_t element_bits;  // 0 = unset
  TriBool is_pointer;
  TriBool is_signed;
  TriBool is_vector;
  TriBool is_hfa;
  TriBool is_hva;
  TriBool is_aggregate;
  bool has_layout;
  bool has_explicit_bytes;
  bool variadic_param;  // unnamed / anonymous variadic argument
  bool may_contain_pointers;
  bool indirect_result;
  bool non_trivial_for_calls;
  bool is_void;
  bool returns_value;
  SwiftParamRole swift_role;
  const MemberDesc* members;
  uint32_t member_count;
  const PaddingSpan* padding;
  uint32_t padding_count;
  // Function-return boundary evidence, kept separately from the effective
  // scalar override. Only the layout-free complex path consumes it.
  uint32_t complex_return_width_evidence = 0u;
  bool complex_return_width_conflict = false;
  bool complex_return_member_metadata_present = false;
};

// Explicit signedness takes priority over a complete builtin/alias spelling.
bool infer_signed_from_type_desc(const TypeDesc& td);

struct CallPrototype {
  const TypeDesc* args;
  uint32_t arg_count;
  bool has_args;  // false => unknown prototype (conservative fallback)
  bool variadic;
  int32_t fixed_param_count;  // <0 = unset
  bool swift_throws;
  bool swift_async;
  bool has_return;
  TypeDesc ret;
  // Arity inferred from the caller's register setup, not a declared prototype.
  bool caller_inferred = false;
  bool callee_inferred = false;  // Scalar register use observed in the target body.
  bool word_accessor = false;   // Independent X0 -> X0 proof for display.
  bool proven_leaf = false;     // Display-only pure leaf machine-code proof.
  bool library_proto = false;  // Resolved by the known library signature table.
  bool name_only = false;      // User label matched the table without a declaration.
  uint8_t leaf_gp_writes = 0u;  // Possible writes to X1..X7 in an analyzed leaf.
  uint8_t leaf_gp_defined = 0u;  // Written on every return path.
};

struct AbiPiece {
  uint8_t piece_index;
  uint8_t order;
  bool is_stack;
  RegRef reg;
  uint32_t stack_offset;
  uint32_t stack_alignment;
  uint32_t bits;
  uint32_t bytes;
  uint32_t byte_offset;
  AbiClass abi_class;
};

struct AbiRegSrc {
  RegRef reg;
  uint32_t bits;
  bool possible;
  bool must_use;
  bool exact;
  bool implicit;
  AbiClass abi_class;
  SwiftParamRole swift_role;
};

struct ClassifiedArg {
  int32_t index;  // -1 for variadic unknown register slots
  ArgLocation location;
  RegRef regs[kMaxClassifierPieces];
  uint8_t reg_count;
  uint32_t stack_offset;
  uint32_t bits;
  uint32_t bytes;
  uint32_t pointee_bits;
  uint32_t alignment_bytes;
  AbiClass abi_class;
  bool pointer;
  bool aggregate;
  bool caller_copy;
  bool may_contain_pointers;
  bool homogeneous_layout_proven;
  uint8_t members;
  uint32_t element_bits;
  uint32_t element_bytes;
  uint32_t stack_element_bytes;
  bool caller_extended;
  CallerExtension extension;
  bool compact_darwin_slot;
  bool variadic_anonymous;
  bool possible;
  bool must_use;
  bool exact;
  bool partial;
  SwiftParamRole swift_role;
  AbiPiece pieces[kMaxClassifierPieces];
  uint8_t piece_count;
  const char* reason;
};

struct ClassifiedCallArgs {
  AbiRegSrc srcs[kMaxClassifierSrcs];
  uint32_t src_count;
  ClassifiedArg args[kMaxClassifierArgs];
  uint32_t arg_count;
  uint32_t stack_arg_indices[kMaxClassifierArgs];
  uint32_t stack_arg_count;
  uint32_t total_stack_bytes;
  bool stack_args_unknown;
  bool stack_args_may_contain_pointers;
  bool partial;
  bool unsupported;
  bool has_variadic_tail;
  uint32_t variadic_tail_slot_alignment;
  bool swift_self;
  bool swift_throws;
  bool swift_async;
  const char* evidence;
};

struct ClassifiedReturn {
  bool is_void;
  RegRef regs[kMaxClassifierPieces];
  uint8_t reg_count;
  uint32_t bits;
  uint32_t bytes;
  uint32_t pointer_bits;
  bool aggregate;
  bool wide_integer;
  bool indirect;
  bool partial;
  bool unsupported;
  bool homogeneous_layout_proven;
  uint8_t members;
  uint32_t element_bits;
  uint8_t hidden_result_ptr_reg;  // 8 (x8) when indirect, kNoReg otherwise
  AbiClass abi_class;
  AbiPiece pieces[kMaxClassifierPieces];
  uint8_t piece_count;
  bool swift_throws;
  uint8_t swift_error_reg;  // 21 (x21) when swift_throws, kNoReg otherwise
  const char* reason;
};

bool flatten_homogeneous_aggregate(
    const MemberDesc* members,
    uint32_t member_count,
    uint32_t total_bytes,
    MemberDesc* out_leaves,
    uint32_t max_leaves,
    uint32_t* out_leaf_count,
    bool* out_is_hfa,
    bool* out_is_hva,
    uint32_t* out_elem_bits,
    uint32_t* out_elem_bytes,
    bool long_double_64 = false);

void classify_arguments(
    Arm64AbiVariant variant,
    const CallPrototype& proto,
    ClassifiedCallArgs& out);

void classify_call_return(
    Arm64AbiVariant variant,
    const CallPrototype& proto,
    ClassifiedReturn& out);

void classify_function_return(
    Arm64AbiVariant variant,
    const CallPrototype& proto,
    ClassifiedReturn& out,
    bool has_selected_prototype = true);

const char* abi_class_name(AbiClass cls);
const char* arg_location_name(ArgLocation loc);

}  // namespace abi
}  // namespace hex

#endif  // HEX_ABI_ARM64_ABI_CLASSIFIER_HPP
