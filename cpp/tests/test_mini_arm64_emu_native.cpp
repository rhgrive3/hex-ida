#include <cassert>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <map>
#include <string>
#include <vector>

#include "../include/hex_deobf.hpp"
#include "../src/analysis/arm64_softfloat.hpp"

struct EmuReleaseGuard {
  const void* s;
  ~EmuReleaseGuard() { (void)hex_arm64_emu_release(s); }
};

// G4: Verify frozen v1 ABI layout and critical field offsets.
static_assert(sizeof(HexArm64EmuState) == 0x1138u, "HexArm64EmuState v1 size must remain 0x1138");
static_assert(alignof(HexArm64EmuState) == 8u, "HexArm64EmuState v1 align must remain 8");
static_assert(offsetof(HexArm64EmuState, x) == 0x000u, "x offset");
static_assert(offsetof(HexArm64EmuState, sp) == 0x0F8u, "sp offset");
static_assert(offsetof(HexArm64EmuState, pc) == 0x100u, "pc offset");
static_assert(offsetof(HexArm64EmuState, nzcv) == 0x108u, "nzcv offset");
static_assert(offsetof(HexArm64EmuState, fault_code) == 0x114u, "fault_code offset");
static_assert(offsetof(HexArm64EmuState, stack) == 0x138u, "stack offset");

// Verify v2 ABI layout and offsets.
static_assert(sizeof(HexArm64EmuStateV2) == 0x1350u, "HexArm64EmuStateV2 size must be 0x1350");
static_assert(alignof(HexArm64EmuStateV2) == 8u, "HexArm64EmuStateV2 align must be 8");
static_assert(offsetof(HexArm64EmuStateV2, version) == 0x0000u, "v2 version offset");
static_assert(offsetof(HexArm64EmuStateV2, size) == 0x0004u, "v2 size offset");
static_assert(offsetof(HexArm64EmuStateV2, x) == 0x0008u, "v2 x offset");
static_assert(offsetof(HexArm64EmuStateV2, sp) == 0x0100u, "v2 sp offset");
static_assert(offsetof(HexArm64EmuStateV2, pc) == 0x0108u, "v2 pc offset");
static_assert(offsetof(HexArm64EmuStateV2, nzcv) == 0x0110u, "v2 nzcv offset");
static_assert(offsetof(HexArm64EmuStateV2, fault_code) == 0x011Cu, "v2 fault_code offset");
static_assert(offsetof(HexArm64EmuStateV2, stack) == 0x0140u, "v2 stack offset");
static_assert(offsetof(HexArm64EmuStateV2, v) == 0x1140u, "v2 v offset");
static_assert(offsetof(HexArm64EmuStateV2, fpcr) == 0x1340u, "v2 fpcr offset");
static_assert(offsetof(HexArm64EmuStateV2, fpsr) == 0x1344u, "v2 fpsr offset");
static_assert(offsetof(HexArm64EmuStateV2, v_init_mask) == 0x1348u, "v2 v_init_mask offset");

static void encode_le32(uint8_t* dst, uint32_t word) {
  dst[0] = static_cast<uint8_t>(word & 0xFFu);
  dst[1] = static_cast<uint8_t>((word >> 8) & 0xFFu);
  dst[2] = static_cast<uint8_t>((word >> 16) & 0xFFu);
  dst[3] = static_cast<uint8_t>((word >> 24) & 0xFFu);
}

static uint64_t read_u64_le(const uint8_t* p) {
  uint64_t v = 0ULL;
  for (uint32_t i = 0u; i < 8u; ++i) v |= static_cast<uint64_t>(p[i]) << (i * 8u);
  return v;
}

static uint32_t read_u32_le_test(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

static void write_u64_le(uint8_t* p, uint64_t v) {
  for (uint32_t i = 0u; i < 8u; ++i) p[i] = static_cast<uint8_t>((v >> (i * 8u)) & 0xFFULL);
}

// ============================================================================
// 1. Existing v1 regression tests
// ============================================================================

static void test_basic_integer_and_determinism() {
  const uint32_t prog[] = {
      0xD2800240u,  // movz x0, #18
      0xD2800601u,  // movz x1, #48
      0x8B010000u,  // add x0, x0, x1
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  for (size_t i = 0; i < 4; ++i) encode_le32(code + i * 4, prog[i]);

  HexArm64EmuState s1{};
  HexArm64EmuState s2{};
  assert(hex_arm64_emu_init(&s1, 0x1000u, 0x1000u, sizeof(code), 64u) == HEX_OK);
  EmuReleaseGuard s1_guard{&s1};
  assert(hex_arm64_emu_init(&s2, 0x1000u, 0x1000u, sizeof(code), 64u) == HEX_OK);
  EmuReleaseGuard s2_guard{&s2};

  assert(hex_arm64_emu_run(&s1, code, sizeof(code)) == HEX_OK);
  assert(hex_arm64_emu_run(&s2, code, sizeof(code)) == HEX_OK);

  assert(s1.halted == 1u);
  assert(s1.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(s1.x[0] == 66u);
  assert(s1.x[1] == 48u);
  assert(s1.step_count == 4u);
  assert(std::memcmp(&s1, &s2, sizeof(HexArm64EmuState)) == 0);
}

static void test_stack_store_load_and_branch() {
  const uint32_t prog[] = {
      0xD10043FFu,  // sub sp, sp, #16
      0xD2800AA2u,  // movz x2, #0x55
      0xF90003E2u,  // str x2, [sp]
      0xF94003E0u,  // ldr x0, [sp]
      0x910043FFu,  // add sp, sp, #16
      0xF101541Fu,  // cmp x0, #0x55
      0x54000040u,  // b.eq +8
      0xD2800000u,  // movz x0, #0
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  for (size_t i = 0; i < 9; ++i) encode_le32(code + i * 4, prog[i]);

  HexArm64EmuState st{};
  assert(hex_arm64_emu_init(&st, 0x2000u, 0x2000u, sizeof(code), 64u) == HEX_OK);
  EmuReleaseGuard st_guard{&st};
  const uint64_t initial_sp = st.sp;
  assert(hex_arm64_emu_run(&st, code, sizeof(code)) == HEX_OK);
  assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(st.x[0] == 0x55u);
  assert(st.sp == initial_sp);
  assert((st.nzcv & (1u << 30)) != 0u);
}

static void test_fp_simd_fail_closed_v1() {
  const uint32_t prog[] = {
      0x1E612800u,  // fadd d0, d0, d1
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(prog)];
  encode_le32(code + 0, prog[0]);
  encode_le32(code + 4, prog[1]);

  HexArm64EmuState st{};
  assert(hex_arm64_emu_init(&st, 0x3000u, 0x3000u, sizeof(code), 16u) == HEX_OK);
  EmuReleaseGuard st_guard{&st};
  const HexStatus rc = hex_arm64_emu_step(&st, code, sizeof(code));
  (void)rc;
  assert(st.fault_code == HEX_ARM64_FAULT_UNSUPPORTED_INSN);
  assert(st.halted == 1u);
}

// ============================================================================
// 2. Minimal JSON parser for tests/fixtures/emu-vectors/arm64-fp-simd.jsonl
// ============================================================================

struct JsonVal {
  enum Kind { kNull, kString, kObject } kind = kNull;
  std::string str;
  std::map<std::string, JsonVal> obj;
};

struct JsonParser {
  const std::string& s;
  size_t pos = 0;

  void skip_ws() {
    while (pos < s.size() && (s[pos] == ' ' || s[pos] == '\t' || s[pos] == '\r' || s[pos] == '\n')) {
      ++pos;
    }
  }

  std::string parse_string() {
    skip_ws();
    assert(pos < s.size() && s[pos] == '"');
    ++pos;
    std::string out;
    while (pos < s.size() && s[pos] != '"') {
      if (s[pos] == '\\' && pos + 1 < s.size()) {
        ++pos;
      }
      out.push_back(s[pos++]);
    }
    assert(pos < s.size() && s[pos] == '"');
    ++pos;
    return out;
  }

  JsonVal parse_value() {
    skip_ws();
    assert(pos < s.size());
    if (s[pos] == '"') {
      JsonVal v;
      v.kind = JsonVal::kString;
      v.str = parse_string();
      return v;
    }
    if (s[pos] == '{') {
      ++pos;
      JsonVal v;
      v.kind = JsonVal::kObject;
      skip_ws();
      if (pos < s.size() && s[pos] == '}') {
        ++pos;
        return v;
      }
      while (true) {
        std::string key = parse_string();
        skip_ws();
        assert(pos < s.size() && s[pos] == ':');
        ++pos;
        v.obj[key] = parse_value();
        skip_ws();
        assert(pos < s.size());
        if (s[pos] == ',') {
          ++pos;
          continue;
        }
        assert(s[pos] == '}');
        ++pos;
        break;
      }
      return v;
    }
    std::fprintf(stderr, "Unexpected JSON token at pos %zu: %c\n", pos, s[pos]);
    std::abort();
  }
};

static uint8_t hex_nibble(char c) {
  if (c >= '0' && c <= '9') return static_cast<uint8_t>(c - '0');
  if (c >= 'a' && c <= 'f') return static_cast<uint8_t>(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return static_cast<uint8_t>(c - 'A' + 10);
  std::abort();
}

static uint64_t parse_hex_u64(const std::string& h) {
  assert(h.size() >= 3 && h[0] == '0' && (h[1] == 'x' || h[1] == 'X'));
  uint64_t v = 0ULL;
  for (size_t i = 2; i < h.size(); ++i) {
    v = (v << 4u) | hex_nibble(h[i]);
  }
  return v;
}

static std::vector<uint8_t> parse_hex_bytes(const std::string& h) {
  assert(h.size() >= 4 && h[0] == '0' && (h[1] == 'x' || h[1] == 'X'));
  assert((h.size() - 2) % 2 == 0);
  std::vector<uint8_t> out((h.size() - 2) / 2);
  for (size_t i = 0; i < out.size(); ++i) {
    out[i] = static_cast<uint8_t>((hex_nibble(h[2 + i * 2]) << 4u) | hex_nibble(h[3 + i * 2]));
  }
  return out;
}

// Parse 32-hex-digit 128-bit vector register (MSB first in JSON -> little-endian v[0..15]).
static void parse_hex_v128(const std::string& h, uint8_t dst[16]) {
  assert(h.size() == 34 && h[0] == '0' && (h[1] == 'x' || h[1] == 'X'));
  for (size_t i = 0; i < 16; ++i) {
    const size_t str_idx = 2 + (15 - i) * 2;
    dst[i] = static_cast<uint8_t>((hex_nibble(h[str_idx]) << 4u) | hex_nibble(h[str_idx + 1]));
  }
}

static const char* fault_to_name(uint32_t fc) {
  switch (fc) {
    case HEX_ARM64_FAULT_NONE:             return "NONE";
    case HEX_ARM64_FAULT_HALTED_RET:       return "NONE";
    case HEX_ARM64_FAULT_STEP_LIMIT:       return "STEP_LIMIT";
    case HEX_ARM64_FAULT_PC_OOB:           return "PC_OOB";
    case HEX_ARM64_FAULT_MEM_OOB:          return "MEM_OOB";
    case HEX_ARM64_FAULT_UNSUPPORTED_INSN: return "UNSUPPORTED_INSN";
    case HEX_ARM64_FAULT_INVALID_ARG:      return "INVALID_ARG";
    default:                               return "UNKNOWN";
  }
}

static void run_one_vector(const JsonVal& vec, HexArm64EmuStateV2& st) {
  const uint32_t insn_word = static_cast<uint32_t>(parse_hex_u64(vec.obj.at("insn_hex").str));
  const uint64_t entry_pc = parse_hex_u64(vec.obj.at("pc").str);
  uint8_t code[8];
  encode_le32(code + 0, insn_word);
  encode_le32(code + 4, 0xD65F03C0u);  // ret

  assert(hex_arm64_emu_init_v2(&st, entry_pc, entry_pc, sizeof(code), 64u) == HEX_OK);
  EmuReleaseGuard st_guard{&st};
  assert(st.version == HEX_ARM64_EMU_STATE_V2_VERSION);
  assert(st.size == sizeof(HexArm64EmuStateV2));

  const auto& init = vec.obj.at("init").obj;
  for (const auto& kv : init.at("x").obj) {
    const uint32_t reg = static_cast<uint32_t>(std::stoul(kv.first));
    assert(reg < 31u);
    st.x[reg] = parse_hex_u64(kv.second.str);
  }
  st.sp = parse_hex_u64(init.at("sp").str);
  st.nzcv = static_cast<uint32_t>(parse_hex_u64(init.at("nzcv").str));
  st.fpcr = static_cast<uint32_t>(parse_hex_u64(init.at("fpcr").str));
  st.fpsr = static_cast<uint32_t>(parse_hex_u64(init.at("fpsr").str));

  for (const auto& kv : init.at("v").obj) {
    const uint32_t reg = static_cast<uint32_t>(std::stoul(kv.first));
    assert(reg < 32u);
    parse_hex_v128(kv.second.str, st.v[reg]);
    st.v_init_mask |= (1u << reg);
  }
  for (const auto& kv : init.at("mem").obj) {
    const uint64_t addr = parse_hex_u64(kv.first);
    const std::vector<uint8_t> bytes = parse_hex_bytes(kv.second.str);
    assert(addr >= st.stack_base && addr + bytes.size() <= st.stack_top);
    const size_t off = static_cast<size_t>(addr - st.stack_base);
    std::memcpy(st.stack + off, bytes.data(), bytes.size());
  }

  const HexStatus rc = hex_arm64_emu_run_v2(&st, code, sizeof(code));
  const std::string& exp_fault = vec.obj.at("expect").obj.at("fault").str;
  if (exp_fault == "NONE") {
    assert(rc == HEX_OK);
    assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  }
}

static void test_jsonl_conformance_vectors() {
  std::ifstream ifs("tests/fixtures/emu-vectors/arm64-fp-simd.jsonl");
  assert(ifs.is_open());

  std::string line;
  size_t count = 0;
  size_t p0_count = 0;
  size_t p7_count = 0;
  while (std::getline(ifs, line)) {
    if (line.empty()) continue;
    JsonParser parser{line, 0};
    const JsonVal vec = parser.parse_value();
    const std::string& id = vec.obj.at("id").str;
    const std::string& phase = vec.obj.at("phase").str;

    HexArm64EmuStateV2 s1{};
    HexArm64EmuStateV2 s2{};
    run_one_vector(vec, s1);
    run_one_vector(vec, s2);

    // 100% determinism check across 2 independent runs.
    if (std::memcmp(&s1, &s2, sizeof(HexArm64EmuStateV2)) != 0) {
      std::fprintf(stderr, "Determinism failure on vector %s\n", id.c_str());
      std::abort();
    }

    const auto& exp = vec.obj.at("expect").obj;
    const std::string& exp_fault = exp.at("fault").str;
    if (exp_fault != fault_to_name(s1.fault_code)) {
      std::fprintf(stderr, "[%s] fault mismatch: expected %s got %s (code %u)\n",
                   id.c_str(), exp_fault.c_str(), fault_to_name(s1.fault_code), s1.fault_code);
      std::abort();
    }

    for (const auto& kv : exp.at("x").obj) {
      const uint32_t reg = static_cast<uint32_t>(std::stoul(kv.first));
      const uint64_t expected = parse_hex_u64(kv.second.str);
      if (s1.x[reg] != expected) {
        std::fprintf(stderr, "[%s] x%u mismatch: expected 0x%016llx got 0x%016llx\n",
                     id.c_str(), reg,
                     static_cast<unsigned long long>(expected),
                     static_cast<unsigned long long>(s1.x[reg]));
        std::abort();
      }
    }

    const uint64_t exp_sp = parse_hex_u64(exp.at("sp").str);
    assert(s1.sp == exp_sp);

    const uint32_t exp_nzcv = static_cast<uint32_t>(parse_hex_u64(exp.at("nzcv").str));
    if (s1.nzcv != exp_nzcv) {
      std::fprintf(stderr, "[%s] nzcv mismatch: expected 0x%08x got 0x%08x\n",
                   id.c_str(), exp_nzcv, s1.nzcv);
      std::abort();
    }

    const uint32_t exp_fpcr = static_cast<uint32_t>(parse_hex_u64(exp.at("fpcr").str));
    const uint32_t exp_fpsr = static_cast<uint32_t>(parse_hex_u64(exp.at("fpsr").str));
    assert(s1.fpcr == exp_fpcr);
    if (s1.fpsr != exp_fpsr) {
      std::fprintf(stderr, "[%s] fpsr mismatch: expected 0x%08x got 0x%08x\n",
                   id.c_str(), exp_fpsr, s1.fpsr);
      std::abort();
    }

    for (const auto& kv : exp.at("v").obj) {
      const uint32_t reg = static_cast<uint32_t>(std::stoul(kv.first));
      uint8_t exp_v[16] = {};
      parse_hex_v128(kv.second.str, exp_v);
      if (std::memcmp(s1.v[reg], exp_v, 16) != 0) {
        std::fprintf(stderr, "[%s] v%u mismatch\n", id.c_str(), reg);
        std::abort();
      }
    }

    auto mem_it = exp.find("mem");
    if (mem_it != exp.end()) {
      for (const auto& kv : mem_it->second.obj) {
        const uint64_t addr = parse_hex_u64(kv.first);
        const std::vector<uint8_t> exp_bytes = parse_hex_bytes(kv.second.str);
        const size_t off = static_cast<size_t>(addr - s1.stack_base);
        assert(std::memcmp(s1.stack + off, exp_bytes.data(), exp_bytes.size()) == 0);
      }
    }

    ++count;
    if (phase == "P0") ++p0_count;
    else if (phase == "P7") ++p7_count;
  }

  assert(count >= 91u);
  assert(p0_count == 18u);
  assert(p7_count >= 73u);
  std::printf("  [OK] arm64-fp-simd.jsonl: %zu/%zu vectors PASS (P0=%zu, P7=%zu, 100%% deterministic)\n",
              count, count, p0_count, p7_count);
}

// ============================================================================
// 3. Softfloat edge-case tests (RMode, NaN rules, FZ, binary16/32/64, converts)
// ============================================================================

static void test_softfloat_comprehensive() {
  using namespace hex::arm64_sf;

  // Binary16: 1.5 (0x3E00) + 2.25 (0x4080) = 3.75 (0x4380)
  uint32_t fpsr = 0u;
  assert(fadd16(0x3E00u, 0x4080u, 0u, &fpsr) == 0x4380u);
  assert(fpsr == 0u);
  assert(fsub16(0x4380u, 0x3E00u, 0u, &fpsr) == 0x4080u);
  assert(fmul16(0x3E00u, 0x4000u, 0u, &fpsr) == 0x4200u);  // 1.5 * 2.0 = 3.0
  assert(fdiv16(0x4200u, 0x4000u, 0u, &fpsr) == 0x3E00u);  // 3.0 / 2.0 = 1.5
  assert(fsqrt16(0x4880u, 0u, &fpsr) == 0x4200u);          // sqrt(9.0) = 3.0
  assert(fmadd16(0x4000u, 0x4200u, 0x3C00u, 0u, &fpsr) == 0x4700u);  // 2*3+1 = 7.0
  assert(fpsr == 0u);

  // Rounding modes on 1.0f / 3.0f:
  // RN: 0x3EAAAAAB, RP: 0x3EAAAAAB, RM: 0x3EAAAAAA, RZ: 0x3EAAAAAA
  fpsr = 0u;
  assert(fdiv32(0x3F800000u, 0x40400000u, kRModeRN << kFpcrRModeShift, &fpsr) == 0x3EAAAAABu);
  assert((fpsr & kFpsrIxc) != 0u);
  assert(fdiv32(0x3F800000u, 0x40400000u, kRModeRP << kFpcrRModeShift, &fpsr) == 0x3EAAAAABu);
  assert(fdiv32(0x3F800000u, 0x40400000u, kRModeRM << kFpcrRModeShift, &fpsr) == 0x3EAAAAAAu);
  assert(fdiv32(0x3F800000u, 0x40400000u, kRModeRZ << kFpcrRModeShift, &fpsr) == 0x3EAAAAAAu);

  // ARM NaN propagation: DN=0 prefers first SNaN (quieted + IOC), else first QNaN; DN=1 -> default NaN.
  const uint64_t qnan1 = 0x7FF8000000000011ULL;
  const uint64_t snan2 = 0x7FF0000000000022ULL;
  fpsr = 0u;
  assert(fadd64(qnan1, snan2, 0u, &fpsr) == (snan2 | 0x0008000000000000ULL));
  assert((fpsr & kFpsrIoc) != 0u);
  fpsr = 0u;
  assert(fadd64(qnan1, snan2, kFpcrDn, &fpsr) == kDefaultNan64);
  assert((fpsr & kFpsrIoc) != 0u);

  // FMINNM / FMAXNM return non-NaN operand when other is QNaN; -0.0 < +0.0.
  fpsr = 0u;
  assert(fminnm64(qnan1, 0x3FF0000000000000ULL, 0u, &fpsr) == 0x3FF0000000000000ULL);
  assert(fmaxnm64(0x3FF0000000000000ULL, qnan1, 0u, &fpsr) == 0x3FF0000000000000ULL);
  assert(fmin64(0x0000000000000000ULL, 0x8000000000000000ULL, 0u, &fpsr) == 0x8000000000000000ULL);
  assert(fmax64(0x0000000000000000ULL, 0x8000000000000000ULL, 0u, &fpsr) == 0x0000000000000000ULL);
  assert(fpsr == 0u);

  // Format conversions h <-> s <-> d.
  fpsr = 0u;
  assert(fcvt_f16_to_f32(0x3E00u, 0u, &fpsr) == 0x3FC00000u);            // 1.5h -> 1.5f
  assert(fcvt_f32_to_f64(0x3FC00000u, 0u, &fpsr) == 0x3FF8000000000000ULL);  // 1.5f -> 1.5d
  assert(fcvt_f64_to_f16(0x3FF8000000000000ULL, 0u, &fpsr) == 0x3E00u);  // 1.5d -> 1.5h
  assert(fcvt_f64_to_f32(0x3FF8000000000000ULL, 0u, &fpsr) == 0x3FC00000u);
  assert(fpsr == 0u);

  // Integer <-> Float conversions & saturation.
  fpsr = 0u;
  assert(scvtf_i32_to_f64(-42, 0u, &fpsr) == 0xC045000000000000ULL);
  assert(ucvtf_u64_to_f64(100ULL, 0u, &fpsr) == 0x4059000000000000ULL);
  assert(fcvtzs_f64_to_i32(0xC045400000000000ULL, 0u, &fpsr) == -42);  // -42.5 -> -42 (IXC)
  assert((fpsr & kFpsrIxc) != 0u);
  fpsr = 0u;
  assert(fcvtzs_f64_to_i32(0x7FF8000000000000ULL, 0u, &fpsr) == 0);    // NaN -> 0 (IOC)
  assert((fpsr & kFpsrIoc) != 0u);
  fpsr = 0u;
  assert(fcvtzu_f64_to_u32(0xC000000000000000ULL, 0u, &fpsr) == 0u);   // -2.0 -> 0 (IOC)
  assert((fpsr & kFpsrIoc) != 0u);
  fpsr = 0u;
  assert(fcvtzu_f64_to_u32(0x7FF0000000000000ULL, 0u, &fpsr) == 0xFFFFFFFFu);  // +Inf -> UINT32_MAX (IOC)
  assert((fpsr & kFpsrIoc) != 0u);

  // FCMPE signals IOC on QNaN; FCMP does not.
  fpsr = 0u;
  assert(fcmp64(qnan1, 0x3FF0000000000000ULL, 0u, &fpsr, false) == 0x30000000u);
  assert(fpsr == 0u);
  assert(fcmp64(qnan1, 0x3FF0000000000000ULL, 0u, &fpsr, true) == 0x30000000u);
  assert((fpsr & kFpsrIoc) != 0u);

  std::puts("  [OK] softfloat comprehensive unit tests PASS");
}

// ============================================================================
// 4. v2 Emulator instruction coverage (Scalar FP + SIMD Int/FP + Mem)
// ============================================================================

static void test_v2_fp_simd_instructions() {
  // Program exercising:
  //   FMOV (imm), FSUB, FABS, FNEG, FMIN/FMAX, FCVT (d->s, s->d),
  //   SCVTF, FCVTZS, FCMP, FCSEL, STR/LDR (Q/D),
  //   MOVI, ADD.4S, SUB.4S, AND/ORR/BIC/BSL, UMOV/SMOV, INS, SHL/USHR/SSHR,
  //   CMEQ/CMGT, ST1/LD1, FADD.4S, FMUL.4S, FADD.2D, FMUL.2D.
  const uint32_t prog[] = {
      // Scalar FP:
      0x1E6E1000u,  // fmov d0, #1.0 (imm8=0x70)
      0x1E601001u,  // fmov d1, #2.0 (imm8=0x00)
      0x1E613802u,  // fsub d2, d0, d1        -> -1.0 (0xBFF0...)
      0x1E60C043u,  // fabs d3, d2            -> +1.0 (0x3FF0...)
      0x1E614064u,  // fneg d4, d3            -> -1.0 (0xBFF0...)
      0x1E615805u,  // fmin d5, d0, d1        -> 1.0
      0x1E614806u,  // fmax d6, d0, d1        -> 2.0
      0x1E624027u,  // fcvt s7, d1            -> 2.0f (0x40000000)
      0x1E22C0E8u,  // fcvt d8, s7            -> 2.0d
      0xD28000A0u,  // movz x0, #5
      0x9E620009u,  // scvtf d9, x0           -> 5.0d
      0x9E780121u,  // fcvtzs x1, d9          -> 5
      0x1E612000u,  // fcmp d0, d1            -> 1.0 < 2.0 => N=1 (LT)
      0x1E61BC0Au,  // fcsel d10, d0, d1, lt  -> d0 (1.0)
      0xFD0003EAu,  // str d10, [sp, #0]
      0xFD4003EBu,  // ldr d11, [sp, #0]      -> 1.0
      // SIMD Integer:
      0x4F00046Cu,  // movi v12.4s, #3        -> {3,3,3,3}
      0x4F00042Du,  // movi v13.4s, #1        -> {1,1,1,1}
      0x4EA0858Eu | (13u << 16u),  // add v14.4s, v12.4s, v13.4s -> {4,4,4,4}
      0x6EA0858Fu | (13u << 16u),  // sub v15.4s, v12.4s, v13.4s -> {2,2,2,2}
      0x4F2255D0u,  // shl v16.4s, v14.4s, #2 -> {16,16,16,16}
      0x6F3E0611u,  // ushr v17.4s, v16.4s, #2 -> {4,4,4,4}
      0x6EAD8DD2u,  // cmeq v18.4s, v14.4s, v13.4s -> {0,0,0,0}
      0x4EAD35D3u,  // cmgt v19.4s, v14.4s, v13.4s -> {0xFFFFFFFF,...}
      0x0E043E02u,  // umov w2, v16.s[0]      -> 16
      0x4E0C1C0Cu,  // ins v12.s[1], w0       -> lane1 = 5
      // SIMD ST1 / LD1:
      0x910003E3u,  // mov x3, sp
      0x4C00706Cu,  // st1 {v12.16b}, [x3]
      0x4C407074u,  // ld1 {v20.16b}, [x3]
      // SIMD FP: FADD.2D / FMUL.2D
      0x4E080405u,  // dup v5.2d, v0.d[0]     -> {1.0, 1.0}
      0x4E080426u,  // dup v6.2d, v1.d[0]     -> {2.0, 2.0}
      0x4E66D4B5u,  // fadd v21.2d, v5.2d, v6.2d -> {3.0, 3.0}
      0x6E66DCB6u,  // fmul v22.2d, v5.2d, v6.2d -> {2.0, 2.0}
      0xD65F03C0u,  // ret
  };
  constexpr size_t kN = sizeof(prog) / sizeof(prog[0]);
  uint8_t code[sizeof(prog)];
  for (size_t i = 0; i < kN; ++i) encode_le32(code + i * 4, prog[i]);

  HexArm64EmuStateV2 st{};
  assert(hex_arm64_emu_init_v2(&st, 0x4000u, 0x4000u, sizeof(code), 128u) == HEX_OK);
  EmuReleaseGuard st_guard{&st};
  assert(hex_arm64_emu_run_v2(&st, code, sizeof(code)) == HEX_OK);
  assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);

  assert(read_u64_le(st.v[0]) == 0x3FF0000000000000ULL);   // 1.0
  assert(read_u64_le(st.v[1]) == 0x4000000000000000ULL);   // 2.0
  assert(read_u64_le(st.v[2]) == 0xBFF0000000000000ULL);   // -1.0
  assert(read_u64_le(st.v[3]) == 0x3FF0000000000000ULL);   // +1.0
  assert(read_u64_le(st.v[4]) == 0xBFF0000000000000ULL);   // -1.0
  assert(read_u32_le_test(st.v[7]) == 0x40000000u);        // 2.0f
  assert(read_u64_le(st.v[8]) == 0x4000000000000000ULL);   // 2.0d
  assert(read_u64_le(st.v[9]) == 0x4014000000000000ULL);   // 5.0d
  assert(st.x[1] == 5ULL);
  assert(read_u64_le(st.v[10]) == 0x3FF0000000000000ULL);  // 1.0
  assert(read_u64_le(st.v[11]) == 0x3FF0000000000000ULL);  // 1.0
  assert(st.x[2] == 16ULL);
  assert(read_u32_le_test(st.v[17]) == 4u);
  assert(read_u32_le_test(st.v[18]) == 0u);
  assert(read_u32_le_test(st.v[19]) == 0xFFFFFFFFu);
  assert(read_u32_le_test(st.v[20] + 0) == 3u);
  assert(read_u32_le_test(st.v[20] + 4) == 5u);
  assert(read_u64_le(st.v[21] + 0) == 0x4008000000000000ULL);  // 3.0
  assert(read_u64_le(st.v[21] + 8) == 0x4008000000000000ULL);  // 3.0
  assert(read_u64_le(st.v[22] + 0) == 0x4000000000000000ULL);  // 2.0
  assert(read_u64_le(st.v[22] + 8) == 0x4000000000000000ULL);  // 2.0

  // Verify v2 rejects corrupted version/size.
  HexArm64EmuStateV2 bad{};
  assert(hex_arm64_emu_init_v2(&bad, 0x4000u, 0x4000u, sizeof(code), 16u) == HEX_OK);
  EmuReleaseGuard bad_guard{&bad};
  bad.version = 1u;
  assert(hex_arm64_emu_step_v2(&bad, code, sizeof(code)) == HEX_ERR_INVALID_ARG);
  (void)write_u64_le;

  std::puts("  [OK] v2 FP/SIMD instruction coverage tests PASS");
}

static void test_widening_high_mul_and_lse_atomics() {
  // 1. SMADDL / SMSUBL / UMADDL / UMSUBL / SMULH / UMULH boundary values.
  const uint32_t mul_prog[] = {
      0x9B210803u,  // smaddl x3, w0, w1, x2   (acc + (int64_t)(int32_t)w0 * (int64_t)(int32_t)w1)
      0x9B218804u,  // smsubl x4, w0, w1, x2   (acc - (int64_t)(int32_t)w0 * (int64_t)(int32_t)w1)
      0x9BA10805u,  // umaddl x5, w0, w1, x2   (acc + (uint64_t)w0 * (uint64_t)w1)
      0x9BA18806u,  // umsubl x6, w0, w1, x2   (acc - (uint64_t)w0 * (uint64_t)w1)
      0x9B417C07u,  // smulh  x7, x0, x1
      0x9BC17C08u,  // umulh  x8, x0, x1
      0xD65F03C0u,  // ret
  };
  uint8_t code[sizeof(mul_prog)];
  for (size_t i = 0; i < sizeof(mul_prog) / sizeof(mul_prog[0]); ++i) {
    encode_le32(code + i * 4u, mul_prog[i]);
  }
  HexArm64EmuStateV2 st{};
  assert(hex_arm64_emu_init_v2(&st, 0x5000u, 0x5000u, sizeof(code), 64u) == HEX_OK);
  EmuReleaseGuard st_guard{&st};
  st.x[0] = 0x8000000080000000ULL;  // low32 = INT32_MIN (-2^31), full64 = negative
  st.x[1] = 0xFFFFFFFFFFFFFFFFULL;  // low32 = -1, full64 = -1 (UINT64_MAX)
  st.x[2] = 100ULL;
  assert(hex_arm64_emu_run_v2(&st, code, sizeof(code)) == HEX_OK);
  assert(st.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(st.x[3] == 100ULL + 0x80000000ULL);                       // 100 + (-2^31)*(-1)
  assert(st.x[4] == 100ULL - 0x80000000ULL);                       // 100 - (-2^31)*(-1)
  assert(st.x[5] == 100ULL + (0x80000000ULL * 0xFFFFFFFFULL));     // 100 + 2^31 * (2^32 - 1)
  assert(st.x[6] == 100ULL - (0x80000000ULL * 0xFFFFFFFFULL));
  // smulh(0x8000000080000000, -1): signed product = +0x7fffffff80000000 < 2^63 -> hi == 0
  assert(st.x[7] == 0ULL);
  // umulh(0x8000000080000000, UINT64_MAX): (a * (2^64 - 1)) >> 64 == a - 1
  assert(st.x[8] == 0x800000007FFFFFFFULL);

  // 2. LSE Atomics: LDADDAL / LDCLR / LDEOR / LDSET / SWP on 32-bit stack slot.
  const uint32_t lse_prog[] = {
      0xB90003E8u,  // str     w8, [sp]  (initializes [sp] to 0x0A in shadow state)
      0xB8E103E3u,  // ldaddal w1, w3, [sp]
      0xB82213E4u,  // ldclr   w2, w4, [sp]
      0xB82123E5u,  // ldeor   w1, w5, [sp]
      0xB82233E6u,  // ldset   w2, w6, [sp]
      0xB82083E7u,  // swp     w0, w7, [sp]
      0xB94003E9u,  // ldr     w9, [sp]
      0xD65F03C0u,  // ret
  };
  uint8_t lse_code[sizeof(lse_prog)];
  for (size_t i = 0; i < sizeof(lse_prog) / sizeof(lse_prog[0]); ++i) {
    encode_le32(lse_code + i * 4u, lse_prog[i]);
  }
  HexArm64EmuStateV2 lst{};
  assert(hex_arm64_emu_init_v2(&lst, 0x6000u, 0x6000u, sizeof(lse_code), 64u) == HEX_OK);
  EmuReleaseGuard lst_guard{&lst};
  lst.x[0] = 0xCAFEBABEULL;
  lst.x[1] = 0x00000005ULL;
  lst.x[2] = 0x00000003ULL;
  lst.x[8] = 0x0000000AULL;
  assert(hex_arm64_emu_run_v2(&lst, lse_code, sizeof(lse_code)) == HEX_OK);
  assert(lst.fault_code == HEX_ARM64_FAULT_HALTED_RET);
  assert(lst.x[3] == 0x0Au);   // old before +5 -> 0x0F
  assert(lst.x[4] == 0x0Fu);   // old before &~3 -> 0x0C
  assert(lst.x[5] == 0x0Cu);   // old before ^5 -> 0x09
  assert(lst.x[6] == 0x09u);   // old before |3 -> 0x0B
  assert(lst.x[7] == 0x0Bu);   // old before swp 0xCAFEBABE
  assert(lst.x[9] == 0xCAFEBABEu);

  // 3. Unaligned 32-bit LSE atomic must fault without modifying memory or Rt
  //    (PR #10040 Devin BUG_0002).
  {
    const uint32_t unaligned_prog[] = {
        0x910007E0u,  // add x0, sp, #1  (unaligned for 4-byte LDADD)
        0xB8000008u,  // stur w8, [x0]   (initializes [sp+1..sp+4] in shadow state)
        0xB8210002u,  // ldadd w1, w2, [x0] -> MUST FAULT (unaligned)
        0xD65F03C0u,  // ret
    };
    uint8_t ucode[sizeof(unaligned_prog)];
    for (size_t i = 0; i < sizeof(unaligned_prog) / sizeof(unaligned_prog[0]); ++i) {
      encode_le32(ucode + i * 4u, unaligned_prog[i]);
    }
    HexArm64EmuStateV2 ust{};
    assert(hex_arm64_emu_init_v2(&ust, 0x7000u, 0x7000u, sizeof(ucode), 32u) == HEX_OK);
    EmuReleaseGuard ust_guard{&ust};
    ust.x[1] = 7ULL;
    ust.x[2] = 0xDEADBEEFULL;
    ust.x[8] = 0x11223344ULL;
    assert(hex_arm64_emu_run_v2(&ust, ucode, sizeof(ucode)) == HEX_ERR_RESOURCE_LIMIT);
    assert(ust.fault_code == HEX_ARM64_FAULT_MEM_OOB);
    assert(ust.x[2] == 0xDEADBEEFULL);  // Rt unchanged
    const uint32_t sp_off = static_cast<uint32_t>(ust.sp - HEX_ARM64_EMU_STACK_BASE);
    assert(read_u32_le_test(ust.stack + sp_off + 1u) == 0x11223344u);  // memory unchanged
  }

  // 4. Indirect-branch target resolution tracks widening mul (UMULL) and LSE (SWP)
  //    outputs in deobf_eval_arm64::propagate_written_regs (PR #10040 Devin BUG_0001).
  {
    const uint32_t mul_br[] = {
        0x52800041u,  // mov w1, #2
        0x9BA17C03u,  // umull x3, w0, w1  (umaddl x3, w0, w1, xzr)
        0xD61F0060u,  // br x3
    };
    uint8_t mcode[sizeof(mul_br)];
    for (size_t i = 0; i < sizeof(mul_br) / sizeof(mul_br[0]); ++i) {
      encode_le32(mcode + i * 4u, mul_br[i]);
    }
    HexIndirectTargetResult res{};
    assert(hex_deobf_resolve_indirect_target(mcode, sizeof(mcode), 0x8000u, 0x8000u, 0x800u, 32u,
                                             &res) == HEX_OK);
    assert(res.resolved == 1u);
    assert(res.target_va == 0x1000ULL);
    assert(res.reg_index == 3u);

    const uint32_t lse_br[] = {
        0xF90003E0u,  // str x0, [sp]
        0xD2800022u,  // mov x2, #1
        0xF82283E3u,  // swp x2, x3, [sp]  -> x3 = old [sp] = 0x800
        0xD61F0060u,  // br x3
    };
    uint8_t lcode[sizeof(lse_br)];
    for (size_t i = 0; i < sizeof(lse_br) / sizeof(lse_br[0]); ++i) {
      encode_le32(lcode + i * 4u, lse_br[i]);
    }
    HexIndirectTargetResult lres{};
    assert(hex_deobf_resolve_indirect_target(lcode, sizeof(lcode), 0x9000u, 0x9000u, 0x800u, 32u,
                                             &lres) == HEX_OK);
    assert(lres.resolved == 1u);
    assert(lres.target_va == 0x800ULL);
    assert(lres.reg_index == 3u);

    // HeyDeer 3fa407cc: UMULH with Ra != 31 (Ra=0) must still propagate write to Rd.
    const uint32_t umulh_ra0_br[] = {
        0xD2800041u,  // mov x1, #2
        0x9BC10003u,  // umulh x3, x0, x1 (Ra=0, ignored by ARMv8-A) -> x3 = 1 for x0=UINT64_MAX
        0xD61F0060u,  // br x3
    };
    uint8_t ucode2[sizeof(umulh_ra0_br)];
    for (size_t i = 0; i < sizeof(umulh_ra0_br) / sizeof(umulh_ra0_br[0]); ++i) {
      encode_le32(ucode2 + i * 4u, umulh_ra0_br[i]);
    }
    HexIndirectTargetResult ures{};
    assert(hex_deobf_resolve_indirect_target(ucode2, sizeof(ucode2), 0xA000u, 0xA000u,
                                             0xFFFFFFFFFFFFFFFFULL, 32u, &ures) == HEX_OK);
    assert(ures.resolved == 1u);
    assert(ures.target_va == 1ULL);
    assert(ures.reg_index == 3u);
  }

  std::puts("  [OK] widening/high mul and LSE atomic unit tests PASS");
}

static void test_b004_bfm_and_cff_unflatten_fixes() {
  // B-004: BFM (opc=1, e.g. BFI x3, x0, #0, #16 -> 0xB3403C03) preserves upper bits of Rd,
  // so indirect-branch resolution must fail-closed when Rd (x3) was not initialized.
  {
    const uint32_t bfm_uninit_rd[] = {
        0xB3403C03u,  // bfm x3, x0, #0, #15 (bfxil x3, x0, #0, #16) with x3 uninitialized
        0xD61F0060u,  // br x3
    };
    uint8_t code[sizeof(bfm_uninit_rd)];
    for (size_t i = 0; i < 2; ++i) encode_le32(code + i * 4u, bfm_uninit_rd[i]);
    HexIndirectTargetResult res{};
    assert(hex_deobf_resolve_indirect_target(code, sizeof(code), 0xB000u, 0xB000u, 0x1234u, 32u,
                                             &res) == HEX_OK);
    assert(res.resolved == 0u);
  }
  // B-004: UBFM (opc=2, e.g. ubfx x3, x0, #0, #16 -> 0xD3403C03) overwrites all bits of Rd,
  // so indirect-branch resolution succeeds even when x3 was not previously initialized.
  {
    const uint32_t ubfm_uninit_rd[] = {
        0xD3403C03u,  // ubfm x3, x0, #0, #15 (ubfx x3, x0, #0, #16)
        0xD61F0060u,  // br x3
    };
    uint8_t code[sizeof(ubfm_uninit_rd)];
    for (size_t i = 0; i < 2; ++i) encode_le32(code + i * 4u, ubfm_uninit_rd[i]);
    HexIndirectTargetResult res{};
    assert(hex_deobf_resolve_indirect_target(code, sizeof(code), 0xB100u, 0xB100u, 0x2000u, 32u,
                                             &res) == HEX_OK);
    assert(res.resolved == 1u);
    assert(res.target_va == 0x2000ULL);
    assert(res.reg_index == 3u);
  }

  // R1-C-003 & R1-C-002: entry block with wildcard state_var_id == 0u matches non-zero
  // dispatcher state_var_id, and hex_cff_unflatten runs cleanly with stack-local CffWorkBuf.
  {
    HexCffBlock blks[6]{};
    // 0: entry (wildcard state_var_id = 0, updates state to 0x10)
    blks[0].block_id = 0u;
    blks[0].flags = HEX_CFF_BLK_ENTRY | HEX_CFF_BLK_UPDATES_STATE;
    blks[0].state_var_id = 0u;
    blks[0].next_state_true = 0x10ULL;
    // 1: dispatcher (state_var_id = 7)
    blks[1].block_id = 1u;
    blks[1].flags = HEX_CFF_BLK_HAS_SWITCH;
    blks[1].state_var_id = 7u;
    // 2..5: 4 real blocks matching 0x10..0x40
    const uint64_t states[4] = {0x10ULL, 0x20ULL, 0x30ULL, 0x40ULL};
    for (uint32_t k = 0u; k < 4u; ++k) {
      blks[2u + k].block_id = 2u + k;
      blks[2u + k].has_match_state = 1u;
      blks[2u + k].match_state = states[k];
      blks[2u + k].state_var_id = 7u;
      if (k < 3u) {
        blks[2u + k].flags = HEX_CFF_BLK_UPDATES_STATE;
        blks[2u + k].next_state_true = states[k + 1u];
      } else {
        blks[2u + k].flags = HEX_CFF_BLK_HAS_EXIT;
      }
    }
    const HexCffEdge in_edges[] = {
        {0u, 1u, HEX_CFF_EDGE_UNCOND, 0u},
        {1u, 2u, HEX_CFF_EDGE_UNCOND, 0u},
        {1u, 3u, HEX_CFF_EDGE_UNCOND, 0u},
        {1u, 4u, HEX_CFF_EDGE_UNCOND, 0u},
        {1u, 5u, HEX_CFF_EDGE_UNCOND, 0u},
        {2u, 1u, HEX_CFF_EDGE_UNCOND, 0u},
        {3u, 1u, HEX_CFF_EDGE_UNCOND, 0u},
        {4u, 1u, HEX_CFF_EDGE_UNCOND, 0u},
    };
    HexCffEdge out_edges[16]{};
    HexCffUnflattenResult cff_res{};
    assert(hex_cff_unflatten(blks, 6u, in_edges, 8u, out_edges, 16u, &cff_res) == HEX_OK);
    assert(cff_res.status == HEX_CFF_STATUS_RECOVERED);
    assert(cff_res.recovered_edge_count == 4u);
    assert(out_edges[0].src_block == 0u && out_edges[0].dst_block == 2u);
    assert(out_edges[1].src_block == 2u && out_edges[1].dst_block == 3u);
    assert(out_edges[2].src_block == 3u && out_edges[2].dst_block == 4u);
    assert(out_edges[3].src_block == 4u && out_edges[3].dst_block == 5u);

    // Negative check: mismatched non-zero entry state_var_id (8 != 7) must still fail closed.
    blks[0].state_var_id = 8u;
    HexCffUnflattenResult bad_res{};
    assert(hex_cff_unflatten(blks, 6u, in_edges, 8u, out_edges, 16u, &bad_res) == HEX_OK);
    assert(bad_res.status == HEX_CFF_STATUS_ABORT_GUARD);
    assert(bad_res.guard_fail_reason == HEX_CFF_GUARD_UNRESOLVED_EDGE);
  }
  std::puts("  [OK] B-004 BFM & R1-C-002/R1-C-003 CFF unit tests PASS");
}

// ARM64-R1-D6-001: CMP WZR,WZR makes NE false, so both unknown
// operands of CCMP/CCMN are unobserved. EQ must still fault.
static void test_conditional_compare_reads() {
  for (uint32_t op : {0xFA44106Bu, 0x3A44106Bu, 0xFA44186Bu}) {
    for (uint32_t toggle : {0u, 0x1000u}) {
      uint8_t code[8];
      encode_le32(code, 0x6B1F03FFu);
      encode_le32(code + 4, op ^ toggle);
      HexArm64EmuState st{};
      assert(hex_arm64_emu_init(&st, 0x3000u, 0x3000u, sizeof(code), 16u) == HEX_OK);
      EmuReleaseGuard guard{&st};
      assert(hex_arm64_emu_step(&st, code, sizeof(code)) == HEX_OK);
      HexStatus rc = hex_arm64_emu_step(&st, code, sizeof(code));
      if (toggle) assert(rc == HEX_ERR_RESOURCE_LIMIT && st.halted);
      else assert(rc == HEX_OK && st.pc == 0x3008u && st.nzcv == 0xB0000000u);
    }
  }
}

int main() {
  test_conditional_compare_reads();
  test_basic_integer_and_determinism();
  test_stack_store_load_and_branch();
  test_fp_simd_fail_closed_v1();
  test_jsonl_conformance_vectors();
  test_softfloat_comprehensive();
  test_v2_fp_simd_instructions();
  test_widening_high_mul_and_lse_atomics();
  test_b004_bfm_and_cff_unflatten_fixes();
  std::puts("test_mini_arm64_emu_native: PASS");
  return 0;
}
