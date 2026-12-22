// REG-SELECT-SHIFT: compile self-contained source to A64, decompile via the
// public API, then compare against native builds of the same source. The
// shift sanitizer catches wrong C promotions even if the CPU masks a count.
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <string>
#include <vector>
#include <unistd.h>

#include "engine_runtime.hpp"

namespace {
void run(const std::string& cmd) {
  if (std::system(cmd.c_str()) != 0) {
    std::fprintf(stderr, "Failed: %s\n", cmd.c_str());
    std::exit(1);
  }
}

std::string decompile(const std::vector<uint32_t>& words, const char* name, uint32_t flags) {
  hex_engine_scratch_reset();
  if (hex_engine_decompile_arm64(words.data(), words.size(), 0x1000, name,
                                 std::char_traits<char>::length(name), flags) != HEX_OK ||
      !hex_engine_decompile_get_text_len()) {
    std::fprintf(stderr, "Failed to decompile %s\n", name);
    std::exit(1);
  }
  return {hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len()};
}

std::string emit(const std::string& clang, const std::string& objcopy,
                 const std::string& source, const char* name, uint32_t flags) {
  run(clang + " --target=aarch64-linux-gnu -O2 -fno-unroll-loops -c " + source +
      " -o case.o && " + objcopy + " -O binary -j .text case.o case.bin");
  std::ifstream input("case.bin", std::ios::binary | std::ios::ate);
  const auto bytes = input.tellg();
  if (bytes <= 0 || bytes > 4096 || bytes % 4) std::exit(1);
  std::vector<uint32_t> words(bytes / 4);
  input.seekg(0);
  if (!input.read(reinterpret_cast<char*>(words.data()), bytes)) std::exit(1);
  return decompile(words, name, flags);
}
}  // namespace

int main() {
  namespace fs = std::filesystem;
  const auto original = fs::current_path();
  std::string dir = (fs::temp_directory_path() / "hex-select-XXXXXX").string();
  if (!mkdtemp(dir.data()) || hex_engine_init() != HEX_OK) return 1;
  fs::current_path(dir);
  const std::string clang = std::system("command -v clang-18 >/dev/null") == 0 ? "clang-18" : "clang";
  const std::string objcopy = std::system("command -v llvm-objcopy-18 >/dev/null") == 0
      ? "llvm-objcopy-18" : std::system("command -v llvm-objcopy >/dev/null") == 0
      ? "llvm-objcopy" : "aarch64-linux-gnu-objcopy";
  if (std::system(("command -v " + objcopy + " >/dev/null").c_str()) != 0) {
    std::fprintf(stderr, "AArch64 tests require llvm-objcopy or aarch64-linux-gnu-objcopy\n");
    return 1;
  }
  struct Case { const char* name; const char* body; bool cpp; const char* args; };
  const Case cases[] = {
    {"wide", "return (a < b ? 5ULL : 2ULL) << (s & 63);", true, "a,b,s"},
    {"right", "return (a < b ? 5ULL : 2ULL) >> (s & 63);", false, "a,b,s"},
    {"signed_right", "return (a < b ? -5LL : -2LL) >> (s & 63);", true, "a,b,s"},
    {"word", "return (unsigned)(a < b) << (s & 31);", false, "a,b,s"},
    // Keep the selection before the shift even at -O2. The empty asm
    // preserves the value while preventing constant propagation.
    {"rotate", R"(unsigned long long x = a < b ? 5 : 2;
      __asm__("" : "+r"(x)); return (x << 40) | (x >> 24);)", false, "a,b"},
    {"extract", R"(unsigned long long x = a < b ? 5 : 2, y = s;
      __asm__("" : "+r"(x), "+r"(y)); return (x << 40) | (y >> 24);)", true, "a,b,s"},
    {"order", "return (unsigned)(a > b) - (unsigned)(a < b);", false, "a,b"},
    {"carry", "return a + b < a;", false, "a,b"},
    {"masked", "return (a & b) != 0;", true, "a,b"},
    {"count_bits", "unsigned n = 0; while (a) { ++n; a >>= 1; } return n;", true, "a"},
  };
  for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_NONE), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C)}) {
    std::ofstream generated("generated.c");
    std::ofstream driver("driver.c");
    driver << "#include <stdint.h>\n#include <stdio.h>\n";
    std::string objects, checks;
    bool readable = true;
    for (auto [name, body, cpp, args] : cases) {
      const std::string ref = std::string("ref_") + name;
      const std::string src = ref + (cpp ? ".cpp" : ".c");
      const std::string signature = "unsigned long long " + ref +
          "(unsigned a, unsigned b, unsigned s)";
      std::ofstream(src) << (cpp ? "extern \"C\" " : "") << signature << " { " << body << " }\n";
      run(clang + " -O2 -c " + src + " -o " + ref + ".o");
      objects += " " + ref + ".o";
      driver << signature << ";\n";
      const auto text = emit(clang, objcopy, src, name, flags);
      generated << text << '\n';
      if (!flags && (text.find(" & 31 & 31") != std::string::npos ||
                     text.find(" & 63) & 63") != std::string::npos ||
                     ((ref == "ref_carry" || ref == "ref_masked") && text.find("(uint64_t)") != std::string::npos) ||
                     (ref == "ref_order" && (text.find(" ? ") != std::string::npos ||
                                              text.find("t_") != std::string::npos)) ||
                     (ref == "ref_masked" && text.find("return (uint32_t)(") != std::string::npos) ||
                     (ref == "ref_count_bits" && (text.find("continue;") != std::string::npos ||
                                                   text.find("else {") != std::string::npos)))) {
        std::fprintf(stderr, "Redundant control or expression in %s\n%s", name, text.c_str());
        readable = false;
      }
      checks += "if ((uint64_t)" + std::string(name) + "(" + args + ") != " + ref +
                "(a,b,s)) { fprintf(stderr, \"" + name + "(%u,%u,%u) differs\\n\",a,b,s); return 1; }\n";
    }
    // #10114: retain these Clang 18 witnesses even if future compilers
    // lower the same sources differently. CSEL yields 5 or 2, then ROR
    // or EXTR by 24 needs a 64-bit left operand for the shift by 40.
    generated << decompile({0x52800048, 0x6b01001f, 0x528000a9, 0x9a883128,
                            0x93c86100, 0xd65f03c0}, "fixed_rotate", flags) << '\n';
    generated << decompile({0x6b01001f, 0x52800048, 0x528000a9, 0x9a883128,
                            0x2a0203e9, 0x93c96100, 0xd65f03c0}, "fixed_extract", flags) << '\n';
    checks += "if ((uint64_t)fixed_rotate(a,b) != ref_rotate(a,b,s)) return 2;\n";
    checks += "if ((uint64_t)fixed_extract(a,b,s) != ref_extract(a,b,s)) return 3;\n";
    // REG-DISPLAY-RETURN: a final load may be returned directly, but
    // moving it past the zero store would erase the original value.
    const auto load = decompile({0xb9400000, 0xd65f03c0}, "read_word", flags);
    const auto clear = decompile({0xaa0003e8, 0xb9400100, 0xb900011f, 0xd65f03c0},
                                 "read_clear", flags);
    if ((load.find("return *a1;") != std::string::npos) != !flags ||
        clear.find("return *a1;") != std::string::npos) {
      std::fprintf(stderr, "Unexpected return load order\n%s%s", load.c_str(), clear.c_str());
      return 1;
    }
    generated << load << '\n' << clear << '\n';
    checks += "uint32_t value = a; if (read_word(&value) != a || value != a) return 4;\n";
    checks += "if (read_clear(&value) != a || value != 0) return 5;\n";
    generated.close();
    driver << R"C(
#include "generated.c"
int main(void) {
  const unsigned inputs[] = {0, 1, 2, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff};
  for (unsigned i = 0; i < 7; ++i)
    for (unsigned j = 0; j < 7; ++j)
      for (unsigned s = 0; s < 128; ++s) {
        unsigned a = inputs[i], b = inputs[j];
)C" << checks << "} return 0; }\n";
    driver.close();
    run(clang + " -std=gnu11 -O2 -fsanitize=undefined -fno-sanitize-recover=all driver.c" +
        objects + " -o check && ./check");
    if (!readable) return 1;
  }
  fs::current_path(original);
  fs::remove_all(dir);
}
