// Regression IDs REG-FRAME-DISPLAY-LAYOUT and
// REG-FRAME-DISPLAY-ENTRY-SAVES: a frame whose address escapes was printed as
// raw stack_frame byte arithmetic, and each prologue save made its register an
// invented parameter. The web bridge rejects such a signature.
#undef NDEBUG
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_frame_display.hpp"

using namespace hex::decompiler::ir;

namespace {

alignas(16) uint8_t g_out[2 * 1024 * 1024];
alignas(16) uint8_t g_scratch[8 * 1024 * 1024];

template <size_t N>
std::string run(const uint32_t (&words)[N], const char* name, IrV2OutputIntent intent, HexStatus* status = nullptr,
                uint64_t pc = 0u, uint32_t* line_at_pc = nullptr) {
  hex::Arena out_arena, scratch;
  out_arena.init_fixed(g_out, sizeof(g_out));
  scratch.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = static_cast<uint32_t>(N);
  in.base_addr = 0x1000ULL;
  in.name = name;
  in.name_len = static_cast<uint32_t>(std::strlen(name));
  in.output_intent = intent;
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(out_arena, scratch, in, &out);
  if (status) *status = st;
  else assert(st == HEX_OK);
  if (line_at_pc)
    for (uint32_t i = 0u; i < out.linemap_count; ++i)
      if (out.linemap[i].addr == pc) *line_at_pc = out.linemap[i].line_no;
  return out.text ? std::string(out.text, out.text_len) : std::string();
}

template <size_t N>
std::string display(const uint32_t (&words)[N], const char* name) {
  return run(words, name, IrV2OutputIntent::Display);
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

}  // namespace

int main() {
  {
    // REG-SPILLED-POINTER-PARAM: save x0, reload the saved address and read a word.
    const uint32_t direct[] = {0xd10043ffu, 0xf90007e0u, 0xf94007e2u, 0xb9400040u, 0x910043ffu, 0xd65f03c0u};
    const auto c = display(direct, "spilled");

    assert(has(c, "spilled(void* a1)"));
    assert(has(c, "(uint64_t)a1"));
    const auto strict = run(direct, "spilled", IrV2OutputIntent::Recompile);
    assert(has(strict, "spilled(void* a1)"));

    // LDRSW supplies a signed byte index. A second X register with
    // unknown provenance, in contrast, could be the address itself.
    const uint32_t narrow[] = {0xd10043ffu, 0xf90007e0u, 0xb90007e1u, 0xf94007e2u, 0xb98007e3u,
                               0x8b030042u, 0x39400040u, 0x910043ffu, 0xd65f03c0u};
    // A signed argument can also encode an address in the low 2 GiB.
    assert(has(display(narrow, "offset"), "offset(uint64_t a1"));
    assert(has(run(narrow, "offset", IrV2OutputIntent::Recompile), "offset(uint64_t a1"));
    // An independent zero-based induction slot does establish an index.
    const uint32_t scan[] = {0xd10043ffu, 0xf90007e0u, 0xb90007ffu, 0xf94007e2u, 0xb98007e3u,
                             0x8b030042u, 0x39400040u, 0xb94007e4u, 0x11000484u, 0xb90007e4u,
                             0x35ffff20u, 0x910043ffu, 0xd65f03c0u};
    assert(has(display(scan, "indexed"), "indexed(void* a1"));
    assert(has(run(scan, "indexed", IrV2OutputIntent::Recompile), "indexed(void* a1"));
    // A counter used only after the loop may hold the address itself.
    // The caller supplies its limit in W1 and an integer displacement in X0.
    const uint32_t after[] = {0xd10043ffu, 0xf90007e0u, 0xb90007ffu, 0xb94007e4u, 0x6b01009fu,
                              0x54000080u, 0x11000484u, 0xb90007e4u, 0x17fffffbu, 0xf94007e2u,
                              0xb98007e3u, 0x8b030042u, 0x39400040u, 0x910043ffu, 0xd65f03c0u};
    assert(has(display(after, "after"), "after(uint64_t a1"));
    assert(has(run(after, "after", IrV2OutputIntent::Recompile), "after(uint64_t a1"));
    const uint32_t ambiguous[] = {0xd10043ffu, 0xf90007e0u, 0xf94007e2u, 0x8b010042u,
                                  0x39400040u, 0x910043ffu, 0xd65f03c0u};
    assert(has(display(ambiguous, "either"), "either(uint64_t a1"));
    // LDR W3,[X1] may supply a low-address pointer and X0 its offset.
    const uint32_t low[] = {0xd10043ffu, 0xf90007e0u, 0xf94007e2u, 0xb9400023u,
                            0x8b030042u, 0x39400040u, 0x910043ffu, 0xd65f03c0u};
    assert(has(display(low, "low"), "low(uint64_t a1"));
    assert(has(run(low, "low", IrV2OutputIntent::Recompile), "low(uint64_t a1"));
    const uint32_t partial[] = {0xd10043ffu, 0xf90007e0u, 0xb9000fe1u, 0xf94007e2u,
                                0xb9400040u, 0x910043ffu, 0xd65f03c0u};
    assert(has(display(partial, "overlap"), "overlap(uint64_t a1"));
    const uint32_t scalar[] = {0xd10043ffu, 0xf90007e0u, 0xf94007e2u, 0x91000440u,
                               0x910043ffu, 0xd65f03c0u};
    assert(has(display(scalar, "number"), "number(uint64_t a1"));
  }
  // Two halves of an 8-byte slot. The escaped address must name the slot, and
  // the upper half must stay at +4 instead of becoming a second variable.
  const uint32_t overlap[] = {
      0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0xaa0003f3u, 0xf90007e1u, 0xb9000fe2u, 0x910023e0u,
      0x94000040u, 0xf94007e1u, 0xb9400fe2u, 0x8b224020u, 0xf9000260u, 0xa9437bfdu, 0xa9424ff4u,
      0x910103ffu, 0xd65f03c0u};
  {
    const std::string c = display(overlap, "t_overlap");
    assert(has(c, "t_overlap(uint64_t* a1, uint64_t a2, uint64_t a3)\n{"));
    assert(has(c, "struct stack_frame {\n        uint8_t gap_40[8];\n        uint64_t local_38;\n"
                  "        uint8_t gap_30[16];\n        uint64_t saved_regs[4];\n    } frame;"));
    assert(has(c, "__hex_save_entry_registers(frame.saved_regs, \"x20 x19 x29 x30\");"));
    assert(has(c, "frame.local_38 = a2;"));
    assert(has(c, "*(uint32_t*)((uint8_t*)&frame.local_38 + 4) = a3;"));
    assert(has(c, "(&frame.local_38"));
    assert(lacks(c, "stack_frame + "));
    assert(lacks(c, "in_x19"));
    // REG-FRAME-DISPLAY-SAVE-LINES: both STPs lead to the one save line.
    uint32_t first = 0u, second = 0u;
    run(overlap, "t_overlap", IrV2OutputIntent::Display, nullptr, 0x1004u, &first);
    run(overlap, "t_overlap", IrV2OutputIntent::Display, nullptr, 0x1008u, &second);
    assert(first != 0u && first == second);
    // Recompile C keeps its byte array and its explicit rejection rules.
    HexStatus st = HEX_OK;
    const std::string r = run(overlap, "t_overlap", IrV2OutputIntent::Recompile, &st);
    assert(lacks(r, "struct stack_frame") && lacks(r, "__hex_save_entry_registers"));
    // The new names never capture an existing identifier.
    assert(lacks(display(overlap, "frame"), "struct stack_frame"));
  }

  // REG-FRAME-CROSSING-WORDS: two 64-bit stores seven bytes apart,
  // followed by a call with their base. The second store crosses the
  // first slot's boundary. An adjacent independent word stays separate.
  {
    const uint32_t crossing[] = {
        0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0xaa0003f3u, 0xf90007e1u, 0xf800f3e2u,
        0xf9000fe3u, 0x910023e0u, 0x94000040u, 0xf94007e1u, 0xf9000261u, 0xa9437bfdu,
        0xa9424ff4u, 0x910103ffu, 0xd65f03c0u};
    const std::string c = display(crossing, "crossing");
    assert(has(c, "uint8_t local_38[15];"));
    assert(has(c, "uint8_t gap_29[1];"));
    assert(has(c, "uint64_t local_28;"));
    assert(has(c, "*(uint64_t*)frame.local_38 = a2;"));
    assert(has(c, "*(uint64_t*)(frame.local_38 + 7) = a3;"));
    assert(has(c, "frame.local_28 = a4;"));
    assert(has(c, "(frame.local_38"));
    assert(lacks(c, "&frame.local_38"));
  }

  // X20 is also read as data: it is an implicit input and stays a parameter.
  const uint32_t data[] = {
      0xd100c3ffu, 0xa9014ff4u, 0xa9027bfdu, 0xaa0003f3u, 0xf9000274u, 0x910023e0u, 0x94000040u,
      0xf94007e0u, 0xa9427bfdu, 0xa9414ff4u, 0x9100c3ffu, 0xd65f03c0u};
  {
    const std::string c = display(data, "t_data");
    assert(has(c, "uint64_t in_x20)\n{"));
    assert(has(c, "*a1 = in_x20;"));
    assert(has(c, "__hex_save_entry_registers(frame.saved_regs, \"x20 x19 x29 x30\");"));
  }

  // Negative control: a callee that has a frame address runs before X20/X19
  // are saved. The saves must stay after that call and must stay visible.
  const uint32_t late[] = {
      0xd10103ffu, 0xa9037bfdu, 0x910023e0u, 0x94000040u, 0xa9024ff4u, 0xaa0003f3u, 0x94000040u,
      0x8b130000u, 0xa9424ff4u, 0xa9437bfdu, 0x910103ffu, 0xd65f03c0u};
  {
    const std::string c = display(late, "t_late");
    assert(lacks(c, "__hex_save_entry_registers"));
    const size_t call = c.find("= sub_110C(");
    const size_t save = c.find("frame.local_20 = in_x20;");
    assert(call != std::string::npos && save != std::string::npos && call < save);
    assert(has(c, "frame.local_18 = in_x19;"));
    assert(has(c, "in_x19 = __hex_entry_register(19);"));
    assert(has(c, "t_late(uint64_t a1, uint64_t a2, uint64_t a3)\n{"));
  }

  // B6-002: a repeated register is two distinct stores, never duplicate
  // members of the frame structure.
  {
    hex::Arena ast, scratch;
    ast.init_fixed(g_out, sizeof(g_out));
    scratch.init_fixed(g_scratch, sizeof(g_scratch));
    CAstBuilder b(&ast);
    const CType word = CType::u(64u), ptr = CType::ptr_to(CType::u(8u));
    CDecl local = b.make_decl("stack_frame[32]", CType::custom("uint8_t"));
    CDecl param = b.make_decl("in_x19", word);
    CStmt* saves[2]{};
    for (unsigned i = 0; i < 2; ++i) {
      CExpr* slot = b.make_binary(CBIN_ADD, b.make_var("stack_frame", ptr), b.make_const_int(8u * (i + 1u)), ptr);
      saves[i] = b.make_assign(b.make_deref(b.make_cast(CType::ptr_to(word), slot), word), b.make_var("in_x19", word));
    }
    CFuncAst fn{};
    fn.name = "two_saves";
    fn.ret_type = CType::void_t();
    fn.locals = &local;
    fn.local_count = 1u;
    fn.params = &param;
    fn.param_count = 1u;
    fn.body = b.make_block(saves, 2u);
    name_frame_objects(ast, scratch, &fn, 32u);
    const auto printed = print_c_function(ast, fn);
    assert(printed.ok && !printed.truncated);
    assert(lacks(printed.text, "saved_x19"));
    assert(has(printed.text, "frame.local_18 = in_x19;"));
    assert(has(printed.text, "frame.local_10 = in_x19;"));
  }

  // D8/D9 are callee-saved as well.
  const uint32_t fp[] = {
      0xd10103ffu, 0x6d0123e9u, 0xa9024ff4u, 0xa9037bfdu, 0x1e604008u, 0xaa0003f3u, 0x910023e0u,
      0x94000040u, 0xfd000268u, 0xf94007e0u, 0xa9437bfdu, 0xa9424ff4u, 0x6d4123e9u, 0x910103ffu,
      0xd65f03c0u};
  {
    const std::string c = display(fp, "t_fp");
    assert(has(c, "__hex_save_entry_registers(frame.saved_regs, \"d9 d8 x20 x19 x29 x30\");"));
    assert(lacks(c, "in_v8"));
    assert(lacks(c, "in_v9"));
  }

  // REG-FRAME-DISPLAY-ONE-ARENA: with one arena for both roles the names would
  // be released on return, so the AST must stay as it is.
  for (const bool shared : {false, true}) {
    hex::Arena ast, scratch;
    ast.init_fixed(g_out, sizeof(g_out));
    scratch.init_fixed(g_scratch, sizeof(g_scratch));
    CAstBuilder b(&ast);
    const CType u64 = CType::u(64u);
    CDecl local = b.make_decl("stack_frame[32]", CType::custom("uint8_t"));
    CExpr* slot = b.make_binary(CBIN_ADD, b.make_var("stack_frame", CType::ptr_to(CType::u(8u))),
                                b.make_const_int(8u), CType::ptr_to(CType::u(8u)));
    CStmt* ret = b.make_return(b.make_deref(b.make_cast(CType::ptr_to(u64), slot), u64));
    CFuncAst fn{};
    fn.locals = &local;
    fn.local_count = 1u;
    fn.body = b.make_block(&ret, 1u);
    name_frame_objects(ast, shared ? ast : scratch, &fn, 32u);
    assert((fn.locals[0].name == kFrameObject) == !shared);
  }

  std::puts("PASS: frame display");
  return 0;
}
