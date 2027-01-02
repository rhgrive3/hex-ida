#pragma once

#include <stddef.h>
#include <stdint.h>

#include <hex_core/hex_core.hpp>

#include "decompiler/c_emitter.hpp"
#include "decompiler/ir/c_ast.hpp"

namespace hex::decompiler { struct UserDecompileContext; }

namespace hex::decompiler::ir {

// #10016 (1512), test_guarded_gp_tags. Indexed by the ABI table's site
// number rather than the printer's branch emission order.
struct JoinedGpTags {
  uint64_t literals[2]{};
  uint64_t masks[8]{};
  uint8_t or_mask = 0u;
};

struct GuardedContinuation {
  uint64_t targets[12]{};
  uint64_t transfer = 0u, failure = 0u, fallthrough = 0u;
  uint32_t calls = 0u, blocks = 0u;
  bool prepare[13]{}, marker[12]{};
};

struct CPrinterOptions {
  uint32_t indent_spaces = 2u;
  uint32_t max_text_bytes = 256u * 1024u;
  uint32_t max_linemap_entries = 4096u;
  bool emit_function_header = true;
  bool emit_decls_at_top = true;
  bool elide_redundant_casts = true;
  bool minimal_parens = true;
  bool emit_stdint_header = false;
  // Declare each referenced fallback global `unk_<hex>` (a variable that is
  // neither a parameter nor a local) as `extern unsigned char unk_<hex>[];`
  // before the function, sorted by address. The array only names the bytes at
  // that address; every use the backend prints stays valid C.
  bool emit_unk_extern_decls = false;
  bool emit_g_extern_decls = false;
  // false: preserve display output without inserting unproven int->ptr casts;
  // true: fail closed (declaration_conflict) on unproven signed narrow int->ptr assignments.
  bool strict_int_to_ptr = false;
  bool compact_zero_tests = false;
  bool group_scalar_locals = false;
  bool display_forwarded_tail_inputs = false;
  // Ordered scalar FP operations. Only ambiguous_return enables the two standalone views.
  uint8_t reduction_display_width = 0u;
  const UserDecompileContext* objc_slots = nullptr;
  bool ambiguous_return = false;
  bool forward_stack_receiver = false;  // Materialize X20 at the original SP.
  bool forward_joined_result = false;  // Restore the last BL result after C cleanup.
  bool forward_joined_result_keep_x0 = false;  // Keep C-returned X0; restore only X1/Q0..Q3.
  bool forward_opaque_result = false;  // Return directly from the machine call.
  bool forward_joined_result_keep_s0 = false;  // Preserve X0:X1 and Q1..Q3 alongside S0.
  uint16_t joined_s_pair_offset = 0u;  // Proven final LDP S0,S1 from the shared frame.
  uint16_t restore_entry_x1_site = 0u;  // 1-based site with a proven MOV X1,Xsaved.
  bool joined_tagged_x0 = false;  // Bounded byte-string comparisons use unaligned loads.
  uint8_t joined_d_count = 0u;  // Saved D0..D3 prefix alongside the final GP pair.
  const JoinedGpTags* joined_gp_tags = nullptr;
  uint16_t dispatch_bytes = 0u;
  bool dispatch_fp = false;
  bool dispatch_x9_on_equal = false;
  const GuardedContinuation* guarded = nullptr;
};

struct CPrintResult {
  const char* text = nullptr;
  uint32_t text_len = 0u;
  const HexLineMapEntry* linemap = nullptr;
  uint32_t linemap_count = 0u;
  uint32_t line_count = 0u;
  bool ok = false;
  bool truncated = false;
  // Conflicting direct-call evidence cannot safely use a generic cast target
  // declaration (e.g. an FP result would be read from the GP bank).
  bool declaration_conflict = false;
  // Diagnostic: variable type lookups used the per-function hash index
  // (O(1) per lookup) instead of a linear scan of the declarations.
  bool decl_index_ready = false;
};

// Prints a complete CFuncAst (header + aggregated top declarations + 2-space indented body)
// and directly generates HexLineMapEntry[] from AST source_addr without post-hoc line counting.
// `work_arena`, when given and distinct from `arena`, holds transient lookup
// tables (the declaration index) so they never consume the output budget.
// Everything allocated there is released before returning; the result never
// points into it.
CPrintResult print_c_function(hex::Arena& arena,
                              const CFuncAst& func,
                              const CPrinterOptions& opts = {},
                              hex::Arena* work_arena = nullptr);

// Prints a standalone CStmt (useful for unit tests and partial AST rendering).
CPrintResult print_c_stmt(hex::Arena& arena,
                          const CStmt* stmt,
                          const CPrinterOptions& opts = {});

// Prints a standalone CExpr (useful for expression precedence and cast elision tests).
CPrintResult print_c_expr(hex::Arena& arena,
                          const CExpr* expr,
                          const CPrinterOptions& opts = {});

}  // namespace hex::decompiler::ir
