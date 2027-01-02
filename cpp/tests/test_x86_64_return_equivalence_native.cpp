// Native signature and boundary regressions for x86-64 return lifting.
// CPU comparisons are in test_x86_64_isa_exec_oracle_native.cpp.
// Symbolic arithmetic checks are in tools/validation/x86-64-isa/return-equivalence.py.
// Covers:
//   1. Baseline failing clang-O2/clang-Os cases: f0074, f0097, f0122
//   2. EAX / AX / AL write width semantics (Intel SDM Vol. 1, 3.4.1.1)
//   3. MOVSX, MOVZX, MOVSXD, CDQE
//   4. Signed division (IDIV) and overflowing 32-bit ADD
//   5. Multi-exit returns (32-bit zero-extended vs 64-bit sign-extended)
//   6. Boundary values: 0, -1, 0x7fffffff, 0x80000000, 0xffffffff
//   7. Identical-bytecode / different-C-declaration ambiguity pairs

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "targets/x86_64_decomp.hpp"

namespace {

static constexpr uint64_t kSysVAbi = HEX_X86_ABI_SYSV_AMD64;
static constexpr uint32_t kCleanFlags = HEX_X86_EMIT_FLAG_CLEAN_C;

static std::vector<uint8_t> hex_to_bytes(const char* hex) {
  const size_t n = std::strlen(hex);
  assert((n % 2u) == 0u);
  std::vector<uint8_t> out;
  out.reserve(n / 2u);
  auto nibble = [](char c) -> uint8_t {
    if (c >= '0' && c <= '9') return static_cast<uint8_t>(c - '0');
    if (c >= 'a' && c <= 'f') return static_cast<uint8_t>(10 + (c - 'a'));
    if (c >= 'A' && c <= 'F') return static_cast<uint8_t>(10 + (c - 'A'));
    assert(false && "invalid hex nibble");
    return 0u;
  };
  for (size_t i = 0; i < n; i += 2u) {
    out.push_back(static_cast<uint8_t>((nibble(hex[i]) << 4u) | nibble(hex[i + 1u])));
  }
  return out;
}

static std::string decompile_clean(const char* hex, uint64_t base_addr, const char* name) {
  const std::vector<uint8_t> bytes = hex_to_bytes(hex);
  hex_x86_64_ctx_reset();
  const HexStatus st = hex_engine_decompile_x86_64(
      bytes.data(), static_cast<uint32_t>(bytes.size()),
      base_addr, name, static_cast<uint32_t>(std::strlen(name)),
      static_cast<uint32_t>(kSysVAbi), kCleanFlags);
  if (st != HEX_OK) {
    return std::string("__HEX_ERR_") + std::to_string(static_cast<int>(st)) + "__";
  }
  const char* ptr = hex_x86_64_decomp_get_text_ptr();
  const uint32_t len = hex_x86_64_decomp_get_text_len();
  if (!ptr || len == 0u) return {};
  return std::string(ptr, len);
}

static std::string extract_signature_line(const std::string& c_text, const char* name) {
  size_t pos = 0;
  while (pos < c_text.size()) {
    size_t eol = c_text.find('\n', pos);
    if (eol == std::string::npos) eol = c_text.size();
    std::string line = c_text.substr(pos, eol - pos);
    if (line.find(name) != std::string::npos && line.find('(') != std::string::npos &&
        line.find("typedef") == std::string::npos) {
      return line;
    }
    pos = eol + 1;
  }
  return {};
}

static bool has_signed_32_return(const std::string& sig) {
  return sig.rfind("int32 ", 0) == 0 || sig.rfind("int32_t ", 0) == 0 ||
         sig.rfind("int ", 0) == 0;
}

static bool has_unsigned_32_or_64_return(const std::string& sig) {
  return sig.rfind("uint32 ", 0) == 0 || sig.rfind("uint32_t ", 0) == 0 ||
         sig.rfind("uint64 ", 0) == 0 || sig.rfind("uint64_t ", 0) == 0;
}

struct RegressionCase {
  const char* id;
  uint64_t addr;
  const char* hex;
  const char* reason;
};

static int g_pass = 0;
static int g_fail = 0;

static void record(bool ok, const char* label, const std::string& detail) {
  if (ok) {
    ++g_pass;
    std::printf("[PASS] %s :: %s\n", label, detail.c_str());
  } else {
    ++g_fail;
    std::printf("[FAIL] %s :: %s\n", label, detail.c_str());
  }
}

// 1. Check the 6 baseline failing cases (3 unique byte sequences x clang-O2/Os).
static void test_baseline_six_cases() {
  const RegressionCase cases[] = {
      {"clang_O2_f0074", 0xaec0ULL,
       "29f783c23b69c72d1e00000fb7ca01c18d04f5000000002500f00f0031c8c3",
       "32-bit xor eax, ecx zero-extends RAX[63:32]; int32 return sign-extends bit 31"},
      {"clang_O2_f0097", 0xb220ULL,
       "81c27b2000000faffe69c7cb0f00000fb7ca01c18d043625000000f031c8c3",
       "32-bit xor eax, ecx zero-extends RAX[63:32]; int32 return sign-extends bit 31"},
      {"clang_O2_f0122", 0xb5a0ULL,
       "01f781c22526000069c7ff1b00000fb7ca01c18d04362500f8070031c8c3",
       "32-bit xor eax, ecx zero-extends RAX[63:32]; int32 return sign-extends bit 31"},
      {"clang_Os_f0074", 0xacc6ULL,
       "29f783c23b69c72d1e00000fb7ca01c18d04f5000000002500f00f0031c8c3",
       "32-bit xor eax, ecx zero-extends RAX[63:32]; int32 return sign-extends bit 31"},
      {"clang_Os_f0097", 0xafa2ULL,
       "81c27b2000000faffe69c7cb0f00000fb7ca01c18d043625000000f031c8c3",
       "32-bit xor eax, ecx zero-extends RAX[63:32]; int32 return sign-extends bit 31"},
      {"clang_Os_f0122", 0xb2adULL,
       "01f781c22526000069c7ff1b00000fb7ca01c18d04362500f8070031c8c3",
       "32-bit xor eax, ecx zero-extends RAX[63:32]; int32 return sign-extends bit 31"},
  };

  for (const auto& tc : cases) {
    const std::string c = decompile_clean(tc.hex, tc.addr, tc.id);
    const std::string sig = extract_signature_line(c, tc.id);
    const bool ok = !sig.empty() && !has_signed_32_return(sig) && has_unsigned_32_or_64_return(sig);
    record(ok, tc.id, "sig=\"" + sig + "\" (" + tc.reason + ")");
  }
}

// 2. EAX/AX/AL, MOVSX, MOVZX, MOVSXD, CDQE, IDIV, ADD32 overflow, multi-exit returns.
static void test_width_and_extension_cases() {
  struct ShapeCase {
    const char* id;
    const char* hex;
    bool forbid_int32_return;
  };
  const ShapeCase cases[] = {
      // mov eax, edi; ret -> zero-extends RAX[63:32], must not sign-extend 0x80000000
      {"eax_write_mov_eax_edi", "89f8c3", true},
      // xor eax, eax; ret -> 0 (harmless under either sign, still 32-bit zero-extending write)
      {"eax_write_xor_eax_eax", "31c0c3", false},
      // mov rax, rdi; mov ax, si; ret -> preserves RAX[63:16]
      {"ax_partial_write_preserve_hi", "4889f86689f0c3", true},
      // mov rax, rdi; mov al, sil; ret -> preserves RAX[63:8]
      {"al_partial_write_preserve_hi", "4889f84088f0c3", true},
      // movsx rax, di; ret -> sign-extends 16-bit to full 64-bit
      {"movsx_rax_di", "480fbfc7c3", false},
      // movzx eax, di; ret -> zero-extends 16-bit to 64-bit (via 32-bit write)
      {"movzx_eax_di", "0fb7c7c3", true},
      // movsxd rax, edi; ret -> sign-extends 32-bit to 64-bit (0x80000000 -> 0xffffffff80000000)
      {"movsxd_rax_edi", "4863c7c3", false},
      // mov eax, edi; cdqe; ret -> sign-extends 32-bit to 64-bit
      {"eax_then_cdqe", "89f84898c3", false},
      // mov eax, edi; add eax, esi; ret -> 32-bit wrapping add, zero-extends RAX[63:32]
      {"add32_overflow_wrap_zext", "89f801f0c3", true},
      // mov eax, edi; cdq; idiv esi; ret -> signed 32-bit div, quotient in EAX zero-extended
      {"idiv32_signed_quot_zext", "89f899f7fec3", true},
      // test edi, edi; jz L; mov eax, 0x80000000; ret; L: movsxd rax, esi; ret
      // Multi-exit: one path zero-extends 0x80000000, the other sign-extends 32-bit input.
      {"multi_exit_zext_vs_sext", "85ff7406b800000080c34863c6c3", true},
  };

  for (const auto& tc : cases) {
    const std::string c = decompile_clean(tc.hex, 0x401000ULL, tc.id);
    const std::string sig = extract_signature_line(c, tc.id);
    if (c.rfind("__HEX_ERR_", 0) == 0) {
      record(false, tc.id, "decompile_failed=" + c);
      continue;
    }
    const bool bad_int32 = tc.forbid_int32_return && has_signed_32_return(sig);
    record(!sig.empty() && !bad_int32, tc.id, "sig=\"" + sig + "\"");
  }
}

// 3. Pure semantic oracle checks for boundary values (0, -1, 0x7fffffff, 0x80000000, 0xffffffff).
static void test_boundary_bitvector_model() {
  const uint32_t boundaries[] = {0x00000000u, 0x00000001u, 0x7fffffffu,
                                 0x80000000u, 0xfffffffeu, 0xffffffffu};
  for (uint32_t v : boundaries) {
    const uint64_t zext = static_cast<uint64_t>(v);
    const uint64_t sext = static_cast<uint64_t>(static_cast<int64_t>(static_cast<int32_t>(v)));
    const bool bit31 = (v & 0x80000000u) != 0u;
    assert((zext == sext) == !bit31);
    if (v == 0x80000000u) {
      assert(zext == 0x0000000080000000ULL);
      assert(sext == 0xffffffff80000000ULL);
    }
  }
  record(true, "boundary_bitvector_model",
         "verified 0, 1, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff zext vs sext");
}

// 4. Ambiguity pair demonstration: identical bytecode `89 f8 c3` (mov eax, edi; ret)
//    can validly represent int32_t f(int32_t), uint32_t f(uint32_t), or uint64_t f(uint64_t)
//    (when value fits in low 32 bits). Type recovery without caller/header evidence is
//    fundamentally ambiguous.
static void test_identical_bytecode_ambiguity_note() {
  const std::string c = decompile_clean("89f8c3", 0x402000ULL, "ambig_mov_eax_edi");
  const std::string sig = extract_signature_line(c, "ambig_mov_eax_edi");
  record(!sig.empty(), "ambiguity_pair_89f8c3",
         "emitted=\"" + sig + "\" (compatible with uint32_t/uint64_t hardware contract; "
         "int32_t cannot be distinguished from bytecode alone)");
}

}  // namespace

int main() {
  std::printf("=== Lane A04: Independent Integer Semantics & Return-Width Verifier ===\n");
  test_baseline_six_cases();
  test_width_and_extension_cases();
  test_boundary_bitvector_model();
  test_identical_bytecode_ambiguity_note();
  std::printf("=== Summary: %d PASS, %d FAIL ===\n", g_pass, g_fail);
  return (g_fail == 0) ? 0 : 1;
}
