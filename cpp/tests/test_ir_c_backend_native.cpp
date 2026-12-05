#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "decompiler/ir/ir_c_backend.hpp"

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
    CHECK(std::strstr(res.printed.text, "*(uint32_t*)(arr + ((uint64_t)(int64_t)(int32_t)idx << 2))") != nullptr);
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
  CHECK(res.func_ast.params[0].type.kind == CTYPE_CUSTOM);
  CHECK(res.func_ast.params[0].type.ptr_depth == 1u);
  CHECK(res.func_ast.params[0].type.custom_name == hex::StringView("int32_t", 7u));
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

}  // namespace

int main() {
  test_end_to_end_single_arena_pipeline(false);
  test_end_to_end_single_arena_pipeline(true);
  test_two_run_byte_determinism();
  test_loop_structuring_with_linemap();
  test_swift_abi_and_objc_c_syntax();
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

  std::printf("[PASS] test_ir_c_backend_native (%u checks)\n", g_checks);
  return 0;
}
