#include "native_exec_workspace.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/user_context.hpp"

#include <cassert>
#include <cstring>
#include <fstream>
#include <initializer_list>
#include <string>
#include <utility>
#include <vector>

using namespace hex::decompiler::ir;

namespace {

std::string emit(IrV2OutputIntent intent, const char* name, std::initializer_list<uint32_t> words,
                 bool conflict = false, const hex::decompiler::UserDecompileContext* ctx = nullptr) {
  static uint8_t out[1024 * 1024], scratch[2 * 1024 * 1024];
  hex::Arena oa, sa;
  oa.init_fixed(out, sizeof(out));
  sa.init_fixed(scratch, sizeof(scratch));
  IrV2Inputs in{};
  in.user_ctx = ctx;
  in.words = words.begin();
  in.word_count = words.size();
  in.base_addr = 0x2000;
  in.name = name;
  in.name_len = std::strlen(name);
  in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
  in.output_intent = intent;
  in.fold_global_addresses = intent == IrV2OutputIntent::Display;
  in.emit_stdint_header = true;
  IrV2Result result{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &result);
  if (conflict) {
    assert(status == HEX_ERR_UNSUPPORTED && result.validate.unhandled_op_count);
    return {};
  }
  assert(status == HEX_OK && result.validate.ok && result.text_len);
  for (uint32_t i = 0; i < result.linemap_count; ++i)
    assert(result.linemap[i].line_no >= 1 && result.linemap[i].line_no <= result.line_count);
  return {result.text, result.text_len};
}

constexpr auto ret = 0xd65f03c0u;
constexpr auto load = 0x3dc00000u, load1 = 0x3dc00001u, store = 0x3d800020u;

void run(IrV2OutputIntent mode) {
  // REG-UNUSED-CALL-LOCAL. A dead result is independent of the call's effects.
  const auto chain = emit(mode, "chain", {0x94000100, 0x94000200, 0x52800000, ret});
  assert(chain.find("uint64_t v2;") == std::string::npos);
  const auto live = emit(mode, "live", {0x94000100, 0x94000200, 0x91000400, ret});
  if (mode == IrV2OutputIntent::Recompile) {
    assert(chain.find("uint64_t v1;") != std::string::npos);
    assert(live.find("uint64_t v2;") != std::string::npos);
  }
  static hex::decompiler::UserDecompileContext ctx;
  ctx.reset();
  assert(ctx.add_var_rename("v1", 2, "named", 5) == HEX_OK);
  const auto renamed = emit(mode, "renamed", {0x94000100, 0x52800000, ret}, false, &ctx);
  assert(renamed.find("uint64_t named;") != std::string::npos);
  const auto indirect = emit(mode, "indirect", {0xd63f0000, 0x52800000, ret});
  assert(indirect.find("uint64_t v1;") == std::string::npos);
  assert(indirect.find(")(a1, a2);") != std::string::npos);

  // REG-NEON-HELPER-SUBSETS. Check dependencies on isolated output, before
  // other definitions in the translation unit could mask an omission.
  std::vector<std::string> units;
  auto check = [&](const char* name, std::initializer_list<uint32_t> words,
                   std::initializer_list<const char*> required, std::initializer_list<const char*> absent) {
    auto text = emit(mode, name, words);
    assert(emit(mode, name, words) == text);
    for (auto symbol : required) assert(text.find(symbol) != std::string::npos);
    for (auto symbol : absent) assert(text.find(symbol) == std::string::npos);
    units.push_back(std::move(text));
  };
  check("add_vec", {load, load1, 0x4e21d400, store, ret}, {"__hex_neon_fp_binop"},
        {"__hex_neon_fp_elem", "__hex_neon_fp_unop", "__hex_a64_fp_to_int"});
  check("mul_elem", {load, load1, 0x0f809020, store, ret}, {"__hex_neon_fp_elem", "__hex_neon_fp_binop"},
        {"__hex_neon_fp_unop", "__hex_a64_fp_to_int"});
  check("convert", {load, 0x4ea1b800, store, ret}, {"__hex_neon_fp_unop", "__hex_a64_fp_to_int"},
        {"__hex_neon_fp_binop", "__hex_neon_fp_elem"});
  check("mul_vec", {load, load1, 0x4ea19c00, store, ret}, {"__hex_neon_tail_binop"},
        {"__hex_neon_tail_shift", "__hex_neon_tail_unop"});
  check("max_vec", {load, 0x2e30a800, store, ret}, {"__hex_neon_tail_unop", "__hex_mask_u64", "__hex_sext_u64"},
        {"__hex_neon_tail_shift", "__hex_neon_tail_binop"});
  check("narrow", {load, 0x0f0c8400, store, ret}, {"__hex_neon_tail_shift"},
        {"__hex_neon_tail_binop", "__hex_neon_tail_unop"});
  check("broadcast", {0x4d40c800, store, ret}, {"__hex_neon_ld1r"},
        {"__hex_neon_ld_lane", "__hex_neon_st_lane", "__hex_neon_ld_struct_reg", "__hex_neon_st_struct_reg"});
  check("transfer", {load, 0x0d409000, 0x0d009020, ret}, {"__hex_neon_ld_lane", "__hex_neon_st_lane"},
        {"__hex_neon_ld1r", "__hex_neon_ld_struct_reg", "unsigned __int128 v3;"});
  check("copy_pair", {0x4c408c02, 0x4c008c22, ret}, {"__hex_neon_ld_struct_reg", "__hex_neon_st_struct_reg"},
        {"__hex_neon_ld1r", "__hex_neon_ld_lane", "__hex_neon_st_lane"});
  check("duplicate", {load, 0x0e040400, store, ret}, {"__hex_a64_neon_dup", "__hex_a64_neon_lane_get"},
        {"__hex_a64_neon_lane_set"});
  // REG-NEON-GUARD-NAME. A guard emitted for duplicate above must
  // leave a function with that name callable, even in the next unit.
  check("HEX_A64_NEON_DUP", {0x52800000, ret}, {"HEX_A64_NEON_DUP("}, {});
  check("insert", {load, 0x6e0c0400, store, ret}, {"__hex_a64_neon_lane_set", "__hex_a64_neon_lane_get"},
        {"__hex_a64_neon_dup"});
  check("widen", {load, 0x2f08a400, store, ret}, {"__hex_a64_neon_widen"}, {"__hex_a64_neon_xtn"});
  check("truncate_vec", {load, 0x0e212800, store, ret}, {"__hex_a64_neon_xtn"}, {"__hex_a64_neon_widen"});
  check("tbl", {load, 0x4e000000, store, ret}, {"__hex_a64_neon_tbl1"}, {"__hex_a64_neon_tbl_step"});
  check("tbl2", {load, load1, 0x4e002000, store, ret}, {"__hex_a64_neon_tbl_step"}, {"__hex_a64_neon_tbl1"});

  const auto elem = {load, load1, 0x0f809020u, store, ret};
  emit(mode, "__hex_neon_fp_binop", elem, true);
  for (auto name : {"HEX_A64_NEON_FP_BINOP", "HEX_A64_NEON_FP_ELEM"})
    check(name, elem, {"__hex_neon_fp_binop", "__hex_neon_fp_elem"}, {});
  emit(mode, "__hex_mask_u64", {load, 0x2e30a800, store, ret}, true);
  emit(mode, "__hex_a64_fp_to_int", {load, 0x4ea1b800, store, ret}, true);
  // REG-FP-CONVERSION-SYMBOL. A scalar FCVTZS also needs the conversion
  // helper. A function without a conversion may still use this name.
  emit(mode, "__hex_a64_fp_to_int", {0x9e780000, ret}, true);
  emit(mode, "__hex_a64_fp_to_int", {0x52800000, ret});
  check("scalar_convert", {0x9e780000, ret}, {"__hex_a64_fp_to_int"}, {"__hex_neon_fp_unop"});
  check("HEX_A64_FP_TO_INT_VALUE", {load, 0x4ea1b800, store, ret}, {"__hex_a64_fp_to_int"}, {});
  emit(mode, "HEX_A64_NEON_FP_UNOP", elem); // unused guard does not hide a symbol

  namespace fs = std::filesystem;
  const auto old = fs::current_path(), dir = native_exec::make_workspace("hex-dependencies-");
  assert(!dir.empty());
  fs::current_path(dir);
  const char* cc = native_exec::c_compiler();
  assert(cc);
  for (bool reverse : {false, true}) {
    std::ofstream source("checks.c");
    source << chain << live << indirect;
    for (size_t i = 0; i < units.size(); ++i) {
      if (reverse) {
        const auto name = "unit" + std::to_string(i) + ".h";
        std::ofstream header(name);
        header << units[units.size() - i - 1];
        source << "#include \"" << name << "\"\n";
      } else {
        source << units[i];
      }
    }
    source << R"(
#if !defined(HEX_A64_NEON_DUP) || !defined(HEX_A64_NEON_FP_ELEM) || !defined(HEX_A64_FP_TO_INT_VALUE)
#error missing helper definition guard
#endif
#include <assert.h>
#include <string.h>
static unsigned calls;
uint64_t sub_2400(uint64_t a, uint64_t b, uint64_t c) {
  assert(calls++ == 0); return a + b + c;
}
uint64_t sub_2804(uint64_t x) {
  assert(calls++ == 1 && x == 6); return x + 1;
}
int main(void) {
  assert(chain(1, 2, 3) == 0 && calls == 2);
  calls = 0;
  assert(live(1, 2, 3) == 8 && calls == 2);
  assert(HEX_A64_NEON_DUP() == 0);
  float f[4] = {2, -3, 4, -5}, out[4] = {0};
  add_vec(f, out);
  for (int i = 0; i < 4; ++i) assert(out[i] == f[i] * 2);
  HEX_A64_NEON_FP_BINOP(f, out);
  HEX_A64_NEON_FP_ELEM(f, out);
  mul_elem(f, out);
  assert(out[0] == 4 && out[1] == -6 && !out[2] && !out[3]);
  int32_t ints[4];
  assert(scalar_convert(-3.75) == -3);
  HEX_A64_FP_TO_INT_VALUE(f, ints);
  convert(f, ints);
  for (int i = 0; i < 4; ++i) assert(ints[i] == (int32_t)f[i]);
  uint8_t bytes[32], result[32] = {0};
  for (int i = 0; i < 32; ++i) bytes[i] = i;
  max_vec(bytes, result);
  assert(result[0] == 7);
  transfer(bytes, result);
  assert(!memcmp(result, bytes, 4));
  copy_pair(bytes, result);
  assert(!memcmp(result, bytes, 32));
  return 0;
}
)";
    source.close();
    assert(source.good());
    assert(native_exec::run_argv({cc, "-std=gnu11", "-O2", "-Werror=implicit-function-declaration",
          "-Werror=unused-variable", "checks.c", "-o", "checks", "-lm", nullptr}) == 0);
    assert(native_exec::run_argv({"./checks", nullptr}) == 0);
  }
  fs::current_path(old);
  fs::remove_all(dir);
}

}  // namespace

int main() {
  run(IrV2OutputIntent::Display);
  run(IrV2OutputIntent::Recompile);
}
