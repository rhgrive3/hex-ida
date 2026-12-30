#pragma once

#include <stddef.h>
#include <stdint.h>

#include "decompiler/ir/ir_core.hpp"
#include "hex_abi.hpp"

namespace hex::decompiler::ir {

// Subop tags for OP_MUL when representing ARM64 high-half multiply (UMULH / SMULH).
static constexpr uint8_t kMulSubopNormal = 0u;
static constexpr uint8_t kMulSubopUmulh = 1u;
static constexpr uint8_t kMulSubopSmulh = 2u;

// -----------------------------------------------------------------------------
// 1. NZCV Flag -> Structured Comparison Expression Folding
// -----------------------------------------------------------------------------

enum CmpOp : uint8_t {
  CMP_NONE = 0,
  CMP_EQ,            // a == b
  CMP_NE,            // a != b
  CMP_ULT,           // (uint)a <  (uint)b   (CC/LO)
  CMP_ULE,           // (uint)a <= (uint)b   (LS)
  CMP_UGT,           // (uint)a >  (uint)b   (HI)
  CMP_UGE,           // (uint)a >= (uint)b   (CS/HS)
  CMP_SLT,           // (int)a  <  (int)b    (LT)
  CMP_SLE,           // (int)a  <= (int)b    (LE)
  CMP_SGT,           // (int)a  >  (int)b    (GT)
  CMP_SGE,           // (int)a  >= (int)b    (GE)
  CMP_TST_EQ_ZERO,   // (a & b) == 0
  CMP_TST_NE_ZERO,   // (a & b) != 0
  CMP_TST_LT_ZERO,   // (int)(a & b) < 0
  CMP_TST_GE_ZERO,   // (int)(a & b) >= 0
  CMP_TST_GT_ZERO,   // (int)(a & b) > 0
  CMP_TST_LE_ZERO,   // (int)(a & b) <= 0
  CMP_ADD_EQ_ZERO,   // (a + b) == 0
  CMP_ADD_NE_ZERO,   // (a + b) != 0
  CMP_ADD_CARRY,     // (uint)(a + b) < (uint)a
  CMP_ADD_NOCARRY,   // (uint)(a + b) >= (uint)a
  CMP_ADD_LT_ZERO,   // (int)(a + b) < 0
  CMP_ADD_GE_ZERO,   // (int)(a + b) >= 0
  CMP_SUB_LT_ZERO,   // (int)(a - b) < 0     (MI on SUB)
  CMP_SUB_GE_ZERO,   // (int)(a - b) >= 0    (PL on SUB)
  CMP_ALWAYS_TRUE,   // constant true (AL/NV or folded)
  CMP_ALWAYS_FALSE,  // constant false (folded)
};

struct FoldedCmp {
  CmpOp op = CMP_NONE;
  uint8_t width = 64u;       // 32 or 64
  uint8_t is_signed = 0u;    // 1 if signed comparison semantics
  uint8_t is_const = 0u;     // 1 if folded to compile-time boolean
  uint8_t const_val = 0u;    // 0 or 1 when is_const == 1
  uint8_t orig_cond = 0u;    // ARM64 cond [0..15]
  uint8_t rhs_is_zero = 0u;  // 1 if rhs is implicit zero (e.g. TST sign bit or ADD rhs==0)
  uint8_t reserved = 0u;
  uint32_t flag_inst = kNoVal;
  uint32_t lhs = kNoVal;
  uint32_t rhs = kNoVal;
};

// Returns C operator token for standard relational CmpOp ("==", "!=", "<", "<=", ">", ">="),
// or nullptr for non-binary/constant ops.
const char* cmp_op_token(CmpOp op);

// Logical negation of a CmpOp (returns CMP_NONE if not invertible).
CmpOp invert_cmp_op(CmpOp op);

// Fold an NZCV flag producer (`flag_inst` = OP_FLAG_SUB / OP_FLAG_ADD / OP_FLAG_TST)
// paired with an ARM64 condition code `cond` (0x0..0xF) into a structured comparison.
bool fold_nzcv_comparison(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t flag_inst,
    uint8_t cond,
    FoldedCmp* out);

// -----------------------------------------------------------------------------
// 2. Pointer Arithmetic -> Array Index / Struct Field Offset Recognition
// -----------------------------------------------------------------------------

enum PtrExprKind : uint8_t {
  PTR_EXPR_UNKNOWN = 0,
  PTR_EXPR_DIRECT,              // base
  PTR_EXPR_STRUCT_FIELD,        // base + const_off
  PTR_EXPR_ARRAY_INDEX,         // base + idx * scale
  PTR_EXPR_ARRAY_STRUCT_FIELD,  // base + idx * scale + const_off
};

struct PtrAccessInfo {
  PtrExprKind kind = PTR_EXPR_UNKNOWN;
  uint8_t elem_bytes = 0u;
  uint8_t index_signed = 0u;
  uint8_t index_unwrapped = 0u;  // index_val no longer includes SEXT/ZEXT
  uint32_t base_val = kNoVal;
  uint32_t index_val = kNoVal;
  uint64_t scale = 0ULL;
  int64_t field_offset = 0LL;
};

// Analyze an IR address expression (`addr_val`) to recover array indexing
// (`base + idx * scale`) and/or struct field offsets (`base + const_off`).
bool analyze_pointer_expr(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t addr_val,
    uint8_t access_bytes,
    PtrAccessInfo* out);

// -----------------------------------------------------------------------------
// 3. Magic-Constant Multiplication+Shift Division / Modulo Recovery
// -----------------------------------------------------------------------------

struct MagicDivMatch {
  uint8_t matched = 0u;
  uint8_t is_signed = 0u;
  uint8_t is_modulo = 0u;
  uint8_t width = 0u;           // 32 or 64
  uint32_t dividend = kNoVal;
  uint64_t divisor = 0ULL;      // positive divisor C (C >= 2)
  uint32_t quotient_inst = kNoVal;  // for modulo: the recovered quotient SSA value
};

// Match a magic-constant multiply+shift (or signed power-of-2 bias shift) division
// or remainder `x - (x / C) * C` rooted at `inst_idx`.
bool match_magic_div_mod(
    const IrInst* insts,
    uint32_t inst_count,
    uint32_t inst_idx,
    MagicDivMatch* out);

// -----------------------------------------------------------------------------
// 4. MBA Algebraic Simplification Bridge (delegating to mba_simplifier.cpp)
// -----------------------------------------------------------------------------

// Instruction ids [first, end) that contain every instruction of one block.
struct IrBlockIdRange {
  uint32_t first = 0u;
  uint32_t end = 0u;
};

// Attempt to simplify an arithmetic/bitwise IR sub-DAG rooted at `root_idx` using
// the 3-layer equivalence-proved linear MBA simplifier (`hex_mba_simplify`).
// If simplified and strictly cheaper, appends new IR nodes (within `inst_cap`)
// and rewrites `insts[root_idx]` (or marks copy/replacement) and returns true.
// `block_ids` (indexed by block, optional) only bounds the searches for a free
// slot or an equal constant. The result is the same with or without it.
bool try_simplify_ir_mba(
    IrInst* insts,
    uint32_t* io_inst_count,
    uint32_t inst_cap,
    uint32_t root_idx,
    uint32_t* out_new_root,
    const IrBlockIdRange* block_ids = nullptr);

// -----------------------------------------------------------------------------
// 5. Unified IR Expression Simplification Pass
// -----------------------------------------------------------------------------

struct ExprSimplifyStats {
  uint32_t algebraic_folds = 0u;
  uint32_t const_folds = 0u;
  uint32_t nzcv_folds = 0u;
  uint32_t magic_div_recoveries = 0u;
  uint32_t magic_mod_recoveries = 0u;
  uint32_t ptr_array_matches = 0u;
  uint32_t ptr_field_matches = 0u;
  uint32_t mba_simplifications = 0u;
};

struct ExprSimplifyConfig {
  bool enable_algebraic = true;
  bool enable_nzcv_fold = true;
  bool enable_magic_div = true;
  bool enable_ptr_analysis = true;
  bool enable_mba = true;
  uint32_t max_iterations = 4u;
};

// Side-table outputs populated by `simplify_ir_expressions` (all optional / nullable).
template <typename T>
struct SparseInstMap {
  static constexpr uint32_t kChunkShift = 6u;
  static constexpr uint32_t kChunkSize = 1u << kChunkShift;

  uint32_t* idx = nullptr;
  T** chunks = nullptr;
  uint32_t count = 0u;
  uint32_t cap = 0u;
  uint32_t chunk_cap = 0u;

  bool init(hex::Arena& arena, uint32_t inst_cap) {
    idx = nullptr;
    chunks = nullptr;
    count = 0u;
    cap = 0u;
    chunk_cap = 0u;
    const uint32_t n = inst_cap > 0u ? inst_cap : 1u;
    const uint32_t cc = (n + kChunkSize - 1u) / kChunkSize + 1u;
    idx = arena.alloc<uint32_t>(n);
    chunks = arena.alloc<T*>(cc);
    T* c0 = arena.alloc<T>(kChunkSize);
    if (!idx || !chunks || !c0) return false;
    for (uint32_t i = 0u; i < n; ++i) idx[i] = 0u;
    for (uint32_t i = 0u; i < cc; ++i) chunks[i] = nullptr;
    for (uint32_t i = 0u; i < kChunkSize; ++i) c0[i] = T{};
    chunks[0] = c0;
    count = 1u;
    cap = n;
    chunk_cap = cc;
    return true;
  }

  bool set(hex::Arena& arena, uint32_t i, const T& val, bool* out_oom = nullptr) {
    if (!idx || i >= cap) return true;
    uint32_t id = idx[i];
    if (id == 0u) {
      id = count;
      const uint32_t ci = id >> kChunkShift;
      if (ci >= chunk_cap) return false;
      if (!chunks[ci]) {
        T* c = arena.alloc<T>(kChunkSize);
        if (!c) { if (out_oom) *out_oom = true; return false; }
        for (uint32_t k = 0u; k < kChunkSize; ++k) c[k] = T{};
        chunks[ci] = c;
      }
      ++count;
      idx[i] = id;
    }
    chunks[id >> kChunkShift][id & (kChunkSize - 1u)] = val;
    return true;
  }

  const T& get(uint32_t i) const {
    const uint32_t id = (idx && i < cap) ? idx[i] : 0u;
    return chunks[id >> kChunkShift][id & (kChunkSize - 1u)];
  }
};

struct ExprSimplifyOutputs {
  // Per-block folded terminator comparison (size >= block_count when non-null).
  FoldedCmp* block_cmps = nullptr;
  uint32_t block_cmp_cap = 0u;

  // Per-instruction folded comparison (for OP_SELECT; size >= inst_cap when non-null).
  FoldedCmp* select_cmps = nullptr;
  uint32_t select_cmp_cap = 0u;

  // Per-instruction pointer access analysis (for OP_MEM_LOAD / OP_MEM_STORE / OP_LOAD).
  PtrAccessInfo* ptr_accesses = nullptr;
  uint32_t ptr_access_cap = 0u;

  // Per-instruction recovered magic div/mod metadata (including modulo `x % C`).
  MagicDivMatch* magic_divs = nullptr;
  uint32_t magic_div_cap = 0u;

  // Optional sparse storage (used when dense arrays are null).
  hex::Arena* sparse_arena = nullptr;
  SparseInstMap<FoldedCmp>* select_cmps_sparse = nullptr;
  SparseInstMap<PtrAccessInfo>* ptr_accesses_sparse = nullptr;
  SparseInstMap<MagicDivMatch>* magic_divs_sparse = nullptr;
  bool sparse_oom = false;
  // Optional exact discarded successors; caller initializes entries to -1.
  int32_t* pruned_conditional_targets = nullptr;
  uint32_t pruned_conditional_cap = 0u;
};

// Runs the complete freestanding IR expression simplification pipeline:
//   - Constant & algebraic identity folding
//   - Linear MBA simplification via `hex_mba_simplify`
//   - Magic-constant division & modulo recovery (rewriting quotients to OP_UDIV/OP_SDIV)
//   - NZCV flag -> comparison folding for OP_SELECT and BlockTerm (TERM_COND_FLAG)
//   - Pointer arithmetic -> array index / struct field analysis for memory ops
// Deterministic across repeated runs; zero heap allocations.
void simplify_ir_expressions(
    IrInst* insts,
    uint32_t* io_inst_count,
    uint32_t inst_cap,
    BlockTerm* block_terms,
    uint32_t block_count,
    const ExprSimplifyConfig* config,
    ExprSimplifyOutputs* outputs,
    ExprSimplifyStats* out_stats);

}  // namespace hex::decompiler::ir
