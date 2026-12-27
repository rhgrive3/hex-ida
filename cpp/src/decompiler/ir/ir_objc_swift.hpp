#pragma once

#include <stddef.h>
#include <stdint.h>
#include <hex_core/string_view.hpp>

#include "decompiler/ir/ir_core.hpp"
#include "decompiler/ir/ir_naming.hpp"
#include "decompiler/user_context.hpp"

namespace hex::decompiler::ir {

struct SsaCallRegSnapshot;

// #10212: #10208's optional final AST projection consumes unrenamed a1/a2
// (test_objc_dispatch_display_native, test_arm64_objc_emit_native).
template<class Config> constexpr bool projects_void_imp(const Config& config) {
  if constexpr (requires { config.display_objc_void_method; }) return config.display_objc_void_method;
  return false;
}

static constexpr uint32_t kMaxObjcMsgArgs = 8u;
static constexpr uint32_t kObjcSelectorCap = 128u;

// -----------------------------------------------------------------------------
// ObjC Selector Lookup Table (Freestanding, Zero-Heap)
// -----------------------------------------------------------------------------

struct ObjcSelectorEntry {
  uint64_t addr = 0ULL;         // selref / methname address referenced by x1
  const char* selector = nullptr;
  uint32_t selector_len = 0u;
};

struct ObjcSelectorTable {
  const ObjcSelectorEntry* entries = nullptr;
  uint32_t entry_count = 0u;
  bool slots_only = false;
};

// -----------------------------------------------------------------------------
// Lowered ObjC / Swift Call Classification
// -----------------------------------------------------------------------------

uint8_t objc_slot_arity(const IrInst* insts, uint32_t count, uint32_t x1, const ObjcSelectorTable* slots);

enum ObjcSwiftCallKind : uint8_t {
  CALL_KIND_NORMAL = 0,
  CALL_KIND_OBJC_MSG_SEND,
  CALL_KIND_OBJC_MSG_SEND_SUPER,
  CALL_KIND_OBJC_MSG_SEND_STUB,   // objc_msgSend$<selector>
  CALL_KIND_OBJC_ARC_RETAIN,
  CALL_KIND_OBJC_ARC_RELEASE,
  CALL_KIND_OBJC_ARC_STORE_STRONG,
  CALL_KIND_SWIFT_ARC_RETAIN,
  CALL_KIND_SWIFT_ARC_RELEASE,
  CALL_KIND_SWIFT_ALLOC_DEALLOC,
  CALL_KIND_SWIFT_WILL_THROW,
};

struct LoweredCallInfo {
  uint32_t inst_idx = kNoVal;
  ObjcSwiftCallKind kind = CALL_KIND_NORMAL;
  uint8_t is_super = 0u;
  uint8_t is_super2 = 0u;
  uint8_t is_stret = 0u;
  uint8_t is_arc_op = 0u;
  uint8_t selector_resolved = 0u;
  bool initial_selector = false;
  uint8_t msg_arg_count = 0u;
  uint8_t expected_arg_count = 0u;
  uint16_t selector_len = 0u;
  uint32_t receiver_val = kNoVal;
  uint32_t selector_val = kNoVal;
  uint32_t msg_args[kMaxObjcMsgArgs];
  char selector[kObjcSelectorCap];
};

struct SwiftAbiSummary {
  bool is_swift_abi = false;
  bool uses_swift_self = false;   // x20
  bool uses_swift_error = false;  // x21
  bool uses_swift_async = false;  // x22
  uint32_t swift_self_inst = kNoVal;
  uint32_t swift_error_inst = kNoVal;
  uint32_t swift_async_inst = kNoVal;
  uint32_t swift_retain_count = 0u;
  uint32_t swift_release_count = 0u;
  uint32_t objc_msgsend_count = 0u;
  uint32_t objc_arc_count = 0u;
};

struct ObjcSwiftConfig {
  bool force_swift_abi = false;
  const char* func_name = nullptr;
  uint32_t func_name_len = 0u;
  const SsaCallRegSnapshot* call_snaps = nullptr;
  uint32_t call_snap_count = 0u;
};

// Returns true if `name[0..len)` has a Swift mangled prefix ($s, _$s, $S, _$S, _T0, _TF).
bool is_swift_mangled_name(const char* name, uint32_t len);

// A validated -[Class selector] or +[Class selector] display name.
hex::StringView objc_method_selector(hex::StringView name);

// Empty unless a direct or imported objc_msgSend stub has a printable selector.
hex::StringView objc_msgsend_stub_selector(hex::StringView name);

// Classifies an ObjC or Swift runtime symbol name (e.g. `_objc_msgSend`, `_objc_msgSendSuper2`,
// `_objc_msgSend$initWithFrame:`, `_swift_retain`, `_swift_release`).
// If `kind == CALL_KIND_OBJC_MSG_SEND_STUB`, writes the embedded selector into `out_stub_sel`.
ObjcSwiftCallKind classify_objc_swift_symbol(
    const char* name,
    uint32_t name_len,
    bool* out_is_super2,
    bool* out_is_stret,
    char* out_stub_sel,
    uint32_t out_stub_sel_cap,
    uint16_t* out_stub_sel_len);

// Runs ObjC selector resolution / call lowering and Swift ABI (x20/x21/x22 + ARC) recognition
// directly on the IR. Promotes live Swift ABI OP_CALLEE_SAVED regs (x20/x21/x22) to OP_PARAM.
// `call_args` is optional (used when OP_CALL has `phi_cnt > 0` referencing extra args).
void lower_objc_swift_ir(
    IrInst* insts,
    uint32_t inst_count,
    const PhiArg* call_args,
    uint32_t call_arg_count,
    const IrNameTable* name_table,
    const hex::decompiler::UserDecompileContext* user_ctx,
    const TilSymbolTable* til_syms,
    const ObjcSelectorTable* sel_table,
    const ObjcSwiftConfig* config,
    LoweredCallInfo* out_calls,
    uint32_t out_call_cap,
    uint32_t* out_call_count,
    SwiftAbiSummary* out_summary);

// Formats a lowered ObjC message send call into either Objective-C bracket syntax
// (`[obj sel:arg0 bar:arg1]` / `[super init]`) or C call syntax
// (`objc_msgSend(obj, "sel:bar:", arg0, arg1)` / `objc_msgSendSuper2(...)`).
// Returns number of bytes written (excluding NUL terminator).
uint32_t format_lowered_objc_call(
    const LoweredCallInfo& info,
    const IrNameTable* name_table,
    bool objc_c_syntax,
    char* out_buf,
    uint32_t out_cap,
    const hex::StringView* operand_text = nullptr);

}  // namespace hex::decompiler::ir
