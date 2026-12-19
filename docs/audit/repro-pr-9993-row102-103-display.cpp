// Replay with the companion .sh. The x86 inputs are data to the display API;
// only the self-contained, pure arithmetic C emitted by the API is compiled.
#include "x86_64_decomp.hpp"
#include <algorithm>
#include <cassert>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>
namespace {
using Bytes = std::vector<uint8_t>;
struct Result { HexStatus status; std::string text; };
Result render(const Bytes& bytes) {
  auto st = hex_engine_decompile_x86_64(bytes.data(), bytes.size(), 0x410000ULL,
      "f", 1u, HEX_X86_ABI_SYSV_AMD64, HEX_EMIT_FLAG_JS_PARITY);
  const char* p = hex_x86_64_decomp_get_text_ptr();
  const uint32_t n = hex_x86_64_decomp_get_text_len();
  if (st != HEX_OK) {
    assert(n == 0);
    return {st, {}};
  }
  assert(p && n);
  return {st, std::string(p, n)};
}
void padding(const std::string& mode) {
  const bool base = mode == "b4base", live = mode == "live";
  for (size_t n : {32766u, 32767u, 32768u}) {
    Bytes pad(n, 0x90);
    const Bytes tail{0xb8, 9, 0, 0, 0, 0xc3}; // return 9 after padding
    std::copy(tail.begin(), tail.end(), pad.end() - tail.size());
    auto r = render(pad);
    assert(r.status == HEX_OK);
    assert((r.text.find("rax = 9;") != std::string::npos) == !base);
  }
  // 4095, 4096 and 4097 slots, none coalescible. Never silently accept a prefix.
  Bytes slots;
  for (int j = 0; j < 4094; ++j) slots.insert(slots.end(), {0x89, 0xf8});
  for (int j = 0; j < 3; ++j) {
    slots.push_back(0xc3);
    auto r = render(slots);
    if (j < 2 || base) assert(r.status == HEX_OK);
    else assert(r.status == (live ? HEX_ERR_UNSUPPORTED : HEX_ERR_RESOURCE_LIMIT));
    if (j < 2) assert(r.text.find("return rax;") != std::string::npos);
    slots.pop_back();
    slots.insert(slots.end(), {0x89, 0xf8});
  }
  const auto inside = render({0xeb,2,0xb8,9,0,0,0,0xc3});
  if (base) assert(inside.status == HEX_OK && inside.text.find("sub_410004") != std::string::npos);
  else assert(inside.status == HEX_ERR_UNSUPPORTED);
  const auto outside = render({0xeb,16,0xb8,9,0,0,0,0xc3});
  assert(outside.status == HEX_OK && outside.text.find("sub_410012") != std::string::npos);
  // Force general (not constant-folded) display; targets are real 1-byte NOPs.
  for (uint8_t k : {1, 2, 3}) {
    auto m = render({0x39,0xff,0x0f,0x97,0xc0,0xeb,k,0x90,0x90,0x90,0x90,0xb8,9,0,0,0,0xc3});
    if (!base && !live) assert(m.status == HEX_ERR_UNSUPPORTED);
    else assert(m.status == HEX_OK && m.text.find("sub_") == std::string::npos &&
                m.text.find("rax = 9;") != std::string::npos);
  }
  std::printf("%s: 3 padded lengths, 3 slot counts, 5 target controls PASS\n", mode.c_str());
}
void arithmetic(const std::string& mode, const std::string& dir) {
  const bool base = mode == "b8base";
  int count = 0;
  auto check = [&](const Bytes& b, const char* args, const char* expected, const char* old) {
    const auto r = render(b);
    assert(r.status == HEX_OK);
    std::ofstream c(dir + "/case" + std::to_string(++count) + ".c");
    c << r.text << R"C(
int main(void) {
  const unsigned long long v[] = {0,1,127,255,65535,0x7fffffffU,0x80000000U,
      0xffffffffU,0x100000001ULL,0xaabbccdd44332211ULL,0xffffffffffffffffULL};
  for (unsigned i=0;i<sizeof(v)/sizeof(v[0]);++i)
    for (unsigned j=0;j<sizeof(v)/sizeof(v[0]);++j) {
      const unsigned long long x=v[i], y=v[j];
      const unsigned a=(unsigned)x, b=(unsigned)y, sum=a+b;
      const unsigned long long got=f()C" << args << ");\n"
        << "      if (got != (" << (base ? old : expected) << ")) return 1;\n    }\n  return 0;\n}\n";
    c.close();
    assert(c.good());
  };
  for (uint8_t op : {0xb6, 0xb7})
    check({0x0f,op,0xc1,0x48,0x6b,0xc0,31,0xc3}, "x,0,0,y",
          op == 0xb6 ? "(b & 255u)*31u" : "(b & 65535u)*31u", "b*31u");
  // False CMOVcc still reads the old destination (the fourth SysV parameter).
  check({0x48,0x39,0xff,0x0f,0x45,0xcf,0x48,0x89,0xc8,0xc3},
        base ? "x" : "x,0,0,y", "b", "0");
  check({0x48,0x39,0xff,0x48,0x0f,0x45,0xcf,0x48,0x89,0xc8,0xc3},
        base ? "x" : "x,0,0,y", "y", "0");
  check({0x48,0x39,0xf6,0x0f,0x45,0xf9,0x48,0x89,0xf8,0xc3}, "x,0,0,y", "a", "x");
  check({0x48,0x39,0xf6,0x0f,0x44,0xf9,0x48,0x89,0xf8,0xc3}, "x,0,0,y", "b", "b");
  // ADD carry consumers: SETB/SETAE, intervening NOP / jump, branch, CMOVB, immediate form.
  check({0x89,0xf8,0x01,0xf0,0x0f,0x92,0xc0,0x0f,0xb6,0xc0,0xc3}, "x,y", "sum<a", "0");
  check({0x89,0xf8,0x01,0xf0,0x0f,0x93,0xc0,0x0f,0xb6,0xc0,0xc3}, "x,y", "sum>=a", "1");
  check({0x89,0xf8,0x01,0xf0,0x90,0x90,0x0f,0x92,0xc0,0x0f,0xb6,0xc0,0xc3}, "x,y", "sum<a", "0");
  check({0x89,0xf8,0x01,0xf0,0xeb,1,0x90,0x0f,0x92,0xc0,0x0f,0xb6,0xc0,0xc3}, "x,y", "sum<a", "0");
  check({0x89,0xf8,0x01,0xf0,0x72,6,0xb8,0,0,0,0,0xc3,0xb8,1,0,0,0,0xc3}, "x,y", "sum<a", "0");
  check({0x89,0xf8,0x01,0xf0,0x0f,0x42,0xc7,0xc3}, "x,y", "sum<a ? a : sum", "sum");
  check({0x89,0xf8,0x83,0xc0,1,0x0f,0x92,0xc0,0x0f,0xb6,0xc0,0xc3}, "x", "a==0xffffffffu", "0");
  check({0x89,0xf8,0x01,0xf0,0x39,0xc0,0x0f,0x92,0xc0,0x0f,0xb6,0xc0,0xc3}, "x,y", "0", "0");
  assert(count == 14);
}
} // namespace
int main(int argc, char** argv) {
  assert(argc == 3);
  const std::string mode(argv[1]);
  if (mode == "live" || mode == "b4base" || mode == "b4src") padding(mode);
  if (mode == "live" || mode == "b8base" || mode == "b8src") arithmetic(mode, argv[2]);
}
