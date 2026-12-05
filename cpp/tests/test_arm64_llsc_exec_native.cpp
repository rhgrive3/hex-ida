// hex-native-timeout-ms: 240000
//
// Semantic check for the LL/SC retry-loop lowering: the C the backend prints for
// an AArch64 atomic read-modify-write / compare-and-swap is compiled with the
// host C compiler and run against the original C source (the reference), over
// a grid of values. Results, returned values and every byte of the target
// buffer (including guard bytes next to the element) must match. A two-thread
// counter run checks that the retry loop really is atomic.
//
// A host C compiler is required; absence is an infrastructure failure.
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <string>

#include <sys/stat.h>
#include <unistd.h>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {

alignas(64) uint8_t scratch[16 * 1024 * 1024];
alignas(64) uint8_t out_buf[8 * 1024 * 1024];

enum Kind { RMW_RET, RMW_RET_NOARG, RMW_VOID, CAS_VAL, CAS_PTR };

struct Case {
  const char* name;
  Kind kind;
  const char* elem;       // C element type
  const char* ref;        // reference implementation named `ref`
  const uint32_t* words;
  uint32_t count;
};

#define DEF(id, ...) static const uint32_t id[] = {__VA_ARGS__}
DEF(w_fadd, 0x885ffc08u, 0x0b010109u, 0x880afc09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u);
DEF(w_fadd_rlx, 0x885f7c08u, 0x11000509u, 0x880a7c09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u);
DEF(w_for8, 0x085ffc08u, 0x2a010109u, 0x080a7c09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u);
DEF(w_fand16, 0x485f7c08u, 0x0a010109u, 0x480afc09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u);
DEF(w_fxor, 0x885ffc08u, 0x4a010109u, 0x880afc09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u);
DEF(w_nand, 0x885ffc08u, 0x0a010109u, 0x2a2903e9u, 0x880afc09u, 0x35ffff8au, 0x2a0803e0u, 0xd65f03c0u);
DEF(w_fsub64, 0xaa0003e8u, 0xc85ffd00u, 0xcb010009u, 0xc80afd09u, 0x35ffffaau, 0xd65f03c0u);
DEF(w_xchg, 0xaa0003e8u, 0x885ffd00u, 0x8809fd01u, 0x35ffffc9u, 0xd65f03c0u);
DEF(w_xchg_void, 0x885ffc1fu, 0x8808fc01u, 0x35ffffc8u, 0xd65f03c0u);
DEF(w_cas, 0x885ffc08u, 0x6b01011fu, 0x540000a1u, 0x8808fc02u, 0x35ffff88u, 0x52800020u, 0xd65f03c0u, 0x2a1f03e0u,
    0xd5033f5fu, 0xd65f03c0u);
DEF(w_cas_rlx, 0xb9400029u, 0x885f7c08u, 0x6b09011fu, 0x540000c1u, 0x880a7c02u, 0x35ffff8au, 0x52800020u,
    0x360000a0u, 0x14000005u, 0x2a1f03e0u, 0xd5033f5fu, 0x37000040u, 0xb9000028u, 0xd65f03c0u);
DEF(w_cas64_rlx, 0xf9400029u, 0xc85f7c08u, 0xeb09011fu, 0x540000c1u, 0xc80a7c02u, 0x35ffff8au, 0x52800020u,
    0x360000a0u, 0x14000005u, 0x2a1f03e0u, 0xd5033f5fu, 0x37000040u, 0xf9000028u, 0xd65f03c0u);
DEF(w_cas8, 0x39400029u, 0x085ffc08u, 0x6b09011fu, 0x540000c1u, 0x080afc02u, 0x35ffff8au, 0x52800020u,
    0x360000a0u, 0x14000005u, 0x2a1f03e0u, 0xd5033f5fu, 0x37000040u, 0x39000028u, 0xd65f03c0u);

#define N(a) static_cast<uint32_t>(sizeof(a) / sizeof((a)[0]))
const Case kCases[] = {
    {"fadd32", RMW_RET, "uint32_t", "static uint32_t ref(uint32_t* p, uint32_t v) { return __atomic_fetch_add(p, v, __ATOMIC_SEQ_CST); }", w_fadd, N(w_fadd)},
    {"fadd32_relaxed1", RMW_RET_NOARG, "uint32_t", "static uint32_t ref(uint32_t* p) { return __atomic_fetch_add(p, 1, __ATOMIC_RELAXED); }", w_fadd_rlx, N(w_fadd_rlx)},
    {"for8", RMW_RET, "uint8_t", "static uint8_t ref(uint8_t* p, uint8_t v) { return __atomic_fetch_or(p, v, __ATOMIC_ACQUIRE); }", w_for8, N(w_for8)},
    {"fand16", RMW_RET, "uint16_t", "static uint16_t ref(uint16_t* p, uint16_t v) { return __atomic_fetch_and(p, v, __ATOMIC_RELEASE); }", w_fand16, N(w_fand16)},
    {"fxor32", RMW_RET, "uint32_t", "static uint32_t ref(uint32_t* p, uint32_t v) { return __atomic_fetch_xor(p, v, __ATOMIC_SEQ_CST); }", w_fxor, N(w_fxor)},
    {"nand32", RMW_RET, "uint32_t", "static uint32_t ref(uint32_t* p, uint32_t v) { return __atomic_fetch_nand(p, v, __ATOMIC_SEQ_CST); }", w_nand, N(w_nand)},
    {"fsub64", RMW_RET, "uint64_t", "static uint64_t ref(uint64_t* p, uint64_t v) { return __atomic_fetch_sub(p, v, __ATOMIC_ACQ_REL); }", w_fsub64, N(w_fsub64)},
    {"xchg32", RMW_RET, "uint32_t", "static uint32_t ref(uint32_t* p, uint32_t v) { return __atomic_exchange_n(p, v, __ATOMIC_SEQ_CST); }", w_xchg, N(w_xchg)},
    {"xchg32_void", RMW_VOID, "uint32_t", "static void ref(uint32_t* p, uint32_t v) { __atomic_exchange_n(p, v, __ATOMIC_SEQ_CST); }", w_xchg_void, N(w_xchg_void)},
    {"cas32", CAS_VAL, "uint32_t", "static int ref(uint32_t* p, uint32_t e, uint32_t d) { return __atomic_compare_exchange_n(p, &e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); }", w_cas, N(w_cas)},
    {"cas32_inout_relaxed", CAS_PTR, "uint32_t", "static int ref(uint32_t* p, uint32_t* e, uint32_t d) { return __atomic_compare_exchange_n(p, e, d, 0, __ATOMIC_RELAXED, __ATOMIC_RELAXED); }", w_cas_rlx, N(w_cas_rlx)},
    {"cas64_inout_relaxed", CAS_PTR, "uint64_t", "static int ref(uint64_t* p, uint64_t* e, uint64_t d) { return __atomic_compare_exchange_n(p, e, d, 0, __ATOMIC_RELAXED, __ATOMIC_RELAXED); }", w_cas64_rlx, N(w_cas64_rlx)},
    {"cas8_inout", CAS_PTR, "uint8_t", "static int ref(uint8_t* p, uint8_t* e, uint8_t d) { return __atomic_compare_exchange_n(p, e, d, 0, __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST); }", w_cas8, N(w_cas8)},
};

const char* kPrologue =
    "#include <stdint.h>\n#include <stdio.h>\n#include <string.h>\n";

const char* kValues =
    "static const uint64_t vals[] = {0,1,2,0x7f,0x80,0xff,0x7fff,0x8000,0xffff,0x7fffffffULL,0x80000000ULL,"
    "0xffffffffULL,0x123456789abcdef0ULL,0xffffffffffffffffULL};\n"
    "#define NV (sizeof(vals)/sizeof(vals[0]))\n"
    "#define FAIL(what) do { printf(\"MISMATCH %s i=%d j=%d k=%d\\n\", what, (int)i, (int)j, (int)k); return 1; } while (0)\n";

// Common fixture: two 32-byte buffers with guard bytes around the element at +8.
const char* kFixture =
    "  struct { uint8_t before[8]; ELEM value; uint8_t after[24 - sizeof(ELEM)]; } a, b;\n"
    "  memset(&a, 0xA5, sizeof a); memset(&b, 0xA5, sizeof b);\n"
    "  ELEM x = (ELEM)vals[i], y = (ELEM)vals[j], z = (ELEM)vals[k];\n"
    "  a.value = x; b.value = x;\n";

std::string harness(const Case& c, const std::string& dec_text) {
  std::string s = kPrologue;
  s += dec_text;
  s += "\n";
  s += c.ref;
  s += "\n#define ELEM ";
  s += c.elem;
  s += "\n";
  s += kValues;
  s += "int main(void) {\n  size_t i, j, k;\n  for (i = 0; i < NV; ++i) for (j = 0; j < NV; ++j) for (k = 0; k < NV; ++k) {\n";
  s += kFixture;
  switch (c.kind) {
    case RMW_RET:
      s += "  uint64_t r1 = (uint64_t)(ELEM)ref(&a.value, y);\n"
           "  uint64_t r2 = (uint64_t)(ELEM)dec_fn((void*)&b.value, y);\n"
           "  if (r1 != r2) FAIL(\"ret\");\n";
      break;
    case RMW_RET_NOARG:
      s += "  uint64_t r1 = (uint64_t)(ELEM)ref(&a.value);\n"
           "  uint64_t r2 = (uint64_t)(ELEM)dec_fn((void*)&b.value);\n"
           "  if (r1 != r2) FAIL(\"ret\");\n";
      break;
    case RMW_VOID:
      s += "  ref(&a.value, y);\n  dec_fn((void*)&b.value, y);\n";
      break;
    case CAS_VAL:
      s += "  int r1 = ref(&a.value, y, z);\n"
           "  int r2 = dec_fn((void*)&b.value, y, z) != 0;\n"
           "  if (r1 != r2) FAIL(\"ret\");\n";
      break;
    case CAS_PTR:
      s += "  ELEM e1 = y, e2 = y;\n"
           "  int r1 = ref(&a.value, &e1, z);\n"
           "  int r2 = dec_fn((void*)&b.value, (void*)&e2, z) != 0;\n"
           "  if (r1 != r2) FAIL(\"ret\");\n"
           "  if (e1 != e2) FAIL(\"expected\");\n";
      break;
  }
  s += "  if (a.value != b.value || memcmp(a.before, b.before, sizeof a.before) != 0 || memcmp(a.after, b.after, sizeof a.after) != 0) FAIL(\"memory\");\n  }\n  puts(\"OK\");\n  return 0;\n}\n";
  return s;
}

bool write_file(const std::string& path, const std::string& body) {
  FILE* f = std::fopen(path.c_str(), "wb");
  if (!f) return false;
  const bool ok = std::fwrite(body.data(), 1, body.size(), f) == body.size();
  std::fclose(f);
  return ok;
}

std::string decompile(const uint32_t* words, uint32_t count) {
  hex::Arena a, b;
  a.init_fixed(out_buf, sizeof(out_buf));
  b.init_fixed(scratch, sizeof(scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = count;
  in.base_addr = 0x1000u;
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(a, b, in, &out);
  if (st != HEX_OK || out.failed_stage != IRV2_OK || !out.text) {
    std::fprintf(stderr, "LL/SC decompile failed: %d stage %d\n", static_cast<int>(st), static_cast<int>(out.failed_stage));
    std::abort();
  }
  std::string t(out.text, out.text_len);
  const std::string from = "sub_1000", to = "dec_fn";
  for (size_t p = t.find(from); p != std::string::npos; p = t.find(from, p + to.size())) t.replace(p, from.size(), to);
  return t;
}

const char* find_cc() {
  static const char* cands[] = {"clang", "cc", "gcc"};
  for (const char* cc : cands) {
    const std::string cmd = std::string("command -v ") + cc + " >/dev/null 2>&1";
    if (std::system(cmd.c_str()) == 0) return cc;
  }
  return nullptr;
}

}  // namespace

int main() {
  const char* cc = find_cc();
  if (!cc) {
    std::fputs("test_arm64_llsc_exec_native: missing required C compiler\n", stderr);
    return 1;
  }
  auto usable_dir = [](char* tmpl) -> std::string {
    const char* dir = mkdtemp(tmpl);
    if (!dir) return {};
    const std::string d = dir;
    const std::string probe = d + "/probe";
    if (write_file(probe, "#!/bin/sh\nexit 0\n") &&
        chmod(probe.c_str(), 0700) == 0 &&
        std::system(probe.c_str()) == 0) {
      unlink(probe.c_str());
      return d;
    }
    unlink(probe.c_str());
    rmdir(d.c_str());
    return {};
  };
  char tmp[] = "/tmp/hex-llsc-exec-XXXXXX";
  std::string d = usable_dir(tmp);
  if (d.empty()) {
    char cwd[] = "./.hex-llsc-exec-XXXXXX";
    d = usable_dir(cwd);
  }
  if (d.empty()) return 1;
  int failures = 0;

  for (const Case& c : kCases) {
    const std::string text = decompile(c.words, c.count);
    const std::string src = d + "/" + c.name + ".c";
    const std::string exe = d + "/" + c.name + ".exe";
    if (!write_file(src, harness(c, text))) { ++failures; continue; }
    const std::string build = std::string(cc) + " -std=gnu11 -O1 -w -o " + exe + " " + src + " 2>" + d + "/cc.log";
    if (std::system(build.c_str()) != 0) {
      std::printf("FAIL %s: emitted C does not compile (see %s)\n%s\n", c.name, src.c_str(), text.c_str());
      ++failures;
      continue;
    }
    if (std::system((exe + " >" + d + "/run.log").c_str()) != 0) {
      std::printf("FAIL %s: result differs from the reference (see %s)\n%s\n", c.name, src.c_str(), text.c_str());
      ++failures;
      continue;
    }
    std::printf("ok %s\n", c.name);
  }

  {
    // Atomicity: four threads each add 1 (acquire/release) 200000 times to one counter.
    const std::string text = decompile(w_fadd, N(w_fadd));
    std::string s = kPrologue;
    s += "#include <pthread.h>\n";
    s += text;
    s += "\nstatic uint32_t counter;\n"
         "static void* work(void* a) { (void)a; for (int n = 0; n < 200000; ++n) dec_fn(&counter, 1); return 0; }\n"
         "int main(void) {\n  pthread_t t[4];\n"
         "  for (int n = 0; n < 4; ++n) pthread_create(&t[n], 0, work, 0);\n"
         "  for (int n = 0; n < 4; ++n) pthread_join(t[n], 0);\n"
         "  if (counter != 800000u) { printf(\"counter %u\\n\", counter); return 1; }\n"
         "  puts(\"OK\");\n  return 0;\n}\n";
    const std::string src = d + "/threads.c", exe = d + "/threads.exe";
    if (!write_file(src, s)) return 1;
    const std::string build = std::string(cc) + " -std=gnu11 -O1 -w -pthread -o " + exe + " " + src + " 2>" + d + "/cc.log";
    if (std::system(build.c_str()) != 0 || std::system((exe + " >" + d + "/run.log").c_str()) != 0) {
      std::printf("FAIL threads: lost updates or does not compile (see %s)\n", src.c_str());
      ++failures;
    } else {
      std::puts("ok threads");
    }
  }

  if (failures == 0) {
    std::system((std::string("rm -rf ") + d).c_str());
    std::puts("test_arm64_llsc_exec_native: ALL PASS");
    return 0;
  }
  std::printf("test_arm64_llsc_exec_native: %d FAILED (files kept in %s)\n", failures, d.c_str());
  return 1;
}
