#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "decompiler/ir/ir_ctype_bridge.hpp"
#include "decompiler/ir/ir_call_abi.hpp"

using namespace hex::decompiler::ir;

namespace {

static uint32_t g_checks = 0u;

#define CHECK(cond)                                                              \
  do {                                                                           \
    ++g_checks;                                                                  \
    if (!(cond)) {                                                               \
      std::fprintf(stderr, "[FAIL] %s:%d: %s\n", __FILE__, __LINE__, #cond);     \
      std::exit(1);                                                              \
    }                                                                            \
  } while (0)

static void test_unknown_and_unsupported_widths() {
  uint8_t buf[4096];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder builder(&arena);

  IrType unk = IrType::unknown();
  unk.is_const = 1u;  // UNKNOWN must remain unknown without constness.
  const CType c_unk = ctype_from_ir_type(builder, unk);
  CHECK(!c_unk.is_known());
  CHECK(c_unk.kind == CTYPE_UNKNOWN);
  CHECK(c_unk.is_const == 0u);

  // HEX-649: 128-bit integer widths map natively to CType::i(128) / CType::u(128)
  {
    const CType i128 = ctype_from_ir_type(builder, IrType::int_n(128u));
    CHECK(i128.is_known() && i128.kind == CTYPE_INT && i128.width_bits == 128u);
    const CType u128 = ctype_from_ir_type(builder, IrType::uint_n(128u));
    CHECK(u128.is_known() && u128.kind == CTYPE_UINT && u128.width_bits == 128u);
  }
  // Unsupported integer widths
  CHECK(!ctype_from_ir_type(builder, IrType::int_n(24u)).is_known());

  IrType zero_int = {};
  zero_int.kind = TypeKind::INT_N;
  zero_int.bit_width = 0u;
  CHECK(!ctype_from_ir_type(builder, zero_int).is_known());

  // Unsupported float widths
  CHECK(!ctype_from_ir_type(builder, IrType::float32(16u)).is_known());

  IrType ldbl = IrType::float64();
  ldbl.bit_width = 128u;
  const CType c_ldbl = ctype_from_ir_type(builder, ldbl);
  CHECK(c_ldbl.is_known() && c_ldbl.kind == CTYPE_CUSTOM && c_ldbl.width_bits == 128u);
  CHECK(c_ldbl.custom_name == hex::StringView("long double", 11u));

  IrType bad_dbl = IrType::float64();
  bad_dbl.bit_width = 256u;
  CHECK(!ctype_from_ir_type(builder, bad_dbl).is_known());

  // VEC 128/64 -> u(128)/custom("hex_vec64_t", 64), unsupported width -> unknown
  const CType v128 = ctype_from_ir_type(builder, IrType::vec(128u));
  CHECK(v128.is_known() && v128.kind == CTYPE_CUSTOM && v128.width_bits == 128u);
  CHECK(v128.custom_name == hex::StringView("hex_vec128_t", 12u));
  const CType v64 = ctype_from_ir_type(builder, IrType::vec(64u));
  CHECK(v64.is_known() && v64.kind == CTYPE_CUSTOM && v64.width_bits == 64u);
  CHECK(v64.custom_name == hex::StringView("hex_vec64_t", 11u));
  CHECK(!ctype_from_ir_type(builder, IrType::vec(256u)).is_known());
}

static void test_integers_and_floats() {
  uint8_t buf[4096];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder builder(&arena);

  const uint16_t widths[4] = {8u, 16u, 32u, 64u};
  for (uint32_t k = 0u; k < 4u; ++k) {
    const uint16_t w = widths[k];
    const CType ci = ctype_from_ir_type(builder, IrType::int_n(w));
    CHECK(ci.kind == CTYPE_INT);
    CHECK(ci.width_bits == w);
    CHECK(ci.ptr_depth == 0u);
    CHECK(ci.is_const == 0u);

    const CType cu = ctype_from_ir_type(builder, IrType::uint_n(w));
    CHECK(cu.kind == CTYPE_UINT);
    CHECK(cu.width_bits == w);
    CHECK(cu.ptr_depth == 0u);
    CHECK(cu.is_const == 0u);
  }

  const CType cf = ctype_from_ir_type(builder, IrType::float32(32u));
  CHECK(cf.kind == CTYPE_FLOAT);
  CHECK(cf.width_bits == 32u);

  const CType cd = ctype_from_ir_type(builder, IrType::float64());
  CHECK(cd.kind == CTYPE_FLOAT);
  CHECK(cd.width_bits == 64u);
}

static void test_pointers_and_arena_cloning() {
  uint8_t buf[4096];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder builder(&arena);

  // Unnamed pointer -> void *
  const CType vp1 = ctype_from_ir_type(builder, IrType::ptr(1u));
  CHECK(vp1.kind == CTYPE_VOID);
  CHECK(vp1.ptr_depth == 1u);

  // Unnamed double pointer -> void **
  const CType vp2 = ctype_from_ir_type(builder, IrType::ptr(2u));
  CHECK(vp2.kind == CTYPE_VOID);
  CHECK(vp2.ptr_depth == 2u);

  // Primitive scalar named pointer -> canonical CType with exact width_bits (enables array indexing & deref elision)
  const CType ci32p = ctype_from_ir_type(builder, IrType::ptr(1u, "int32_t", 7u));
  CHECK(ci32p.kind == CTYPE_INT);
  CHECK(ci32p.width_bits == 32u);
  CHECK(ci32p.ptr_depth == 1u);

  const CType cu32p = ctype_from_ir_type(builder, IrType::ptr(1u, "uint32_t", 8u));
  CHECK(cu32p.kind == CTYPE_UINT && cu32p.width_bits == 32u && cu32p.ptr_depth == 1u);

  const CType cf64p = ctype_from_ir_type(builder, IrType::ptr(1u, "double", 6u));
  CHECK(cf64p.kind == CTYPE_FLOAT && cf64p.width_bits == 64u && cf64p.ptr_depth == 1u);

  // Preserve TIL identity when no spelling is supplied, and normalize
  // pointer qualifiers before applying the name fallback.
  const CType tidp = ctype_from_ir_type(builder, IrType::ptr(1u, "", 0u, TIL_TYPE_I32));
  CHECK(tidp.kind == CTYPE_INT && tidp.width_bits == 32u && tidp.ptr_depth == 1u);
  const CType qualified = ctype_from_ir_type(builder, IrType::ptr(1u, "uint32_t const *", 16u));
  CHECK(qualified.kind == CTYPE_UINT && qualified.width_bits == 32u && qualified.ptr_depth == 1u);
  const CType spelled = ctype_from_ir_type(builder, IrType::ptr(1u, "long long", 9u, TIL_TYPE_I64));
  CHECK(spelled.kind == CTYPE_CUSTOM && spelled.width_bits == 64u && spelled.ptr_depth == 1u);
  CHECK(spelled.custom_name == hex::StringView("long long", 9u));

  // Non-primitive named pointer -> custom("CustomObj") with ptr_depth == 1, cloned into arena
  IrType objp = IrType::ptr(1u, "CustomObj", 9u);
  const CType cobjp = ctype_from_ir_type(builder, objp);
  std::memset(objp.name, 'X', sizeof(objp.name));  // Mutate original to verify arena copy.
  CHECK(cobjp.kind == CTYPE_CUSTOM);
  CHECK(cobjp.ptr_depth == 1u);
  CHECK(cobjp.custom_name == hex::StringView("CustomObj", 9u));

  // B6-007: the IR flag describes the base type. A top-level pointer
  // qualifier does not make the character read-only.
  const CType ch = ctype_from_ir_type(builder, parse_c_type("char *"));
  CHECK(ch.kind == CTYPE_CUSTOM && ch.ptr_depth == 1u && ch.width_bits == 8u);
  CHECK(ch.custom_name == hex::StringView("char") && ch.is_const == 0u);
  CHECK(ctype_from_ir_type(builder, parse_c_type("char const *")).is_const == 1u);
  CHECK(ctype_from_ir_type(builder, parse_c_type("char * const")).is_const == 0u);

  // Multi-level named pointer + const
  const IrType sp3 = IrType::ptr(3u, "MyStruct", 8u, TIL_TYPE_UNKNOWN, 1u);
  const CType csp3 = ctype_from_ir_type(builder, sp3);
  CHECK(csp3.kind == CTYPE_CUSTOM);
  CHECK(csp3.ptr_depth == 3u);
  CHECK(csp3.is_const == 1u);
  CHECK(csp3.custom_name == hex::StringView("MyStruct", 8u));
}

// PR #9993: builtin identities are authoritative even when their display
// spelling is absent or is a project alias. Unregistered names retain their
// spelling after the trailing pointer qualifiers have been removed.
static void test_pointer_display_names() {
  uint8_t buf[4096];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder builder(&arena);

  struct Builtin { TilTypeId tid; CTypeKind kind; uint16_t bits; };
  constexpr Builtin builtins[] = {
      {TIL_TYPE_VOID, CTYPE_VOID, 0u}, {TIL_TYPE_BOOL, CTYPE_BOOL, 8u},
      {TIL_TYPE_I8, CTYPE_INT, 8u}, {TIL_TYPE_U8, CTYPE_UINT, 8u},
      {TIL_TYPE_I16, CTYPE_INT, 16u}, {TIL_TYPE_U16, CTYPE_UINT, 16u},
      {TIL_TYPE_I32, CTYPE_INT, 32u}, {TIL_TYPE_U32, CTYPE_UINT, 32u},
      {TIL_TYPE_I64, CTYPE_INT, 64u}, {TIL_TYPE_U64, CTYPE_UINT, 64u},
      {TIL_TYPE_I128, CTYPE_INT, 128u}, {TIL_TYPE_U128, CTYPE_UINT, 128u},
      {TIL_TYPE_F32, CTYPE_FLOAT, 32u}, {TIL_TYPE_F64, CTYPE_FLOAT, 64u},
  };
  const char* spellings[] = {"", "ProjectScalar const **"};
  for (const auto& b : builtins) {
    for (const char* name : spellings) {
      const auto type = IrType::ptr(2u, name, static_cast<uint32_t>(std::strlen(name)), b.tid, 1u);
      const CType c = ctype_from_ir_type(builder, type);
      CHECK(c.kind == b.kind && c.width_bits == b.bits);
      CHECK(c.ptr_depth == 2u && c.is_const == 1u && c.custom_name.empty());
    }
  }

  struct Named { const char* spelling; const char* expected; };
  const Named custom[] = {
      {"Widget const * volatile *restrict", "Widget"},
      {"Widget\tvolatile\r*\nconst *", "Widget"},
      {"Eigenconst **", "Eigenconst"},
      {"Myvolatile **", "Myvolatile"},
      {"Norestrict **", "Norestrict"},
  };
  for (const auto& entry : custom) {
    auto type = IrType::ptr(2u, entry.spelling, static_cast<uint32_t>(std::strlen(entry.spelling)));
    const CType c = ctype_from_ir_type(builder, type);
    std::memset(type.name, 'X', sizeof(type.name));
    CHECK(c.kind == CTYPE_CUSTOM && c.ptr_depth == 2u && c.is_const == 0u);
    CHECK(c.custom_name == hex::StringView(entry.expected));
  }
}

static void test_func_struct_offset_and_const() {
  uint8_t buf[4096];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  CAstBuilder builder(&arena);

  // FUNC -> void *
  const CType ft = ctype_from_ir_type(builder, IrType::func("callback", 8u));
  CHECK(ft.kind == CTYPE_VOID);
  CHECK(ft.ptr_depth == 1u);

  // STRUCT_OFFSET at non-zero offset -> typed pointer (never integerized)
  const CType so32 = ctype_from_ir_type(
      builder, IrType::struct_offset_type("Node", 4u, 8, 32u));
  CHECK(so32.kind == CTYPE_UINT);
  CHECK(so32.width_bits == 32u);
  CHECK(so32.ptr_depth == 1u);

  const CType so64 = ctype_from_ir_type(
      builder, IrType::struct_offset_type("Node", 4u, 16, 64u));
  CHECK(so64.kind == CTYPE_UINT);
  CHECK(so64.width_bits == 64u);
  CHECK(so64.ptr_depth == 1u);

  // STRUCT_OFFSET at offset 0 with struct name -> struct pointer even if bit_width == 0
  const CType so0 = ctype_from_ir_type(
      builder, IrType::struct_offset_type("Node", 4u, 0, 0u));
  CHECK(so0.kind == CTYPE_CUSTOM);
  CHECK(so0.ptr_depth == 1u);
  CHECK(so0.custom_name == hex::StringView("Node", 4u));

  // STRUCT_OFFSET at non-zero offset with bit_width == 0 -> void *, unsupported width -> unknown
  const CType so_off0 = ctype_from_ir_type(
      builder, IrType::struct_offset_type("Node", 4u, 12, 0u));
  CHECK(so_off0.kind == CTYPE_VOID);
  CHECK(so_off0.ptr_depth == 1u);

  const CType so128 = ctype_from_ir_type(
      builder, IrType::struct_offset_type("Node", 4u, 8, 128u));
  CHECK(!so128.is_known());

  // is_const preserved on scalar
  IrType ci = IrType::int_n(32u);
  ci.is_const = 1u;
  const CType c_ci = ctype_from_ir_type(builder, ci);
  CHECK(c_ci.kind == CTYPE_INT);
  CHECK(c_ci.width_bits == 32u);
  CHECK(c_ci.is_const == 1u);
}


static void test_call_abi_metadata_fields() {
  hex::abi::MemberDesc m_hfa[3] = {
      {"float", 32u, 4u, 0u, 4u, nullptr, 0u, 1u, 0u},
      {"float", 32u, 4u, 4u, 4u, nullptr, 0u, 1u, 0u},
      {"float", 32u, 4u, 8u, 4u, nullptr, 0u, 1u, 0u},
  };
  hex::abi::TypeDesc args[2]{};
  args[0].type_name = "struct Vec3f";
  args[0].is_hfa = hex::abi::TriBool::TRUE_VAL;
  args[0].bits = 96u;
  args[0].bytes = 12u;
  args[0].element_bits = 32u;
  args[0].has_layout = true;
  args[0].members = m_hfa;
  args[0].member_count = 3u;

  args[1].type_name = "__int128";
  args[1].bits = 128u;
  args[1].bytes = 16u;
  args[1].is_signed = hex::abi::TriBool::TRUE_VAL;

  hex::abi::CallPrototype proto{};
  proto.has_args = true;
  proto.arg_count = 2u;
  proto.fixed_param_count = 2;
  proto.args = args;
  proto.has_return = true;
  proto.ret = args[0];

  hex::decomp::ir::IrCallSiteMaterialization mat{};
  hex::decomp::ir::materialize_call_abi(
      hex::abi::Arm64AbiVariant::AAPCS64, 0x1000ULL, proto, mat);
  CHECK(mat.arg_count == 2u);
  CHECK(mat.args[0].is_hfa && !mat.args[0].is_hva && mat.args[0].is_aggregate && mat.args[0].is_fp);
  CHECK(mat.args[0].elem_count == 3u && mat.args[0].elem_bits == 32u);
  CHECK(!mat.args[1].is_hfa && !mat.args[1].is_fp && mat.args[1].is_signed);
  CHECK(mat.ret.is_hfa && mat.ret.is_aggregate && mat.ret.is_fp);
  CHECK(mat.ret.elem_count == 3u && mat.ret.elem_bits == 32u);
}

}  // namespace

int main() {
  test_unknown_and_unsupported_widths();
  test_integers_and_floats();
  test_pointers_and_arena_cloning();
  test_pointer_display_names();
  test_func_struct_offset_and_const();
  test_call_abi_metadata_fields();

  std::printf("[PASS] test_ir_ctype_bridge_native (%u checks)\n", g_checks);
  return 0;
}
