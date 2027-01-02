// Regression IDs REG-GLOBAL-DISPLAY-ADDRESS, REG-GLOBAL-DISPLAY-SCALE and
// REG-GLOBAL-DISPLAY-NAMED-PAGE: the address of a global was printed as an ADRP
// page plus an offset, `(uint64_t)unk_1025D0000 + 2280`, although the address
// 0x1025D08E8 is known. HEX_EMIT_FLAG_FOLD_GLOBALS prints that address.
// Proof of the arithmetic: tools/validation/cast-expr-simplify-proof.py.
#undef NDEBUG
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/elf_display_printf.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"
#include "decompiler/ir/ir_global_display.hpp"
#include "decompiler/user_context.hpp"
#include "engine_runtime.hpp"

using namespace hex::decompiler::ir;

namespace {

constexpr uint64_t kBase = 0x1025C0000ULL;

template <size_t N>
std::string engine(const uint32_t (&words)[N], uint32_t flags) {
  assert(hex_engine_decompile_arm64(words, N, kBase, "f", 1u, flags) == HEX_OK);
  return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
}

bool has(const std::string& code, const char* text) {
  const bool found = code.find(text) != std::string::npos;
  if (!found) std::fprintf(stderr, "missing: %s\n%s\n", text, code.c_str());
  return found;
}

bool lacks(const std::string& code, const char* text) {
  const bool found = code.find(text) != std::string::npos;
  if (found) std::fprintf(stderr, "unexpected: %s\n%s\n", text, code.c_str());
  return !found;
}

alignas(16) uint8_t g_ast[64 * 1024];
alignas(16) uint8_t g_out[2 * 1024 * 1024];
alignas(16) uint8_t g_scratch[8 * 1024 * 1024];

const CType kPtr = CType::ptr_to(CType::void_t());

}  // namespace

// An ELF with a checked read-only format, an actual AAPCS64 call and a
// verified import sentinel. These tests never execute foreign code.
static void check_printf_calls(uint8_t (&file)[512]) {
  using P = ElfDisplayPrintf;
  P::Format fmt{};
  assert(P::parse("%% %-.2f %03d %u %c %s", fmt) && fmt.count == 5);
  assert(fmt.args[0] == P::Arg::F64 && fmt.args[1] == P::Arg::I32 && fmt.args[2] == P::Arg::U32 &&
         fmt.args[3] == P::Arg::I32 && fmt.args[4] == P::Arg::CharPtr);
  for (auto unsupported : {"", "%", "%n", "%lld", "%hhu", "%3$g", "%#.*f", "%p", "%Lf",
                           "%d%d%d%d%d%d%d%d", "%g%g%g%g%g%g%g%g%g"}) {
    assert(!P::parse(unsupported, fmt));
  }
  assert(P::parse("traces: %%", fmt) && fmt.count == 0);
  uint32_t words[] = {
    0xa9bf7bfd, 0x910003fd, 0x1e6e1000, 0xf0ffffe0, 0x91002000,
    0x528000e1, 0x940003fa, 0xa8c17bfd, 0xd65f03c0
  }; // At 0x2000: FMOV D0,#1.0; ADRP X0,0x1000; ADD X0,X0,#8; MOV W1,#7; BL 0x3000.
  const auto run = [&](const char* format, bool strict, std::string& text, unsigned& loss,
                       const uint32_t* code, uint32_t count) {
    std::memset(file + 392, 0, 40);
    std::memcpy(file + 392, format, std::strlen(format));
    static hex::decompiler::UserDecompileContext ctx{};
    ctx.reset();
    assert(ctx.add_name(0x3000u, "printf", 6) == HEX_OK);
    assert(ctx.add_call_proto(0x3000u, 0, 9, 6, nullptr, 0) == HEX_OK);
    assert(ctx.add_name(0x3010u, "puts", 4) == HEX_OK);
    assert(ctx.add_call_proto(0x3010u, 0, 9, 6, nullptr, 0) == HEX_OK);
    hex::Arena sa, oa;
    sa.init_fixed(g_scratch, sizeof(g_scratch)); oa.init_fixed(g_out, sizeof(g_out));
    hex::decompiler::DecompSession session{};
    session.uctx = &ctx; session.scratch = &sa; session.emit = &oa;
    session.display_elf = {file, sizeof(file)};
    session.emit_flags = HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS |
                         (strict ? HEX_EMIT_FLAG_RECOMPILE_C : 0u);
    auto status = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(session, code, count, 0x2000, "demo", 4);
    text.assign(session.result.text ? session.result.text : "", session.result.text_len);
    loss = session.result.loss_flags;
    return status;
  };
  std::string code;
  unsigned loss = 0;
  for (bool strict : {false, true}) {
    assert(run("%g %d", strict, code, loss, words, 9) == HEX_OK && has(code, "1.0, 7)") && !loss);
    assert(run("%d %g", strict, code, loss, words, 9) == HEX_OK && has(code, "7, 1.0)") && !loss);
  }
  const uint32_t computes_fp[] = {
    0xa9bf7bfd, 0x910003fd, 0x1e611001, 0xf0ffffe0, 0x91002000,
    0x11001401, 0x52800542, 0x1e612800, 0x940003f8, 0xa8c17bfd, 0xd65f03c0
  }; // D1 = 3.0; W1 = W0 + 5; W2 = 42; D0 = D0 + D1; BL printf.
  for (bool strict : {false, true}) {
    assert(run("%% %g %d %%%% %d", strict, code, loss, computes_fp, 11) == HEX_OK && !loss);
    assert(has(code, " + 3.0, ") && has(code, ", 42)") && lacks(code, ", 42, "));
  }
  const uint32_t independent_effect[] = {
    0xa9bf7bfd, 0x910003fd, 0x94000402, 0x2a0003e1, 0xf0ffffe0,
    0x91002000, 0x940003fa, 0xa8c17bfd, 0xd65f03c0
  }; // BL puts; MOV W1,W0; load format; BL printf.
  assert(run("trace: marker", false, code, loss, independent_effect, 9) == HEX_OK &&
         (loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
  assert(has(code, "puts((const char*)a1)") && has(code, "variadic arguments not fully verified"));
  assert(run("trace: marker", true, code, loss, independent_effect, 9) != HEX_OK);
  uint32_t direct_tail[] = { 0x2a0003e1, 0xf0ffffe0, 0x91002000, 0x140003fd };
  // MOV W1,W0; materialize the immutable format; B to the exact import.
  assert(run("greeting: %d", false, code, loss, direct_tail, 4) == HEX_OK && !loss);
  // Its synthesized argument type is uint32_t; preserve a signed int32_t
  // argument for %d instead of relying on the two types sharing a register.
  assert(has(code, "return printf(") && has(code, ", (int32_t)a1)") &&
         lacks(code, "variadic arguments not fully verified"));
  for (const char* unrecognized : {"greeting: %lld", "greeting: %g"}) {
    assert(run(unrecognized, false, code, loss, direct_tail, 4) == HEX_OK &&
           (loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
    assert(has(code, "variadic arguments not fully verified"));
    assert(run(unrecognized, true, code, loss, direct_tail, 4) != HEX_OK);
  }
  // Leaving the variadic argument register untouched is not equivalent to
  // forwarding an observed incoming parameter.
  direct_tail[0] = 0xd503201fu;
  assert(run("greeting: %d", false, code, loss, direct_tail, 4) == HEX_OK &&
         (loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
  assert(has(code, "variadic arguments not fully verified"));
  assert(run("greeting: %d", true, code, loss, direct_tail, 4) != HEX_OK);
  // Unknown format pointer X0, only W1 explicitly prepared: X/V live-ins
  // could also be forwarded. Preserve existing values, never assert arity.
  words[2] = words[3] = words[4] = 0xd503201fu;
  assert(run("%g %d", false, code, loss, words, 9) == HEX_OK && (loss & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
  assert(has(code, "variadic arguments not fully verified"));
  assert(run("%g %d", true, code, loss, words, 9) != HEX_OK);
}

// REG-ELF-DISPLAY-STRINGS: an address used as both a direct operand
// and a load must retain its identity for the latter. In particular a
// narrow cast, a byte copy or a local named unk_1050 is not a string.
static void check_display_literals() {
  uint8_t file[512]{};
  const auto put = [&](size_t offset, uint64_t value, size_t n = 8u) {
    for (size_t i = 0; i < n; ++i) file[offset + i] = static_cast<uint8_t>(value >> (i * 8u));
  };
  put(0, 0x010102464c457fULL); put(16, 3, 2); put(18, 183, 2); put(20, 1, 4);
  put(32, 64); put(40, 128); put(52, 64, 2); put(54, 56, 2); put(56, 1, 2);
  put(58, 64, 2); put(60, 3, 2); put(62, 1, 2);
  put(64, 1, 4); put(68, 4, 4); put(72, 384); put(80, 0x1000);
  put(96, 128); put(104, 128); put(112, 128);
  put(196, 3, 4); put(216, 320); put(224, 32);
  put(256, 1, 4); put(260, 1, 4); put(264, 2); put(272, 0x1000); put(280, 384); put(288, 128);
  std::memcpy(file + 321, ".rodata", 8);
  check_printf_calls(file);
  std::memset(file + 392, 0, 40);
  std::memcpy(file + 392, "attack at dawn", 15);
  std::memcpy(file + 464, "shadowed", 9);
  hex::Arena arena;
  arena.init_fixed(g_ast, sizeof(g_ast));
  CAstBuilder b(&arena);
  auto* addr = b.make_var("unk_1008", kPtr);
  auto* ptr = b.make_cast(kPtr, addr, 0x1234u);
  auto* narrow = b.make_cast(kPtr, b.make_cast(CType::u(32), addr));
  auto* shadow = b.make_cast(kPtr, b.make_var("unk_1050", kPtr));
  auto* load = b.make_deref(b.make_cast(CType::ptr_to(CType::u(64)), addr), CType::u(64));
  CExpr* args[] = {ptr, narrow, shadow, load};
  auto* call = b.make_call("consume", args, 4);
  CFuncSig copy_sig{CType::void_t(), &kPtr, 1u};
  auto* copy = b.make_call("copy", &ptr, 1);
  copy->call_sig = &copy_sig;
  auto* temp = b.make_assign(b.make_var("v1", kPtr), b.make_cast(kPtr, ptr));
  auto* bytes = b.make_call("memcpy", &ptr, 1);
  auto* vector = b.make_call("__hex_a64_load_q", &ptr, 1);
  auto* select = b.make_ternary(b.make_var("ok", CType::u(32)), addr, ptr);
  auto* puts_call = b.make_call("puts", &select, 1);
  auto cstr = CType::custom("char", 8u, 1u);
  cstr.is_const = 1u;
  CFuncSig puts_sig{CType::i(32), &cstr, 1u};
  puts_call->call_sig = &puts_sig;
  auto* remember = b.make_call("remember_address", &ptr, 1);
  remember->call_sig = &puts_sig;
  CStmt* body[] = {b.make_expr_stmt(remember), b.make_expr_stmt(call), b.make_expr_stmt(copy), temp, b.make_expr_stmt(bytes),
                   b.make_expr_stmt(vector), b.make_expr_stmt(puts_call)};
  CDecl local = b.make_decl("unk_1050", kPtr);
  CFuncAst fn{};
  fn.body = b.make_block(body, 7);
  fn.locals = &local;
  fn.local_count = 1u;
  display_elf_strings(arena, &fn, nullptr, 0, nullptr, {file, sizeof(file)});
  assert(call->args[0]->kind == CEXPR_CAST && call->args[0]->lhs == addr);
  assert(call->args[0]->text == "\"attack at dawn\"");
  assert(remember->args[0]->kind == CEXPR_CAST && remember->args[0]->lhs == addr);
  assert(call->args[0]->source_addr == 0x1234u);
  assert(call->args[1] == narrow && call->args[2] == shadow);
  assert(call->args[3] == load && load->lhs->lhs == addr && load->text == "\"attack at dawn\"");
  assert(copy->args[0]->kind == CEXPR_CAST && copy->args[0]->lhs == addr && ptr->text.empty());
  assert(bytes->args[0] == ptr && vector->args[0] == ptr);
  const auto* shown = puts_call->args[0];
  assert(shown != select && shown->kind == CEXPR_TERNARY && shown->lhs == select->lhs);
  assert(shown->rhs->kind == CEXPR_CONST_STR && shown->third->kind == CEXPR_CONST_STR);
  assert(select->rhs == addr && select->third == ptr);
  assert(temp->rhs->kind == CEXPR_CAST && temp->rhs->lhs == ptr && temp->rhs->text == "\"attack at dawn\"");
}

// REG-ELF-BSS-OBJECT: reduced he-022-O2. ADRP references PLT storage,
// not the local object out.1 which starts 16 bytes into the zero-fill tail.
static void check_bss_object() {
  uint8_t file[704]{};
  const auto put = [&](size_t at, uint64_t value, unsigned n = 8u) {
    for (unsigned i = 0; i < n; ++i) file[at + i] = static_cast<uint8_t>(value >> (i * 8u));
  };
  put(0, 0x010102464c457fULL); put(16, 3, 2); put(18, 183, 2); put(20, 1, 4);
  put(32, 64); put(40, 176); put(52, 64, 2); put(54, 56, 2); put(56, 2, 2);
  put(58, 64, 2); put(60, 5, 2); put(62, 1, 2);
  put(64, 1, 4); put(68, 6, 4); put(80, 0x20000);
  put(96, 0x50); put(104, 0x460); put(112, 4096);
  put(244, 3, 4); put(264, 496); put(272, 32);
  std::memcpy(file + 496, "\0.bss\0out.1\0", 12);
  put(304, 1, 4); put(308, 8, 4); put(312, 3); put(320, 0x20050); put(336, 0x410);
  put(372, 2, 4); put(392, 528); put(400, 72); put(408, 1, 4); put(424, 24);
  put(552, 6, 4); put(556, 1, 1); put(558, 2, 2); put(560, 0x20060); put(568, 1024);
  put(436, 4, 4); put(456, 600); put(464, 24); put(488, 24);
  put(600, 0x20000); put(608, 1026);
  uint32_t words[] = {0x90000108, 0x91018109, 0xb820d921, 0x91018100, 0xd65f03c0};
  const auto emit = [&](const uint32_t* code, uint32_t count) {
    hex::Arena sa, oa;
    sa.init_fixed(g_scratch, sizeof(g_scratch)); oa.init_fixed(g_out, sizeof(g_out));
    hex::decompiler::DecompSession session{};
    session.scratch = &sa; session.emit = &oa;
    session.display_elf = {file, sizeof(file)};
    session.emit_flags = HEX_EMIT_FLAG_SOLE_RENDERER;
    assert(hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(session, code, count, 0x100, "f", 1) == HEX_OK);
    return std::string(session.result.text, session.result.text_len);
  };
  const auto run = [&] { return emit(words, 5); };
  // REG-ELF-LOCAL-BSS: exact storage, never a section or page extent.
  const auto extent = [&] {
    ElfDisplayStrings elf({file, sizeof(file)});
    assert(!elf.nobits_object(0x20064, 1));
    return elf.nobits_object(0x20060, 1);
  };
  assert(extent() == 1024u);
  hex_engine_scratch_reset();
  auto* image = static_cast<uint8_t*>(hex_engine_scratch_alloc(sizeof(file)));
  auto* rows = static_cast<uint64_t*>(hex_engine_scratch_alloc(2 * sizeof(uint64_t)));
  assert(image && rows);
  std::memcpy(image, file, sizeof(file));
  rows[0] = 0x20060; rows[1] = 0x20064;
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), rows, 0) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), rows, 33) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), rows, 3) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), reinterpret_cast<uint64_t*>(image), 1) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), reinterpret_cast<uint64_t*>(image + 1), 1) == HEX_ERR_INVALID_ARG);
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), rows, 2) == HEX_OK);
  assert(rows[0] == 1024 && rows[1] == 0);
  hex_engine_scratch_reset();
  assert(hex_engine_elf_local_bss_sizes(image, sizeof(file), rows, 2) == HEX_ERR_INVALID_ARG);
  put(556, 17, 1); assert(!extent()); // global
  put(556, 33, 1); assert(!extent()); // weak
  put(556, 1, 1); put(96, 0x61); assert(!extent()); // initialized
  put(96, 0x50); put(576, 6, 4); put(580, 16, 1); put(582, 2, 2);
  put(584, 0x20064); assert(!extent()); // named, untyped external alias
  std::memset(file + 576, 0, 24);
  const auto code = run();
  assert(has(code, "(uint64_t)unk_20060 + ((uint64_t)a1 << 2)") &&
         has(code, "return (void*)(uint64_t)unk_20060;") && lacks(code, "unk_20000"));
  assert(run() == code);
  // REG-ELF-BSS-SEPARATE-SLOT (he-022): a GOT load on another page
  // must retain its own identity while the indexed store and return bind
  // to the same live object. The bridge separately verifies the relocation.
  uint32_t mixed[] = {0xf00000ea, 0xf947f54a, 0xf9400142, // adrp x10,0x1f000; ldr x10,[x10,#4072]; ldr x2,[x10]
                      0x90000108, 0x91018109, 0xb820d922, 0x91018100, 0xd65f03c0};
  const auto linked = [&] { return emit(mixed, 8); };
  const auto both = linked();
  assert(has(both, "unk_1F000 + 0xFE8") && has(both, "unk_20060") && lacks(both, "unk_20000"));
  assert(linked() == both);
  const auto reject_mixed = [&] { const auto s = linked(); assert(has(s, "unk_20000") && lacks(s, "unk_20060")); };
  mixed[0] = 0x9000010a; reject_mixed(); // Same page, independent offset.
  mixed[0] = 0xf00000ea;
  mixed[6] = 0xaa0803e0; reject_mixed(); // Bare page escape.
  mixed[6] = 0x91018100;
  put(568, 3); reject_mixed(); // Crosses the object even with the other page present.
  put(568, 1024); put(600, 0x20458); reject_mixed(); // Relocated last word.
  put(600, 0x20000);
  const auto reject = [&] { const auto s = run(); assert(has(s, "unk_20000") && lacks(s, "unk_20060")); };
  words[3] = 0xaa0803e0; reject(); // A page escape, e.g. he-008-O3.
  words[3] = 0x91018100;
  put(568, 3); reject(); // The first 4-byte store crosses the object.
  put(568, 1024); put(600, 0x20058); reject(); // Potential two-word TLS descriptor.
  put(600, 0x20000); put(120, 7, 4); put(136, 0x20060); put(160, 8); reject();
  put(120, 2, 4); put(128, 624); put(152, 64); put(624, 36); reject(); // DT_RELR
  put(624, 7); put(632, 0x8888); put(640, 8); put(648, 24); put(656, 9); put(664, 24);
  reject(); // DT_RELA outside every mapping.
  put(120, 0, 4); put(576, 6, 4); put(580, 1, 1); put(582, 2, 2); put(584, 0x20064); put(592, 8);
  reject(); // Conflicting object in the middle of the first.
}

int main() {
  check_bss_object();
  check_display_literals();
  // adrp x8, 0x1025D0000 ; ldr w0, [x8, #0x8e8] ; ret
  const uint32_t load[] = {0x90000088u, 0xb948e900u, 0xd65f03c0u};
  // Without the flag the text that the materializer parses does not change.
  const std::string plain = engine(load, HEX_EMIT_FLAG_NONE);
  assert(has(plain, "unk_1025D0000 + 0x8E8)") && has(plain, "extern unsigned char unk_1025D0000[];"));
  const std::string folded = engine(load, HEX_EMIT_FLAG_FOLD_GLOBALS);
  assert(has(folded, "*(uint32_t*)unk_1025D08E8") && has(folded, "extern unsigned char unk_1025D08E8[];"));
  assert(lacks(folded, "unk_1025D0000"));

  // Two members of one page, and a store: each access keeps its own width.
  // adrp x8 ; ldrb w9, [x8, #1] ; str x9, [x8, #16] ; ret
  const uint32_t members[] = {0x90000088u, 0x39400509u, 0xf9000909u, 0xd65f03c0u};
  const std::string two = engine(members, HEX_EMIT_FLAG_FOLD_GLOBALS);
  assert(has(two, "*(uint64_t*)unk_1025D0010 =") && has(two, "*(uint8_t*)unk_1025D0001"));

  // adrp x8 ; add x8, x8, #0x8e8 ; ldr w0, [x8, w0, sxtw #2] ; ret
  const uint32_t table[] = {0x90000088u, 0x9123a108u, 0xb860d900u, 0xd65f03c0u};
  const std::string indexed = engine(table, HEX_EMIT_FLAG_FOLD_GLOBALS);
  assert(has(indexed, "unk_1025D08E8") && lacks(indexed, "2280") && has(indexed, "*(uint32_t*)"));

  // Recompile output is the materializer's input and ignores the flag.
  assert(engine(load, HEX_EMIT_FLAG_RECOMPILE_C) ==
         engine(load, HEX_EMIT_FLAG_RECOMPILE_C | HEX_EMIT_FLAG_FOLD_GLOBALS));

  // REG-GLOBAL-DISPLAY-NAMED-PAGE: `header` starts at the page. The data at
  // +0x8e8 is not `header + 2280`; it has its own address.
  static hex::decompiler::UserDecompileContext ctx;
  assert(ctx.add_name(0x1025D0000ULL, "header", 6u) == HEX_OK);
  for (const bool fold : {false, true}) {
    hex::Arena out_arena, scratch;
    out_arena.init_fixed(g_out, sizeof(g_out));
    scratch.init_fixed(g_scratch, sizeof(g_scratch));
    IrV2Inputs in{};
    in.words = load;
    in.word_count = 3u;
    in.base_addr = kBase;
    in.name = "f";
    in.name_len = 1u;
    in.user_ctx = &ctx;
    in.fold_global_addresses = fold;
    IrV2Result out{};
    assert(decompile_arm64_ir_v2(out_arena, scratch, in, &out) == HEX_OK);
    const std::string text(out.text, out.text_len);
    assert(fold ? has(text, "*(uint32_t*)unk_1025D08E8") && lacks(text, "header") : has(text, "header"));
  }

  // REG-GLOBAL-DISPLAY-SCALE: only byte arithmetic with a non-negative constant
  // is an address, and a local that is spelled like a global is not one.
  struct Case { CType base; const char* name; CBinaryOp op; uint64_t k; const char* shown; };
  const Case cases[] = {
      {CType::u(64u), "unk_1000", CBIN_ADD, 8u, "unk_1008"},
      {CType::ptr_to(CType::u(8u)), "unk_1000", CBIN_ADD, 8u, "unk_1008"},
      {CType::ptr_to(CType::u(32u)), "unk_1000", CBIN_ADD, 8u, nullptr},
      {CType::u(64u), "unk_1000", CBIN_SUB, 32u, nullptr},
      {CType::u(64u), "unk_1000", CBIN_ADD, 0xffffffffffffffe0ULL, nullptr},
      {CType::u(64u), "unk_FFFFFFFFFFFFFFF8", CBIN_ADD, 8u, nullptr},
      {CType::u(64u), "unk_2000", CBIN_ADD, 8u, nullptr},
      {CType::u(64u), "unk_xyz", CBIN_ADD, 8u, nullptr},
  };
  for (const Case& c : cases) {
    hex::Arena arena;
    arena.init_fixed(g_ast, sizeof(g_ast));
    CAstBuilder b(&arena);
    CExpr* e = b.make_binary(c.op, b.make_cast(c.base, b.make_var(c.name, kPtr)),
                             b.make_const_int(c.k, CType::u(64u), false), c.base);
    CStmt* ret = b.make_return(e);
    CDecl local = b.make_decl("unk_2000", CType::u(64u));
    CFuncAst fn{};
    fn.locals = &local;
    fn.local_count = 1u;
    fn.body = b.make_block(&ret, 1u);
    fold_global_addresses(arena, &fn, nullptr, 0u, nullptr);
    if (!c.shown) {
      assert(e->kind == CEXPR_BINARY);
      continue;
    }
    assert(e->kind == CEXPR_CAST && e->type.equals(c.base) && e->lhs->text == hex::StringView(c.shown));
  }
  // REG-GLOBAL-DISPLAY-SHADOWED: a parameter that is spelled like the folded
  // address would be read instead of the global.
  {
    hex::Arena arena;
    arena.init_fixed(g_ast, sizeof(g_ast));
    CAstBuilder b(&arena);
    CExpr* e = b.make_binary(CBIN_ADD, b.make_cast(CType::u(64u), b.make_var("unk_1000", kPtr)),
                             b.make_const_int(8u, CType::u(64u), false), CType::u(64u));
    CStmt* ret = b.make_return(e);
    CDecl param = b.make_decl("unk_1008", CType::u(64u));
    CFuncAst fn{};
    fn.params = &param;
    fn.param_count = 1u;
    fn.body = b.make_block(&ret, 1u);
    fold_global_addresses(arena, &fn, nullptr, 0u, nullptr);
    assert(e->kind == CEXPR_BINARY);
  }
  std::puts("test_ir_global_display_native: OK");
  return 0;
}
