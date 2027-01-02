// ARM64 machine-code <-> recompiled-C differential execution oracle.
// Primary oracle: real AArch64 execution via aarch64-linux-gnu-gcc + qemu-aarch64 when available;
// fallback oracle: in-process HexArm64EmuStateV2 (strictly separated in summary counters).
// hex-native-timeout-ms: 180000

#include <cassert>
#include <chrono>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include <signal.h>
#include <fcntl.h>
#include <poll.h>
#include <sys/wait.h>
#include <sys/stat.h>
#include <unistd.h>

#include "decompiler/ir/ir_decompile.hpp"
#include "../include/hex_deobf.hpp"

extern "C" void hex_arm64_emu_mark_inputs_v2(const HexArm64EmuStateV2*, uint32_t, uint32_t, uint32_t);
using namespace hex::decompiler::ir;

namespace {

alignas(16) uint8_t g_out_arena[1024 * 1024];
alignas(16) uint8_t g_scr_arena[4 * 1024 * 1024];

enum class ArgKind {
  U64,
  U32,
  F64,
  PTR_MEM,  // pointer to 64-byte buffer
};

enum class RetKind {
  U64,
  U32,
  F64,
};

struct InputVec {
  uint64_t args[4] = {0, 0, 0, 0};  // raw 64-bit bits (or double bits for F64)
  uint32_t init_mem_u32 = 0;        // initial 32-bit value at mem[0..3] for PTR_MEM
};

struct Arm64DiffCase {
  const char* name;
  const char* category;
  std::vector<uint32_t> words;
  uint8_t num_args;
  ArgKind arg_kinds[4];
  RetKind ret_kind;
  bool may_be_unsupported = false;
  std::vector<InputVec> inputs;
  uint32_t min_structured_loops = 0u;
};

static void encode_le32(uint8_t* dst, uint32_t w) {
  dst[0] = static_cast<uint8_t>(w & 0xFFu);
  dst[1] = static_cast<uint8_t>((w >> 8) & 0xFFu);
  dst[2] = static_cast<uint8_t>((w >> 16) & 0xFFu);
  dst[3] = static_cast<uint8_t>((w >> 24) & 0xFFu);
}

static uint64_t f64_bits(double d) {
  uint64_t u = 0;
  std::memcpy(&u, &d, 8);
  return u;
}

static uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
         (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

static void write_u32_le(uint8_t* p, uint32_t v) {
  p[0] = static_cast<uint8_t>(v & 0xFFu);
  p[1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  p[2] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  p[3] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

struct OracleOut {
  bool ok = false;
  uint64_t ret_bits = 0;
  uint32_t mem_u32 = 0;
  uint32_t fault_code = 0;
};

static OracleOut run_arm64_oracle(const Arm64DiffCase& c, const InputVec& iv) {
  std::vector<uint8_t> code(c.words.size() * 4u);
  for (size_t i = 0; i < c.words.size(); ++i) {
    encode_le32(code.data() + i * 4u, c.words[i]);
  }
  const uint64_t base = 0x10000ULL;
  HexArm64EmuStateV2 st{};
  if (hex_arm64_emu_init_v2(&st, base, base, code.size(), 512u) != HEX_OK) {
    return {};
  }
  struct EmuReleaseGuard {
    const void* s;
    ~EmuReleaseGuard() { (void)hex_arm64_emu_release(s); }
  } release_guard{&st};
  bool has_mem = false;
  uint8_t gp_idx = 0;
  uint8_t fp_idx = 0;
  for (uint8_t a = 0; a < c.num_args; ++a) {
    switch (c.arg_kinds[a]) {
      case ArgKind::U64:
        st.x[gp_idx++] = iv.args[a];
        break;
      case ArgKind::U32:
        st.x[gp_idx++] = static_cast<uint32_t>(iv.args[a]);
        break;
      case ArgKind::F64:
        std::memcpy(st.v[fp_idx], &iv.args[a], 8);
        st.v_init_mask |= (1u << fp_idx);
        fp_idx++;
        break;
      case ArgKind::PTR_MEM:
        has_mem = true;
        st.x[gp_idx++] = st.sp + 16u;
        write_u32_le(st.stack + (st.sp - st.stack_base) + 16u, iv.init_mem_u32);
        break;
    }
  }
  hex_arm64_emu_mark_inputs_v2(&st, (1u << gp_idx) - 1u,
      has_mem ? static_cast<uint32_t>(st.sp - st.stack_base + 16u) : 0u,
      has_mem ? static_cast<uint32_t>(st.stack_top - st.sp - 16u) : 0u);
  const HexStatus rc = hex_arm64_emu_run_v2(&st, code.data(), code.size());
  OracleOut out{};
  out.fault_code = st.fault_code;
  if (rc != HEX_OK || st.fault_code != HEX_ARM64_FAULT_HALTED_RET) {
    return out;
  }
  out.ok = true;
  if (c.ret_kind == RetKind::F64) {
    std::memcpy(&out.ret_bits, st.v[0], 8);
  } else if (c.ret_kind == RetKind::U32) {
    out.ret_bits = static_cast<uint32_t>(st.x[0]);
  } else {
    out.ret_bits = st.x[0];
  }
  if (has_mem) {
    out.mem_u32 = read_u32_le(st.stack + (st.sp - st.stack_base) + 16u);
  }
  return out;
}

static std::string build_driver_c(const Arm64DiffCase& c, const std::string& decomp_c) {
  std::ostringstream os;
  os << "#include <stdint.h>\n"
     << "#include <stdbool.h>\n"
     << "#include <stddef.h>\n"
     << "#include <stdio.h>\n"
     << "#include <stdlib.h>\n"
     << "#include <string.h>\n"
     << "#include <math.h>\n\n";
  os << decomp_c << "\n\n";
  os << "int main(void) {\n";
  for (size_t i = 0; i < c.inputs.size(); ++i) {
    const auto& iv = c.inputs[i];
    os << "  {\n";
    bool has_mem = false;
    std::vector<std::string> call_args;
    for (uint8_t a = 0; a < c.num_args; ++a) {
      std::string var = "a_" + std::to_string(a);
      switch (c.arg_kinds[a]) {
        case ArgKind::U64:
          os << "    uint64_t " << var << " = " << iv.args[a] << "ULL;\n";
          call_args.push_back(var);
          break;
        case ArgKind::U32:
          os << "    uint32_t " << var << " = " << static_cast<uint32_t>(iv.args[a]) << "U;\n";
          call_args.push_back(var);
          break;
        case ArgKind::F64: {
          os << "    uint64_t " << var << "_bits = " << iv.args[a] << "ULL;\n";
          os << "    double " << var << "; memcpy(&" << var << ", &" << var << "_bits, 8);\n";
          call_args.push_back(var);
          break;
        }
        case ArgKind::PTR_MEM:
          has_mem = true;
          os << "    uint8_t mem_buf[64] = {0};\n";
          os << "    uint32_t init_v = " << iv.init_mem_u32 << "U;\n";
          os << "    memcpy(mem_buf, &init_v, 4);\n";
          call_args.push_back("(void*)mem_buf");
          break;
      }
    }
    std::string call_expr = std::string(c.name) + "(";
    for (size_t k = 0; k < call_args.size(); ++k) {
      if (k > 0) call_expr += ", ";
      call_expr += call_args[k];
    }
    call_expr += ")";

    if (c.ret_kind == RetKind::F64) {
      os << "    double res_d = (double)" << call_expr << ";\n";
      os << "    uint64_t res_bits = 0; memcpy(&res_bits, &res_d, 8);\n";
    } else if (c.ret_kind == RetKind::U32) {
      os << "    uint64_t res_bits = (uint64_t)(uint32_t)" << call_expr << ";\n";
    } else {
      os << "    uint64_t res_bits = (uint64_t)" << call_expr << ";\n";
    }

    if (has_mem) {
      os << "    uint32_t out_m = 0; memcpy(&out_m, mem_buf, 4);\n";
      os << "    printf(\"" << i << " %016llx %08x\\n\", (unsigned long long)res_bits, (unsigned)out_m);\n";
    } else {
      os << "    printf(\"" << i << " %016llx 00000000\\n\", (unsigned long long)res_bits);\n";
    }
    os << "  }\n";
  }
  os << "  return 0;\n}\n";
  return os.str();
}

enum class Verdict {
  PASS,
  UNSUPPORTED,
  COMPILE_FAIL,
  CRASH,
  TIMEOUT,
  MISMATCH,
  ORACLE_FAIL,
};

static const char* verdict_name(Verdict v) {
  switch (v) {
    case Verdict::PASS:         return "PASS";
    case Verdict::UNSUPPORTED:  return "UNSUPPORTED";
    case Verdict::COMPILE_FAIL: return "COMPILE_FAIL";
    case Verdict::CRASH:        return "CRASH";
    case Verdict::TIMEOUT:      return "TIMEOUT";
    case Verdict::MISMATCH:     return "MISMATCH";
    case Verdict::ORACLE_FAIL:  return "ORACLE_FAIL";
  }
  return "UNKNOWN";
}

static Verdict run_exec_argv(const char* file, char* const argv[], std::string* stdout_out, int* exit_code, int* sig_num) {
  int pipefd[2];
  if (pipe(pipefd) != 0) return Verdict::CRASH;
  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return Verdict::CRASH;
  }
  if (pid == 0) {
    close(pipefd[0]);
    dup2(pipefd[1], STDOUT_FILENO);
    dup2(pipefd[1], STDERR_FILENO);
    close(pipefd[1]);
    execvp(file, argv);
    _exit(127);
  }
  close(pipefd[1]);
  std::string out;
  char buf[1024];
  int status = 0;
  bool exited = false, eof = false;
  const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(2);
  auto terminate = [&](Verdict v) {
    if (!exited) {
      kill(pid, SIGKILL);
      while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    }
    close(pipefd[0]);
    return v;
  };
  if (fcntl(pipefd[0], F_SETFL, O_NONBLOCK) < 0) return terminate(Verdict::CRASH);
  while (!exited || !eof) {
    if (std::chrono::steady_clock::now() >= deadline) return terminate(Verdict::TIMEOUT);
    if (!eof) {
      const ssize_t n = read(pipefd[0], buf, sizeof(buf));
      if (n > 0) {
        out.append(buf, static_cast<size_t>(n));
        if (out.size() > 1024u * 1024u) return terminate(Verdict::CRASH);
      } else if (n == 0) {
        eof = true;
      } else if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        return terminate(Verdict::CRASH);
      }
    }
    if (!exited) {
      const pid_t w = waitpid(pid, &status, WNOHANG);
      if (w == pid) exited = true;
      else if (w < 0 && errno != EINTR) return terminate(Verdict::CRASH);
    }
    if (!exited || !eof) {
      pollfd pfd{pipefd[0], POLLIN, 0};
      if (eof) (void)poll(nullptr, 0, 10);
      else (void)poll(&pfd, 1, 10);
    }
  }
  close(pipefd[0]);
  if (stdout_out) *stdout_out = out;
  if (WIFSIGNALED(status)) {
    if (sig_num) *sig_num = WTERMSIG(status);
    return Verdict::CRASH;
  }
  if (WIFEXITED(status)) {
    if (exit_code) *exit_code = WEXITSTATUS(status);
    if (WEXITSTATUS(status) != 0) return Verdict::CRASH;
  }
  return Verdict::PASS;
}

static Verdict run_exec_binary(const std::string& bin_path, std::string* stdout_out, int* exit_code, int* sig_num) {
  char* argv[2] = {const_cast<char*>(bin_path.c_str()), nullptr};
  return run_exec_argv(bin_path.c_str(), argv, stdout_out, exit_code, sig_num);
}

static bool probe_real_aarch64_toolchain() {
  return std::system("aarch64-linux-gnu-gcc --version >/dev/null 2>&1") == 0 &&
         std::system("qemu-aarch64 --version >/dev/null 2>&1") == 0;
}

static std::string build_oracle_asm(const Arm64DiffCase& c) {
  std::ostringstream os;
  const std::string sym = "oracle_" + std::string(c.name);
  os << "  .text\n"
     << "  .global " << sym << "\n"
     << "  .type " << sym << ", %function\n"
     << "  .balign 4\n"
     << sym << ":\n";
  for (uint32_t w : c.words) {
    os << "  .word 0x" << std::hex << w << std::dec << "\n";
  }
  return os.str();
}

static std::string build_oracle_driver_c(const Arm64DiffCase& c) {
  std::ostringstream os;
  os << "#include <stdint.h>\n"
     << "#include <stdio.h>\n"
     << "#include <string.h>\n\n";
  const char* ret_t = (c.ret_kind == RetKind::F64) ? "double"
                    : (c.ret_kind == RetKind::U32) ? "uint32_t"
                                                   : "uint64_t";
  os << "extern " << ret_t << " oracle_" << c.name << "(";
  if (c.num_args == 0) {
    os << "void";
  } else {
    for (uint8_t a = 0; a < c.num_args; ++a) {
      if (a > 0) os << ", ";
      switch (c.arg_kinds[a]) {
        case ArgKind::U64: os << "uint64_t"; break;
        case ArgKind::U32: os << "uint32_t"; break;
        case ArgKind::F64: os << "double"; break;
        case ArgKind::PTR_MEM: os << "void*"; break;
      }
    }
  }
  os << ");\n\n";
  // Emit a clean driver calling oracle_<name> instead of <name>
  Arm64DiffCase oc = c;
  std::string oracle_name = "oracle_" + std::string(c.name);
  oc.name = oracle_name.c_str();
  os << "int main(void) {\n";
  for (size_t i = 0; i < oc.inputs.size(); ++i) {
    const auto& iv = oc.inputs[i];
    os << "  {\n";
    bool has_mem = false;
    std::vector<std::string> call_args;
    for (uint8_t a = 0; a < oc.num_args; ++a) {
      std::string var = "a_" + std::to_string(a);
      switch (oc.arg_kinds[a]) {
        case ArgKind::U64:
          os << "    uint64_t " << var << " = " << iv.args[a] << "ULL;\n";
          call_args.push_back(var);
          break;
        case ArgKind::U32:
          os << "    uint32_t " << var << " = " << static_cast<uint32_t>(iv.args[a]) << "U;\n";
          call_args.push_back(var);
          break;
        case ArgKind::F64:
          os << "    uint64_t " << var << "_bits = " << iv.args[a] << "ULL;\n";
          os << "    double " << var << "; memcpy(&" << var << ", &" << var << "_bits, 8);\n";
          call_args.push_back(var);
          break;
        case ArgKind::PTR_MEM:
          has_mem = true;
          os << "    uint8_t mem_buf[64] = {0};\n";
          os << "    uint32_t init_v = " << iv.init_mem_u32 << "U;\n";
          os << "    memcpy(mem_buf, &init_v, 4);\n";
          call_args.push_back("(void*)mem_buf");
          break;
      }
    }
    std::string call_expr = oracle_name + "(";
    for (size_t k = 0; k < call_args.size(); ++k) {
      if (k > 0) call_expr += ", ";
      call_expr += call_args[k];
    }
    call_expr += ")";
    if (oc.ret_kind == RetKind::F64) {
      os << "    double res_d = (double)" << call_expr << ";\n";
      os << "    uint64_t res_bits = 0; memcpy(&res_bits, &res_d, 8);\n";
    } else if (oc.ret_kind == RetKind::U32) {
      os << "    uint64_t res_bits = (uint64_t)(uint32_t)" << call_expr << ";\n";
    } else {
      os << "    uint64_t res_bits = (uint64_t)" << call_expr << ";\n";
    }
    if (has_mem) {
      os << "    uint32_t out_m = 0; memcpy(&out_m, mem_buf, 4);\n";
      os << "    printf(\"" << i << " %016llx %08x\\n\", (unsigned long long)res_bits, (unsigned)out_m);\n";
    } else {
      os << "    printf(\"" << i << " %016llx 00000000\\n\", (unsigned long long)res_bits);\n";
    }
    os << "  }\n";
  }
  os << "  return 0;\n}\n";
  return os.str();
}

static bool run_real_aarch64_oracle(
    const Arm64DiffCase& c,
    const std::filesystem::path& tmp_dir,
    std::vector<OracleOut>* out_vec) {
  namespace fs = std::filesystem;
  const fs::path asm_path = tmp_dir / (std::string(c.name) + "_oracle.S");
  const fs::path c_path = tmp_dir / (std::string(c.name) + "_oracle.c");
  const fs::path bin_path = tmp_dir / (std::string(c.name) + "_oracle.elf");
  const fs::path log_path = tmp_dir / (std::string(c.name) + "_oracle.log");
  {
    std::ofstream ofs(asm_path);
    ofs << build_oracle_asm(c);
  }
  {
    std::ofstream ofs(c_path);
    ofs << build_oracle_driver_c(c);
  }
  const std::string cmd = "aarch64-linux-gnu-gcc -O0 -w " + c_path.string() + " " +
      asm_path.string() + " -o " + bin_path.string() + " -lm >" + log_path.string() + " 2>&1";
  if (std::system(cmd.c_str()) != 0) {
    std::ifstream ifs(log_path);
    std::string err((std::istreambuf_iterator<char>(ifs)), std::istreambuf_iterator<char>());
    std::printf("[diff] %-24s ORACLE_BUILD_FAIL\n%s\n", c.name, err.substr(0, 400).c_str());
    return false;
  }
  std::string q_out;
  int q_exit = 0;
  int q_sig = 0;
  const char* sysroot = std::getenv("HEX_REEXEC_SYSROOT");
  if (!sysroot || !*sysroot) sysroot = "/usr/aarch64-linux-gnu";
  char* argv[5] = {
      const_cast<char*>("qemu-aarch64"),
      const_cast<char*>("-L"),
      const_cast<char*>(sysroot),
      const_cast<char*>(bin_path.c_str()),
      nullptr,
  };
  const Verdict qv = run_exec_argv("qemu-aarch64", argv, &q_out, &q_exit, &q_sig);
  if (qv != Verdict::PASS) {
    std::printf("[diff] %-24s ORACLE_QEMU_FAIL %s (exit=%d sig=%d)\n",
                c.name, verdict_name(qv), q_exit, q_sig);
    return false;
  }
  std::istringstream iss(q_out);
  out_vec->clear();
  for (size_t i = 0; i < c.inputs.size(); ++i) {
    size_t row_idx = 0;
    unsigned long long ret_bits = 0;
    unsigned int mem_u32 = 0;
    if (!(iss >> row_idx >> std::hex >> ret_bits >> mem_u32) || row_idx != i) {
      std::printf("[diff] %-24s ORACLE_PARSE_FAIL on input %zu\n", c.name, i);
      return false;
    }
    OracleOut oo{};
    oo.ok = true;
    oo.ret_bits = static_cast<uint64_t>(ret_bits);
    oo.mem_u32 = static_cast<uint32_t>(mem_u32);
    out_vec->push_back(oo);
  }
  return true;
}

// REG-W-RETURN-CARRIER: a signed Display hypothesis and a raw W carrier
// are different contracts. The former must retain its signed interpretation;
// inspect actual X0 after BL on AArch64, not a signed C-to-uint64 conversion.
static bool verify_display_sdiv32(const std::filesystem::path& tmp_dir,
                                  const char* cc, bool has_real_aarch64) {
  const uint32_t words[] = {0x1ac10c00u, 0xd65f03c0u};
  hex::Arena out, scr;
  out.init_fixed(g_out_arena, sizeof(g_out_arena));
  scr.init_fixed(g_scr_arena, sizeof(g_scr_arena));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = 2u;
  in.base_addr = 0x1000u;
  in.name = "display_sdiv32";
  in.output_intent = IrV2OutputIntent::Display;
  IrV2Result r{};
  if (decompile_arm64_ir_v2(out, scr, in, &r) != HEX_OK || !r.text ||
      !r.validate.ok || r.loss_flags != 0u) return false;
  const auto src = tmp_dir / "display_sdiv32.c";
  const auto bin = tmp_dir / "display_sdiv32";
  std::ofstream file(src);
  file << "#include <stdint.h>\n#include <stdbool.h>\n"
       << std::string(r.text, r.text_len) << R"C(
_Static_assert(_Generic(display_sdiv32(0,0), int32_t: 1, default: 0), "signed Display");
#if defined(HEX_TEST_AARCH64_RAW)
extern uint64_t raw_generated(uint64_t, uint64_t);
extern uint64_t raw_original(uint64_t, uint64_t);
__asm__(".text\n.global raw_generated\nraw_generated:\n"
        "stp x29,x30,[sp,#-16]!\nbl display_sdiv32\n"
        "ldp x29,x30,[sp],#16\nret\n"
        ".global raw_original\nraw_original:\nsdiv w0,w0,w1\nret\n");
#endif
int main(void) {
  static const uint64_t a[] = {0x1fffffff6ULL, 0x100000006ULL,
                               0x580000000ULL, 0x100000007ULL};
  static const uint64_t b[] = {0x200000002ULL, 0x2fffffffeULL,
                               0x3ffffffffULL, 0x100000000ULL};
  static const int32_t want[] = {-5,-3,INT32_MIN,0};
  for (unsigned i=0; i<4; ++i) {
    if ((int64_t)display_sdiv32(a[i], b[i]) != want[i]) return 1;
#if defined(HEX_TEST_AARCH64_RAW)
    if (raw_generated(a[i], b[i]) != raw_original(a[i], b[i])) return 2;
#endif
  }
  return 0;
}
)C";
  file.close();
  if (!file) return false;
  const std::string flags = " -std=c11 -fsanitize=undefined -fno-sanitize-recover=all ";
  if (std::system((std::string(cc) + flags + "-O0 " + src.string() +
                   " -o " + bin.string()).c_str()) != 0 ||
      run_exec_binary(bin.string(), nullptr, nullptr, nullptr) != Verdict::PASS) return false;
  std::puts("[display-w-return] host typed PASS (4 inputs)");
  if (!has_real_aarch64) {
    std::puts("[display-w-return] actual raw X0 UNVERIFIED (no AArch64 toolchain)");
    return true;
  }
  // Static link to avoid reliance on the target runtime's dynamic loader.
  for (const char* optimization : {"-O0", "-O2"}) {
    const std::string build = std::string("aarch64-linux-gnu-gcc") + flags + optimization +
                              " -DHEX_TEST_AARCH64_RAW -static " + src.string() + " -o " + bin.string();
    if (std::system(build.c_str()) != 0) return false;
    char* argv[] = {const_cast<char*>("qemu-aarch64"),
                    const_cast<char*>(bin.c_str()), nullptr};
    if (run_exec_argv("qemu-aarch64", argv, nullptr, nullptr, nullptr) != Verdict::PASS) return false;
    std::printf("[display-w-return] %s typed + actual X0 PASS (4 inputs)\n", optimization);
  }
  return true;
}

static std::vector<Arm64DiffCase> build_cases() {
  std::vector<Arm64DiffCase> cs;
  // 1. 64-bit add
  cs.push_back({"add64_regs", "arith",
    {0x8B010000u, 0xD65F03C0u},  // add x0, x0, x1; ret
    2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{1, 2}, {18, 48}, {0xFFFFFFFFULL, 1ULL}, {0x8000000000000000ULL, 0x7FFFFFFFFFFFFFFFULL}}});

  // 2. 32-bit sub wrap
  cs.push_back({"sub32_wrap", "arith32",
    {0x4B010000u, 0xD65F03C0u},  // sub w0, w0, w1; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{10, 3}, {0x100000000ULL, 1}, {0x80000000u, 1u}, {42, 42}}});

  // 3. 32-bit mul wrap
  cs.push_back({"mul32_wrap", "arith32",
    {0x1B017C00u, 0xD65F03C0u},  // mul w0, w0, w1; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{0x100000000ULL, 123}, {7, 6}, {0x10000u, 0x10001u}, {0xFFFFFFFFu, 0xFFFFFFFFu}}});

  // 4. 64-bit madd
  cs.push_back({"madd64", "arith",
    {0x9B010800u, 0xD65F03C0u},  // madd x0, x0, x1, x2; ret
    3, {ArgKind::U64, ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{2, 3, 4}, {1, 99, 7}, {100, 200, 300}}});

  // 5. 32-bit signed div
  cs.push_back({"sdiv32", "arith32",
    {0x1AC10C00u, 0xD65F03C0u},  // sdiv w0, w0, w1; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{100, 7}, {static_cast<uint32_t>(-100), 7}, {static_cast<uint32_t>(-100), static_cast<uint32_t>(-3)}, {0x100000000ULL, 5}}});

  // 6. 64-bit bitwise mix
  cs.push_back({"bitwise_mix64", "bitwise",
    {0xCA010008u, 0x8A020108u, 0xB2401D00u, 0xD65F03C0u},  // eor x8,x0,x1; and x8,x8,x2; orr x0,x8,#0xff; ret
    3, {ArgKind::U64, ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{0x1234ULL, 0x5678ULL, 0xFFFFULL}, {1ULL, 2ULL, 3ULL}, {0xFF00FF00ULL, 0x0F0F0F0FULL, 0xF0F0F0F0ULL}}});

  // 7. 32-bit asr + lsr
  cs.push_back({"shift_asr_lsr32", "shift",
    {0x13037C08u, 0x53027C29u, 0x0B090100u, 0xD65F03C0u},  // asr w8,w0,#3; lsr w9,w1,#2; add w0,w8,w9; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{64, 16}, {0x80000000u, 0x80000000u}, {0xFFFFFFFFu, 0xFFFFFFFFu}}});

  // 8. 64-bit ubfx
  cs.push_back({"bfm_ubfx64", "bitwise",
    {0xD3442C00u, 0xD65F03C0u},  // ubfx x0, x0, #4, #8; ret
    1, {ArgKind::U64}, RetKind::U64, false,
    {{1ULL}, {0x12345678ULL}, {0xFFFFFFFFFFFFFFFFULL}}});

  // 9. cmp + csel
  cs.push_back({"csel_cmp", "cond",
    {0x6B01001Fu, 0x1A81C000u, 0xD65F03C0u},  // cmp w0, w1; csel w0, w0, w1, gt; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{5, 3}, {3, 5}, {7, 7}, {static_cast<uint32_t>(-1), 1}}});

  // 10. if-else branch
  cs.push_back({"branch_if_else", "control",
    {0x7100281Fu, 0x5400006Du, 0x0B010000u, 0xD65F03C0u, 0x4B010000u, 0xD65F03C0u},
    // cmp w0,#10; b.le +12; add w0,w0,w1; ret; sub w0,w0,w1; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{5, 2}, {10, 3}, {11, 4}, {static_cast<uint32_t>(-5), 2}}});

  // 11. while loop sum 1..n
  cs.push_back({"while_sum_1_to_n", "loop",
    {0x52800002u, 0x7100001Fu, 0x5400008Du, 0x0B000042u, 0x51000400u, 0x17FFFFFCu, 0x2A0203E0u, 0xD65F03C0u},
    // mov w2,#0; cmp w0,#0; b.le +16; add w2,w2,w0; sub w0,w0,#1; b -16; mov w0,w2; ret
    1, {ArgKind::U32}, RetKind::U32, false,
    {{0x100000000ULL}, {1}, {5}, {10}, {static_cast<uint32_t>(-3)}}});

  // 12. do-while countdown
  cs.push_back({"do_while_countdown", "loop",
    {0x52800022u, 0x0B000042u, 0x51000400u, 0x7100001Fu, 0x54FFFFACu, 0x2A0203E0u, 0xD65F03C0u},
    // mov w2,#1; add w2,w2,w0; sub w0,w0,#1; cmp w0,#0; b.gt -12; mov w0,w2; ret
    1, {ArgKind::U32}, RetKind::U32, false,
    {{1}, {4}, {7}, {0x100000000ULL}}});

  // 13. for loop stride 2
  cs.push_back({"for_stride_2", "loop",
    {0x52800002u, 0x52800003u, 0x6B00007Fu, 0x5400008Au, 0x0B030042u, 0x11000863u, 0x17FFFFFCu, 0x2A0203E0u, 0xD65F03C0u},
    // mov w2,#0; mov w3,#0; cmp w3,w0; b.ge +16; add w2,w2,w3; add w3,w3,#2; b -16; mov w0,w2; ret
    1, {ArgKind::U32}, RetKind::U32, false,
    {{0x100000000ULL}, {1}, {6}, {9}}});

  // The inner zero exit adds 7, while the parity exit adds 3 per
  // iteration. Both paths reach the outer header through different copies.
  cs.push_back({"nested_exits_scoped", "control",
    {0xb9400043u, 0xb4000140u, 0xd1000400u, 0xaa0103e4u, 0xb40000a4u,
     0xd1000484u, 0x11000c63u, 0x3607ff44u, 0x17fffffcu, 0x11001c63u,
     0x17fffff7u, 0xb9000043u, 0x2a0303e0u, 0xd65f03c0u},
    3, {ArgKind::U64, ArgKind::U64, ArgKind::PTR_MEM}, RetKind::U32, false,
    {{{0, 3, 0}, 40}, {{1, 0, 0}, 55}, {{3, 1, 0}, 0xfffffffdu},
     {{4, 2, 0}, 13}, {{8, 3, 0}, 22}, {{5, 6, 0}, 17}}, 2u});

  // A reducible countdown is followed by a cycle entered at either
  // of two blocks. The countdown can be structured independently.
  cs.push_back({"irreducible_after_loop", "control",
    {0x52800002u, 0xb4000080u, 0xd1000400u, 0x11000442u, 0x17fffffdu,
     0x360000a1u, 0x11001c42u, 0xb40000e1u, 0xd1000421u, 0x14000001u,
     0x11001442u, 0xb4000061u, 0xd1000421u, 0x17fffff9u, 0x2a0203e0u,
     0xd65f03c0u},
    2, {ArgKind::U64, ArgKind::U64}, RetKind::U32, false,
    {{0, 0}, {3, 0}, {8, 1}, {2, 2}, {4, 3}, {7, 8}}, 1u});

  // 14. 3-way switch-like dispatch
  cs.push_back({"switch_3way", "control",
    {0x7100001Fu, 0x540000E0u, 0x7100041Fu, 0x540000E0u, 0x7100081Fu, 0x540000E0u,
     0x52800C60u, 0xD65F03C0u, 0x52800140u, 0xD65F03C0u, 0x52800280u, 0xD65F03C0u,
     0x528003C0u, 0xD65F03C0u},
    // cmp w0,#0; b.eq +28; cmp w0,#1; b.eq +28; cmp w0,#2; b.eq +28; mov w0,#99; ret; mov w0,#10; ret; mov w0,#20; ret; mov w0,#30; ret
    1, {ArgKind::U32}, RetKind::U32, false,
    {{0x100000000ULL}, {1}, {2}, {3}, {999}}});

  // 15. stack locals roundtrip
  cs.push_back({"stack_locals_roundtrip", "stack",
    {0xD10043FFu, 0xB90007E0u, 0xB9000BE1u, 0xB94007E8u, 0xB9400BE9u, 0x0B090100u, 0x910043FFu, 0xD65F03C0u},
    // sub sp,sp,#16; str w0,[sp,#4]; str w1,[sp,#8]; ldr w8,[sp,#4]; ldr w9,[sp,#8]; add w0,w8,w9; add sp,sp,#16; ret
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{11, 22}, {0x100000000ULL, 0x100000000ULL}, {0xFFFFFFFFu, 1u}}});

  // 16. pointer load + mutate + store
  cs.push_back({"ptr_deref_mutate", "memory",
    {0xB9400008u, 0x0B010108u, 0xB9000008u, 0x2A0803E0u, 0xD65F03C0u},
    // ldr w8,[x0]; add w8,w8,w1; str w8,[x0]; mov w0,w8; ret
    2, {ArgKind::PTR_MEM, ArgKind::U32}, RetKind::U32, false,
    {{{0, 10}, 0x01020305u}, {{0, 0xFFFFFFF0u}, 0x11223344u}}});

  // 17. 4-argument GP function
  cs.push_back({"multi_arg_4", "abi",
    {0x8B010008u, 0xCB030049u, 0xCA090100u, 0xD65F03C0u},  // add x8,x0,x1; sub x9,x2,x3; eor x0,x8,x9; ret
    4, {ArgKind::U64, ArgKind::U64, ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{1, 2, 10, 3}, {100, 200, 50, 75}, {0x123456ULL, 0x654321ULL, 0xABCDEFULL, 0x111111ULL}}});

  // 18. FP64 fadd
  cs.push_back({"fp_add_f64", "fp",
    {0x1E612800u, 0xD65F03C0u},  // fadd d0, d0, d1; ret
    2, {ArgKind::F64, ArgKind::F64}, RetKind::F64, false,
    {{f64_bits(1.5), f64_bits(2.25)}, {f64_bits(-3.0), f64_bits(3.0)}, {f64_bits(0.125), f64_bits(0.875)}}});

  // 19. mixed GP <-> FP
  cs.push_back({"mixed_gp_fp", "fp",
    {0x1E620001u, 0x1E602820u, 0x1E780000u, 0xD65F03C0u},  // scvtf d1,w0; fadd d0,d1,d0; fcvtzs w0,d0; ret
    2, {ArgKind::U32, ArgKind::F64}, RetKind::U32, false,
    {{10, f64_bits(5.0)}, {static_cast<uint32_t>(-4), f64_bits(10.0)}, {0x100000000ULL, f64_bits(3.5)}}});

  // 20. LSE atomic ldaddal must execute after the LSE lowering repair.
  cs.push_back({"atomic_ldaddal", "atomic",
    {0xB8E10000u, 0xD65F03C0u},  // ldaddal w1, w0, [x0]; ret
    2, {ArgKind::PTR_MEM, ArgKind::U32}, RetKind::U32, false,
    {{{0, 7}, 0x0102032Au}, {{0, 10}, 0x112233FCu}}});

  // #9995: W operations followed by X-width reads, and packed conditional flags.
  cs.push_back({"w_wrap_then_x", "arith32",
    {0x0b010429u, 0x8b090000u, 0xd65f03c0u},
    2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{7, 0x7fffffffULL}, {1, 0xffffffffULL}, {5, 0x100000001ULL}}});
  cs.push_back({"ccmp_cset", "cond",
    {0x7100001fu, 0x7a470824u, 0x1a9f17e0u, 0xd65f03c0u},
    2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
    {{0, 7}, {0, 8}, {1, 8}, {1, 7}}});
  // #9995's exact CMP / CCMP flags-PHI CFG. The first branch either brings
  // CMP's NZCV directly to the join or takes the edge that replaces it with
  // conditional compare NZCV. Exercise both return values on both edges.
  cs.push_back({"ccmp_flags_phi", "cond",
    {0xeb01001fu, 0x54000042u, 0xfa433848u, 0x54000060u,
     0xd2800020u, 0xd65f03c0u, 0xd2800040u, 0xd65f03c0u},
    3, {ArgKind::U64, ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{7, 7, 0}, {8, 7, 3}, {6, 7, 3}, {6, 7, 4},
     {~0ULL, 0, 3}, {0, ~0ULL, 3}, {0, 1, ~0ULL}}});
  // Same CFG with CCMN x2, #3, #8, lo; the fallthrough edge sets Z on
  // modular addition to zero, not subtraction from three.
  cs.push_back({"ccmn_flags_phi", "cond",
    {0xeb01001fu, 0x54000042u, 0xba433848u, 0x54000060u,
     0xd2800020u, 0xd65f03c0u, 0xd2800040u, 0xd65f03c0u},
    3, {ArgKind::U64, ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{7, 7, 0}, {8, 7, ~2ULL}, {6, 7, ~2ULL}, {6, 7, 3},
     {~0ULL, 0, ~2ULL}, {0, ~0ULL, ~2ULL}, {0, 1, ~0ULL}}});
  cs.push_back({"udiv64_edge", "arith",
    {0x9ac10800u, 0xd65f03c0u},
    2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{5, 0}, {~0ULL, 3}, {1, 1}}});
  cs.push_back({"sdiv64_edge", "arith",
    {0x9ac10c00u, 0xd65f03c0u},
    2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
    {{0x8000000000000000ULL, ~0ULL}, {5, 0}, {~0ULL, 3}}});
  cs.push_back({"srem64_fold", "arith",
                {0xd2800062u, 0x9ac20c01u, 0x9b028020u, 0xd65f03c0u},
                1, {ArgKind::U64}, RetKind::U64, false,
                {{~4ULL}, {0x8000000000000000ULL}, {5}, {0}}});
  cs.push_back({"srem_mixed_width", "arith",
                {0xd360fc03u, 0xd2800062u, 0x1ac20c01u, 0x9b028020u,
                 0xca030000u, 0xd65f03c0u},
                1, {ArgKind::U64}, RetKind::U64, false,
                {{0x100000005ULL}, {~4ULL}, {5}, {0}}});
  // Keep valid sign propagation and reject look-alikes with different bits.
  const std::vector<InputVec> sdiv32_inputs = {
      {0xfffffffbu}, {0xffffffffu}, {0}, {5}, {0x80000000u}, {0x7fffffffu}};
  auto signed_magic32 = [&](const char* name, uint32_t low, uint32_t high,
                            uint32_t mul, uint32_t shift1, uint32_t shift2,
                            uint32_t add, RetKind ret = RetKind::U32) {
    std::vector<uint32_t> words = {low, high, mul, shift1};
    if (shift2 != 0u) words.push_back(shift2);
    words.insert(words.end(), {0x531f7c09u, add, 0xd65f03c0u});
    cs.push_back({name, "arith32", words, 1, {ArgKind::U32}, ret,
                  false, sdiv32_inputs});
  };
  signed_magic32("sdiv_magic_lsr32", 0x528aaac8u, 0x72aaaaa8u,
                 0x9b287c08u, 0xd360fd08u, 0u, 0x0b090100u);
  signed_magic32("sdiv_magic_wide_add", 0x528aaac8u, 0x72aaaaa8u,
                 0x9b287c08u, 0x9360fd08u, 0u, 0x8b090100u, RetKind::U64);
  signed_magic32("sdiv_magic_umull", 0x528aaac8u, 0x72aaaaa8u,
                 0x9ba87c08u, 0x9360fd08u, 0u, 0x0b090100u);
  auto magic5 = [&](const char* name, uint32_t shift1, uint32_t shift2) {
    signed_magic32(name, 0x528ccce8u, 0x72acccc8u, 0x9b287c08u,
                   shift1, shift2, 0x0b090100u);
  };
  magic5("sdiv_magic_asr33", 0x9361fd08u, 0u);
  magic5("sdiv_magic_lsr33", 0xd361fd08u, 0u);
  magic5("sdiv_magic_lsr_x_asr_w", 0xd360fd08u, 0x13017d08u);
  magic5("sdiv_magic_asr_x_lsr_w", 0x9360fd08u, 0x53017d08u);
  magic5("sdiv_magic_lsr_x_asr_x", 0xd360fd08u, 0x9341fd08u);
  magic5("sdiv_magic_asr_x_lsr_x", 0x9360fd08u, 0xd341fd08u);
  // A 64-bit product distinguishes an exact sign-extended multiplier from
  // a different constant with the same low 32 bits.
  auto magic_constant_bits = [&](const char* name, std::vector<uint32_t> words) {
    cs.push_back({name, "arith32", words, 1, {ArgKind::U32}, RetKind::U32,
                  false, sdiv32_inputs});
  };
  magic_constant_bits("sdiv_magic_exact_positive",
    {0xd28aaac8u, 0xf2aaaaa8u, 0x93407c0au, 0x9b087d48u, 0xd360fd08u,
     0x531f7c09u, 0x0b090100u, 0xd65f03c0u});
  magic_constant_bits("sdiv_magic_wrong_high_word",
    {0xd28aaac8u, 0xf2aaaaa8u, 0xf2c00028u, 0x93407c0au, 0x9b087d48u,
     0xd360fd08u, 0x531f7c09u, 0x0b090100u, 0xd65f03c0u});
  magic_constant_bits("sdiv_magic_exact_negative",
    {0x929b6d88u, 0xf2b24928u, 0x93407c0au, 0x9b087d48u, 0xd360fd08u,
     0x0b000108u, 0x13027d08u, 0x531f7c09u, 0x0b090100u, 0xd65f03c0u});
  magic_constant_bits("sdiv_magic_wrong_zero_extend",
    {0xd2849268u, 0xf2b24928u, 0x93407c0au, 0x9b087d48u, 0xd360fd08u,
     0x0b000108u, 0x13027d08u, 0x531f7c09u, 0x0b090100u, 0xd65f03c0u});
  // Separate unsigned direct and unsigned add-fixup matchers remain valid.
  magic_constant_bits("udiv_magic_high_bit",
    {0x52955568u, 0x72b55548u, 0x9ba87c08u, 0xd361fd08u, 0x2a0803e0u, 0xd65f03c0u});
  magic_constant_bits("udiv_magic_add_fixup",
    {0x528924a8u, 0x72a49248u, 0x9ba87c08u, 0xd360fd08u, 0x4b080009u,
     0x53017d29u, 0x0b090108u, 0x53027d00u, 0xd65f03c0u});
  // Preserve the add-x fixup and the independent 64-bit SMULH route.
  cs.push_back({"sdiv_magic_add_fixup", "arith32",
                {0x52849268u, 0x72b24928u, 0x9b287c08u, 0xd360fd08u,
                 0x0b000108u, 0x13027d08u, 0x531f7c09u, 0x0b090100u, 0xd65f03c0u},
                1, {ArgKind::U32}, RetKind::U32, false, sdiv32_inputs});
  cs.push_back({"sdiv_magic_smulh64", "arith",
                {0xd28aaac8u, 0xf2aaaaa8u, 0xf2caaaa8u, 0xf2eaaaa8u,
                 0x9b487c08u, 0xd37ffc09u, 0x8b090100u, 0xd65f03c0u},
                1, {ArgKind::U64}, RetKind::U64, false,
                {{~4ULL}, {0}, {5}, {0x8000000000000000ULL}, {0x7fffffffffffffffULL}}});
  // Add-x must take the high product word before adding x, and post-shift
  // the signed low word of the sum. The intervening ADD may itself be X-wide.
  auto add_fixup7 = [&](const char* name, uint32_t hi, uint32_t add, uint32_t post) {
    cs.push_back({name, "arith32",
                  {0x52849268u, 0x72b24928u, 0x9b287c08u, hi, add, post,
                   0x531f7c09u, 0x0b090100u, 0xd65f03c0u},
                  1, {ArgKind::U32}, RetKind::U32, false, sdiv32_inputs});
  };
  add_fixup7("sdiv_magic_add_x_word_asr", 0xd360fd08u, 0x8b000108u, 0x13027d08u);
  add_fixup7("sdiv_magic_add_x_wide_asr", 0xd360fd08u, 0x8b000108u, 0x9342fd08u);
  add_fixup7("sdiv_magic_add_w_wide_asr", 0xd360fd08u, 0x0b000108u, 0x9342fd08u);
  add_fixup7("sdiv_magic_add_early_shift", 0xd361fd08u, 0x0b000108u, 0x13017d08u);

  // Mutation-hardening differential execution suite (semantic audit blind spots):
  // covers register shift modulo masking (LSLV/LSRV/ASRV with counts >= width),
  // 32-bit UDIV/SDIV with dirty upper 32 bits, signed vs unsigned branch
  // predicates on negative operands, CBZ/CBNZ both-branch polarity, and
  // non-commutative 3-argument self-recursive call argument order/arity.
  cs.push_back({"reg_shift_mask32", "shift32",
                {0x1ac12008u, 0x1ac12409u, 0x1ac1280au, 0x4a090100u, 0x4a0a0000u, 0xd65f03c0u},
                2, {ArgKind::U32, ArgKind::U32}, RetKind::U32, false,
                {{0x80000001u, 0}, {0x80000001u, 1}, {0x80000001u, 31},
                 {0x80000001u, 32}, {0xdeadbeefu, 33}, {0xdeadbeefu, 63},
                 {0xdeadbeefu, 64}, {0x80000005u, 255}}});
  cs.push_back({"reg_shift_mask64", "shift64",
                {0x9ac12008u, 0x9ac12409u, 0x9ac1280au, 0xca090100u, 0xca0a0000u, 0xd65f03c0u},
                2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
                {{0x8000000000000001ULL, 0}, {0x8000000000000001ULL, 1},
                 {0x8000000000000001ULL, 31}, {0x8000000000000001ULL, 32},
                 {0x8000000000000001ULL, 63}, {0xfedcba9876543210ULL, 64},
                 {0xfedcba9876543210ULL, 65}, {0x8000000000000005ULL, 255}}});
  cs.push_back({"udiv32_dirty_hi", "arith32",
                {0x1ac10800u, 0xd65f03c0u},
                2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
                {{0x100000006ULL, 0x200000002ULL}, {0xffffffff00000009ULL, 0x100000003ULL},
                 {0x700000000ULL, 0x100000005ULL}, {0x00000001fffffff0ULL, 0x0000000100000004ULL}}});
  cs.push_back({"sdiv32_dirty_hi", "arith32",
                {0x1ac10c00u, 0xd65f03c0u},
                2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
                {{0x1fffffff6ULL, 0x200000002ULL}, {0x100000006ULL, 0x2fffffffeULL},
                 {0x580000000ULL, 0x3ffffffffULL}, {0x0000000100000007ULL, 0x0000000100000000ULL}}});
  cs.push_back({"branch_slt", "cond",
                {0xeb01001fu, 0x5400006bu, 0xd2800140u, 0xd65f03c0u, 0xd2800280u, 0xd65f03c0u},
                2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
                {{~0ULL, 1}, {1, ~0ULL}, {0x8000000000000000ULL, 0},
                 {0, 0x8000000000000000ULL}, {5, 5}, {4, 5}, {6, 5}}});
  cs.push_back({"branch_sgt", "cond",
                {0xeb01001fu, 0x5400006cu, 0xd2800160u, 0xd65f03c0u, 0xd28002c0u, 0xd65f03c0u},
                2, {ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
                {{~0ULL, 1}, {1, ~0ULL}, {0x8000000000000000ULL, 0},
                 {0, 0x8000000000000000ULL}, {5, 5}, {4, 5}, {6, 5}}});
  cs.push_back({"cbz64_both", "cond",
                {0xb4000060u, 0x91001c00u, 0xd65f03c0u, 0xd2800c60u, 0xd65f03c0u},
                1, {ArgKind::U64}, RetKind::U64, false,
                {{0}, {1}, {~0ULL}, {0x100000000ULL}}});
  cs.push_back({"cbnz32_both", "cond",
                {0x35000060u, 0x52800540u, 0xd65f03c0u, 0x11001400u, 0xd65f03c0u},
                1, {ArgKind::U64}, RetKind::U64, false,
                {{0}, {1}, {0x100000000ULL}, {0xffffffffULL}}});
  cs.push_back({"noncomm_self_call_3args", "call",
                {0xf81f0ffeu, 0xb4000100u, 0xd1000400u, 0x91001c28u, 0x91000c41u,
                 0xaa0803e2u, 0x97fffffau, 0xf84107feu, 0xd65f03c0u, 0xd2800c88u,
                 0x9b080820u, 0xf84107feu, 0xd65f03c0u},
                3, {ArgKind::U64, ArgKind::U64, ArgKind::U64}, RetKind::U64, false,
                {{0, 5, 2}, {1, 5, 2}, {2, 5, 2}, {3, 1, 9}}});
  return cs;
}

}  // namespace

int main() {
  namespace fs = std::filesystem;
  auto private_dir = [](const fs::path& base) -> fs::path {
    std::string pattern = (base / ".hex_arm64_diff_XXXXXX").string();
    char* p = mkdtemp(pattern.data());
    return p ? fs::path(p) : fs::path{};
  };
  fs::path tmp_dir = private_dir(fs::temp_directory_path());
  auto executable = [](const fs::path& dir) {
    if (dir.empty()) return false;
    const fs::path probe = dir / "probe";
    std::ofstream ofs(probe);
    ofs << "#!/bin/sh\nexit 0\n";
    ofs.close();
    if (!ofs || chmod(probe.c_str(), 0700) != 0) return false;
    return run_exec_binary(probe.string(), nullptr, nullptr, nullptr) == Verdict::PASS;
  };
  if (!executable(tmp_dir)) {
    if (!tmp_dir.empty()) fs::remove_all(tmp_dir);
    tmp_dir = private_dir(fs::current_path());
    if (!executable(tmp_dir)) {
      if (!tmp_dir.empty()) fs::remove_all(tmp_dir);
      std::fprintf(stderr, "cannot create executable private workspace\n");
      return 1;
    }
  }

  const char* cc = std::getenv("CC");
  if (!cc || !*cc) cc = "clang";

  const bool has_real_aarch64 = probe_real_aarch64_toolchain();
  const auto all_cases = build_cases();
  uint32_t pass_real_aarch64 = 0;
  uint32_t pass_emu_only = 0;
  uint32_t unsupported = 0;
  uint32_t unverifiable = 0;
  uint32_t failed = 0;

  for (size_t idx = 0; idx < all_cases.size(); ++idx) {
    const auto& c = all_cases[idx];
    // 1. Run oracle: prefer real AArch64 execution via qemu-aarch64; otherwise HexArm64EmuStateV2.
    std::vector<OracleOut> oracle_outs;
    bool oracle_ok = true;
    bool oracle_unverifiable = false;
    bool used_real_aarch64 = false;
    if (has_real_aarch64) {
      used_real_aarch64 = true;
      oracle_ok = run_real_aarch64_oracle(c, tmp_dir, &oracle_outs);
    } else {
      for (const auto& iv : c.inputs) {
        OracleOut oo = run_arm64_oracle(c, iv);
        if (!oo.ok) {
          if (oo.fault_code == HEX_ARM64_FAULT_UNSUPPORTED_INSN) {
            oracle_unverifiable = true;
            std::printf("[diff] %-24s UNVERIFIABLE (no qemu-aarch64 and emu unsupported)\n", c.name);
            break;
          }
          oracle_ok = false;
          std::printf("[diff] %-24s ORACLE_FAIL fault=%u\n", c.name, oo.fault_code);
          break;
        }
        oracle_outs.push_back(oo);
      }
    }
    if (oracle_unverifiable) {
      unverifiable++;
      failed++;
      continue;
    }
    if (!oracle_ok) {
      failed++;
      continue;
    }

    // 2. Decompile
    hex::Arena out_arena, scr_arena;
    out_arena.init_fixed(g_out_arena, sizeof(g_out_arena));
    scr_arena.init_fixed(g_scr_arena, sizeof(g_scr_arena));
    IrV2Inputs in{};
    in.words = c.words.data();
    in.word_count = static_cast<uint32_t>(c.words.size());
    in.base_addr = 0x10000ULL + idx * 0x100ULL;
    in.name = c.name;
    in.abi_variant = hex::abi::Arm64AbiVariant::DARWIN_ARM64;
    // This oracle measures register bits, not nominal C interpretation.
    // Request raw carriers uniformly without changing Display validation
    // (the original recursion fixture's strict ABI remains unresolved).
    in.raw_gp_return_carrier = true;

    IrV2Result r{};
    const HexStatus st = decompile_arm64_ir_v2(out_arena, scr_arena, in, &r);
    if (st != HEX_OK || !r.text || r.text_len == 0u) {
      if (c.may_be_unsupported) {
        unsupported++;
        if (std::getenv("HEX_DIFF_VERBOSE")) std::printf("[diff] %-24s UNSUPPORTED (expected)\n", c.name);
      } else {
        failed++;
        std::printf("[diff] %-24s UNSUPPORTED (unexpected status=%d stage=%u)\n",
                    c.name, static_cast<int>(st), static_cast<unsigned>(r.failed_stage));
      }
      continue;
    }

    const std::string emitted(r.text, r.text_len);
    if (c.min_structured_loops) {
      size_t pos = 0u;
      uint32_t loops = 0u;
      while ((pos = emitted.find("while (", pos)) != std::string::npos) {
        ++loops;
        pos += sizeof("while (") - 1u;
      }
      if (loops < c.min_structured_loops) {
        ++failed;
        std::printf("[diff] %-24s RECOVERY_FAIL (%u structured loops)\n", c.name, loops);
        continue;
      }
    }

    // 3. Emit C11 + UBSan driver and compile
    const std::string driver_src = build_driver_c(c, emitted);
    const fs::path src_path = tmp_dir / (std::string(c.name) + ".c");
    const fs::path bin_path = tmp_dir / c.name;
    const fs::path log_path = tmp_dir / (std::string(c.name) + ".log");
    {
      std::ofstream ofs(src_path);
      ofs << driver_src;
    }
    const std::string cmd = std::string(cc) +
        " -std=c11 -O0 -fsanitize=undefined -fno-sanitize-recover=all -w " +
        src_path.string() + " -o " + bin_path.string() + " -lm >" + log_path.string() + " 2>&1";
    const int compile_rc = std::system(cmd.c_str());
    if (compile_rc != 0) {
      failed++;
      std::ifstream ifs(log_path);
      std::string err((std::istreambuf_iterator<char>(ifs)), std::istreambuf_iterator<char>());
      std::printf("[diff] %-24s COMPILE_FAIL\n%s\n", c.name, err.substr(0, 400).c_str());
      continue;
    }

    // 4. Execute and compare bit-exact
    std::string run_out;
    int exit_code = 0;
    int sig_num = 0;
    const Verdict v = run_exec_binary(bin_path.string(), &run_out, &exit_code, &sig_num);
    if (v != Verdict::PASS) {
      failed++;
      std::printf("[diff] %-24s %s (exit=%d sig=%d)\n", c.name, verdict_name(v), exit_code, sig_num);
      continue;
    }

    std::istringstream iss(run_out);
    bool match = true;
    for (size_t i = 0; i < c.inputs.size(); ++i) {
      size_t row_idx = 0;
      unsigned long long got_ret = 0;
      unsigned int got_mem = 0;
      if (!(iss >> row_idx >> std::hex >> got_ret >> got_mem) || row_idx != i) {
        match = false;
        std::printf("[diff] %-24s MISMATCH (malformed output on input %zu)\n", c.name, i);
        break;
      }
      if (static_cast<uint64_t>(got_ret) != oracle_outs[i].ret_bits ||
          static_cast<uint32_t>(got_mem) != oracle_outs[i].mem_u32) {
        match = false;
        std::printf("[diff] %-24s MISMATCH input=%zu oracle=(%016llx, %08x) got=(%016llx, %08x)\n",
                    c.name, i,
                    static_cast<unsigned long long>(oracle_outs[i].ret_bits),
                    static_cast<unsigned>(oracle_outs[i].mem_u32),
                    got_ret, got_mem);
        break;
      }
    }
    if (match) {
      if (used_real_aarch64) pass_real_aarch64++;
      else pass_emu_only++;
      if (std::getenv("HEX_DIFF_VERBOSE")) {
        std::printf("[diff] %-24s %s (%zu inputs)\n",
                    c.name, used_real_aarch64 ? "PASS_REAL_AARCH64" : "PASS_EMU_ONLY", c.inputs.size());
      }
    } else {
      failed++;
    }
  }

  const bool display_w_return = verify_display_sdiv32(tmp_dir, cc, has_real_aarch64);
  if (!display_w_return) std::puts("[display-w-return] FAIL");
  std::error_code ec;
  fs::remove_all(tmp_dir, ec);
  std::printf("[diff-summary] total=%zu pass_real_aarch64=%u pass_emu_only=%u unsupported=%u unverifiable=%u fail=%u\n",
              all_cases.size(), pass_real_aarch64, pass_emu_only, unsupported, unverifiable, failed);
  return failed == 0u && display_w_return ? 0 : 1;
}
