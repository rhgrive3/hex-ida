#include "native_exec_workspace.hpp"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <initializer_list>
#include <string>
#include <sys/wait.h>
#include <unistd.h>
#include <vector>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_expr_simplify.hpp"
#include "decompiler/ir/ir_c_validate.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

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

struct MiniIrBuilder {
  IrInst insts[128];
  uint32_t count = 0u;
  uint32_t cur_block = 0u;

  MiniIrBuilder() { std::memset(insts, 0, sizeof(insts)); }

  uint32_t add(IrOp op,
               uint8_t width,
               uint32_t s0 = kNoVal,
               uint32_t s1 = kNoVal,
               uint32_t s2 = kNoVal,
               uint64_t imm = 0ULL,
               uint64_t pc = 0ULL) {
    const uint32_t idx = count++;
    IrInst& ins = insts[idx];
    std::memset(&ins, 0, sizeof(IrInst));
    ins.op = op;
    ins.width = width;
    ins.block = cur_block;
    ins.slot = kNoVal;
    ins.src0 = s0;
    ins.src1 = s1;
    ins.src2 = s2;
    ins.mem_token = kNoVal;
    ins.imm = imm;
    ins.pc = pc;
    ins.var_idx = -1;
    return idx;
  }

  uint32_t param(uint32_t slot, uint8_t width, uint64_t pc = 0ULL) {
    const uint32_t idx = add(OP_PARAM, width, kNoVal, kNoVal, kNoVal, 0ULL, pc);
    insts[idx].slot = slot;
    return idx;
  }

  uint32_t konst(uint64_t val, uint8_t width, uint64_t pc = 0ULL) {
    return add(OP_CONST, width, kNoVal, kNoVal, kNoVal, val, pc);
  }
};

struct FullPipelineFixture {
  MiniIrBuilder b;
  BlockTerm terms[4];
  uint64_t block_addrs[4];
  uint32_t inst_count = 0u;
  hex::decompiler::UserDecompileContext uctx{};
  TilAddrSymbol syms[1];
  TilSymbolTable til{};
  ObjcSelectorEntry sels[1];
  ObjcSelectorTable sel_tbl{};

  void init(bool extend_array_index = true) {
    std::memset(terms, 0, sizeof(terms));
    std::memset(block_addrs, 0, sizeof(block_addrs));
    for (uint32_t i = 0u; i < 4u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }

    // Block 0 (0x1000): params, MBA, magic div / 3, array load, NZCV compare -> if (b1) else (b2)
    b.cur_block = 0u;
    block_addrs[0] = 0x1000ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x1000ULL);  // ctx / self_obj
    const uint32_t p1 = b.param(reg_slot_gp(1u), 32u, 0x1000ULL);  // idx
    const uint32_t p2 = b.param(reg_slot_gp(2u), 64u, 0x1000ULL);  // arr

    // Linear MBA: (p0 ^ p2) + ((p0 & p2) << 1) -> p0 + p2
    const uint32_t xr = b.add(OP_XOR, 64u, p0, p2, kNoVal, 0ULL, 0x1004ULL);
    const uint32_t an = b.add(OP_AND, 64u, p0, p2, kNoVal, 0ULL, 0x1008ULL);
    const uint32_t c1 = b.konst(1ULL, 64u, 0x100CULL);
    const uint32_t sh = b.add(OP_SHL, 64u, an, c1, kNoVal, 0ULL, 0x100CULL);
    const uint32_t mba_sum = b.add(OP_ADD, 64u, xr, sh, kNoVal, 0ULL, 0x1010ULL);

    // Magic unsigned division by 3: ((uint64_t)p1 * 0xAAAAAAABULL) >> 33
    const uint32_t p1z = b.add(OP_ZEXT, 64u, p1, kNoVal, kNoVal, 0ULL, 0x1014ULL);
    const uint32_t m3 = b.konst(0xAAAAAAABULL, 64u, 0x1018ULL);
    const uint32_t mul3 = b.add(OP_MUL, 64u, p1z, m3, kNoVal, 0ULL, 0x101CULL);
    const uint32_t sh33 = b.konst(33ULL, 64u, 0x1020ULL);
    const uint32_t q3 = b.add(OP_LSR, 64u, mul3, sh33, kNoVal, 0ULL, 0x1020ULL);

    // Array load: arr[idx] (4-byte elements)
    // Model real SXTW metadata: the source width is explicitly 32.
    const uint32_t idx64 = extend_array_index
        ? b.add(OP_SEXT, 64u, p1, kNoVal, kNoVal, 32ULL, 0x1024ULL)
        : p1;
    const uint32_t c2 = b.konst(2ULL, 64u, 0x1028ULL);
    const uint32_t off = b.add(OP_SHL, 64u, idx64, c2, kNoVal, 0ULL, 0x1028ULL);
    const uint32_t elem_addr = b.add(OP_ADD, 64u, p2, off, kNoVal, 0ULL, 0x102CULL);
    const uint32_t elem_val = b.add(OP_MEM_LOAD, 32u, elem_addr, kNoVal, kNoVal, 0ULL, 0x1030ULL);
    b.insts[elem_val].mem_bytes = 4u;

    // Compare q3 < p1 (signed LT: ARM64 cond 0xB)
    const uint32_t fl = b.add(OP_FLAG_SUB, 32u, q3, p1, kNoVal, 0ULL, 0x1034ULL);
    terms[0].op = TERM_COND_FLAG;
    terms[0].width = 32u;
    terms[0].cond = 0xBu;  // SLT
    terms[0].val = fl;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = 0x1038ULL;

    // Block 1 (0x1040): ObjC message send [self_obj updateWith:arr] & struct field store self_obj->score = elem_val
    b.cur_block = 1u;
    block_addrs[1] = 0x1040ULL;
    const uint32_t sel_g = b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 0x50001000ULL, 0x1040ULL);
    (void)b.add(OP_CALL, 64u, p0, sel_g, p2, 0x50002000ULL, 0x1044ULL);
    const uint32_t off16 = b.konst(16ULL, 64u, 0x1048ULL);
    const uint32_t fld_addr = b.add(OP_ADD, 64u, p0, off16, kNoVal, 0ULL, 0x1048ULL);
    const uint32_t st = b.add(OP_MEM_STORE, 32u, fld_addr, elem_val, kNoVal, 0ULL, 0x104CULL);
    b.insts[st].mem_bytes = 4u;
    terms[1].op = TERM_BR;
    terms[1].succ_true = 3;
    terms[1].pc = 0x1050ULL;

    // Block 2 (0x1060): else branch writes mba_sum to self_obj->total (offset 24)
    b.cur_block = 2u;
    block_addrs[2] = 0x1060ULL;
    const uint32_t off24 = b.konst(24ULL, 64u, 0x1060ULL);
    const uint32_t fld2_addr = b.add(OP_ADD, 64u, p0, off24, kNoVal, 0ULL, 0x1060ULL);
    const uint32_t st2 = b.add(OP_MEM_STORE, 64u, fld2_addr, mba_sum, kNoVal, 0ULL, 0x1064ULL);
    b.insts[st2].mem_bytes = 8u;
    terms[2].op = TERM_BR;
    terms[2].succ_true = 3;
    terms[2].pc = 0x1068ULL;

    // Block 3 (0x1070): merge & return q3
    b.cur_block = 3u;
    block_addrs[3] = 0x1070ULL;
    terms[3].op = TERM_RET;
    terms[3].val = q3;
    terms[3].pc = 0x1070ULL;

    inst_count = b.count;

    uctx.reset();
    uctx.set_func("process_entity", 14u, "int64_t", 7u);
    uctx.add_var_rename("a1", 2u, "self_obj", 8u);
    uctx.add_var_rename("a2", 2u, "idx", 3u);
    uctx.add_var_rename("a3", 2u, "arr", 3u);
    uctx.bind_var_struct("self_obj", 8u, "Entity", 6u);
    uctx.add_struct_field("Entity", 6u, 16u, "score", 5u, "uint32_t", 8u, 4u);
    uctx.add_struct_field("Entity", 6u, 24u, "total", 5u, "uint64_t", 8u, 8u);

    syms[0] = {0x50002000ULL, "_objc_msgSend", 13u};
    til = {syms, 1u, nullptr, 0u, nullptr, 0u};
    sels[0] = {0x50001000ULL, "updateWith:", 11u};
    sel_tbl = {sels, 1u};
  }
};

static void test_end_to_end_single_arena_pipeline(bool extend_array_index) {
  FullPipelineFixture fx;
  fx.init(extend_array_index);

  static uint8_t arena_buf[512 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = fx.b.insts;
  in.io_inst_count = &fx.inst_count;
  in.inst_cap = 128u;
  in.block_terms = fx.terms;
  in.block_count = 4u;
  in.entry_block = 0u;
  in.block_addrs = fx.block_addrs;
  in.user_ctx = &fx.uctx;
  in.til_syms = &fx.til;
  in.sel_table = &fx.sel_tbl;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;
  cfg.objc_c_syntax = false;

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(!res.arena_oom);
  CHECK(res.arena_bytes_used > 0u);
  CHECK(res.arena_bytes_used <= sizeof(arena_buf));

  // Verify all Phase 5 sub-stages contributed.
  CHECK(res.simplify_stats.mba_simplifications >= 1u);
  CHECK(res.simplify_stats.magic_div_recoveries == 1u);
  CHECK(res.simplify_stats.ptr_array_matches >= 1u);
  CHECK(res.simplify_stats.ptr_field_matches >= 2u);
  CHECK(res.simplify_stats.nzcv_folds == 1u);
  CHECK(res.lowered_objc_swift_count == 1u);
  CHECK(res.structurer.ok);
  CHECK(!res.structurer.degraded_to_goto);
  CHECK(res.structurer.num_if == 1u);

  // Verify C output text contains expected lowered constructs.
  CHECK(res.printed.ok);
  CHECK(res.printed.text != nullptr);
  CHECK(res.printed.text_len > 0u);
  CHECK(std::strstr(res.printed.text, "int64_t process_entity(") != nullptr);
  CHECK(std::strstr(res.printed.text, "self_obj") != nullptr);
  CHECK(std::strstr(res.printed.text, "if (") != nullptr);
  CHECK(std::strstr(res.printed.text, "else") != nullptr);
  CHECK(std::strstr(res.printed.text, "[self_obj updateWith:arr]") != nullptr);
  CHECK(std::strstr(res.printed.text, "self_obj->score") != nullptr);
  CHECK(std::strstr(res.printed.text, "self_obj->total") != nullptr);
  // Renaming the integer register to arr does not make it a C pointer.
  CHECK(std::strstr(res.printed.text, "uint64_t arr)") != nullptr);
  if (extend_array_index) {
    // Indexing by the unsigned displayed parameter would drop SXTW.
    // Z3-proved Rule 4a collapses redundant (int64_t) inside (uint64_t)(int64_t)(int32_t)idx.
    CHECK(std::strstr(res.printed.text, "*(uint32_t*)(arr + ((uint64_t)(int32_t)idx << 2))") != nullptr);
    CHECK(std::strstr(res.printed.text, "((uint32_t*)arr)[idx]") == nullptr);
  } else {
    CHECK(std::strstr(res.printed.text, "((uint32_t*)arr)[idx]") != nullptr);
  }
  CHECK(std::strstr(res.printed.text, "arr[idx]") == nullptr);
  CHECK(std::strstr(res.printed.text, "/ 3") != nullptr);
  CHECK(std::strstr(res.printed.text, "return ") != nullptr);

  // Verify linemap integrity & coverage.
  CHECK(res.printed.linemap != nullptr);
  CHECK(res.printed.linemap_count > 0u);
  bool saw_entry = false;
  bool saw_objc_call = false;
  bool saw_ret = false;
  for (uint32_t i = 0u; i < res.printed.linemap_count; ++i) {
    const HexLineMapEntry& lm = res.printed.linemap[i];
    CHECK(lm.line_no >= 1u && lm.line_no <= res.printed.line_count);
    if (lm.addr == 0x1000ULL) saw_entry = true;
    if (lm.addr == 0x1044ULL) saw_objc_call = true;
    if (lm.addr == 0x1070ULL) saw_ret = true;
  }
  CHECK(saw_entry);
  CHECK(saw_objc_call);
  CHECK(saw_ret);
}

static void test_two_run_byte_determinism() {
  FullPipelineFixture fx1;
  FullPipelineFixture fx2;
  fx1.init();
  fx2.init();

  static uint8_t buf1[512 * 1024];
  static uint8_t buf2[512 * 1024];
  hex::Arena arena1;
  arena1.init_fixed(buf1, sizeof(buf1));
  hex::Arena arena2;
  arena2.init_fixed(buf2, sizeof(buf2));

  IrCBackendInput in1{};
  in1.insts = fx1.b.insts;
  in1.io_inst_count = &fx1.inst_count;
  in1.inst_cap = 128u;
  in1.block_terms = fx1.terms;
  in1.block_count = 4u;
  in1.entry_block = 0u;
  in1.block_addrs = fx1.block_addrs;
  in1.user_ctx = &fx1.uctx;
  in1.til_syms = &fx1.til;
  in1.sel_table = &fx1.sel_tbl;

  IrCBackendInput in2{};
  in2.insts = fx2.b.insts;
  in2.io_inst_count = &fx2.inst_count;
  in2.inst_cap = 128u;
  in2.block_terms = fx2.terms;
  in2.block_count = 4u;
  in2.entry_block = 0u;
  in2.block_addrs = fx2.block_addrs;
  in2.user_ctx = &fx2.uctx;
  in2.til_syms = &fx2.til;
  in2.sel_table = &fx2.sel_tbl;

  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x1000ULL;

  const IrCBackendResult r1 = run_ir_c_backend(arena1, in1, cfg);
  const IrCBackendResult r2 = run_ir_c_backend(arena2, in2, cfg);

  CHECK(r1.ok && r2.ok);
  CHECK(r1.arena_bytes_used == r2.arena_bytes_used);
  CHECK(r1.printed.text_len == r2.printed.text_len);
  CHECK(std::memcmp(r1.printed.text, r2.printed.text, r1.printed.text_len) == 0);
  CHECK(r1.printed.line_count == r2.printed.line_count);
  CHECK(r1.printed.linemap_count == r2.printed.linemap_count);
  for (uint32_t i = 0u; i < r1.printed.linemap_count; ++i) {
    CHECK(r1.printed.linemap[i].line_no == r2.printed.linemap[i].line_no);
    CHECK(r1.printed.linemap[i].addr == r2.printed.linemap[i].addr);
  }
}

static void test_loop_structuring_with_linemap() {
  MiniIrBuilder b;
  BlockTerm terms[3];
  uint64_t addrs[3] = {0x2000ULL, 0x2010ULL, 0x2020ULL};
  std::memset(terms, 0, sizeof(terms));
  for (uint32_t i = 0u; i < 3u; ++i) {
    terms[i].val = kNoVal;
    terms[i].succ_true = -1;
    terms[i].succ_false = -1;
  }

  // B0 (header): cmp a1, a2; if a1 < a2 -> B1 else B2
  b.cur_block = 0u;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x2000ULL);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 32u, 0x2000ULL);
  const uint32_t fl = b.add(OP_FLAG_SUB, 32u, p0, p1, kNoVal, 0ULL, 0x2004ULL);
  terms[0].op = TERM_COND_FLAG;
  terms[0].width = 32u;
  terms[0].cond = 0xBu;  // SLT
  terms[0].val = fl;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  terms[0].pc = 0x2008ULL;

  // B1 (body): call step(a1), back-edge to B0
  b.cur_block = 1u;
  (void)b.add(OP_CALL, 32u, p0, kNoVal, kNoVal, 0x9000ULL, 0x2010ULL);
  terms[1].op = TERM_BR;
  terms[1].succ_true = 0;
  terms[1].pc = 0x2014ULL;

  // B2 (exit): return a1
  b.cur_block = 2u;
  terms[2].op = TERM_RET;
  terms[2].val = p0;
  terms[2].pc = 0x2020ULL;

  uint32_t ic = b.count;
  const TilAddrSymbol syms[] = {{0x9000ULL, "step_fn", 7u}};
  const TilSymbolTable til{syms, 1u, nullptr, 0u, nullptr, 0u};

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 3u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.til_syms = &til;

  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "loop_test";
  cfg.naming.default_func_name_len = 9u;
  cfg.naming.func_addr = 0x2000ULL;

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(res.structurer.num_while >= 1u);
  CHECK(std::strstr(res.printed.text, "while (") != nullptr);
  CHECK(std::strstr(res.printed.text, "step_fn(") != nullptr);
  CHECK(res.printed.linemap_count >= 3u);
}

static void test_swift_abi_and_objc_c_syntax() {
  MiniIrBuilder b;
  BlockTerm terms[1];
  uint64_t addrs[1] = {0x3000ULL};
  std::memset(terms, 0, sizeof(terms));
  terms[0].val = kNoVal;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;

  b.cur_block = 0u;
  const uint32_t x20 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x3000ULL);
  b.insts[x20].slot = reg_slot_gp(20u);  // swift_self
  const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, 0x3000ULL);

  // _swift_retain(x20)
  (void)b.add(OP_CALL, 64u, x20, kNoVal, kNoVal, 0x70001000ULL, 0x3004ULL);
  // _objc_msgSend(x20, "poke:", x0)
  const uint32_t sel_g = b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 0x70002000ULL, 0x3008ULL);
  const uint32_t rv = b.add(OP_CALL, 64u, x20, sel_g, x0, 0x70003000ULL, 0x300CULL);

  terms[0].op = TERM_RET;
  terms[0].val = rv;
  terms[0].pc = 0x3010ULL;

  uint32_t ic = b.count;
  const TilAddrSymbol syms[] = {
      {0x70001000ULL, "_swift_retain", 13u},
      {0x70003000ULL, "_objc_msgSend", 13u},
  };
  const TilSymbolTable til{syms, 2u, nullptr, 0u, nullptr, 0u};
  const ObjcSelectorEntry sels[] = {{0x70002000ULL, "poke:", 5u}};
  const ObjcSelectorTable sel_tbl{sels, 1u};

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.til_syms = &til;
  in.sel_table = &sel_tbl;

  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "_$s4Test3fooyyF";
  cfg.naming.default_func_name_len = 15u;
  cfg.naming.func_addr = 0x3000ULL;
  cfg.objc_c_syntax = true;

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(res.swift_abi.is_swift_abi);
  CHECK(res.swift_abi.uses_swift_self);
  CHECK(res.swift_abi.swift_retain_count == 1u);
  CHECK(res.swift_abi.objc_msgsend_count == 1u);
  CHECK(std::strstr(res.printed.text, "swift_self") != nullptr);
  CHECK(std::strstr(res.printed.text, "objc_msgSend(") != nullptr);
  CHECK(std::strstr(res.printed.text, "\"poke:\"") != nullptr);
}

// #10314: the final two scratch allocations clone the parameter and alias
// names. A one-byte shortfall in either must not publish a partial AST.
static void test_integer_formal_oom() {
  static uint8_t output[512 * 1024], work[512 * 1024];
  hex::Arena out, scratch;
  hex::decompiler::UserDecompileContext ctx{};
  ctx.reset();
  CHECK(ctx.set_func("word_as_u", 9u, "uint64_t", 8u) == HEX_OK);
  ctx.integer_formal_count = 1u;
  ctx.integer_formal_kind[0] = 0x80u | 32u;
  auto render = [&](size_t capacity) {
    out.init_fixed(output, sizeof(output));
    scratch.init_fixed(work, capacity);
    MiniIrBuilder b;
    BlockTerm ret{};
    ret.op = TERM_RET;
    ret.val = b.param(reg_slot_gp(0u), 32u);
    ret.succ_true = ret.succ_false = -1;
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &b.count;
    in.inst_cap = 128u;
    in.block_terms = &ret;
    in.block_count = 1u;
    in.user_ctx = &ctx;
    return run_ir_c_backend(out, scratch, in, {});
  };
  const auto full = render(sizeof(work));
  CHECK(full.ok && !full.arena_oom);
  CHECK(std::strstr(full.printed.text, "uint32_t a1 = (uint32_t)hex_formal_1;"));
  const size_t used = scratch.used();
  for (size_t shortage : {size_t(1), sizeof("a1") + 1u}) {
    const auto limited = render(used - shortage);
    CHECK(!limited.ok && limited.arena_oom);
    CHECK(!limited.func_ast.params && !limited.printed.text);
  }
}

static void test_arena_oom_fails_safely() {
  FullPipelineFixture fx;
  fx.init();

  uint8_t tiny_buf[256];
  hex::Arena tiny_arena;
  tiny_arena.init_fixed(tiny_buf, sizeof(tiny_buf));

  IrCBackendInput in{};
  in.insts = fx.b.insts;
  in.io_inst_count = &fx.inst_count;
  in.inst_cap = 128u;
  in.block_terms = fx.terms;
  in.block_count = 4u;
  in.entry_block = 0u;
  in.block_addrs = fx.block_addrs;

  const IrCBackendResult res = run_ir_c_backend(tiny_arena, in, {});
  CHECK(!res.ok);
  CHECK(res.arena_oom);
}


static void test_null_types_and_call_abi_match_unknown_tables() {
  // 1) FullPipelineFixture
  {
    FullPipelineFixture fx1, fx2;
    fx1.init();
    fx2.init();

    IrType unk_types[128];
    TypeSource unk_srcs[128];
    for (uint32_t i = 0u; i < 128u; ++i) {
      unk_types[i] = IrType::unknown();
      unk_srcs[i] = TypeSource::NONE;
    }
    IrTypeMap tmap{fx2.inst_count, unk_types, unk_srcs};
    SsaCallAbiTable empty_abi{nullptr, 0u};

    static uint8_t buf1[512 * 1024], buf2[512 * 1024];
    hex::Arena a1, a2;
    a1.init_fixed(buf1, sizeof(buf1));
    a2.init_fixed(buf2, sizeof(buf2));

    IrCBackendInput in1{};
    in1.insts = fx1.b.insts;
    in1.io_inst_count = &fx1.inst_count;
    in1.inst_cap = 128u;
    in1.block_terms = fx1.terms;
    in1.block_count = 4u;
    in1.entry_block = 0u;
    in1.block_addrs = fx1.block_addrs;
    in1.user_ctx = &fx1.uctx;
    in1.til_syms = &fx1.til;
    in1.sel_table = &fx1.sel_tbl;

    IrCBackendInput in2 = in1;
    in2.insts = fx2.b.insts;
    in2.io_inst_count = &fx2.inst_count;
    in2.user_ctx = &fx2.uctx;
    in2.til_syms = &fx2.til;
    in2.sel_table = &fx2.sel_tbl;
    in2.types = &tmap;
    in2.call_abi = &empty_abi;

    IrCBackendConfig cfg{};
    cfg.naming.func_addr = 0x1000ULL;

    const IrCBackendResult r1 = run_ir_c_backend(a1, in1, cfg);
    const IrCBackendResult r2 = run_ir_c_backend(a2, in2, cfg);
    CHECK(r1.ok && r2.ok);
    CHECK(r1.partial_call_count == 0u && r2.partial_call_count == 0u);
    // A known selector and real operand values are useful diagnostic text,
    // but neither unknown-table initialization proves the method ABI.
    CHECK(r1.guessed_call_count == 1u && r2.guessed_call_count == 1u);
    CHECK(std::strstr(r1.printed.text, "[self_obj updateWith:arr]") != nullptr);
    CHECK(r1.typed_value_count == 0u);
    CHECK(r2.typed_value_count == 0u);
    CHECK(r1.printed.text_len == r2.printed.text_len);
    CHECK(std::memcmp(r1.printed.text, r2.printed.text, r1.printed.text_len) == 0);
  }

  // 2) Loop input without types/call_abi
  {
    auto run_loop = [](const IrTypeMap* tm, const SsaCallAbiTable* ca, hex::Arena& a) {
      MiniIrBuilder b;
      BlockTerm terms[3];
      uint64_t addrs[3] = {0x2000ULL, 0x2010ULL, 0x2020ULL};
      std::memset(terms, 0, sizeof(terms));
      for (uint32_t i = 0u; i < 3u; ++i) {
        terms[i].val = kNoVal;
        terms[i].succ_true = -1;
        terms[i].succ_false = -1;
      }
      b.cur_block = 0u;
      const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x2000ULL);
      const uint32_t p1 = b.param(reg_slot_gp(1u), 32u, 0x2000ULL);
      const uint32_t fl = b.add(OP_FLAG_SUB, 32u, p0, p1, kNoVal, 0ULL, 0x2004ULL);
      terms[0].op = TERM_COND_FLAG;
      terms[0].width = 32u;
      terms[0].cond = 0xBu;
      terms[0].val = fl;
      terms[0].succ_true = 1;
      terms[0].succ_false = 2;
      terms[0].pc = 0x2008ULL;
      b.cur_block = 1u;
      (void)b.add(OP_CALL, 32u, p0, kNoVal, kNoVal, 0x9000ULL, 0x2010ULL);
      terms[1].op = TERM_BR;
      terms[1].succ_true = 0;
      terms[1].pc = 0x2014ULL;
      b.cur_block = 2u;
      terms[2].op = TERM_RET;
      terms[2].val = p0;
      terms[2].pc = 0x2020ULL;
      uint32_t ic = b.count;
      const TilAddrSymbol syms[] = {{0x9000ULL, "step_fn", 7u}};
      const TilSymbolTable til{syms, 1u, nullptr, 0u, nullptr, 0u};
      IrCBackendInput in{};
      in.insts = b.insts;
      in.io_inst_count = &ic;
      in.inst_cap = 128u;
      in.block_terms = terms;
      in.block_count = 3u;
      in.entry_block = 0u;
      in.block_addrs = addrs;
      in.til_syms = &til;
      in.types = tm;
      in.call_abi = ca;
      IrCBackendConfig cfg{};
      cfg.naming.default_func_name = "loop_test";
      cfg.naming.default_func_name_len = 9u;
      cfg.naming.func_addr = 0x2000ULL;
      return run_ir_c_backend(a, in, cfg);
    };

    IrType unk_types[16];
    TypeSource unk_srcs[16];
    for (uint32_t i = 0u; i < 16u; ++i) {
      unk_types[i] = IrType::unknown();
      unk_srcs[i] = TypeSource::NONE;
    }
    IrTypeMap tmap{16u, unk_types, unk_srcs};
    SsaCallAbiTable empty_abi{nullptr, 0u};

    static uint8_t buf1[256 * 1024], buf2[256 * 1024];
    hex::Arena a1, a2;
    a1.init_fixed(buf1, sizeof(buf1));
    a2.init_fixed(buf2, sizeof(buf2));
    const IrCBackendResult r1 = run_loop(nullptr, nullptr, a1);
    const IrCBackendResult r2 = run_loop(&tmap, &empty_abi, a2);
    CHECK(r1.ok && r2.ok);
    CHECK(r1.printed.text_len == r2.printed.text_len);
    CHECK(std::memcmp(r1.printed.text, r2.printed.text, r1.printed.text_len) == 0);
  }

  // 3) Swift/ObjC input without types/call_abi
  {
    auto run_swift = [](const IrTypeMap* tm, const SsaCallAbiTable* ca, hex::Arena& a) {
      MiniIrBuilder b;
      BlockTerm terms[1];
      uint64_t addrs[1] = {0x3000ULL};
      std::memset(terms, 0, sizeof(terms));
      terms[0].val = kNoVal;
      terms[0].succ_true = -1;
      terms[0].succ_false = -1;
      b.cur_block = 0u;
      const uint32_t x20 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x3000ULL);
      b.insts[x20].slot = reg_slot_gp(20u);
      const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, 0x3000ULL);
      (void)b.add(OP_CALL, 64u, x20, kNoVal, kNoVal, 0x70001000ULL, 0x3004ULL);
      const uint32_t sel_g = b.add(OP_ADDR_GLOBAL, 64u, kNoVal, kNoVal, kNoVal, 0x70002000ULL, 0x3008ULL);
      const uint32_t rv = b.add(OP_CALL, 64u, x20, sel_g, x0, 0x70003000ULL, 0x300CUL);
      terms[0].op = TERM_RET;
      terms[0].val = rv;
      terms[0].pc = 0x3010ULL;
      uint32_t ic = b.count;
      const TilAddrSymbol syms[] = {
          {0x70001000ULL, "_swift_retain", 13u},
          {0x70003000ULL, "_objc_msgSend", 13u},
      };
      const TilSymbolTable til{syms, 2u, nullptr, 0u, nullptr, 0u};
      const ObjcSelectorEntry sels[] = {{0x70002000ULL, "poke:", 5u}};
      const ObjcSelectorTable sel_tbl{sels, 1u};
      IrCBackendInput in{};
      in.insts = b.insts;
      in.io_inst_count = &ic;
      in.inst_cap = 128u;
      in.block_terms = terms;
      in.block_count = 1u;
      in.entry_block = 0u;
      in.block_addrs = addrs;
      in.til_syms = &til;
      in.sel_table = &sel_tbl;
      in.types = tm;
      in.call_abi = ca;
      IrCBackendConfig cfg{};
      cfg.naming.default_func_name = "_$s4Test3fooyyF";
      cfg.naming.default_func_name_len = 15u;
      cfg.naming.func_addr = 0x3000ULL;
      cfg.objc_c_syntax = true;
      return run_ir_c_backend(a, in, cfg);
    };

    IrType unk_types[16];
    TypeSource unk_srcs[16];
    for (uint32_t i = 0u; i < 16u; ++i) {
      unk_types[i] = IrType::unknown();
      unk_srcs[i] = TypeSource::NONE;
    }
    IrTypeMap tmap{16u, unk_types, unk_srcs};
    SsaCallAbiTable empty_abi{nullptr, 0u};

    static uint8_t buf1[256 * 1024], buf2[256 * 1024];
    hex::Arena a1, a2;
    a1.init_fixed(buf1, sizeof(buf1));
    a2.init_fixed(buf2, sizeof(buf2));
    const IrCBackendResult r1 = run_swift(nullptr, nullptr, a1);
    const IrCBackendResult r2 = run_swift(&tmap, &empty_abi, a2);
    CHECK(r1.ok && r2.ok);
    CHECK(r1.printed.text_len == r2.printed.text_len);
    CHECK(std::memcmp(r1.printed.text, r2.printed.text, r1.printed.text_len) == 0);
  }
}

static void test_call_abi_four_arg_prototype_and_partial() {
  MiniIrBuilder b;
  BlockTerm terms[1];
  uint64_t addrs[1] = {0x4000ULL};
  std::memset(terms, 0, sizeof(terms));
  terms[0].val = kNoVal;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;

  b.cur_block = 0u;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x4000ULL);
  const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x4000ULL);
  const uint32_t p2 = b.param(reg_slot_gp(2u), 64u, 0x4000ULL);
  const uint32_t p3 = b.param(reg_slot_gp(3u), 64u, 0x4000ULL);
  const uint32_t call_id = b.add(OP_CALL, 64u, p0, p1, p2, 0x8000ULL, 0x4004ULL);
  terms[0].op = TERM_RET;
  terms[0].pc = 0x4008ULL;

  uint32_t ic = b.count;
  const TilAddrSymbol syms[] = {{0x8000ULL, "f", 1u}};
  const TilSymbolTable til{syms, 1u, nullptr, 0u, nullptr, 0u};

  SsaCallSite site{};
  site.call_inst_id = call_id;
  site.target = 0x8000ULL;
  site.has_proto = true;
  site.abi.ret.kind = hex::decomp::ir::CallReturnKind::VOID;
  site.arg_count = 4u;
  site.arg_value_ids[0] = p0;
  site.arg_value_ids[1] = p1;
  site.arg_value_ids[2] = p2;
  site.arg_value_ids[3] = p3;
  SsaCallAbiTable call_abi{&site, 1u};

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.til_syms = &til;
  in.call_abi = &call_abi;

  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "caller4";
  cfg.naming.default_func_name_len = 7u;
  cfg.naming.func_addr = 0x4000ULL;
  cfg.ret_type = CType::void_t();

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(res.partial_call_count == 0u);
  CHECK(res.guessed_call_count == 0u);
  CHECK(std::strstr(res.printed.text, "f(a1, a2, a3, a4);") != nullptr);

  // An arity inferred from the caller's register setup prints the same call
  // but is a guess, so it is counted as one.
  site.proto_inferred = true;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  const IrCBackendResult res_inferred = run_ir_c_backend(arena, in, cfg);
  CHECK(res_inferred.ok);
  CHECK(res_inferred.partial_call_count == 0u);
  CHECK(res_inferred.guessed_call_count == 1u);
  CHECK(std::strstr(res_inferred.printed.text, "f(a1, a2, a3, a4);") != nullptr);
  site.proto_inferred = false;

  // Also test partial call argument (kNoVal -> "?" and partial_call_count == 1).
  site.arg_value_ids[3] = kNoVal;
  site.partial = true;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  const IrCBackendResult res_partial = run_ir_c_backend(arena, in, cfg);
  CHECK(res_partial.ok);
  CHECK(res_partial.partial_call_count == 1u);
  CHECK(std::strstr(res_partial.printed.text, "f(a1, a2, a3, ?);") != nullptr);
}

static void test_call_abi_double_v0_and_return_type() {
  MiniIrBuilder b;
  BlockTerm terms[1];
  uint64_t addrs[1] = {0x5000ULL};
  std::memset(terms, 0, sizeof(terms));
  terms[0].val = kNoVal;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;

  b.cur_block = 0u;
  const uint32_t v0 = b.param(reg_slot_vec(0u), 64u, 0x5000ULL);
  b.insts[v0].reg_class = REG_CLASS_VEC;
  const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x8100ULL, 0x5004ULL);
  // Use call result twice so it materializes as a local declaration.
  const uint32_t doubled = b.add(OP_FP_ADD, 64u, call_id, call_id, kNoVal, 0ULL, 0x5008ULL);
  b.insts[doubled].reg_class = REG_CLASS_VEC;
  terms[0].op = TERM_RET;
  terms[0].val = doubled;
  terms[0].pc = 0x500CULL;

  uint32_t ic = b.count;
  const TilAddrSymbol syms[] = {{0x8100ULL, "g", 1u}};
  const TilSymbolTable til{syms, 1u, nullptr, 0u, nullptr, 0u};

  SsaCallSite site{};
  site.call_inst_id = call_id;
  site.target = 0x8100ULL;
  site.has_proto = true;
  site.abi.ret.kind = hex::decomp::ir::CallReturnKind::FP_SCALAR;
  site.abi.ret.bits = 64u;
  site.arg_count = 1u;
  site.arg_value_ids[0] = v0;
  SsaCallAbiTable call_abi{&site, 1u};

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.til_syms = &til;
  in.call_abi = &call_abi;

  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "call_g";
  cfg.naming.default_func_name_len = 6u;
  cfg.naming.func_addr = 0x5000ULL;
  cfg.ret_type = CType::f(64u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(res.guessed_call_count == 0u);
  // v0 is the first FP argument register: parameters are named by ABI
  // position (x0 -> a1, v0 -> fa1), not by order of use.
  CHECK(std::strstr(res.printed.text, "g(fa1)") != nullptr);
  CHECK(!res.validate_failed());
  CHECK(std::strstr(res.printed.text, "double ") != nullptr);
  CHECK(res.func_ast.local_count >= 1u);
  CHECK(res.func_ast.locals[0].type.kind == CTYPE_FLOAT);
  CHECK(res.func_ast.locals[0].type.width_bits == 64u);
}

static void test_call_abi_no_proto_guessed_count() {
  MiniIrBuilder b;
  BlockTerm terms[1];
  uint64_t addrs[1] = {0x6000ULL};
  std::memset(terms, 0, sizeof(terms));
  terms[0].val = kNoVal;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;

  b.cur_block = 0u;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x6000ULL);
  const uint32_t call_id = b.add(OP_CALL, 64u, p0, kNoVal, kNoVal, 0x8200ULL, 0x6004ULL);
  terms[0].op = TERM_RET;
  terms[0].val = call_id;
  terms[0].pc = 0x6008ULL;

  uint32_t ic = b.count;
  const TilAddrSymbol syms[] = {{0x8200ULL, "unknown_fn", 10u}};
  const TilSymbolTable til{syms, 1u, nullptr, 0u, nullptr, 0u};

  SsaCallSite site{};
  site.call_inst_id = call_id;
  site.target = 0x8200ULL;
  site.has_proto = false;
  site.partial = true;
  SsaCallAbiTable call_abi{&site, 1u};

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.til_syms = &til;
  in.call_abi = &call_abi;

  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok);
  CHECK(res.guessed_call_count == 1u);
  CHECK(std::strstr(res.printed.text, "unknown_fn(a1)") != nullptr);
}

static void test_type_map_int32_ptr_decl() {
  MiniIrBuilder b;
  BlockTerm terms[1];
  uint64_t addrs[1] = {0x7000ULL};
  std::memset(terms, 0, sizeof(terms));
  terms[0].val = kNoVal;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;

  b.cur_block = 0u;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x7000ULL);
  const uint32_t ld = b.add(OP_MEM_LOAD, 32u, p0, kNoVal, kNoVal, 0ULL, 0x7004ULL);
  b.insts[ld].mem_bytes = 4u;
  terms[0].op = TERM_RET;
  terms[0].val = ld;
  terms[0].pc = 0x7008ULL;

  uint32_t ic = b.count;
  IrType val_types[8];
  TypeSource val_srcs[8];
  for (uint32_t i = 0u; i < 8u; ++i) {
    val_types[i] = IrType::unknown();
    val_srcs[i] = TypeSource::NONE;
  }
  val_types[p0] = parse_c_type("int32_t *");
  val_srcs[p0] = TypeSource::USER_CONTEXT;
  IrTypeMap tmap{ic, val_types, val_srcs};

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.types = &tmap;

  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok);
  CHECK(res.typed_value_count == 1u);
  CHECK(res.func_ast.param_count == 1u);
  CHECK(res.func_ast.params[0].type.kind == CTYPE_INT);
  CHECK(res.func_ast.params[0].type.width_bits == 32u);
  CHECK(res.func_ast.params[0].type.ptr_depth == 1u);
  CHECK(std::strstr(res.printed.text, "int32_t*") != nullptr);
}


static void test_fcmp_float_no_int_cast() {
  MiniIrBuilder b;
  BlockTerm terms[3];
  uint64_t addrs[3] = {0x8000ULL, 0x8010ULL, 0x8020ULL};
  std::memset(terms, 0, sizeof(terms));
  for (uint32_t i = 0u; i < 3u; ++i) {
    terms[i].val = kNoVal;
    terms[i].succ_true = -1;
    terms[i].succ_false = -1;
  }

  b.cur_block = 0u;
  const uint32_t p0 = b.param(reg_slot_vec(0u), 64u, 0x8000ULL);
  b.insts[p0].reg_class = REG_CLASS_VEC;
  const uint32_t p1 = b.param(reg_slot_vec(1u), 64u, 0x8004ULL);
  b.insts[p1].reg_class = REG_CLASS_VEC;
  const uint32_t fcmp = b.add(OP_FP_CMP, 64u, p0, p1, kNoVal, 0ULL, 0x8008ULL);
  terms[0].op = TERM_COND_FLAG;
  terms[0].cond = 0xBu;  // LT -> CMP_SLT on FP_CMP
  terms[0].val = fcmp;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  terms[0].pc = 0x800Cu;

  b.cur_block = 1u;
  const uint32_t c1 = b.konst(1ULL, 64u, 0x8010ULL);
  terms[1].op = TERM_RET;
  terms[1].val = c1;
  terms[1].pc = 0x8014ULL;

  b.cur_block = 2u;
  const uint32_t c0 = b.konst(0ULL, 64u, 0x8020ULL);
  terms[2].op = TERM_RET;
  terms[2].val = c0;
  terms[2].pc = 0x8024ULL;

  uint32_t ic = b.count;
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 3u;
  in.entry_block = 0u;
  in.block_addrs = addrs;

  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok);
  CHECK(res.printed.ok && res.printed.text != nullptr);
  CHECK(std::strstr(res.printed.text, "(int64_t)") == nullptr);
  CHECK(std::strstr(res.printed.text, "(int32_t)") == nullptr);
  CHECK(std::strstr(res.printed.text, "(uint64_t)") == nullptr);
  CHECK(std::strstr(res.printed.text, "(uint32_t)") == nullptr);
  CHECK(std::strstr(res.printed.text, "<") != nullptr || std::strstr(res.printed.text, ">=") != nullptr);
}

static void test_coerce_cmp_u32_width_and_signed_const_and_ptr() {
  // (a) 32-bit unsigned comparison on 64-bit uint64_t params must emit (uint32_t) casts
  {
    MiniIrBuilder b;
    BlockTerm terms[3];
    uint64_t addrs[3] = {0x8100ULL, 0x8110ULL, 0x8120ULL};
    std::memset(terms, 0, sizeof(terms));
    for (uint32_t i = 0u; i < 3u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }
    b.cur_block = 0u;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x8100ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x8104ULL);
    const uint32_t cmp = b.add(OP_FLAG_SUB, 32u, p0, p1, kNoVal, 0ULL, 0x8108ULL);
    terms[0].op = TERM_COND_FLAG;
    terms[0].cond = 0x3u;  // CC/LO -> CMP_ULT (32-bit)
    terms[0].val = cmp;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = 0x810Cu;

    b.cur_block = 1u;
    terms[1].op = TERM_RET;
    terms[1].val = b.konst(1ULL, 64u, 0x8110ULL);
    terms[1].pc = 0x8114ULL;

    b.cur_block = 2u;
    terms[2].op = TERM_RET;
    terms[2].val = b.konst(0ULL, 64u, 0x8120ULL);
    terms[2].pc = 0x8124ULL;

    uint32_t ic = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.entry_block = 0u;
    in.block_addrs = addrs;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(std::strstr(res.printed.text, "(uint32_t)a1") != nullptr);
    CHECK(std::strstr(res.printed.text, "(uint32_t)a2") != nullptr);
  }

  // (b) 32-bit signed comparison against MSB-set constant (0x80000000) must cast const to (int32_t)
  {
    MiniIrBuilder b;
    BlockTerm terms[3];
    uint64_t addrs[3] = {0x8200ULL, 0x8210ULL, 0x8220ULL};
    std::memset(terms, 0, sizeof(terms));
    for (uint32_t i = 0u; i < 3u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }
    b.cur_block = 0u;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x8200ULL);
    const uint32_t msb_k = b.konst(0x80000000ULL, 32u, 0x8204ULL);
    const uint32_t cmp = b.add(OP_FLAG_SUB, 32u, p0, msb_k, kNoVal, 0ULL, 0x8208ULL);
    terms[0].op = TERM_COND_FLAG;
    terms[0].cond = 0xBu;  // LT -> CMP_SLT
    terms[0].val = cmp;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = 0x820Cu;

    b.cur_block = 1u;
    terms[1].op = TERM_RET;
    terms[1].val = b.konst(1ULL, 64u, 0x8210ULL);
    terms[1].pc = 0x8214ULL;

    b.cur_block = 2u;
    terms[2].op = TERM_RET;
    terms[2].val = b.konst(0ULL, 64u, 0x8220ULL);
    terms[2].pc = 0x8224ULL;

    uint32_t ic = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.entry_block = 0u;
    in.block_addrs = addrs;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(std::strstr(res.printed.text, "(int32_t)0x80000000") != nullptr ||
          std::strstr(res.printed.text, "(int32_t)2147483648") != nullptr);
  }

  // (c) W-register comparisons of inferred pointers use the low 32 address bits.
  {
    MiniIrBuilder b;
    BlockTerm terms[3];
    uint64_t addrs[3] = {0x8300ULL, 0x8310ULL, 0x8320ULL};
    std::memset(terms, 0, sizeof(terms));
    for (uint32_t i = 0u; i < 3u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }
    b.cur_block = 0u;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x8300ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x8304ULL);
    const uint32_t cmp = b.add(OP_FLAG_SUB, 32u, p0, p1, kNoVal, 0ULL, 0x8308ULL);
    terms[0].op = TERM_COND_FLAG;
    terms[0].cond = 0xBu;  // LT -> CMP_SLT
    terms[0].val = cmp;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = 0x830Cu;

    b.cur_block = 1u;
    terms[1].op = TERM_RET;
    terms[1].val = b.konst(1ULL, 64u, 0x8310ULL);
    terms[1].pc = 0x8314ULL;

    b.cur_block = 2u;
    terms[2].op = TERM_RET;
    terms[2].val = b.konst(0ULL, 64u, 0x8320ULL);
    terms[2].pc = 0x8324ULL;

    uint32_t ic = b.count;
    IrType val_types[16];
    TypeSource val_srcs[16];
    for (uint32_t i = 0u; i < 16u; ++i) {
      val_types[i] = IrType::unknown();
      val_srcs[i] = TypeSource::NONE;
    }
    val_types[p0] = parse_c_type("int32_t *");
    val_srcs[p0] = TypeSource::USER_CONTEXT;
    val_types[p1] = parse_c_type("int32_t *");
    val_srcs[p1] = TypeSource::USER_CONTEXT;
    IrTypeMap tmap{ic, val_types, val_srcs};

    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.entry_block = 0u;
    in.block_addrs = addrs;
    in.types = &tmap;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(std::strstr(res.printed.text, "(int32_t)(uint64_t)a1") != nullptr);
    CHECK(std::strstr(res.printed.text, "(int32_t)(uint64_t)a2") != nullptr);
    CHECK(!res.validate_failed());
  }
}

// A W-register comparison can have X-register SSA operands. Equality and
// CBZ must compare their low words rather than the recovered full registers.
static void test_word_equality_and_cbz_truncate_x_inputs() {
  for (uint32_t kind = 0u; kind < 4u; ++kind) {
    MiniIrBuilder b;
    BlockTerm terms[3]{};
    uint64_t addrs[3] = {0x9100ULL, 0x9110ULL, 0x9120ULL};
    for (auto& t : terms) {
      t.val = kNoVal;
      t.succ_true = -1;
      t.succ_false = -1;
    }
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addrs[0]);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, addrs[0] + 4u);
    const uint32_t input = kind >= 2u ? b.add(OP_XOR, 32u, p0, p1) : p0;
    const uint32_t rhs = kind == 2u ? b.param(reg_slot_gp(2u), 64u, addrs[0] + 6u) : p1;
    terms[0].op = kind % 2u == 0u ? TERM_COND_FLAG : TERM_COND_ZERO;
    terms[0].width = 32u;
    terms[0].cond = 0u;
    terms[0].val = kind % 2u == 0u ? b.add(OP_FLAG_SUB, 32u, input, rhs) : input;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = addrs[0] + 8u;
    for (uint32_t i = 1u; i < 3u; ++i) {
      b.cur_block = i;
      terms[i].op = TERM_RET;
      terms[i].val = b.konst(i == 1u ? 1ULL : 0ULL, 64u, addrs[i]);
      terms[i].pc = addrs[i];
    }
    uint32_t ic = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.block_addrs = addrs;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(!res.validate_failed());
    if (kind < 2u) {
      CHECK(std::strstr(res.printed.text, "(uint32_t)a1") != nullptr);
      if (kind == 0u) CHECK(std::strstr(res.printed.text, "(uint32_t)a2") != nullptr);
    } else {
      // An explicit cast is required unless simplification materialized the\n      // expression into a real uint32_t local before the condition.\n      if (std::strstr(res.printed.text, "(uint32_t)(") == nullptr) {\n        std::fprintf(stderr, "word expression kind=%u: %s\\n", kind, res.printed.text);\n        CHECK(false);\n      }
    }
  }
}

static void test_cmp_tst_add_sub_lt_zero_signed_cast() {
  const IrOp flag_ops[3] = {OP_FLAG_TST, OP_FLAG_ADD, OP_FLAG_SUB};
  for (uint32_t k = 0u; k < 3u; ++k) {
    MiniIrBuilder b;
    BlockTerm terms[3];
    uint64_t addrs[3] = {0x8400ULL, 0x8410ULL, 0x8420ULL};
    std::memset(terms, 0, sizeof(terms));
    for (uint32_t i = 0u; i < 3u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }
    b.cur_block = 0u;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x8400ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 32u, 0x8404ULL);
    const uint32_t flg = b.add(flag_ops[k], 32u, p0, p1, kNoVal, 0ULL, 0x8408ULL);
    terms[0].op = TERM_COND_FLAG;
    terms[0].cond = 0x4u;  // MI -> *_LT_ZERO
    terms[0].val = flg;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = 0x840Cu;

    b.cur_block = 1u;
    terms[1].op = TERM_RET;
    terms[1].val = b.konst(1ULL, 64u, 0x8410ULL);
    terms[1].pc = 0x8414ULL;

    b.cur_block = 2u;
    terms[2].op = TERM_RET;
    terms[2].val = b.konst(0ULL, 64u, 0x8420ULL);
    terms[2].pc = 0x8424ULL;

    uint32_t ic = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.entry_block = 0u;
    in.block_addrs = addrs;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(std::strstr(res.printed.text, "(int32_t)(") != nullptr);
  }
}

static void test_swift_self_non_struct_and_struct_ptr_field() {
  // (a) Untyped swift_self (uint64_t) must NOT emit ->field_0x; must use typed byte-offset deref
  {
    MiniIrBuilder b;
    BlockTerm terms[1];
    uint64_t addrs[1] = {0x8500ULL};
    std::memset(terms, 0, sizeof(terms));
    terms[0].val = kNoVal;
    terms[0].succ_true = -1;
    terms[0].succ_false = -1;

    b.cur_block = 0u;
    const uint32_t x20 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x8500ULL);
    b.insts[x20].slot = reg_slot_gp(20u);
    const uint32_t c16 = b.konst(16ULL, 64u, 0x8504ULL);
    const uint32_t addr_f = b.add(OP_ADD, 64u, x20, c16, kNoVal, 0ULL, 0x8508ULL);
    const uint32_t ld = b.add(OP_MEM_LOAD, 32u, addr_f, kNoVal, kNoVal, 0ULL, 0x850Cu);
    b.insts[ld].mem_bytes = 4u;
    terms[0].op = TERM_RET;
    terms[0].val = ld;
    terms[0].pc = 0x8510ULL;

    uint32_t ic = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 1u;
    in.entry_block = 0u;
    in.block_addrs = addrs;

    IrCBackendConfig cfg{};
    cfg.naming.func_addr = 0x8500ULL;
    cfg.naming.default_func_name = "$s4Test3FooC3barSiyF";
    cfg.naming.default_func_name_len = 19u;
    cfg.objc_swift.func_name = cfg.naming.default_func_name;
    cfg.objc_swift.func_name_len = cfg.naming.default_func_name_len;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.swift_abi.uses_swift_self);
    CHECK(std::strstr(res.printed.text, "swift_self") != nullptr);
    CHECK(std::strstr(res.printed.text, "->field_0x") == nullptr);
    CHECK(std::strstr(res.printed.text, "uint8_t*") != nullptr);
  }

  // (b) Typed struct pointer (MyNode *) allows ->field_0x10
  {
    MiniIrBuilder b;
    BlockTerm terms[1];
    uint64_t addrs[1] = {0x8550ULL};
    std::memset(terms, 0, sizeof(terms));
    terms[0].val = kNoVal;
    terms[0].succ_true = -1;
    terms[0].succ_false = -1;

    b.cur_block = 0u;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x8550ULL);
    const uint32_t c16 = b.konst(16ULL, 64u, 0x8554ULL);
    const uint32_t addr_f = b.add(OP_ADD, 64u, p0, c16, kNoVal, 0ULL, 0x8558ULL);
    const uint32_t ld = b.add(OP_MEM_LOAD, 32u, addr_f, kNoVal, kNoVal, 0ULL, 0x855Cu);
    b.insts[ld].mem_bytes = 4u;
    terms[0].op = TERM_RET;
    terms[0].val = ld;
    terms[0].pc = 0x8560ULL;

    uint32_t ic = b.count;
    IrType val_types[16];
    TypeSource val_srcs[16];
    for (uint32_t i = 0u; i < 16u; ++i) {
      val_types[i] = IrType::unknown();
      val_srcs[i] = TypeSource::NONE;
    }
    val_types[p0] = parse_c_type("MyNode *");
    val_srcs[p0] = TypeSource::USER_CONTEXT;
    IrTypeMap tmap{ic, val_types, val_srcs};

    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 1u;
    in.entry_block = 0u;
    in.block_addrs = addrs;
    in.types = &tmap;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(std::strstr(res.printed.text, "a1->field_0x10") != nullptr);
  }
}

static void test_self_recursion_c_ident_validation() {
  struct Case {
    const char* name;
    const char* expect_call;
    const char* forbid_call;
  };
  const Case cases[3] = {
      {"-[MyClass doWork:]", "sub_9000(", "-[MyClass doWork:]("},
      {"ns::Foo::run", "sub_9000(", "ns::Foo::run("},
      {"rec_helper", "rec_helper(", "sub_9000("},
  };
  for (uint32_t ci = 0u; ci < 3u; ++ci) {
    MiniIrBuilder b;
    BlockTerm terms[1];
    uint64_t addrs[1] = {0x9000ULL};
    std::memset(terms, 0, sizeof(terms));
    terms[0].val = kNoVal;
    terms[0].succ_true = -1;
    terms[0].succ_false = -1;

    b.cur_block = 0u;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x9000ULL);
    const uint32_t call = b.add(OP_CALL, 64u, p0, kNoVal, kNoVal, 0x9000ULL, 0x9004ULL);
    terms[0].op = TERM_RET;
    terms[0].val = call;
    terms[0].pc = 0x9008ULL;

    uint32_t ic = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 1u;
    in.entry_block = 0u;
    in.block_addrs = addrs;

    IrCBackendConfig cfg{};
    cfg.naming.func_addr = 0x9000ULL;
    cfg.naming.default_func_name = cases[ci].name;
    cfg.naming.default_func_name_len = static_cast<uint32_t>(std::strlen(cases[ci].name));

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    const char* body = std::strchr(res.printed.text, '{');
    CHECK(body != nullptr);
    CHECK(std::strstr(body, cases[ci].expect_call) != nullptr);
    CHECK(std::strstr(body, cases[ci].forbid_call) == nullptr);
  }
}

static void test_self_recursion_fp_gap_uses_operand_width() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET;
  term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0x9000ULL;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
  const uint32_t p1 = b.param(reg_slot_vec(1u), 64u, addr);
  b.insts[p1].reg_class = REG_CLASS_VEC;
  const uint32_t fp = b.add(OP_FP_MOV, 32u, kNoVal, kNoVal, kNoVal, 0x3f800000u, addr + 4u);
  b.insts[fp].subop = FP_MOV_IMM;
  b.insts[fp].reg_class = REG_CLASS_VEC;
  b.insts[fp].vec_subview = VEC_SUB_S;
  const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, addr, addr + 8u);
  const uint32_t args[] = {p0, fp, p1};
  b.insts[call].call_arg_cnt = 3u;
  term.val = call;
  term.pc = addr + 12u;
  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  in.call_args = args; in.call_arg_count = 3u;
  in.code_begin = addr; in.code_end = addr + 16u;
  IrCBackendConfig cfg{};
  cfg.naming.func_addr = addr;
  cfg.naming.default_func_name = "recursive_fp";
  cfg.naming.default_func_name_len = 12u;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.func_ast.param_count == 3u);
  CHECK(res.func_ast.params[1].type.kind == CTYPE_FLOAT);
  CHECK(res.func_ast.params[1].type.width_bits == 32u);
  CHECK(res.func_ast.params[2].type.kind == CTYPE_FLOAT);
  CHECK(res.func_ast.params[2].type.width_bits == 64u);
}

static void test_vector64_typedef_is_emitted() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET; term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0x9100ULL;
  const uint32_t v = b.param(reg_slot_vec(0u), 64u, addr);
  b.insts[v].reg_class = REG_CLASS_VEC;
  // A scalar return is unrelated to the unused vector parameter: the
  // fixture checks the declaration without introducing an invalid cast.
  term.val = b.konst(42u, 64u, addr + 4u); term.pc = addr + 8u;
  IrType types[2] = {IrType::vec(64u), IrType::unknown()};
  TypeSource sources[2] = {TypeSource::ABI, TypeSource::NONE};
  IrTypeMap map{2u, types, sources};
  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  in.types = &map;
  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok);
  const char* def = std::strstr(res.printed.text, "typedef unsigned char hex_vec64_t");
  const char* param = std::strstr(res.printed.text, "hex_vec64_t fa1");
  CHECK(def && param && def < param);
}

static void test_fp_math_emits_math_header_and_shift_masking() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET; term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0xA000ULL;
  const uint32_t px = b.param(reg_slot_gp(0u), 32u, addr);
  const uint32_t py = b.param(reg_slot_gp(1u), 32u, addr);
  const uint32_t pf = b.param(reg_slot_vec(0u), 64u, addr);
  b.insts[pf].reg_class = REG_CLASS_VEC;
  const uint32_t c40 = b.konst(40ULL, 32u, addr + 4u);
  const uint32_t sh_const = b.add(OP_SHL, 32u, px, c40, kNoVal, 0ULL, addr + 8u);
  const uint32_t sh_var = b.add(OP_LSR, 32u, sh_const, py, kNoVal, 0ULL, addr + 12u);
  const uint32_t sq = b.add(OP_FP_SQRT, 64u, pf, kNoVal, kNoVal, 0ULL, addr + 16u);
  b.insts[sq].reg_class = REG_CLASS_VEC;
  const uint32_t sq_u = b.add(OP_FP_FCVTZU, 32u, sq, kNoVal, kNoVal, 64ULL, addr + 20u);
  const uint32_t sum = b.add(OP_ADD, 32u, sh_var, sq_u, kNoVal, 0ULL, addr + 24u);
  term.val = sum;
  term.pc = addr + 28u;

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(32u);
  cfg.printer.emit_stdint_header = true;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.func_ast.arm64_math_header);
  CHECK(std::strstr(res.printed.text, "#include <math.h>\n") != nullptr);
  CHECK(std::strstr(res.printed.text, "sqrt(") != nullptr);
  CHECK(std::strstr(res.printed.text, "<< 8") != nullptr);
  CHECK(std::strstr(res.printed.text, "& 31") != nullptr);
}

// No unrelated sqrt/fma is present to accidentally enable the header.
static void test_fp_minmaxnm_requests_math_header() {
  const IrOp ops[] = {OP_FP_MAXNM, OP_FP_MINNM};
  const uint32_t widths[] = {32u, 64u};
  for (IrOp op : ops) {
    for (uint32_t width : widths) {
      MiniIrBuilder b;
      const uint64_t addr = 0xA000ULL;
      const uint32_t x = b.param(reg_slot_vec(0u), width, addr);
      const uint32_t y = b.param(reg_slot_vec(1u), width, addr);
      b.insts[x].reg_class = REG_CLASS_VEC;
      b.insts[y].reg_class = REG_CLASS_VEC;
      const uint32_t val = b.add(op, width, x, y, kNoVal, 0ULL, addr + 4u);
      b.insts[val].reg_class = REG_CLASS_VEC;
      BlockTerm term{};
      term.op = TERM_RET; term.succ_true = term.succ_false = -1;
      term.val = val; term.pc = addr + 8u;
      uint32_t count = b.count;
      static uint8_t buf[512 * 1024];
      hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
      IrCBackendInput in{};
      in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
      in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
      IrCBackendConfig cfg{};
      const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
      CHECK(res.ok && !res.validate_failed());
      CHECK(res.func_ast.arm64_math_header);
      CHECK(std::strstr(res.printed.text, "#include <math.h>\n") != nullptr);
      const char* name = op == OP_FP_MAXNM ? (width == 32u ? "fmaxf(" : "fmax(")
                                         : (width == 32u ? "fminf(" : "fmin(");
      CHECK(std::strstr(res.printed.text, name) != nullptr);
    }
  }
}

static void test_fp_rint_requests_math_header() {
  const uint32_t widths[] = {32u, 64u};
  for (uint32_t width : widths) {
    MiniIrBuilder b;
    const uint64_t addr = 0xA000ULL;
    const uint32_t x = b.param(reg_slot_vec(0u), width, addr);
    b.insts[x].reg_class = REG_CLASS_VEC;
    const uint32_t val = b.add(OP_FP_RINT, width, x, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[val].reg_class = REG_CLASS_VEC;
    b.insts[val].subop = FP_RINTZ;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    term.val = val; term.pc = addr + 8u;
    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{};
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(res.func_ast.arm64_math_header);
    CHECK(std::strstr(res.printed.text, "#include <math.h>\n") != nullptr);
    CHECK(std::strstr(res.printed.text, width == 32u ? "truncf(" : "trunc(") != nullptr);
  }
}

static void test_unnamed_vec128_wide_decl_uses_u128() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET; term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0xB000ULL;
  const uint32_t src_p = b.param(reg_slot_gp(0u), 64u, addr);
  const uint32_t dst_p = b.param(reg_slot_gp(1u), 64u, addr);
  const uint32_t qld = b.add(OP_MEM_LOAD, 128u, src_p, kNoVal, kNoVal, 0ULL, addr + 4u);
  b.insts[qld].reg_class = REG_CLASS_VEC;
  b.insts[qld].mem_bytes = 16u;
  const uint32_t qst = b.add(OP_MEM_STORE, 128u, dst_p, qld, kNoVal, 0ULL, addr + 8u);
  b.insts[qst].reg_class = REG_CLASS_VEC;
  b.insts[qst].mem_bytes = 16u;
  term.val = b.konst(0ULL, 64u, addr + 12u);
  term.pc = addr + 16u;

  IrType types[5] = {
      IrType::ptr(0u), IrType::ptr(0u), IrType::vec(128u), IrType::unknown(), IrType::unknown()};
  TypeSource sources[5] = {
      TypeSource::ABI, TypeSource::ABI, TypeSource::ABI, TypeSource::NONE, TypeSource::NONE};
  IrTypeMap map{5u, types, sources};

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  in.types = &map;
  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok && !res.validate_failed());
  CHECK(std::strstr(res.printed.text, "unsigned __int128 ") != nullptr);
  CHECK(std::strstr(res.printed.text, "hex_vec128_t") == nullptr);
}

// REG-EXPANDED-OPERANDS: count occurrences, not distinct CExpr addresses.
// A ternary may share its divisor between a guard and the actual division.
static uint32_t expanded_nodes(const CExpr* e, uint32_t depth = 1u) {
  if (!e) return 0u;
  CHECK(depth <= 12u);
  CHECK(!e->arg_count);
  return 1u + expanded_nodes(e->lhs, depth + 1u) + expanded_nodes(e->rhs, depth + 1u) +
         expanded_nodes(e->third, depth + 1u);
}

static void test_expanded_operand_budget() {
  for (bool display : {false, true}) {
    for (uint8_t width : {32u, 64u}) {
      const auto run = [&](IrOp op, uint32_t steps, uint32_t shift, bool narrow) {
        MiniIrBuilder b;
        const uint64_t addr = 0xC000u;
        const uint32_t x = b.param(reg_slot_gp(0u), width, addr);
        const uint32_t rhs = op == OP_ROR ? b.konst(shift, width, addr)
                                           : b.param(reg_slot_gp(1u), width, addr);
        uint32_t cur = x;
        IrType types[128]{};
        TypeSource sources[128]{};
        for (uint32_t i = 0u; i < steps; ++i) {
          const bool rotate = op == OP_ROR;
          cur = b.add(op, width, rotate ? cur : rhs, rotate ? rhs : cur, kNoVal, 0u, addr + i * 4u);
          if (narrow) types[cur] = IrType::uint_n(8u);
        }
        IrTypeMap map{b.count, types, sources};
        BlockTerm term{};
        term.op = TERM_RET;
        term.val = cur;
        term.pc = addr + steps * 4u;
        term.succ_true = term.succ_false = -1;
        static uint8_t buf[1024u * 1024u];
        hex::Arena arena;
        arena.init_fixed(buf, sizeof(buf));
        IrCBackendInput in{};
        in.insts = b.insts; in.io_inst_count = &b.count; in.inst_cap = 128u;
        in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
        if (narrow) in.types = &map;
        IrCBackendConfig cfg{};
        cfg.display_abi_gaps = display;
        cfg.ret_type = CType::u(width);
        const auto res = run_ir_c_backend(arena, in, cfg);
        CHECK(res.ok && !res.validate_failed() && !res.printed.truncated);
        if (steps == 1u || narrow || shift == 0u) {
          CHECK(res.func_ast.local_count == 0u);
          return;
        }
        CHECK(res.func_ast.local_count > 0u && res.func_ast.local_count < steps);
        CHECK(res.printed.text_len < 4096u);
        const CStmt* body = res.func_ast.body;
        CHECK(body && body->stmt_count > 1u);
        for (uint32_t i = 0u; i < body->stmt_count; ++i) {
          const CStmt* stmt = body->stmts[i];
          CHECK(stmt->kind == CSTMT_ASSIGN || stmt->kind == CSTMT_RETURN);
          CHECK(expanded_nodes(stmt->rhs ? stmt->rhs : stmt->expr) <= 48u);
          if (stmt->kind == CSTMT_ASSIGN) {
            CHECK(stmt->expr->type.width_bits == width && !stmt->expr->type.ptr_depth);
            CHECK(stmt->expr->type.kind == CTYPE_UINT || stmt->expr->type.kind == CTYPE_INT);
          }
        }
      };
      for (IrOp op : {OP_ROR, OP_SDIV, OP_UDIV}) {
        run(op, 1u, 5u, false);
        run(op, 11u, 5u, false);
      }
      run(OP_ROR, 11u, 0u, false);
      run(OP_ROR, 3u, 5u, true);  // A uint8_t temporary would lose word bits.
    }
  }
}

static void test_deep_ptr_access_chain_materializes() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET; term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0xC000ULL;
  uint32_t cur = b.param(reg_slot_gp(0u), 64u, addr);
  const uint32_t c8 = b.konst(8ULL, 64u, addr);
  // Build a chain of 55 pointer-offset loads (> kMaxExprBuildDepth=48 if not materialized).
  for (uint32_t step = 0u; step < 55u; ++step) {
    const uint32_t ptr = b.add(OP_ADD, 64u, cur, c8, kNoVal, 0ULL, addr + 4u + step * 4u);
    const uint32_t ld = b.add(OP_MEM_LOAD, 64u, ptr, kNoVal, kNoVal, 0ULL, addr + 4u + step * 4u);
    b.insts[ld].mem_bytes = 8u;
    cur = ld;
  }
  term.val = cur;
  term.pc = addr + 4u + 55u * 4u;

  uint32_t count = b.count;
  static uint8_t buf[1024 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.undeclared_ref_count == 0u);
}


static void test_unequal_offset_sp_phi_materializes_and_declares() {
  MiniIrBuilder b;
  BlockTerm terms[4];
  uint64_t addrs[4] = {0xD000ULL, 0xD010ULL, 0xD020ULL, 0xD030ULL};
  std::memset(terms, 0, sizeof(terms));
  for (uint32_t i = 0u; i < 4u; ++i) {
    terms[i].val = kNoVal;
    terms[i].succ_true = -1;
    terms[i].succ_false = -1;
  }

  b.cur_block = 0u;
  const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0xD000ULL);
  const uint32_t sp0 = b.param(kSlotSP, 64u, 0xD000ULL);
  b.insts[sp0].reg_class = REG_CLASS_SP;
  terms[0].op = TERM_COND_ZERO;
  terms[0].cond = 0u;
  terms[0].val = cond;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  terms[0].pc = 0xD004ULL;

  b.cur_block = 1u;
  const uint32_t c16 = b.konst(16ULL, 64u, 0xD010ULL);
  const uint32_t sp1 = b.add(OP_SUB, 64u, sp0, c16, kNoVal, 0ULL, 0xD014ULL);
  b.insts[sp1].reg_class = REG_CLASS_SP;
  b.insts[sp1].slot = kSlotSP;
  terms[1].op = TERM_BR;
  terms[1].succ_true = 3;
  terms[1].pc = 0xD018ULL;

  b.cur_block = 2u;
  const uint32_t c32 = b.konst(32ULL, 64u, 0xD020ULL);
  const uint32_t sp2 = b.add(OP_SUB, 64u, sp0, c32, kNoVal, 0ULL, 0xD024ULL);
  b.insts[sp2].reg_class = REG_CLASS_SP;
  b.insts[sp2].slot = kSlotSP;
  terms[2].op = TERM_BR;
  terms[2].succ_true = 3;
  terms[2].pc = 0xD028ULL;

  b.cur_block = 3u;
  PhiArg pa[2] = {{1u, sp1}, {2u, sp2}};
  const uint32_t sp_phi = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0xD030ULL);
  b.insts[sp_phi].reg_class = REG_CLASS_SP;
  b.insts[sp_phi].slot = kSlotSP;
  b.insts[sp_phi].phi_off = 0u;
  b.insts[sp_phi].phi_cnt = 2u;
  const uint32_t ld = b.add(OP_MEM_LOAD, 64u, sp_phi, kNoVal, kNoVal, 0ULL, 0xD034ULL);
  b.insts[ld].mem_bytes = 8u;
  terms[3].op = TERM_RET;
  terms[3].val = ld;
  terms[3].pc = 0xD038ULL;

  uint32_t ic = b.count;
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 4u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.phi_args = pa;
  in.phi_arg_count = 2u;

  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok);
  CHECK(res.undeclared_ref_count == 0u);
  CHECK(res.unassigned_phi_count == 0u);
  const IrCValidateResult vres = validate_ir_v2_c_output(res);
  CHECK(vres.ok && vres.undeclared_ref_count == 0u && vres.unassigned_phi_count == 0u);
}

static void test_equal_offset_sp_phi_stays_constant_offset() {
  MiniIrBuilder b;
  BlockTerm terms[4];
  uint64_t addrs[4] = {0xE000ULL, 0xE010ULL, 0xE020ULL, 0xE030ULL};
  std::memset(terms, 0, sizeof(terms));
  for (uint32_t i = 0u; i < 4u; ++i) {
    terms[i].val = kNoVal;
    terms[i].succ_true = -1;
    terms[i].succ_false = -1;
  }

  b.cur_block = 0u;
  const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0xE000ULL);
  const uint32_t sp0 = b.param(kSlotSP, 64u, 0xE000ULL);
  b.insts[sp0].reg_class = REG_CLASS_SP;
  terms[0].op = TERM_COND_ZERO;
  terms[0].cond = 0u;
  terms[0].val = cond;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  terms[0].pc = 0xE004ULL;

  b.cur_block = 1u;
  const uint32_t c16a = b.konst(16ULL, 64u, 0xE010ULL);
  const uint32_t sp1 = b.add(OP_SUB, 64u, sp0, c16a, kNoVal, 0ULL, 0xE014ULL);
  b.insts[sp1].reg_class = REG_CLASS_SP;
  b.insts[sp1].slot = kSlotSP;
  terms[1].op = TERM_BR;
  terms[1].succ_true = 3;
  terms[1].pc = 0xE018ULL;

  b.cur_block = 2u;
  const uint32_t c16b = b.konst(16ULL, 64u, 0xE020ULL);
  const uint32_t sp2 = b.add(OP_SUB, 64u, sp0, c16b, kNoVal, 0ULL, 0xE024ULL);
  b.insts[sp2].reg_class = REG_CLASS_SP;
  b.insts[sp2].slot = kSlotSP;
  terms[2].op = TERM_BR;
  terms[2].succ_true = 3;
  terms[2].pc = 0xE028ULL;

  b.cur_block = 3u;
  PhiArg pa[2] = {{1u, sp1}, {2u, sp2}};
  const uint32_t sp_phi = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0xE030ULL);
  b.insts[sp_phi].reg_class = REG_CLASS_SP;
  b.insts[sp_phi].slot = kSlotSP;
  b.insts[sp_phi].phi_off = 0u;
  b.insts[sp_phi].phi_cnt = 2u;
  const uint32_t ld = b.add(OP_MEM_LOAD, 64u, sp_phi, kNoVal, kNoVal, 0ULL, 0xE034ULL);
  b.insts[ld].mem_bytes = 8u;
  terms[3].op = TERM_RET;
  terms[3].val = ld;
  terms[3].pc = 0xE038ULL;

  uint32_t ic = b.count;
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 4u;
  in.entry_block = 0u;
  in.block_addrs = addrs;
  in.phi_args = pa;
  in.phi_arg_count = 2u;

  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok);
  CHECK(res.undeclared_ref_count == 0u);
  CHECK(res.unassigned_phi_count == 0u);
  CHECK(res.phi_temp_count == 0u);
  CHECK(validate_ir_v2_c_output(res).ok);
}

static void test_truncated_printer_fails_closed() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET;
  term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0xF000ULL;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
  term.val = p0;
  term.pc = addr + 4u;

  uint32_t ic = b.count;
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &ic;
  in.inst_cap = 128u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;

  IrCBackendConfig cfg{};
  cfg.printer.max_text_bytes = 8u;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && res.printed.truncated);
  const IrCValidateResult vres = validate_ir_v2_c_output(res);
  CHECK(!vres.ok && vres.truncated_count == 1u);
}

static void test_call_clobber_v0_fp_and_v0_v3_hfa_returns() {
  // 1) Unprototyped v0 double return (x0 unused).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xD000ULL;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20000ULL, addr);
    const uint32_t v0_cl = b.add(OP_CALL_CLOBBER, 128u, call_id, kNoVal, kNoVal, 0ULL, addr);
    b.insts[v0_cl].reg_class = REG_CLASS_VEC;
    b.insts[v0_cl].subop = CLOBBER_FULL;
    b.insts[v0_cl].vec_subview = VEC_SUB_Q;
    const uint32_t dbl = b.add(OP_FP_ADD, 64u, v0_cl, v0_cl, kNoVal, 0ULL, addr + 4u);
    b.insts[dbl].reg_class = REG_CLASS_VEC;
    term.val = dbl;
    term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::f(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(res.unhandled_op_count == 0u);
    CHECK(std::strstr(res.printed.text, "double ") != nullptr);
    CHECK(std::strstr(res.printed.text, "sub_20000()") != nullptr);
  }

  // 2) Unprototyped v0..v3 HFA 4x double return (e.g. CGRect).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xD100ULL;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20100ULL, addr);
    uint32_t vs[4];
    for (uint32_t r = 0u; r < 4u; ++r) {
      vs[r] = b.add(OP_CALL_CLOBBER, 128u, call_id, kNoVal, kNoVal, r, addr);
      b.insts[vs[r]].reg_class = REG_CLASS_VEC;
      b.insts[vs[r]].subop = CLOBBER_FULL;
      b.insts[vs[r]].vec_subview = VEC_SUB_Q;
    }
    const uint32_t s01 = b.add(OP_FP_ADD, 64u, vs[0], vs[1], kNoVal, 0ULL, addr + 4u);
    b.insts[s01].reg_class = REG_CLASS_VEC;
    const uint32_t s23 = b.add(OP_FP_ADD, 64u, vs[2], vs[3], kNoVal, 0ULL, addr + 8u);
    b.insts[s23].reg_class = REG_CLASS_VEC;
    const uint32_t sum = b.add(OP_FP_ADD, 64u, s01, s23, kNoVal, 0ULL, addr + 12u);
    b.insts[sum].reg_class = REG_CLASS_VEC;
    term.val = sum;
    term.pc = addr + 16u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::f(64u);
    cfg.printer.emit_stdint_header = true;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(res.unhandled_op_count == 0u);
    CHECK(std::strstr(res.printed.text, "hex_ret_f64x4_t") != nullptr);
    CHECK(std::strstr(res.printed.text, ".f0") != nullptr);
    CHECK(std::strstr(res.printed.text, ".f3") != nullptr);
  }
}

static void test_call_clobber_x0_x3_multi_gp_and_scratch_fail_closed() {
  // 1) Positive: x0..x3 multi-register GP return.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xD200ULL;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20200ULL, addr);
    uint32_t xs[4] = {call_id, 0u, 0u, 0u};
    for (uint32_t r = 1u; r < 4u; ++r) {
      xs[r] = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, r, addr);
      b.insts[xs[r]].reg_class = REG_CLASS_GP;
      b.insts[xs[r]].subop = CLOBBER_FULL;
    }
    const uint32_t a01 = b.add(OP_ADD, 64u, xs[0], xs[1], kNoVal, 0ULL, addr + 4u);
    const uint32_t a23 = b.add(OP_ADD, 64u, xs[2], xs[3], kNoVal, 0ULL, addr + 8u);
    const uint32_t sum = b.add(OP_ADD, 64u, a01, a23, kNoVal, 0ULL, addr + 12u);
    term.val = sum;
    term.pc = addr + 16u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_stdint_header = true;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(res.unhandled_op_count == 0u);
    CHECK(std::strstr(res.printed.text, "hex_ret_gp4_t") != nullptr);
    CHECK(std::strstr(res.printed.text, ".r0") != nullptr);
    CHECK(std::strstr(res.printed.text, ".r3") != nullptr);
  }

  // 2) Negative (fail-closed): reading clobbered scratch x9 or v16 after a call MUST fail!
  const uint32_t bad_regs[3] = {9u, 10u, 16u};
  for (uint32_t bad_reg : bad_regs) {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xD300ULL;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20300ULL, addr);
    const bool is_vec = (bad_reg == 16u);
    const uint32_t bad_cl = b.add(OP_CALL_CLOBBER, is_vec ? 128u : 64u, call_id, kNoVal, kNoVal, bad_reg, addr);
    b.insts[bad_cl].reg_class = is_vec ? REG_CLASS_VEC : REG_CLASS_GP;
    b.insts[bad_cl].subop = CLOBBER_FULL;
    if (is_vec) {
      const uint32_t fp = b.add(OP_FP_FCVTZU, 64u, bad_cl, kNoVal, kNoVal, 64ULL, addr + 4u);
      term.val = fp;
    } else {
      term.val = bad_cl;
    }
    term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.unhandled_op_count > 0u);
    CHECK(res.validate_failed());
  }
}

// REG-NEON-FRINT-SIZE: inline NaN handling truncated both the 235 stores
// and the 247-round chain at 262144 bytes. Repeating the raw bit-cast after
// LDR D0,[X1] also truncated 233 FRINTN stores (REG-NEON-FRINT-SCALAR).
static void emit_repeated_frint(std::ofstream& source, const char* name, unsigned count,
                                uint32_t op, bool stores, uint32_t load = 0) {
  std::vector<uint32_t> words;
  if (load) words.push_back(load);
  for (unsigned i = 0; i < count; ++i) {
    words.push_back(op);
    if (stores) words.push_back(0x3d800003u | (i << 10));  // STR Q3,[X0,#16*i]
  }
  words.push_back(0xd65f03c0u);
  std::vector<uint8_t> out_mem(8u << 20), scratch_mem(16u << 20);
  hex::Arena out, scratch;
  out.init_fixed(out_mem.data(), out_mem.size());
  scratch.init_fixed(scratch_mem.data(), scratch_mem.size());
  IrV2Inputs in{};
  in.words = words.data();
  in.word_count = words.size();
  in.base_addr = 0x2000u;
  in.name = name;
  in.name_len = std::strlen(in.name);
  in.output_intent = IrV2OutputIntent::Recompile;
  IrV2Result r{};
  CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK);
  CHECK(r.validate.ok && !r.loss_flags && r.text && r.text_len < 262144u);
  source << r.text << '\n';
}

// REG-NEON-FRINT-SNAN: GCC -O2 returned 0x7f800001 unchanged for
// 0ea18800 d65f03c0. Compare every result bit with the original A64 leaf,
// including quiet payloads, signed zeros, infinities and the cleared .2S top.
static void test_neon_frint_nan_bits() {
  namespace fs = std::filesystem;
  const auto dir = native_exec::make_workspace("hex-frint-nan-");
  CHECK(!dir.empty());
  std::ofstream source(fs::path(dir) / "round.c");
  source << R"(
#include <stdint.h>
#include <stdio.h>
#include <fenv.h>
#ifdef ORACLE
typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));
#endif
)";
  std::string calls;
  for (uint32_t op : {0x0e218800u, 0x0ea18800u, 0x0e219800u, 0x0ea19800u, 0x2e218800u}) {
    for (uint32_t shape : {0u, 0x40000000u, 0x40400000u}) {
      const uint32_t words[] = {op | shape, 0xd65f03c0u};
      char name[24];
      std::snprintf(name, sizeof(name), "round_%08x", words[0]);
      static uint8_t out_mem[256 * 1024], scratch_mem[256 * 1024];
      hex::Arena out, scratch;
      out.init_fixed(out_mem, sizeof(out_mem));
      scratch.init_fixed(scratch_mem, sizeof(scratch_mem));
      IrV2Inputs in{};
      in.words = words;
      in.word_count = 2;
      in.base_addr = 0x2000u;
      in.name = name;
      in.name_len = std::strlen(name);
      in.output_intent = IrV2OutputIntent::Recompile;
      IrV2Result r{};
      CHECK(decompile_arm64_ir_v2(out, scratch, in, &r) == HEX_OK && r.validate.ok && r.text);
      source << "#ifdef ORACLE\nextern hex_vec128_t " << name << "(hex_vec128_t);\n"
             << "__asm__(\".text\\n.global " << name << "\\n" << name
             << ": .inst " << words[0] << "\\nret\");\n"
             << "#else\n" << r.text << "\n#endif\n";
      calls += "  check(" + std::string(name) + ", \"" + name + "\");\n";
    }
  }
  source << "#ifndef ORACLE\n";
  emit_repeated_frint(source, "round_stores", 235, 0x6e218803u, true);
  emit_repeated_frint(source, "round_chain", 247, 0x6e218800u, false);
  emit_repeated_frint(source, "round_scalar", 233, 0x4e218803u, true, 0xfd400020u);
  source << R"(
#endif
typedef union { uint64_t bits[2]; hex_vec128_t v; } Vec;
static void check(hex_vec128_t (*fn)(hex_vec128_t), const char *name) {
  static const volatile Vec inputs[] = {
    {{0xff9234567f800001, 0x7fbfffffff800001}},
    {{0x7fc00000ffea4321, 0xff8000007f800000}},
    {{0x8000000000000000, 0x40200000bf000000}},
    {{0x7f7fffffff7fffff, 0x8000000100000001}},
    {{0x7ff0000000000001, 0xfff7abcdef012345}},
    {{0xfff8000000000000, 0x7ff8123456789abc}},
    {{0x7ff0000000000000, 0xfff0000000000000}},
    {{0x0000000000000000, 0x8000000000000000}},
    {{0xbfe0000000000000, 0x4004000000000000}},
    {{0x7fefffffffffffff, 0x8000000000000001}}
  };
  for (unsigned i = 0; i < sizeof(inputs)/sizeof(*inputs); ++i) {
    // #10308: sNaNs must set invalid even when the quieted bits match.
    if (feclearexcept(FE_ALL_EXCEPT)) __builtin_trap();
    Vec result = {.v = fn(inputs[i].v)};
    const int invalid = !!fetestexcept(FE_INVALID);
    printf("%s %u %d %016llx %016llx\n", name, i, invalid,
           (unsigned long long)result.bits[0], (unsigned long long)result.bits[1]);
  }
}
int main(void) {
#ifndef ORACLE
  Vec input = {{0xff9234567f800001, 0x40200000bf000000}}, stored[235] = {0};
  Vec expected = {{0xffd234567fc00001, 0x40400000bf800000}};
  round_stores(stored, input.v);
  for (unsigned i = 0; i < 235; ++i)
    if (__builtin_memcmp(&stored[i], &expected, 16)) return 1;
  Vec chained = {.v = round_chain(input.v)};
  if (__builtin_memcmp(&chained, &expected, 16)) return 2;
  // The low lanes are sNaN and +2.5. LDR D0 zeros the upper two lanes.
  uint64_t bits = 0x402000007f800001;
  double scalar;
  __builtin_memcpy(&scalar, &bits, 8);
  round_scalar(stored, &scalar);
  for (unsigned i = 0; i < 233; ++i)
    if (stored[i].bits[0] != 0x400000007fc00001 || stored[i].bits[1]) return 3;
#endif
)" << calls << "}\n";
  source.close();
  CHECK(source.good());
  const auto old = fs::current_path();
  fs::current_path(dir);
  const std::string cmd =
      "(if command -v clang-18 >/dev/null; then cc=clang-18; else cc=clang; fi; "
      "aarch64-linux-gnu-gcc -static -O2 -DORACLE round.c -o oracle -lm && "
      "qemu-aarch64 ./oracle > expected && test -s expected && "
      "gcc -O2 round.c -o g -lm && ./g > gcc.out && "
      "$cc -O2 round.c -o c -lm && ./c > clang.out && "
      "diff -U0 expected gcc.out && diff -U0 expected clang.out)";
  const int status = std::system(cmd.c_str());
  fs::current_path(old);
  fs::remove_all(dir);
  CHECK(status == 0);
}

static void test_neon_cluster2_int_bitwise_lane_permute_and_fail_closed() {
  // 1) End-to-end ARM64 words -> decompile_arm64_ir_v2 or SSA+C backend:
  //    MOVI, MVNI, EOR, BIC, BSL, ADD, SUB, NEG, ABS, CNT, REV64, UZP1, ZIP1,
  //    EXT, UXTL, XTN, SHL, USHL, SSHR, CMEQ, CMHI, UADDLV, INS, UMOV, TBL.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE000ULL;
    const uint32_t gp0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t v0 = b.param(reg_slot_vec(0u), 128u, addr);
    b.insts[v0].reg_class = REG_CLASS_VEC;
    const uint32_t v1 = b.param(reg_slot_vec(1u), 128u, addr);
    b.insts[v1].reg_class = REG_CLASS_VEC;

    auto mk_neon = [&](uint8_t subop, uint8_t width, uint8_t arr, uint32_t s0, uint32_t s1, uint32_t s2, uint64_t imm) {
      const uint32_t id = b.add(OP_NEON_INTRINSIC, width, s0, s1, s2, imm, addr + 4u);
      b.insts[id].reg_class = REG_CLASS_VEC;
      b.insts[id].vec_subview = (width == 64u) ? VEC_SUB_D : VEC_SUB_Q;
      b.insts[id].vec_arrangement = arr;
      b.insts[id].subop = subop;
      return id;
    };

    const uint32_t m_bsl = mk_neon(IR_NEON_BSL, 128u, ARR_16B, v0, v1, v0, 0ULL);
    const uint32_t m_add = mk_neon(IR_NEON_ADD, 128u, ARR_4S, m_bsl, v1, kNoVal, 0ULL);
    const uint32_t m_uzp = mk_neon(IR_NEON_UZP1, 128u, ARR_4S, m_add, v0, kNoVal, 0ULL);
    const uint32_t m_ext = mk_neon(IR_NEON_EXT, 128u, ARR_16B, m_uzp, v1, kNoVal, 4ULL);
    const uint32_t m_uxtl = mk_neon(IR_NEON_UXTL, 128u, ARR_8H, m_ext, kNoVal, kNoVal, (0ULL << 16u) | (8ULL << 8u) | 0ULL);
    const uint32_t m_xtn = mk_neon(IR_NEON_XTN, 64u, ARR_8B, kNoVal, m_uxtl, kNoVal, (0ULL << 8u) | 8ULL);
    const uint32_t m_shl = mk_neon(IR_NEON_SHL_IMM, 64u, ARR_8B, m_xtn, kNoVal, kNoVal, (8ULL << 8u) | 1ULL);
    const uint32_t m_cmhi = mk_neon(IR_NEON_CMHI, 64u, ARR_8B, m_shl, v0, kNoVal, 0ULL);
    const uint32_t m_cnt = mk_neon(IR_NEON_CNT, 64u, ARR_8B, m_cmhi, kNoVal, kNoVal, (8ULL << 8u) | 0ULL);
    const uint32_t m_tbl = mk_neon(IR_NEON_TBL, 64u, ARR_8B, v1, m_cnt, kNoVal, 0ULL);
    const uint32_t m_ins = mk_neon(IR_NEON_LANE_INS_GEN, 128u, ARR_NONE, m_tbl, gp0, kNoVal, (32ULL << 16u) | 1ULL);
    const uint32_t m_red = mk_neon(IR_NEON_UADDLV, 64u, ARR_8B, m_ins, kNoVal, kNoVal, (8ULL << 8u) | 0ULL);
    const uint32_t umov = b.add(OP_NEON_INTRINSIC, 64u, m_red, kNoVal, kNoVal, (64ULL << 8u) | 0ULL, addr + 8u);
    b.insts[umov].reg_class = REG_CLASS_GP;
    b.insts[umov].subop = IR_NEON_LANE_UMOV;
    term.val = umov;
    term.pc = addr + 12u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_stdint_header = true;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(res.unhandled_op_count == 0u);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_bin") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_un") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_perm") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_ext") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_widen") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_xtn") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_reduce") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_tbl1") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_lane_set") != nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_neon_lane_get") != nullptr);
  }

  // 2) Negative (fail-closed): unimplemented NEON op (e.g. IR_NEON_FADD or opaque 0xFE) still fails!
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE100ULL;
    const uint32_t v0 = b.param(reg_slot_vec(0u), 128u, addr);
    b.insts[v0].reg_class = REG_CLASS_VEC;
    const uint32_t v1 = b.param(reg_slot_vec(1u), 128u, addr);
    b.insts[v1].reg_class = REG_CLASS_VEC;
    const uint32_t bad = b.add(OP_NEON_INTRINSIC, 128u, v0, v1, kNoVal, 0ULL, addr + 4u);
    b.insts[bad].reg_class = REG_CLASS_VEC;
    b.insts[bad].subop = 0xFEu;
    term.val = bad;
    term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.unhandled_op_count > 0u);
    CHECK(res.validate_failed());
  }
}

static void test_post_call_x8_and_nzcv_clobber_fail_closed() {
  // 1) Post-call x8 OP_CALL_CLOBBER read by indirect tailcall (BL; BR x8) must fail closed.
  {
    MiniIrBuilder b;
    b.cur_block = 0u;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20000ULL, 0x9000ULL);
    const uint32_t clob_x8 = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, 0x9000ULL);
    b.insts[clob_x8].slot = reg_slot_gp(8u);
    b.insts[clob_x8].subop = CLOBBER_FULL;
    const uint32_t tail_id = b.add(OP_TAILCALL, 64u, clob_x8, kNoVal, kNoVal, 0ULL, 0x9004ULL);
    b.insts[tail_id].subop = 1u;

    BlockTerm term{};
    term.op = TERM_TAILCALL;
    term.val = tail_id;
    term.succ_true = -1;
    term.succ_false = -1;
    term.pc = 0x9004ULL;
    uint64_t addr = 0x9000ULL;
    uint32_t ic = b.count;

    static uint8_t arena_buf[128 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(res.unhandled_op_count > 0u);

    arena.reset();
    IrCBackendConfig config{};
    config.display_abi_gaps = true;
    const auto display = run_ir_c_backend(arena, in, config);
    CHECK(display.ok && display.func_ast.arm64_post_call_gp_helper);
    CHECK(validate_ir_v2_c_output(display, IrV2OutputIntent::Display).ok);
    CHECK(!validate_ir_v2_c_output(display, IrV2OutputIntent::Recompile).ok);
  }

  // 2) Post-call NZCV OP_CALL_CLOBBER read by TERM_COND_FLAG (BL; B.EQ) must fail closed.
  {
    MiniIrBuilder b;
    b.cur_block = 0u;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20100ULL, 0x9100ULL);
    const uint32_t clob_nzcv = b.add(OP_CALL_CLOBBER, 32u, call_id, kNoVal, kNoVal, 0ULL, 0x9100ULL);
    b.insts[clob_nzcv].reg_class = REG_CLASS_FLAGS;
    b.insts[clob_nzcv].slot = kSlotFlags;
    b.insts[clob_nzcv].subop = CLOBBER_FULL;

    BlockTerm terms[3]{};
    uint64_t addrs[3] = {0x9100ULL, 0x9110ULL, 0x9120ULL};
    for (uint32_t i = 0u; i < 3u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }
    terms[0].op = TERM_COND_FLAG;
    terms[0].cond = 0u;  // EQ
    terms[0].val = clob_nzcv;
    terms[0].succ_true = 1;
    terms[0].succ_false = 2;
    terms[0].pc = 0x9104ULL;

    b.cur_block = 1u;
    terms[1].op = TERM_RET;
    terms[1].val = b.konst(1ULL, 64u, 0x9110ULL);
    terms[1].pc = 0x9114ULL;

    b.cur_block = 2u;
    terms[2].op = TERM_RET;
    terms[2].val = b.konst(0ULL, 64u, 0x9120ULL);
    terms[2].pc = 0x9124ULL;

    uint32_t ic = b.count;
    static uint8_t arena_buf[128 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &ic;
    in.inst_cap = 128u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.block_addrs = addrs;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(res.unhandled_op_count > 0u);
  }
}

void test_unprototyped_call_return_plan_extern_and_cast() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET; term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0xD400ULL;
  const uint32_t c1 = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20400ULL, addr);
  const uint32_t c2 = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20400ULL, addr + 4u);
  const uint32_t x1 = b.add(OP_CALL_CLOBBER, 64u, c2, kNoVal, kNoVal, 1u, addr + 4u);
  b.insts[x1].reg_class = REG_CLASS_GP;
  b.insts[x1].subop = CLOBBER_FULL;
  const uint32_t s1 = b.add(OP_ADD, 64u, c1, c2, kNoVal, 0ULL, addr + 8u);
  const uint32_t s2 = b.add(OP_ADD, 64u, s1, x1, kNoVal, 0ULL, addr + 12u);
  term.val = s2;
  term.pc = addr + 16u;

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);
  cfg.printer.emit_stdint_header = true;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && !res.validate_failed());
  CHECK(std::strstr(res.printed.text, "extern uint64_t sub_20400();") != nullptr);
  CHECK(std::strstr(res.printed.text, "hex_ret_gp2_t (*)") != nullptr);
}

void test_nul_custom_type_name_sanitized() {
  MiniIrBuilder b;
  BlockTerm term{};
  term.op = TERM_RET; term.succ_true = term.succ_false = -1;
  const uint64_t addr = 0xD500ULL;
  const uint32_t p0 = b.add(OP_PARAM, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr);
  b.insts[p0].reg_class = REG_CLASS_GP;
  b.insts[p0].slot = reg_slot_gp(0u);
  term.val = p0;
  term.pc = addr + 4u;

  IrType bad_ptr = IrType::ptr(1u);
  bad_ptr.name_len = 1u;
  bad_ptr.name[0] = '\0';

  IrType types[4]{};
  TypeSource srcs[4]{};
  types[0] = bad_ptr;
  srcs[0] = TypeSource::INFERRED;
  IrTypeMap tmap{b.count, types, srcs};

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
  in.types = &tmap;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(64u);
  cfg.printer.emit_stdint_header = true;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.printed.text_len > 0u);
  CHECK(std::memchr(res.printed.text, '\0', res.printed.text_len) == nullptr);
}

static void test_self_recursion_callee_saved_in_param_positive_and_fail_closed() {
  // Positive: self reads OP_CALLEE_SAVED(x19) -> in_x19 param, and self_call passes live snap->gp[19].
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x1000ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x1000ULL);
    const uint32_t cs19 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x1004ULL);
    b.insts[cs19].slot = reg_slot_gp(19u);
    const uint32_t c1 = b.konst(1ULL, 64u, 0x1008ULL);
    const uint32_t sub = b.add(OP_SUB, 64u, p0, c1, kNoVal, 0ULL, 0x100CULL);
    const uint32_t call = b.add(OP_CALL, 64u, sub, kNoVal, kNoVal, 0x1000ULL, 0x1010ULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 1u;
    uint32_t call_args[1] = {sub};
    const uint32_t sum = b.add(OP_ADD, 64u, call, cs19, kNoVal, 0ULL, 0x1014ULL);
    term.val = sum;
    term.pc = 0x1018ULL;

    SsaCallRegSnapshot snap{};
    snap.call_inst = call;
    for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) snap.gp[r] = kNoVal;
    for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) snap.vec[v] = kNoVal;
    snap.gp[0] = sub;
    snap.gp[19] = cs19;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 1u;
    in.call_snaps = &snap;
    in.call_snap_count = 1u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x1000ULL;
    in.code_end = 0x1020ULL;

    IrCBackendConfig cfg{};
    cfg.ret_type = CType::i(64u);
    cfg.naming.default_func_name = "rec_fn";
    cfg.naming.default_func_name_len = 6u;
    cfg.naming.func_addr = 0x1000ULL;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unknown_arg_count == 0u);
    CHECK(res.func_ast.param_count == 2u);
    CHECK(std::strstr(res.printed.text, "uint64_t in_x19") != nullptr);
    CHECK(std::strstr(res.printed.text, "rec_fn(") != nullptr);
    CHECK(std::strstr(res.printed.text, "in_x19)") != nullptr);
  }

  // Negative fail-closed: snap->gp[19] == kNoVal -> must increment unknown_arg_count.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x1000ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x1000ULL);
    const uint32_t cs19 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x1004ULL);
    b.insts[cs19].slot = reg_slot_gp(19u);
    const uint32_t c1 = b.konst(1ULL, 64u, 0x1008ULL);
    const uint32_t sub = b.add(OP_SUB, 64u, p0, c1, kNoVal, 0ULL, 0x100CULL);
    const uint32_t call = b.add(OP_CALL, 64u, sub, kNoVal, kNoVal, 0x1000ULL, 0x1010ULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 1u;
    uint32_t call_args[1] = {sub};
    const uint32_t sum = b.add(OP_ADD, 64u, call, cs19, kNoVal, 0ULL, 0x1014ULL);
    term.val = sum;
    term.pc = 0x1018ULL;

    SsaCallRegSnapshot snap{};
    snap.call_inst = call;
    for (uint32_t r = 0u; r < kCallSnapGpRegs; ++r) snap.gp[r] = kNoVal;
    for (uint32_t v = 0u; v < kCallSnapVecRegs; ++v) snap.vec[v] = kNoVal;
    snap.gp[0] = sub;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 1u;
    in.call_snaps = &snap;
    in.call_snap_count = 1u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x1000ULL;
    in.code_end = 0x1020ULL;

    IrCBackendConfig cfg{};
    cfg.ret_type = CType::i(64u);
    cfg.naming.default_func_name = "rec_fn_missing";
    cfg.naming.default_func_name_len = 14u;
    cfg.naming.func_addr = 0x1000ULL;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unknown_arg_count > 0u);
  }
}

static void test_self_recursion_vec128_match_and_fp_mismatch_fail_closed() {
  // Positive: hex_vec128_t param + hex_vec128_t recursive arg -> unknown_arg_count == 0.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2000ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x2000ULL);
    const uint32_t v0 = b.param(reg_slot_vec(0u), 128u, 0x2004ULL);
    b.insts[v0].reg_class = REG_CLASS_VEC;
    const uint32_t call = b.add(OP_CALL, 64u, p0, v0, kNoVal, 0x2000ULL, 0x2008ULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 2u;
    uint32_t call_args[2] = {p0, v0};
    term.val = call;
    term.pc = 0x200CULL;

    IrType types[3] = {IrType::unknown(), IrType::vec(128u), IrType::unknown()};
    TypeSource sources[3] = {TypeSource::ABI, TypeSource::ABI, TypeSource::ABI};
    IrTypeMap map{3u, types, sources};

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x2000ULL;
    in.code_end = 0x2010ULL;
    in.types = &map;

    IrCBackendConfig cfg{};
    cfg.ret_type = CType::i(64u);
    cfg.naming.default_func_name = "vec_rec";
    cfg.naming.default_func_name_len = 7u;
    cfg.naming.func_addr = 0x2000ULL;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unknown_arg_count == 0u);
    CHECK(std::strstr(res.printed.text, "unsigned __int128") != nullptr);
  }

  // Negative fail-closed: double param (64u) called with float arg (32u) -> must fail closed.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2100ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x2100ULL);
    const uint32_t d0 = b.param(reg_slot_vec(0u), 64u, 0x2104ULL);
    b.insts[d0].reg_class = REG_CLASS_VEC;
    const uint32_t f32 = b.konst(0x3f800000ULL, 32u, 0x2108ULL);
    b.insts[f32].reg_class = REG_CLASS_VEC;
    const uint32_t call = b.add(OP_CALL, 64u, p0, f32, kNoVal, 0x2100ULL, 0x210CULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 2u;
    uint32_t call_args[2] = {p0, f32};
    term.val = call;
    term.pc = 0x2110ULL;

    IrType types[4] = {IrType::unknown(), IrType::float64(), IrType::float32(), IrType::unknown()};
    TypeSource sources[4] = {TypeSource::ABI, TypeSource::ABI, TypeSource::ABI, TypeSource::ABI};
    IrTypeMap map{4u, types, sources};

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x2100ULL;
    in.code_end = 0x2120ULL;
    in.types = &map;

    IrCBackendConfig cfg{};
    cfg.ret_type = CType::i(64u);
    cfg.naming.default_func_name = "fp_mismatch_rec";
    cfg.naming.default_func_name_len = 15u;
    cfg.naming.func_addr = 0x2100ULL;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unknown_arg_count > 0u);
  }
}

static void test_unused_phi_with_call_clobber_x8_is_skipped() {
  MiniIrBuilder b;
  const uint64_t addr0 = 0xD000ULL;
  const uint64_t addr1 = 0xD010ULL;
  const uint64_t addr2 = 0xD020ULL;
  b.cur_block = 0u;
  const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, addr0);
  const uint32_t x8_pre = b.konst(42ULL, 64u, addr0);

  b.cur_block = 1u;
  const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xE000ULL, addr1);
  b.insts[call_id].reg_class = REG_CLASS_GP;
  const uint32_t x8_clob = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, addr1);
  b.insts[x8_clob].reg_class = REG_CLASS_GP;
  b.insts[x8_clob].subop = CLOBBER_FULL;

  b.cur_block = 2u;
  PhiArg phi_args[2] = {{0u, x8_pre}, {1u, x8_clob}};
  const uint32_t phi_id = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr2);
  b.insts[phi_id].reg_class = REG_CLASS_GP;
  b.insts[phi_id].slot = reg_slot_gp(8u);
  b.insts[phi_id].phi_off = 0u;
  b.insts[phi_id].phi_cnt = 2u;

  const uint32_t ret_v = b.konst(0ULL, 64u, addr2);

  BlockTerm terms[3]{};
  terms[0].op = TERM_COND_ZERO; terms[0].val = x0; terms[0].cond = 0u;
  terms[0].succ_true = 2; terms[0].succ_false = 1; terms[0].pc = addr0 + 4u;
  terms[1].op = TERM_BR; terms[1].succ_true = 2; terms[1].succ_false = -1; terms[1].pc = addr1 + 4u;
  terms[2].op = TERM_RET; terms[2].val = ret_v; terms[2].succ_true = terms[2].succ_false = -1;
  terms[2].pc = addr2 + 4u;
  uint64_t addrs[3] = {addr0, addr1, addr2};

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.phi_args = phi_args; in.phi_arg_count = 2u;
  in.block_terms = terms; in.block_count = 3u; in.block_addrs = addrs;
  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.unhandled_op_count == 0u);
}

static void test_live_x8_post_call_clobber_fails_closed() {
  // Case 1: direct read of x8 after an unannotated call must fail closed.
  {
    MiniIrBuilder b;
    const uint64_t addr = 0xE000ULL;
    b.cur_block = 0u;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xF000ULL, addr);
    b.insts[call_id].reg_class = REG_CLASS_GP;
    const uint32_t x8_clob = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, addr);
    b.insts[x8_clob].reg_class = REG_CLASS_GP;
    b.insts[x8_clob].subop = CLOBBER_FULL;
    const uint32_t c1 = b.konst(1ULL, 64u, addr + 4u);
    const uint32_t sum = b.add(OP_ADD, 64u, x8_clob, c1, kNoVal, 0ULL, addr + 4u);

    BlockTerm term{};
    term.op = TERM_RET; term.val = sum; term.succ_true = term.succ_false = -1;
    term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.validate_failed());
    CHECK(res.unhandled_op_count > 0u);
  }

  // Case 2: live OP_PHI merging pre-call x8 and post-call OP_CALL_CLOBBER(x8) must fail closed.
  {
    MiniIrBuilder b;
    const uint64_t addr0 = 0xE100ULL;
    const uint64_t addr1 = 0xE110ULL;
    const uint64_t addr2 = 0xE120ULL;
    b.cur_block = 0u;
    const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, addr0);
    const uint32_t x8_pre = b.konst(42ULL, 64u, addr0);

    b.cur_block = 1u;
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xF000ULL, addr1);
    b.insts[call_id].reg_class = REG_CLASS_GP;
    const uint32_t x8_clob = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, addr1);
    b.insts[x8_clob].reg_class = REG_CLASS_GP;
    b.insts[x8_clob].subop = CLOBBER_FULL;

    b.cur_block = 2u;
    PhiArg phi_args[2] = {{0u, x8_pre}, {1u, x8_clob}};
    const uint32_t phi_id = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr2);
    b.insts[phi_id].reg_class = REG_CLASS_GP;
    b.insts[phi_id].slot = reg_slot_gp(8u);
    b.insts[phi_id].phi_off = 0u;
    b.insts[phi_id].phi_cnt = 2u;

    BlockTerm terms[3]{};
    terms[0].op = TERM_COND_ZERO; terms[0].val = x0; terms[0].cond = 0u;
    terms[0].succ_true = 2; terms[0].succ_false = 1; terms[0].pc = addr0 + 4u;
    terms[1].op = TERM_BR; terms[1].succ_true = 2; terms[1].succ_false = -1; terms[1].pc = addr1 + 4u;
    terms[2].op = TERM_RET; terms[2].val = phi_id; terms[2].succ_true = terms[2].succ_false = -1;
    terms[2].pc = addr2 + 4u;
    uint64_t addrs[3] = {addr0, addr1, addr2};

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.phi_args = phi_args; in.phi_arg_count = 2u;
    in.block_terms = terms; in.block_count = 3u; in.block_addrs = addrs;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.validate_failed());
    CHECK(res.unhandled_op_count > 0u);
  }
}

static void test_unproven_flags_post_call_clobber_fails_closed() {
  MiniIrBuilder b;
  const uint64_t addr0 = 0xF100ULL;
  const uint64_t addr1 = 0xF110ULL;
  const uint64_t addr2 = 0xF120ULL;
  b.cur_block = 0u;
  const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xF800ULL, addr0);
  b.insts[call_id].reg_class = REG_CLASS_GP;
  const uint32_t nzcv_clob = b.add(OP_CALL_CLOBBER, 32u, call_id, kNoVal, kNoVal, 0ULL, addr0);
  b.insts[nzcv_clob].reg_class = REG_CLASS_FLAGS;
  b.insts[nzcv_clob].slot = kSlotFlags;
  b.insts[nzcv_clob].subop = CLOBBER_FULL;

  b.cur_block = 1u;
  const uint32_t c1 = b.konst(1ULL, 64u, addr1);
  b.cur_block = 2u;
  const uint32_t c2 = b.konst(2ULL, 64u, addr2);

  BlockTerm terms[3]{};
  terms[0].op = TERM_COND_FLAG; terms[0].val = nzcv_clob; terms[0].cond = 0u;  // EQ
  terms[0].succ_true = 1; terms[0].succ_false = 2; terms[0].pc = addr0 + 4u;
  terms[1].op = TERM_RET; terms[1].val = c1; terms[1].succ_true = terms[1].succ_false = -1;
  terms[1].pc = addr1 + 4u;
  terms[2].op = TERM_RET; terms[2].val = c2; terms[2].succ_true = terms[2].succ_false = -1;
  terms[2].pc = addr2 + 4u;
  uint64_t addrs[3] = {addr0, addr1, addr2};

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.block_terms = terms; in.block_count = 3u; in.block_addrs = addrs;
  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.validate_failed());
  CHECK(res.unhandled_op_count > 0u);
}

static void test_dead_self_looping_phi_cycle_is_skipped() {
  // Dead 2-node loop-carried OP_PHI cycle referencing OP_CALL_CLOBBER(x8) must be skipped.
  MiniIrBuilder b;
  const uint64_t addr0 = 0xD200ULL;
  const uint64_t addr1 = 0xD210ULL;
  const uint64_t addr2 = 0xD220ULL;
  b.cur_block = 0u;
  const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, addr0);
  const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xE000ULL, addr0 + 4u);
  b.insts[call_id].reg_class = REG_CLASS_GP;
  const uint32_t x8_clob = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, addr0 + 4u);
  b.insts[x8_clob].reg_class = REG_CLASS_GP;
  b.insts[x8_clob].subop = CLOBBER_FULL;

  b.cur_block = 1u;
  const uint32_t phi1 = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr1);
  b.insts[phi1].reg_class = REG_CLASS_GP;
  b.insts[phi1].slot = reg_slot_gp(8u);

  const uint32_t phi2 = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr1);
  b.insts[phi2].reg_class = REG_CLASS_GP;
  b.insts[phi2].slot = reg_slot_gp(9u);

  PhiArg phi_args[4] = {
      {0u, x8_clob}, {1u, phi2},
      {0u, x8_clob}, {1u, phi1},
  };
  b.insts[phi1].phi_off = 0u; b.insts[phi1].phi_cnt = 2u;
  b.insts[phi2].phi_off = 2u; b.insts[phi2].phi_cnt = 2u;

  b.cur_block = 2u;
  const uint32_t ret_v = b.konst(0ULL, 64u, addr2);

  BlockTerm terms[3]{};
  terms[0].op = TERM_BR; terms[0].succ_true = 1; terms[0].succ_false = -1; terms[0].pc = addr0 + 8u;
  terms[1].op = TERM_COND_ZERO; terms[1].val = x0; terms[1].cond = 0u;
  terms[1].succ_true = 2; terms[1].succ_false = 1; terms[1].pc = addr1 + 4u;
  terms[2].op = TERM_RET; terms[2].val = ret_v; terms[2].succ_true = terms[2].succ_false = -1;
  terms[2].pc = addr2 + 4u;
  uint64_t addrs[3] = {addr0, addr1, addr2};

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
  in.phi_args = phi_args; in.phi_arg_count = 4u;
  in.block_terms = terms; in.block_count = 3u; in.block_addrs = addrs;
  const IrCBackendResult res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.unhandled_op_count == 0u);
}

static void test_live_self_looping_phi_cycle_fails_closed() {
  // Case 1: self-looping OP_PHI(OP_CALL_CLOBBER(x8), self) consumed by TERM_RET must fail closed.
  {
    MiniIrBuilder b;
    const uint64_t addr0 = 0xD300ULL;
    const uint64_t addr1 = 0xD310ULL;
    const uint64_t addr2 = 0xD320ULL;
    b.cur_block = 0u;
    const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, addr0);
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xE000ULL, addr0 + 4u);
    b.insts[call_id].reg_class = REG_CLASS_GP;
    const uint32_t x8_clob = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, addr0 + 4u);
    b.insts[x8_clob].reg_class = REG_CLASS_GP;
    b.insts[x8_clob].subop = CLOBBER_FULL;

    b.cur_block = 1u;
    const uint32_t phi = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr1);
    b.insts[phi].reg_class = REG_CLASS_GP;
    b.insts[phi].slot = reg_slot_gp(8u);
    PhiArg phi_args[2] = {{0u, x8_clob}, {1u, phi}};
    b.insts[phi].phi_off = 0u; b.insts[phi].phi_cnt = 2u;

    BlockTerm terms[3]{};
    terms[0].op = TERM_BR; terms[0].succ_true = 1; terms[0].succ_false = -1; terms[0].pc = addr0 + 8u;
    terms[1].op = TERM_COND_ZERO; terms[1].val = x0; terms[1].cond = 0u;
    terms[1].succ_true = 2; terms[1].succ_false = 1; terms[1].pc = addr1 + 4u;
    terms[2].op = TERM_RET; terms[2].val = phi; terms[2].succ_true = terms[2].succ_false = -1;
    terms[2].pc = addr2 + 4u;
    uint64_t addrs[3] = {addr0, addr1, addr2};

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.phi_args = phi_args; in.phi_arg_count = 2u;
    in.block_terms = terms; in.block_count = 3u; in.block_addrs = addrs;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.validate_failed());
    CHECK(res.unhandled_op_count > 0u);
  }

  // Case 2: self-looping OP_PHI(OP_CALL_CLOBBER(x8), self) consumed by OP_MEM_STORE must fail closed.
  {
    MiniIrBuilder b;
    const uint64_t addr0 = 0xD400ULL;
    const uint64_t addr1 = 0xD410ULL;
    const uint64_t addr2 = 0xD420ULL;
    b.cur_block = 0u;
    const uint32_t x0 = b.param(reg_slot_gp(0u), 64u, addr0);
    const uint32_t x1 = b.param(reg_slot_gp(1u), 64u, addr0);
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0xE000ULL, addr0 + 4u);
    b.insts[call_id].reg_class = REG_CLASS_GP;
    const uint32_t x8_clob = b.add(OP_CALL_CLOBBER, 64u, call_id, kNoVal, kNoVal, 8ULL, addr0 + 4u);
    b.insts[x8_clob].reg_class = REG_CLASS_GP;
    b.insts[x8_clob].subop = CLOBBER_FULL;

    b.cur_block = 1u;
    const uint32_t phi = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr1);
    b.insts[phi].reg_class = REG_CLASS_GP;
    b.insts[phi].slot = reg_slot_gp(8u);
    PhiArg phi_args[2] = {{0u, x8_clob}, {1u, phi}};
    b.insts[phi].phi_off = 0u; b.insts[phi].phi_cnt = 2u;

    b.cur_block = 2u;
    const uint32_t st = b.add(OP_MEM_STORE, 64u, x1, phi, kNoVal, 0ULL, addr2);
    b.insts[st].mem_bytes = 8u;
    const uint32_t ret_v = b.konst(0ULL, 64u, addr2 + 4u);

    BlockTerm terms[3]{};
    terms[0].op = TERM_BR; terms[0].succ_true = 1; terms[0].succ_false = -1; terms[0].pc = addr0 + 8u;
    terms[1].op = TERM_COND_ZERO; terms[1].val = x0; terms[1].cond = 0u;
    terms[1].succ_true = 2; terms[1].succ_false = 1; terms[1].pc = addr1 + 4u;
    terms[2].op = TERM_RET; terms[2].val = ret_v; terms[2].succ_true = terms[2].succ_false = -1;
    terms[2].pc = addr2 + 8u;
    uint64_t addrs[3] = {addr0, addr1, addr2};

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.phi_args = phi_args; in.phi_arg_count = 2u;
    in.block_terms = terms; in.block_count = 3u; in.block_addrs = addrs;
    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.validate_failed());
    CHECK(res.unhandled_op_count > 0u);
  }
}

static void test_vec128_wide_consumers_positive_and_fail_closed() {
  // 1. Positive: Class A (<16B scalar FP add + 8B store) on 16B Q load uses bit-cast, never numeric (double)u128.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE000ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, addr);
    const uint32_t q0 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q0].reg_class = REG_CLASS_VEC; b.insts[q0].mem_bytes = 16u; b.insts[q0].mem_flags = IR_MEM_FP_SIMD;
    const uint32_t d1 = b.param(reg_slot_vec(0u), 64u, addr);
    b.insts[d1].reg_class = REG_CLASS_VEC;
    const uint32_t fadd = b.add(OP_FP_ADD, 64u, q0, d1, kNoVal, 0ULL, addr + 8u);
    b.insts[fadd].reg_class = REG_CLASS_VEC;
    const uint32_t st = b.add(OP_MEM_STORE, 64u, p1, q0, kNoVal, 0ULL, addr + 12u);
    b.insts[st].mem_bytes = 8u; b.insts[st].mem_flags = IR_MEM_FP_SIMD;
    term.val = fadd; term.pc = addr + 16u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::f(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(std::strstr(res.printed.text, "union { uint64_t from; double to; }") != nullptr);
  }

  // 2. Positive: Class B (TERM_RET of 128-bit Q0 with ret_type = u128).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE100ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t q0 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q0].reg_class = REG_CLASS_VEC; b.insts[q0].mem_bytes = 16u; b.insts[q0].mem_flags = IR_MEM_FP_SIMD;
    term.val = q0; term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::u(128u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(std::strstr(res.printed.text, "return ") != nullptr);
  }

  // 3. Positive: Class C (OP_SELECT on two vec128_wide values).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE200ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, addr);
    const uint32_t p2 = b.param(reg_slot_gp(2u), 64u, addr);
    const uint32_t q1 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q1].reg_class = REG_CLASS_VEC; b.insts[q1].mem_bytes = 16u; b.insts[q1].mem_flags = IR_MEM_FP_SIMD;
    const uint32_t q2 = b.add(OP_MEM_LOAD, 128u, p1, kNoVal, kNoVal, 0ULL, addr + 8u);
    b.insts[q2].reg_class = REG_CLASS_VEC; b.insts[q2].mem_bytes = 16u; b.insts[q2].mem_flags = IR_MEM_FP_SIMD;
    const uint32_t sel = b.add(OP_SELECT, 128u, p2, q1, q2, 0ULL, addr + 12u);
    b.insts[sel].reg_class = REG_CLASS_VEC;
    term.val = sel; term.pc = addr + 16u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::u(128u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(std::strstr(res.printed.text, " ? ") != nullptr);
  }

  // 4. Positive: Class D (ABI-proven OP_CALL passing RegBank::VEC 64b slice of vec128_wide).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE300ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t q0 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q0].reg_class = REG_CLASS_VEC; b.insts[q0].mem_bytes = 16u; b.insts[q0].mem_flags = IR_MEM_FP_SIMD;
    uint32_t cargs[1] = {q0};
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20800ULL, addr + 8u);
    b.insts[call_id].call_arg_off = 0u; b.insts[call_id].call_arg_cnt = 1u;
    term.val = call_id; term.pc = addr + 12u;

    SsaCallSite site{};
    site.call_inst_id = call_id;
    site.has_proto = true;
    site.arg_count = 1u;
    site.arg_value_ids[0] = q0;
    site.abi.arg_count = 1u;
    site.abi.args[0].bits = 64u;
    site.abi.args[0].reg_count = 1u;
    site.abi.args[0].regs[0].bank = hex::abi::RegBank::FP;
    site.abi.args[0].regs[0].index = 0u;
    SsaCallAbiTable abi_tbl{};
    abi_tbl.sites = &site;
    abi_tbl.count = 1u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    in.call_args = cargs; in.call_arg_count = 1u;
    in.call_abi = &abi_tbl;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(std::strstr(res.printed.text, "union { uint64_t from; double to; }") != nullptr);
  }

  // 5. Negative fail-closed: TERM_RET of vec128_wide with scalar uint64_t ret_type must fail closed.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE400ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t q0 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q0].reg_class = REG_CLASS_VEC; b.insts[q0].mem_bytes = 16u; b.insts[q0].mem_flags = IR_MEM_FP_SIMD;
    term.val = q0; term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.unhandled_op_count > 0u);
    CHECK(res.validate_failed());
  }

  // 6. Negative fail-closed: Unprototyped OP_CALL passing vec128_wide arg must fail closed.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE500ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t q0 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q0].reg_class = REG_CLASS_VEC; b.insts[q0].mem_bytes = 16u; b.insts[q0].mem_flags = IR_MEM_FP_SIMD;
    uint32_t cargs[1] = {q0};
    const uint32_t call_id = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x20900ULL, addr + 8u);
    b.insts[call_id].call_arg_off = 0u; b.insts[call_id].call_arg_cnt = 1u;
    term.val = call_id; term.pc = addr + 12u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    in.call_args = cargs; in.call_arg_count = 1u;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.unhandled_op_count > 0u);
    CHECK(res.validate_failed());
  }

  // 7. Negative fail-closed: GP OP_ADD or 1B OP_MEM_STORE consuming vec128_wide must fail closed.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET; term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE600ULL;
    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, addr);
    const uint32_t q0 = b.add(OP_MEM_LOAD, 128u, p0, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[q0].reg_class = REG_CLASS_VEC; b.insts[q0].mem_bytes = 16u; b.insts[q0].mem_flags = IR_MEM_FP_SIMD;
    const uint32_t add = b.add(OP_ADD, 64u, q0, p1, kNoVal, 0ULL, addr + 8u);
    term.val = add; term.pc = addr + 12u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena; arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts; in.io_inst_count = &count; in.inst_cap = 128u;
    in.block_terms = &term; in.block_count = 1u; in.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.unhandled_op_count > 0u);
    CHECK(res.validate_failed());
  }
}

static void test_call_ret_vec128_and_hva_positive_and_fail_closed() {
  // 1) Positive: single Q0 return (BL; STR Q0, [X0]) -> unsigned __int128 cast + extern + __hex_a64_store_q
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x3000ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3000ULL);
    const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x40000ULL, 0x3004ULL);
    const uint32_t clob_v0 = b.add(OP_CALL_CLOBBER, 128u, call, kNoVal, kNoVal, 0ULL, 0x3004ULL);
    b.insts[clob_v0].reg_class = REG_CLASS_VEC;
    b.insts[clob_v0].slot = reg_slot_vec(0u);
    b.insts[clob_v0].subop = CLOBBER_FULL;
    const uint32_t st = b.add(OP_MEM_STORE, 128u, p0, clob_v0, kNoVal, 0ULL, 0x3008ULL);
    b.insts[st].mem_bytes = 16u;
    b.insts[st].vec_subview = VEC_SUB_Q;
    term.val = b.konst(0ULL, 64u, 0x300CULL);
    term.pc = 0x3010ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;

    IrCBackendConfig cfg{};
    cfg.printer.emit_unk_extern_decls = true;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unhandled_op_count == 0u);
    CHECK(std::strstr(res.printed.text, "extern uint64_t sub_40000();") != nullptr);
    // The callee returns in q0, so it is called as returning hex_vec128_t, not an X pair.
    CHECK(std::strstr(res.printed.text, "((hex_vec128_t (*)(void))sub_40000)()") != nullptr);
    CHECK(std::strstr(res.printed.text, "unsigned __int128 (*)") == nullptr);
    CHECK(std::strstr(res.printed.text, "__hex_a64_store_q(") != nullptr);
  }

  // 2) Positive: Q0..Q1 HVA return (BL; STP Q0, Q1, [X0]) -> hex_ret_v128x2_t
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x3100ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3100ULL);
    const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x40100ULL, 0x3104ULL);
    const uint32_t clob_v0 = b.add(OP_CALL_CLOBBER, 128u, call, kNoVal, kNoVal, 0ULL, 0x3104ULL);
    b.insts[clob_v0].reg_class = REG_CLASS_VEC;
    b.insts[clob_v0].slot = reg_slot_vec(0u);
    b.insts[clob_v0].subop = CLOBBER_FULL;
    const uint32_t clob_v1 = b.add(OP_CALL_CLOBBER, 128u, call, kNoVal, kNoVal, 1ULL, 0x3104ULL);
    b.insts[clob_v1].reg_class = REG_CLASS_VEC;
    b.insts[clob_v1].slot = reg_slot_vec(1u);
    b.insts[clob_v1].subop = CLOBBER_FULL;

    const uint32_t st0 = b.add(OP_MEM_STORE, 128u, p0, clob_v0, kNoVal, 0ULL, 0x3108ULL);
    b.insts[st0].mem_bytes = 16u;
    b.insts[st0].vec_subview = VEC_SUB_Q;
    const uint32_t p0_16 = b.add(OP_ADD, 64u, p0, b.konst(16ULL, 64u, 0x3108ULL), kNoVal, 0ULL, 0x3108ULL);
    const uint32_t st1 = b.add(OP_MEM_STORE, 128u, p0_16, clob_v1, kNoVal, 0ULL, 0x310CULL);
    b.insts[st1].mem_bytes = 16u;
    b.insts[st1].vec_subview = VEC_SUB_Q;
    term.val = b.konst(0ULL, 64u, 0x3110ULL);
    term.pc = 0x3114ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;

    IrCBackendConfig cfg{};
    cfg.printer.emit_unk_extern_decls = true;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unhandled_op_count == 0u);
    CHECK(std::strstr(res.printed.text, "hex_ret_v128x2_t") != nullptr);
    CHECK(std::strstr(res.printed.text, "((hex_ret_v128x2_t (*)(void))sub_40100)()") != nullptr);
    CHECK(std::strstr(res.printed.text, "__ret_1.v0 }") != nullptr);
    CHECK(std::strstr(res.printed.text, "__ret_1.v1 }") != nullptr);
  }

  // 3) Negative fail-closed: BL; STR Q4, [X0] (v4 outside v0..v3) must fail closed.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x3200ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3200ULL);
    const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x40200ULL, 0x3204ULL);
    const uint32_t clob_v4 = b.add(OP_CALL_CLOBBER, 128u, call, kNoVal, kNoVal, 4ULL, 0x3204ULL);
    b.insts[clob_v4].reg_class = REG_CLASS_VEC;
    b.insts[clob_v4].slot = reg_slot_vec(4u);
    b.insts[clob_v4].subop = CLOBBER_FULL;
    const uint32_t st = b.add(OP_MEM_STORE, 128u, p0, clob_v4, kNoVal, 0ULL, 0x3208ULL);
    b.insts[st].mem_bytes = 16u;
    b.insts[st].vec_subview = VEC_SUB_Q;
    term.val = b.konst(0ULL, 64u, 0x320CULL);
    term.pc = 0x3210ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(res.unhandled_op_count > 0u);
  }

  // 4) Negative fail-closed: mixed live x0 + Q0 return must fail closed.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x3300ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3300ULL);
    const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x40300ULL, 0x3304ULL);
    const uint32_t clob_v0 = b.add(OP_CALL_CLOBBER, 128u, call, kNoVal, kNoVal, 0ULL, 0x3304ULL);
    b.insts[clob_v0].reg_class = REG_CLASS_VEC;
    b.insts[clob_v0].slot = reg_slot_vec(0u);
    b.insts[clob_v0].subop = CLOBBER_FULL;
    const uint32_t st = b.add(OP_MEM_STORE, 128u, p0, clob_v0, kNoVal, 0ULL, 0x3308ULL);
    b.insts[st].mem_bytes = 16u;
    b.insts[st].vec_subview = VEC_SUB_Q;
    term.val = call;  // x0 is also live!
    term.pc = 0x330CULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(res.unhandled_op_count > 0u);
  }
}


}  // namespace

static void test_wp4_fp_gap_nonrecursive_and_self_arity_with_callee_in() {
  // 1. Positive: Non-recursive function with unread FP gap (d1, d2 used; v0 unused gap).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xD000ULL;
    const uint32_t pd1 = b.param(reg_slot_vec(1u), 64u, addr);
    b.insts[pd1].reg_class = REG_CLASS_VEC;
    const uint32_t pd2 = b.param(reg_slot_vec(2u), 64u, addr);
    b.insts[pd2].reg_class = REG_CLASS_VEC;
    const uint32_t sum = b.add(OP_FP_ADD, 64u, pd1, pd2, kNoVal, 0ULL, addr + 4u);
    b.insts[sum].reg_class = REG_CLASS_VEC;
    term.val = sum;
    term.pc = addr + 8u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena;
    arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    IrCBackendConfig cfg{};
    cfg.naming.func_addr = addr;
    cfg.ret_type = CType::f(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.validate_failed());
    CHECK(res.unknown_arg_count == 0u);
  }

  // 2. Negative (MUST REJECT): Recursive self-call when callee-saved in_x19 is appended
  //    to params must fail closed (emitting 1-arg call to 2-param fn would fail Clang).
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE000ULL;
    const uint32_t px0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t cs19 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr);
    b.insts[cs19].slot = reg_slot_gp(19u);
    const uint32_t c1 = b.konst(1ULL, 64u, addr + 4u);
    const uint32_t nx = b.add(OP_SUB, 64u, px0, c1, kNoVal, 0ULL, addr + 4u);
    const uint32_t rec = b.add(OP_CALL, 64u, nx, kNoVal, kNoVal, addr, addr + 8u);
    const uint32_t sum = b.add(OP_ADD, 64u, rec, cs19, kNoVal, 0ULL, addr + 12u);
    term.val = sum;
    term.pc = addr + 16u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena;
    arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = addr;
    in.code_end = addr + 16u;
    IrCBackendConfig cfg{};
    cfg.naming.func_addr = addr;
    cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.unknown_arg_count > 0u);
    CHECK(res.annotated_arg_count == 0u);

    // #10016, corpus 4377. The saved input is a distinct argument,
    // even if its value at the recursive BL is unavailable.
    arena.reset();
    cfg.display_abi_gaps = true;
    const auto display = run_ir_c_backend(arena, in, cfg);
    CHECK(display.printed.ok && display.printed.text);
    CHECK(display.unknown_arg_count == 1u && display.annotated_arg_count == 1u);
    CHECK(std::strstr(display.printed.text, "extern volatile uint64_t __unknown_gp;"));
    CHECK(std::strstr(display.printed.text, ", __unknown_gp)"));
  }

  // 3. Negative (MUST REJECT): Recursive self-call with mismatched arity (2 args vs 1 param)
  //    must STILL fail closed with unknown_arg_count > 0.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xF000ULL;
    const uint32_t px0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t c1 = b.konst(1ULL, 64u, addr + 4u);
    const uint32_t rec = b.add(OP_CALL, 64u, px0, c1, kNoVal, addr, addr + 8u);
    term.val = rec;
    term.pc = addr + 12u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena;
    arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = addr;
    in.code_end = addr + 16u;
    IrCBackendConfig cfg{};
    cfg.naming.func_addr = addr;
    cfg.ret_type = CType::u(64u);
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.unknown_arg_count > 0u);
  }
}


static void test_deep_diamond_cexpr_dag_no_hang() {
  static uint8_t dag_buf[1024u * 1024u];
  hex::Arena arena;
  arena.init_fixed(dag_buf, sizeof(dag_buf));
  CAstBuilder b(&arena);
  CExpr* cur = b.make_var(hex::StringView("unk_100000", 10u), CType::u(64u));
  for (uint32_t i = 0u; i < 45u; ++i) {
    cur = b.make_binary(CBIN_ADD, cur, cur, CType::u(64u));
  }
  CStmt* ret = b.make_return(cur, 0x100000ULL);
  CStmt* stmts[1] = {ret};
  CStmt* body = b.make_block(stmts, 1u);

  CFuncAst fn{};
  fn.name = hex::StringView("dag_no_hang", 11u);
  fn.ret_type = CType::u(64u);
  fn.body = body;

  CPrinterOptions popts{};
  popts.max_text_bytes = 65536u;
  popts.emit_unk_extern_decls = true;
  const CPrintResult pr = print_c_function(arena, fn, popts);
  CHECK(pr.ok || pr.truncated);
  CHECK(pr.text_len > 0u);
}

static void test_reused_dead_slot_clears_stale_type_map(bool compact) {
  MiniIrBuilder b;
  b.cur_block = 0u;
  const uint64_t addr = 0x20000ULL;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, addr);
  const uint32_t dead_slot = b.add(OP_NOP, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr + 4u);
  b.insts[dead_slot].dead = 1u;
  const uint32_t zx = b.add(OP_ZEXT, 64u, p0, kNoVal, kNoVal, 32ULL, addr + 8u);
  const uint32_t km = b.konst(0xCCCCCCCDULL, 64u, addr + 12u);
  const uint32_t ml = b.add(OP_MUL, 64u, zx, km, kNoVal, 0ULL, addr + 16u);
  const uint32_t ks = b.konst(35ULL, 64u, addr + 20u);
  const uint32_t q = b.add(OP_LSR, 64u, ml, ks, kNoVal, 0ULL, addr + 24u);

  BlockTerm term{};
  term.op = TERM_RET;
  term.val = q;
  term.pc = addr + 28u;
  term.succ_true = term.succ_false = -1;

  IrType type_arr[16];
  TypeSource src_arr[16];
  for (uint32_t i = 0u; i < 16u; ++i) {
    type_arr[i] = IrType::unknown();
    src_arr[i] = TypeSource::NONE;
  }
  type_arr[p0] = IrType::uint_n(32u);
  src_arr[p0] = TypeSource::ABI;
  // Stale unrelated type on the dead slot that magic-div will overwrite with OP_CONST(10).
  type_arr[dead_slot] = IrType::vec(64u);
  src_arr[dead_slot] = TypeSource::INFERRED;

  IrTypeMap tmap{};
  tmap.reset();
  tmap.value_count = b.count;
  tmap.types = type_arr;
  tmap.sources = src_arr;
  IrType chunks[IrTypeMap::kChunkSize]{};
  IrType* chunk_ptrs[] = {chunks};
  uint32_t compact_ids[16]{};
  if (compact) {
    for (uint32_t i = 0u; i < 16u; ++i) {
      chunks[i] = type_arr[i];
      compact_ids[i] = i;
    }
    tmap.types = nullptr;
    tmap.compact_ids = compact_ids;
    tmap.type_chunks = chunk_ptrs;
    tmap.unique_count = 16u;
    tmap.chunk_cap = 1u;
  }

  uint32_t count = b.count;
  static uint8_t buf[512 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &count;
  in.inst_cap = 128u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;
  in.types = &tmap;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::u(32u);

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok);
  CHECK(res.simplify_stats.magic_div_recoveries == 1u);
  CHECK(b.insts[dead_slot].dead == 0u);
  CHECK(b.insts[dead_slot].op == OP_CONST);
  CHECK(b.insts[dead_slot].imm == 10ULL);
  CHECK(res.typed_value_count == 1u);
  CHECK(!res.func_ast.arm64_vec64_typedef);
  CHECK(res.printed.text != nullptr);
  CHECK(std::strstr(res.printed.text, "/ 10") != nullptr);
  CHECK(std::strstr(res.printed.text, "hex_vec64_t") == nullptr);
}

static void test_half_scalar_parameter() {
  // PR #10194 D4-R4-001. An H register must not get a double declaration.
  MiniIrBuilder b;
  auto x = b.param(reg_slot_vec(0u), 16u, 0x1000ULL);
  b.insts[x].reg_class = REG_CLASS_VEC;
  b.insts[x].vec_subview = VEC_SUB_H;
  BlockTerm term{};
  term.op = TERM_RET;
  term.val = x;
  term.succ_true = term.succ_false = -1;
  term.pc = 0x1004ULL;
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &b.count;
  in.inst_cap = 128u;
  in.block_terms = &term;
  in.block_count = 1u;
  IrType type = IrType::float32(16u);
  TypeSource source = TypeSource::INFERRED;
  IrTypeMap types{1u, &type, &source};
  in.types = &types;
  IrCBackendConfig cfg{};
  cfg.ret_type = CType::custom(hex::StringView("__fp16", 6u), 16u);
  static uint8_t mem[512u * 1024u];
  hex::Arena arena;
  arena.init_fixed(mem, sizeof(mem));
  const auto r = run_ir_c_backend(arena, in, cfg);
  CHECK(r.ok && r.printed.text);
  CHECK(std::strstr(r.printed.text, "__fp16 fa1") != nullptr);
  CHECK(std::strstr(r.printed.text, "double") == nullptr);
}

// The matcher uses historical OP_MUL tags; current SSA emits OP_MULH.
// Unmatched high products must not silently turn into low products.
static void test_tagged_mulh_fallback() {
  auto emit = [](IrOp op, uint8_t tag) {
    MiniIrBuilder b;
    auto x = b.param(reg_slot_gp(0u), 64u, 0x1000ULL);
    auto y = b.param(reg_slot_gp(1u), 64u, 0x1004ULL);
    auto product = b.add(op, 64u, x, y, kNoVal, 0ULL, 0x1008ULL);
    b.insts[product].subop = tag;
    BlockTerm term{};
    term.op = TERM_RET;
    term.val = product;
    term.succ_true = term.succ_false = -1;
    term.pc = 0x100CULL;
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &b.count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(64u);
    static uint8_t mem[512u * 1024u];
    hex::Arena arena;
    arena.init_fixed(mem, sizeof(mem));
    const auto r = run_ir_c_backend(arena, in, cfg);
    CHECK(r.ok && !r.validate_failed() && r.printed.text);
    return std::string(r.printed.text);
  };
  for (uint8_t tag : {kMulSubopUmulh, kMulSubopSmulh}) {
    const auto legacy = emit(OP_MUL, tag);
    CHECK(legacy == emit(OP_MULH, tag));
    CHECK(legacy.find(">> 64") != std::string::npos);
    CHECK((legacy.find("(__int128)(int64_t)") != std::string::npos) == (tag == kMulSubopSmulh));
  }
  CHECK(emit(OP_MUL, kMulSubopNormal).find("return a1 * a2;") != std::string::npos);
}

static void test_callee_saved_in_x_decl_type_and_typed_icall_coercion() {
  // #10016 + #10061: the AST reference, parameter and indirect-call
  // signature must agree both with and without an inferred pointer type.
  for (bool typed : {false, true}) {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x1000ULL;

    const uint32_t fn_ptr = b.param(reg_slot_gp(0u), 64u, 0x1000ULL);
    const uint32_t cs20 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x1004ULL);
    b.insts[cs20].slot = reg_slot_gp(20u);
    const uint32_t cs19 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x1008ULL);
    b.insts[cs19].slot = reg_slot_gp(19u);
    // Indirect call passing cs20, cs19; return cs20 as void*.
    const uint32_t icall = b.add(OP_ICALL, 64u, fn_ptr, kNoVal, kNoVal, 0ULL, 0x100CULL);
    b.insts[icall].call_arg_off = 0u;
    b.insts[icall].call_arg_cnt = 2u;
    uint32_t call_args[2] = {cs20, cs19};
    term.val = cs20;
    term.pc = 0x1010ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.sources != nullptr);
    CHECK(tmap.types != nullptr);
    if (typed) tmap.types[cs20] = IrType::ptr(1u);
    tmap.types[cs19] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_1000";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x1000ULL;
    cfg.ret_type = CType::ptr_to(CType::void_t());
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    const char* txt = res.printed.text;
    if (typed) {
      CHECK(std::strstr(txt, "void* in_x20") != nullptr);
      CHECK(std::strstr(txt, "(*)(void*, uint64_t)") != nullptr);
      CHECK(std::strstr(txt, "(*)(uint64_t, uint64_t)") == nullptr);
      CHECK(std::strstr(txt, "return in_x20;") != nullptr);
      continue;
    }
    CHECK(std::strstr(txt, "uint64_t in_x20") != nullptr);
    CHECK(std::strstr(txt, "(*)(uint64_t, uint64_t)") != nullptr);
    CHECK(std::strstr(txt, "(*)(void*, uint64_t)") == nullptr);
    CHECK(std::strstr(txt, "return (void*)in_x20;") != nullptr);
  }

  // Negative: OP_CALLEE_SAVED(v8) keeps double declaration & reference type.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x1000ULL;

    const uint32_t cs_v8 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x1004ULL);
    b.insts[cs_v8].slot = reg_slot_vec(8u);
    b.insts[cs_v8].reg_class = REG_CLASS_VEC;
    term.val = cs_v8;
    term.pc = 0x1008ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_1000";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x1000ULL;
    cfg.ret_type = CType::f(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "double in_v8") != nullptr);
    CHECK(std::strstr(res.printed.text, "(void*)in_v8") == nullptr);
  }
}

// #10016 (4307): a dynamic SP delta is byte arithmetic, even when the
// destination later becomes a pointer. Keep C's operand and result types aligned.
static void test_dynamic_sp_pointer_assignment() {
  MiniIrBuilder b;
  uint64_t addr = 0x2000u;
  const auto base = b.param(reg_slot_gp(0u), 64u, addr);
  const auto size = b.param(reg_slot_gp(1u), 64u, addr);
  const auto sp = b.add(OP_SUB, 64u, base, size, kNoVal, 0u, addr);
  b.insts[sp].reg_class = REG_CLASS_SP;
  b.insts[sp].slot = kSlotSP;
  const auto sum = b.add(OP_ADD, 64u, sp, sp, kNoVal, 0u, addr + 4u);
  BlockTerm term{};
  term.op = TERM_RET;
  term.val = sum;
  term.succ_true = term.succ_false = -1;
  term.pc = addr + 8u;
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  IrTypeMap types{};
  types.types = hex::arena_alloc_zeroed<IrType>(arena, b.count);
  types.sources = hex::arena_alloc_zeroed<TypeSource>(arena, b.count);
  types.value_count = b.count;
  types.types[base] = types.types[size] = types.types[sum] = IrType::uint_n(64u);
  types.types[sp] = IrType::ptr(1u);
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &b.count;
  in.inst_cap = 128u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;
  in.types = &types;
  const auto res = run_ir_c_backend(arena, in, {});
  CHECK(res.ok && !res.validate_failed());
  CHECK(std::strstr(res.printed.text, "(void*)(a1 - a2)") != nullptr);
}

static void test_stage4a_assign_ptr_int_coercion_positive_and_negative() {
  // Positive A: Stage 4a materialized assignment where LHS is void* and RHS is
  // a 32-bit uint32_t expression must zero-extend to uint64_t and cast to void*.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2000ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x2000ULL);
    const uint32_t c5 = b.konst(5ULL, 32u, 0x2004ULL);
    const uint32_t diff = b.add(OP_SUB, 32u, p0, c5, kNoVal, 0ULL, 0x2008ULL);
    // Use diff twice so Stage 3 materializes it into a Stage 4a assignment.
    const uint32_t ld1 = b.add(OP_LOAD, 64u, diff, kNoVal, kNoVal, 0ULL, 0x200CULL);
    b.insts[ld1].mem_bytes = 8u;
    const uint32_t ld2 = b.add(OP_LOAD, 64u, diff, kNoVal, kNoVal, 0ULL, 0x2010ULL);
    b.insts[ld2].mem_bytes = 8u;
    const uint32_t sum = b.add(OP_ADD, 64u, ld1, ld2, kNoVal, 0ULL, 0x2014ULL);
    term.val = sum;
    term.pc = 0x2018ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.sources != nullptr);
    CHECK(tmap.types != nullptr);
    tmap.types[p0] = IrType::uint_n(32u);
    tmap.types[diff] = IrType::ptr(1u);
    tmap.types[ld1] = IrType::uint_n(64u);
    tmap.types[ld2] = IrType::uint_n(64u);
    tmap.types[sum] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_2000";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x2000ULL;
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "(void*)(uint64_t)") != nullptr);
  }


  // Positive B (F-1): Narrow signed int32_t -> void* must zero-extend via
  // `(uint32_t)` before `(uint64_t)` to match AArch64 W-register semantics.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2200ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x2200ULL);
    b.insts[p0].is_signed_hint = 1u;
    term.val = p0;
    term.pc = 0x2204ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.types != nullptr && tmap.sources != nullptr);
    tmap.types[p0] = IrType::int_n(32u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_2200";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x2200ULL;
    cfg.ret_type = CType::ptr_to(CType::void_t());
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "return (void*)(uint64_t)(uint32_t)a1;") != nullptr);
  }

  // Positive C (F-3): void* -> uint32_t coercion routes through `(uint64_t)`
  // before narrowing to `(uint32_t)` without `-Wpointer-to-int-cast`.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2300ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 32u, 0x2300ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x2300ULL);
    const uint32_t call = b.add(OP_CALL, 32u, kNoVal, kNoVal, kNoVal, 0x2300ULL, 0x2304ULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 2u;
    uint32_t call_args[2] = {p1, p1};
    const uint32_t sum = b.add(OP_ADD, 32u, call, p0, kNoVal, 0ULL, 0x2308ULL);
    term.val = sum;
    term.pc = 0x230CULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.types != nullptr && tmap.sources != nullptr);
    tmap.types[p0] = IrType::uint_n(32u);
    tmap.types[p1] = IrType::ptr(1u);
    tmap.types[call] = IrType::uint_n(32u);
    tmap.types[sum] = IrType::uint_n(32u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x2300ULL;
    in.code_end = 0x2320ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_2300";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x2300ULL;
    cfg.ret_type = CType::u(32u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "sub_2300((uint32_t)(uint64_t)a2, a2)") != nullptr);
  }

  // Positive D (F-3): a uint32_t 0/1 select returned as void* routes
  // through `(uint64_t)` before `(void*)`. This is not a CTYPE_BOOL AST test.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2400ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x2400ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x2400ULL);
    const uint32_t fl = b.add(OP_FLAG_SUB, 64u, p0, p1, kNoVal, 0ULL, 0x2404ULL);
    b.insts[fl].reg_class = REG_CLASS_FLAGS;
    b.insts[fl].slot = kSlotFlags;
    const uint32_t c1 = b.konst(1ULL, 32u, 0x2408ULL);
    const uint32_t c0 = b.konst(0ULL, 32u, 0x2408ULL);
    const uint32_t sel = b.add(OP_SELECT, 32u, fl, c1, c0, 0ULL, 0x240CULL);
    b.insts[sel].subop = 0u;  // EQ
    term.val = sel;
    term.pc = 0x2410ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.types != nullptr && tmap.sources != nullptr);
    tmap.types[p0] = IrType::uint_n(64u);
    tmap.types[p1] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_2400";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x2400ULL;
    cfg.ret_type = CType::ptr_to(CType::void_t());
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "return (void*)(uint64_t)") != nullptr);
  }

  // Negative: Same-type uint64_t materialized assignment inserts no void* cast.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x2100ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x2100ULL);
    const uint32_t c7 = b.konst(7ULL, 64u, 0x2104ULL);
    const uint32_t add1 = b.add(OP_ADD, 64u, p0, c7, kNoVal, 0ULL, 0x2108ULL);
    const uint32_t mul = b.add(OP_MUL, 64u, add1, add1, kNoVal, 0ULL, 0x210CULL);
    const uint32_t res_v = b.add(OP_ADD, 64u, mul, add1, kNoVal, 0ULL, 0x2110ULL);
    term.val = res_v;
    term.pc = 0x2114ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.sources != nullptr);
    CHECK(tmap.types != nullptr);
    for (uint32_t k = 0u; k < count; ++k) tmap.types[k] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_2100";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x2100ULL;
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "(void*)") == nullptr);
  }
}

// The inferred field type is deliberately signed in all three fixtures.
static void test_gp_load_pointer_coercion_preserves_architectural_width() {
  struct LoadCase { uint8_t width; uint8_t bytes; bool sign; };
  const LoadCase cases[] = {{64u, 4u, true}, {32u, 1u, true}, {32u, 1u, false}};
  for (const auto& c : cases) {
    MiniIrBuilder b;
    const uint64_t addr = 0x2500ULL;
    const uint32_t p = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t ld = b.add(OP_MEM_LOAD, c.width, p, kNoVal, kNoVal, 0ULL, addr + 4u);
    b.insts[ld].reg_class = REG_CLASS_GP;
    b.insts[ld].mem_bytes = c.bytes;
    b.insts[ld].mem_flags = c.sign ? IR_MEM_SIGNED : IR_MEM_NONE;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = term.succ_false = -1;
    term.val = ld;
    term.pc = addr + 8u;
    uint32_t count = b.count;
    static uint8_t buf[512u * 1024u];
    hex::Arena arena;
    arena.init_fixed(buf, sizeof(buf));
    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    CHECK(tmap.types && tmap.sources);
    tmap.types[p] = IrType::ptr(1u);
    tmap.types[ld] = IrType::int_n(c.bytes * 8u);
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.types = &tmap;
    IrCBackendConfig cfg{};
    cfg.ret_type = CType::ptr_to(CType::void_t());
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;
    const IrCBackendResult result = run_ir_c_backend(arena, in, cfg);
    CHECK(result.ok && result.printed.text != nullptr);
    // #10060 folds redundant intermediate casts. Check the signed source,
    // the memory interpretation and every remaining width conversion.
    CHECK(std::strstr(result.printed.text, c.bytes == 4u ? "  int32_t v1;" : "  int8_t v1;"));
    CHECK(std::strstr(result.printed.text, c.bytes == 4u ? "v1 = *(int32_t*)a1;" :
                      c.sign ? "v1 = *(int8_t*)a1;" : "v1 = *(uint8_t*)a1;"));
    const char* expected = c.width == 64u ? "return (void*)(uint64_t)v1;" :
                           c.sign ? "return (void*)(uint64_t)(uint32_t)v1;" :
                                    "return (void*)(uint64_t)(uint8_t)v1;";
    if (!std::strstr(result.printed.text, expected))
      std::fprintf(stderr, "missing architectural load coercion %s in %s\n", expected, result.printed.text);
    CHECK(std::strstr(result.printed.text, expected) != nullptr);
  }
}

static void test_self_call_gp_arg_ptr_int_coercion_positive_and_negative() {
  // Positive: Self-recursive call passing uint64_t to a void* parameter
  // (a2) must insert an explicit `(void*)` cast.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x3000ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3000ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x3000ULL);
    const uint32_t c8 = b.konst(8ULL, 64u, 0x3004ULL);
    const uint32_t next_int = b.add(OP_ADD, 64u, p0, c8, kNoVal, 0ULL, 0x3008ULL);
    const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x3000ULL, 0x300CULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 2u;
    uint32_t call_args[2] = {p0, next_int};
    // Read *p1 so p1 stays live and typed as PTR.
    const uint32_t ld = b.add(OP_LOAD, 64u, p1, kNoVal, kNoVal, 0ULL, 0x3010ULL);
    b.insts[ld].mem_bytes = 8u;
    const uint32_t sum = b.add(OP_ADD, 64u, call, ld, kNoVal, 0ULL, 0x3014ULL);
    term.val = sum;
    term.pc = 0x3018ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.sources != nullptr);
    CHECK(tmap.types != nullptr);
    tmap.types[p0] = IrType::uint_n(64u);
    tmap.types[p1] = IrType::ptr(1u);
    tmap.types[next_int] = IrType::uint_n(64u);
    tmap.types[call] = IrType::uint_n(64u);
    tmap.types[ld] = IrType::uint_n(64u);
    tmap.types[sum] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x3000ULL;
    in.code_end = 0x3020ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_3000";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x3000ULL;
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    const char* txt = res.printed.text;
    CHECK(std::strstr(txt, "sub_3000(uint64_t a1, void* a2)") != nullptr);
    CHECK(std::strstr(txt, "sub_3000(a1, (void*)") != nullptr);
  }

  // Negative: Self-recursive call passing matching void* to void* adds no cast.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x3100ULL;

    const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x3100ULL);
    const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x3100ULL);
    const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x3100ULL, 0x3108ULL);
    b.insts[call].call_arg_off = 0u;
    b.insts[call].call_arg_cnt = 2u;
    uint32_t call_args[2] = {p0, p1};
    term.val = call;
    term.pc = 0x310CULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.value_count = count;
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    CHECK(tmap.sources != nullptr);
    CHECK(tmap.types != nullptr);
    tmap.types[p0] = IrType::uint_n(64u);
    tmap.types[p1] = IrType::ptr(1u);
    tmap.types[call] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x3100ULL;
    in.code_end = 0x3120ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_3100";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x3100ULL;
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "sub_3100(a1, a2)") != nullptr);
  }
}

void test_track_c_fp_scalar_operand_u128_ret_and_mem_store() {
  // 1a. Returning an unsigned __int128 V-register value as double must
  //     bit-reinterpret the low 64 bits instead of numeric conversion.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5000ULL;

    const uint32_t p0 = b.param(reg_slot_vec(0u), 128u, 0x5000ULL);
    b.insts[p0].reg_class = REG_CLASS_VEC;
    term.val = p0;
    term.pc = 0x5004ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[p0] = IrType::uint_n(128u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5000ULL;
    in.code_end = 0x5010ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5000";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5000ULL;
    cfg.ret_type = CType::f(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "union { uint64_t from; double to; }") != nullptr);
    CHECK(std::strstr(res.printed.text, "return fa1;") == nullptr);
  }

  // 1b. OP_MEM_STORE of 4-byte float from a 64-bit double value must bit-cast
  //     the low 32 bits rather than emitting a numeric (float) cast.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.val = kNoVal;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5100ULL;

    const uint32_t ptr = b.param(reg_slot_gp(0u), 64u, 0x5100ULL);
    const uint32_t d0 = b.param(reg_slot_vec(0u), 64u, 0x5100ULL);
    b.insts[d0].reg_class = REG_CLASS_VEC;
    const uint32_t st = b.add(OP_MEM_STORE, 32u, ptr, d0, kNoVal, 0ULL, 0x5104ULL);
    b.insts[st].mem_bytes = 4u;
    b.insts[st].mem_flags = IR_MEM_FP_SIMD;
    term.pc = 0x5108ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[ptr] = IrType::ptr(1u);
    tmap.types[d0] = IrType::float64();

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5100ULL;
    in.code_end = 0x5110ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5100";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5100ULL;
    cfg.ret_type = CType::void_t();
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "union { double from; uint64_t to; }") != nullptr);
    CHECK(std::strstr(res.printed.text, "union { uint32_t from; float to; }") != nullptr);
  }
}

void test_track_c_scalar_vec_phi_narrow_neon_bitcopy_gate() {
  // Negative (PRRT_kwDOTzQT387A6JtI): scalar_vec_phi with a narrow NEON arm
  // and a non-bit-copyable (pointer) arm must fail closed instead of admitting
  // the narrow NEON arm.
  MiniIrBuilder b;
  BlockTerm terms[4]{};
  uint64_t addrs[4] = {0x5200ULL, 0x5208ULL, 0x5210ULL, 0x5218ULL};
  for (uint32_t i = 0u; i < 4u; ++i) {
    terms[i].val = kNoVal;
    terms[i].succ_true = -1;
    terms[i].succ_false = -1;
  }

  b.cur_block = 0u;
  const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0x5200ULL);
  const uint32_t bad_ptr = b.param(reg_slot_gp(1u), 64u, 0x5200ULL);
  const uint32_t v0 = b.param(reg_slot_vec(0u), 64u, 0x5200ULL);
  b.insts[v0].reg_class = REG_CLASS_VEC;
  const uint32_t v1 = b.param(reg_slot_vec(1u), 64u, 0x5200ULL);
  b.insts[v1].reg_class = REG_CLASS_VEC;
  terms[0].op = TERM_COND_ZERO;
  terms[0].val = cond;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  terms[0].pc = 0x5204ULL;

  b.cur_block = 1u;
  const uint32_t neon = b.add(OP_NEON_INTRINSIC, 64u, v0, v1, kNoVal, 0ULL, 0x5208ULL);
  b.insts[neon].reg_class = REG_CLASS_VEC;
  b.insts[neon].vec_subview = VEC_SUB_D;
  b.insts[neon].vec_arrangement = ARR_2S;
  b.insts[neon].subop = IR_NEON_ADD;
  terms[1].op = TERM_BR;
  terms[1].succ_true = 3;
  terms[1].pc = 0x520CULL;

  b.cur_block = 2u;
  terms[2].op = TERM_BR;
  terms[2].succ_true = 3;
  terms[2].pc = 0x5210ULL;

  b.cur_block = 3u;
  const uint32_t phi = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x5218ULL);
  b.insts[phi].reg_class = REG_CLASS_VEC;
  b.insts[phi].slot = reg_slot_vec(0u);
  b.insts[phi].phi_off = 0u;
  b.insts[phi].phi_cnt = 2u;
  PhiArg phi_args[2] = {{1u, neon}, {2u, bad_ptr}};
  terms[3].op = TERM_RET;
  terms[3].val = phi;
  terms[3].pc = 0x521CULL;

  uint32_t count = b.count;
  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));

  IrTypeMap tmap{};
  tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
  tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
  tmap.value_count = count;
  tmap.types[cond] = IrType::uint_n(64u);
  tmap.types[bad_ptr] = IrType::ptr(1u);
  tmap.types[v0] = IrType::float64();
  tmap.types[v1] = IrType::float64();
  tmap.types[neon] = IrType::uint_n(64u);
  tmap.types[phi] = IrType::float64();

  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &count;
  in.inst_cap = 128u;
  in.phi_args = phi_args;
  in.phi_arg_count = 2u;
  in.block_terms = terms;
  in.block_count = 4u;
  in.block_addrs = addrs;
  in.code_begin = 0x5200ULL;
  in.code_end = 0x5220ULL;
  in.types = &tmap;

  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "sub_5200";
  cfg.naming.default_func_name_len = 8u;
  cfg.naming.func_addr = 0x5200ULL;
  cfg.ret_type = CType::f(64u);
  cfg.printer.emit_function_header = true;
  cfg.printer.emit_stdint_header = true;

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.unhandled_op_count > 0u);
}

void test_track_c_vec64_phi_truncate_bitcast_direct_and_parallel_copy() {
  // Positive (PRRT_kwDOTzQT387A6JtP): hex_vec64_t destination PHI receiving a
  // hex_vec64_t param on one edge and a 64-bit NEON value (unsigned __int128)
  // on the other edge must truncate to uint64_t then bit-cast to hex_vec64_t
  // in both direct and parallel-copy (__phi_tmp) paths.
  for (int with_cycle = 0; with_cycle < 2; ++with_cycle) {
    MiniIrBuilder b;
    BlockTerm terms[3]{};
    uint64_t addrs[3] = {0x5300ULL, 0x5308ULL, 0x5318ULL};
    for (uint32_t i = 0u; i < 3u; ++i) {
      terms[i].val = kNoVal;
      terms[i].succ_true = -1;
      terms[i].succ_false = -1;
    }

    b.cur_block = 0u;
    const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0x5300ULL);
    const uint32_t p_v0 = b.param(reg_slot_vec(0u), 64u, 0x5300ULL);
    b.insts[p_v0].reg_class = REG_CLASS_VEC;
    const uint32_t p_v1 = b.param(reg_slot_vec(1u), 64u, 0x5300ULL);
    b.insts[p_v1].reg_class = REG_CLASS_VEC;
    terms[0].op = TERM_BR;
    terms[0].succ_true = 1;
    terms[0].pc = 0x5304ULL;

    b.cur_block = 1u;
    const uint32_t phi0 = b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x5308ULL);
    b.insts[phi0].reg_class = REG_CLASS_VEC;
    b.insts[phi0].slot = reg_slot_vec(0u);
    b.insts[phi0].phi_off = 0u;
    b.insts[phi0].phi_cnt = 2u;

    const uint32_t phi1 = with_cycle
                              ? b.add(OP_PHI, 64u, kNoVal, kNoVal, kNoVal, 0ULL, 0x5308ULL)
                              : kNoVal;
    if (with_cycle) {
      b.insts[phi1].reg_class = REG_CLASS_VEC;
      b.insts[phi1].slot = reg_slot_vec(1u);
      b.insts[phi1].phi_off = 2u;
      b.insts[phi1].phi_cnt = 2u;
    }

    const uint32_t neon = b.add(OP_NEON_INTRINSIC, 64u, phi0, with_cycle ? phi1 : p_v1, kNoVal, 0ULL, 0x530CULL);
    b.insts[neon].reg_class = REG_CLASS_VEC;
    b.insts[neon].vec_subview = VEC_SUB_D;
    b.insts[neon].vec_arrangement = ARR_2S;
    b.insts[neon].subop = IR_NEON_ADD;
    terms[1].op = TERM_COND_ZERO;
    terms[1].val = cond;
    terms[1].succ_true = 1;
    terms[1].succ_false = 2;
    terms[1].pc = 0x5310ULL;

    PhiArg phi_args[4] = {
        {0u, p_v0},
        {1u, with_cycle ? phi1 : neon},
        {0u, p_v1},
        {1u, neon},
    };

    b.cur_block = 2u;
    const uint32_t lane = b.add(OP_NEON_INTRINSIC, 32u, phi0, kNoVal, kNoVal, (32ULL << 8u) | 0ULL, 0x5318ULL);
    b.insts[lane].reg_class = REG_CLASS_GP;
    b.insts[lane].subop = IR_NEON_LANE_UMOV;
    terms[2].op = TERM_RET;
    terms[2].val = lane;
    terms[2].pc = 0x531CULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[cond] = IrType::uint_n(64u);
    tmap.types[p_v0] = IrType::vec(64u);
    tmap.types[p_v1] = IrType::vec(64u);
    tmap.types[phi0] = IrType::vec(64u);
    if (with_cycle) tmap.types[phi1] = IrType::vec(64u);
    tmap.types[neon] = IrType::uint_n(128u);
    tmap.types[lane] = IrType::uint_n(32u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.phi_args = phi_args;
    in.phi_arg_count = with_cycle ? 4u : 2u;
    in.block_terms = terms;
    in.block_count = 3u;
    in.block_addrs = addrs;
    in.code_begin = 0x5300ULL;
    in.code_end = 0x5320ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = with_cycle ? "sub_5300_cyc" : "sub_5300_dir";
    cfg.naming.default_func_name_len = 12u;
    cfg.naming.func_addr = 0x5300ULL;
    cfg.ret_type = CType::u(32u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "union { uint64_t from; hex_vec64_t to; }") != nullptr);
    CHECK(std::strstr(res.printed.text, "(hex_vec64_t)") == nullptr);
    if (with_cycle) {
      CHECK(std::strstr(res.printed.text, "__phi_tmp") != nullptr);
    }
  }
}

void test_track_c_m6_select_coercion_clobber_depth_and_ptr_widen() {
  // 4a. OP_SELECT with pointer result type and integer arm coerces arm to ptr.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5400ULL;

    const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0x5400ULL);
    const uint32_t ptr_arm = b.param(reg_slot_gp(1u), 64u, 0x5400ULL);
    const uint32_t int_arm = b.param(reg_slot_gp(2u), 64u, 0x5400ULL);
    const uint32_t sel = b.add(OP_SELECT, 64u, cond, ptr_arm, int_arm, 0ULL, 0x5404ULL);
    term.val = sel;
    term.pc = 0x5408ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[cond] = IrType::uint_n(64u);
    tmap.types[ptr_arm] = IrType::ptr(1u);
    tmap.types[int_arm] = IrType::uint_n(64u);
    tmap.types[sel] = IrType::ptr(1u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5400ULL;
    in.code_end = 0x5410ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5400";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5400ULL;
    cfg.ret_type = CType::ptr_to(CType::void_t());
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "(void*)a3") != nullptr);
  }

  // 4b. Deep OP_CALL_CLOBBER (CLOBBER_KEEP_LO64) chain > 12 calls must not
  //     materialize uninitialized intermediate variables.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5420ULL;

    const uint32_t d8 = b.param(reg_slot_vec(8u), 64u, 0x5420ULL);
    b.insts[d8].reg_class = REG_CLASS_VEC;
    uint32_t cur = d8;
    for (uint32_t step = 0u; step < 14u; ++step) {
      const uint64_t pc = 0x5424ULL + step * 4ULL;
      const uint32_t c = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x6000ULL + step * 4ULL, pc);
      b.insts[c].call_arg_cnt = 0u;
      const uint32_t clob = b.add(OP_CALL_CLOBBER, 64u, c, cur, kNoVal, 0ULL, pc);
      b.insts[clob].reg_class = REG_CLASS_VEC;
      b.insts[clob].slot = reg_slot_vec(8u);
      b.insts[clob].subop = CLOBBER_KEEP_LO64;
      cur = clob;
    }
    term.val = cur;
    term.pc = 0x5460ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[512 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[d8] = IrType::float64();
    for (uint32_t i = 0u; i < count; ++i) {
      if (b.insts[i].op == OP_CALL_CLOBBER) tmap.types[i] = IrType::float64();
    }

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5420ULL;
    in.code_end = 0x5470ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5420";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5420ULL;
    cfg.ret_type = CType::f(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "return ") != nullptr);
    CHECK(std::strstr(res.printed.text, "return v") == nullptr);
    CHECK(!res.validate_failed());
  }

  // 4c. widen_int_for_ptr_cast: 32-bit int32_t address in OP_MEM_LOAD widens
  //     via (uint64_t)(uint32_t) before pointer cast.
  {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5480ULL;

    const uint32_t w0 = b.param(reg_slot_gp(0u), 32u, 0x5480ULL);
    const uint32_t ld = b.add(OP_MEM_LOAD, 64u, w0, kNoVal, kNoVal, 0ULL, 0x5484ULL);
    b.insts[ld].mem_bytes = 8u;
    term.val = ld;
    term.pc = 0x5488ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[w0] = IrType::int_n(32u);
    tmap.types[ld] = IrType::uint_n(64u);

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5480ULL;
    in.code_end = 0x5490ULL;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5480";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5480ULL;
    cfg.ret_type = CType::u(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "(uint64_t)(uint32_t)a1") != nullptr);
  }
}

void test_track_c_m5_trap_noreturn_builtin_unreachable() {
  // Positive: TERM_TRAP with val == kNoVal emits __builtin_unreachable();
  for (int with_val = 0; with_val < 2; ++with_val) {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_TRAP;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5500ULL;

    const uint32_t c = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x7000ULL, 0x5500ULL);
    b.insts[c].call_arg_cnt = 0u;
    term.val = with_val ? b.konst(1ULL, 32u, 0x5504ULL) : kNoVal;
    term.pc = 0x5504ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5500ULL;
    in.code_end = 0x5510ULL;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5500";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5500ULL;
    cfg.ret_type = CType::void_t();
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.printed.text != nullptr);
    if (!with_val) {
      CHECK(std::strstr(res.printed.text, "__builtin_unreachable();") != nullptr);
    } else {
      CHECK(std::strstr(res.printed.text, "__builtin_unreachable();") == nullptr);
    }
  }
}

void test_track_c_ce07_args_only_proto_and_partial_ret_fail_closed() {
  // 6a. Args-only prototype (has_proto=true, ret.kind=UNKNOWN, ret.partial=false)
  //     falls through to post-call OP_CALL_CLOBBER plan and binds v0 cleanly.
  // 6b. Partial return prototype (ret.partial=true) stays fail-closed.
  for (int partial = 0; partial < 4; ++partial) {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t addr = 0x5600ULL;

    const uint32_t c = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x8000ULL, 0x5600ULL);
    b.insts[c].call_arg_cnt = 0u;
    const uint32_t clob = b.add(OP_CALL_CLOBBER, 64u, c, kNoVal, kNoVal, 0ULL, 0x5600ULL);
    b.insts[clob].reg_class = REG_CLASS_VEC;
    b.insts[clob].slot = reg_slot_vec(0u);
    b.insts[clob].subop = CLOBBER_FULL;
    term.val = clob;
    term.pc = 0x5604ULL;

    uint32_t count = b.count;
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrTypeMap tmap{};
    tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
    tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
    tmap.value_count = count;
    tmap.types[clob] = IrType::float64();

    SsaCallSite site{};
    site.call_inst_id = c;
    site.has_proto = true;
    site.abi.ret.kind = partial >= 2 ? hex::decomp::ir::CallReturnKind::VOID
                                    : hex::decomp::ir::CallReturnKind::UNKNOWN;
    site.abi.ret.partial = (partial == 1);
    site.ret_declared = (partial == 1 || partial == 3);

    SsaCallAbiTable cabi{};
    cabi.sites = &site;
    cabi.count = 1u;

    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = 0x5600ULL;
    in.code_end = 0x5610ULL;
    in.types = &tmap;
    in.call_abi = &cabi;

    IrCBackendConfig cfg{};
    cfg.naming.default_func_name = "sub_5600";
    cfg.naming.default_func_name_len = 8u;
    cfg.naming.func_addr = 0x5600ULL;
    cfg.ret_type = CType::f(64u);
    cfg.printer.emit_function_header = true;
    cfg.printer.emit_stdint_header = true;

    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    if (partial == 0 || partial == 2) {
      CHECK(res.ok);
      CHECK(res.unhandled_op_count == 0u);
      CHECK(res.printed.text != nullptr);
      CHECK(std::strstr(res.printed.text, "sub_8000") != nullptr);
      if (partial == 0) CHECK(std::strstr(res.printed.text, "= sub_8000();") != nullptr);
    } else {
      CHECK(res.unhandled_op_count > 0u);
    }
  }
}

// PR #10016 review thread 4838360549. A 64-bit NEON result in V8 survives a
// call only in its low half (CLOBBER_KEEP_LO64). Returned through
// `mov v0.16b, v8.16b` as a 128-bit vector, the upper half is whatever the
// callee left; the backend must not substitute the pre-call value for it.
// A scalar double return of the same value reads only the preserved half.
static IrCBackendResult run_keep_lo64_return(hex::Arena& arena, const CType& ret_type,
                                               uint32_t copy_count = 1u) {
  static MiniIrBuilder b;
  b = MiniIrBuilder{};
  static BlockTerm term{};
  term = BlockTerm{};
  term.op = TERM_RET;
  term.succ_true = -1;
  term.succ_false = -1;
  static uint64_t addr = 0x7000ULL;
  const uint32_t p0 = b.param(reg_slot_vec(0u), 128u, 0x7000ULL);
  const uint32_t p1 = b.param(reg_slot_vec(1u), 128u, 0x7000ULL);
  b.insts[p0].reg_class = REG_CLASS_VEC;
  b.insts[p1].reg_class = REG_CLASS_VEC;
  const uint32_t fadd = b.add(OP_NEON_INTRINSIC, 64u, p0, p1, kNoVal, 0ULL, 0x7004ULL);
  b.insts[fadd].subop = IR_NEON_FADD;
  b.insts[fadd].vec_arrangement = ARR_2S;
  b.insts[fadd].reg_class = REG_CLASS_VEC;
  b.insts[fadd].slot = reg_slot_vec(8u);
  const uint32_t call = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x8000ULL, 0x7008ULL);
  const uint32_t clob = b.add(OP_CALL_CLOBBER, 128u, call, fadd, kNoVal, 0ULL, 0x7008ULL);
  b.insts[clob].reg_class = REG_CLASS_VEC;
  b.insts[clob].slot = reg_slot_vec(8u);
  b.insts[clob].subop = CLOBBER_KEEP_LO64;
  uint32_t copy = clob;
  for (uint32_t k = 0u; k < copy_count; ++k) {
    copy = b.add(OP_COPY, 128u, copy, kNoVal, kNoVal, 0ULL, 0x700CULL);
    b.insts[copy].reg_class = REG_CLASS_VEC;
    b.insts[copy].slot = reg_slot_vec(0u);
  }
  term.val = copy;
  term.pc = 0x7010ULL;
  static uint32_t count = 0u;
  count = b.count;
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &count;
  in.inst_cap = 128u;
  in.block_terms = &term;
  in.block_count = 1u;
  in.block_addrs = &addr;
  in.code_begin = 0x7000ULL;
  in.code_end = 0x7014ULL;
  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "sub_7000";
  cfg.naming.default_func_name_len = 8u;
  cfg.naming.func_addr = 0x7000ULL;
  cfg.ret_type = ret_type;
  cfg.printer.emit_function_header = true;
  cfg.printer.emit_stdint_header = true;
  return run_ir_c_backend(arena, in, cfg);
}

static void test_keep_lo64_full_width_return_rejected() {
  static uint8_t arena_buf[512 * 1024];
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res =
        run_keep_lo64_return(arena, CType::custom(hex::StringView("hex_vec128_t", 12u), 128u));
    // The full 128-bit return is not admitted with the pre-call upper half:
    // the clobber stays unlowered (2 unhandled ops, its result undeclared)
    // and the return must not read the pre-call fadd value v1.
    CHECK(res.ok && !res.arena_oom);
    CHECK(res.unhandled_op_count == 2u && res.undeclared_ref_count == 1u);
    CHECK(res.unknown_arg_count == 0u && res.unassigned_phi_count == 0u);
    CHECK(res.printed.text && std::strstr(res.printed.text, "return v1;") == nullptr);
  }
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_keep_lo64_return(arena, CType::f(64u));
    CHECK(res.ok);
    CHECK(!res.validate_failed());
    CHECK(res.printed.text != nullptr);
  }
}

// PR #10016 review thread 4838360565. A vector PHI whose C carrier is
// uint32_t joins a scalar S arm with a 64-bit NEON arm: the edge copy keeps
// bits 0..31 only. `UMOV W0, V0.S[0]` reads within them and is admitted;
// `UMOV W0, V0.S[1]` reads bits 32..63, which the carrier dropped (the C read
// zero where the NEON arm had a nonzero lane 1), so the join is refused.
static IrCBackendResult run_narrow_phi_lane(hex::Arena& arena, uint32_t lane_idx,
                                           bool reduce_arm = false, uint32_t read_esize = 32u,
                                           bool fp_scalar_arm = false,
                                           uint32_t store_bits = 0u,
                                           bool wide_load_arm = false,
                                           bool float_carrier = false) {
  static MiniIrBuilder b;
  b = MiniIrBuilder{};
  static BlockTerm terms[4]{};
  static uint64_t addrs[4] = {0x7100ULL, 0x7108ULL, 0x7110ULL, 0x7118ULL};
  for (uint32_t i = 0u; i < 4u; ++i) {
    terms[i] = BlockTerm{};
    terms[i].val = kNoVal;
    terms[i].succ_true = -1;
    terms[i].succ_false = -1;
  }
  // b0: cbz x0 -> b2; b1: v0.2s = add(v1, v1); b2: s0 arm; b3: phi; umov.
  b.cur_block = 0u;
  const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0x7100ULL);
  const uint32_t s_arm = b.param(reg_slot_vec(0u), 32u, 0x7100ULL);
  b.insts[s_arm].reg_class = REG_CLASS_VEC;
  const uint32_t p_v1 = b.param(reg_slot_vec(1u), 64u, 0x7100ULL);
  b.insts[p_v1].reg_class = REG_CLASS_VEC;
  terms[0].op = TERM_COND_ZERO;
  terms[0].val = cond;
  terms[0].succ_true = 2;
  terms[0].succ_false = 1;
  terms[0].pc = 0x7104ULL;
  b.cur_block = 1u;
  // reduce_arm: `uaddlv h0, v1.8b` (imm = esize 8 << 8 | Q 0) writes a 16-bit
  // zero-extended sum and clears bits 16..127.
  const uint32_t neon =
      reduce_arm ? b.add(OP_NEON_INTRINSIC, 64u, p_v1, kNoVal, kNoVal, 8ULL << 8u, 0x7108ULL)
                 : b.add(OP_NEON_INTRINSIC, 64u, p_v1, p_v1, kNoVal, 0ULL, 0x7108ULL);
  b.insts[neon].reg_class = REG_CLASS_VEC;
  b.insts[neon].vec_subview = VEC_SUB_D;
  b.insts[neon].vec_arrangement = reduce_arm ? ARR_8B : ARR_2S;
  b.insts[neon].subop = reduce_arm ? IR_NEON_UADDLV : IR_NEON_ADD;
  b.insts[neon].slot = reg_slot_vec(0u);
  terms[1].op = TERM_BR;
  terms[1].succ_true = 3;
  terms[1].pc = 0x710CULL;
  b.cur_block = 2u;
  // fp_scalar_arm: `fadd s0, s2, s2` writes 32 bits and clears bits 32..127,
  // so a 64-bit read of the joined value is exact on this arm too.
  uint32_t s_val = s_arm;
  if (wide_load_arm) {
    s_val = b.add(OP_MEM_LOAD, 64u, cond, kNoVal, kNoVal, 0ULL, 0x7110ULL);
    b.insts[s_val].reg_class = REG_CLASS_VEC;
    b.insts[s_val].slot = reg_slot_vec(0u);
    b.insts[s_val].mem_bytes = 8u;
    b.insts[s_val].mem_flags = IR_MEM_FP_SIMD;
    b.insts[s_val].vec_subview = VEC_SUB_D;
  } else if (fp_scalar_arm) {
    s_val = b.add(OP_FP_ADD, 32u, s_arm, s_arm, kNoVal, 0ULL, 0x7110ULL);
    b.insts[s_val].reg_class = REG_CLASS_VEC;
    b.insts[s_val].slot = reg_slot_vec(0u);
  }
  terms[2].op = TERM_BR;
  terms[2].succ_true = 3;
  terms[2].pc = 0x7110ULL;
  b.cur_block = 3u;
  const uint32_t phi = b.add(OP_PHI, 32u, kNoVal, kNoVal, kNoVal, 0ULL, 0x7118ULL);
  b.insts[phi].reg_class = REG_CLASS_VEC;
  b.insts[phi].slot = reg_slot_vec(0u);
  b.insts[phi].phi_off = 0u;
  b.insts[phi].phi_cnt = 2u;
  static PhiArg phi_args[2];
  phi_args[0] = PhiArg{1u, neon};
  phi_args[1] = PhiArg{2u, s_val};
  // store_bits != 0: `str s0/d0, [x0]` stores the joined value (IR src0 =
  // address, src1 = value) instead of reading a lane, then returns void.
  uint32_t lane = kNoVal;
  if (store_bits != 0u) {
    const uint32_t st = b.add(OP_MEM_STORE, store_bits, cond, phi, kNoVal, 0ULL, 0x711CULL);
    b.insts[st].mem_bytes = static_cast<uint8_t>(store_bits / 8u);
    b.insts[st].mem_flags = IR_MEM_FP_SIMD;
  } else {
    lane = b.add(OP_NEON_INTRINSIC, read_esize, phi, kNoVal, kNoVal,
                 (static_cast<uint64_t>(read_esize) << 8u) | lane_idx, 0x711CULL);
    b.insts[lane].reg_class = REG_CLASS_GP;
    b.insts[lane].subop = IR_NEON_LANE_UMOV;
  }
  terms[3].op = TERM_RET;
  terms[3].val = lane;
  terms[3].pc = 0x7120ULL;
  static uint32_t count = 0u;
  count = b.count;
  static IrTypeMap tmap{};
  tmap = IrTypeMap{};
  tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
  tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
  tmap.value_count = count;
  tmap.types[cond] = IrType::uint_n(64u);
  tmap.types[s_arm] = IrType::float32(32u);
  if (s_val != s_arm) tmap.types[s_val] = wide_load_arm ? IrType::float64() : IrType::float32(32u);
  tmap.types[p_v1] = IrType::vec(64u);
  tmap.types[neon] = IrType::uint_n(128u);
  tmap.types[phi] = float_carrier ? IrType::float32(32u) : IrType::uint_n(32u);
  if (lane != kNoVal) tmap.types[lane] = IrType::uint_n(read_esize);
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &count;
  in.inst_cap = 128u;
  in.phi_args = phi_args;
  in.phi_arg_count = 2u;
  in.block_terms = terms;
  in.block_count = 4u;
  in.block_addrs = addrs;
  in.code_begin = 0x7100ULL;
  in.code_end = 0x7124ULL;
  in.types = &tmap;
  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "sub_7100";
  cfg.naming.default_func_name_len = 8u;
  cfg.naming.func_addr = 0x7100ULL;
  cfg.ret_type = store_bits != 0u ? CType::void_t() : CType::u(read_esize);
  cfg.printer.emit_function_header = true;
  cfg.printer.emit_stdint_header = true;
  return run_ir_c_backend(arena, in, cfg);
}

// PR #10016 review thread 4848150442. phi_reads_within matched a store by
// its address operand (src0), so storing the joined value (src1) fell back
// to a 128-bit read and a 4-byte `str s0, [x0]` of a uint32_t carrier was
// falsely refused. The store reads exactly mem_bytes*8 bits of its value:
// 32 fits the carrier; an 8-byte `str d0, [x0]` reads lane 1 of the 64-bit
// NEON arm, which the carrier dropped, so it stays refused.
static void test_narrow_vec_phi_store_value_within_carrier() {
  static uint8_t arena_buf[512 * 1024];
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u, false, 32u, false, 32u);
    if (!res.ok || res.validate_failed()) {
      std::fprintf(stderr, "narrow phi store32: ok=%d unhandled=%u\n%s\n", res.ok ? 1 : 0,
                   res.unhandled_op_count, res.printed.text ? res.printed.text : "(none)");
    }
    CHECK(res.ok);
    CHECK(!res.validate_failed());
  }
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u, false, 32u, false, 64u);
    // Only the store width differs from the admitted 4-byte case above.
    CHECK(res.ok && !res.arena_oom && res.unhandled_op_count == 1u);
    CHECK(res.undeclared_ref_count == 0u && res.unknown_arg_count == 0u &&
          res.unassigned_phi_count == 0u);
  }
}

static void test_narrow_vec_phi_fp_carrier_byte_stores() {
  static uint8_t arena_buf[512 * 1024];
  for (uint32_t width : {8u, 16u}) {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(
        arena, 0u, true, 32u, false, width, false, true);
    CHECK(res.ok && !res.validate_failed() && res.printed.text);
    CHECK(std::strstr(res.printed.text, width == 8u ? "uint8_t" : "uint16_t") != nullptr);
  }
}

static void test_narrow_vec_phi_carrier_covers_lane_reads() {
  static uint8_t arena_buf[512 * 1024];
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 1u);
    // Exactly the PHI is refused (the lane-0 control below differs only in
    // the lane index and is admitted).
    CHECK(res.ok && !res.arena_oom && res.unhandled_op_count == 1u);
    CHECK(res.undeclared_ref_count == 0u && res.unknown_arg_count == 0u &&
          res.unassigned_phi_count == 0u);
  }
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u);
    if (!res.ok || res.validate_failed()) {
      std::fprintf(stderr, "narrow phi lane 0: ok=%d unhandled=%u\n%s\n", res.ok ? 1 : 0,
                   res.unhandled_op_count, res.printed.text ? res.printed.text : "(none)");
    }
    CHECK(res.ok);
    CHECK(!res.validate_failed());
  }
}

// PR #10016 corpus idx 2581/2625 (popcount `cnt v0.8b; uaddlv h0, v0.8b`
// joined with a scalar float into a uint32_t/float PHI). UADDLV of 8-bit
// lanes keeps 16 significant bits and zeroes the rest of the register, so a
// 32-bit carrier loses nothing even when a consumer reads 64 bits (`UMOV X0,
// V0.D[0]`): both arms have bits 32..63 clear. The same read of the 64-bit
// `add v0.2s` arm must still be refused, since its lane 1 is dropped.
static void test_narrow_vec_phi_reduce_arm_fits_carrier() {
  static uint8_t arena_buf[512 * 1024];
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u, true, 64u, true);
    if (!res.ok || res.validate_failed()) {
      std::fprintf(stderr, "narrow phi uaddlv: ok=%d unhandled=%u\n%s\n", res.ok ? 1 : 0,
                   res.unhandled_op_count, res.printed.text ? res.printed.text : "(none)");
    }
    CHECK(res.ok);
    CHECK(!res.validate_failed());
  }
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u, false, 64u, true);
    // Only the arm differs from the admitted UADDLV case above.
    CHECK(res.ok && !res.arena_oom && res.unhandled_op_count == 1u);
    CHECK(res.undeclared_ref_count == 0u && res.unknown_arg_count == 0u &&
          res.unassigned_phi_count == 0u);
  }
}

static void test_keep_lo64_long_chain_rejects_full_width() {
  static uint8_t arena_buf[1024 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  const IrCBackendResult res = run_keep_lo64_return(
      arena, CType::custom(hex::StringView("hex_vec128_t", 12u), 128u), 40u);
  CHECK(res.ok && !res.arena_oom && res.unhandled_op_count != 0u);
}

// #10016, corpus 3580/4551/4619 (Display-only). When a self-recursive function
// reads non-ABI entry registers (e.g. in_x8) alongside callee-saved in_x19,
// Display aligns the self-call by inserting __unknown_gp at the in_x8 slot and
// counting explicit annotated unknown arguments; Recompile stays fail-closed.
static void test_display_self_call_non_abi_entry_param_alignment() {
  for (const bool display : {true, false}) {
    MiniIrBuilder b;
    BlockTerm term{};
    term.op = TERM_RET;
    term.succ_true = term.succ_false = -1;
    const uint64_t addr = 0xE100ULL;
    const uint32_t px0 = b.param(reg_slot_gp(0u), 64u, addr);
    const uint32_t px8 = b.param(reg_slot_gp(8u), 64u, addr);
    const uint32_t cs19 = b.add(OP_CALLEE_SAVED, 64u, kNoVal, kNoVal, kNoVal, 0ULL, addr);
    b.insts[cs19].slot = reg_slot_gp(19u);
    const uint32_t c1 = b.konst(1ULL, 64u, addr + 4u);
    const uint32_t nx = b.add(OP_SUB, 64u, px0, c1, kNoVal, 0ULL, addr + 4u);
    const uint32_t rec = b.add(OP_CALL, 64u, nx, kNoVal, kNoVal, addr, addr + 8u);
    const uint32_t s1 = b.add(OP_ADD, 64u, rec, px8, kNoVal, 0ULL, addr + 12u);
    const uint32_t s2 = b.add(OP_ADD, 64u, s1, cs19, kNoVal, 0ULL, addr + 16u);
    term.val = s2;
    term.pc = addr + 20u;

    uint32_t count = b.count;
    static uint8_t buf[512 * 1024];
    hex::Arena arena;
    arena.init_fixed(buf, sizeof(buf));
    IrCBackendInput in{};
    in.insts = b.insts;
    in.io_inst_count = &count;
    in.inst_cap = 128u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &addr;
    in.code_begin = addr;
    in.code_end = addr + 24u;
    IrCBackendConfig cfg{};
    cfg.naming.func_addr = addr;
    cfg.ret_type = CType::u(64u);
    cfg.display_abi_gaps = display;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok && !res.arena_oom && res.printed.text);
    if (display) {
      CHECK(res.unhandled_op_count == 0u && res.undeclared_ref_count == 0u);
      CHECK(res.unknown_arg_count > 0u && res.unknown_arg_count == res.annotated_arg_count);
      CHECK(std::strstr(res.printed.text, "extern volatile uint64_t __unknown_gp;") != nullptr);
      CHECK(std::strstr(res.printed.text, "in_x8, uint64_t in_x19)") != nullptr);
      CHECK(std::strstr(res.printed.text, "__unknown_gp, __unknown_gp)") != nullptr);
    } else {
      CHECK(res.unknown_arg_count > 0u && res.annotated_arg_count == 0u);
    }
  }
}

// #10016, corpus 4072/4642/4937 (Display-only). A 64-bit narrow NEON arm
// joined into a 32-bit float PHI flowing into another PHI and an unprototyped
// non-self call is admitted in Display mode, stays rejected in Recompile mode,
// and stays rejected in BOTH modes if a transitive consumer reads lane 1 (>32b).
static void test_display_narrow_vec_phi_call_and_chained_phi() {
  static uint8_t arena_buf[512 * 1024];
  for (const bool bad_lane1 : {false, true}) {
    for (const bool display : {true, false}) {
      hex::Arena arena;
      arena.init_fixed(arena_buf, sizeof(arena_buf));
      MiniIrBuilder b;
      BlockTerm terms[5]{};
      uint64_t addrs[5] = {0x7200ULL, 0x7208ULL, 0x7210ULL, 0x7218ULL, 0x7224ULL};
      b.cur_block = 0u;
      const uint32_t cond = b.param(reg_slot_gp(0u), 64u, 0x7200ULL);
      const uint32_t s_arm = b.param(reg_slot_vec(0u), 32u, 0x7200ULL);
      b.insts[s_arm].reg_class = REG_CLASS_VEC;
      const uint32_t p_v1 = b.param(reg_slot_vec(1u), 64u, 0x7200ULL);
      b.insts[p_v1].reg_class = REG_CLASS_VEC;
      terms[0].op = TERM_COND_ZERO;
      terms[0].val = cond;
      terms[0].succ_true = 2;
      terms[0].succ_false = 1;
      terms[0].pc = 0x7204ULL;
      b.cur_block = 1u;
      const uint32_t neon = b.add(OP_NEON_INTRINSIC, 64u, p_v1, p_v1, kNoVal, 0ULL, 0x7208ULL);
      b.insts[neon].reg_class = REG_CLASS_VEC;
      b.insts[neon].vec_subview = VEC_SUB_D;
      b.insts[neon].vec_arrangement = ARR_2S;
      b.insts[neon].subop = IR_NEON_ADD;
      b.insts[neon].slot = reg_slot_vec(0u);
      terms[1].op = TERM_BR;
      terms[1].succ_true = 3;
      terms[1].pc = 0x720CULL;
      b.cur_block = 2u;
      terms[2].op = TERM_BR;
      terms[2].succ_true = 3;
      terms[2].pc = 0x7210ULL;
      b.cur_block = 3u;
      const uint32_t phi1 = b.add(OP_PHI, 32u, kNoVal, kNoVal, kNoVal, 0ULL, 0x7218ULL);
      b.insts[phi1].reg_class = REG_CLASS_VEC;
      b.insts[phi1].slot = reg_slot_vec(0u);
      b.insts[phi1].phi_off = 0u;
      b.insts[phi1].phi_cnt = 2u;
      terms[3].op = TERM_BR;
      terms[3].succ_true = 4;
      terms[3].pc = 0x721CULL;
      b.cur_block = 4u;
      const uint32_t phi2 = b.add(OP_PHI, 32u, kNoVal, kNoVal, kNoVal, 0ULL, 0x7224ULL);
      b.insts[phi2].reg_class = REG_CLASS_VEC;
      b.insts[phi2].slot = reg_slot_vec(0u);
      b.insts[phi2].phi_off = 2u;
      b.insts[phi2].phi_cnt = 1u;
      static PhiArg phi_args[3];
      phi_args[0] = PhiArg{1u, neon};
      phi_args[1] = PhiArg{2u, s_arm};
      phi_args[2] = PhiArg{3u, phi1};
      static uint32_t call_args[1];
      call_args[0] = phi2;
      uint32_t ret_v = kNoVal;
      if (bad_lane1) {
        ret_v = b.add(OP_NEON_INTRINSIC, 32u, phi2, kNoVal, kNoVal,
                      (32ULL << 8u) | 1ULL, 0x7228ULL);
        b.insts[ret_v].reg_class = REG_CLASS_GP;
        b.insts[ret_v].subop = IR_NEON_LANE_UMOV;
      } else {
        ret_v = b.add(OP_CALL, 64u, kNoVal, kNoVal, kNoVal, 0x9000ULL, 0x7228ULL);
        b.insts[ret_v].call_arg_off = 0u;
        b.insts[ret_v].call_arg_cnt = 1u;
      }
      terms[4].op = TERM_RET;
      terms[4].val = ret_v;
      terms[4].pc = 0x722CULL;
      uint32_t count = b.count;
      IrTypeMap tmap{};
      tmap.types = hex::arena_alloc_zeroed<IrType>(arena, count);
      tmap.sources = hex::arena_alloc_zeroed<TypeSource>(arena, count);
      tmap.value_count = count;
      tmap.types[cond] = IrType::uint_n(64u);
      tmap.types[s_arm] = IrType::float32(32u);
      tmap.types[p_v1] = IrType::vec(64u);
      tmap.types[neon] = IrType::uint_n(128u);
      tmap.types[phi1] = IrType::float32(32u);
      tmap.types[phi2] = IrType::float32(32u);
      tmap.types[ret_v] = bad_lane1 ? IrType::uint_n(32u) : IrType::uint_n(64u);
      IrCBackendInput in{};
      in.insts = b.insts;
      in.io_inst_count = &count;
      in.inst_cap = 128u;
      in.phi_args = phi_args;
      in.phi_arg_count = 3u;
      in.call_args = bad_lane1 ? nullptr : call_args;
      in.call_arg_count = bad_lane1 ? 0u : 1u;
      in.block_terms = terms;
      in.block_count = 5u;
      in.block_addrs = addrs;
      in.code_begin = 0x7200ULL;
      in.code_end = 0x7230ULL;
      in.types = &tmap;
      IrCBackendConfig cfg{};
      cfg.naming.default_func_name = "sub_7200";
      cfg.naming.default_func_name_len = 8u;
      cfg.naming.func_addr = 0x7200ULL;
      cfg.ret_type = bad_lane1 ? CType::u(32u) : CType::u(64u);
      cfg.display_abi_gaps = display;
      const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
      CHECK(res.ok && !res.arena_oom);
      if (display && !bad_lane1) {
        CHECK(res.unhandled_op_count == 0u);
      } else {
        CHECK(res.unhandled_op_count > 0u);
      }
    }
  }
}

static void test_narrow_vec_phi_checks_ordinary_arm_width() {
  static uint8_t arena_buf[512 * 1024];
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u, true, 64u, false, 0u, true);
    CHECK(res.ok && !res.arena_oom && res.unhandled_op_count != 0u);
  }
  {
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    const IrCBackendResult res = run_narrow_phi_lane(arena, 0u, true, 32u, false, 0u, true);
    CHECK(res.ok && !res.validate_failed());
  }
}

static void test_magic_division_provenance() {
  // Case C: full-width multiplier cannot be masked into a valid /7 magic.
  for (uint64_t m : {0x24924925ULL, 0x124924925ULL}) {
    MiniIrBuilder b;
    auto x=b.param(reg_slot_gp(0u),32u);
    auto z=b.add(OP_ZEXT,64u,x,kNoVal,kNoVal,32ULL);
    auto mul=b.add(OP_MUL,64u,z,b.konst(m,64u));
    auto t=b.add(OP_LSR,64u,mul,b.konst(32,64u));
    auto diff=b.add(OP_SUB,32u,x,t);
    auto half=b.add(OP_LSR,32u,diff,b.konst(1,32u));
    auto add=b.add(OP_ADD,32u,t,half);
    auto q=b.add(OP_LSR,32u,add,b.konst(2,32u));
    MagicDivMatch out{};
    const bool ok=match_magic_div_mod(b.insts,b.count,q,&out);
    CHECK(ok == (m == 0x24924925ULL));
    if (ok) CHECK(out.divisor == 7 && out.dividend == x && out.width == 32);
  }
  // Case D: only zero-extension supplies the unsigned 32-bit domain.
  for (IrOp ext : {OP_ZEXT, OP_SEXT}) {
    MiniIrBuilder b;
    auto x=b.param(reg_slot_gp(0u),32u);
    auto z=b.add(ext,64u,x,kNoVal,kNoVal,32ULL);
    auto m=b.add(OP_MUL,64u,z,b.konst(0x38e38e39ULL,64u));
    auto q=b.add(OP_LSR,64u,m,b.konst(33,64u));
    MagicDivMatch out{};
    const bool ok=match_magic_div_mod(b.insts,b.count,q,&out);
    CHECK(ok == (ext == OP_ZEXT));
    if (ok) CHECK(out.divisor == 9 && out.dividend == x && out.width == 32);
  }
  // Case B: an arithmetic postshift preserves negative quotients; LSR does not.
  for (IrOp op : {OP_ASR, OP_LSR}) {
    MiniIrBuilder b;
    auto x=b.param(reg_slot_gp(0u),64u);
    auto hi=b.add(OP_MUL,64u,x,b.konst(0x6666666666666667ULL,64u));
    b.insts[hi].subop=kMulSubopSmulh;
    auto q=b.add(op,64u,hi,b.konst(1,64u));
    auto sign=b.add(OP_LSR,64u,x,b.konst(63,64u));
    auto result=b.add(OP_ADD,64u,q,sign);
    MagicDivMatch out{};
    const bool ok=match_magic_div_mod(b.insts,b.count,result,&out);
    CHECK(ok == (op == OP_ASR));
    if (ok) CHECK(out.divisor == 5 && out.dividend == x && out.is_signed && out.width == 64);
  }
}

static void test_negative_const_add_sub_and_shift_sext_readability() {
  static uint8_t buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(buf, sizeof(buf));
  IrInst insts[32]{};
  uint32_t count = 0u;

  auto emit = [&](IrInst ins) -> uint32_t {
    const uint32_t id = count++;
    insts[id] = ins;
    return id;
  };

  // Param x0 (64-bit)
  IrInst p0{};
  p0.op = OP_PARAM;
  p0.reg_class = REG_CLASS_GP;
  p0.width = 64u;
  p0.slot = kSlotX0;
  p0.block = 0u;
  p0.pc = 0x1000ULL;
  const uint32_t x0 = emit(p0);

  // Case 1: x0 + 0xFFFFFFFFFFFFFFF0ULL -> a1 - 16
  IrInst c_neg16{};
  c_neg16.op = OP_CONST;
  c_neg16.reg_class = REG_CLASS_GP;
  c_neg16.width = 64u;
  c_neg16.imm = 0xFFFFFFFFFFFFFFF0ULL;
  c_neg16.block = 0u;
  c_neg16.pc = 0x1004ULL;
  const uint32_t k_neg16 = emit(c_neg16);

  IrInst add_neg{};
  add_neg.op = OP_ADD;
  add_neg.reg_class = REG_CLASS_GP;
  add_neg.width = 64u;
  add_neg.src0 = x0;
  add_neg.src1 = k_neg16;
  add_neg.block = 0u;
  add_neg.pc = 0x1008ULL;
  const uint32_t sub16_v = emit(add_neg);

  // Case 2: ASR(SHL(sub16_v, 32), 32) -> folds to OP_SEXT(sub16_v, 32) -> (int64_t)(int32_t)(a1 - 16)
  IrInst c32{};
  c32.op = OP_CONST;
  c32.reg_class = REG_CLASS_GP;
  c32.width = 64u;
  c32.imm = 32ULL;
  c32.block = 0u;
  c32.pc = 0x100CULL;
  const uint32_t k32 = emit(c32);

  IrInst shl32{};
  shl32.op = OP_SHL;
  shl32.reg_class = REG_CLASS_GP;
  shl32.width = 64u;
  shl32.src0 = sub16_v;
  shl32.src1 = k32;
  shl32.block = 0u;
  shl32.pc = 0x1010ULL;
  const uint32_t shl_v = emit(shl32);

  IrInst asr32{};
  asr32.op = OP_ASR;
  asr32.reg_class = REG_CLASS_GP;
  asr32.width = 64u;
  asr32.src0 = shl_v;
  asr32.src1 = k32;
  asr32.block = 0u;
  asr32.pc = 0x1014ULL;
  const uint32_t sext_v = emit(asr32);

  BlockTerm terms[1]{};
  terms[0].op = TERM_RET;
  terms[0].val = sext_v;
  terms[0].pc = 0x1018ULL;

  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &count;
  in.inst_cap = 32u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;

  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = "neg_off_and_sext";
  cfg.naming.default_func_name_len = 16u;
  cfg.ret_type = CType::i(64u);
  cfg.printer.emit_stdint_header = true;

  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && !res.validate_failed());
  CHECK(res.printed.text != nullptr);
  CHECK(std::strstr(res.printed.text, "v1 = a1 - 16;") != nullptr);
  CHECK(std::strstr(res.printed.text, "0xFFFFFFFFFFFFFFF0") == nullptr);
  CHECK(std::strstr(res.printed.text, "<< 32") == nullptr);
  CHECK(std::strstr(res.printed.text, ">> 32") == nullptr);
  CHECK(std::strstr(res.printed.text, "return (int64_t)(int32_t)v1;") != nullptr);
  const std::string c_sext(res.printed.text);

  // PR #10060 review executable regressions (Devin BUG_0001 & BUG_0002):
  // 1) csel_w_neg_lsr: CSEL W (0 or 1) + 0xfffffff0 -> LSR W #28 must return 15u (not -1 / 0xffffffffu).
  // 2) csel_x_wconst_add64: CSEL X (1 or 0) + (W-const 0xffffffff) must return 0x100000000ULL when a1!=0 (not 0).
  // 3) neg_off_and_sext: runtime verification of negative offset + sign extension.
  {
    static uint8_t out_mem[256 * 1024];
    static uint8_t scr_mem[256 * 1024];
    const uint32_t w_csel_lsr[] = {
        0x7100001fu, 0x52800021u, 0x1a8103e2u, 0x128001e3u, 0x0b030042u, 0x531c7c40u, 0xd65f03c0u};
    const uint32_t w_csel_add64[] = {
        0x7100001fu, 0xd2800021u, 0x9a9f1022u, 0x12800003u, 0x8b030040u, 0xd65f03c0u};

    auto decomp = [&](const uint32_t* words, uint32_t n, const char* name, std::string* out_c) {
      hex::Arena oa, sa;
      oa.init_fixed(out_mem, sizeof(out_mem));
      sa.init_fixed(scr_mem, sizeof(scr_mem));
      IrV2Inputs din{};
      din.words = words;
      din.word_count = n;
      din.base_addr = 0x4000ULL;
      din.name = name;
      din.name_len = static_cast<uint32_t>(std::strlen(name));
      din.emit_stdint_header = false;
      IrV2Result dr{};
      CHECK(decompile_arm64_ir_v2(oa, sa, din, &dr) == HEX_OK);
      CHECK(dr.text != nullptr && dr.text_len > 0u);
      *out_c = std::string(dr.text, dr.text_len);
    };

    std::string c1, c2;
    decomp(w_csel_lsr, 7u, "csel_w_neg_lsr", &c1);
    decomp(w_csel_add64, 6u, "csel_x_wconst_add64", &c2);

    auto run_argv = [](const std::vector<const char*>& argv) -> int {
      const pid_t pid = fork();
      if (pid < 0) return -1;
      if (pid == 0) {
        execvp(argv[0], const_cast<char* const*>(argv.data()));
        _exit(127);
      }
      int status = 0;
      if (waitpid(pid, &status, 0) < 0) return -1;
      return (WIFEXITED(status)) ? WEXITSTATUS(status) : -1;
    };

    const char* cc_bin = nullptr;
    for (const char* cand : {"clang", "gcc", "cc"}) {
      if (run_argv({cand, "--version", nullptr}) == 0) {
        cc_bin = cand;
        break;
      }
    }
    CHECK(cc_bin != nullptr);

    // PR #10060 HeyDeer Finding #2: float-typed GP register passed through
    // ASR(SHL(x, 24), 24) -> OP_SEXT(x, 8) must sign-extend raw GP bits
    // (1.0f = 0x3f800000 -> low byte 0x00 -> 0, NOT numeric (int8_t)1.0f == 1).
    std::string c_fp_sext;
    {
      hex::Arena oa, sa, ta;
      static uint8_t ty_mem[64 * 1024];
      oa.init_fixed(out_mem, sizeof(out_mem));
      sa.init_fixed(scr_mem, sizeof(scr_mem));
      ta.init_fixed(ty_mem, sizeof(ty_mem));

      IrInst insts[6]{};
      insts[0].block = 0u; insts[0].op = OP_PARAM; insts[0].width = 32u;
      insts[0].reg_class = REG_CLASS_GP; insts[0].slot = 0u; insts[0].pc = 0x5000ULL;
      insts[1].block = 0u; insts[1].op = OP_CONST; insts[1].width = 32u;
      insts[1].reg_class = REG_CLASS_GP; insts[1].imm = 24ULL; insts[1].pc = 0x5004ULL;
      insts[2].block = 0u; insts[2].op = OP_SHL; insts[2].width = 32u;
      insts[2].reg_class = REG_CLASS_GP; insts[2].src0 = 0u; insts[2].src1 = 1u; insts[2].pc = 0x5008ULL;
      insts[3].block = 0u; insts[3].op = OP_CONST; insts[3].width = 32u;
      insts[3].reg_class = REG_CLASS_GP; insts[3].imm = 24ULL; insts[3].pc = 0x500cULL;
      insts[4].block = 0u; insts[4].op = OP_ASR; insts[4].width = 32u;
      insts[4].reg_class = REG_CLASS_GP; insts[4].src0 = 2u; insts[4].src1 = 3u; insts[4].pc = 0x5010ULL;

      uint32_t inst_count = 5u;
      BlockTerm terms[1]{};
      terms[0].op = TERM_RET;
      terms[0].val = 4u;
      terms[0].pc = 0x5014ULL;

      IrTypeMap tmap{};
      tmap.value_count = 5u;
      tmap.types = ta.alloc<IrType>(5u);
      tmap.sources = ta.alloc<TypeSource>(5u);
      for (uint32_t i = 0u; i < 5u; ++i) {
        tmap.types[i] = IrType::unknown();
        tmap.sources[i] = TypeSource::NONE;
      }
      tmap.types[0] = IrType::float32();  // GP param x0 typed as float (e.g. from user struct field)
      tmap.sources[0] = TypeSource::INFERRED;

      const uint64_t baddrs[1] = {0x5000ULL};
      IrCBackendInput in{};
      in.insts = insts;
      in.io_inst_count = &inst_count;
      in.inst_cap = 6u;
      in.block_terms = terms;
      in.block_count = 1u;
      in.entry_block = 0u;
      in.block_addrs = baddrs;
      in.types = &tmap;

      IrCBackendConfig cfg{};
      cfg.ret_type = CType::u(32u);
      cfg.printer.emit_function_header = true;
      cfg.printer.elide_redundant_casts = true;
      cfg.naming.default_func_name = "sext_fp_raw_bits";
      cfg.naming.default_func_name_len = 16u;
      const IrCBackendResult r = run_ir_c_backend(oa, sa, in, cfg);
      CHECK(r.ok && r.printed.ok && r.printed.text != nullptr);
      c_fp_sext.assign(r.printed.text, r.printed.text_len);
      CHECK(c_fp_sext.find("union { float from; uint32_t to; }") != std::string::npos);
    }

    // PR #10060 HeyDeer Finding #1 (round 2): float-typed GP register passed through
    // OP_ZEXT(x, 8) (UXTB) must zero-extend raw GP bits (1.0f = 0x3f800000 -> 0, NOT 1).
    std::string c_fp_zext;
    {
      hex::Arena oa, sa, ta;
      static uint8_t ty_mem2[64 * 1024];
      oa.init_fixed(out_mem, sizeof(out_mem));
      sa.init_fixed(scr_mem, sizeof(scr_mem));
      ta.init_fixed(ty_mem2, sizeof(ty_mem2));

      IrInst insts[4]{};
      insts[0].block = 0u; insts[0].op = OP_PARAM; insts[0].width = 32u;
      insts[0].reg_class = REG_CLASS_GP; insts[0].slot = 0u; insts[0].pc = 0x5100ULL;
      insts[1].block = 0u; insts[1].op = OP_ZEXT; insts[1].width = 32u;
      insts[1].reg_class = REG_CLASS_GP; insts[1].src0 = 0u; insts[1].imm = 8ULL; insts[1].pc = 0x5104ULL;

      uint32_t inst_count = 2u;
      BlockTerm terms[1]{};
      terms[0].op = TERM_RET;
      terms[0].val = 1u;
      terms[0].pc = 0x5108ULL;

      IrTypeMap tmap{};
      tmap.value_count = 2u;
      tmap.types = ta.alloc<IrType>(2u);
      tmap.sources = ta.alloc<TypeSource>(2u);
      tmap.types[0] = IrType::float32();
      tmap.sources[0] = TypeSource::INFERRED;
      tmap.types[1] = IrType::unknown();
      tmap.sources[1] = TypeSource::NONE;

      const uint64_t baddrs[1] = {0x5100ULL};
      IrCBackendInput in{};
      in.insts = insts;
      in.io_inst_count = &inst_count;
      in.inst_cap = 4u;
      in.block_terms = terms;
      in.block_count = 1u;
      in.entry_block = 0u;
      in.block_addrs = baddrs;
      in.types = &tmap;

      IrCBackendConfig cfg{};
      cfg.ret_type = CType::u(32u);
      cfg.printer.emit_function_header = true;
      cfg.printer.elide_redundant_casts = true;
      cfg.naming.default_func_name = "zext_fp_raw_bits";
      cfg.naming.default_func_name_len = 16u;
      const IrCBackendResult r = run_ir_c_backend(oa, sa, in, cfg);
      CHECK(r.ok && r.printed.ok && r.printed.text != nullptr);
      c_fp_zext.assign(r.printed.text, r.printed.text_len);
      CHECK(c_fp_zext.find("union { float from; uint32_t to; }") != std::string::npos);
    }

    const char* tmp_env = std::getenv("TMPDIR");
    std::string dir_tmpl = (tmp_env && tmp_env[0] != '\0') ? std::string(tmp_env) : std::string("/tmp");
    while (!dir_tmpl.empty() && dir_tmpl.back() == '/') dir_tmpl.pop_back();
    dir_tmpl += "/hex_pr10060_reg_XXXXXX";
    std::vector<char> tmpl_buf(dir_tmpl.begin(), dir_tmpl.end());
    tmpl_buf.push_back('\0');
    char* created_dir = mkdtemp(tmpl_buf.data());
    CHECK(created_dir != nullptr);

    struct TempDirGuard {
      std::string dir;
      std::string c_file;
      std::string bin_file;
      void cleanup() const {
        if (!c_file.empty()) std::remove(c_file.c_str());
        if (!bin_file.empty()) std::remove(bin_file.c_str());
        if (!dir.empty()) rmdir(dir.c_str());
      }
      ~TempDirGuard() { cleanup(); }
    } guard{std::string(created_dir),
            std::string(created_dir) + "/reg.c",
            std::string(created_dir) + "/reg.bin"};

    std::FILE* fp = std::fopen(guard.c_file.c_str(), "w");
    if (!fp) { guard.cleanup(); CHECK(false); }
    std::fprintf(fp,
                 "#include <stdint.h>\n#include <stdio.h>\n%s\n%s\n%s\n%s\n%s\n"
                 "int main(void) {\n"
                 "  if ((uint32_t)csel_w_neg_lsr(0) != 15u) return 1;\n"
                 "  if ((uint32_t)csel_w_neg_lsr(1) != 15u) return 2;\n"
                 "  if ((uint64_t)csel_x_wconst_add64(0) != 0xffffffffULL) return 3;\n"
                 "  if ((uint64_t)csel_x_wconst_add64(1) != 0x100000000ULL) return 4;\n"
                 "  if ((uint64_t)csel_x_wconst_add64(42) != 0x100000000ULL) return 5;\n"
                 "  if ((int64_t)neg_off_and_sext(0ULL) != -16LL) return 6;\n"
                 "  if ((int64_t)neg_off_and_sext(0x100000010ULL) != 0LL) return 7;\n"
                 "  if ((uint32_t)sext_fp_raw_bits(1.0f) != 0u) return 8;\n"
                 "  union { uint32_t u; float f; } u_neg = { 0x3f8000ffu };\n"
                 "  if ((uint32_t)sext_fp_raw_bits(u_neg.f) != 0xffffffffu) return 9;\n"
                 "  if ((uint32_t)zext_fp_raw_bits(1.0f) != 0u) return 10;\n"
                 "  if ((uint32_t)zext_fp_raw_bits(u_neg.f) != 0xffu) return 11;\n"
                 "  return 0;\n"
                 "}\n",
                 c_sext.c_str(), c1.c_str(), c2.c_str(), c_fp_sext.c_str(), c_fp_zext.c_str());
    const int close_rc = std::fclose(fp);
    if (close_rc != 0) { guard.cleanup(); CHECK(false); }
    const int cc_rc = run_argv({cc_bin, "-x", "c", "-std=gnu11", "-O1",
                                guard.c_file.c_str(), "-o", guard.bin_file.c_str(), nullptr});
    if (cc_rc != 0) { guard.cleanup(); CHECK(false); }
    const int run_rc = run_argv({guard.bin_file.c_str(), nullptr});
    guard.cleanup();
    CHECK(run_rc == 0);
  }
}


// PR #10061 cubic review 4906154298: a user-renamed integer base takes the
// early `user_named_exact` index path. A W-register index (here a signed
// halfword load into W, typed int16_t) holds zero-extended bits in X, so the
// subscript must go through uint32_t there as well; before the fix the early
// return used `idx` unnormalized and C sign-extended it.
static void test_user_named_base_w_index_zero_extends() {
  MiniIrBuilder b;
  BlockTerm terms[1];
  uint64_t block_addrs[1] = {0x2000ULL};
  std::memset(terms, 0, sizeof(terms));
  terms[0].val = kNoVal;
  terms[0].succ_true = -1;
  terms[0].succ_false = -1;
  const uint32_t p0 = b.param(reg_slot_gp(0u), 64u, 0x2000ULL);  // buf (integer)
  const uint32_t p1 = b.param(reg_slot_gp(1u), 64u, 0x2000ULL);  // int16_t* source
  const uint32_t h = b.add(OP_MEM_LOAD, 32u, p1, kNoVal, kNoVal, 0ULL, 0x2000ULL);  // ldrsh w2, [x1]
  b.insts[h].mem_bytes = 2u;
  b.insts[h].mem_flags = IR_MEM_SIGNED;
  const uint32_t c3 = b.konst(3ULL, 64u, 0x2004ULL);
  const uint32_t off = b.add(OP_SHL, 64u, h, c3, kNoVal, 0ULL, 0x2004ULL);
  const uint32_t addr = b.add(OP_ADD, 64u, p0, off, kNoVal, 0ULL, 0x2004ULL);
  const uint32_t ld = b.add(OP_MEM_LOAD, 64u, addr, kNoVal, kNoVal, 0ULL, 0x2004ULL);  // ldr x0, [x0, x2, lsl #3]
  b.insts[ld].mem_bytes = 8u;
  const uint32_t mix = b.add(OP_XOR, 64u, ld, p0, kNoVal, 0ULL, 0x2008ULL);  // integer use of buf
  terms[0].op = TERM_RET;
  terms[0].val = mix;
  terms[0].pc = 0x200CULL;
  uint32_t inst_count = b.count;

  hex::decompiler::UserDecompileContext uctx{};
  uctx.reset();
  uctx.add_var_rename("a1", 2u, "buf", 3u);

  static uint8_t arena_buf[256 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  IrCBackendInput in{};
  in.insts = b.insts;
  in.io_inst_count = &inst_count;
  in.inst_cap = 128u;
  in.block_terms = terms;
  in.block_count = 1u;
  in.entry_block = 0u;
  in.block_addrs = block_addrs;
  in.user_ctx = &uctx;
  IrCBackendConfig cfg{};
  cfg.naming.func_addr = 0x2000ULL;
  const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
  CHECK(res.ok && res.printed.ok && res.printed.text != nullptr);
  CHECK(std::strstr(res.printed.text, "uint64_t buf") != nullptr);
  // Review 4906652610: pin the whole subscript (the halfword load cast to
  // uint32_t), not just any uint32_t index.
  CHECK(std::strstr(res.printed.text, "v1 = *(int16_t*)a2;") != nullptr);
  CHECK(std::strstr(res.printed.text, "((uint64_t*)buf)[(uint32_t)v1]") != nullptr);
}


static void test_resume_x8_general_reads_incoming_caller_stack() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t {
    return 0xd10003ffu | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t {
    return 0x910003ffu | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | (rd & 31u) | ((imm & 0xfffu) << 10u);
  };
  auto enc_stp_x_off = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9000000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldp_x_off = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9400000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldr_x_off = [](uint32_t rt, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xf9400000u | (rt & 31u) | ((rn & 31u) << 5u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (rt & 31u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_mov_x = [](uint32_t rd, uint32_t rm) -> uint32_t {
    return 0xaa0003e0u | (rd & 31u) | ((rm & 31u) << 16u);
  };
  auto enc_add_x = [](uint32_t rd, uint32_t rn, uint32_t rm) -> uint32_t {
    return 0x8b000000u | (rd & 31u) | ((rn & 31u) << 5u) | ((rm & 31u) << 16u);
  };
  auto enc_bl = [](int32_t delta_bytes) -> uint32_t {
    return 0x94000000u | (static_cast<uint32_t>(delta_bytes / 4) & 0x03ffffffu);
  };
  auto run_words = [](const uint32_t* words, uint32_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    static uint8_t out_buf[4 * 1024 * 1024];
    static uint8_t scratch_buf[4 * 1024 * 1024];
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x100000ULL;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out_arena, scratch_arena, in, &r);
  };

  // Positive: resume_x8_general function with 80B frame, 2 callee-saved GP pairs
  // (reg_spills = 4), reading incoming caller stack arg at [x29, #16] (sp_off == 0)
  // across local stack-bridge calls. Peak spills <= reg_spills, so extra == 0 and
  // stack_frame + 80 == entry_sp is invariant.
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                     // 0  sub sp, sp, #80
        enc_stp_x_off(22u, 21u, 31u, 32u),   // 1  stp x22, x21, [sp, #32]
        enc_stp_x_off(20u, 19u, 31u, 48u),   // 2  stp x20, x19, [sp, #48]
        enc_stp_x_off(29u, 30u, 31u, 64u),   // 3  stp x29, x30, [sp, #64]
        enc_add_x_sp(29u, 64u),              // 4  add x29, sp, #64
        enc_mov_x(21u, 2u),                  // 5  mov x21, x2
        enc_str_x_sp(2u, 0u),                // 6  str x2, [sp, #0]
        0xeb01001fu,                         // 7  cmp x0, x1
        0x9a813000u,                         // 8  csel x0, x0, x1, cc
        0x1a9f17f6u,                         // 9  cset w22, eq
        enc_ldr_x_off(20u, 29u, 16u),        // 10 ldr x20, [x29, #16]  (caller stack sp_off == 0)
        enc_add_x_sp(8u, 8u),                // 11 add x8, sp, #8       (X8 = local frame)
        enc_bl(256),                         // 12 bl callee1
        0x7100001fu,                         // 13 cmp w0, #0
        0x1a9613e0u,                         // 14 csel w0, wzr, w22, ne
        enc_str_x_sp(0u, 0u),                // 15 str x0, [sp, #0]
        enc_add_x_sp(8u, 16u),               // 16 add x8, sp, #16
        enc_mov_x(0u, 21u),                  // 17 mov x0, x21
        enc_add_x_sp(1u, 0u),                // 18 add x1, sp, #0
        enc_bl(256),                         // 19 bl callee2
        enc_ldr_x_off(0u, 31u, 8u),          // 20 ldr x0, [sp, #8]
        enc_bl(256),                         // 21 bl callee3
        enc_add_x(0u, 0u, 20u),              // 22 add x0, x0, x20      (use caller stack arg)
        enc_ldp_x_off(29u, 30u, 31u, 64u),   // 23 ldp x29, x30, [sp, #64]
        enc_ldp_x_off(20u, 19u, 31u, 48u),   // 24 ldp x20, x19, [sp, #48]
        enc_ldp_x_off(22u, 21u, 31u, 32u),   // 25 ldp x22, x21, [sp, #32]
        enc_add_sp(80u),                     // 26 add sp, sp, #80
        0xd65f03c0u,                         // 27 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "rfg_incoming_caller_stack", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "stack_frame + 80") != nullptr);
    CHECK(std::strstr(r.text, "uint8_t stack_frame[") == nullptr);
    CHECK(std::strstr(r.text, "sub sp, sp, #16") == nullptr);

    // Display mode must remain untouched (no asm resume stub emitted).
    IrV2Result rd{};
    const auto std_st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                                  "rfg_incoming_caller_stack_disp", IrV2OutputIntent::Display, rd);
    CHECK(std_st == HEX_OK && rd.text != nullptr);
    CHECK(std::strstr(rd.text, "__asm__(") == nullptr);
  }

  // Negative 1: resume_x8_general function reading [x29, #16] where live values
  // across the call exceed reg_spills (3 live GP values > 2 from 1 pair).
  // resume_no_caller_stack == false keeps max_spills == reg_spills so it MUST fail closed.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                     // 0  sub sp, sp, #64
        enc_stp_x_off(22u, 21u, 31u, 32u),   // 1  stp x22, x21, [sp, #32] (reg_spills = 2)
        enc_stp_x_off(29u, 30u, 31u, 48u),   // 2  stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),              // 3  add x29, sp, #48
        enc_mov_x(21u, 2u),                  // 4  mov x21, x2
        enc_str_x_sp(2u, 0u),                // 5  str x2, [sp, #0]
        0xeb01001fu,                         // 6  cmp x0, x1
        0x9a813000u,                         // 7  csel x0, x0, x1, cc
        0x1a9f17f6u,                         // 8  cset w22, eq (3 live GP vars: a1, a2, a3)
        enc_ldr_x_off(10u, 29u, 16u),        // 9  ldr x10, [x29, #16] (caller stack sp_off == 0)
        enc_str_x_sp(10u, 24u),              // 10 str x10, [sp, #24]
        enc_add_x_sp(8u, 8u),                // 11 add x8, sp, #8
        enc_bl(256),                         // 12 bl callee1
        0x7100001fu,                         // 13 cmp w0, #0
        0x1a9613e0u,                         // 14 csel w0, wzr, w22, ne
        enc_str_x_sp(0u, 0u),                // 15 str x0, [sp, #0]
        enc_add_x_sp(8u, 16u),               // 16 add x8, sp, #16
        enc_mov_x(0u, 21u),                  // 17 mov x0, x21
        enc_add_x_sp(1u, 0u),                // 18 add x1, sp, #0
        enc_bl(256),                         // 19 bl callee2
        enc_ldr_x_off(0u, 31u, 8u),          // 20 ldr x0, [sp, #8]
        enc_bl(256),                         // 21 bl callee3
        enc_ldp_x_off(29u, 30u, 31u, 48u),   // 22 ldp x29, x30, [sp, #48]
        enc_ldp_x_off(22u, 21u, 31u, 32u),   // 23 ldp x22, x21, [sp, #32]
        enc_add_sp(64u),                     // 24 add sp, sp, #64
        0xd65f03c0u,                         // 25 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "rfg_incoming_spill_overflow", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 2: non-resumable escaped frame reading [x29, #16] (reads_incoming == true,
  // resume_x8_general == false). Must still keep frame_size == 0 (never emit a local
  // uint8_t stack_frame[N] array that would trigger out-of-bounds UB on caller stack).
  {
    const uint32_t words[] = {
        enc_sub_sp(32u),                     // 0  sub sp, sp, #32
        enc_stp_x_off(29u, 30u, 31u, 16u),   // 1  stp x29, x30, [sp, #16]
        enc_add_x_sp(29u, 16u),              // 2  add x29, sp, #16
        enc_ldr_x_off(1u, 29u, 16u),         // 3  ldr x1, [x29, #16] (caller stack sp_off == 0)
        enc_add_x_sp(0u, 0u),                // 4  add x0, sp, #0     (escapes local SP)
        enc_str_x_sp(1u, 0u),                // 5  str x1, [sp, #0]
        enc_ldp_x_off(29u, 30u, 31u, 16u),   // 6  ldp x29, x30, [sp, #16]
        enc_add_sp(32u),                     // 7  add sp, sp, #32
        0xd65f03c0u,                         // 8  ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "non_resumable_incoming_stack", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "uint8_t stack_frame[") == nullptr);
    CHECK(std::strstr(r.text, "in_sp") != nullptr);
  }
}


// PR #10016 R14 Wave 2B (Agent D):
// 1. S1 / D-R1: Read-only caller-stack loads on private_call_frame (1027, 1920, 1733).
// 2. D-R2: Disjoint odd/gapped callee-saved GP prologue saves (3436).
// 3. D-R4: Bottom-of-frame pre-indexed stp x29,x30,[sp,#-N]! / post-indexed ldp epilogue (2204).
static void test_r14_wave2b_stack_bridge_fixes() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t {
    return 0xd10003ffu | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t {
    return 0x910003ffu | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | (rd & 31u) | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_x_imm = [](uint32_t rd, uint32_t rn, uint32_t imm) -> uint32_t {
    return 0x91000000u | (rd & 31u) | ((rn & 31u) << 5u) | ((imm & 0xfffu) << 10u);
  };
  auto enc_stp_x_off = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9000000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldp_x_off = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9400000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_stp_x_pre = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9800000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldp_x_post = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa8c00000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldr_x_off = [](uint32_t rt, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xf9400000u | (rt & 31u) | ((rn & 31u) << 5u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_str_x_off = [](uint32_t rt, uint32_t rn, uint32_t off) -> uint32_t {
    return 0xf9000000u | (rt & 31u) | ((rn & 31u) << 5u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (rt & 31u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_ldr_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf94003e0u | (rt & 31u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_movz_x = [](uint32_t rd, uint32_t imm16) -> uint32_t {
    return 0xd2800000u | ((imm16 & 0xffffu) << 5u) | (rd & 31u);
  };
  auto enc_bl = [](int32_t delta_bytes) -> uint32_t {
    return 0x94000000u | (static_cast<uint32_t>(delta_bytes / 4) & 0x03ffffffu);
  };
  auto run_words = [](const uint32_t* words, uint32_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    static uint8_t out_buf[4 * 1024 * 1024];
    static uint8_t scratch_buf[4 * 1024 * 1024];
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x100000ULL;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out_arena, scratch_arena, in, &r);
  };

  // --- Fix S1 / D-R1 Positive: read-only caller-stack load on private_call_frame (1027/1920 shape) ---
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                     // 0  sub sp, sp, #64
        enc_stp_x_off(29u, 30u, 31u, 48u),   // 1  stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),              // 2  add x29, sp, #48
        enc_ldr_x_off(9u, 29u, 16u),         // 3  ldr x9, [x29, #16]  (caller stack sp_off == 0)
        enc_str_x_sp(9u, 0u),                // 4  str x9, [sp, #0]    (outgoing stack arg)
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(256),                         // 13 bl callee
        enc_ldp_x_off(29u, 30u, 31u, 48u),   // 14 ldp x29, x30, [sp, #48]
        enc_add_sp(64u),                     // 15 add sp, sp, #64
        0xd65f03c0u,                         // 16 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "ro_caller_stack_private_frame", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "mov x9, sp") != nullptr);
    CHECK(std::strstr(r.text, "const unsigned char *in_sp") != nullptr);
    CHECK(std::strstr(r.text, "stack_frame[") != nullptr);
    CHECK(std::strstr(r.text, "in_sp -") == nullptr);
    CHECK(std::strstr(r.text, "in_sp-") == nullptr);
    // Display invariance: Display mode must NOT emit asm stub or mov x9, sp.
    IrV2Result d{};
    const auto dst = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                               "ro_caller_stack_private_frame", IrV2OutputIntent::Display, d);
    CHECK(dst == HEX_OK && d.text != nullptr);
    CHECK(std::strstr(d.text, "mov x9, sp") == nullptr);
    CHECK(std::strstr(d.text, "const unsigned char *in_sp") == nullptr);
  }

  // --- Fix S1 / D-R1 Negative 1: write to [x29, #16] (sp_off == 0) must stay rejected ---
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_str_x_off(0u, 29u, 16u),         // str x0, [x29, #16] -> write to caller stack!
        enc_str_x_sp(1u, 0u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(256),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_add_sp(64u),
        0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "rw_caller_stack_rejected", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // --- Fix S1 / D-R1 Negative 2: escaped va_list (add x0, x29, #16 passed to bl) must stay rejected ---
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        enc_ldr_x_off(9u, 29u, 16u),
        enc_str_x_sp(9u, 0u),
        enc_add_x_imm(0u, 29u, 16u),         // add x0, x29, #16 -> escaped caller-stack ptr!
        enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(256),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_add_sp(64u),
        0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "escaped_valist_caller_stack_rejected", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // --- Fix S1 / D-R1 Negative 3: straddling load at sp_off == -8 (16B ldr q0, [x29, #8]) must stay rejected ---
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),
        enc_stp_x_off(29u, 30u, 31u, 48u),
        enc_add_x_sp(29u, 48u),
        0x3dc003a0u | (1u << 10u),           // ldr q0, [x29, #16] -> wait, encode 16B load at [x29, #8]: ldur q0, [x29, #8]
        enc_str_x_sp(0u, 0u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(256),
        enc_ldp_x_off(29u, 30u, 31u, 48u),
        enc_add_sp(64u),
        0xd65f03c0u,
    };
    // ldur q0, [x29, #8]: 0x3cc083a0 (sp_off = -16 + 8 = -8, bytes = 16 -> [-8, +8) straddles 0!)
    uint32_t w2[sizeof(words) / sizeof(words[0])];
    std::memcpy(w2, words, sizeof(words));
    w2[3] = 0x3cc083a0u;
    IrV2Result r{};
    const auto st = run_words(w2, static_cast<uint32_t>(sizeof(w2) / sizeof(w2[0])),
                              "straddling_caller_stack_rejected", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // --- Fix D-R2 Positive: odd & gapped disjoint callee-saved GP prologue (3436 shape) ---
  {
    const uint32_t words[] = {
        enc_sub_sp(80u),                     // 0  sub sp, sp, #80
        enc_stp_x_off(29u, 30u, 31u, 64u),   // 1  stp x29, x30, [sp, #64]
        enc_stp_x_off(20u, 19u, 31u, 48u),   // 2  stp x20, x19, [sp, #48]
        enc_str_x_sp(21u, 24u),              // 3  str x21, [sp, #24]  (odd 3rd reg + 16B gap at #32..#47)
        enc_str_x_sp(0u, 32u),               // 4  str x0, [sp, #32]   (ordinary store in gap, disjoint!)
        enc_movz_x(8u, 77u),                 // 5  movz x8, #77
        enc_str_x_sp(8u, 0u),                // 6  str x8, [sp, #0]    (outgoing stack arg)
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(256),                         // 15 bl callee
        enc_ldr_x_sp(21u, 24u),              // 16 ldr x21, [sp, #24]
        enc_ldp_x_off(20u, 19u, 31u, 48u),   // 17 ldp x20, x19, [sp, #48]
        enc_ldp_x_off(29u, 30u, 31u, 64u),   // 18 ldp x29, x30, [sp, #64]
        enc_add_sp(80u),                     // 19 add sp, sp, #80
        0xd65f03c0u,                         // 20 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "odd_gapped_callee_gp_prologue", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.text != nullptr);
    CHECK(std::strstr(r.text, "in_x21") != nullptr);
  }

  // --- Fix D-R2 Negative: cubic_p1_spill_preserved single-reg save stays rejected ---
  {
    const uint32_t words[] = {
        enc_sub_sp(32u),
        enc_stp_x_off(29u, 30u, 31u, 16u),
        enc_str_x_sp(19u, 8u),
        enc_movz_x(8u, 77u),
        enc_str_x_sp(8u, 0u),
        enc_movz_x(0u, 1u), enc_movz_x(1u, 2u), enc_movz_x(2u, 3u), enc_movz_x(3u, 4u),
        enc_movz_x(4u, 5u), enc_movz_x(5u, 6u), enc_movz_x(6u, 7u), enc_movz_x(7u, 8u),
        enc_bl(256),
        enc_ldr_x_sp(19u, 8u),
        enc_ldp_x_off(29u, 30u, 31u, 16u),
        enc_add_sp(32u),
        0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "cubic_p1_single_spill_stays_rejected", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }
}


// PR #10016 R15 Role D (Cluster D2, corpus 2204 / 3576):
// Entry `stp x29, x30` reaching every returning exit's restore, with a later
// dynamic SP-derived write, gets IR_MEM_PRE_ESCAPE_SAVE (never IR_MEM_CALLEE_SPILL
// or IR_MEM_FRAME_RECORD) so returning calls strictly before the dynamic write
// are bounded while post-write calls, concrete clobbers, 0-return functions,
// and missing-restore exits fail closed.
static void test_r15_role_d_pre_escape_fp_lr_dynamic_write() {
  auto enc_sub_sp = [](uint32_t imm) -> uint32_t {
    return 0xd10003ffu | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_sp = [](uint32_t imm) -> uint32_t {
    return 0x910003ffu | ((imm & 0xfffu) << 10u);
  };
  auto enc_add_x_sp = [](uint32_t rd, uint32_t imm) -> uint32_t {
    return 0x910003e0u | (rd & 31u) | ((imm & 0xfffu) << 10u);
  };
  auto enc_stp_x_off = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9000000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldp_x_off = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9400000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_stp_x_pre = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa9800000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_ldp_x_post = [](uint32_t rt, uint32_t rt2, uint32_t rn, int32_t off) -> uint32_t {
    return 0xa8c00000u | (rt & 31u) | ((rn & 31u) << 5u) | ((rt2 & 31u) << 10u) |
           ((static_cast<uint32_t>(off / 8) & 0x7fu) << 15u);
  };
  auto enc_str_x_sp = [](uint32_t rt, uint32_t off) -> uint32_t {
    return 0xf90003e0u | (rt & 31u) | (((off / 8u) & 0xfffu) << 10u);
  };
  auto enc_strb_w_sp_reg = [](uint32_t rt, uint32_t rm) -> uint32_t {
    // strb w<rt>, [sp, x<rm>]
    return 0x38206be0u | ((rm & 31u) << 16u) | (rt & 31u);
  };
  auto enc_str_w_sp_reg = [](uint32_t rt, uint32_t rm) -> uint32_t {
    // str w<rt>, [sp, x<rm>]
    return 0xb8206be0u | ((rm & 31u) << 16u) | (rt & 31u);
  };
  auto enc_cbz_x = [](uint32_t rt, int32_t delta_bytes) -> uint32_t {
    return 0xb4000000u | ((static_cast<uint32_t>(delta_bytes / 4) & 0x7ffffu) << 5u) | (rt & 31u);
  };
  auto enc_bl = [](int32_t delta_bytes) -> uint32_t {
    return 0x94000000u | (static_cast<uint32_t>(delta_bytes / 4) & 0x03ffffffu);
  };
  auto run_words = [](const uint32_t* words, uint32_t n, const char* name,
                      IrV2OutputIntent intent, IrV2Result& r) {
    static uint8_t out_buf[4 * 1024 * 1024];
    static uint8_t scratch_buf[4 * 1024 * 1024];
    hex::Arena out_arena, scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = n;
    in.base_addr = 0x100000ULL;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out_arena, scratch_arena, in, &r);
  };

  // Positive 1 (corpus 2204 shape): bottom-of-frame stp x29,x30,[sp,#-112]!,
  // returning bl before dynamic SP-derived strb, returning ldp + cold noreturn.
  {
    const uint32_t words[] = {
        enc_stp_x_pre(29u, 30u, 31u, -112),  // 0  stp x29, x30, [sp, #-112]!
        enc_add_x_sp(29u, 0u),               // 1  mov x29, sp
        enc_str_x_sp(0u, 104u),              // 2  str x0, [sp, #104]
        enc_bl(256),                         // 3  bl callee (strictly before dynamic write)
        enc_cbz_x(0u, 16),                   // 4  cbz x0, +16 (cold noreturn at #8)
        enc_strb_w_sp_reg(0u, 0u),           // 5  strb w0, [sp, x0] (dynamic SP-derived write)
        enc_ldp_x_post(29u, 30u, 31u, 112),  // 6  ldp x29, x30, [sp], #112
        0xd65f03c0u,                         // 7  ret
        0xd4200020u,                         // 8  brk #1 (cold noreturn)
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_d2_pos_2204_shape", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.text != nullptr);
    IrV2Result d{};
    const auto dst = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                               "r15_d2_pos_2204_shape", IrV2OutputIntent::Display, d);
    CHECK(dst == HEX_OK && d.text != nullptr);
  }

  // Positive 2 (corpus 3576 shape): top-of-frame sub sp,#64; stp x20,x19,[sp,#32];
  // stp x29,x30,[sp,#48]; mov x0,sp; bl callee before dynamic SP-derived str, returning ldp.
  {
    const uint32_t words[] = {
        enc_sub_sp(64u),                     // 0  sub sp, sp, #64
        enc_stp_x_off(20u, 19u, 31u, 32),    // 1  stp x20, x19, [sp, #32]
        enc_stp_x_off(29u, 30u, 31u, 48),    // 2  stp x29, x30, [sp, #48]
        enc_add_x_sp(29u, 48u),              // 3  add x29, sp, #48
        enc_add_x_sp(0u, 0u),                // 4  mov x0, sp
        enc_bl(256),                         // 5  bl callee (strictly before dynamic write)
        enc_str_w_sp_reg(0u, 0u),            // 6  str w0, [sp, x0] (dynamic SP-derived write)
        enc_ldp_x_off(29u, 30u, 31u, 48),    // 7  ldp x29, x30, [sp, #48]
        enc_ldp_x_off(20u, 19u, 31u, 32),    // 8  ldp x20, x19, [sp, #32]
        enc_add_sp(64u),                     // 9  add sp, sp, #64
        0xd65f03c0u,                         // 10 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_d2_pos_3576_shape", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.text != nullptr);
    IrV2Result d{};
    const auto dst = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                               "r15_d2_pos_3576_shape", IrV2OutputIntent::Display, d);
    CHECK(dst == HEX_OK && d.text != nullptr);
  }

  // Negative 1: bl AFTER dynamic SP-derived write must fail closed.
  {
    const uint32_t words[] = {
        enc_stp_x_pre(29u, 30u, 31u, -112),  // 0  stp x29, x30, [sp, #-112]!
        enc_add_x_sp(29u, 0u),               // 1  mov x29, sp
        enc_str_x_sp(0u, 104u),              // 2  str x0, [sp, #104]
        enc_strb_w_sp_reg(0u, 1u),           // 3  strb w0, [sp, x1] (BEFORE bl!)
        enc_bl(256),                         // 4  bl callee (NOT before dynamic write)
        enc_ldp_x_post(29u, 30u, 31u, 112),  // 5  ldp x29, x30, [sp], #112
        0xd65f03c0u,                         // 6  ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_d2_neg_call_after_dyn_write", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 2: concrete store clobbering x29 save slot before ldp must fail closed.
  {
    const uint32_t words[] = {
        enc_stp_x_pre(29u, 30u, 31u, -112),  // 0  stp x29, x30, [sp, #-112]!
        enc_add_x_sp(29u, 0u),               // 1  mov x29, sp
        enc_str_x_sp(0u, 104u),              // 2  str x0, [sp, #104]
        enc_bl(256),                         // 3  bl callee
        enc_strb_w_sp_reg(0u, 0u),           // 4  strb w0, [sp, x0]
        enc_str_x_sp(0u, 0u),                // 5  str x0, [sp, #0] (clobbers x29 save slot!)
        enc_ldp_x_post(29u, 30u, 31u, 112),  // 6  ldp x29, x30, [sp], #112
        0xd65f03c0u,                         // 7  ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_d2_neg_clobbered_fp_slot", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 3: 0 returning exits (only noreturn brk) with dynamic write must fail closed.
  {
    const uint32_t words[] = {
        enc_stp_x_pre(29u, 30u, 31u, -112),  // 0  stp x29, x30, [sp, #-112]!
        enc_add_x_sp(29u, 0u),               // 1  mov x29, sp
        enc_str_x_sp(0u, 104u),              // 2  str x0, [sp, #104]
        enc_bl(256),                         // 3  bl callee
        enc_strb_w_sp_reg(0u, 0u),           // 4  strb w0, [sp, x0]
        0xd4200020u,                         // 5  brk #1 (0 returning exits)
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_d2_neg_zero_ret_exits", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 4: returning exit without matching ldp x29,x30 must fail closed.
  {
    const uint32_t words[] = {
        enc_stp_x_pre(29u, 30u, 31u, -112),  // 0  stp x29, x30, [sp, #-112]!
        enc_add_x_sp(29u, 0u),               // 1  mov x29, sp
        enc_str_x_sp(0u, 104u),              // 2  str x0, [sp, #104]
        enc_bl(256),                         // 3  bl callee
        enc_strb_w_sp_reg(0u, 0u),           // 4  strb w0, [sp, x0]
        enc_add_sp(112u),                    // 5  add sp, sp, #112 (no ldp!)
        0xd65f03c0u,                         // 6  ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_d2_neg_no_restore_ldp", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }
}


// #10016 R15 Role S (Cluster S3, corpus 2033):
// Allow post-call local stack-to-stack store strictly within [min_escaped_off, -16)
// + 2-GP {x0, x1} return in returned_frame_epilogue / emit_terminal_frame.
// Strictly reject out-of-range stack stores, non-local/caller-stack stores,
// SP-derived stored values, >2-GP returns, and SIMD return shapes.
static void test_r15_role_s_frame_epilogue_stack_copy_gp2_ret() {
  auto run_words = [](const uint32_t* words, uint32_t count, const char* name,
                      IrV2OutputIntent intent, IrV2Result& out_res) {
    static unsigned char s_out[4u * 1024u * 1024u];
    static unsigned char s_scratch[8u * 1024u * 1024u];
    hex::Arena out_arena;
    hex::Arena scratch_arena;
    out_arena.init_fixed(s_out, sizeof(s_out));
    scratch_arena.init_fixed(s_scratch, sizeof(s_scratch));
    IrV2Inputs in{};
    in.words = words;
    in.word_count = count;
    in.base_addr = 0x100716b64ULL;
    in.name = name;
    in.name_len = static_cast<uint32_t>(std::strlen(name));
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.output_intent = intent;
    return decompile_arm64_ir_v2(out_arena, scratch_arena, in, &out_res);
  };

  // Positive (corpus 2033 shape): pre-BL writes [sp+8], [sp+16], [sp+24];
  // X0 = sp+16 (min_escaped_off = -48); post-BL 16B copy [sp+16..31] -> [sp+32..47]
  // strictly within [-48, -16), then ldur x0, [x29, #-16]; ldur x1, [x29, #-8]; ret.
  {
    const uint32_t words[] = {
        0xd10103ffu,  //  0 sub  sp, sp, #0x40
        0xa9037bfdu,  //  1 stp  x29, x30, [sp, #48]
        0x9100c3fdu,  //  2 add  x29, sp, #0x30
        0xaa0003e8u,  //  3 mov  x8, x0
        0x910043e0u,  //  4 add  x0, sp, #0x10
        0xf9000be8u,  //  5 str  x8, [sp, #16]
        0xf9000fe1u,  //  6 str  x1, [sp, #24]
        0xf90007e2u,  //  7 str  x2, [sp, #8]
        0xf94007e9u,  //  8 ldr  x9, [sp, #8]
        0xd2800008u,  //  9 mov  x8, #0x0
        0xeb090101u,  // 10 subs x1, x8, x9
        0x94000008u,  // 11 bl   +0x20
        0x3dc007e0u,  // 12 ldr  q0, [sp, #16]
        0x3c9f03a0u,  // 13 stur q0, [x29, #-16]
        0xf85f03a0u,  // 14 ldur x0, [x29, #-16]
        0xf85f83a1u,  // 15 ldur x1, [x29, #-8]
        0xa9437bfdu,  // 16 ldp  x29, x30, [sp, #48]
        0x910103ffu,  // 17 add  sp, sp, #0x40
        0xd65f03c0u,  // 18 ret
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_pos_2033", IrV2OutputIntent::Recompile, r);
    CHECK(st == HEX_OK && r.validate.ok && r.text != nullptr);
    CHECK(std::strstr(r.text, "hex_epilogue_r15_s3_pos_2033") != nullptr);
    CHECK(std::strstr(r.text, "hex_ret_gp2_t") != nullptr);
    CHECK(std::strstr(r.text, ".r0 =") != nullptr && std::strstr(r.text, ".r1 =") != nullptr);

    // Display invariance: Display mode must not emit hex_epilogue_ or hex_ret_gp2_t.
    IrV2Result dr{};
    const auto dst = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                               "r15_s3_pos_2033", IrV2OutputIntent::Display, dr);
    CHECK(dst == HEX_OK && dr.text != nullptr);
    CHECK(std::strstr(dr.text, "hex_epilogue_") == nullptr);
    CHECK(std::strstr(dr.text, "hex_ret_gp2_t") == nullptr);
  }

  // Negative 1: post-BL store below min_escaped_off (str q0, [sp, #0], off=-64 < -48).
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xaa0003e8u, 0x910043e0u,
        0xf9000be8u, 0xf9000fe1u, 0xf90007e2u, 0xf94007e9u, 0xd2800008u,
        0xeb090101u, 0x94000008u, 0x3dc007e0u,
        0x3d8003e0u,  // str q0, [sp, #0] (below min_escaped_off = -48!)
        0xf94003e0u,  // ldr x0, [sp, #0]
        0xf94007e1u,  // ldr x1, [sp, #8]
        0xa9437bfdu, 0x910103ffu, 0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_neg_below_escaped", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 2: post-BL store overlapping FP/LR (stur q0, [x29, #0], off=-16).
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xaa0003e8u, 0x910043e0u,
        0xf9000be8u, 0xf9000fe1u, 0xf90007e2u, 0xf94007e9u, 0xd2800008u,
        0xeb090101u, 0x94000008u, 0x3dc007e0u,
        0x3c8003a0u,  // stur q0, [x29, #0] (clobbers FP/LR!)
        0xf85f03a0u, 0xf85f83a1u,
        0xa9437bfdu, 0x910103ffu, 0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_neg_store_fplr", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 3: post-BL non-local / caller-stack store (str x0, [x29, #16]).
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xaa0003e8u, 0x910043e0u,
        0xf9000be8u, 0xf9000fe1u, 0xf90007e2u, 0xf94007e9u, 0xd2800008u,
        0xeb090101u, 0x94000008u, 0x3dc007e0u, 0x3c9f03a0u,
        0xf9000ba0u,  // str x0, [x29, #16] (caller stack!)
        0xf85f03a0u, 0xf85f83a1u,
        0xa9437bfdu, 0x910103ffu, 0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_neg_caller_stack_store", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 4: post-BL store of an SP-derived pointer value.
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xaa0003e8u, 0x910043e0u,
        0xf9000be8u, 0xf9000fe1u, 0xf90007e2u, 0xf94007e9u, 0xd2800008u,
        0xeb090101u, 0x94000008u,
        0x910043e8u,  // add x8, sp, #16 (SP-derived!)
        0xf81f03a8u,  // stur x8, [x29, #-16]
        0xf81f83a0u,  // stur x0, [x29, #-8]
        0xf85f03a0u, 0xf85f83a1u,
        0xa9437bfdu, 0x910103ffu, 0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_neg_sp_derived_store", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 5: >2-GP return shape ({x0, x1, x2} all live at ret).
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xaa0003e8u, 0x910043e0u,
        0xf9000be8u, 0xf9000fe1u, 0xf90007e2u, 0xf94007e9u, 0xd2800008u,
        0xeb090101u, 0x94000008u, 0x3dc007e0u, 0x3c9f03a0u,
        0xf85f03a0u,  // ldur x0, [x29, #-16]
        0xf85f83a1u,  // ldur x1, [x29, #-8]
        0xf9400be2u,  // ldr  x2, [sp, #16] (3rd GP return!)
        0xa9437bfdu, 0x910103ffu, 0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_neg_3gp_ret", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }

  // Negative 6: SIMD return shape (unused post-BL ldr q0, [sp, #16] reaching ret).
  {
    const uint32_t words[] = {
        0xd10103ffu, 0xa9037bfdu, 0x9100c3fdu, 0xaa0003e8u, 0x910043e0u,
        0xf9000be8u, 0xf9000fe1u, 0xf90007e2u, 0xf94007e9u, 0xd2800008u,
        0xeb090101u, 0x94000008u,
        0x3dc007e0u,  // ldr q0, [sp, #16] (unused SIMD return!)
        0xf9400be0u,  // ldr x0, [sp, #16]
        0xf9400fe1u,  // ldr x1, [sp, #24]
        0xa9437bfdu, 0x910103ffu, 0xd65f03c0u,
    };
    IrV2Result r{};
    const auto st = run_words(words, static_cast<uint32_t>(sizeof(words) / sizeof(words[0])),
                              "r15_s3_neg_simd_ret", IrV2OutputIntent::Recompile, r);
    CHECK(st != HEX_OK);
  }
}

// REG-ELF-FP-PARSE: strtod reads two pointers in X0/X1 and returns
// a double in D0. Neither a spelling nor an integer result certifies it.
static void check_elf_float_converters() {
  for (const auto name : {hex::StringView("strtod"), hex::StringView("atof"), hex::StringView("strtof")}) {
    SsaCallSite site{};
    site.has_proto = site.library_proto = site.ret_declared = true;
    site.target = site.abi.call_target = 0x9000u;
    site.abi.variant = hex::abi::Arm64AbiVariant::AAPCS64;
    site.abi.ret.kind = hex::decomp::ir::CallReturnKind::FP_SCALAR;
    site.abi.ret.bits = name == "strtof" ? 32u : 64u;
    site.abi.fp_ret_mask = 1u;
    site.arg_count = name == "atof" ? 1u : 2u;
    for (uint32_t i = 0; i < site.arg_count; ++i) {
      auto& arg = site.abi.args[i];
      arg.kind = hex::decomp::ir::CallArgBindingKind::REG;
      arg.reg_count = 1u;
      arg.regs[0].bank = hex::abi::RegBank::GP;
      arg.regs[0].index = i;
      arg.param_index = i;
      arg.abi_class = hex::abi::AbiClass::POINTER;
      arg.bits = 64u;
    }
    const auto result = CType::f(site.abi.ret.bits);
    auto match = [&]() { return library_signature(site, name, site.arg_count, result); };
    const auto* sig = match();
    CHECK(sig && sig->param_types[0].is_const && sig->param_types[0].ptr_depth == 1u);
    if (site.arg_count == 2) CHECK(sig->param_types[1].ptr_depth == 2u && !sig->param_types[1].is_const);
    CHECK(!library_signature(site, name, site.arg_count, CType::u(64u)));
    site.abi.fp_ret_mask = 2u;
    CHECK(!match());
    site.abi.fp_ret_mask = 1u;
    site.abi.gp_ret_mask = 1u;
    CHECK(!match());
    site.abi.gp_ret_mask = 0;
    site.library_proto = false;
    CHECK(!match());
    site.library_proto = true;
    site.abi.args[0].regs[0].index = 1u;
    CHECK(!match());
  }
}

// REG-SPLIT-SAVE: a shrink-wrapped save joins an untouched register
// before a second save on the cold path. Exercise real A64 lifting, the
// library ABI table and the emitted function, including the bypass edge.
static void test_split_save() {
  struct Symbols {
    hex::abi::TypeDesc args[3]{};
    bool library;
    static const char* name(uint64_t address) {
      return address == 0x1100 ? "strtol" : "__stack_chk_fail";
    }
  };
  auto run = [](uint32_t endptr, uint32_t observe, bool library, uint32_t save = 0xa9015bf5,
                const hex::decompiler::UserDecompileContext* ctx = nullptr) {
    const uint32_t words[] = {
        0xd10103ff, 0xa9037bfd,  // sub sp,sp,#64; stp x29,x30,[sp,#48]
        0xb40000c0, save,  // cbz x0,join; stp x21,x22,[sp,#16]
        endptr, 0x52800142,      // add x1,sp,#off; mov w2,#10
        0x9400003a, 0xa9415bf5,  // bl strtol; ldp x21,x22,[sp,#16]
        observe, 0xb5000080,     // join: nop; cbnz x0,fail
        0xa9437bfd, 0x910103ff, 0xd65f03c0,
        0xa9015bf5, 0x94000072,  // fail: stp x21,x22,[sp,#16]; bl __stack_chk_fail
    };
    Symbols symbols{{}, library};
    SsaCallProtoLookup lookup{};
    lookup.user = &symbols;
    lookup.resolve = [](void* user, uint64_t target, uint32_t, hex::abi::CallPrototype* proto) {
      auto& s = *static_cast<Symbols*>(user);
      if (!hex::decompiler::passes::resolve_known_library_call_proto(
              Symbols::name(target), proto, s.args, 3u, true)) return false;
      if (target == 0x1100 && !s.library) proto->library_proto = false;
      return true;
    };
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x1000;
    in.name = "split_save";
    in.name_len = 10;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.protos = &lookup;
    in.callee_name = [](void*, uint64_t address, uint32_t* len) {
      const auto* name = Symbols::name(address);
      *len = std::strlen(name);
      return name;
    };
    if (ctx) {
      in.user_ctx = ctx;
      in.callee_name = nullptr;
    }
    static uint8_t out[1 << 20], scratch[2 << 20];
    hex::Arena oa, sa;
    oa.init_fixed(out, sizeof(out));
    sa.init_fixed(scratch, sizeof(scratch));
    IrV2Result result{};
    CHECK(decompile_arm64_ir_v2(oa, sa, in, &result) == HEX_OK);
    CHECK(result.text);
    return std::string(result.text, result.text_len);
  };
  constexpr uint32_t sp = 0x910003e1, nop = 0xd503201f;
  const auto clean = run(sp, nop, true);
  CHECK(clean.find("in_x") == std::string::npos);
  CHECK(clean.find("__hex_entry_register") == std::string::npos);
  CHECK(clean.find("__hex_save_entry_registers") == std::string::npos);
  CHECK(clean.find(" = strtol(") != std::string::npos);
  CHECK(clean.find("__stack_chk_fail();") != std::string::npos);
  CHECK(clean == run(sp, nop, true));
  // End pointer overlaps X21, symbol without library evidence, or a
  // genuine read of the joined register (str x21,[x0]).
  CHECK(run(0x910043e1, nop, true).find("in_x21") != std::string::npos);
  CHECK(run(sp, nop, false).find("in_x21") != std::string::npos);
  CHECK(run(sp, 0xf9000015, true).find("in_x21") != std::string::npos);
  CHECK(run(sp, nop, true, nop).find("in_x21") != std::string::npos);  // no reaching save

  // REG-SPLIT-SAVE. The bridge stores its verified import in the same
  // context as explicit names. Even with a trusted ABI resolver, an
  // ordinary rename or a conflicting prototype must not remove the save.
  hex::decompiler::UserDecompileContext ctx{};
  ctx.reset();
  auto emit_import = [&]() { return run(sp, nop, true, 0xa9015bf5, &ctx); };
  CHECK(ctx.add_name(0x1100, "strtol", 6) == HEX_OK);
  CHECK(emit_import().find("in_x21") != std::string::npos);
  CHECK(ctx.add_call_proto(0x1100, 0, 9, 2, nullptr, 0) == HEX_OK);
  CHECK(emit_import().find("in_x21") != std::string::npos);
  CHECK(ctx.add_call_proto(0x1100, 1, 9, 6, nullptr, 0) == HEX_OK);
  CHECK(emit_import().find("in_x21") != std::string::npos);
  CHECK(ctx.add_call_proto(0x1100, 0, 9, 6, nullptr, 0) == HEX_OK);
  const auto verified = emit_import();
  CHECK(verified.find("in_x") == std::string::npos);
  CHECK(verified.find("__hex_entry_register") == std::string::npos);
  CHECK(verified.find("__hex_save_entry_registers") == std::string::npos);
  CHECK(verified.find(" = strtol(") != std::string::npos);
  CHECK(run(sp, nop, false, 0xa9015bf5, &ctx).find("in_x21") != std::string::npos);
  CHECK(ctx.add_name(0x1100, "_strtol", 7) == HEX_OK);
  CHECK(emit_import().find("in_x21") != std::string::npos);
}

// REG-INDEXED-SPLIT-SAVE: a 16-byte local table precedes a conditional
// save. Both the indexed store and the signed-index load must survive.
static void test_indexed_split_save() {
  auto run = [](uint32_t xmask, uint32_t store, uint32_t wmask) {
    const uint32_t words[] = {
        0xd100c3ff, 0xb40000e0,  // sub sp,sp,#48; cbz x0,join
        0xa90153f3, xmask, store, // stp x19,x20,[sp,#16]; and x2,x1,#mask; str ...
        wmask, 0xb863dbe0,       // and w3,w0,#mask; ldr w0,[sp,w3,sxtw #2]
        0xa94153f3, 0xb4000040,  // ldp x19,x20,[sp,#16]; join: cbz x0,done
        0xa90153f3, 0x9100c3ff, 0xd65f03c0,
    };
    IrV2Inputs in{};
    in.words = words;
    in.word_count = sizeof(words) / sizeof(words[0]);
    in.base_addr = 0x1000;
    in.name = "indexed";
    in.name_len = 7;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    static uint8_t out[1 << 20], scratch[2 << 20];
    hex::Arena oa, sa;
    oa.init_fixed(out, sizeof(out));
    sa.init_fixed(scratch, sizeof(scratch));
    IrV2Result result{};
    CHECK(decompile_arm64_ir_v2(oa, sa, in, &result) == HEX_OK);
    CHECK(result.text);
    return std::string(result.text, result.text_len);
  };
  constexpr uint32_t x3 = 0x92400422, w3 = 0x12000403, store = 0xb8227be0;
  const auto text = run(x3, store, w3);
  CHECK(text.find("in_x") == std::string::npos);
  CHECK(text.find("__hex_entry_register") == std::string::npos);
  CHECK(text.find("__hex_save_entry_registers") == std::string::npos);
  CHECK(text.find("*(uint32_t*)") != std::string::npos);
  CHECK(text.find(" = *(uint32_t*)") != std::string::npos);
  CHECK(text.find("<< 2)) = a1;") != std::string::npos);
  // Wider masks, widening the access and dropping the mask all reach
  // the save. A signed W index with bit 31 set has no unsigned bound.
  CHECK(run(0x92400822, store, w3).find("in_x19") != std::string::npos);
  CHECK(run(x3, store, 0x12000803).find("in_x19") != std::string::npos);
  CHECK(run(x3, 0xf8227be0, w3).find("in_x19") != std::string::npos);
  CHECK(run(x3, 0xb8217be0, w3).find("in_x19") != std::string::npos);
  CHECK(run(x3, store, 0x12010403).find("in_x19") != std::string::npos);
}

// REG-CTYPE-DECL: he-093-O0 stored W0 of tolower through STRB and declared
// it as uint8_t tolower(). Only the verified import has the C11 prototype.
static void check_elf_ctype_imports() {
  static constexpr hex::StringView names[] = {
      "tolower", "toupper", "isalpha", "isdigit", "isalnum", "isspace", "islower",
      "isupper", "isxdigit", "ispunct", "isprint", "stpncpy", "strncat"};
  for (const auto name : names) {
    const bool copy = name == "stpncpy" || name == "strncat";
    SsaCallSite site{};
    site.has_proto = site.library_proto = site.ret_declared = true;
    site.target = site.abi.call_target = 0x9000u;
    site.abi.variant = hex::abi::Arm64AbiVariant::AAPCS64;
    site.abi.ret.kind = hex::decomp::ir::CallReturnKind::GPR1;
    site.abi.ret.bits = copy ? 64u : 32u;
    site.abi.gp_ret_mask = 1u;
    site.arg_count = copy ? 3u : 1u;
    for (uint32_t i = 0; i < site.arg_count; ++i) {
      auto& arg = site.abi.args[i];
      arg.kind = hex::decomp::ir::CallArgBindingKind::REG;
      arg.reg_count = 1u;
      arg.regs[0].bank = hex::abi::RegBank::GP;
      arg.regs[0].index = i;
      arg.param_index = i;
      arg.abi_class = copy && i < 2u ? hex::abi::AbiClass::POINTER : hex::abi::AbiClass::INTEGER;
      arg.bits = copy ? 64u : 32u;
    }
    auto match = [&] { return library_signature(site, name, site.arg_count, CType::u(site.abi.ret.bits)); };
    const auto* sig = match();
    CHECK(sig && sig->param_count == site.arg_count && !sig->is_variadic);
    if (copy) {
      CHECK(sig->ret_type.ptr_depth == 1u && !sig->ret_type.is_const);
      CHECK(sig->param_types[0].ptr_depth == 1u && !sig->param_types[0].is_const);
      CHECK(sig->param_types[1].ptr_depth == 1u && sig->param_types[1].is_const);
      CHECK(!sig->param_types[2].ptr_depth);
    } else {
      CHECK(sig->ret_type.equals(CType::i(32u)) && sig->param_types[0].equals(CType::i(32u)));
    }
    site.library_proto = false;
    CHECK(!match());
    site.library_proto = true;
    site.abi.variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
    CHECK(!match());
    site.abi.variant = hex::abi::Arm64AbiVariant::AAPCS64;
    site.abi.args[0].bits ^= 96u;  // 32 <-> 64
    CHECK(!match());
    site.abi.args[0].bits ^= 96u;
    site.abi.gp_ret_mask = 3u;
    CHECK(!match());
  }
}

// Lift real A64 words with imports at 0x1100 and 0x1200. The prototypes come
// from the same library table and verified-import bit that the bridge uses.
struct ImportCase {
  const char* first = "strlen";
  const char* second = "__stack_chk_fail";
  bool verify_first = true;
  bool verify_second = true;
  bool name_only = false;
  hex::abi::Arm64AbiVariant variant = hex::abi::Arm64AbiVariant::AAPCS64;
  const hex::decompiler::UserDecompileContext* ctx = nullptr;
  hex::abi::TypeDesc args[3]{};
};

static std::string emit_import_case(const std::vector<uint32_t>& words, ImportCase c) {
  SsaCallProtoLookup lookup{};
  lookup.user = &c;
  lookup.resolve = [](void* user, uint64_t target, uint32_t, hex::abi::CallPrototype* proto) {
    auto& s = *static_cast<ImportCase*>(user);
    const bool first = target == 0x1100;
    if (!hex::decompiler::passes::resolve_known_library_call_proto(
            first ? s.first : s.second, proto, s.args, 3u, first ? s.verify_first : s.verify_second))
      return false;
    proto->name_only = !first && s.name_only;
    return true;
  };
  IrV2Inputs in{};
  in.words = words.data();
  in.word_count = static_cast<uint32_t>(words.size());
  in.base_addr = 0x1000;
  in.name = "import_case";
  in.name_len = 11;
  in.abi_variant = c.variant;
  in.protos = &lookup;
  if (c.ctx) {
    in.user_ctx = c.ctx;
  } else {
    in.callee_name_user = &c;
    in.callee_name = [](void* user, uint64_t address, uint32_t* len) {
      const auto& s = *static_cast<const ImportCase*>(user);
      const char* name = address == 0x1100 ? s.first : s.second;
      *len = std::strlen(name);
      return name;
    };
  }
  static uint8_t out[1 << 20], scratch[2 << 20];
  hex::Arena oa, sa;
  oa.init_fixed(out, sizeof(out));
  sa.init_fixed(scratch, sizeof(scratch));
  IrV2Result result{};
  CHECK(decompile_arm64_ir_v2(oa, sa, in, &result) == HEX_OK);
  CHECK(result.text);
  return std::string(result.text, result.text_len);
}

static std::string parameter_list(const std::string& text) {
  const auto begin = text.find("import_case(");
  CHECK(begin != std::string::npos);
  return text.substr(begin, text.find(')', begin) - begin);
}

// REG-TRAP-SAVE: he-017-O1 saves X21 on one path, exposes its frame to
// strcmp, and saves X21 again before __stack_chk_fail. The second value is
// PHI(entry, reload), which was declared as a uint64_t in_x21 parameter.
static void test_trap_block_saves() {
  constexpr uint32_t nop = 0xd503201f, save = 0xa9015bf5;
  auto run = [](uint32_t extra, uint32_t store, ImportCase c = {}, uint32_t extra2 = 0xd503201f,
                uint32_t observe = 0xd503201f) {
    return emit_import_case({
        0xd10103ff, 0xa9037bfd,              // sub sp,sp,#64; stp x29,x30,[sp,#48]
        0xb40000c0, 0xa9015bf5,              // cbz x0,join; stp x21,x22,[sp,#16]
        0xaa0003f5, 0x910003e0,              // mov x21,x0; mov x0,sp
        0x9400003a, 0xa9415bf5,              // bl strlen; ldp x21,x22,[sp,#16]
        observe, 0xb5000080,                 // join: nop; cbnz x0,fail
        0xa9437bfd, 0x910103ff, 0xd65f03c0,  // ldp x29,x30; add sp; ret
        extra, extra2, store,                // fail: stp x21,x22,[sp,#16]
        0x94000070,                          // bl __stack_chk_fail
    }, c);
  };
  auto leaks = [](const std::string& text) { return parameter_list(text).find("in_x2") != std::string::npos; };
  const auto clean = run(nop, save);
  CHECK(!leaks(clean));
  CHECK(clean.find("strlen(") != std::string::npos);
  CHECK(clean.find("__stack_chk_fail();") != std::string::npos);
  CHECK(clean == run(nop, save));
  // The exposed prologue save is still observable and must stay.
  CHECK(clean.find("in_x21 = __hex_entry_register(21)") != std::string::npos ||
        clean.find("__hex_save_entry_registers") != std::string::npos);

  // [SP+56] and [SP+64] reach the caller's frame. X2 is an opaque pointer.
  CHECK(leaks(run(nop, 0xa903dbf5)));
  CHECK(leaks(run(nop, 0xa9045bf5)));
  CHECK(leaks(run(nop, 0xa9005855)));
  // Another store, load or call in the block could publish or read it.
  CHECK(leaks(run(0xf9000055, save)));              // str x21,[x2]
  CHECK(leaks(run(0xf94013e9, save, {}, 0xf90003e9)));  // ldr x9,[sp,#32]; str x9,[sp]
  CHECK(leaks(run(0x94000033, save)));              // bl strlen
  // A genuine read of the joined register is an input, not a spill.
  CHECK(leaks(run(nop, save, {}, nop, 0xf9000055)));  // str x21,[x2]

  // STRB W2,[SP+16] changes one byte of saved X21 before the reload.
  const auto damaged = emit_import_case({
      0xd10103ff, 0xa9037bfd, 0xb40000c0, 0xa9015bf5,  // sub; stp x29; cbz x0,join; stp x21,x22
      0x390043e2, 0x910003e0, 0x9400003a, 0xa9415bf5,  // strb w2,[sp,#16]; mov x0,sp; bl strlen; ldp
      0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0,  // join: cbnz x0,fail; ldp; add; ret
      0xa9015bf5, 0x94000073,                          // fail: stp x21,x22; bl __stack_chk_fail
  }, ImportCase{});
  CHECK(parameter_list(damaged).find("in_x21") != std::string::npos);

  // X21 holds *a3 at the join. Dropping its cold save must not drop the
  // load: [X2] is foreign memory, unlike a reload from this frame.
  const auto foreign = emit_import_case({
      0xd10103ff, 0xa9037bfd, 0xb4000080,  // sub sp; stp x29,x30,[sp,#48]; cbz x0,join
      0xf9400055, 0x910003e0, 0x9400003b,  // ldr x21,[x2]; mov x0,sp; bl strlen
      0xb5000080,                          // join: cbnz x0,fail
      0xa9437bfd, 0x910103ff, 0xd65f03c0,
      0xa9015bf5, 0x94000075,              // fail: stp x21,x22,[sp,#16]; bl __stack_chk_fail
  }, ImportCase{});
  CHECK(!leaks(foreign));
  CHECK(foreign.find("*a3") != std::string::npos);

  ImportCase c{};
  c.verify_second = false;  // inferred prototype, as for a symbol-only name
  CHECK(leaks(run(nop, save, c)));
  c = {};
  c.second = "___stack_chk_fail";  // Mach-O spelling
  CHECK(leaks(run(nop, save, c)));
  c = {};
  c.variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
  CHECK(leaks(run(nop, save, c)));
  c = {};
  c.second = "abort";  // also void(void) and terminal, but not this guard
  CHECK(leaks(run(nop, save, c)));

  // The bridge keeps user labels and verified imports in one context.
  hex::decompiler::UserDecompileContext ctx{};
  ctx.reset();
  c = {};
  c.ctx = &ctx;
  CHECK(ctx.add_name(0x1100, "strlen", 6) == HEX_OK);
  CHECK(ctx.add_call_proto(0x1100, 0, 9, 6, nullptr, 0) == HEX_OK);
  CHECK(ctx.add_name(0x1200, "__stack_chk_fail", 16) == HEX_OK);
  c.name_only = true;
  CHECK(leaks(run(nop, save, c)));  // renamed by the user, no prototype entry
  c.name_only = false;
  CHECK(ctx.add_call_proto(0x1200, 0, 9, 2, nullptr, 0) == HEX_OK);
  CHECK(leaks(run(nop, save, c)));  // caller-inferred, no verified-import bit
  CHECK(ctx.add_call_proto(0x1200, 0, 1, 0, nullptr, 0) == HEX_OK);
  CHECK(leaks(run(nop, save, c)));  // explicit user prototype
  CHECK(ctx.add_call_proto(0x1200, 0, 9, 6, nullptr, 0) == HEX_OK);
  CHECK(!leaks(run(nop, save, c)));
}

struct TrapSaveCase {
  const char* label;
  const char* first;  // import at 0x1100, __stack_chk_fail is at 0x1200
  bool in_x21, in_x22;  // still declared as parameters
  std::vector<uint32_t> words;
};

static void check_trap_saves(const std::vector<TrapSaveCase>& cases) {
  for (const auto& test : cases) {
    ImportCase c{};
    c.first = test.first;
    const auto params = parameter_list(emit_import_case(test.words, c));
    const bool x21 = params.find("in_x21") != std::string::npos;
    const bool x22 = params.find("in_x22") != std::string::npos;
    if (x21 != test.in_x21 || x22 != test.in_x22)
      std::fprintf(stderr, "trap save, %s: %s)\n", test.label, params.c_str());
    CHECK(x21 == test.in_x21 && x22 == test.in_x22);
  }
}

// REG-TRAP-SAVE-DEST: he-156-O2 keeps strcat's X0 as the next
// destination. The caller's buffer is separate from this frame, even
// though the source string is local. Keep the actual call and trap.
static void test_trap_save_destination() {
  constexpr uint32_t nop = 0xd503201f;
  auto emit = [&](uint32_t before, uint32_t after, bool trusted = true) {
    ImportCase c{"strcat"};
    c.verify_first = trusted;
    return emit_import_case({
        0xd10103ff, 0xa9037bfd,  // sub sp,sp,#64; stp x29,x30,[sp,#48]
        0xb4000180, 0xa9015bf5,  // cbz x0,join; stp x21,x22,[sp,#16]
        0x52800c36, 0x790003f6,  // mov w22,#97; strh w22,[sp] ("a")
        0x52800055, before,      // mov w21,#2; nop
        0x910003e1, 0x94000037,  // loop: mov x1,sp; bl strcat
        after, 0x710006b5,       // nop; subs w21,w21,#1
        0x54ffff81, 0xa9415bf5,  // b.ne loop; ldp x21,x22,[sp,#16]
        0xb4000080, 0xa9437bfd,  // join: cbz x0,fail; ldp x29,x30,[sp,#48]
        0x910103ff, 0xd65f03c0,  // add sp,sp,#64; ret
        0xa9015bf5, 0x9400006d,  // fail: stp x21,x22,[sp,#16]; bl __stack_chk_fail
    }, c);
  };
  const auto clean = emit(nop, nop);
  CHECK(parameter_list(clean).find("in_x2") == std::string::npos);
  CHECK(clean.find("strcat((char*)") != std::string::npos);
  CHECK(clean.find("while (") != std::string::npos);
  CHECK(clean.find("in_x21 = __hex_entry_register(21)") != std::string::npos);
  CHECK(clean.find("__stack_chk_fail();") != std::string::npos);
  CHECK(emit(nop, nop) == clean);
  auto leaks = [](const std::string& text) {
    const auto params = parameter_list(text);
    return params.find("in_x21") != std::string::npos && params.find("in_x22") != std::string::npos;
  };
  CHECK(leaks(emit(0x910043e0, nop)));  // initial X0 = SP+16
  CHECK(leaks(emit(nop, 0x910043e0)));  // loop backedge X0 = SP+16
  CHECK(leaks(emit(0x2a0003e0, nop)));  // MOV W0,W0 loses the upper bits
  CHECK(leaks(emit(nop, 0x91000400)));  // ADD X0,X0,#1 is not the original address
  CHECK(leaks(emit(nop, nop, false)));  // no verified import
}

// REG-TRAP-SAVE-MARKS: every case is
//   cbz x0,join; save; mov x0,sp; bl strlen; reload; join: cbnz x0,fail; ret
//   fail: save X21 and X22 again; bl __stack_chk_fail
// X22 is not saved and holds a copy of X21, so it returns clobbered and must
// stay an input. STP X21,X22 first proved the reload for X21 and then found
// it already visited for X22, so the result depended on the register order.
static void test_trap_save_order() {
  check_trap_saves({
      {"MOV X22,X21 after the reload; STP X21,X22", "strlen", false, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xf9000bf5, 0xd503201f, 0x910003e0, 0x9400003a, 0xf9400bf5,
          0xaa1503f6, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"the same, STP X22,X21", "strlen", false, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xf9000bf5, 0xd503201f, 0x910003e0, 0x9400003a, 0xf9400bf5,
          0xaa1503f6, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa90157f6, 0x94000072}},
      {"MOV X22,X21 without a reload", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000c0, 0xd503201f, 0xaa1503f6, 0x910003e0, 0x9400003a, 0xd503201f,
          0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000073}},
      {"ADD X9,SP,X3; LDR X21,[X9]", "strlen", true, false, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0xd503201f, 0x910003e0, 0x9400003a, 0x8b2363e9,
          0xf9400135, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
  });
}

// REG-TRAP-SAVE-ALIAS: the same function with one more access between the save
// of X21,X22 at [SP+16] and its reload. Each of these may change the slot, so
// the reload does not return the entry value.
static void test_trap_save_aliases() {
  check_trap_saves({
      {"STLR X2,[SP+16]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x910043e9, 0xc89ffd22, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"LDADD X2,X4,[SP+16]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x910043e9, 0xf8220124, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"CAS X2,X4,[SP+16]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x910043e9, 0xc8a27d24, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"ST1 {V0.D}[1],[SP+16]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x910043e9, 0x4d008520, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"ADD X9,SP,X3; STR X2,[X9]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x8b2363e9, 0xf9000122, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"STR X2,[X3]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000c0, 0xa9015bf5, 0xf9000062, 0x910003e0, 0x9400003a, 0xa9415bf5,
          0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000073}},
      {"SP + INT64_MAX + 60", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb4000120, 0xa9015bf5, 0x92f00009, 0x8b2963e9, 0x9100f129, 0xf9000122,
          0x910003e0, 0x94000037, 0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5,
          0x94000070}},
      {"AND X9,X3,#3; STR X2,[SP,X9,LSL #3]", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x92400469, 0xf8297be2, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"memset(sp, 0, 48)", "memset", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb4000160, 0xa9015bf5, 0x910003e0, 0x52800001, 0xd2800602, 0x94000039,
          0x52800001, 0xd2800202, 0x910003e0, 0x94000035, 0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff,
          0xd65f03c0, 0xa9015bf5, 0x9400006e}},
      {"memset(sp + 31, 0, 1)", "memset", false, true, {
          0xd10103ff, 0xa9037bfd, 0xb4000160, 0xa9015bf5, 0x91007fe0, 0x52800001, 0xd2800022, 0x94000039,
          0x52800001, 0xd2800202, 0x910003e0, 0x94000035, 0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff,
          0xd65f03c0, 0xa9015bf5, 0x9400006e}},
      {"memset(sp, 0, x3)", "memset", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb4000160, 0xa9015bf5, 0x910003e0, 0x52800001, 0xaa0303e2, 0x94000039,
          0x52800001, 0xd2800202, 0x910003e0, 0x94000035, 0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff,
          0xd65f03c0, 0xa9015bf5, 0x9400006e}},
      {"BLR X3", "strlen", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x910003e0, 0xd63f0060, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"strcpy(sp, x1)", "strcpy", true, true, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x910003e0, 0x9400003b, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"LDRB X9; STR W2,[SP,X9,LSL #2], X21 at SP+1016", "strlen", true, false, {
          0xd11103ff, 0xf9021bfd, 0xf9021ffe, 0xb4000100, 0xf901fff5, 0x39400009, 0x93407d29, 0xb8297be2,
          0x910003e0, 0x94000037, 0xf941fff5, 0xb50000a0, 0xf9421bfd, 0xf9421ffe, 0x911103ff, 0xd65f03c0,
          0xf901fff5, 0x9400006f}},
  });
}

// The same shape with a write that cannot reach the slot. LDRB gives
// 255 * 4 + 4 == 1024, and a mask of 1 gives 1 * 8 + 8 == 16.
static void test_trap_save_disjoint_writes() {
  check_trap_saves({
      {"LDRB X9; STR W2,[SP,X9,LSL #2], X21 at SP+1024", "strlen", false, false, {
          0xd11103ff, 0xf9021bfd, 0xf9021ffe, 0xb4000100, 0xf90203f5, 0x39400009, 0x93407d29, 0xb8297be2,
          0x910003e0, 0x94000037, 0xf94203f5, 0xb50000a0, 0xf9421bfd, 0xf9421ffe, 0x911103ff, 0xd65f03c0,
          0xf90203f5, 0x9400006f}},
      {"STR X2,[SP+32]", "strlen", false, false, {
          0xd10103ff, 0xa9037bfd, 0xb40000c0, 0xa9015bf5, 0xf90013e2, 0x910003e0, 0x9400003a, 0xa9415bf5,
          0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000073}},
      {"AND X9,X3,#1; STR X2,[SP,X9,LSL #3]", "strlen", false, false, {
          0xd10103ff, 0xa9037bfd, 0xb40000e0, 0xa9015bf5, 0x92400069, 0xf8297be2, 0x910003e0, 0x94000039,
          0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff, 0xd65f03c0, 0xa9015bf5, 0x94000072}},
      {"memset(sp, 0, 16)", "memset", false, false, {
          0xd10103ff, 0xa9037bfd, 0xb4000160, 0xa9015bf5, 0x910003e0, 0x52800001, 0xd2800202, 0x94000039,
          0x52800001, 0xd2800202, 0x910003e0, 0x94000035, 0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff,
          0xd65f03c0, 0xa9015bf5, 0x9400006e}},
      {"memset(sp + 32, 0, 16)", "memset", false, false, {
          0xd10103ff, 0xa9037bfd, 0xb4000160, 0xa9015bf5, 0x910083e0, 0x52800001, 0xd2800202, 0x94000039,
          0x52800001, 0xd2800202, 0x910003e0, 0x94000035, 0xa9415bf5, 0xb5000080, 0xa9437bfd, 0x910103ff,
          0xd65f03c0, 0xa9015bf5, 0x9400006e}},
  });
}

// REG-BYTE-INDEX and REG-UNBOUND-X1: he-016-O0 writes seen[c] in a 1024-byte
// local array with an LDRB index, leaves SP+8 in X1 and calls the nullary
// __ctype_b_loc. Neither can reach the X29/X30 pair at SP+1040.
static void test_byte_indexed_frame_record() {
  constexpr uint32_t ldrb = 0x39400000, base = 0x910023e1, store = 0xb8206820, nop = 0xd503201f;
  auto run = [](uint32_t load, uint32_t array, uint32_t access, uint32_t before_call = 0xd503201f,
                ImportCase c = {"__ctype_b_loc"}) {
    return emit_import_case({
        0xa9bf7bfd, 0x910003fd, 0xd11043ff,  // stp x29,x30,[sp,#-16]!; mov x29,sp; sub sp,sp,#0x410
        load, 0x93407c00, 0xd37ef400,        // ldrb w0,[x0]; sxtw x0,w0; lsl x0,x0,#2
        array, access, before_call,          // add x1,sp,#8; str w0,[x1,x0]; nop
        0x94000037, 0xb9400be0,              // bl __ctype_b_loc; ldr w0,[sp,#8]
        0x911043ff, 0xa8c17bfd, 0xd65f03c0,
    }, c);
  };
  auto keeps_record = [](const std::string& text) {
    return text.find("__hex_entry_register") != std::string::npos ||
           text.find("__hex_save_entry_registers") != std::string::npos ||
           text.find("in_x29") != std::string::npos;
  };
  const auto clean = run(ldrb, base, store);
  CHECK(!keeps_record(clean));
  CHECK(clean.find("__ctype_b_loc()") != std::string::npos);
  CHECK(clean.find("*(uint32_t*)((uint64_t)&frame.local_418 + ") != std::string::npos);
  CHECK(!keeps_record(run(ldrb, 0x910043e1, store)));  // 16 + 255*4 + 4 == 1040

  CHECK(keeps_record(run(ldrb, 0x910053e1, store)));        // SP+20 ends at 1044
  CHECK(keeps_record(run(0x39c00000, base, store)));        // LDRSB may index below the array
  CHECK(keeps_record(run(0x79400000, base, store)));        // LDRH reaches 65535*4
  CHECK(keeps_record(run(0xb9400000, base, store)));        // LDR W has no bound
  CHECK(keeps_record(run(ldrb, 0x910043e1, 0xf8206822)));   // X store ends at 1044
  // An address inside this function is not an import. X1 may be its argument.
  std::vector<uint32_t> local = {
      0xa9bf7bfd, 0x910003fd, 0xd11043ff, ldrb, 0x93407c00, 0xd37ef400, base, store, nop,
      0x94000037, 0xb9400be0, 0x911043ff, 0xa8c17bfd, 0xd65f03c0};
  CHECK(!keeps_record(emit_import_case(local, {"__ctype_b_loc"})));
  local.resize(0x104 / 4, nop);
  local.push_back(0xd65f03c0);  // 0x1100: nop; ret
  CHECK(keeps_record(emit_import_case(local, {"__ctype_b_loc"})));
  ImportCase c{"__ctype_b_loc"};
  c.verify_first = false;  // X1 may be an argument of an unverified callee
  CHECK(keeps_record(run(ldrb, base, store, nop, c)));
  c = ImportCase{"strlen"};  // a verified argument still exposes the frame
  CHECK(keeps_record(run(ldrb, base, store, 0x910003e0, c)));
}

int main() {
  check_elf_ctype_imports();
  test_trap_block_saves();
  test_trap_save_destination();
  test_trap_save_order();
  test_trap_save_aliases();
  test_trap_save_disjoint_writes();
  test_byte_indexed_frame_record();
  test_indexed_split_save();
  test_split_save();
  check_elf_float_converters();
  test_expanded_operand_budget();
  test_user_named_base_w_index_zero_extends();
  test_half_scalar_parameter();
  test_tagged_mulh_fallback();
  test_magic_division_provenance();
  test_keep_lo64_full_width_return_rejected();
  test_narrow_vec_phi_carrier_covers_lane_reads();
  test_narrow_vec_phi_fp_carrier_byte_stores();
  test_narrow_vec_phi_reduce_arm_fits_carrier();
  test_display_self_call_non_abi_entry_param_alignment();
  test_display_narrow_vec_phi_call_and_chained_phi();
  test_narrow_vec_phi_checks_ordinary_arm_width();
  test_keep_lo64_long_chain_rejects_full_width();
  test_narrow_vec_phi_store_value_within_carrier();
  test_end_to_end_single_arena_pipeline(false);
  test_end_to_end_single_arena_pipeline(true);
  test_two_run_byte_determinism();
  test_loop_structuring_with_linemap();
  test_swift_abi_and_objc_c_syntax();
  test_integer_formal_oom();
  test_arena_oom_fails_safely();
  test_null_types_and_call_abi_match_unknown_tables();
  test_call_abi_four_arg_prototype_and_partial();
  test_call_abi_double_v0_and_return_type();
  test_call_abi_no_proto_guessed_count();
  test_type_map_int32_ptr_decl();
  test_fcmp_float_no_int_cast();
  test_coerce_cmp_u32_width_and_signed_const_and_ptr();
  test_cmp_tst_add_sub_lt_zero_signed_cast();
  test_word_equality_and_cbz_truncate_x_inputs();
  test_swift_self_non_struct_and_struct_ptr_field();
  test_self_recursion_c_ident_validation();
  test_self_recursion_fp_gap_uses_operand_width();
  test_vector64_typedef_is_emitted();
  test_fp_math_emits_math_header_and_shift_masking();
  test_fp_minmaxnm_requests_math_header();
  test_fp_rint_requests_math_header();
  test_unnamed_vec128_wide_decl_uses_u128();
  test_deep_ptr_access_chain_materializes();
  test_unequal_offset_sp_phi_materializes_and_declares();
  test_equal_offset_sp_phi_stays_constant_offset();
  test_truncated_printer_fails_closed();
  test_call_clobber_v0_fp_and_v0_v3_hfa_returns();
  test_call_clobber_x0_x3_multi_gp_and_scratch_fail_closed();
  test_neon_frint_nan_bits();
  test_neon_cluster2_int_bitwise_lane_permute_and_fail_closed();
  test_post_call_x8_and_nzcv_clobber_fail_closed();
  test_self_recursion_callee_saved_in_param_positive_and_fail_closed();
  test_self_recursion_vec128_match_and_fp_mismatch_fail_closed();

  test_wp4_fp_gap_nonrecursive_and_self_arity_with_callee_in();
  test_unprototyped_call_return_plan_extern_and_cast();
  test_nul_custom_type_name_sanitized();
  test_unused_phi_with_call_clobber_x8_is_skipped();
  test_live_x8_post_call_clobber_fails_closed();
  test_unproven_flags_post_call_clobber_fails_closed();
  test_dead_self_looping_phi_cycle_is_skipped();
  test_live_self_looping_phi_cycle_fails_closed();
  test_vec128_wide_consumers_positive_and_fail_closed();
  test_call_ret_vec128_and_hva_positive_and_fail_closed();
  test_deep_diamond_cexpr_dag_no_hang();
  test_reused_dead_slot_clears_stale_type_map(false);
  test_reused_dead_slot_clears_stale_type_map(true);
  test_negative_const_add_sub_and_shift_sext_readability();
  test_callee_saved_in_x_decl_type_and_typed_icall_coercion();
  test_dynamic_sp_pointer_assignment();
  test_stage4a_assign_ptr_int_coercion_positive_and_negative();
  test_gp_load_pointer_coercion_preserves_architectural_width();
  test_self_call_gp_arg_ptr_int_coercion_positive_and_negative();
  test_track_c_fp_scalar_operand_u128_ret_and_mem_store();
  test_track_c_scalar_vec_phi_narrow_neon_bitcopy_gate();
  test_track_c_vec64_phi_truncate_bitcast_direct_and_parallel_copy();
  test_track_c_m6_select_coercion_clobber_depth_and_ptr_widen();
  test_track_c_m5_trap_noreturn_builtin_unreachable();
  test_track_c_ce07_args_only_proto_and_partial_ret_fail_closed();
  test_resume_x8_general_reads_incoming_caller_stack();
  test_r14_wave2b_stack_bridge_fixes();
  test_r15_role_d_pre_escape_fp_lr_dynamic_write();
  test_r15_role_s_frame_epilogue_stack_copy_gp2_ret();
  std::printf("[PASS] test_ir_c_backend_native (%u checks)\n", g_checks);
  return 0;
}
