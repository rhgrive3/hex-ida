// WO-1 Stage Q: Native ARM64 Decompiler Corpus Runner.
// Links all non-WASM, non-ida_* cpp/src/**/*.cpp and invokes
// hex_engine_decompile_arm64(..., HEX_EMIT_FLAG_RECOMPILE_C) per function,
// emitting JSONL: {"idx":N,"status":S,"tier":T,"abi":"...","text":"..."}.
//
// Input protocol (stdin, one TSV line per function):
//   Legacy 4-column format (uses --default-abi, default aapcs64):
//     <idx>\t<base_hex>\t<name>\t<w0,w1,w2,...>
//   Extended 5-column format (per-function ABI override):
//     <idx>\t<base_hex>\t<name>\t<w0,w1,w2,...>\t<abi>
//   Optional `--code-map FILE` supplies the program around each function, so
//   that callee proofs (REG-CALLEE-READS) can run. Lines:
//     <idx>\t<va_hex>\t<image path>\t<file offset>\t<byte length>
//   Without it (the CI measurement) every function is decompiled in isolation.
//   where <abi> is one of: aapcs64 | darwin | darwin_arm64 | darwin_swift | darwin_swift_arm64 | swift

#include <charconv>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <iterator>
#include <map>
#include <sstream>
#include <string>
#include <vector>

#include "../../../cpp/src/engine_runtime.hpp"

namespace {

bool parse_abi_target_kind(const std::string& raw, uint32_t* out_kind) {
  if (!out_kind) return false;
  if (raw == "aapcs64" || raw == "0") {
    *out_kind = 0u;
    return true;
  }
  if (raw == "darwin" || raw == "darwin_arm64" || raw == "1") {
    *out_kind = 1u;
    return true;
  }
  if (raw == "darwin_swift" || raw == "darwin_swift_arm64" || raw == "swift" || raw == "2") {
    *out_kind = 2u;
    return true;
  }
  return false;
}

const char* abi_target_kind_name(uint32_t target_kind) {
  switch (target_kind) {
    case 1u: return "darwin";
    case 2u: return "darwin_swift";
    case 0u:
    default: return "aapcs64";
  }
}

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

struct CodeSpan {
  uint64_t va;
  const std::string* image;
  uint64_t offset;
  uint64_t size;
};

std::map<std::string, std::string> g_images;
std::multimap<long long, CodeSpan> g_code_map;

// REG-CODE-MAP-FIELDS: strtoull reads `junk` as 0, which would supply the
// image header as callee code.
bool number(const std::string& s, int base, uint64_t* out) {
  const auto r = std::from_chars(s.data(), s.data() + s.size(), *out, base);
  return !s.empty() && r.ec == std::errc{} && r.ptr == s.data() + s.size();
}

bool load_code_map(const char* path) {
  std::ifstream in(path);
  if (!in) return false;
  std::string line;
  while (std::getline(in, line)) {
    std::istringstream f(line);
    std::string idx, va, image, offset, size;
    if (!std::getline(f, idx, '\t') || !std::getline(f, va, '\t') || !std::getline(f, image, '\t') ||
        !std::getline(f, offset, '\t') || !std::getline(f, size, '\t')) return false;
    auto it = g_images.find(image);
    if (it == g_images.end()) {
      std::ifstream b(image, std::ios::binary);
      if (!b) return false;
      it = g_images.emplace(image, std::string(std::istreambuf_iterator<char>(b), {})).first;
    }
    uint64_t id = 0u;
    CodeSpan span{0u, &it->second, 0u, 0u};
    if (va.rfind("0x", 0u) == 0u) va.erase(0u, 2u);
    if (!number(idx, 10, &id) || id > INT64_MAX || !number(va, 16, &span.va) ||
        !number(offset, 10, &span.offset) || !number(size, 10, &span.size)) return false;
    if (span.offset > it->second.size() || span.size > it->second.size() - span.offset) return false;
    g_code_map.emplace(static_cast<long long>(id), span);
  }
  return true;
}

// Maps only the chunks that a proof asks for, within the engine's limits.
void map_callee_code(long long idx, const std::vector<uint32_t>& words, uint64_t base) {
  const auto range = g_code_map.equal_range(idx);
  if (range.first == range.second) return;
  constexpr uint32_t kChunkWords = 256u;
  for (uint32_t round = 0u; round < 16u; ++round) {
    // The query reports at most 1024 direct targets. A smaller buffer could
    // hold only unmapped ones and hide a mapped target behind them.
    uint64_t missing[1024];
    const uint32_t n = hex_engine_callee_code_missing(
        words.data(), static_cast<uint32_t>(words.size()), static_cast<uint32_t>(base),
        static_cast<uint32_t>(base >> 32u), missing, 1024u);
    bool mapped = false;
    for (uint32_t i = 0u; i < n; ++i) {
      for (auto it = range.first; it != range.second; ++it) {
        const CodeSpan& c = it->second;
        if (missing[i] < c.va || missing[i] - c.va >= c.size) continue;
        const uint64_t delta = missing[i] - c.va;
        uint64_t count = (c.size - delta) / 4u;
        if (count > kChunkWords) count = kChunkWords;
        void* p = count ? hex_engine_scratch_alloc(static_cast<uint32_t>(count * 4u)) : nullptr;
        if (!p) break;
        std::memcpy(p, c.image->data() + c.offset + delta, count * 4u);
        if (hex_engine_callee_code_map(static_cast<uint32_t>(missing[i]), static_cast<uint32_t>(missing[i] >> 32u),
                                       static_cast<const uint32_t*>(p), static_cast<uint32_t>(count)) != HEX_OK) return;
        mapped = true;
        break;
      }
    }
    if (!mapped) return;
  }
}

}  // namespace

int main(int argc, char** argv) {
  uint32_t default_target_kind = 0u;
  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--default-abi") == 0 && i + 1 < argc) {
      if (!parse_abi_target_kind(argv[++i], &default_target_kind)) {
        std::fprintf(stderr, "Invalid --default-abi value: %s\n", argv[i]);
        return 2;
      }
    } else if (std::strncmp(argv[i], "--default-abi=", 14) == 0) {
      const char* val = argv[i] + 14;
      if (!parse_abi_target_kind(val, &default_target_kind)) {
        std::fprintf(stderr, "Invalid --default-abi value: %s\n", val);
        return 2;
      }
    } else if (std::strcmp(argv[i], "--code-map") == 0 && i + 1 < argc) {
      if (!load_code_map(argv[++i])) {
        std::fprintf(stderr, "Invalid --code-map: %s\n", argv[i]);
        return 2;
      }
    } else {
      std::fprintf(stderr, "Unknown argument: %s\n", argv[i]);
      return 2;
    }
  }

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
    if (!line.empty() && line.back() == '\r') {
      line.pop_back();
    }
    if (line.empty()) continue;
    const size_t t1 = line.find('\t');
    if (t1 == std::string::npos) continue;
    const size_t t2 = line.find('\t', t1 + 1);
    if (t2 == std::string::npos) continue;
    const size_t t3 = line.find('\t', t2 + 1);
    if (t3 == std::string::npos) continue;
    const size_t t4 = line.find('\t', t3 + 1);

    const long long idx = std::strtoll(line.c_str(), nullptr, 10);
    const uint64_t base = std::strtoull(line.c_str() + t1 + 1, nullptr, 0);
    const std::string name = line.substr(t2 + 1, t3 - (t2 + 1));

    uint32_t target_kind = default_target_kind;
    if (t4 != std::string::npos) {
      const std::string abi_str = line.substr(t4 + 1);
      if (!abi_str.empty() && !parse_abi_target_kind(abi_str, &target_kind)) {
        std::fprintf(stderr, "Invalid ABI column '%s' for idx %lld\n", abi_str.c_str(), idx);
        return 2;
      }
    }

    words.clear();
    const size_t hex_end = (t4 != std::string::npos) ? t4 : line.size();
    const char* p = line.c_str() + t3 + 1;
    const char* p_end = line.c_str() + hex_end;
    // #10016: malformed corpus tokens must not turn into successful
    // decompilation of a truncated input. Accept only a complete 32-bit
    // hexadecimal word per comma-delimited slot (optional 0x prefix).
    // Regression: verifyNativeRunnerProtocol in measure.mjs.
    while (p < p_end) {
      if (p_end - p >= 2 && p[0] == '0' && (p[1] == 'x' || p[1] == 'X')) p += 2;
      uint32_t w = 0u;
      uint32_t digits = 0u;
      while (p < p_end && *p != ',') {
        const unsigned char c = static_cast<unsigned char>(*p++);
        uint32_t digit;
        if (c >= '0' && c <= '9') digit = c - '0';
        else if (c >= 'a' && c <= 'f') digit = c - 'a' + 10u;
        else if (c >= 'A' && c <= 'F') digit = c - 'A' + 10u;
        else digit = 16u;
        if (digit > 15u || digits == 8u) {
          std::fprintf(stderr, "Malformed hex word list for idx %lld\n", idx);
          return 2;
        }
        w = (w << 4u) | digit;
        ++digits;
      }
      if (digits == 0u || (p < p_end && ++p == p_end)) {
        std::fprintf(stderr, "Malformed hex word list for idx %lld\n", idx);
        return 2;
      }
      words.push_back(w);
    }

    if (hex_engine_decompile_set_abi_profile(target_kind) != HEX_OK) {
      std::fprintf(stderr, "hex_engine_decompile_set_abi_profile(%u) failed for idx %lld\n", target_kind, idx);
      return 1;
    }

    hex_engine_scratch_reset();
    map_callee_code(idx, words, base);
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

    std::printf(
        "{\"idx\":%lld,\"status\":%d,\"tier\":%d,\"abi\":\"%s\",\"text\":",
        idx,
        static_cast<int>(st),
        static_cast<int>(tier),
        abi_target_kind_name(target_kind));
    write_json_escaped(text_ptr ? text_ptr : "", text_len);
    std::fputs("}\n", stdout);
  }
  std::fflush(stdout);
  return 0;
}
