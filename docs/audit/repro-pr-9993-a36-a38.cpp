// Companion to repro-pr-9993-a36-a38.py. The inputs are synthetic display
// text; the probe only returns text and never compiles or runs its output.
#include "hex_ida_passes.hpp"
#include "hex_ida_style.hpp"
#include <array>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <string>
#include <vector>

// Isolated storage for one formatter call. No engine initialization.
using Buffer = std::unique_ptr<void, decltype(&std::free)>;
static std::vector<Buffer> storage;
extern "C" void* hex_engine_scratch_alloc(uint32_t n) {
  storage.emplace_back(std::malloc(n), &std::free);
  if (!storage.back()) std::abort();
  return storage.back().get();
}

static std::string entry(char option, const std::string& line) {
  constexpr uint32_t flags[] = {0, HEX_STYLE_OPT_TIDY_EXPR | HEX_STYLE_OPT_ALIGN_COMMENTS,
                               HEX_STYLE_OPT_REEXECUTABLE};
  if (option < '0' || option > '2') std::exit(2);
  std::string text;
  const std::array<std::string, 5> lines = {"int Example(int x)", "{", line, "return x;", "}"};
  HexStyleInRec recs[5]{};
  for (size_t i = 0; i < lines.size(); ++i) {
    recs[i].code_off = text.size(); recs[i].code_len = lines[i].size();
    recs[i].indent = i == 2 || i == 3;
    text += lines[i];
  }
  HexStyleArgs a{};
  a.text_buf = text.data(); a.text_buf_len = text.size();
  a.recs = recs; a.rec_count = 5; a.phase_mask = HEX_STYLE_PHASE_ALL;
  a.opt_flags = flags[option - '0']; a.max_vars_per_line = 6;
  a.in_sig_idx = a.in_open_idx = a.in_close_idx = -1;
  HexStyleOutRec out[80]{};
  HexStyleOutMeta meta{};
  char str[16384]{}, lits[4096]{};
  HexStyleLitSpan spans[128]{};
  a.out_recs = out; a.out_recs_cap = 80; a.out_meta = &meta;
  a.out_str_buf = str; a.out_str_cap = sizeof(str);
  a.out_lit_spans = spans; a.out_lit_spans_cap = 128;
  a.out_lits_buf = lits; a.out_lits_buf_cap = sizeof(lits);
  const auto rc = hex_ida_style_core(&a);
  if (rc != 1) return std::to_string(rc);
  if (!(meta.out_flags & HEX_STYLE_OUT_COMPLETED_ALL) || meta.out_rec_count != 5) std::exit(3);
  std::string body;
  for (unsigned i = 0; i < 5; ++i) {
    body.append(str + out[i].code_off, out[i].code_len);
    body += '\t';
    body.append(str + out[i].cmt_off, out[i].cmt_len);
    body += '\n';
  }
  return body;
}

static std::string phrase(bool independent, char task, const std::string& text) {
  const char* p = text.data();
  uint32_t n = text.size(), len = 0;
  char buf[8192]{};
  int rc;
  if (task == 's' || task == 'S') {
    const std::string names = independent ? "aalphabbeta" : "xfreshyother";
    const HexIdaSubstPair pairs[] = {{0,1,1,5}, {6,1,7,independent ? 4u : 5u}};
    rc = hex_ida_subst_ident(p, n, names.data(), names.size(), pairs, 2,
                            task == 's' ? HEX_IDA_SUBST_SKIP_MEMBER : 0, buf, sizeof(buf), &len);
  } else if (task == 'n' || task == 'f' || task == 'N') {
    rc = hex_ida_simplify_negations(p, n, task != 'n', buf, sizeof(buf), &len);
  } else if (task == 'p') {
    rc = hex_ida_drop_redundant_parens(p, n, buf, sizeof(buf), &len);
  } else if (task == 'c' || task == 'r' || task == 't' || task == 'T') {
    constexpr uint8_t i = HEX_IDA_VAR_IS_INT | HEX_IDA_VAR_IS_SIGNED;
    constexpr uint8_t u = HEX_IDA_VAR_IS_INT, f = HEX_IDA_VAR_IS_FLOAT;
    const std::string names = independent ? "abcdfruobjxq" : "xyzfpuv1v2";
    const HexIdaVarInfo first[] = {{0,1,32,i},{1,1,32,i},{2,1,32,i},{3,1,32,f},
                                  {4,1,0,0},{5,1,32,u},{6,2,32,i},{8,2,64,u}};
    const HexIdaVarInfo second[] = {{0,1,32,i},{1,1,32,i},{2,1,32,i},{3,1,32,i},{4,1,32,f},
                                   {5,1,0,0},{6,1,32,u},{7,3,0,0},{10,1,32,i},{11,1,64,f}};
    const HexIdaSimplifyCtx ctx = {
      names.data(), static_cast<uint32_t>(names.size()), independent ? second : first,
      independent ? 10u : 8u, 32u | HEX_IDA_INT_SIGNED,
      HEX_IDA_SIMPLIFY_HAS_RET | ((task == 'r' || task == 'T') ? HEX_IDA_SIMPLIFY_REEXECUTABLE : 0u)};
    rc = hex_ida_simplify_statement(p, n, &ctx, buf, sizeof(buf), &len);
  } else std::exit(4);
  if ((rc != 0 && rc != 1) || len > sizeof(buf)) std::exit(5);
  return rc ? std::string(buf, len) : text;
}

int main() {
  if (hex_ida_int_info("int", 3) != (32u | HEX_IDA_INT_SIGNED)) return 6;
  std::string s;
  while (std::getline(std::cin, s, '\x1e')) {
    if (s.size() < 3 || (s[0] != 'e' && s[0] != 'a' && s[0] != 'i')) return 7;
    storage.clear();
    std::cout << (s[0] == 'e' ? entry(s[1], s.substr(2)) : phrase(s[0] == 'i', s[1], s.substr(2))) << '\x1e';
  }
  return std::cin.eof() && std::cout ? 0 : 8;
}
