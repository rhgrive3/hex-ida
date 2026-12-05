// C differential regressions adapted from #9995. Test executed behavior, not
// old pretty-printing (e.g. Q loads/stores are now alignment-safe copies).
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <string>

#include <sys/wait.h>
#include <unistd.h>

#include "decompiler/ir/ir_decompile.hpp"

namespace {
using namespace hex::decompiler::ir;
alignas(64) uint8_t scratch[8u * 1024u * 1024u];
alignas(64) uint8_t output[4u * 1024u * 1024u];

template <size_t N>
std::string decompile(const uint32_t (&words)[N], const char* name, bool expect_success = true) {
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = 0x1000;
  in.name = name;
  in.name_len = std::strlen(name);
  in.emit_stdint_header = true;
  IrV2Result res{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
  if (!expect_success) {
    assert(status == HEX_ERR_UNSUPPORTED);
    return {};
  }
  if (status != HEX_OK || res.loss_flags != 0 || !res.text || !res.text_len) {
    std::fprintf(stderr, "%s: status %d stage %d loss %u\n", name, status,
                 res.failed_stage, res.loss_flags);
    std::abort();
  }
  return std::string(res.text, res.text_len);
}

bool launch(const char* file, char* const argv[]) {
  const pid_t pid = fork();
  if (pid == 0) {
    execvp(file, argv);
    _exit(127);
  }
  int status = 0;
  return pid > 0 && waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0;
}
}  // namespace

int main() {
  const uint32_t adc[] = {0xeb01001fu, 0x9a030040u, 0xd65f03c0u};  // cmp x0,x1; adc x0,x2,x3
  const uint32_t sbc[] = {0xeb01001fu, 0xda030040u, 0xd65f03c0u};  // cmp x0,x1; sbc x0,x2,x3
  const uint32_t adc_w[] = {0x6b01001fu, 0x1a030040u, 0xd65f03c0u};  // cmp w0,w1; adc w0,w2,w3
  const uint32_t ngc[] = {0xeb01001fu, 0xda0303e0u, 0xd65f03c0u};  // cmp x0,x1; ngc x0,x3
  const uint32_t unknown_carry[] = {0x9a010000u, 0xd65f03c0u};  // carry not defined by this function
  const uint32_t adcs[] = {0xeb01001fu, 0xba030040u, 0xd65f03c0u};
  const uint32_t q_copy[] = {0xad400420u, 0xad000400u, 0xd65f03c0u};  // two 16-byte lanes
  const uint32_t q_zero[] = {0x6f00e400u, 0xad000000u, 0xd65f03c0u};
  const uint32_t q_mix[] = {0x3dc00020u, 0x3d800000u, 0x9e660000u, 0xd65f03c0u};
  const uint32_t word_wrap[] = {0x0b020449u, 0x8b090000u, 0xd65f03c0u};
  const uint32_t jump_table[] = {0x10000049u, 0x3860692au, 0x8b0a0929u, 0xd61f0120u};
  const uint32_t fp_const[] = {0xd2933348u, 0xf2b33328u, 0xf2d33328u, 0xf2e7f728u,
                               0x9e670101u, 0x1e610800u, 0xd65f03c0u};  // fmul d0,d0,0.1
  decompile(unknown_carry, "unknown_carry", false);
  decompile(adcs, "adcs", false);
  decompile(q_mix, "q_mix", false);
  decompile(jump_table, "jump_table", false);

  std::string text = "#include <assert.h>\n#include <stdint.h>\n#include <string.h>\n";
  text += decompile(adc, "adc");
  text += decompile(sbc, "sbc");
  text += decompile(adc_w, "adc_w");
  text += decompile(ngc, "ngc");
  text += decompile(q_copy, "q_copy");
  text += decompile(q_zero, "q_zero");
  text += decompile(word_wrap, "word_wrap");
  text += decompile(fp_const, "fp_const");
  text += R"c(
int main(void) {
    const uint64_t v[] = {0, 1, 0x7fffffff, 0x80000000, 0xffffffff,
                          0x100000000, 0x7fffffffffffffff, 0x8000000000000000ull, UINT64_MAX};
    const unsigned n = sizeof(v) / sizeof(v[0]);
    for (unsigned i = 0; i < n; ++i) for (unsigned j = 0; j < n; ++j)
    for (unsigned k = 0; k < n; ++k) for (unsigned l = 0; l < n; ++l) {
        uint64_t a = v[i], b = v[j], x = v[k], y = v[l];
        assert((uint64_t)adc(a, b, x, y) == x + y + (a >= b));
        assert((uint64_t)sbc(a, b, x, y) == x - y - (a < b));
        assert((uint32_t)adc_w(a, b, x, y) == (uint32_t)x + (uint32_t)y + ((uint32_t)a >= (uint32_t)b));
        assert((uint64_t)ngc(a, b, x, y) == 0 - y - (a < b));
        assert((uint64_t)word_wrap(a, b, x) == a + (uint32_t)((uint32_t)x * 3u));
    }
    unsigned char src[35], dst[35], expected[35];
    for (unsigned i = 0; i < sizeof(src); ++i) src[i] = i + 1;
    memset(dst, 0xcc, sizeof(dst));
    memcpy(expected, dst, sizeof(dst));
    memcpy(expected + 1, src + 2, 32);
    q_copy(dst + 1, src + 2);
    assert(memcmp(dst, expected, sizeof(dst)) == 0);
    memset(expected + 1, 0, 32);
    q_zero(dst + 1);
    assert(memcmp(dst, expected, sizeof(dst)) == 0);
    const double f = fp_const(1.0);
    uint64_t bits;
    memcpy(&bits, &f, sizeof(bits));
    assert(bits == UINT64_C(0x3fb999999999999a));
    return 0;
}
)c";
  // Run from the repository, which is executable even on hosts with noexec /tmp.
  char dir[] = "./.hex-ir-semantics-XXXXXX";
  assert(mkdtemp(dir));
  const std::string source = std::string(dir) + "/run.c";
  const std::string binary = std::string(dir) + "/run";
  {
    std::ofstream file(source);
    file << text;
    assert(file);
  }
  char cc[] = "cc", std[] = "-std=gnu11", opt[] = "-O2", san[] = "-fsanitize=undefined",
       fatal[] = "-fno-sanitize-recover=undefined", out[] = "-o";
  char* compile[] = {cc, std, opt, san, fatal, out, const_cast<char*>(binary.c_str()),
                     const_cast<char*>(source.c_str()), nullptr};
  char* run[] = {const_cast<char*>(binary.c_str()), nullptr};
  if (!launch(cc, compile) || !launch(run[0], run)) {
    std::fprintf(stderr, "Generated C did not compile or disagreed with the ISA reference (see %s)\n",
                 source.c_str());
    return 1;
  }
  unlink(source.c_str());
  unlink(binary.c_str());
  rmdir(dir);
  std::puts("test_ir_c_semantics_native: carry, word wrap, 32-byte Q effects, and FP constant PASS");
  return 0;
}
