// Run from the repository root:
// g++ -std=c++20 -O0 -ffunction-sections -fdata-sections -Wl,--gc-sections -Icpp/include -Icpp/src -Icpp/src/decompiler docs/audit/repro-pr-9993-a35.cpp cpp/src/decompiler/ida_frame_match.cpp -o /tmp/hex-a35-repro && /tmp/hex-a35-repro
#include <cassert>
#include <cstdio>
#include <initializer_list>
#include "ida_frame_common.hpp"

int main() {
  using namespace hex_frame;
  for (const char* caption : {"++count", "--((count))", "read(&count)", "read(&(count))",
                              "count <<= 3", "count >>= 2", "read((uint32_t *)&count)",
                              "(rows * 4) & count; --count"}) {
    assert(has_mut_re(str_c(caption), str_c("count")));
  }
  for (const char* caption : {"rows & count", "(4 * rows) & count", "(rows * 4) & count",
                              "(cols * 4 * rows) & count", "(rows * 0x18u) & count",
                              "(rows * 4) & count; --count_other", "count == 3",
                              "count << 3", "count >> 2", "rows && count"}) {
    assert(!has_mut_re(str_c(caption), str_c("count")));
  }
  std::puts("18 ordinary caption checks passed");
}
