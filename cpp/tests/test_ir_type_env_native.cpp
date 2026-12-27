#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "../src/analysis/til_engine.hpp"
#include "../src/decompiler/ir/ir_type_env.hpp"
#include "../src/decompiler/ir/ir_decompile.hpp"
#include "../src/decompiler/user_context.hpp"

namespace {

using hex::decompiler::UserDecompileContext;
using hex::decompiler::ir::IrType;
using hex::decompiler::ir::NameTable;
using hex::decompiler::ir::TypeConflict;
using hex::decompiler::ir::TypeEnv;
using hex::decompiler::ir::TypeKind;
using hex::decompiler::ir::TypeSource;
using hex::decompiler::ir::from_abi_arg_class;
using hex::decompiler::ir::from_hex_type_id;
using hex::decompiler::ir::is_c_reserved_keyword;
using hex::decompiler::ir::parse_c_type;
using hex::decompiler::ir::resolve_unique_name;

uint32_t slen(const char* s) {
  return static_cast<uint32_t>(strlen(s));
}

void write_u16_le(uint8_t* p, uint16_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
}

void write_u32_le(uint8_t* p, uint32_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
  p[2] = static_cast<uint8_t>((v >> 16u) & 0xFFu);
  p[3] = static_cast<uint8_t>((v >> 24u) & 0xFFu);
}

uint64_t fnv1a_64(const char* s, uint32_t n) {
  uint64_t h = 0xcbf29ce484222325ULL;
  for (uint32_t i = 0u; i < n; ++i) {
    h ^= static_cast<uint8_t>(s[i]);
    h *= 0x100000001b3ULL;
  }
  return h;
}

uint32_t fnv1a_32_til_blob(const uint8_t* data, uint32_t len) {
  uint32_t h = 0x811c9dc5u;
  for (uint32_t i = 0u; i < len; ++i) {
    const uint8_t b = (i >= 0x20u && i <= 0x23u) ? 0u : data[i];
    h ^= static_cast<uint32_t>(b);
    h *= 0x01000193u;
  }
  return h;
}

// Build a minimal valid TIL1 binary blob containing:
// - 1 symbol: "malloc" -> returns void* (ptr_depth=1, base=TIL_TYPE_VOID), arity=1 (u64)
// - 1 type:   TID = TIL_CORE_MIN (0x0040), kind = STRUCT, bits = 128 (16B), name = "MyStruct"
uint32_t build_test_til_blob(uint8_t* buf, uint32_t cap) {
  memset(buf, 0, cap);

  const char* sym_name = "malloc";
  const uint32_t sym_len = slen(sym_name);
  const char* type_name = "MyStruct";
  const uint32_t type_len = slen(type_name);

  // Section layout:
  // [0..35]     Header (36B)
  // [36..551]   Bucket Dir (257 * 2B + 2B pad = 516B)
  // [552..563]  Hash Index (1 * 12B = 12B)
  // [564..575]  TypeDesc   (1 * 12B = 12B)
  // [576..591]  SigPool    (12B header + 1*4B param = 16B)
  // [592..]     StringPool ("malloc\0" + "MyStruct\0")
  const uint32_t hash_off = HEX_TIL1_HASH_INDEX_OFFSET;  // 552
  const uint32_t type_off = hash_off + 12u;              // 564
  const uint32_t sig_off = type_off + 12u;               // 576 (4B aligned)
  const uint32_t str_off = sig_off + 16u;                // 592

  const uint32_t sym_name_off = 0u;
  const uint32_t type_name_off = sym_len + 1u;
  const uint32_t total_len = str_off + type_name_off + type_len + 1u;
  assert(total_len <= cap);

  // Header
  buf[0] = HEX_TIL1_MAGIC_0;
  buf[1] = HEX_TIL1_MAGIC_1;
  buf[2] = HEX_TIL1_MAGIC_2;
  buf[3] = HEX_TIL1_MAGIC_3;
  write_u16_le(buf + 4u, HEX_TIL1_VERSION);
  write_u16_le(buf + 6u, HEX_TIL_FLAG_IS_CORE);
  write_u32_le(buf + 8u, 1u);   // entry_count
  write_u32_le(buf + 12u, 0u);  // sel_count
  write_u32_le(buf + 16u, 1u);  // type_count
  write_u32_le(buf + 20u, sig_off);
  write_u32_le(buf + 24u, str_off);
  write_u32_le(buf + 28u, 0u);  // ext_chunk_off

  // Bucket directory for single symbol hash
  const uint64_t h = fnv1a_64(sym_name, sym_len);
  const uint32_t bucket = static_cast<uint32_t>(h >> 56u);
  for (uint32_t b = 0u; b <= 256u; ++b) {
    const uint16_t val = (b <= bucket) ? 0u : 1u;
    write_u16_le(buf + HEX_TIL1_BUCKET_DIR_OFFSET + b * 2u, val);
  }

  // Hash index entry
  write_u32_le(buf + hash_off + 0u, static_cast<uint32_t>(h & 0xFFFFFFFFu));
  write_u32_le(buf + hash_off + 4u, static_cast<uint32_t>(h >> 32u));
  write_u32_le(buf + hash_off + 8u, sig_off);

  // TypeDesc entry (implicit TID = TIL_CORE_MIN + 0 = 0x0040)
  write_u16_le(buf + type_off + 0u, HEX_TYPE_KIND_STRUCT);
  buf[type_off + 2u] = 128u;  // 16 bytes
  buf[type_off + 3u] = 0u;    // qualifiers
  write_u16_le(buf + type_off + 4u, TIL_TYPE_UNKNOWN);
  write_u16_le(buf + type_off + 6u, 0u);  // implicit local_tid
  write_u32_le(buf + type_off + 8u, type_name_off);

  // SigBlob for malloc(uint64_t) -> void*
  const HexTypeId ret_void_ptr =
      hex_type_make(TIL_TYPE_VOID, 1u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  const HexTypeId param_u64 =
      hex_type_make(TIL_TYPE_U64, 0u, 0u, 0u, HEX_TYPE_KIND_SCALAR, 0u);
  write_u32_le(buf + sig_off + 0u, sym_name_off);
  write_u32_le(buf + sig_off + 4u, ret_void_ptr);
  buf[sig_off + 8u] = 0x20u;  // alloc flag
  buf[sig_off + 9u] = 1u;     // arity = 1
  buf[sig_off + 10u] = 0xFFu; // no fmt arg
  buf[sig_off + 11u] = 0u;    // AAPCS64
  write_u32_le(buf + sig_off + 12u, param_u64);

  // String pool
  memcpy(buf + str_off + sym_name_off, sym_name, sym_len + 1u);
  memcpy(buf + str_off + type_name_off, type_name, type_len + 1u);

  // Checksum
  const uint32_t cksum = fnv1a_32_til_blob(buf, total_len);
  write_u32_le(buf + 32u, cksum);

  return total_len;
}

void test_unmounted_til_degradation(void) {
  assert(hex_type_arena_init() == HEX_OK);
  for (uint32_t s = 0u; s < 4u; ++s) {
    assert(hex_til_unmount_pack(s) == HEX_OK);
  }

  const hex::til::TilView view = hex::til::current_view();
  assert(view.is_empty());
  assert(!hex::til::is_mounted());
  assert(hex::til::mounted_slot_mask() == 0u);

  HexTilSigRecord64 sig = {};
  assert(!view.lookup_symbol("malloc", &sig));
  assert(!hex::til::lookup_symbol("malloc", 6u, &sig));

  HexTypeRecord trec = {};
  assert(!view.lookup_type(TIL_CORE_MIN, &trec));
  assert(!hex::til::lookup_type(TIL_CORE_MIN, &trec));

  HexTilTypeDesc tdesc = {};
  assert(!view.get_type(TIL_CORE_MIN, &tdesc));

  char name_buf[64] = {};
  uint32_t name_len = 99u;
  assert(!view.get_type_name(TIL_CORE_MIN, name_buf, sizeof(name_buf), &name_len));

  // TypeEnv attached to unmounted TIL degrades safely to UNKNOWN (G9).
  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(!env.has_til());

  IrType ret_ty = IrType::int_n(32u);
  assert(!env.resolve_call_symbol("malloc", 6u, &sig, &ret_ty));
  assert(ret_ty.is_unknown());

  TypeSource src = TypeSource::INFERRED;
  const IrType unknown_var = env.resolve("no_evidence_var", &src);
  assert(unknown_var.kind == TypeKind::UNKNOWN);
  assert(src == TypeSource::NONE);
  assert(env.get_conflict_count() == 0u);
}

void test_mounted_til_internal_api(void) {
  assert(hex_type_arena_init() == HEX_OK);
  uint8_t blob[1024];
  const uint32_t len = build_test_til_blob(blob, sizeof(blob));
  assert(hex_til_load(blob, len) == HEX_OK);

  const hex::til::TilView view = hex::til::current_view();
  assert(!view.is_empty());
  assert(view.has_slot(0u));
  assert(hex::til::is_mounted());

  // Symbol lookup via internal C++ API (including underscore strip)
  HexTilSigRecord64 sig = {};
  assert(view.lookup_symbol("malloc", &sig));
  assert(sig.arity == 1u);
  assert(hex_type_ptr_depth(sig.ret_hex_type) == 1u);
  assert(view.lookup_symbol("_malloc", &sig));

  // Type lookup via internal C++ API
  HexTypeRecord trec = {};
  assert(view.lookup_type(TIL_CORE_MIN, &trec));
  assert(trec.kind == HEX_TYPE_KIND_STRUCT);
  assert(trec.byte_size == 16u);

  HexTilTypeDesc tdesc = {};
  uint8_t slot_id = 0xFFu;
  assert(view.get_type(TIL_CORE_MIN, &tdesc, &slot_id));
  assert(slot_id == 0u);
  assert(tdesc.kind == HEX_TYPE_KIND_STRUCT);
  assert(tdesc.bits == 128u);

  char tname[64] = {};
  uint32_t tname_len = 0u;
  assert(view.get_type_name(TIL_CORE_MIN, tname, sizeof(tname) - 1u, &tname_len));
  tname[tname_len] = '\0';
  assert(strcmp(tname, "MyStruct") == 0);

  // TypeEnv resolves call symbol and TIL type cleanly
  TypeEnv env;
  env.reset();
  env.attach_active_til();
  assert(env.has_til());

  IrType ret_ty = IrType::unknown();
  assert(env.resolve_call_symbol("malloc", 6u, &sig, &ret_ty));
  assert(ret_ty.kind == TypeKind::PTR);
  assert(ret_ty.ptr_depth == 1u);

  const HexTypeId struct_hid =
      hex_type_make(TIL_CORE_MIN, 0u, 0u, 0u, HEX_TYPE_KIND_STRUCT, 0u);
  const IrType struct_ty = from_hex_type_id(struct_hid, view);
  assert(struct_ty.kind == TypeKind::STRUCT_OFFSET);
  assert(struct_ty.bit_width == 128u);
  assert(strcmp(struct_ty.name, "MyStruct") == 0);

  // Unmount and confirm safe degradation returns
  assert(hex_til_unmount_pack(0u) == HEX_OK);
  assert(hex::til::current_view().is_empty());
}

// REG-TIL-FIELD: a real TIL1 extension and an ARM64 field load must agree.
void test_til_struct_layout() {
  using namespace hex::decompiler::ir;
  assert(hex_type_arena_init() == HEX_OK);
  uint8_t blob[1024];
  const uint32_t names = build_test_til_blob(blob, sizeof(blob));
  memcpy(blob + names, "count\0next", 11u);
  const uint32_t ext = (names + 14u) & ~3u;
  const uint32_t len = ext + 52u;
  write_u16_le(blob + 6u, HEX_TIL_FLAG_IS_CORE | HEX_TIL_FLAG_HAS_EXT_CHUNK);
  write_u32_le(blob + 28u, ext);
  write_u32_le(blob + ext + 4u, 1u);
  write_u16_le(blob + ext + 8u, TIL_CORE_MIN);
  write_u16_le(blob + ext + 10u, 2u);
  write_u32_le(blob + ext + 12u, 16u);
  write_u32_le(blob + ext + 16u, 20u);
  uint8_t* row = blob + ext + 20u;
  for (uint32_t i = 0; i < 2u; ++i) {
    write_u32_le(row + 16u * i, 8u + 4u*i);
    write_u32_le(row + 16u * i + 4u, TIL_TYPE_U32);
    write_u32_le(row + 16u * i + 8u, 16u + 6u * i);
    write_u16_le(row + 16u * i + 12u, 4u);
  }
  auto mount = [&]() {
    write_u32_le(blob + 32u, fnv1a_32_til_blob(blob, len));
    assert(hex_til_load(blob, len) == HEX_OK);
  };
  mount();
  TypeEnv env;
  env.reset();
  env.attach_active_til();
  const auto ptr = from_hex_type_id(hex_type_make(TIL_CORE_MIN, 1u, 0u, 0u, HEX_TYPE_KIND_STRUCT, 0u),
                                    env.til_view);
  assert(env.add_constraint("a1", ptr, TypeSource::TIL));
  TypeSource src{};
  alignas(64) static uint8_t scratch[8u << 20], output[1u << 20];
  hex::Arena sa, oa;
  auto check = [&](const uint32_t* words, uint32_t count, const char* want, bool present) {
    sa.init_fixed(scratch, sizeof(scratch));
    oa.init_fixed(output, sizeof(output));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = 0x1000u;
    in.type_env = &env;
    IrV2Result res{};
    assert(decompile_arm64_ir_v2(oa, sa, in, &res) == HEX_OK && res.text && res.validate.ok);
    if ((strstr(res.text, want) != nullptr) != present) fprintf(stderr, "%s\n", res.text);
    assert((strstr(res.text, want) != nullptr) == present);
  };
  const uint32_t load[] = {0xb9400800u, 0xd65f03c0u};  // ldr w0, [x0,#8]; ret
  const uint32_t wide[] = {0xf9400400u, 0xd65f03c0u};  // ldr x0, [x0,#8]; ret
  const uint32_t array[] = {0x8b011002u, 0xb9400840u, 0xd65f03c0u};  // x2 = x0 + (x1 << 4)
  const uint32_t wrong_stride[] = {0x8b010c02u, 0xb9400840u, 0xd65f03c0u};
  const uint32_t store[] = {0xb9000801u, 0xd65f03c0u};  // str w1, [x0,#8]; ret
  check(load, 2u, "a1->count", true);
  check(store, 2u, "a1->count =", true);
  check(wide, 2u, "->count", false);
  env.reset();
  env.attach_active_til();
  assert(env.add_constraint("a1", ptr, TypeSource::TIL));
  check(array, 3u, "].count", true);
  // PR #10139: x1=0x1000000000000001 scales to 16 bytes, not a huge C index.
  check(array, 3u, "a1[(int64_t)(a2 * 16) / 16].count", true);
  check(wrong_stride, 3u, "].count", false);
  assert(env.resolve_struct_field("a1", 2u, 8, &src).equals(IrType::uint_n(32u)));
  assert(src == TypeSource::TIL);
  assert(env.resolve_struct_field("a1", 2u, 9).is_unknown());
  assert(env.add_constraint("a2", IrType::ptr(1u, "MyStruct", 8u), TypeSource::ABI));
  assert(env.resolve_struct_field("a2", 2u, 8).is_unknown());
  assert(env.add_constraint("a3", IrType::ptr(2u, "MyStruct", 8u, TIL_CORE_MIN), TypeSource::TIL));
  assert(env.resolve_struct_field("a3", 2u, 8).is_unknown());
  assert(env.add_constraint("a4", IrType::ptr(1u, "Other", 5u, TIL_CORE_MIN), TypeSource::TIL));
  assert(env.resolve_struct_field("a4", 2u, 8).is_unknown());
  UserDecompileContext& ctx = hex::decompiler::get_user_decompile_context();
  ctx.reset();
  assert(ctx.bind_var_struct("a1", 2u, "Custom", 6u) == HEX_OK);
  assert(ctx.add_struct_field("Custom", 6u, 8u, "user", 4u, "int32_t", 7u, 4u) == HEX_OK);
  env.attach_user_context(&ctx);
  assert(env.resolve_struct_field("a1", 2u, 8, &src).equals(IrType::int_n(32u)));
  assert(src == TypeSource::USER_CONTEXT);
  env.attach_user_context(nullptr);
  ctx.reset();
  assert(hex_til_unmount_pack(0u) == HEX_OK);
  assert(env.resolve_struct_field("a1", 2u, 8).is_unknown());
  row[15] = 1u;
  mount();
  assert(env.resolve_struct_field("a1", 2u, 8).is_unknown());  // bitfield
  assert(hex_til_unmount_pack(0u) == HEX_OK);
  row[15] = 0u;
  write_u32_le(row + 16u, 10u);
  mount();
  assert(env.resolve_struct_field("a1", 2u, 8).is_unknown());  // overlap
  assert(hex_til_unmount_pack(0u) == HEX_OK);
  write_u32_le(row + 16u, 12u);
  memcpy(blob + names, "while", 5u);
  mount();
  check(load, 2u, "->while", false);  // invalid identifier
  assert(hex_til_unmount_pack(0u) == HEX_OK);

  // PR #10194 D4-003. Both APIs fall back to the base record when
  // two otherwise valid extensions disagree about the same type.
  write_u32_le(blob + ext + 4u, 2u);
  for (uint32_t i = 0; i < 2; ++i) {
    uint8_t* layout = blob + ext + 8 + 12 * i;
    write_u16_le(layout, TIL_CORE_MIN);
    write_u16_le(layout + 2, 0u);
    write_u32_le(layout + 4, 32u + i * 8);
    write_u32_le(layout + 8, 32u);
  }
  mount();
  HexTypeRecord rec{};
  assert(hex_til_lookup_type(TIL_CORE_MIN, &rec) == HEX_OK && rec.byte_size == 16u);
  assert(hex::til::lookup_type(TIL_CORE_MIN, &rec) && rec.byte_size == 16u);
  assert(hex_til_unmount_pack(0u) == HEX_OK);
}

void test_precedence_and_conflict_diagnostics(void) {
  hex_engine_user_ctx_reset();
  UserDecompileContext& uctx = hex::decompiler::get_user_decompile_context();

  // Precedence chain: user_context > DWARF > TIL > ABI > inferred
  TypeEnv env;
  env.reset();
  env.attach_user_context(&uctx);

  // 1. Inferred vs ABI: ABI wins, conflict recorded
  assert(env.add_constraint("x", IrType::int_n(32u), TypeSource::INFERRED));
  assert(env.add_constraint("x", IrType::uint_n(64u), TypeSource::ABI));
  TypeSource src = TypeSource::NONE;
  IrType res = env.resolve("x", &src);
  assert(src == TypeSource::ABI);
  assert(res.kind == TypeKind::UINT_N && res.bit_width == 64u);
  assert(env.get_conflict_count() == 1u);
  {
    const TypeConflict& c = env.get_conflicts()[0];
    assert(strcmp(c.symbol, "x") == 0);
    assert(c.winner_source == TypeSource::ABI);
    assert(c.loser_source == TypeSource::INFERRED);
    assert(c.winner_type.kind == TypeKind::UINT_N && c.winner_type.bit_width == 64u);
    assert(c.loser_type.kind == TypeKind::INT_N && c.loser_type.bit_width == 32u);
  }

  // 2. Lower-precedence constraint arriving AFTER higher-precedence keeps higher & records conflict
  assert(env.add_constraint("y", IrType::float64(), TypeSource::DWARF));
  assert(env.add_constraint("y", IrType::int_n(64u), TypeSource::TIL));
  res = env.resolve("y", &src);
  assert(src == TypeSource::DWARF);
  assert(res.kind == TypeKind::DOUBLE);
  assert(env.get_conflict_count() == 2u);
  {
    const TypeConflict& c = env.get_conflicts()[1];
    assert(strcmp(c.symbol, "y") == 0);
    assert(c.winner_source == TypeSource::DWARF);
    assert(c.loser_source == TypeSource::TIL);
    assert(c.winner_type.kind == TypeKind::DOUBLE);
    assert(c.loser_type.kind == TypeKind::INT_N);
  }

  // 3. TIL > ABI > inferred
  assert(env.add_constraint("z", IrType::int_n(32u), TypeSource::INFERRED));
  assert(env.add_abi_hint("z", 1u, IrType::uint_n(32u)));
  assert(env.add_constraint("z", IrType::ptr(1u), TypeSource::TIL));
  res = env.resolve("z", &src);
  assert(src == TypeSource::TIL);
  assert(res.kind == TypeKind::PTR);

  // 4. user_context overrides DWARF, TIL, ABI, inferred
  assert(uctx.add_var_type("a1", 2u, "const char *", 12u) == HEX_OK);
  assert(env.add_dwarf_hint_cstr("a1", "int32_t"));
  assert(env.add_abi_hint("a1", 2u, IrType::uint_n(64u)));
  assert(env.add_constraint("a1", IrType::float32(), TypeSource::INFERRED));
  res = env.resolve("a1", &src);
  assert(src == TypeSource::USER_CONTEXT);
  assert(res.kind == TypeKind::PTR);
  assert(res.ptr_depth == 1u);
  assert(res.is_const == 1u);

  // 5. Compatible constraints produce NO new conflicts
  const uint32_t before = env.get_conflict_count();
  assert(env.add_constraint("ok_v", IrType::int_n(32u), TypeSource::INFERRED));
  assert(env.add_constraint("ok_v", IrType::int_n(32u), TypeSource::DWARF));
  res = env.resolve("ok_v", &src);
  assert(src == TypeSource::DWARF);
  assert(res.kind == TypeKind::INT_N && res.bit_width == 32u);
  assert(env.get_conflict_count() == before);

  // 6. Struct field resolution via user_context
  assert(uctx.bind_var_struct("player", 6u, "Player", 6u) == HEX_OK);
  assert(uctx.add_struct_field("Player", 6u, 0x10u, "hp", 2u, "int32_t", 7u, 4u) == HEX_OK);
  const IrType field_ty = env.resolve_struct_field("player", 6u, 0x10, &src);
  assert(src == TypeSource::USER_CONTEXT);
  assert(field_ty.kind == TypeKind::INT_N && field_ty.bit_width == 32u);

  // Missing field returns UNKNOWN (G9)
  const IrType missing_field = env.resolve_struct_field("player", 6u, 0x99, &src);
  assert(missing_field.is_unknown());
  assert(src == TypeSource::NONE);

  hex_engine_user_ctx_reset();
}

void test_type_lattice_and_c_parsing(void) {
  assert(parse_c_type("").is_unknown());
  assert(parse_c_type("   ").is_unknown());
  assert(parse_c_type("unknown_opaque_ident").is_unknown());

  const IrType t_i32 = parse_c_type("int32_t");
  assert(t_i32.kind == TypeKind::INT_N && t_i32.bit_width == 32u);

  const IrType t_u64 = parse_c_type("unsigned __int64");
  assert(t_u64.kind == TypeKind::UINT_N && t_u64.bit_width == 64u);

  const char* const signed_long_spellings[] = {"long int", "signed long int", "long long int",
      "signed long long int", "const long int", "long int const"};
  for (const char* spelling : signed_long_spellings) {
    const IrType t = parse_c_type(spelling);
    assert(t.kind == TypeKind::INT_N && t.bit_width == 64u);
  }
  const char* const unsigned_long_spellings[] = {"unsigned long int", "unsigned long long int"};
  for (const char* spelling : unsigned_long_spellings) {
    const IrType t = parse_c_type(spelling);
    assert(t.kind == TypeKind::UINT_N && t.bit_width == 64u);
  }
  assert(parse_c_type("long int_alias").is_unknown());
  // Every keyword order of the standard integer types resolves; invalid
  // combinations stay unknown rather than guessing a width.
  struct KwCase { const char* s; TypeKind k; uint16_t bits; };
  const KwCase kw_cases[] = {
      {"long unsigned int", TypeKind::UINT_N, 64u}, {"int long", TypeKind::INT_N, 64u},
      {"short int", TypeKind::INT_N, 16u}, {"unsigned short int", TypeKind::UINT_N, 16u},
      {"short unsigned", TypeKind::UINT_N, 16u}, {"long  long", TypeKind::INT_N, 64u},
      {"char unsigned", TypeKind::UINT_N, 8u}, {"int signed", TypeKind::INT_N, 32u}};
  for (const KwCase& c : kw_cases) {
    const IrType t = parse_c_type(c.s);
    assert(t.kind == c.k && t.bit_width == c.bits);
  }
  const char* const invalid_kw[] = {"long long long", "short long", "signed unsigned",
      "char int", "int int", "long Foo"};
  for (const char* s : invalid_kw) assert(parse_c_type(s).is_unknown());

  const IrType t_ptr2 = parse_c_type("const char **");
  assert(t_ptr2.kind == TypeKind::PTR && t_ptr2.ptr_depth == 2u && t_ptr2.is_const == 1u);

  // A const left of every `*` qualifies the pointee; one right of a `*`
  // qualifies that pointer level and must not make the pointee const.
  const IrType t_east = parse_c_type("char const *");
  assert(t_east.kind == TypeKind::PTR && t_east.ptr_depth == 1u && t_east.is_const == 1u);
  const IrType t_cptr = parse_c_type("char *const");
  assert(t_cptr.kind == TypeKind::PTR && t_cptr.ptr_depth == 1u && t_cptr.is_const == 0u);
  const IrType t_cptr2 = parse_c_type("char * const *");
  assert(t_cptr2.kind == TypeKind::PTR && t_cptr2.ptr_depth == 2u && t_cptr2.is_const == 0u);
  const IrType t_both = parse_c_type("const char *const");
  assert(t_both.kind == TypeKind::PTR && t_both.ptr_depth == 1u && t_both.is_const == 1u);
  const IrType t_int_east = parse_c_type("int const");
  assert(t_int_east.kind == TypeKind::INT_N && t_int_east.is_const == 1u);

  const IrType t_f32 = parse_c_type("float");
  assert(t_f32.kind == TypeKind::FLOAT && t_f32.bit_width == 32u);

  const IrType t_f64 = parse_c_type("double");
  assert(t_f64.kind == TypeKind::DOUBLE && t_f64.bit_width == 64u);
  const IrType ld128 = parse_c_type("long double", 11u, 128u);
  assert(ld128.kind == TypeKind::DOUBLE && ld128.bit_width == 128u);
  const IrType ld64 = parse_c_type("long double", 11u, 64u);
  assert(ld64.kind == TypeKind::DOUBLE && ld64.bit_width == 64u);
  assert(parse_c_type("long double", 11u, 0u).is_unknown());
  const char* variants[] = {"double long", "long const double", "double volatile long",
                            "long\tconst\tdouble", "const double long volatile"};
  for (const char* spelling : variants) {
    const IrType darwin = parse_c_type(spelling, slen(spelling), 64u);
    const IrType aapcs = parse_c_type(spelling, slen(spelling), 128u);
    assert(darwin.kind == TypeKind::DOUBLE && darwin.bit_width == 64u);
    assert(aapcs.kind == TypeKind::DOUBLE && aapcs.bit_width == 128u);
    assert(parse_c_type(spelling, slen(spelling), 0u).is_unknown());
  }
  assert(parse_c_type("long double double", 18u, 64u).is_unknown());
  assert(parse_c_type("double long long", 16u, 64u).is_unknown());
  const IrType qualified = parse_c_type("double const volatile");
  assert(qualified.kind == TypeKind::DOUBLE && qualified.bit_width == 64u);
  const IrType d_const = parse_c_type("double const");
  assert(d_const.kind == TypeKind::DOUBLE && d_const.bit_width == 64u);
  const IrType c_double = parse_c_type("const double");
  assert(c_double.kind == TypeKind::DOUBLE && c_double.bit_width == 64u);
  const IrType tab_double = parse_c_type("const\tdouble");
  assert(tab_double.kind == TypeKind::DOUBLE && tab_double.bit_width == 64u);
  const IrType mixed_qualifiers = parse_c_type("volatile\tconst\tfloat");
  assert(mixed_qualifiers.kind == TypeKind::FLOAT && mixed_qualifiers.bit_width == 32u);
  assert(parse_c_type("constdouble").is_unknown());
  const IrType f_const = parse_c_type("float const");
  assert(f_const.kind == TypeKind::FLOAT && f_const.bit_width == 32u);
  const IrType c_float = parse_c_type("const float");
  assert(c_float.kind == TypeKind::FLOAT && c_float.bit_width == 32u);
  const IrType ld_const64 = parse_c_type("long double const", 17u, 64u);
  assert(ld_const64.kind == TypeKind::DOUBLE && ld_const64.bit_width == 64u);
  const IrType ld_const128 = parse_c_type("long double const", 17u, 128u);
  assert(ld_const128.kind == TypeKind::DOUBLE && ld_const128.bit_width == 128u);
  // #9993 + #10016: target-specific width and cv qualifiers survive together.
  assert(ld_const64.is_const && ld_const128.is_const);
  const IrType ld_mid = parse_c_type("long const double", 17u, 128u);
  assert(ld_mid.kind == TypeKind::DOUBLE && ld_mid.bit_width == 128u && ld_mid.is_const);
  assert(parse_c_type("unsigned short int const").is_const);
  assert(parse_c_type("const signed long long int").is_const);
  const IrType reordered = parse_c_type("const int unsigned short");
  assert(reordered.is_const && reordered.kind == TypeKind::UINT_N && reordered.bit_width == 16u);
  assert(parse_c_type("const int unsigned signed").is_unknown());
  const IrType i64_const = parse_c_type("int64_t const");
  assert(i64_const.kind == TypeKind::INT_N && i64_const.bit_width == 64u);
  const IrType d_const_ptr = parse_c_type("double const*");
  assert(d_const_ptr.kind == TypeKind::PTR && d_const_ptr.ptr_depth == 1u);
  assert(parse_c_type("doubleconst").is_unknown());
  assert(parse_c_type("unknown_opaque_ident const").is_unknown());

  const IrType t_vec = parse_c_type("float32x4_t");
  assert(t_vec.kind == TypeKind::VEC && t_vec.bit_width == 128u);

  const IrType atomic_ptr = parse_c_type("_Atomic(int) *");
  assert(atomic_ptr.kind == TypeKind::PTR && atomic_ptr.ptr_depth == 1u);
  assert(parse_c_type("__typeof__('(') *").kind == TypeKind::PTR);
  assert(parse_c_type("typeof(int /* ) */) *").kind == TypeKind::PTR);
  assert(parse_c_type("typeof('(' *").is_unknown());
  assert(parse_c_type("int (*cb)(int)").kind == TypeKind::FUNC);
  assert(parse_c_type("int (*cb)(int (*nested)(int))").kind == TypeKind::FUNC);
  assert(parse_c_type("int (*table[2])(int (*cb)(int))").is_unknown());
  assert(parse_c_type("int (*cb)(").is_unknown());
  assert(parse_c_type("int (*cb)(int))").is_unknown());
  assert(parse_c_type("struct Node (*table[2])(int)").is_unknown());
  assert(parse_c_type("int (**cb)(int)").is_unknown());
  assert(parse_c_type("int (* const *cb)(int)").is_unknown());
  assert(parse_c_type("struct Node (**cb)(int)").is_unknown());
  const IrType t_fn = parse_c_type("int (*)(int, int)");
  assert(t_fn.kind == TypeKind::FUNC);

  const IrType t_struct = parse_c_type("struct Node");
  assert(t_struct.kind == TypeKind::STRUCT_OFFSET && strcmp(t_struct.name, "Node") == 0);

  assert(from_abi_arg_class(HEX_ARG_CLASS_UNKNOWN).is_unknown());
  assert(from_abi_arg_class(HEX_ARG_CLASS_PTR).kind == TypeKind::PTR);
  assert(from_abi_arg_class(HEX_ARG_CLASS_F64).kind == TypeKind::DOUBLE);

  // Ensure user_context identifier caps remain strict (64 / 128 / 96 / 192).
  assert(HEX_USER_CTX_IDENT_CAP == 64u);
  assert(HEX_USER_CTX_SYMBOL_CAP == 128u);
  assert(HEX_USER_CTX_TYPE_CAP == 96u);
  assert(HEX_USER_CTX_COMMENT_CAP == 192u);
}

void test_explicit_name_lengths_and_type_selection(void) {
  assert(IrType::ptr(1u, "ignored", 0u).name_len == 0u);
  assert(IrType::func("ignored", 0u).name_len == 0u);
  assert(IrType::struct_offset_type("ignored", 0u, 0).name_len == 0u);
  const IrType short_name = IrType::ptr(1u, "LayerExtra", 5u);
  assert(short_name.name_len == 5u && strcmp(short_name.name, "Layer") == 0);

  TypeEnv env;
  env.reset();
  const IrType width = IrType::uint_n(32u);
  assert(env.add_constraint("old", width, TypeSource::INFERRED));
  assert(env.add_constraint("old", width, TypeSource::INFERRED, 7u));
  assert(env.add_constraint("title", width, TypeSource::INFERRED, 7u));
  assert(env.binding_count == 1u && env.bindings[0].var_id == 7u);
  assert(env.resolve("old").is_unknown() && env.resolve("title").equals(width));

  UserDecompileContext ctx{};
  ctx.reset();
  env.attach_user_context(&ctx);
  assert(ctx.bind_var_struct("title", 5u, "Layer", 5u) == HEX_OK);
  assert(ctx.add_var_type("title", 5u, "Unlisted", 8u) == HEX_OK);
  TypeSource src{};
  const IrType fallback = env.resolve("title", &src);
  assert(src == TypeSource::USER_CONTEXT && fallback.kind == TypeKind::STRUCT_OFFSET);
  assert(strcmp(fallback.name, "Layer") == 0);
  assert(ctx.add_var_type("title", 5u, "uint16_t", 8u) == HEX_OK);
  const IrType explicit_type = env.resolve("title", &src);
  assert(src == TypeSource::USER_CONTEXT && explicit_type.equals(IrType::uint_n(16u)));
}

void test_reserved_keyword_and_collision_suffix(void) {
  assert(is_c_reserved_keyword("return"));
  assert(is_c_reserved_keyword("class"));
  assert(is_c_reserved_keyword("int"));
  assert(is_c_reserved_keyword("while"));
  assert(!is_c_reserved_keyword("count"));
  assert(!is_c_reserved_keyword("return_1"));

  NameTable names;
  names.reset();
  char out[HEX_USER_CTX_IDENT_CAP];

  // Reserved keyword -> `_1`
  uint32_t len = resolve_unique_name("return", names, out, sizeof(out));
  assert(len == 8u && strcmp(out, "return_1") == 0);
  assert(names.insert(out, len));

  // Second request for "return" -> `_2`
  len = resolve_unique_name("return", names, out, sizeof(out));
  assert(len == 8u && strcmp(out, "return_2") == 0);
  assert(names.insert(out, len));

  // Non-keyword with no collision stays unchanged
  len = resolve_unique_name("player", names, out, sizeof(out));
  assert(len == 6u && strcmp(out, "player") == 0);
  assert(names.insert(out, len));

  // Existing name collision -> `_1`, then `_2`
  len = resolve_unique_name("player", names, out, sizeof(out));
  assert(len == 8u && strcmp(out, "player_1") == 0);
  assert(names.insert(out, len));

  len = resolve_unique_name("player", names, out, sizeof(out));
  assert(len == 8u && strcmp(out, "player_2") == 0);

  // Max-length identifier (63 chars) collision preserves cap (< 64 bytes including NUL)
  char long_name[HEX_USER_CTX_IDENT_CAP];
  memset(long_name, 'a', 63u);
  long_name[63u] = '\0';
  assert(names.insert(long_name, 63u));
  len = resolve_unique_name(long_name, 63u, names, out, sizeof(out));
  assert(len == 63u);
  assert(out[61u] == '_' && out[62u] == '1' && out[63u] == '\0');
}

void test_determinism(void) {
  auto run_once = [](TypeEnv& env, char out_name[HEX_USER_CTX_IDENT_CAP]) {
    env.reset();
    env.attach_til(hex::til::TilView::empty());
    assert(env.add_constraint("v0", IrType::int_n(32u), TypeSource::INFERRED));
    assert(env.add_abi_hint("v0", 2u, IrType::uint_n(64u)));
    assert(env.add_dwarf_hint_cstr("v0", "double"));
    TypeSource s = TypeSource::NONE;
    const IrType t = env.resolve("v0", &s);
    assert(s == TypeSource::DWARF && t.kind == TypeKind::DOUBLE);

    NameTable nt;
    nt.reset();
    nt.insert("switch_1");
    resolve_unique_name("switch", nt, out_name, HEX_USER_CTX_IDENT_CAP);
  };

  TypeEnv env1, env2;
  char name1[HEX_USER_CTX_IDENT_CAP] = {};
  char name2[HEX_USER_CTX_IDENT_CAP] = {};
  run_once(env1, name1);
  run_once(env2, name2);

  assert(strcmp(name1, "switch_2") == 0);
  assert(strcmp(name1, name2) == 0);
  assert(env1.get_conflict_count() == env2.get_conflict_count());
  assert(env1.get_conflict_count() > 0u);
  for (uint32_t i = 0u; i < env1.get_conflict_count(); ++i) {
    const TypeConflict& a = env1.get_conflicts()[i];
    const TypeConflict& b = env2.get_conflicts()[i];
    assert(strcmp(a.symbol, b.symbol) == 0);
    assert(a.winner_source == b.winner_source);
    assert(a.loser_source == b.loser_source);
    assert(a.winner_type.equals(b.winner_type));
    assert(a.loser_type.equals(b.loser_type));
  }
}


void test_type_names_and_field_widths(void) {
  const char* forms[] = {"_Float16 const", "const double", "v128_t const", "const unsigned",
                         "long const", "const struct Layer"};
  for (const char* form : forms) {
    const IrType t = parse_c_type(form);
    assert(!t.is_unknown() && t.is_const == 1u);
  }
  const IrType callback = parse_c_type("int ( * choose_1 ) (int, int)");
  assert(callback.kind == TypeKind::FUNC && strcmp(callback.name, "int ( * choose_1 ) (int, int)") == 0);
  const auto empty = hex::til::TilView::empty();
  const IrType p = from_hex_type_id(hex_type_make(TIL_TYPE_U16, 2u, 1u, 0u, HEX_TYPE_KIND_SCALAR, 0u), empty);
  assert(p.kind == TypeKind::PTR && p.ptr_depth == 2u && p.is_const == 1u);
  assert(p.name_len == 8u && strcmp(p.name, "uint16_t") == 0);
  const IrType named = from_hex_type_id(hex_type_make(TIL_CORE_MIN, 1u, 0u, 0u, HEX_TYPE_KIND_STRUCT, 0u), empty);
  assert(named.kind == TypeKind::PTR && named.name_len == 0u);

  UserDecompileContext ctx{};
  ctx.reset();
  assert(ctx.bind_var_struct("display", 7u, "Layer", 5u) == HEX_OK);
  TypeEnv env;
  env.reset();
  env.attach_user_context(&ctx);
  struct SizeCase { uint32_t bytes; uint16_t bits; };
  const SizeCase sizes[] = {{8191u, 65528u}, {8192u, 65535u}, {8193u, 65535u}};
  for (const auto& size : sizes) {
    assert(ctx.add_struct_field("Layer", 5u, 8u, "data", 4u, "", 0u, size.bytes) == HEX_OK);
    TypeSource src{};
    const IrType field = env.resolve_struct_field("display", 7u, 8, &src);
    assert(src == TypeSource::USER_CONTEXT && field.kind == TypeKind::STRUCT_OFFSET);
    assert(field.struct_offset == 8 && field.bit_width == size.bits && strcmp(field.name, "Layer") == 0);
  }
}

void test_r2_f5_parse_c_type_regressions() {
  // 1) Empty base types with stars/qualifiers must return UNKNOWN (never PTR with empty name).
  const char* empty_bases[] = {"*", "***", "const *", "const * const", "volatile *", "* const"};
  for (const char* s : empty_bases) {
    const IrType t = parse_c_type(s, slen(s));
    assert(t.is_unknown());
  }

  // 2) 8+ pointer depth saturation must not collide with pointee const bit.
  {
    const char* s = "int * const * * * * * * *";
    const IrType t = parse_c_type(s, slen(s));
    assert(t.kind == TypeKind::PTR);
    assert(t.ptr_depth == 7u);
    assert(t.is_const == 0u);
    assert(strcmp(t.name, "int") == 0);
  }
  {
    const char* s = "int const * * * * * * * *";
    const IrType t = parse_c_type(s, slen(s));
    assert(t.kind == TypeKind::PTR);
    assert(t.ptr_depth == 7u);
    assert(t.is_const == 1u);
    assert(strcmp(t.name, "int") == 0);
  }

  // 3) Comments and __attribute__((...)) / _Alignas(...) in function pointer types.
  const char* valid_fps[] = {
      "int (*cb)(int) /* trailing */",
      "int (/* c */ * /* c */ cb /* c */)(int)",
      "int (*cb) /* c */ (int)",
      "__attribute__((aligned(8))) int (*cb)(int)",
      "_Alignas(8) int (*cb)(int)",
      "void (*cb)(int) __attribute__((noreturn))",
      "typeof(int) (*cb)(int)",
      "__typeof__(int) (*cb)(int)",
      "__typeof(int) (*cb)(int)",
      "_Atomic(int) (*cb)(void)",
      "typeof_unqual(int) (*)(int)",
  };
  for (const char* s : valid_fps) {
    const IrType t = parse_c_type(s, slen(s));
    assert(t.kind == TypeKind::FUNC);
  }

  // Unterminated comment or trailing junk must remain UNKNOWN.
  const char* invalid_fps[] = {
      "int (*cb)(int) /* unterminated",
      "int (*cb)(int) trailing_junk",
      "__attribute__((aligned(8))) (*cb)(int)",
  };
  for (const char* s : invalid_fps) {
    const IrType t = parse_c_type(s, slen(s));
    assert(t.is_unknown());
  }
}

}  // namespace


static void test_parse_c_type_multiword_integers() {
  assert(parse_c_type("long int").equals(IrType::int_n(64u)));
  assert(parse_c_type("signed long").equals(IrType::int_n(64u)));
  assert(parse_c_type("signed long int").equals(IrType::int_n(64u)));
  assert(parse_c_type("long long int").equals(IrType::int_n(64u)));
  assert(parse_c_type("signed long long").equals(IrType::int_n(64u)));
  assert(parse_c_type("signed long long int").equals(IrType::int_n(64u)));
  assert(parse_c_type("unsigned long int").equals(IrType::uint_n(64u)));
  assert(parse_c_type("long unsigned int").equals(IrType::uint_n(64u)));
  assert(parse_c_type("unsigned long long int").equals(IrType::uint_n(64u)));
  assert(parse_c_type("long long unsigned int").equals(IrType::uint_n(64u)));
  assert(parse_c_type("short int").equals(IrType::int_n(16u)));
  assert(parse_c_type("signed short int").equals(IrType::int_n(16u)));
  assert(parse_c_type("unsigned short int").equals(IrType::uint_n(16u)));
  assert(parse_c_type("signed int").equals(IrType::int_n(32u)));
  assert(parse_c_type("CGFloat").is_unknown());
}

int main(void) {
  test_unmounted_til_degradation();
  test_explicit_name_lengths_and_type_selection();
  test_mounted_til_internal_api();
  test_til_struct_layout();
  test_precedence_and_conflict_diagnostics();
  test_type_lattice_and_c_parsing();
  test_reserved_keyword_and_collision_suffix();
  test_determinism();
  test_r2_f5_parse_c_type_regressions();
  test_type_names_and_field_widths();
  test_parse_c_type_multiword_integers();
  printf("test_ir_type_env_native: ALL PASS\n");
  return 0;
}
