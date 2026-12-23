// REG-DISPLAY-FOLD: single-use definitions move into their use in Display
// output, and only when no value and no order of effects can change.
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_c_display_fold.hpp"

using namespace hex::decompiler::ir;

namespace {

unsigned checks = 0u;
void check(bool ok, int line, const char* what, const std::string& text) {
  ++checks;
  if (ok) return;
  std::fprintf(stderr, "line %d: %s\n%s\n", line, what, text.c_str());
  std::exit(1);
}
#define HAS(text, part) check((text).find(part) != std::string::npos, __LINE__, "missing: " part, text)
#define LACKS(text, part) check((text).find(part) == std::string::npos, __LINE__, "unexpected: " part, text)

alignas(64) uint8_t scratch_mem[16u << 20u];
alignas(64) uint8_t out_mem[8u << 20u];

std::string decompile(const std::vector<uint32_t>& words, IrV2OutputIntent intent) {
  hex::Arena scratch, out;
  scratch.init_fixed(scratch_mem, sizeof(scratch_mem));
  out.init_fixed(out_mem, sizeof(out_mem));
  IrV2Inputs in{};
  in.words = words.data();
  in.word_count = static_cast<uint32_t>(words.size());
  in.base_addr = 0x100000ull;
  in.name = "f";
  in.name_len = 1u;
  in.output_intent = intent;
  IrV2Result r{};
  if (decompile_arm64_ir_v2(out, scratch, in, &r) != HEX_OK) return "FAILED";
  return std::string(r.text, r.text_len);
}

void test_virtual_call_is_one_statement() {
  // Corpus v1 #1103: two virtual calls, then a tail call. It printed
  //   v12 = *v11; v14 = (void*)(uintptr_t)*(uint64_t*)(...); ((F)v14)(v11);
  // and a bare `{ sub(a1); return; }` block.
  const std::vector<uint32_t> words = {
      0xa9be4ff4u, 0xa9017bfdu, 0x910043fdu, 0xaa0003f3u, 0xb0017528u, 0x913a4108u, 0xf9000008u,
      0x91002008u, 0xf9401000u, 0xeb08001fu, 0x54000080u, 0xb40000e0u, 0x52800508u, 0x14000002u,
      0x52800408u, 0xf9400009u, 0xf8686928u, 0xd63f0100u, 0xaa1303e0u, 0xa9417bfdu, 0xa8c24ff4u,
      0x1480a91cu};
  const std::string t = decompile(words, IrV2OutputIntent::Display);
  LACKS(t, "v14");
  LACKS(t, "v12");
  LACKS(t, "\n    {\n");
  LACKS(t, "return;");
  HAS(t, "((uint64_t (*)(uint64_t*))*(uint64_t*)(*v11 + ");
  // Recompile text keeps the definitions that its machinery refers to.
  HAS(decompile(words, IrV2OutputIntent::Recompile), "v14");
}

void test_machine_order() {
  // LDR X8,[X0]; STR XZR,[X1]; MOV X0,X8; RET returns the value before the
  // store, also for X0 == X1.
  std::string t = decompile({0xf9400008u, 0xf900003fu, 0xaa0803e0u, 0xd65f03c0u}, IrV2OutputIntent::Display);
  LACKS(t, "return *");
  // X19 = *p; X0 = g(q); f(X19, X0): g may write *p.
  t = decompile({0xa9be7bfdu, 0x910003fdu, 0xf9000bf3u, 0xf9400013u, 0xaa0103e0u, 0x94000040u, 0xaa0003e1u,
                 0xaa1303e0u, 0x94000080u, 0xf9400bf3u, 0xa8c27bfdu, 0xd65f03c0u}, IrV2OutputIntent::Display);
  LACKS(t, "(*");
  HAS(t, " = *");
  // X0 = h(p); X0 += *p: C may evaluate the load of `h(p) + *p` first.
  t = decompile({0xa9be7bfdu, 0x910003fdu, 0xf9000bf3u, 0xaa0003f3u, 0x94000040u, 0xf9400268u, 0x8b080000u,
                 0xf9400bf3u, 0xa8c27bfdu, 0xd65f03c0u}, IrV2OutputIntent::Display);
  HAS(t, " = sub_");
}

// Builds `void f(uint64_t* p, uint64_t x)` over locals v0..v7 by hand.
struct Ast {
  hex::Arena arena;
  CAstBuilder b;
  IrVarNameEntry vars[8]{};
  IrInst insts[8]{};
  IrNameTable names{};
  CDecl params[2];
  CDecl locals[8];
  std::vector<CStmt*> body;
  CType ret = CType::void_t();
  const CType u64 = CType::u(64u);

  Ast() {
    arena.init_fixed(scratch_mem, sizeof(scratch_mem));
    b.init(&arena);
    params[0] = b.make_decl("p", CType::ptr_to(u64), nullptr, {}, 0, 0, true);
    params[1] = b.make_decl("x", u64, nullptr, {}, 0, 0, true);
    for (uint32_t i = 0u; i < 8u; ++i) {
      char n[3] = {'v', static_cast<char>('0' + i), 0};
      locals[i] = b.make_decl(n, u64);
      vars[i].inst_idx = i;
      vars[i].kind = IR_VAR_LOCAL;
      vars[i].final_name_len = 2u;
      std::memcpy(vars[i].final_name, n, 3u);
      insts[i].op = OP_MEM_LOAD;
    }
    names.vars = vars;
    names.var_count = 8u;
  }
  CExpr* v(int i) { const char n[3] = {'v', static_cast<char>('0' + i), 0}; return b.make_var(n, locals[i].type); }
  CExpr* p() { return b.make_var("p", CType::ptr_to(u64)); }
  CExpr* x() { return b.make_var("x", u64); }
  CExpr* load() { return b.make_deref(p(), u64); }
  CExpr* call(const char* n, std::vector<CExpr*> a) {
    return b.make_call(n, a.data(), static_cast<uint32_t>(a.size()), u64);
  }
  CStmt* set(CExpr* l, CExpr* r, uint64_t pc = 0u) { return b.make_assign(l, r, CASSIGN_EQ, pc, 0u); }
  void add(CStmt* s) { body.push_back(s); }
  std::string text(uint32_t* lines_at_pc = nullptr, uint64_t pc = 0u) {
    CFuncAst f{};
    f.name = "f";
    f.ret_type = ret;
    f.params = params;
    f.param_count = 2u;
    f.locals = locals;
    f.local_count = 8u;
    f.body = b.make_block(body.data(), static_cast<uint32_t>(body.size()));
    DisplayFolder(f, b, arena).run(names, insts, 8u);
    hex::Arena out;
    out.init_fixed(out_mem, sizeof(out_mem));
    const CPrintResult r = print_c_function(out, f, CPrinterOptions{}, &arena);
    if (!r.ok) return "FAILED";
    if (lines_at_pc)
      for (uint32_t i = 0u; i < r.linemap_count; ++i)
        if (r.linemap[i].addr == pc) *lines_at_pc = r.linemap[i].line_no;
    return std::string(r.text, r.text_len);
  }
};

void test_folds() {
  {  // Chain, decl removal, line map.
    Ast a;
    a.add(a.set(a.v(0), a.load(), 0x40u));
    a.add(a.set(a.v(1), a.call("g", {a.v(0)}), 0x44u));
    a.add(a.set(a.b.make_deref(a.p(), a.u64), a.v(1), 0x48u));
    uint32_t load_line = 0u, store_line = 0u;
    const std::string t = a.text(&load_line, 0x40u);
    HAS(t, "*p = g(*p);");
    LACKS(t, "v0");
    LACKS(t, "v1");
    Ast c;
    c.add(c.set(c.v(0), c.load(), 0x40u));
    c.add(c.set(c.b.make_deref(c.p(), c.u64), c.v(0), 0x48u));
    c.text(&load_line, 0x40u);
    Ast d;
    d.add(d.set(d.v(0), d.load(), 0x40u));
    d.add(d.set(d.b.make_deref(d.p(), d.u64), d.v(0), 0x48u));
    d.text(&store_line, 0x48u);
    check(load_line && load_line == store_line, __LINE__, "folded address left the line map", t);
  }
  {  // REG-LINE-MAP-FOLDED-ELSE-IF: the first and the second `else if`.
    Ast a;
    auto arm = [&](int i, uint64_t pc, CStmt* tail) {
      CStmt* test[] = {a.set(a.v(i), a.call("g", {}), pc),
                       a.b.make_if(a.v(i), a.b.make_expr_stmt(a.call("h", {})), tail, pc + 4u)};
      return a.b.make_block(test, 2u);
    };
    a.add(a.b.make_if(a.x(), a.b.make_expr_stmt(a.call("h", {})), arm(1, 0x50u, arm(2, 0x60u, nullptr)), 0x4cu));
    uint32_t line = 0u;
    const std::string t = a.text(&line, 0x50u);
    HAS(t, "} else if (g()) {");
    LACKS(t, "v1");
    LACKS(t, "v2");
    check(line != 0u, __LINE__, "first folded else-if address", t);
    line = 0u;
    a.text(&line, 0x60u);
    check(line != 0u, __LINE__, "second folded else-if address", t);
  }
  {  // Pure values cross calls and stores.
    Ast a;
    a.add(a.set(a.v(0), a.b.make_binary(CBIN_ADD, a.x(), a.b.make_const_int(8u, a.u64), a.u64)));
    a.add(a.b.make_expr_stmt(a.call("g", {})));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
    HAS(a.text(), "h(x + 8");
  }
  {  // A narrow result keeps the truncation of the assignment.
    Ast a;
    a.locals[0].type = CType::u(8u);
    a.add(a.set(a.v(0), a.b.make_binary(CBIN_ADD, a.x(), a.b.make_const_int(1u, a.u64), CType::u(8u))));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
    HAS(a.text(), "(uint8_t)(x + ");
  }
}

void test_blocked() {
  const auto keeps = [](auto&& build, int line) {
    Ast a;
    a.add(a.set(a.v(0), a.load()));
    build(a);
    const std::string t = a.text();
    check(t.find("  v0 = *p;\n") != std::string::npos, line, "load moved", t);
  };
  // Store, call, or a write to the address between the load and its use.
  keeps([](Ast& a) {
    a.add(a.set(a.b.make_deref(a.p(), a.u64), a.x()));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
  }, __LINE__);
  keeps([](Ast& a) {
    a.add(a.b.make_expr_stmt(a.call("g", {})));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
  }, __LINE__);
  keeps([](Ast& a) {
    a.add(a.set(a.p(), a.b.make_const_int(0u, a.u64)));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
  }, __LINE__);
  // h(v0, g()): argument order is unspecified.
  keeps([](Ast& a) { a.add(a.b.make_expr_stmt(a.call("h", {a.v(0), a.call("g", {})}))); }, __LINE__);
  // Evaluated on one path only, or once per iteration.
  keeps([](Ast& a) {
    a.add(a.b.make_expr_stmt(a.call("h", {a.b.make_ternary(a.x(), a.v(0), a.x(), a.u64)})));
  }, __LINE__);
  keeps([](Ast& a) {
    CStmt* s[] = {a.b.make_expr_stmt(a.call("g", {}))};
    a.add(a.b.make_while(a.v(0), a.b.make_block(s, 1u)));
  }, __LINE__);
  // Another path joins, a second read, and an escaped address.
  keeps([](Ast& a) {
    a.add(a.b.make_label("L1"));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
  }, __LINE__);
  keeps([](Ast& a) { a.add(a.b.make_expr_stmt(a.call("h", {a.v(0), a.v(0)}))); }, __LINE__);
  keeps([](Ast& a) {
    a.add(a.b.make_expr_stmt(a.call("h", {a.b.make_addr_of(a.v(0))})));
  }, __LINE__);
  // User names and volatile accesses stay.
  keeps([](Ast& a) {
    a.vars[0].renamed_by_user = 1u;
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
  }, __LINE__);
  keeps([](Ast& a) {
    a.insts[0].mem_flags = IR_MEM_VOLATILE;
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
  }, __LINE__);
  {  // g() + *p: the load must stay after the call.
    Ast a;
    a.add(a.set(a.v(0), a.call("g", {})));
    a.add(a.set(a.b.make_deref(a.p(), a.u64), a.b.make_binary(CBIN_ADD, a.v(0), a.load(), a.u64)));
    HAS(a.text(), "v0 = g();");
  }
  {  // Swapped values: v1 = x would read the new x.
    Ast a;
    a.add(a.set(a.v(0), a.x()));
    a.add(a.set(a.x(), a.b.make_const_int(3u, a.u64)));
    a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
    HAS(a.text(), "v0 = x;");
  }
  {  // The line stays readable.
    Ast a;
    CExpr* e = a.x();
    for (int i = 0; i < 30; ++i) e = a.b.make_binary(CBIN_ADD, e, a.x(), a.u64);
    a.add(a.set(a.v(0), e));
    for (int i = 0; i < 1; ++i) a.add(a.b.make_expr_stmt(a.call("h", {a.v(0)})));
    HAS(a.text(), "h(v0);");
  }
}

void test_shared_return() {
  // independent-verify f_atomic_12: both paths print the same return nodes.
  Ast a;
  a.ret = a.u64;
  CExpr* shared = a.b.make_binary(CBIN_MUL, a.v(0), a.b.make_const_int(2u, a.u64), a.u64);
  CStmt* ret = a.b.make_return(shared);
  CStmt* then_body[] = {a.set(a.v(0), a.x()), ret};
  a.add(a.b.make_if(a.x(), a.b.make_block(then_body, 2u)));
  a.add(a.set(a.v(0), a.load()));
  a.add(ret);
  const std::string t = a.text();
  HAS(t, "return x * 2");
  HAS(t, "return *p * 2");
  LACKS(t, "v0");
}

void test_escaped_frame_member() {
  // f(sp); X19 = [sp,#8]; g(sp); return X19. `frame.local_40` decays to a
  // pointer without an `&`, and g may write the slot through it.
  const std::string t = decompile(
      {0xd10103ffu, 0xa9024ff4u, 0xa9037bfdu, 0x910003e0u, 0x94000040u, 0xf94007f3u, 0x910003e0u,
       0x94000080u, 0xaa1303e0u, 0xa9437bfdu, 0xa9424ff4u, 0x910103ffu, 0xd65f03c0u}, IrV2OutputIntent::Display);
  HAS(t, " = frame.local_40;");
  HAS(t, " = frame.local_38;");
  LACKS(t, "return frame");
}

}  // namespace

int main() {
  test_virtual_call_is_one_statement();
  test_machine_order();
  test_folds();
  test_blocked();
  test_shared_return();
  test_escaped_frame_member();
  std::printf("[PASS] test_ir_c_display_fold_native (%u checks)\n", checks);
  return 0;
}
