#include <initializer_list>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/macho_display_imports.hpp"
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

static void test_run_got_only_fallback() {
  using M = MachoDisplayImports;
  constexpr uint32_t kTextOff = 0x4000u;
  constexpr uint32_t kDataOff = 0x8000u;
  constexpr uint32_t kLinkOff = 0xc000u;
  constexpr uint32_t kFileSize = 0x10000u;
  constexpr uint64_t kImageBase = 0x100000000ull;

  static uint8_t img[kFileSize];
  std::memset(img, 0, sizeof(img));
  auto w32 = [&](uint32_t off, uint32_t v) { std::memcpy(img + off, &v, 4); };
  auto w16 = [&](uint32_t off, uint16_t v) { std::memcpy(img + off, &v, 2); };
  auto w64 = [&](uint32_t off, uint64_t v) { std::memcpy(img + off, &v, 8); };
  auto wstr = [&](uint32_t off, const char* s) { std::memcpy(img + off, s, std::strlen(s)); };

  auto write_seg = [&](uint32_t off, const char* name, uint64_t vm, uint64_t vs,
                       uint64_t fo, uint64_t fs, uint32_t prot, uint32_t nsects, uint32_t sflags = 0u) {
    w32(off + 0, 0x19u);  // LC_SEGMENT_64
    w32(off + 4, 72u + nsects * 80u);
    wstr(off + 8, name);
    w64(off + 24, vm);
    w64(off + 32, vs);
    w64(off + 40, fo);
    w64(off + 48, fs);
    w32(off + 56, prot);
    w32(off + 60, prot);
    w32(off + 64, nsects);
    w32(off + 68, sflags);
  };
  auto write_sect = [&](uint32_t off, const char* sname, const char* segname,
                        uint64_t addr, uint64_t sz, uint32_t fo, uint32_t sflags = 0u, uint32_t r2 = 0u) {
    wstr(off + 0, sname);
    wstr(off + 16, segname);
    w64(off + 32, addr);
    w64(off + 40, sz);
    w32(off + 48, fo);
    w32(off + 64, sflags);
    w32(off + 72, r2);
  };

  // Header: 3 segments + LC_LOAD_DYLIB + LC_DYLD_CHAINED_FIXUPS + LC_SYMTAB + LC_DYSYMTAB
  uint32_t cmd = 32u;
  // Seg 0: __TEXT (__text, __stubs)
  const uint32_t seg0_sz = 72u + 2u * 80u;
  write_seg(cmd, "__TEXT", kImageBase, 0x8000u, 0u, 0x8000u, 5u, 2u);
  write_sect(cmd + 72u, "__text", "__TEXT", kImageBase + kTextOff, 0x1000u, kTextOff, 0x80000400u);
  write_sect(cmd + 152u, "__stubs", "__TEXT", kImageBase + kTextOff + 0x1000u, 12u, kTextOff + 0x1000u, 0x80000408u, 12u);
  cmd += seg0_sz;
  // Seg 1: __DATA_CONST (__got), SG_READ_ONLY (0x10)
  const uint32_t seg1_sz = 72u + 80u;
  write_seg(cmd, "__DATA_CONST", kImageBase + kDataOff, 0x4000u, kDataOff, 0x4000u, 3u, 1u, 0x10u);
  write_sect(cmd + 72u, "__got", "__DATA_CONST", kImageBase + kDataOff, 16u, kDataOff, 6u);
  cmd += seg1_sz;
  // Seg 2: __LINKEDIT
  const uint32_t seg2_sz = 72u;
  write_seg(cmd, "__LINKEDIT", kImageBase + kLinkOff, 0x4000u, kLinkOff, 0x4000u, 1u, 0u);
  cmd += seg2_sz;
  // LC_LOAD_DYLIB (ordinal 1 = /usr/lib/libSystem.B.dylib)
  const uint32_t dylib_sz = 56u;
  w32(cmd + 0, 12u);
  w32(cmd + 4, dylib_sz);
  w32(cmd + 8, 24u);
  wstr(cmd + 24u, "/usr/lib/libSystem.B.dylib");
  cmd += dylib_sz;
  // LC_DYLD_CHAINED_FIXUPS
  const uint32_t fixups_sz = 128u;
  w32(cmd + 0, 0x80000034u);
  w32(cmd + 4, 16u);
  w32(cmd + 8, kLinkOff);
  w32(cmd + 12, fixups_sz);
  cmd += 16u;
  // LC_SYMTAB (1 symbol at kLinkOff + 0x200, strtab at kLinkOff + 0x240)
  w32(cmd + 0, 2u);
  w32(cmd + 4, 24u);
  w32(cmd + 8, kLinkOff + 0x200u);
  w32(cmd + 12, 1u);
  w32(cmd + 16, kLinkOff + 0x240u);
  w32(cmd + 20, 32u);
  cmd += 24u;
  // LC_DYSYMTAB (1 indirect sym at kLinkOff + 0x280)
  w32(cmd + 0, 11u);
  w32(cmd + 4, 80u);
  w32(cmd + 56, kLinkOff + 0x280u);
  w32(cmd + 60, 1u);
  cmd += 80u;

  w32(0, 0xfeedfacfu);
  w32(4, 0x0100000cu);
  w32(12, 2u);
  w32(16, 7u);
  w32(20, cmd - 32u);
  w32(24, 0x80u);  // MH_TWOLEVEL

  // Chained fixups header at kLinkOff
  w32(kLinkOff + 0, 0u);   // fixups_version
  w32(kLinkOff + 4, 28u);  // starts_offset
  w32(kLinkOff + 8, 80u);  // imports_offset
  w32(kLinkOff + 12, 84u); // symbols_offset
  w32(kLinkOff + 16, 1u);  // imports_count
  w32(kLinkOff + 20, 1u);  // imports_format = DYLD_CHAINED_IMPORT
  w32(kLinkOff + 24, 0u);  // symbols_format
  // starts_in_image: 3 segments, only seg 1 has starts
  w32(kLinkOff + 28, 3u);
  w32(kLinkOff + 32, 0u);
  w32(kLinkOff + 36, 16u);  // relative to starts_offset (28+16=44)
  w32(kLinkOff + 40, 0u);
  // starts_in_segment at kLinkOff + 44
  w32(kLinkOff + 44, 24u);      // size
  w16(kLinkOff + 48, 16384u);   // page_size
  w16(kLinkOff + 50, 6u);       // pointer_format = PTR_64_OFFSET
  w64(kLinkOff + 52, kDataOff); // segment_offset
  w32(kLinkOff + 60, 0u);       // max_valid_pointer
  w16(kLinkOff + 64, 1u);       // page_count
  w16(kLinkOff + 66, 0u);       // page_start[0] = offset 0
  // Import entry 0: ordinal=1, weak=0, name_off=0 -> "___chkstk_darwin"
  w32(kLinkOff + 80, 1u);
  wstr(kLinkOff + 84, "___chkstk_darwin");
  // GOT slot 0: bind=1, next=0, index=0
  w64(kDataOff, 1ull << 63);

  // Code at kImageBase + kTextOff: ADRP x16, +4 pages (0x100008000); LDR x16, [x16, #0]; BLR x16
  const uint64_t kFnBase = kImageBase + kTextOff;
  const uint32_t code[] = {
      0x90000030u,  // adrp x16, #0x4000 -> 0x100008000
      0xf9400210u,  // ldr  x16, [x16, #0]
      0xd63f0200u,  // blr  x16
  };
  const uint32_t no_got[] = {
      0xaa0003e8u,
      0xaa0103e9u,
      0xd63f0100u,  // blr x8
  };
  const uint32_t non_adj[] = {
      0x90000030u,  // adrp x16, #0x4000
      0xd503201fu,  // nop
      0xf9400210u,  // ldr  x16, [x16, #0]
      0xd63f0200u,  // blr  x16
  };

  auto load_payload = [&](const M::Range req[M::Parts], uint8_t* buf, uint32_t total) {
    uint32_t pos = 0;
    for (uint32_t i = 0; i < M::Parts; ++i) {
      std::memcpy(buf + pos, img + req[i].offset, req[i].size);
      pos += req[i].size;
    }
    CHECK(pos == total);
  };

  static uint8_t payload[65536];
  // Positive: run_got_only succeeds and collect_got_chkstk_blr returns exact BLR PC.
  {
    M m;
    M::Range req[M::Parts]{};
    const uint32_t need = m.run_got_only(img, kFileSize, req, nullptr, 0, {code, 3u, kFnBase});
    CHECK(need > 0u && need <= sizeof(payload));
    load_payload(req, payload, need);
    CHECK(m.run_got_only(img, kFileSize, req, payload, need, {code, 3u, kFnBase}) == need);
    uint64_t pcs[4]{};
    CHECK(m.collect_got_chkstk_blr({code, 3u, kFnBase}, pcs, 4u) == 1u);
    CHECK(pcs[0] == kFnBase + 8u);
  }
  // REG-DISPLAY-REVIEW-CHKSTK: a branch reaches BLR without executing the
  // verified GOT load, so the alternative numeric callback is not chkstk.
  {
    const uint32_t branch[] = {0xa9bf7bfdu, 0xaa0103f0u, 0xb5000060u,
                               0x90000030u, 0xf9400210u, 0xd63f0200u,
                               0xa8c17bfdu, 0xd65f03c0u};
    M m;
    M::Range req[M::Parts]{};
    const uint32_t need = m.run_got_only(img, kFileSize, req, nullptr, 0, {branch, 8u, kFnBase});
    CHECK(need > 0u);
    load_payload(req, payload, need);
    CHECK(m.run_got_only(img, kFileSize, req, payload, need, {branch, 8u, kFnBase}) == need);
    uint64_t pcs[4]{};
    CHECK(m.collect_got_chkstk_blr({branch, 8u, kFnBase}, pcs, 4u) == 0u);
  }
  // Negative 1: non-GOT BLR returns 0.
  {
    M m;
    M::Range req[M::Parts]{};
    CHECK(m.run_got_only(img, kFileSize, req, nullptr, 0, {no_got, 3u, kFnBase}) == 0u);
  }
  // Negative 2: non-adjacent ADRP/LDR/BLR returns 0.
  {
    M m;
    M::Range req[M::Parts]{};
    CHECK(m.run_got_only(img, kFileSize, req, nullptr, 0, {non_adj, 4u, kFnBase}) == 0u);
  }
  // Negative 3: weak bind rejected by collect_got_chkstk_blr.
  {
    w32(kLinkOff + 80, 1u | 0x100u);  // weak = 1
    M m;
    M::Range req[M::Parts]{};
    const uint32_t need = m.run_got_only(img, kFileSize, req, nullptr, 0, {code, 3u, kFnBase});
    CHECK(need > 0u);
    load_payload(req, payload, need);
    CHECK(m.run_got_only(img, kFileSize, req, payload, need, {code, 3u, kFnBase}) == need);
    uint64_t pcs[4]{};
    CHECK(m.collect_got_chkstk_blr({code, 3u, kFnBase}, pcs, 4u) == 0u);
  }
}

static void test_hoisted_chained_jump_table() {
  // Exact ARM64 encoders for the hoisted chained-fixup switch pattern:
  //   Block 0: ADRP x26, kTblPage; ADD x26, x26, #kTblOff; CBZ w0, epilogue
  //   Block 1: AND w8, w0, #3; LDR x8, [x26, w8, uxtw #3]; BR x8
  //   Cases 0..3: MOV w0, #k; B epilogue
  //   Epilogue: LDP x26, x25, [sp], #16; RET
  auto enc_adrp = [](uint8_t rd, uint64_t pc, uint64_t target) -> uint32_t {
    const int64_t page_diff = static_cast<int64_t>((target & ~0xFFFULL) - (pc & ~0xFFFULL)) >> 12;
    const uint32_t immlo = static_cast<uint32_t>(page_diff & 3);
    const uint32_t immhi = static_cast<uint32_t>((page_diff >> 2) & 0x7FFFF);
    return 0x90000000u | (immlo << 29) | (immhi << 5) | rd;
  };
  auto enc_add_imm64 = [](uint8_t rd, uint8_t rn, uint32_t imm12) -> uint32_t {
    return 0x91000000u | ((imm12 & 0xFFFu) << 10) | (static_cast<uint32_t>(rn) << 5) | rd;
  };
  auto enc_and_imm32_mask = [](uint8_t rd, uint8_t rn, uint32_t imms) -> uint32_t {
    // 32-bit AND (immediate) with N=0, immr=0 -> contiguous mask of (imms+1) low 1-bits.
    return 0x12000000u | ((imms & 0x3Fu) << 10) | (static_cast<uint32_t>(rn) << 5) | rd;
  };
  auto enc_ldr_x_uxtw3 = [](uint8_t rt, uint8_t rn, uint8_t rm) -> uint32_t {
    // LDR Xt, [Xn, Wm, uxtw #3]: size=11, option=010 (UXTW), S=1
    return 0xF8605800u | (static_cast<uint32_t>(rm) << 16) | (static_cast<uint32_t>(rn) << 5) | rt;
  };
  auto enc_br = [](uint8_t rn) -> uint32_t { return 0xD61F0000u | (static_cast<uint32_t>(rn) << 5); };
  auto enc_cbz32 = [](uint8_t rt, int32_t imm_insns) -> uint32_t {
    return 0x34000000u | ((static_cast<uint32_t>(imm_insns) & 0x7FFFFu) << 5) | rt;
  };
  auto enc_b = [](int32_t imm_insns) -> uint32_t {
    return 0x14000000u | (static_cast<uint32_t>(imm_insns) & 0x03FFFFFFu);
  };
  auto enc_movz32 = [](uint8_t rd, uint16_t imm) -> uint32_t {
    return 0x52800000u | (static_cast<uint32_t>(imm) << 5) | rd;
  };
  auto enc_ldp_post64 = [](uint8_t rt, uint8_t rt2, uint8_t rn) -> uint32_t {
    // LDP Xt, Xt2, [Xn], #16
    return 0xA8C10000u | (static_cast<uint32_t>(rt2) << 10) | (static_cast<uint32_t>(rn) << 5) | rt;
  };

  constexpr uint64_t kImgBase = 0x100000000ULL;
  constexpr uint64_t kFnBase = 0x10006a000ULL;
  constexpr uint64_t kTblAddr = 0x102301008ULL;

  const uint32_t code[16] = {
      /* 0  */ enc_adrp(26u, kFnBase + 0u, kTblAddr),
      /* 1  */ enc_add_imm64(26u, 26u, 0x008u),
      /* 2  */ enc_cbz32(0u, 12),          // -> 14 (epilogue)
      /* 3  */ enc_and_imm32_mask(8u, 0u, 1u), // imms=1 -> mask 0x3 (4 cases)
      /* 4  */ enc_ldr_x_uxtw3(8u, 26u, 8u),
      /* 5  */ enc_br(8u),
      /* 6  */ enc_movz32(0u, 10u),
      /* 7  */ enc_b(7),                   // -> 14 (epilogue)
      /* 8  */ enc_movz32(0u, 20u),
      /* 9  */ enc_b(5),                   // -> 14
      /* 10 */ enc_movz32(0u, 30u),
      /* 11 */ enc_b(3),                   // -> 14
      /* 12 */ enc_movz32(0u, 40u),
      /* 13 */ enc_b(1),                   // -> 14
      /* 14 */ enc_ldp_post64(26u, 25u, 31u),
      /* 15 */ 0xD65F03C0u,                // RET
  };

  struct TableCtx {
    uint64_t base;
    uint64_t entries[4];
  };
  auto read_tbl = [](void* user, uint64_t addr, uint32_t size, uint8_t* out) -> bool {
    const auto* ctx = static_cast<const TableCtx*>(user);
    if (addr < ctx->base || addr + size > ctx->base + sizeof(ctx->entries)) return false;
    std::memcpy(out, reinterpret_cast<const uint8_t*>(ctx->entries) + (addr - ctx->base), size);
    return true;
  };

  auto make_chained = [&](uint64_t target_va, uint64_t next_stride) -> uint64_t {
    return (next_stride << 51) | (target_va - kImgBase);
  };

  auto run_ssa = [&](const uint32_t* words, uint32_t count, const TableCtx& ctx, SsaFunction* out_fn) {
    static uint8_t arena_buf[512 * 1024];
    static hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaBuildOptions opts{};
    opts.read_mem = read_tbl;
    opts.read_mem_user = const_cast<TableCtx*>(&ctx);
    const HexStatus err = build_arm64_ssa(arena, words, count, kFnBase, &opts, out_fn);
    CHECK(err == HEX_OK);
  };

  auto find_br_term_op = [](const SsaFunction& fn, uint32_t br_idx) -> int {
    for (uint32_t b = 0u; b < fn.num_blocks; ++b) {
      if (fn.blk_end[b] > fn.blk_start[b] && fn.blk_end[b] - 1u == br_idx) {
        return static_cast<int>(fn.terms[b].op);
      }
    }
    return -1;
  };

  // Positive: all 4 Mach-O chained-fixup rebase entries inside [kFnBase, kFnBase+64).
  {
    TableCtx ctx{
        kTblAddr,
        {
            make_chained(kFnBase + 6u * 4u, 2u),
            make_chained(kFnBase + 8u * 4u, 2u),
            make_chained(kFnBase + 10u * 4u, 2u),
            make_chained(kFnBase + 12u * 4u, 0u),
        },
    };
    SsaFunction fn{};
    run_ssa(code, 16u, ctx, &fn);
    CHECK(find_br_term_op(fn, 5u) == static_cast<int>(TERM_SWITCH));
    bool found_sw = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (fn.insts[i].op == OP_SWITCH) {
        found_sw = true;
        CHECK(fn.insts[i].phi_cnt == 4u);
      }
    }
    CHECK(found_sw);
  }

  // Negative 1: one entry points outside [kFnBase, kFnEnd) -> fail closed.
  {
    TableCtx ctx{
        kTblAddr,
        {
            make_chained(kFnBase + 6u * 4u, 2u),
            make_chained(kFnBase + 8u * 4u, 2u),
            make_chained(kFnBase + 16u * 4u, 2u),  // out of bounds!
            make_chained(kFnBase + 12u * 4u, 0u),
        },
    };
    SsaFunction fn{};
    run_ssa(code, 16u, ctx, &fn);
    CHECK(find_br_term_op(fn, 5u) == static_cast<int>(TERM_TAILCALL));
  }

  // Negative 2: bind bit (bit 63 = 1) in chained-fixup entry -> fail closed.
  {
    TableCtx ctx{
        kTblAddr,
        {
            make_chained(kFnBase + 6u * 4u, 2u),
            make_chained(kFnBase + 8u * 4u, 2u),
            (1ULL << 63) | make_chained(kFnBase + 10u * 4u, 2u),
            make_chained(kFnBase + 12u * 4u, 0u),
        },
    };
    SsaFunction fn{};
    run_ssa(code, 16u, ctx, &fn);
    CHECK(find_br_term_op(fn, 5u) == static_cast<int>(TERM_TAILCALL));
  }

  // Negative 3: hoisted base x26 clobbered in a reachable non-epilogue block -> fail closed.
  {
    // #10312: preserve the AND bound. Only X26 should invalidate the table.
    uint32_t bad_code[17];
    std::memcpy(bad_code, code, 4u * sizeof(*code));
    bad_code[2] = enc_cbz32(0u, 13);
    bad_code[4] = enc_movz32(26u, 0x1234u);
    std::memcpy(bad_code + 5, code + 4, 12u * sizeof(*code));
    TableCtx ctx{
        kTblAddr,
        {
            make_chained(kFnBase + 7u * 4u, 2u),
            make_chained(kFnBase + 9u * 4u, 2u),
            make_chained(kFnBase + 11u * 4u, 2u),
            make_chained(kFnBase + 13u * 4u, 0u),
        },
    };
    SsaFunction fn{};
    run_ssa(bad_code, 17u, ctx, &fn);
    CHECK(find_br_term_op(fn, 6u) == static_cast<int>(TERM_TAILCALL));
    bad_code[4] = 0xd503201fu; // nop
    SsaFunction restored{};
    run_ssa(bad_code, 17u, ctx, &restored);
    CHECK(find_br_term_op(restored, 6u) == static_cast<int>(TERM_SWITCH));
  }
}

static uint32_t enc_ldur64(uint32_t rt, uint32_t rn, int32_t imm9) {
  return 0xF8400000u | (static_cast<uint32_t>(imm9 & 0x1FF) << 12u) | (rn << 5u) | rt;
}

static uint32_t enc_ldr64_uoff(uint32_t rt, uint32_t rn, uint32_t byte_off) {
  return 0xF9400000u | ((byte_off >> 3u) << 10u) | (rn << 5u) | rt;
}

static uint32_t enc_ldp64_post(uint32_t rt, uint32_t rt2, uint32_t rn, int32_t byte_off) {
  return 0xA8C00000u | (static_cast<uint32_t>((byte_off >> 3) & 0x7F) << 15u) |
         (rt2 << 10u) | (rn << 5u) | rt;
}

static uint32_t enc_b_rel(uint64_t from_pc, uint64_t to_pc) {
  const int64_t imm26 = (static_cast<int64_t>(to_pc) - static_cast<int64_t>(from_pc)) >> 2;
  return 0x14000000u | (static_cast<uint32_t>(imm26) & 0x03FFFFFFu);
}

static uint32_t enc_blr_reg(uint32_t rn) {
  return 0xD63F0000u | (rn << 5u);
}

static uint32_t enc_mov64_reg(uint32_t rd, uint32_t rm) {
  return 0xAA0003E0u | (rm << 16u) | rd;
}

static void test_swift_vwt_blr() {
  constexpr uint64_t kFnBase = 0x100000000ULL;
  static uint8_t arena_buf[512 * 1024];
  // Shape alone does not establish metadata identity or a prototype:
  // preserve one original indirect call even under the Swift ABI flag.
  auto check_unknown_call = [](const SsaFunction& fn, bool tail = false) {
    uint32_t ordinary = 0u, named = 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& ins = fn.insts[i];
      if (ins.dead) continue;
      if (ins.op == OP_ICALL && ins.subop == BLR_SWIFT_VWT) ++named;
      if ((!tail && ins.op == OP_ICALL && ins.subop == BLR_REG) ||
          (tail && ins.op == OP_TAILCALL && ins.subop == 1u)) {
        CHECK(ins.src0 != kNoVal && ins.src0 < fn.num_insts);
        ++ordinary;
      }
    }
    CHECK(named == 0u && ordinary == 1u);
  };

  auto build_vwt_ssa = [&](const uint32_t* words, uint32_t count, hex::Arena& arena, SsaFunction* fn, bool swift = true) {
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaBuildOptions opts{};
    opts.is_swift_abi = swift;
    opts.darwin_abi = true;
    opts.run_optimize = false;
    const HexStatus rc = build_arm64_ssa(arena, words, count, kFnBase, &opts, fn);
    CHECK(rc == HEX_OK);
  };

  // REG-DISPLAY-VWT-IDENTITY: Clang 18 compiling ordinary C
  // typedef void (*Callback)(long,const unsigned long*,long);
  // struct Ops { Callback reserved, apply; };
  // struct Numeric { const struct Ops *ops; unsigned long value; };
  // numeric(a,value,b): container_of(value)->ops->apply(a,value,b).
  // This exact source needs all three arguments and no Swift metadata.
  for (const bool swift : {false, true}) {
    const uint32_t code[] = {0xa9bf7bfdu, 0x910003fdu, 0xf85f8028u,
                             0xf9400508u, 0xd63f0100u, 0xa8c17bfdu, 0xd65f03c0u};
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 7u, arena, &fn, swift);
    check_unknown_call(fn);
    const uint32_t tail[] = {0xf85f8028u, 0xf9400508u, 0xd61f0100u};
    SsaFunction tf{};
    build_vwt_ssa(tail, 3u, arena, &tf, swift);
    check_unknown_call(tf, true);
  }

  // Shape control 1: destroy (0x08, argc=2, void) with self == xMeta (x1).
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 1u, -8),      // ldur x9, [x1, #-8]
        enc_ldr64_uoff(8u, 9u, 0x08),// ldr  x8, [x9, #0x08]
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 4u, arena, &fn);
    check_unknown_call(fn);
  }

  // Shape control 2: initializeWithCopy (0x10, argc=3, ptr) with non-aliasing mov between ldr and blr.
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 2u, -8),      // ldur x9, [x2, #-8]
        enc_ldr64_uoff(8u, 9u, 0x10),// ldr  x8, [x9, #0x10]
        enc_mov64_reg(10u, 0u),      // mov  x10, x0 (non-aliasing)
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 5u, arena, &fn);
    check_unknown_call(fn);
  }

  // Shape control 3: getEnumTagSinglePayload (0x30, argc=3, uint32_t return).
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 2u, -8),      // ldur x9, [x2, #-8]
        enc_ldr64_uoff(8u, 9u, 0x30),// ldr  x8, [x9, #0x30]
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 4u, arena, &fn);
    check_unknown_call(fn);
  }

  // Shape control 4: storeEnumTagSinglePayload (0x38, argc=4, void).
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 3u, -8),      // ldur x9, [x3, #-8]
        enc_ldr64_uoff(8u, 9u, 0x38),// ldr  x8, [x9, #0x38]
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 4u, arena, &fn);
    check_unknown_call(fn);
  }

  // Negative 1: self != xMeta (xMeta is x19, trailing self x1 is distinct).
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 19u, -8),     // ldur x9, [x19, #-8]
        enc_ldr64_uoff(8u, 9u, 0x08),// ldr  x8, [x9, #0x08]
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 4u, arena, &fn);
    check_unknown_call(fn);
  }

  // Negative 2: intervening clobber of xR (x9) between ldr x8 and blr x8.
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 1u, -8),      // ldur x9, [x1, #-8]
        enc_ldr64_uoff(8u, 9u, 0x08),// ldr  x8, [x9, #0x08]
        0x52800849u,                 // mov  w9, #0x42 (clobber x9!)
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 5u, arena, &fn);
    check_unknown_call(fn);
  }

  // Negative 3: intervening clobber of xMeta (x1) between ldur and blr.
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 1u, -8),      // ldur x9, [x1, #-8]
        0x52800221u,                 // mov  w1, #0x11 (clobber x1!)
        enc_ldr64_uoff(8u, 9u, 0x08),// ldr  x8, [x9, #0x08]
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 5u, arena, &fn);
    check_unknown_call(fn);
  }

  // Shape control 5: destructiveInjectEnumTag (0x68, argc=3, void, self in x2).
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 2u, -8),      // ldur x9, [x2, #-8]
        enc_ldr64_uoff(8u, 9u, 0x68),// ldr  x8, [x9, #0x68]
        enc_blr_reg(8u),             // blr  x8
        0xD65F03C0u,                 // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 4u, arena, &fn);
    check_unknown_call(fn);
  }

  // Negative 4: non-canonical offset (0x40 is not a Swift 5+ VWT entry).
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 1u, -8),       // ldur x9, [x1, #-8]
        enc_ldr64_uoff(8u, 9u, 0x40), // ldr  x8, [x9, #0x40]
        enc_blr_reg(8u),              // blr  x8
        0xD65F03C0u,                  // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 4u, arena, &fn);
    check_unknown_call(fn);
  }

  // PR #10312: for an unconstrained ordinary pointer, a store through SP
  // is not a proof of disjointness. Keep the original indirect call for a
  // changed memory version, both between the two reads and before the call.
  for (bool store_before_second_read : {false, true}) {
    const uint32_t load = enc_ldr64_uoff(8u, 9u, 0x08);
    const uint32_t store = 0xF90003E0u;
    const uint32_t code[] = {
        enc_ldur64(9u, 1u, -8),
        store_before_second_read ? store : load,
        store_before_second_read ? load : store,
        enc_blr_reg(8u),
        0xD65F03C0u,
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 5u, arena, &fn);
    check_unknown_call(fn);
    uint32_t ordinary_calls = 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      const IrInst& ins = fn.insts[i];
      if (!ins.dead && ins.op == OP_ICALL && ins.subop == BLR_REG) ++ordinary_calls;
    }
    CHECK(ordinary_calls == 1u);
  }

  // Negative 5: direct store to [xMeta, #-8] invalidates VWT match.
  {
    const uint32_t code[] = {
        enc_ldur64(9u, 1u, -8),       // ldur x9, [x1, #-8]
        0xF81F8020u,                  // stur x0, [x1, #-8]
        enc_ldr64_uoff(8u, 9u, 0x08), // ldr  x8, [x9, #0x08]
        enc_blr_reg(8u),              // blr  x8
        0xD65F03C0u,                  // ret
    };
    hex::Arena arena;
    SsaFunction fn{};
    build_vwt_ssa(code, 5u, arena, &fn);
    check_unknown_call(fn);
  }
}

static void test_outlined_epilogues_and_trampolines() {
  constexpr uint64_t kFnBase   = 0x200000000ULL;
  constexpr uint64_t kStubBase = 0x200001000ULL;
  constexpr uint64_t kFinalTgt = 0x200002000ULL;
  static uint8_t arena_buf[512 * 1024];

  struct MemCtx {
    uint64_t base;
    uint32_t words[16];
    uint32_t count;
  };
  auto read_cb = [](void* user, uint64_t addr, uint32_t size, uint8_t* out) -> bool {
    const auto* ctx = static_cast<const MemCtx*>(user);
    const uint64_t bytes = static_cast<uint64_t>(ctx->count) * 4ULL;
    if (addr < ctx->base || addr + size > ctx->base + bytes) return false;
    const uint64_t off = addr - ctx->base;
    for (uint32_t i = 0u; i < size; ++i) {
      const uint64_t bo = off + i;
      out[i] = static_cast<uint8_t>((ctx->words[bo >> 2u] >> ((bo & 3ULL) * 8u)) & 0xFFu);
    }
    return true;
  };

  auto run = [&](const uint32_t* fn_words, uint32_t fn_count, MemCtx& ctx, SsaFunction* fn, hex::Arena& arena) {
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    opts.read_mem = read_cb;
    opts.read_mem_user = &ctx;
    const HexStatus rc = build_arm64_ssa(arena, fn_words, fn_count, kFnBase, &opts, fn);
    CHECK(rc == HEX_OK);
  };

  const uint32_t caller[] = {
      enc_b_rel(kFnBase, kStubBase),  // b kStubBase
  };

  // Positive 1: EPILOGUE_RET (ldp x29, x30, [sp], #0x10; ret) -> TERM_RET, no OP_TAILCALL.
  {
    MemCtx ctx{kStubBase, {enc_ldp64_post(29u, 30u, 31u, 16), 0xD65F03C0u}, 2u};
    hex::Arena arena;
    SsaFunction fn{};
    run(caller, 1u, ctx, &fn, arena);
    CHECK(fn.num_blocks >= 1u && fn.terms[0].op == TERM_RET);
    bool has_tc = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_TAILCALL) has_tc = true;
    }
    CHECK(!has_tc);
  }

  // Positive 2: EPILOGUE_TAIL (ldp x29, x30, [sp], #0x10; b kFinalTgt) -> OP_TAILCALL imm == kFinalTgt.
  {
    MemCtx ctx{kStubBase, {enc_ldp64_post(29u, 30u, 31u, 16), enc_b_rel(kStubBase + 4ULL, kFinalTgt)}, 2u};
    hex::Arena arena;
    SsaFunction fn{};
    run(caller, 1u, ctx, &fn, arena);
    CHECK(fn.num_blocks >= 1u && fn.terms[0].op == TERM_TAILCALL);
    uint64_t tc_imm = 0ULL;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_TAILCALL) tc_imm = fn.insts[i].imm;
    }
    CHECK(tc_imm == kFinalTgt);
    CHECK(fn.num_call_snaps == 1u);
    const auto& sp = fn.insts[fn.call_snaps[0].sp];
    CHECK(sp.op == OP_ADD && sp.reg_class == REG_CLASS_SP);
    CHECK(sp.src1 < fn.num_insts && fn.insts[sp.src1].imm == 16u);
  }

  // #10312: ADD SP, SP, #32 before B makes the old [SP,#32] slot
  // the target's first stack argument.
  {
    MemCtx ctx{kStubBase, {0x910083ffu, enc_b_rel(kStubBase + 4ULL, kFinalTgt)}, 2u};
    hex::Arena arena;
    SsaFunction fn{};
    run(caller, 1u, ctx, &fn, arena);
    CHECK(fn.num_call_snaps == 1);
    const auto& sp = fn.insts[fn.call_snaps[0].sp];
    CHECK(sp.op == OP_ADD && sp.reg_class == REG_CLASS_SP);
    CHECK(sp.src1 < fn.num_insts && fn.insts[sp.src1].imm == 32u);
  }

  // Positive 3: TRAMPOLINE_B chain of depth 2 (kStubBase -> kStubBase+8 -> kFinalTgt).
  {
    MemCtx ctx{
        kStubBase,
        {
            enc_b_rel(kStubBase + 0ULL, kStubBase + 8ULL),
            0xD503201Fu, // nop
            enc_b_rel(kStubBase + 8ULL, kFinalTgt),
        },
        3u,
    };
    hex::Arena arena;
    SsaFunction fn{};
    run(caller, 1u, ctx, &fn, arena);
    CHECK(fn.num_blocks >= 1u && fn.terms[0].op == TERM_TAILCALL);
    uint64_t tc_imm = 0ULL;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_TAILCALL) tc_imm = fn.insts[i].imm;
    }
    CHECK(tc_imm == kFinalTgt);
  }

  // Negative 1: cycle (kStubBase -> b kStubBase) fails closed (keeps kStubBase).
  {
    MemCtx ctx{kStubBase, {enc_b_rel(kStubBase, kStubBase)}, 1u};
    hex::Arena arena;
    SsaFunction fn{};
    run(caller, 1u, ctx, &fn, arena);
    CHECK(fn.num_blocks >= 1u && fn.terms[0].op == TERM_TAILCALL);
    uint64_t tc_imm = 0ULL;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_TAILCALL) tc_imm = fn.insts[i].imm;
    }
    CHECK(tc_imm == kStubBase);
  }

  // Negative 2: epilogue mutating x0 (ldp x0, x1, [sp], #0x10; ret) rejected.
  {
    MemCtx ctx{kStubBase, {enc_ldp64_post(0u, 1u, 31u, 16), 0xD65F03C0u}, 2u};
    hex::Arena arena;
    SsaFunction fn{};
    run(caller, 1u, ctx, &fn, arena);
    CHECK(fn.num_blocks >= 1u && fn.terms[0].op == TERM_TAILCALL);
  }
}

static void test_tlv_bootstrap_blr() {
  // ADRP x0, 0x102000000; ADD x0, x0, #off; LDR x8, [x0]; BLR x8; RET
  constexpr uint64_t kPc = 0x100000000ULL;
  constexpr uint64_t kTlvBase = 0x102000000ULL;
  static uint8_t arena_buf[512 * 1024];
  auto enc_adrp = [](uint8_t rd, uint64_t pc, uint64_t page) -> uint32_t {
    const int64_t delta = static_cast<int64_t>((page & ~0xFFFULL) - (pc & ~0xFFFULL)) >> 12;
    const uint32_t immlo = static_cast<uint32_t>(delta & 3);
    const uint32_t immhi = static_cast<uint32_t>((delta >> 2) & 0x7FFFF);
    return 0x90000000u | (immlo << 29) | (immhi << 5) | rd;
  };
  auto count_tlv = [&](uint32_t desc_off, bool enable_tlv) -> uint32_t {
    const uint32_t code[] = {
        enc_adrp(0u, kPc, kTlvBase),
        0x91000000u | ((desc_off & 0xFFFu) << 10) | (0u << 5) | 0u,
        0xF9400008u,
        0xD63F0100u,
        0xD65F03C0u,
    };
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    if (enable_tlv) {
      uctx.tlv_vars_va = kTlvBase;
      uctx.tlv_vars_size = 0x60ULL;
    }
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    const HexStatus rc = build_arm64_ssa(arena, code, 5u, kPc, &opts, &fn);
    uctx.reset();
    CHECK(rc == HEX_OK);
    uint32_t n = 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_ICALL &&
          fn.insts[i].subop == BLR_TLV_BOOTSTRAP) {
        ++n;
      }
    }
    return n;
  };
  CHECK(count_tlv(24u, true) == 1u);
  CHECK(count_tlv(8u, true) == 0u);
  CHECK(count_tlv(24u, false) == 0u);

  // Stack-spilled TLV thunk pointer (STR x8, [sp]; LDR x9, [sp]; BLR x9).
  {
    const uint32_t code[] = {
        enc_adrp(0u, kPc, kTlvBase),
        0x91006000u,  // add x0, x0, #24
        0xF9400008u,  // ldr x8, [x0]
        0xF90003E8u,  // str x8, [sp, #0]
        0xF94003E9u,  // ldr x9, [sp, #0]
        0xD63F0120u,  // blr x9
        0xD65F03C0u,  // ret
    };
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    uctx.tlv_vars_va = kTlvBase;
    uctx.tlv_vars_size = 0x60ULL;
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    const HexStatus rc = build_arm64_ssa(arena, code, 7u, kPc, &opts, &fn);
    uctx.reset();
    CHECK(rc == HEX_OK);
    uint32_t n = 0u;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_ICALL &&
          fn.insts[i].subop == BLR_TLV_BOOTSTRAP) {
        ++n;
      }
    }
    CHECK(n == 1u);

    // #10312: moving STR after LDR leaves X9 unrelated to the descriptor.
    uint32_t late_store[7];
    std::memcpy(late_store, code, sizeof(code));
    late_store[3] = code[4];
    late_store[4] = code[3];
    uctx.tlv_vars_va = kTlvBase;
    uctx.tlv_vars_size = 0x60ULL;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction late{};
    CHECK(build_arm64_ssa(arena, late_store, 7u, kPc, &opts, &late) == HEX_OK);
    CHECK(late.num_call_snaps == 1);
    CHECK(late.insts[late.call_snaps[0].call_inst].subop != BLR_TLV_BOOTSTRAP);
    uctx.reset();
  }
}

static void test_outlined_reg_shuffle_tail_thunk() {
  constexpr uint64_t kFnBase    = 0x200000000ULL;
  constexpr uint64_t kThunkBase = 0x200001000ULL;
  constexpr uint64_t kFinalTgt  = 0x200002000ULL;
  static uint8_t arena_buf[512 * 1024];

  auto enc_bl = [](uint64_t pc, uint64_t tgt) -> uint32_t {
    const int64_t delta = (static_cast<int64_t>(tgt) - static_cast<int64_t>(pc)) >> 2;
    return 0x94000000u | (static_cast<uint32_t>(delta) & 0x03FFFFFFu);
  };
  auto enc_b = [](uint64_t pc, uint64_t tgt) -> uint32_t {
    const int64_t delta = (static_cast<int64_t>(tgt) - static_cast<int64_t>(pc)) >> 2;
    return 0x14000000u | (static_cast<uint32_t>(delta) & 0x03FFFFFFu);
  };
  const uint32_t caller[] = {
      enc_bl(kFnBase, kThunkBase),
      0xD65F03C0u,  // ret
  };
  const uint32_t thunk[] = {
      0x1E604100u,  // fmov d0, d8
      0x1E604121u,  // fmov d1, d9
      0x1E604142u,  // fmov d2, d10
      0x1E604163u,  // fmov d3, d11
      enc_b(kThunkBase + 16ULL, kFinalTgt),
  };
  const Arm64CodeRegion reg{kThunkBase, thunk, 5u};

  auto run_case = [&](bool has_proto, bool disable_shuf, uint8_t flags = 0u) -> uint64_t {
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    if (has_proto) {
      const uint8_t kinds[4] = {1u, 1u, 1u, 1u};
      uctx.add_call_proto(kFinalTgt, 4u, 1u, flags, kinds, 4u);
    }
    uctx.disable_outlined_reg_shuffle = disable_shuf;
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    opts.callee_code_regions = &reg;
    opts.callee_code_count = 1u;
    const HexStatus rc = build_arm64_ssa(arena, caller, 2u, kFnBase, &opts, &fn);
    uctx.reset();
    CHECK(rc == HEX_OK);
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_CALL) {
        if (fn.insts[i].imm == kFinalTgt) {
          CHECK(fn.num_call_snaps == 1 && fn.call_snaps[0].call_inst == i);
          for (unsigned v = 0; v < 4; ++v) {
            const auto& mov = fn.insts[fn.call_snaps[0].vec[v]];
            CHECK(mov.op == OP_FP_MOV && mov.width == 64 && mov.src0 < fn.num_insts);
            CHECK(fn.insts[mov.src0].op == OP_CALLEE_SAVED && fn.insts[mov.src0].imm == v + 8);
          }
        }
        return fn.insts[i].imm;
      }
    }
    return 0ULL;
  };
  CHECK(run_case(true, false) == kFinalTgt);
  CHECK(run_case(false, false) == kThunkBase);
  CHECK(run_case(true, true) == kThunkBase);
  // REG-MACHO-DISPOSE-VENEER: another call may install an inferred
  // verified import (flags 2|4). That alone must not authorize collapsing
  // a different register-changing thunk. Explicit typed control above.
  CHECK(run_case(true, false, 2u) == kThunkBase);
  CHECK(run_case(true, false, 6u) == kThunkBase);
  // #10312: MOV W0,W0 truncates the incoming X0 for both BL and B.
  for (bool tail : {false, true}) {
    const uint32_t thunk_w[] = {0x2a0003e0u, enc_b(kThunkBase + 4, kFinalTgt)};
    const Arm64CodeRegion w_region{kThunkBase, thunk_w, 2u};
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    const uint8_t kind = 1u;
    CHECK(uctx.add_call_proto(kFinalTgt, 1, 1, 0, &kind, 1) == HEX_OK);
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    opts.callee_code_regions = &w_region;
    opts.callee_code_count = 1u;
    const uint32_t jump = enc_b(kFnBase, kThunkBase);
    CHECK(build_arm64_ssa(arena, tail ? &jump : caller, tail ? 1 : 2, kFnBase, &opts, &fn) == HEX_OK);
    CHECK(fn.num_call_snaps == 1);
    const auto& snap = fn.call_snaps[0];
    CHECK(fn.insts[snap.call_inst].imm == kFinalTgt && fn.insts[snap.call_inst].src0 == snap.gp[0]);
    const auto& value = fn.insts[snap.gp[0]];
    CHECK(value.op == OP_ZEXT && value.imm == 32 && value.width == 64);
    uctx.reset();
  }
}

static void test_round1_hardening_negative_controls() {
  static uint8_t arena_buf[512u * 1024u];
  // 1) Outlined reg-shuffle: verify pending_snap->vec[0] updates to d8 (not stale d0),
  //    and Recompile mode (check_executable_return_abi = true) never rewrites the thunk.
  {
    constexpr uint64_t kFnBase = 0x100020000ULL;
    constexpr uint64_t kThunkBase = 0x100020100ULL;
    constexpr uint64_t kFinalTgt = 0x100020200ULL;
    // caller: bl kThunkBase; ret
    const uint32_t caller[2] = {
        0x94000000u | ((static_cast<uint32_t>((kThunkBase - kFnBase) >> 2u)) & 0x03FFFFFFu),
        0xD65F03C0u,
    };
    // thunk: fmov d0, d8; b kFinalTgt
    const uint32_t thunk[2] = {
        0x1E604100u,
        0x14000000u | ((static_cast<uint32_t>((kFinalTgt - (kThunkBase + 4ULL)) >> 2u)) & 0x03FFFFFFu),
    };
    const Arm64CodeRegion reg{kThunkBase, thunk, 2u};
    auto& uctx = hex::decompiler::get_user_decompile_context();

    // Display mode: call target rewritten to kFinalTgt AND snapshot vec[0] == entry param d8.
    uctx.reset();
    const uint8_t kinds[1] = {3u};
    uctx.add_call_proto(kFinalTgt, 1u, 1u, 0u, kinds, 1u);
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    opts.callee_code_regions = &reg;
    opts.callee_code_count = 1u;
    CHECK(build_arm64_ssa(arena, caller, 2u, kFnBase, &opts, &fn) == HEX_OK);
    CHECK(fn.num_call_snaps >= 1u);
    const uint32_t snap_v0 = fn.call_snaps[0].vec[0];
    CHECK(snap_v0 != kNoVal && snap_v0 < fn.num_insts);
    CHECK(fn.insts[snap_v0].op == OP_FP_MOV && fn.insts[snap_v0].width == 64u);
    const auto src = fn.insts[snap_v0].src0;
    CHECK(src < fn.num_insts && fn.insts[src].op == OP_CALLEE_SAVED &&
          fn.insts[src].reg_class == REG_CLASS_VEC && fn.insts[src].imm == 8ULL);

    // Recompile mode: thunk must NOT be rewritten.
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn_recomp{};
    opts.check_executable_return_abi = true;
    CHECK(build_arm64_ssa(arena, caller, 2u, kFnBase, &opts, &fn_recomp) == HEX_OK);
    uint64_t call_imm = 0ULL;
    for (uint32_t i = 0u; i < fn_recomp.num_insts; ++i) {
      if (!fn_recomp.insts[i].dead && fn_recomp.insts[i].op == OP_CALL) {
        call_imm = fn_recomp.insts[i].imm;
        break;
      }
    }
    CHECK(call_imm == kThunkBase);
    uctx.reset();
  }

  // 2) Swift VWT mem_token relaxation negative controls:
  //    (a) intervening unknown-base STR x9, [x10] rejects BLR_SWIFT_VWT.
  //    (b) intervening BL rejects BLR_SWIFT_VWT.
  {
    constexpr uint64_t kBase = 0x100021000ULL;
    // LDUR x8, [x1, #-8]; STR x9, [x10]; LDR x9, [x8, #0x08]; BLR x9; RET
    const uint32_t words_store[5] = {
        0xF85F8028u,  // ldur x8, [x1, #-8]
        0xF9000149u,  // str  x9, [x10]
        0xF9400509u,  // ldr  x9, [x8, #8] (destroy, argc=2, self=x1)
        0xD63F0120u,  // blr  x9
        0xD65F03C0u,  // ret
    };
    // LDUR x8, [x1, #-8]; BL +0x100; LDR x9, [x8, #0x08]; BLR x9; RET
    const uint32_t words_call[5] = {
        0xF85F8028u,  // ldur x8, [x1, #-8]
        0x94000040u,  // bl   +0x100
        0xF9400509u,  // ldr  x9, [x8, #8]
        0xD63F0120u,  // blr  x9
        0xD65F03C0u,  // ret
    };
    auto has_vwt = [&](const uint32_t* w, uint32_t n) -> bool {
      hex::Arena arena;
      arena.init_fixed(arena_buf, sizeof(arena_buf));
      SsaFunction fn{};
      SsaBuildOptions opts{};
      opts.darwin_abi = true;
      opts.run_optimize = false;
      CHECK(build_arm64_ssa(arena, w, n, kBase, &opts, &fn) == HEX_OK);
      for (uint32_t i = 0u; i < fn.num_insts; ++i) {
        if (!fn.insts[i].dead && fn.insts[i].op == OP_ICALL && fn.insts[i].subop == BLR_SWIFT_VWT) {
          return true;
        }
      }
      return false;
    };
    CHECK(!has_vwt(words_store, 5u));
    CHECK(!has_vwt(words_call, 5u));
  }

  // 3) Darwin TLV stack-spill negative controls + Recompile mode isolation:
  //    (a) partial overlapping 4-byte STR w9, [sp, #0x10] rejects BLR_TLV_BOOTSTRAP.
  //    (b) Recompile mode rejects BLR_TLV_BOOTSTRAP and BLR_CHKSTK_DARWIN.
  {
    constexpr uint64_t kBase = 0x100022000ULL;
    constexpr uint64_t kTlvVa = 0x100023000ULL;
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    uctx.tlv_vars_va = kTlvVa;
    uctx.tlv_vars_size = 48ULL;
    // adrp x0, +0x1000 (0x100023000); ldr x8, [x0]; str x8, [sp, #0x10];
    // str w9, [sp, #0x10]; ldr x8, [sp, #0x10]; blr x8; ret
    const uint32_t words_partial[7] = {
        0xB0000000u,  // adrp x0, +0x1000 (immhi=0, immlo=1 -> +0x1000)
        0xF9400008u,  // ldr x8, [x0]
        0xF9000BE8u,  // str x8, [sp, #0x10]
        0xB90013E9u,  // str w9, [sp, #0x10] (partial 4-byte clobber!)
        0xF9400BE8u,  // ldr x8, [sp, #0x10]
        0xD63F0100u,  // blr x8
        0xD65F03C0u,  // ret
    };
    hex::Arena arena;
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    opts.darwin_abi = true;
    opts.run_optimize = false;
    CHECK(build_arm64_ssa(arena, words_partial, 7u, kBase, &opts, &fn) == HEX_OK);
    bool found_tlv = false;
    for (uint32_t i = 0u; i < fn.num_insts; ++i) {
      if (!fn.insts[i].dead && fn.insts[i].op == OP_ICALL && fn.insts[i].subop == BLR_TLV_BOOTSTRAP) {
        found_tlv = true;
      }
    }
    CHECK(!found_tlv);

    // Recompile mode must NOT emit BLR_TLV_BOOTSTRAP even on a direct TLV call.
    const uint32_t words_direct[4] = {
        0xB0000000u,  // adrp x0, +0x1000
        0xF9400008u,  // ldr x8, [x0]
        0xD63F0100u,  // blr x8
        0xD65F03C0u,  // ret
    };
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn_rec{};
    opts.check_executable_return_abi = true;
    CHECK(build_arm64_ssa(arena, words_direct, 4u, kBase, &opts, &fn_rec) == HEX_OK);
    bool found_tlv_rec = false;
    for (uint32_t i = 0u; i < fn_rec.num_insts; ++i) {
      if (!fn_rec.insts[i].dead && fn_rec.insts[i].op == OP_ICALL &&
          fn_rec.insts[i].subop == BLR_TLV_BOOTSTRAP) {
        found_tlv_rec = true;
      }
    }
    CHECK(!found_tlv_rec);

    // Recompile mode must also NOT emit BLR_CHKSTK_DARWIN even when chkstk_blr_pcs matches.
    const uint64_t chk_pc = kBase + 4ULL;
    uctx.chkstk_blr_pcs = &chk_pc;
    uctx.chkstk_blr_count = 1u;
    const uint32_t words_chkstk[3] = {
        0xD2800209u,  // mov x9, #16
        0xD63F0100u,  // blr x8 (at chk_pc)
        0xD65F03C0u,  // ret
    };
    arena.init_fixed(arena_buf, sizeof(arena_buf));
    SsaFunction fn_chk_rec{};
    opts.check_executable_return_abi = true;
    CHECK(build_arm64_ssa(arena, words_chkstk, 3u, kBase, &opts, &fn_chk_rec) == HEX_OK);
    bool found_chkstk_rec = false;
    for (uint32_t i = 0u; i < fn_chk_rec.num_insts; ++i) {
      if (!fn_chk_rec.insts[i].dead && fn_chk_rec.insts[i].op == OP_ICALL &&
          fn_chk_rec.insts[i].subop == BLR_CHKSTK_DARWIN) {
        found_chkstk_rec = true;
      }
    }
    CHECK(!found_chkstk_rec);
    // #10312: both special BLRs replace the caller's X30.
    opts.check_executable_return_abi = false;
    for (bool tlv : {false, true}) {
      const uint32_t code[] = {0xb0000000u, 0xf9400008u, 0xd63f0100u, 0xaa1e03e0u, 0xd65f03c0u};
      const uint64_t pc = kBase + 8u;
      uctx.chkstk_blr_pcs = &pc;
      uctx.chkstk_blr_count = tlv ? 0 : 1;
      arena.init_fixed(arena_buf, sizeof(arena_buf));
      SsaFunction f{};
      CHECK(build_arm64_ssa(arena, code, 5, kBase, &opts, &f) == HEX_OK);
      CHECK(f.num_call_snaps == 1);
      CHECK(f.insts[f.call_snaps[0].call_inst].subop == (tlv ? BLR_TLV_BOOTSTRAP : BLR_CHKSTK_DARWIN));
      bool observed = false;
      for (uint32_t i = 0; i < f.num_insts; ++i) {
        const auto& v = f.insts[i];
        if (v.op == OP_COPY && v.pc == pc + 4 && v.src0 < f.num_insts)
          observed = f.insts[v.src0].op == OP_CONST && f.insts[v.src0].imm == pc + 4;
      }
      CHECK(observed);
    }
    uctx.reset();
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
  test_run_got_only_fallback();
  test_hoisted_chained_jump_table();
  test_swift_vwt_blr();
  test_outlined_epilogues_and_trampolines();
  test_tlv_bootstrap_blr();
  test_outlined_reg_shuffle_tail_thunk();
  test_round1_hardening_negative_controls();
  std::printf("[PASS] test_ir_indirect_call_native (%u checks)\n", g_checks);
  return 0;
}
