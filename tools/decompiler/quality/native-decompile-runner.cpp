// WO-1 Stage Q: Native ARM64 Decompiler Corpus Runner.
// Links all non-WASM, non-ida_* cpp/src/**/*.cpp and invokes
// hex_engine_decompile_arm64(..., HEX_EMIT_FLAG_RECOMPILE_C) per function,
// emitting JSONL: {"idx":N,"status":S,"tier":T,"text":"..."}.
//
// Input protocol (stdin, one TSV line per function):
//   <idx>\t<base_hex>\t<name>\t<w0,w1,w2,...>

#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

#include "../../../cpp/src/engine_runtime.hpp"

namespace {

void write_json_escaped(const char* ptr, size_t len) {
  std::putchar('"');
  for (size_t i = 0; i < len; ++i) {
    const unsigned char c = static_cast<unsigned char>(ptr[i]);
    switch (c) {
      case '"': std::fputs("\\\"", stdout); break;
      case '\\': std::fputs("\\\\", stdout); break;
      case '\b': std::fputs("\\b", stdout); break;
      case '\f': std::fputs("\\f", stdout); break;
      case '\n': std::fputs("\\n", stdout); break;
      case '\r': std::fputs("\\r", stdout); break;
      case '\t': std::fputs("\\t", stdout); break;
      default:
        if (c < 0x20u) {
          std::printf("\\u%04x", static_cast<unsigned>(c));
        } else {
          std::putchar(static_cast<int>(c));
        }
        break;
    }
  }
  std::putchar('"');
}

}  // namespace

int main() {
  if (hex_engine_init() != HEX_OK) {
    std::fprintf(stderr, "hex_engine_init failed\n");
    return 1;
  }

  std::ios::sync_with_stdio(false);
  std::cin.tie(nullptr);

  std::string line;
  std::vector<uint32_t> words;
  words.reserve(8192);

  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    const size_t t1 = line.find('\t');
    if (t1 == std::string::npos) continue;
    const size_t t2 = line.find('\t', t1 + 1);
    if (t2 == std::string::npos) continue;
    const size_t t3 = line.find('\t', t2 + 1);
    if (t3 == std::string::npos) continue;

    const long long idx = std::strtoll(line.c_str(), nullptr, 10);
    const uint64_t base = std::strtoull(line.c_str() + t1 + 1, nullptr, 0);
    const std::string name = line.substr(t2 + 1, t3 - (t2 + 1));

    words.clear();
    const char* p = line.c_str() + t3 + 1;
    while (*p != '\0') {
      char* end = nullptr;
      const unsigned long w = std::strtoul(p, &end, 16);
      if (end == p) break;
      words.push_back(static_cast<uint32_t>(w));
      p = end;
      if (*p == ',') ++p;
    }

    hex_engine_scratch_reset();
    const HexStatus st = hex_engine_decompile_arm64(
        words.data(),
        static_cast<uint32_t>(words.size()),
        base,
        name.c_str(),
        static_cast<uint32_t>(name.size()),
        HEX_EMIT_FLAG_RECOMPILE_C);

    const char* text_ptr = (st == HEX_OK) ? hex_engine_decompile_get_text_ptr() : nullptr;
    const uint32_t text_len = (st == HEX_OK) ? hex_engine_decompile_get_text_len() : 0u;
    const int32_t tier = hex_engine_decompile_last_tier();

    std::printf("{\"idx\":%lld,\"status\":%d,\"tier\":%d,\"text\":", idx, static_cast<int>(st), static_cast<int>(tier));
    write_json_escaped(text_ptr ? text_ptr : "", text_len);
    std::fputs("}\n", stdout);
  }
  std::fflush(stdout);
  return 0;
}
