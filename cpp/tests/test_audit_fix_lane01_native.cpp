#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "arm64_insn_bits.hpp"
#include "hex_abi.hpp"
#include "hex_hexsig.hpp"
#include "hex_region_decomp.hpp"
#include "hex_type_system.hpp"
#include "hex_core/arena.hpp"
#include "../src/targets/arm64_decode.hpp"
#include "../src/targets/x86_64_decomp.hpp"
#include "../src/decompiler/c_emitter.hpp"
#include "../src/decompiler/passes/arm64_simple_emit.hpp"
#include "../src/decompiler/passes/arm64_branch_emit.hpp"
#include "../src/decompiler/user_context.hpp"
#include "../src/decompiler/user_context_apply.hpp"

extern "C" uint32_t hex_scan_high_entropy_windows(
    const uint8_t* data, uint32_t len, uint32_t window_size, uint32_t step,
    uint32_t threshold_x1000, uint32_t* out_pairs, uint32_t max_hits);

// A01-24: LDP/STP pre/post-index writeback sets Rn in gp_write_reg_mask and decode_reg_usage
static void test_a01_24_ldp_stp_writeback() {
  // ldp x0, x1, [x2, #16]! (pre-index: mode=3, opc=2, L=1, rn=2, rt2=1, rt=0)
  const uint32_t ldp_pre = 0xA9C10440u;
  const uint32_t mask_ldp = hex::arm64::gp_write_reg_mask(ldp_pre);
  assert((mask_ldp & (1u << 0u)) != 0u);
  assert((mask_ldp & (1u << 1u)) != 0u);
  assert((mask_ldp & (1u << 2u)) != 0u);

  const hex::arm64::RegUsage u_ldp = hex::arm64::decode_reg_usage(ldp_pre);
  assert((u_ldp.gp_write & (1u << 2u)) != 0u);

  // stp x0, x1, [x2], #16 (post-index: mode=1, opc=2, L=0, rn=2, rt2=1, rt=0)
  const uint32_t stp_post = 0xA8810440u;
  const uint32_t mask_stp = hex::arm64::gp_write_reg_mask(stp_post);
  assert((mask_stp & (1u << 2u)) != 0u);
  assert((mask_stp & (1u << 0u)) == 0u);

  const hex::arm64::RegUsage u_stp = hex::arm64::decode_reg_usage(stp_post);
  assert((u_stp.gp_write & (1u << 2u)) != 0u);
  printf("  [OK] A01-24 LDP/STP writeback\n");
}

// A01-25: scan_arm64_rmw_core must not report false RMW on post-index LDR/STR
static void test_a01_25_post_index_rmw() {
  // ldr w0, [x1], #4  -> 0xB8404420
  // add w0, w0, #1    -> 0x11000400
  // str w0, [x1], #4  -> 0xB8004420
  const uint32_t words[3] = {0xB8404420u, 0x11000400u, 0xB8004420u};
  hex::arm64::RmwHit hits[4];
  hex::arm64::RmwSummary sum{};
  const uint32_t cnt = hex::arm64::scan_arm64_rmw_core(
      reinterpret_cast<const uint8_t*>(words), sizeof(words), hits, 4u, &sum);
  assert(cnt == 0u);
  assert(sum.total == 0u);
  printf("  [OK] A01-25 post-index LDR/STR no false RMW\n");
}

// A01-27: bitfield_struct_scanner uses offset 0 (not post-inc imm9) for post-index LDR
static void test_a01_27_bitfield_post_index() {
  // ldr w0, [x1], #4 -> 0xB8404420
  const uint32_t words[1] = {0xB8404420u};
  HexBitfieldAccess bf[4];
  HexStructFieldCandidate fields[8];
  HexUnionOverlapGroup unions[4];
  HexBitfieldStructSummary sum{};
  const HexStatus st = hex_bitfield_struct_scan(
      reinterpret_cast<const uint8_t*>(words), sizeof(words),
      bf, 4u, fields, 8u, unions, 4u, &sum);
  assert(st == HEX_OK);
  assert(sum.field_count == 1u);
  assert(fields[0].base_reg == 1u);
  assert(fields[0].offset == 0);
  printf("  [OK] A01-27 bitfield_struct_scanner post-index offset=0\n");
}

// A01-31 / A03-01 & A03-02: arm64_decode acquire/release + NEON structure sizes
static void test_a01_31_a03_02_arm64_decode() {
  HexArm64MemAccess mem{};
  // ldar x0, [x1] = 0xc8dffc20
  assert(hex_arm64_memory_access(0xC8DFFC20u, &mem) == 1);
  assert(mem.ordering == HEX_ARM64_ORDER_ACQUIRE);
  assert(mem.acquire == 1u);
  assert(mem.release == 0u);

  // stlr x0, [x1] = 0xc89ffc20
  assert(hex_arm64_memory_access(0xC89FFC20u, &mem) == 1);
  assert(mem.ordering == HEX_ARM64_ORDER_RELEASE);
  assert(mem.acquire == 0u);
  assert(mem.release == 1u);

  // ldaxr x0, [x1] = 0xc85ffc20
  assert(hex_arm64_memory_access(0xC85FFC20u, &mem) == 1);
  assert(mem.acquire == 1u);
  assert(mem.release == 0u);

  // stlxr w2, x0, [x1] = 0xc802fc20
  assert(hex_arm64_memory_access(0xC802FC20u, &mem) == 1);
  assert(mem.acquire == 0u);
  assert(mem.release == 1u);

  // A03-02: LD1 {v0.b}[0], [x0] = 0x0d400000 (single-struct, 1-byte elem, 1 struct -> size=1)
  assert(hex_arm64_memory_access(0x0D400000u, &mem) == 1);
  assert(mem.element_size == 1u);
  assert(mem.size == 1u);

  // A03-02: LD1R {v0.4s}, [x0] = 0x4d40c800 (single-struct replicate, 4-byte elem, 1 struct -> size=4)
  assert(hex_arm64_memory_access(0x4D40C800u, &mem) == 1);
  assert(mem.element_size == 4u);
  assert(mem.size == 4u);

  // A03-02: LD4 {v0.16b-v3.16b}, [x0] = 0x4c400000 (multi-struct, 4x16B -> size=64)
  assert(hex_arm64_memory_access(0x4C400000u, &mem) == 1);
  assert(mem.element_size == 1u);
  assert(mem.size == 64u);
  printf("  [OK] A01-31/A03-01 acquire/release & A03-02 NEON sizes\n");
}

// A02-09: asm_island BLRAA/BLRAAZ clobbers x0..x18 + x30
static void test_a02_09_asm_island_pac_call() {
  // blraaz x8 = 0xD63F091F, blraa x8, x9 = 0xD73F0909
  HexAsmIslandEntry e0{}, e1{};
  assert(hex_asm_island_classify(0x1000ull, 0xD63F091Fu, &e0) == HEX_ASM_ISLAND_PAC);
  assert(hex_asm_island_classify(0x1004ull, 0xD73F0909u, &e1) == HEX_ASM_ISLAND_PAC);
  const uint32_t expected = (1u << 30u) | 0x7FFFFu;
  assert(e0.reg_write_mask == expected);
  assert(e1.reg_write_mask == expected);
  printf("  [OK] A02-09 asm_island PAC BLRAA/BLRAAZ clobber mask\n");
}

// A01-13 & A01-14: c_emitter backward goto label emission + signed cmp/sdiv casts
static void test_a01_13_a01_14_c_emitter() {
  CEmitInst insts[6];
  memset(insts, 0, sizeof(insts));
  insts[0] = {CEMIT_IR_PARAM, 0u, 64u, 0u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0ull, 0x1000ull};
  insts[1] = {CEMIT_IR_PARAM, 0u, 64u, 1u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 1ull, 0x1000ull};
  insts[2] = {CEMIT_IR_CMP, CEMIT_CMP_SLT, 1u, 2u, 0u, 1u, CEMIT_IR_NO_VAL, 0ull, 0x1004ull};
  insts[3] = {CEMIT_IR_CONDBR, 0u, 0u, CEMIT_IR_NO_VAL, 2u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0ull, 0x1008ull};
  insts[4] = {CEMIT_IR_BINOP, CEMIT_BIN_SDIV, 64u, 3u, 0u, 1u, CEMIT_IR_NO_VAL, 0ull, 0x100cull};
  insts[5] = {CEMIT_IR_RET, 0u, 64u, CEMIT_IR_NO_VAL, 3u, CEMIT_IR_NO_VAL, CEMIT_IR_NO_VAL, 0ull, 0x1010ull};

  const uint32_t blk_off[3] = {0u, 4u, 6u};
  const uint32_t succ_off[3] = {0u, 2u, 2u};
  const uint32_t succ_ids[2] = {1u, 0u};

  CEmitFunctionView view{};
  view.func_name = "test_signed_goto";
  view.func_name_len = 16u;
  view.num_blocks = 2u;
  view.entry_block = 0u;
  view.num_insts = 6u;
  view.num_params = 2u;
  view.ret_width = 64u;
  view.ret_is_signed = 1u;
  view.block_inst_off = blk_off;
  view.insts = insts;
  view.succ_off = succ_off;
  view.succ_dst = succ_ids;

  const int32_t rc = hex_decomp_emit_c_ex(&view, 8192u, 0u);
  assert(rc == HEX_OK);
  const char* text = hex_decomp_get_text_ptr();
  assert(text != nullptr);
  assert(strstr(text, "(int64)") != nullptr);
  if (strstr(text, "goto L_bb0;") != nullptr) {
    assert(strstr(text, "L_bb0:") != nullptr);
  }
  printf("  [OK] A01-13/A01-14 c_emitter signed casts & goto label\n");
}

// A01-03 & A01-18: x86_64_decomp width-aware __hex_cmp_w + SUB pre-op + 128-bit DIV/IDIV
static void test_a01_03_a01_18_x86_64_decomp() {
  const uint8_t code1[] = {
      0x83, 0xFF, 0x00, 0x74, 0x07, 0x7C, 0x05,
      0xB8, 0x01, 0x00, 0x00, 0x00, 0xC3,
      0xB8, 0x02, 0x00, 0x00, 0x00, 0xC3};
  assert(hex_engine_decompile_x86_64(code1, sizeof(code1), 0x1000ull, "f1", 2u, 0u, 0u) == HEX_OK);
  const char* c1 = hex_x86_64_decomp_get_text_ptr();
  assert(c1 != nullptr);
  assert(strstr(c1, "__hex_cmp_w = 32;") != nullptr);
  assert(strstr(c1, "(64u - __hex_cmp_w)") != nullptr);

  const uint8_t code2[] = {0x48, 0x29, 0xD8, 0x72, 0x01, 0xC3, 0x31, 0xC0, 0xC3};
  assert(hex_engine_decompile_x86_64(code2, sizeof(code2), 0x2000ull, "f2", 2u, 0u, 0u) == HEX_OK);
  const char* c2 = hex_x86_64_decomp_get_text_ptr();
  assert(c2 != nullptr);
  assert(strstr(c2, "__hex_cmp_r = (uint64)(rbx)") != nullptr);

  const uint8_t code3[] = {0x48, 0xF7, 0xF1, 0xC3};
  assert(hex_engine_decompile_x86_64(code3, sizeof(code3), 0x3000ull, "f3", 2u, 0u, 0u) == HEX_OK);
  const char* c3 = hex_x86_64_decomp_get_text_ptr();
  assert(c3 != nullptr);
  assert(strstr(c3, "unsigned __int128") != nullptr);
  assert(strstr(c3, "<< 64") != nullptr);

  const uint8_t code4[] = {0x48, 0xF7, 0xF9, 0xC3};
  assert(hex_engine_decompile_x86_64(code4, sizeof(code4), 0x4000ull, "f4", 2u, 0u, 0u) == HEX_OK);
  const char* c4 = hex_x86_64_decomp_get_text_ptr();
  assert(c4 != nullptr);
  assert(strstr(c4, "__int128") != nullptr);
  assert(strstr(c4, "<< 64") != nullptr);
  printf("  [OK] A01-03 & A01-18 x86_64_decomp flags & 128-bit div/idiv\n");
}

// A02-07: arm64_simple_emit delegates 32-bit affine cmp (sub w8, w0, #1; cmp w8, #0; csel)
static void test_a02_07_arm64_simple_emit() {
  const uint32_t words[4] = {0x51000408u, 0x7100011Fu, 0x1A82B020u, 0xD65F03C0u};
  uint8_t storage[8192];
  hex::Arena arena;
  arena.init_fixed(storage, sizeof(storage));
  const char* text = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;
  const HexStatus st = hex::decompiler::passes::try_emit_arm64_simple(
      words, 4u, 0x1000ull, "f", 1u, 0u, arena, &text, &len, &lm, &lm_cnt);
  assert(st == HEX_ERR_UNSUPPORTED);
  printf("  [OK] A02-07 arm64_simple_emit 32-bit affine delegates safely\n");
}

// A01-09, A02-05, A02-06: user_context_apply pointer scaling + BSS scratch
static void test_a01_09_a02_05_a02_06_user_context() {
  static hex::decompiler::UserDecompileContext ctx;
  ctx.reset();
  ctx.add_struct_field("MyStruct", 8u, 0u, "f0", 2u, "int", 3u, 4u);
  ctx.add_struct_field("MyStruct", 8u, 4u, "f1", 2u, "int", 3u, 4u);
  ctx.bind_var_struct("p", 1u, "MyStruct", 8u);
  ctx.add_var_type("p", 1u, "MyStruct *", 10u);

  const char* in =
      "int f(MyStruct *p) {\n"
      "  uint64_t v6 = p + 1;\n"
      "  return *(int *)((uintptr_t)v6 + 3);\n"
      "}\n";
  char out[1024];
  uint32_t out_len = 0u;
  assert(hex::decompiler::apply_user_context_to_text(
             ctx, in, static_cast<uint32_t>(strlen(in)), nullptr, 0u, out, sizeof(out), &out_len) == HEX_OK);
  out[out_len] = '\0';
  assert(strstr(out, "p->f1") == nullptr);
  printf("  [OK] A01-09/A02-05/A02-06 user_context_apply pointer arithmetic & BSS\n");
}

// A01-29: crypto_entropy_scanner BSS buffers work cleanly
static void test_a01_29_entropy_bss() {
  uint8_t buf[256];
  for (uint32_t i = 0u; i < 256u; ++i) buf[i] = static_cast<uint8_t>(i);
  uint32_t pairs[8] = {};
  const uint32_t hits = hex_scan_high_entropy_windows(buf, 256u, 64u, 32u, 5000u, pairs, 4u);
  assert(hits > 0u);
  printf("  [OK] A01-29 crypto_entropy_scanner BSS\n");
}

int main() {
  printf("[test_audit_fix_lane01_native]\n");
  test_a01_24_ldp_stp_writeback();
  test_a01_25_post_index_rmw();
  test_a01_27_bitfield_post_index();
  test_a01_31_a03_02_arm64_decode();
  test_a02_09_asm_island_pac_call();
  test_a01_13_a01_14_c_emitter();
  test_a01_03_a01_18_x86_64_decomp();
  test_a02_07_arm64_simple_emit();
  test_a01_09_a02_05_a02_06_user_context();
  test_a01_29_entropy_bss();
  printf("ALL PASSED\n");
  return 0;
}
