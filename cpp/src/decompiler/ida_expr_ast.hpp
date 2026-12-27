#ifndef HEX_IDA_EXPR_AST_HPP
#define HEX_IDA_EXPR_AST_HPP

#include <stdint.h>
#include "hex_ida_expr.hpp"
#include "decomp_arena.hpp"
#include "known_call_sigs_table.hpp"

namespace hex_expr {

using namespace hex_decomp;

static constexpr uint32_t kNoNode = 0xFFFFFFFFu;
static constexpr uint32_t kMaxDepth = 128u;

// ----------------------------------------------------------------------------
// Type representation (1:1 with JS { k, w, s, to, name })
// ----------------------------------------------------------------------------
enum TypeKind : uint8_t {
  TK_UNKNOWN = 0,
  TK_INT     = 1,
  TK_FLOAT   = 2,
  TK_PTR     = 3,
  TK_OTHER   = 4,
};

struct Type {
  TypeKind k = TK_UNKNOWN;
  uint8_t  w = 0;       // 8, 16, 32, 64, 128
  bool     s = false;   // signed
  Str      str = {nullptr, 0}; // `to` for TK_PTR, `name` for TK_OTHER
};

static constexpr Type kUnknown = {TK_UNKNOWN, 0, false, {nullptr, 0}};
static constexpr Type kI8   = {TK_INT, 8,  true,  {nullptr, 0}};
static constexpr Type kU8   = {TK_INT, 8,  false, {nullptr, 0}};
static constexpr Type kI16  = {TK_INT, 16, true,  {nullptr, 0}};
static constexpr Type kU16  = {TK_INT, 16, false, {nullptr, 0}};
static constexpr Type kI32  = {TK_INT, 32, true,  {nullptr, 0}};
static constexpr Type kU32  = {TK_INT, 32, false, {nullptr, 0}};
static constexpr Type kI64  = {TK_INT, 64, true,  {nullptr, 0}};
static constexpr Type kU64  = {TK_INT, 64, false, {nullptr, 0}};
static constexpr Type kI128 = {TK_INT, 128, true,  {nullptr, 0}};
static constexpr Type kU128 = {TK_INT, 128, false, {nullptr, 0}};
static constexpr Type kF32  = {TK_FLOAT, 32, false, {nullptr, 0}};
static constexpr Type kF64  = {TK_FLOAT, 64, false, {nullptr, 0}};

static inline Type make_int(uint8_t w, bool s) { return {TK_INT, w, s, {nullptr, 0}}; }
static inline Type make_ptr(Str to) { return {TK_PTR, 0, false, to}; }
static inline Type make_ptr_c(const char* to) { return {TK_PTR, 0, false, str_c(to)}; }
static inline Type make_other(Str name) { return {TK_OTHER, 0, false, name}; }
static inline bool is_int(const Type& t) { return t.k == TK_INT; }
static inline Type promote(const Type& t) { return (is_int(t) && t.w < 32u) ? kI32 : t; }

// ----------------------------------------------------------------------------
// AST Node representation (flat arena-allocated POD)
// ----------------------------------------------------------------------------
enum NodeKind : uint8_t {
  NK_NUM = 0,
  NK_FNUM,
  NK_STR,
  NK_ID,
  NK_SIZEOF,
  NK_CAST,
  NK_UN,
  NK_POST,
  NK_CALL,
  NK_IDX,
  NK_MEM,
  NK_BIN,
  NK_TERN,
  NK_ASG,
};

struct NumVal {
  Str      raw = {nullptr, 0};
  Str      suf = {nullptr, 0};
  uint64_t val = 0ULL;
  bool     overflow_u64 = false;
  bool     valid = false;
};

struct ExprNode {
  static constexpr uint8_t kVolatileId = 1u; // NK_ID only
  NodeKind kind = NK_NUM;
  uint8_t  flags = 0;
  uint16_t pad = 0;
  Str      text = {nullptr, 0}; // num/fnum/str text, id/sizeof/mem name, cast type, or op string
  uint32_t a = kNoNode;         // e / l / f / c
  uint32_t b = kNoNode;         // r / i / args_off / tern.a
  uint32_t c = kNoNode;         // args_len / tern.b
};

enum StmtKind : uint8_t {
  SK_OPAQUE = 0,
  SK_NONE,
  SK_EXPR,
  SK_RETURN,
  SK_IF,
  SK_WHILE,
  SK_DOWHILE,
  SK_SWITCH,
  SK_FOR,
  SK_CASE_EXPR,
  SK_CASE_RETURN,
  SK_DECL,
};

struct Stmt {
  StmtKind kind = SK_OPAQUE;
  Str      head = {nullptr, 0}; // "if", "} else if", or "case X:" / "default:"
  Str      decl_name = {nullptr, 0};
  uint32_t e = kNoNode;         // main expr or for.init
  uint32_t b = kNoNode;         // for.cond
  uint32_t c = kNoNode;         // for.step
};

// Static lookup helpers implemented in ida_expr_ast.cpp
bool is_type_token(Str s);
bool is_void_ptr_call(Str s);
bool is_char_ptr_call(Str s);
bool is_varargs_call(Str s);
bool is_printf_varargs_call(Str s);
bool is_zero_eq_int_call(Str s);
bool is_known_int_ret_call(Str s);
bool is_neon_vec_call(Str s);
bool is_atomic_builtin(Str s);
bool is_sub_call_name(Str s);
bool is_hexlit_name(Str s);
bool is_global_name(Str s);
bool is_sp_or_dunder(Str s);
bool is_zero_lit(Str s);
bool is_one_lit(Str s);
bool is_modular_bin_op(Str op);
bool is_cmp_logic_op(Str op);
bool is_uac_op(Str op);
bool is_compound_mod_op(Str op);
bool is_assign_op(Str op);

struct HelperSig {
  Type     ret;
  uint8_t  param_count;
  Type     params[4];
};
bool lookup_helper_sig(Str name, HelperSig* out);

struct FixedVariadicParam {
  uint8_t idx;
  Type    type;
};
bool lookup_fixed_variadic_param(Str name, uint32_t arg_idx, Type* out);

// Core type & literal functions
Type parse_type_arena(VolatileArena& arena, Str text);
bool same_type(VolatileArena& arena, const Type& a, const Type& b, uint32_t depth = 0);
Type arith_type(const Type& a, const Type& b);
Type literal_type_str(Str text);
NumVal parse_num_val(Str text);
bool parse_u64_lit(Str text, uint64_t* out_val, bool* out_ovf);
bool parse_f64_exact_f32(Str text); // Math.fround(Number(text)) === Number(text) && finite

// AST Arena + Parser + Printer
struct AstPool {
  VolatileArena& arena;
  AVec<ExprNode> nodes;
  AVec<uint32_t> call_args;

  explicit AstPool(VolatileArena& a) : arena(a) {}

  uint32_t add(const ExprNode& n) {
    uint32_t id = nodes.len;
    if (!nodes.push(arena, n)) return kNoNode;
    return id;
  }

  uint32_t clone_with_a(uint32_t id, uint32_t new_a) {
    if (id == kNoNode) return kNoNode;
    ExprNode n = nodes[id];
    n.a = new_a;
    return add(n);
  }

  uint32_t clone_with_ab(uint32_t id, uint32_t new_a, uint32_t new_b) {
    if (id == kNoNode) return kNoNode;
    ExprNode n = nodes[id];
    n.a = new_a;
    n.b = new_b;
    return add(n);
  }

  uint32_t make_num(Str text) {
    ExprNode n;
    n.kind = NK_NUM;
    n.text = text;
    return add(n);
  }

  uint32_t make_fnum(Str text) {
    ExprNode n;
    n.kind = NK_FNUM;
    n.text = text;
    return add(n);
  }

  uint32_t make_cast(Str type, uint32_t e) {
    ExprNode n;
    n.kind = NK_CAST;
    n.text = type;
    n.a = e;
    return add(n);
  }

  uint32_t make_un(Str op, uint32_t e) {
    ExprNode n;
    n.kind = NK_UN;
    n.text = op;
    n.a = e;
    return add(n);
  }

  uint32_t make_bin(Str op, uint32_t l, uint32_t r) {
    ExprNode n;
    n.kind = NK_BIN;
    n.text = op;
    n.a = l;
    n.b = r;
    return add(n);
  }

  uint32_t make_asg(Str op, uint32_t l, uint32_t r) {
    ExprNode n;
    n.kind = NK_ASG;
    n.text = op;
    n.a = l;
    n.b = r;
    return add(n);
  }

  uint32_t make_tern(uint32_t cond, uint32_t ta, uint32_t tb) {
    ExprNode n;
    n.kind = NK_TERN;
    n.a = cond;
    n.b = ta;
    n.c = tb;
    return add(n);
  }
};

using IsVarFn = bool (*)(void* ctx, Str name);

uint32_t parse_expr(AstPool& pool, Str text, IsVarFn is_var, void* ctx);
bool print_expr(const AstPool& pool, uint32_t id, StrBuf& out, uint32_t depth = 0);
Str print_expr_str(const AstPool& pool, uint32_t id);

bool parse_statement(AstPool& pool, Str code, IsVarFn is_var, void* ctx, Stmt* out);
bool print_statement(const AstPool& pool, const Stmt& st, StrBuf& out);

bool is_modular_node(const AstPool& pool, uint32_t id);
bool is_pure_node(const AstPool& pool, uint32_t id, uint32_t depth = 0);
bool has_id_node(const AstPool& pool, uint32_t id, Str name, uint32_t depth = 0);

} // namespace hex_expr

#endif // HEX_IDA_EXPR_AST_HPP
