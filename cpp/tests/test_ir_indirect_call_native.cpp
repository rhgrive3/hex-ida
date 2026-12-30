#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/user_context.hpp"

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

static void test_func_ptr_ctype_and_printer() {
  static uint8_t arena_buf[64 * 1024];
  hex::Arena arena;
  arena.init_fixed(arena_buf, sizeof(arena_buf));
  CAstBuilder builder(&arena);

  const CType fn0 = builder.make_func_ptr_type(CType::void_t(), nullptr, 0u);
  CHECK(fn0.kind == CTYPE_FUNC_PTR);
  CHECK(fn0.equals(builder.make_func_ptr_type(CType::void_t(), nullptr, 0u)));

  const CType params[3] = {CType::ptr_to(CType::void_t()), CType::u(32u), CType::f(64u)};
  const CType fn3 = builder.make_func_ptr_type(CType::i(64u), params, 3u);
  CHECK(!fn0.equals(fn3));
  CHECK(fn3.equals(builder.make_func_ptr_type(CType::i(64u), params, 3u)));

  CExpr* callee = builder.make_var(hex::StringView("fp", 2u), CType::ptr_to(CType::void_t()));
  CExpr* cast0 = builder.make_cast(fn0, callee);
  CExpr* call0 = builder.make_indirect_call(cast0, nullptr, 0u, CType::void_t());

  CExpr* args[3] = {
      builder.make_var(hex::StringView("p", 1u), params[0]),
      builder.make_const_int(7ULL, CType::u(32u)),
      builder.make_var(hex::StringView("d", 1u), params[2]),
  };
  CExpr* cast3 = builder.make_cast(fn3, callee);
  CExpr* call3 = builder.make_indirect_call(cast3, args, 3u, CType::i(64u));

  CStmt* stmts[2] = {
      builder.make_expr_stmt(call0),
      builder.make_return(call3),
  };
  CFuncAst func{};
  func.name = hex::StringView("test_fn", 7u);
  func.ret_type = CType::i(64u);
  func.body = builder.make_block(stmts, 2u);

  const CPrintResult pr = print_c_function(arena, func);
  CHECK(pr.ok && pr.text != nullptr);
  CHECK(std::strstr(pr.text, "((void (*)(void))fp)();") != nullptr);
  CHECK(std::strstr(pr.text, "return ((int64_t (*)(void*, uint32_t, double))fp)(p, 7, d);") != nullptr);
}

static void run_decompile(const uint32_t* words, uint32_t word_count, uint64_t base_addr,
                          const char* name, IrV2Result* out_res,
                          hex::Arena& out_arena, hex::Arena& scratch_arena) {
  IrV2Inputs in{};
  in.words = words;
  in.word_count = word_count;
  in.base_addr = base_addr;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, out_res);
  CHECK(st == HEX_OK);
  CHECK(out_res->status == HEX_OK);
  CHECK(out_res->text != nullptr);
}

static void test_decompile_arm64_blr_vtable_and_zero_arg() {
  static uint8_t out_buf[512 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];

  // virtual_call:
  //   ldr x8, [x0]
  //   ldr x8, [x8]
  //   mov w1, #7
  //   blr x8
  //   ret
  const uint32_t words_vtable[] = {
      0xf9400008u,  // ldr x8, [x0]
      0xf9400108u,  // ldr x8, [x8]
      0x528000e1u,  // mov w1, #7
      0xd63f0100u,  // blr x8
      0xd65f03c0u,  // ret
  };
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Result res{};
  run_decompile(words_vtable, 5u, 0x100000ULL, "virtual_call", &res, out_arena, scratch_arena);
  CHECK(std::strstr(res.text, "(*)(void**, uint32_t))") != nullptr);

  // zero_arg_icall:
  //   blr x0
  //   ret
  const uint32_t words_zero[] = {
      0xd63f0000u,  // blr x0
      0xd65f03c0u,  // ret
  };
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Result res0{};
  run_decompile(words_zero, 2u, 0x100100ULL, "zero_arg_icall", &res0, out_arena, scratch_arena);
  CHECK(std::strstr(res0.text, "(*)") != nullptr);
}

static void test_decompile_arm64_indirect_tailcall() {
  static uint8_t out_buf[512 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];

  // indirect_tailcall:
  //   ldr x8, [x0]
  //   br x8
  const uint32_t words_tail[] = {
      0xf9400008u,  // ldr x8, [x0]
      0xd61f0100u,  // br x8
  };
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Result res{};
  run_decompile(words_tail, 2u, 0x100200ULL, "indirect_tailcall", &res, out_arena, scratch_arena);
  CHECK(std::strstr(res.text, "(*)") != nullptr);
}


static void test_unprototyped_float32_direct_call() {
  static uint8_t out_buf[512 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];

  // ldr s0, [x0]
  // bl +0x100
  // ret
  const uint32_t words[] = {
      0xbd400000u,  // ldr s0, [x0]
      0x94000040u,  // bl +0x100
      0x91000400u,  // add x0, x0, #1 (establishes GP return; separates BUG-3 ambiguity)
      0xd65f03c0u,  // ret
  };
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Inputs in{};
  in.words = words;
  in.word_count = 4u;
  in.base_addr = 0x100300ULL;
  in.name = "caller_f32";
  in.name_len = 10u;
  in.emit_unk_extern_decls = true;

  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch_arena, in, &res);
  CHECK(st == HEX_OK);
  CHECK(res.status == HEX_OK);
  CHECK(res.validate.unknown_arg_count == 0u);
  CHECK(res.text != nullptr);
  CHECK(std::strstr(res.text, "extern uint64_t sub_100404();") != nullptr);
  CHECK(std::strstr(res.text, "(*)(float))sub_100404)") != nullptr);
}

static void test_unprototyped_wide128_and_fail_closed() {
  // 1) Positive: OP_CALL with IR_CALL_ARG_UNPROTOTYPED_WIDE and hex_vec128_t arg
  {
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrInst insts[4];
    std::memset(insts, 0, sizeof(insts));
    insts[0].op = OP_PARAM;
    insts[0].src0 = insts[0].src1 = insts[0].src2 = insts[0].mem_token = kNoVal;
    insts[0].var_idx = -1;
    insts[0].width = 128u;
    insts[0].reg_class = REG_CLASS_VEC;
    insts[0].slot = kSlotV0;
    insts[0].imm = 0ULL;
    insts[0].block = 0u;

    insts[1].op = OP_CALL;
    insts[1].mem_token = kNoVal;
    insts[1].slot = kNoVal;
    insts[1].var_idx = -1;
    insts[1].width = 64u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[1].src0 = 0u;
    insts[1].src1 = kNoVal;
    insts[1].src2 = kNoVal;
    insts[1].imm = 0x200000ULL;
    insts[1].call_arg_flags = IR_CALL_ARG_UNPROTOTYPED_WIDE;
    insts[1].block = 0u;

    IrTypeMap tmap{};
    IrType itypes[4]{};
    itypes[0] = IrType::vec(128u);
    tmap.types = itypes;
    TypeSource isources[4]{};
    isources[0] = TypeSource::INFERRED;
    tmap.sources = isources;
    tmap.value_count = 4u;

    BlockTerm term{};
    term.op = TERM_RET;
    term.val = 1u;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t baddr = 0x100400ULL;
    uint32_t ic = 2u;

    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &ic;
    in.inst_cap = 4u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &baddr;
    in.types = &tmap;

    IrCBackendConfig cfg{};
    cfg.printer.emit_unk_extern_decls = true;
    const IrCBackendResult res = run_ir_c_backend(arena, in, cfg);
    CHECK(res.ok);
    CHECK(res.unknown_arg_count == 0u);
    CHECK(res.printed.ok && res.printed.text != nullptr);
    CHECK(std::strstr(res.printed.text, "unsigned __int128") != nullptr);
    if (res.validate_failed()) {
      std::fprintf(stderr, "vector call validation failed: unsupported=%u unknown_arg=%u\n",
                   res.unhandled_op_count, res.unknown_arg_count);
    }
    CHECK(!res.validate_failed());
    CHECK(std::strstr(res.printed.text, "(*)(hex_vec128_t))sub_200000)") != nullptr);
    CHECK(std::strstr(res.printed.text, "(*)(unsigned __int128))") == nullptr);
  }

  // 2) Negative fail-closed: IR_CALL_ARG_UNPROTOTYPED_WIDE with 64-bit narrowed arg
  {
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrInst insts[4];
    std::memset(insts, 0, sizeof(insts));
    insts[0].op = OP_PARAM;
    insts[0].width = 64u;
    insts[0].reg_class = REG_CLASS_GP;
    insts[0].slot = kSlotX0;
    insts[0].imm = 0ULL;
    insts[0].block = 0u;

    insts[1].op = OP_CALL;
    insts[1].width = 64u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[1].src0 = 0u;
    insts[1].src1 = kNoVal;
    insts[1].src2 = kNoVal;
    insts[1].imm = 0x200100ULL;
    insts[1].call_arg_flags = IR_CALL_ARG_UNPROTOTYPED_WIDE;
    insts[1].block = 0u;

    BlockTerm term{};
    term.op = TERM_RET;
    term.val = 1u;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t baddr = 0x100500ULL;
    uint32_t ic = 2u;

    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &ic;
    in.inst_cap = 4u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &baddr;

    const IrCBackendResult res = run_ir_c_backend(arena, in, {});
    CHECK(res.ok);
    CHECK(res.unknown_arg_count > 0u);
  }

  // 3) Positional kNoVal hole in FP call_args: bank-matched 0.0f placeholder preserves fa1
  {
    static uint8_t arena_buf[256 * 1024];
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));

    IrInst insts[4];
    std::memset(insts, 0, sizeof(insts));
    insts[0].op = OP_PARAM;
    insts[0].width = 32u;
    insts[0].reg_class = REG_CLASS_VEC;
    insts[0].slot = kSlotV0;
    insts[0].imm = 0ULL;
    insts[0].block = 0u;

    uint32_t call_args[2] = {kNoVal, 0u};
    insts[1].op = OP_CALL;
    insts[1].width = 64u;
    insts[1].reg_class = REG_CLASS_GP;
    insts[1].src0 = kNoVal;
    insts[1].src1 = kNoVal;
    insts[1].src2 = kNoVal;
    insts[1].call_arg_off = 0u;
    insts[1].call_arg_cnt = 2u;
    insts[1].imm = 0x200200ULL;
    insts[1].block = 0u;

    BlockTerm term{};
    term.op = TERM_RET;
    term.val = 1u;
    term.succ_true = -1;
    term.succ_false = -1;
    uint64_t baddr = 0x100600ULL;
    uint32_t ic = 2u;

    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &ic;
    in.inst_cap = 4u;
    in.call_args = call_args;
    in.call_arg_count = 2u;
    in.block_terms = &term;
    in.block_count = 1u;
    in.block_addrs = &baddr;

    // Default (Recompile/direct backend) fails closed on an interior FP-bank hole
    // rather than fabricating 0.0f.
    {
      const IrCBackendResult res = run_ir_c_backend(arena, in, {});
      CHECK(res.ok);
      CHECK(res.unknown_arg_count >= 1u);
      CHECK(res.guessed_call_count > 0u);
      CHECK(res.printed.text != nullptr && res.printed.text_len > 0u);
      CHECK(std::strstr(res.printed.text, "?") != nullptr);
    }
    // Display identifies the missing FP slot before fa1.
    {
      arena.reset();
      ic = 2u;
      IrCBackendConfig disp_cfg{};
      disp_cfg.display_abi_gaps = true;
      const IrCBackendResult res = run_ir_c_backend(arena, in, disp_cfg);
      CHECK(res.ok);
      CHECK(res.unknown_arg_count == 1u && res.annotated_arg_count == 1u);
      CHECK(res.validate_failed());
      CHECK(!validate_ir_v2_c_output(res).ok);
      CHECK(validate_ir_v2_c_output(res, IrV2OutputIntent::Display).ok);
      auto mixed = res;
      ++mixed.unknown_arg_count;
      CHECK(!validate_ir_v2_c_output(mixed, IrV2OutputIntent::Display).ok);
      CHECK(res.guessed_call_count > 0u);
      CHECK(res.printed.text != nullptr && res.printed.text_len > 0u);
      CHECK(std::strstr(res.printed.text, "?") == nullptr);
      CHECK(std::strstr(res.printed.text, "fa1") != nullptr);
      CHECK(std::strstr(res.printed.text, "__unknown_fp, fa1") != nullptr);
      CHECK(std::strstr(res.printed.text, "0.0") == nullptr);
    }
  }
}

}  // namespace

static void test_void_ptr_icall_emits_func_ptr_cast() {
  static uint8_t out_buf[512 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];

  // x0 is void* (from TypeKind::FUNC/void*); ldr x8, [x0]; blr x8; ret
  const uint32_t words[] = {
      0xf9400008u,  // ldr x8, [x0]
      0xd63f0100u,  // blr x8
      0xd65f03c0u,  // ret
  };
  hex::Arena out_arena;
  hex::Arena scratch_arena;
  out_arena.init_fixed(out_buf, sizeof(out_buf));
  scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));

  IrV2Result res{};
  run_decompile(words, 3u, 0x100300ULL, "void_ptr_icall", &res, out_arena, scratch_arena);
  CHECK(std::strstr(res.text, "(*)") != nullptr);
  CHECK(std::strstr(res.text, "x8(") == nullptr);
}

static void test_indirect_tailcall_excludes_target_reg_from_args() {
  static uint8_t out_buf[512 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];

  auto run = [&](const uint32_t* words, uint32_t count, const char* name, IrV2Result& res) {
    hex::Arena out_arena;
    hex::Arena scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    run_decompile(words, count, 0x100400ULL, name, &res, out_arena, scratch_arena);
  };

  // Case A (corpus idx 671 pattern): BR x1 must pass only (v*), not (v*, target).
  {
    const uint32_t words[] = {
        0xf9400800u,  // ldr x0, [x0, #0x10]
        0xf9400008u,  // ldr x8, [x0]
        0xf943a901u,  // ldr x1, [x8, #0x750]
        0xd61f0020u,  // br x1
    };
    IrV2Result res{};
    run(words, 4u, "br_x1_tail", res);
    CHECK(std::strstr(res.text, "((uint64_t (*)(void**))") != nullptr);
    CHECK(std::strstr(res.text, "((uint64_t (*)(void**, void*))") == nullptr);
    CHECK(res.guessed_call_count == 1u);  // prototype still unknown -> stays flagged
  }

  // Case B (corpus idx 643 pattern): BR x3 must pass 3 args (x0, x1, x2), not 4.
  {
    const uint32_t words[] = {
        0xf9400028u,  // ldr x8, [x1]
        0xf941d500u,  // ldr x0, [x8, #0x3a8]
        0xf9400008u,  // ldr x8, [x0]
        0xf9420d03u,  // ldr x3, [x8, #0x418]
        0xaa0203e1u,  // mov x1, x2
        0xd61f0060u,  // br x3
    };
    IrV2Result res{};
    run(words, 6u, "br_x3_tail", res);
    CHECK(std::strstr(res.text, "((uint64_t (*)(void**, uint64_t, uint64_t))") != nullptr);
    CHECK(std::strstr(res.text, "((uint64_t (*)(void**, uint64_t, uint64_t, void*))") == nullptr);
    CHECK(res.guessed_call_count == 1u);
  }

  // Case C (edge case): BR x0 with zero GP args must pass ().
  {
    const uint32_t words[] = {
        0xf9400000u,  // ldr x0, [x0]
        0xd61f0000u,  // br x0
    };
    IrV2Result res{};
    run(words, 2u, "br_x0_tail", res);
    CHECK(std::strstr(res.text, "((uint64_t (*)())") != nullptr ||
          std::strstr(res.text, "((uint64_t (*)(void))") != nullptr);
    CHECK(std::strstr(res.text, "((uint64_t (*)(void*))") == nullptr);
    CHECK(res.guessed_call_count == 1u);
  }

  // Case D (counterexample): mov x0, x1; br x1 explicitly passes the pointer in x0;
  // x0 must be preserved as argument 0, while x1 (the branch register) is excluded.
  {
    const uint32_t words[] = {
        0xaa0103e0u,  // mov x0, x1
        0xd61f0020u,  // br x1
    };
    IrV2Result res{};
    run(words, 2u, "br_x1_self_arg", res);
    CHECK(std::strstr(res.text, "((uint64_t (*)(uint64_t))") != nullptr ||
          std::strstr(res.text, "((uint64_t (*)(void*))") != nullptr);
    CHECK(std::strstr(res.text, "(*)(uint64_t, uint64_t)") == nullptr);
    CHECK(std::strstr(res.text, "(*)(void*, void*)") == nullptr);
    CHECK(res.guessed_call_count == 1u);
  }
}

// REG-MACHO-GOT-CHKSTK-BLR (arm64-args/06):
// Positive: verified __DATA_CONST.__got ___chkstk_darwin BLR x16 passes X9,
// returns void, preserves X0/X8, and emits zero guessed/unresolved markers.
// Negative controls: unverified BLR x16 and mismatched PC remain unresolved.
static void test_got_chkstk_darwin_blr() {
  static uint8_t out_buf[512 * 1024];
  static uint8_t scratch_buf[2 * 1024 * 1024];
  auto run = [&](const uint32_t* words, uint32_t count, const char* name,
                 uint64_t base, const uint64_t* chkstk_pcs, uint32_t chkstk_cnt,
                 IrV2Result& res) {
    hex::Arena out_arena;
    hex::Arena scratch_arena;
    out_arena.init_fixed(out_buf, sizeof(out_buf));
    scratch_arena.init_fixed(scratch_buf, sizeof(scratch_buf));
    auto& ctx = hex::decompiler::get_user_decompile_context();
    const auto* prev_pcs = ctx.chkstk_blr_pcs;
    const auto prev_cnt = ctx.chkstk_blr_count;
    ctx.chkstk_blr_pcs = chkstk_pcs;
    ctx.chkstk_blr_count = chkstk_cnt;
    res = {};
    run_decompile(words, count, base, name, &res, out_arena, scratch_arena);
    ctx.chkstk_blr_pcs = prev_pcs;
    ctx.chkstk_blr_count = prev_cnt;
  };

  constexpr uint64_t kBase = 0x100001000ull;
  // str x0, [sp, #-16]! ; mov x9, x1 ; mov x8, x0 ; adrp x16, #0 ; ldr x16, [x16, #0] ; blr x16 ; add x0, x8, #1 ; add sp, sp, #16 ; ret
  const uint32_t words[] = {
      0xf81f0fe0u,  // str x0, [sp, #-16]!
      0xaa0103e9u,  // mov x9, x1
      0xaa0003e8u,  // mov x8, x0
      0x90000010u,  // adrp x16, #0
      0xf9400210u,  // ldr x16, [x16, #0]
      0xd63f0200u,  // blr x16  (at kBase + 0x14)
      0x91000500u,  // add x0, x8, #1
      0x910043ffu,  // add sp, sp, #16
      0xd65f03c0u,  // ret
  };
  constexpr uint64_t kBlrPc = kBase + 20u;

  // Positive: verified PC resolves cleanly without guessed call or stack-arg note.
  {
    const uint64_t pcs[] = {kBlrPc};
    IrV2Result res{};
    run(words, 9u, "chkstk_verified", kBase, pcs, 1u, res);
    CHECK(res.guessed_call_count == 0u);
    CHECK(std::strstr(res.text, "___chkstk_darwin(") != nullptr);
    CHECK(std::strstr(res.text, "unresolved stack arguments") == nullptr);
    CHECK(std::strstr(res.text, "__hex_unknown_post_call_x") == nullptr);
  }

  // Negative control 1: unverified BLR x16 stays unresolved.
  {
    IrV2Result res{};
    run(words, 9u, "chkstk_unverified", kBase, nullptr, 0u, res);
    CHECK(res.guessed_call_count == 1u);
    CHECK(std::strstr(res.text, "___chkstk_darwin(") == nullptr);
  }

  // Negative control 2: mismatched PC does not suppress BLR x16.
  {
    const uint64_t wrong_pcs[] = {kBlrPc + 4u};
    IrV2Result res{};
    run(words, 9u, "chkstk_wrong_pc", kBase, wrong_pcs, 1u, res);
    CHECK(res.guessed_call_count == 1u);
    CHECK(std::strstr(res.text, "___chkstk_darwin(") == nullptr);
  }
}

int main() {
  test_func_ptr_ctype_and_printer();
  test_decompile_arm64_blr_vtable_and_zero_arg();
  test_decompile_arm64_indirect_tailcall();
  test_unprototyped_float32_direct_call();
  test_unprototyped_wide128_and_fail_closed();
  test_void_ptr_icall_emits_func_ptr_cast();
  test_indirect_tailcall_excludes_target_reg_from_args();
  test_got_chkstk_darwin_blr();
  std::printf("[PASS] test_ir_indirect_call_native (%u checks)\n", g_checks);
  return 0;
}
