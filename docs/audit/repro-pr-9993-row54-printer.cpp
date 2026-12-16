#include <algorithm>
#include <cassert>
#include <cstdio>
#include <string>
#include "decompiler/ir/c_printer.hpp"

using namespace hex::decompiler::ir;
using std::string;

static hex::Arena output;
static string text(CPrintResult r) {
  assert(r.ok && !r.truncated && r.text && r.text[r.text_len] == 0);
  return string(r.text, r.text_len);
}
static void reset() {
  static unsigned char bytes[1024 * 1024];
  output.init_fixed(bytes, sizeof bytes);
}
static string expr(CExpr* e, bool elide = true) {
  reset();
  CPrinterOptions o{};
  o.elide_redundant_casts = elide;
  return text(print_c_expr(output, e, o));
}
static string stmt(CStmt* s) {
  reset();
  return text(print_c_stmt(output, s));
}
int main() {
  static unsigned char bytes[1024 * 1024];
  hex::Arena arena;
  arena.init_fixed(bytes, sizeof bytes);
  CAstBuilder b(&arena);
  auto t = CType::i(32), u = CType::u(32);
  auto a = b.make_var("a", t), z = b.make_var("z", t), i = b.make_const_int(1);
  auto comma = b.make_binary(CBIN_COMMA, a, z);
  CExpr* args[] = {b.make_cast(t, comma), a};
  auto call = b.make_call("sum", args, 2u, t);
  auto assign = b.make_assign(a, b.make_cast(t, comma), CASSIGN_EQ, 0x124, 2);
  assign->comment = "start\rend\nmore";
  auto comment = b.make_comment("first\r\nsecond", 0x120, 1);
  CDecl params[] = {b.make_decl("a", t), b.make_decl("z", t)};
  CDecl locals[11]{};
  const char* names[] = {"p", "q", "r", "s", "m", "n", "o", "y", "w", "v"};
  unsigned widths[] = {8, 16, 32, 64, 0, 16};
  for (unsigned k=0;k<10;k++) {
    CType ty{};
    if (k < 4) {
      ty.kind = CTYPE_PTR;
      ty.ptr_depth = k;
    } else {
      ty.kind = CTYPE_ARRAY;
      ty.width_bits = widths[k-4];
      ty.array_len = 8;
      if (k == 9) ty.custom_name = "word";
    }
    locals[k] = b.make_decl(hex::StringView(names[k], 1), ty);
  }
  locals[10] = b.make_decl("n1", t, b.make_cast(t, comma), "left\nright\rmore");
  CStmt* statements[] = {comment, assign, b.make_return(a, 0x128, 3)};
  CFuncAst f{};
  f.name = "sample"; f.ret_type = t;
  f.params = params; f.param_count = 2;
  f.locals = locals; f.local_count = 11;
  f.body = b.make_block(statements, 3);
  reset();
  auto r = print_c_function(output, f);
  string result = text(r);
  assert(r.linemap_count == 3);
  const char* lines[] = {"// first", "a = ", "return a;"};
  for (unsigned j=0;j<3;++j) {
    size_t p = result.find(lines[j]);
    assert(p != string::npos);
    const auto& row = r.linemap[j];
    assert(row.addr == 0x120 + 4*j && row.block_id == 1+j);
    assert(row.line_no == 1 + std::count(result.begin(),result.begin()+p,'\n'));
  }
  for (unsigned k=0;k<4;k++) {
    unsigned stars = PHASE ? std::max(1u,k) : k+1;
    assert(result.find("void" + string(stars,'*') + " " + names[k] + ";") != string::npos);
  }
  const char* types[] = {"uint8_t","uint16_t","uint32_t","uint64_t","int64_t","word"};
  for (unsigned j=0;j<6;j++) {
    string element = PHASE ? types[j] : "int64_t";
    assert(result.find("  " + element + " " + names[4+j] + "[8];") != string::npos);
  }
  assert(result.find(PHASE ? "n1 = (a, z); // left right more\n"
                           : "n1 = a, z; // left\nright\rmore\n") != string::npos);
  assert(result.find(PHASE ? "  // first\n  // second\n  a = (a, z); // start end more\n"
                           : "  // first\r\nsecond\n  a = a, z; // start\rend\nmore\n") != string::npos);
  string call_text = expr(call);
  assert(call_text == (PHASE ? "sum((a, z), a)" : "sum(a, z, a)"));
  // Conditional lvalue is a display-only AST (not an ISO C assignment).
  assert(stmt(b.make_assign(b.make_ternary(i,a,z),i)) ==
         (PHASE ? "(1 ? a : z) = 1;\n" : "1 ? a : z = 1;\n"));
  if (PHASE) {
    std::printf("#include <stdint.h>\ntypedef uint16_t word;\n%s\n",result.c_str());
    std::printf("int32_t sum(int32_t,int32_t);\nint32_t use(int32_t a,int32_t z) { return %s; }\n",
                call_text.c_str());
  }

  unsigned pos=0;
  const char* raw[] = {"-a","--a","-2","-2.0f","-2.0","1"};
  for (auto e: {b.make_unary(CUN_NEG,a), b.make_unary(CUN_PRE_DEC,a), b.make_const_int(-2),
                b.make_const_float_bits(0xc0000000u,true), b.make_const_float_bits(0xc000000000000000ull), i}) {
    string inside = raw[pos++];
    if (PHASE && inside.front() == '-') inside = "(" + inside + ")";
    assert(expr(b.make_unary(CUN_NEG,e)) == "-" + inside);
  }
  // Live drops only an identity cast by default. Width/sign changes are retained.
  for (auto ty: {t,u,CType::u(64)}) {
    auto shift = b.make_binary(CBIN_SHR,b.make_cast(ty,a),i);
    string typed = ty.width_bits == 64 ? "(uint64_t)" : ty.kind == CTYPE_UINT ? "(uint32_t)" : "(int32_t)";
    typed += "a >> 1";
    assert(expr(shift) == (ty.kind == CTYPE_INT && PHASE != 1 ? "a >> 1" : typed));
    assert(expr(shift,false) == typed);
  }

  for (unsigned x=0;x<256;x++) {
    char ch = static_cast<char>(x);
    string expected(1,ch);
    if (ch == '"' || ch == '\\') expected = "\\" + expected;
    else if (ch == '\n') expected = "\\n";
    else if (ch == '\r') expected = "\\r";
    else if (ch == '\t') expected = "\\t";
    else if (PHASE && (x < 32 || x >= 127)) {
      char tmp[5];
      std::snprintf(tmp,sizeof tmp,"\\x%02x",x);
      expected = tmp;
    }
    string literal = expr(b.make_const_str(hex::StringView(&ch,1)));
    assert(literal == "\"" + expected + "\"");
    if (PHASE) std::printf("_Static_assert(sizeof(%s) == 2,\"literal length\");\n",literal.c_str());
  }
  for (char suffix : string("0123456789abcdefABCDEFgGz")) {
    char pair[]{'\1',suffix};
    string literal = expr(b.make_const_str(hex::StringView(pair,2)));
    string expected = PHASE ? "\\x01" : "\1";
    if (PHASE == 2 && suffix!='g' && suffix!='G' && suffix!='z') expected += "\"\"";
    assert(literal == "\"" + expected + suffix + "\"");
    if (PHASE == 2) std::printf("_Static_assert(sizeof(%s) == 3,\"adjacent digit\");\n",literal.c_str());
  }

  int64_t values[]{-1,2};
  CSwitchCase cases[2]{};
  cases[0].values=values; cases[0].value_count=2; cases[0].body=b.make_break();
  cases[0].source_addr=0x200; cases[0].source_block=1;
  cases[1].is_default=1; cases[1].body=b.make_return(z);
  cases[1].source_addr=0x204; cases[1].source_block=2;
  assert(stmt(b.make_switch(a,nullptr,0)) == "switch (a) {\n}\n");
  reset();
  auto sw = print_c_stmt(output,b.make_switch(a,cases,2));
  assert(text(sw) == "switch (a) {\n  case -1:\n  case 2:\n    break;\n  default:\n    return z;\n}\n");
  assert(sw.linemap_count == 3);
  for (unsigned j=0;j<3;j++) {
    const auto& row = sw.linemap[j];
    assert(row.line_no == (j==2 ? 5u : 2+j) && row.addr == (j==2 ? 0x204 : 0x200));
  }

  CStmt* chain = b.make_return(z);
  for (int k=1;k<=132;k++) {
    chain = b.make_if(a,b.make_return(i),chain);
    if (k != 24 && k != 132) continue;
    reset();
    auto deep = print_c_stmt(output,chain);
#if PHASE == 2
    if (k == 132) {
      assert(!deep.ok && deep.declaration_conflict && !deep.text && !deep.text_len);
      continue;
    }
#endif
    string s = text(deep);
    size_t count=0;
    for (size_t p=0;(p=s.find("if (",p)) != string::npos;p+=4) ++count;
    assert(count == (k == 132 && PHASE == 1 ? 128 : k));
    assert((s.find("return z;") != string::npos) == (k == 24));
  }
  std::fprintf(stderr,"row54 phase=%d: declarations, line maps, grouping, signs, shifts, 281 literals, switches, chains OK\n",PHASE);
}
