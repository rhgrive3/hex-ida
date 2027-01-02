// x86-64 ISA execution oracle: native regression test for the x86_64 C decompiler.
//
// Each case starts several external compiler builds, so the run needs more
// than the default 60 s budget of scripts/run-cpp-native-tests.mjs (CI ASan).
// hex-native-timeout-ms: 240000
//
// Each case is a short x86-64 byte sequence that ends in `ret` (0xc3).
//   ORACLE    The bytes run natively on this CPU as a SysV call with inputs in rdi, rsi, rdx, rcx.
//             Every input runs in its own forked child. The result is the full rax value, or a trap
//             when the child dies of SIGFPE, SIGILL or SIGTRAP (architectural traps such as #DE).
//   CANDIDATE hex_engine_decompile_x86_64() turns the bytes into C. The C is compiled in every mode
//             of kModes and each mode runs every input. Every input runs in its own forked child in
//             the driver, so a trap or a crash ends only that input.
//               O0     ${CC:-cc} -std=c11 -O0 -fwrapv
//               O2     ${CC:-cc} -std=c11 -O2                 (no -fwrapv: signed overflow is UB)
//               UBSAN  ${CC:-cc} -std=c11 -O1 -fsanitize=undefined -fno-sanitize-recover=all
//                      (skipped with a printed note when the compiler cannot build and run UBSan)
//   COMPARE   The candidate value is compared with the oracle rax at the bit width of the
//             candidate's emitted return type (uint64/int64: 64 bits, int32/uint32: low 32 bits,
//             int16/uint16: 16 bits, int8/uint8: 8 bits). A narrow return type cannot show
//             rax[63:32], so upper-half defects are only visible on 64-bit returns. The table
//             prints the width for each case.
//             Traps: an input passes when the oracle and the candidate both trap. The signal number
//             is not compared. A trap on one side only is a mismatch.
//             Memory (flag `mem`): rdi is a pointer to a 256-byte buffer, 16-byte aligned, with a
//             fixed pattern. The oracle and the candidate each get their own fresh copy, in their own
//             process. After the call the full buffer is compared as well as rax. The rdi input is
//             not used for mem cases; rsi, rdx and rcx are.
//
// Verdicts:
//   PASS          every input in every mode matches the oracle.
//   MISMATCH      an input or a mode gives a different value or buffer, or a trap on one side only.
//   SEGV          the candidate died of SIGSEGV. This is its own failure class, never a trap.
//   UBSAN         a mode printed a UBSan runtime error.
//   UNSUPPORTED   decompile status != HEX_OK. Accepted only when may_be_unsupported is set.
//   COMPILE_FAIL  the emitted C does not compile in a mode.
//   RUN_FAIL      the emitted C does not run to completion or prints malformed output (a timeout too).
//   NO_FUNCTION   the emitted C has no definition for the case function.
//   BAD_RET_TYPE  the return type is not one of the fixed-width integer types.
//   HYGIENE       "nofake" group only: HEX_OK output has a memory access, or a literal equal
//                 to a byte of the unsupported instruction (a mis-decoded constant).
//   ORACLE_FAULT  the bytes died natively with a signal other than a trap (a bad encoding in this test).
//   SKIP_CPU      the case needs a CPU feature this host lacks. Not a failure.
//
// A row is PASS only when every mode passes. A failing row's detail lists each failing mode.
// A mode skipped for lack of UBSan (tag SKIP) is not a failure.
//
// "nofake" rule: an unsupported instruction must never produce a HEX_OK result that is wrong.
// UNSUPPORTED is the correct answer for those cases. HEX_OK must still compute the oracle value.
//
// Prelude: the decompiler output is self-contained. It emits its own uint8..uint64 and int8..int64
// typedefs and needs no extra headers. The driver adds only the POSIX and stdio headers it uses.
//
// Driver protocol (candidate), one line per input:
//   "<k> ok <hex64>"            or  "<k> ok <hex64> <512 hex chars of buffer>"   (mem cases)
//   "<k> signal <n>"            the child died of signal n
//   "<k> exit <n>"              the child exited with status n (UBSan exits non-zero)
//
// Groups: flags | partial | stack | control | nofake | div | imul16 | popcnt | rep | loop | shift | x87.
//
// Environment:
//   HEX_X86_ORACLE_REPORT=1  print the full per-case table (per-mode verdicts) and exit 0.
//   HEX_X86_ORACLE_DUMP=PATH write the oracle values as JSON for the WASM product test
//                            (tools/validation/x86-64-isa/wasm-exec-oracle.test.mjs).
//   CC                       C compiler for candidate output (default: cc).
//
// Non-Linux or non-x86-64 hosts: skipped with exit 0.

#include "../src/targets/x86_64_decomp.hpp"

#include <algorithm>
#include <chrono>
#include <cctype>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

#if defined(__linux__) && defined(__x86_64__)
#define HEX_X86_ORACLE_NATIVE 1
#include <cerrno>
#include <cpuid.h>
#include <signal.h>
#include <spawn.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>
#include <filesystem>
#else
#define HEX_X86_ORACLE_NATIVE 0
#endif

namespace {

constexpr uint64_t kBaseAddr = 0x401000ULL;

struct Case {
  const char* name;                      // also the C function name (identifier)
  const char* group;                     // flags | partial | stack | control | nofake | div | imul16 | popcnt | rep | loop | shift | x87
  std::vector<uint8_t> code;             // ends in 0xc3 (ret)
  bool may_be_unsupported;               // UNSUPPORTED is an accepted answer
  bool native_only;                      // oracle depends on the host CPU; not dumped to JSON
  const char* cpu_feature;               // __builtin_cpu_supports() name, or nullptr
  std::vector<uint8_t> mid_insn_bytes;   // nofake: literals that must not appear in HEX_OK output
  const char* asm_text;                  // source listing for reviewers
  bool mem = false;                      // rdi is a 256-byte buffer (see the header comment)
};

// Rows generated by assembling each listing with GNU as and checking the disassembly with objdump.
const std::vector<Case>& cases() {
  static const std::vector<Case> kCases = {
    {"flags_add_cf_setb", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; setb al ; movzx eax, al ; ret)"},
    {"flags_add_of_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; seto al ; movzx eax, al ; ret)"},
    {"flags_add_sf_sets", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x0f, 0x98, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; sets al ; movzx eax, al ; ret)"},
    {"flags_add_zf_sete", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; sete al ; movzx eax, al ; ret)"},
    {"flags_add_pf_setp", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x0f, 0x9a, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; setp al ; movzx eax, al ; ret)"},
    {"flags_add_cf_jc", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x72, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; jc 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_add_of_jo", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x70, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; jo 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_add_sf_js", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x78, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; js 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_add_zf_jz", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x74, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; jz 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_add_pf_jp", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x7a, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; jp 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_cmp_of_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; seto al ; movzx eax, al ; ret)"},
    {"flags_cmp_pf_jp", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x7a, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; jp 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_cmp_pf_setnp", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x0f, 0x9b, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; setnp al ; movzx eax, al ; ret)"},
    {"flags_sub_lt_setl", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x0f, 0x9c, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; setl al ; movzx eax, al ; ret)"},
    {"flags_sub_gt_setg", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x0f, 0x9f, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; setg al ; movzx eax, al ; ret)"},
    {"flags_sub_below_setb", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; setb al ; movzx eax, al ; ret)"},
    {"flags_sub_above_seta", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x0f, 0x97, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; seta al ; movzx eax, al ; ret)"},
    {"flags_sub_lt_jl", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x7c, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; jl 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_sub_gt_jg", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x7f, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; jg 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_sub_below_jb", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x72, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; jb 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_sub_above_ja", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x77, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; ja 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_test_sign_js", "flags", {0x48, 0x89, 0xf8, 0x48, 0x85, 0xf0, 0x78, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; test rax, rsi ; js 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"flags_test_zero_setz", "flags", {0x48, 0x89, 0xf8, 0x48, 0x85, 0xf0, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; test rax, rsi ; setz al ; movzx eax, al ; ret)"},
    {"flags_adc_carry_in_stc", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0x11, 0xf0, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; adc rax, rsi ; ret)"},
    {"flags_adc_carry_in_clc", "flags", {0xf8, 0x48, 0x89, 0xf8, 0x48, 0x11, 0xf0, 0xc3}, false, false, nullptr, {}, R"(clc ; mov rax, rdi ; adc rax, rsi ; ret)"},
    {"flags_adc_carry_from_cmp", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x48, 0x89, 0xd0, 0x48, 0x11, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; mov rax, rdx ; adc rax, rcx ; ret)"},
    {"flags_sbb_borrow_from_cmp", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x48, 0x89, 0xd0, 0x48, 0x19, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; mov rax, rdx ; sbb rax, rcx ; ret)"},
    {"flags_sbb_borrow_in_stc", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0x19, 0xf0, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; sbb rax, rsi ; ret)"},
    {"flags_inc_preserves_cf", "flags", {0x48, 0x89, 0xf8, 0xf9, 0x48, 0xff, 0xc0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; stc ; inc rax ; setb al ; movzx eax, al ; ret)"},
    {"flags_dec_preserves_cf", "flags", {0x48, 0x89, 0xf8, 0xf9, 0x48, 0xff, 0xc8, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; stc ; dec rax ; setb al ; movzx eax, al ; ret)"},
    {"flags_inc_keeps_add_carry", "flags", {0x49, 0x89, 0xf9, 0x49, 0x01, 0xf1, 0x48, 0x89, 0xd0, 0x48, 0xff, 0xc0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov r9, rdi ; add r9, rsi ; mov rax, rdx ; inc rax ; setb al ; movzx eax, al ; ret)"},
    {"flags_rcl_by1", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0xd1, 0xd0, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; rcl rax, 1 ; ret)"},
    {"flags_rcr_by1", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0xd1, 0xd8, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; rcr rax, 1 ; ret)"},
    {"flags_rcl_by_cl", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x89, 0xd1, 0x48, 0xd3, 0xd0, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; mov ecx, edx ; rcl rax, cl ; ret)"},
    {"flags_rcr_by_cl", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x89, 0xd1, 0x48, 0xd3, 0xd8, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; mov ecx, edx ; rcr rax, cl ; ret)"},
    {"flags_shl_cl0_keeps_cf", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x89, 0xd1, 0x48, 0xd3, 0xe0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; mov ecx, edx ; shl rax, cl ; setb al ; movzx eax, al ; ret)"},
    {"flags_shr_cl0_keeps_cf", "flags", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x89, 0xd1, 0x48, 0xd3, 0xe8, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; mov ecx, edx ; shr rax, cl ; setb al ; movzx eax, al ; ret)"},
    {"flags_cmovc_after_add", "flags", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0x48, 0x89, 0xca, 0x48, 0x0f, 0x42, 0xc2, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; mov rdx, rcx ; cmovb rax, rdx ; ret)"},
    {"flags_cmovo_after_sub", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x48, 0x0f, 0x40, 0xc2, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; cmovo rax, rdx ; ret)"},
    {"flags_and_clears_cf", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0x21, 0xf0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; and rax, rsi ; setb al ; movzx eax, al ; ret)"},
    {"flags_or_clears_of", "flags", {0x49, 0xb8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x49, 0x83, 0xc0, 0x01, 0x48, 0x89, 0xf8, 0x48, 0x09, 0xf0, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(movabs r8, 0x7fffffffffffffff ; add r8, 1 ; mov rax, rdi ; or rax, rsi ; seto al ; movzx eax, al ; ret)"},
    {"flags_xor_clears_cf", "flags", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0x31, 0xf0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(stc ; mov rax, rdi ; xor rax, rsi ; setb al ; movzx eax, al ; ret)"},
    {"flags_and_jl_is_sign", "flags", {0x48, 0x89, 0xf8, 0x48, 0x21, 0xf0, 0x7c, 0x06, 0xb8, 0x00, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; and rax, rsi ; jl 1f ; mov eax, 0 ; ret ; 1: ; mov eax, 1 ; ret)"},
    {"partial_mov_al_keeps_upper", "partial", {0x48, 0x89, 0xf8, 0xb0, 0x5a, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov al, 0x5a ; ret)"},
    {"partial_mov_ah_keeps_upper", "partial", {0x48, 0x89, 0xf8, 0xb4, 0x5a, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov ah, 0x5a ; ret)"},
    {"partial_mov_ax_keeps_upper", "partial", {0x48, 0x89, 0xf8, 0x66, 0xb8, 0x34, 0x12, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov ax, 0x1234 ; ret)"},
    {"partial_mov_al_sil_keeps_upper", "partial", {0x48, 0x89, 0xf8, 0x40, 0x88, 0xf0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov al, sil ; ret)"},
    {"partial_add_al_sil_keeps_upper", "partial", {0x48, 0x89, 0xf8, 0x40, 0x00, 0xf0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add al, sil ; ret)"},
    {"partial_mov_eax_esi_zero_upper", "partial", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x89, 0xf0, 0xc3}, false, false, nullptr, {}, R"(mov rax, -1 ; mov eax, esi ; ret)"},
    {"partial_xchg_eax_esi_zero_upper", "partial", {0x48, 0x89, 0xf8, 0x96, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; xchg eax, esi ; ret)"},
    {"partial_xchg_esi_edi_zero_upper", "partial", {0x87, 0xfe, 0x48, 0x89, 0xf0, 0xc3}, false, false, nullptr, {}, R"(xchg esi, edi ; mov rax, rsi ; ret)"},
    {"partial_movzx_eax_dil", "partial", {0x40, 0x0f, 0xb6, 0xc7, 0xc3}, false, false, nullptr, {}, R"(movzx eax, dil ; ret)"},
    {"partial_movzx_rax_si", "partial", {0x48, 0x0f, 0xb7, 0xc6, 0xc3}, false, false, nullptr, {}, R"(movzx rax, si ; ret)"},
    {"partial_movsx_rax_dil", "partial", {0x48, 0x0f, 0xbe, 0xc7, 0xc3}, false, false, nullptr, {}, R"(movsx rax, dil ; ret)"},
    {"partial_movsxd_rax_edi", "partial", {0x48, 0x63, 0xc7, 0xc3}, false, false, nullptr, {}, R"(movsxd rax, edi ; ret)"},
    {"partial_cmovne_false_zero_upper", "partial", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x48, 0x39, 0xff, 0x0f, 0x45, 0xc6, 0xc3}, false, false, nullptr, {}, R"(mov rax, -1 ; cmp rdi, rdi ; cmovne eax, esi ; ret)"},
    {"partial_cmove_true_zero_upper", "partial", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x48, 0x39, 0xff, 0x0f, 0x44, 0xc6, 0xc3}, false, false, nullptr, {}, R"(mov rax, -1 ; cmp rdi, rdi ; cmove eax, esi ; ret)"},
    {"partial_cmovne_false_64_keeps", "partial", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x48, 0x39, 0xff, 0x48, 0x0f, 0x45, 0xc6, 0xc3}, false, false, nullptr, {}, R"(mov rax, -1 ; cmp rdi, rdi ; cmovne rax, rsi ; ret)"},
    {"partial_mov_eax_esi_upper_observed", "partial", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x89, 0xf0, 0x48, 0xc1, 0xe8, 0x20, 0xc3}, false, false, nullptr, {}, R"(mov rax, -1 ; mov eax, esi ; shr rax, 32 ; ret)"},
    {"partial_movzx_eax_dil_upper_observed", "partial", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x40, 0x0f, 0xb6, 0xc7, 0x48, 0xc1, 0xe8, 0x20, 0xc3}, false, false, nullptr, {}, R"(mov rax, -1 ; movzx eax, dil ; shr rax, 32 ; ret)"},
    {"partial_mov_al_sil_upper_observed", "partial", {0x48, 0x89, 0xf8, 0x40, 0x88, 0xf0, 0x48, 0xc1, 0xe8, 0x08, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov al, sil ; shr rax, 8 ; ret)"},
    {"stack_push_rsp_pop_rax_is_old_rsp", "stack", {0x48, 0x89, 0xe2, 0x54, 0x58, 0x48, 0x29, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov rdx, rsp ; push rsp ; pop rax ; sub rax, rdx ; ret)"},
    {"stack_push_rsp_pop_rsp_net_zero", "stack", {0x48, 0x89, 0xe2, 0x54, 0x5c, 0x48, 0x89, 0xe0, 0x48, 0x29, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov rdx, rsp ; push rsp ; pop rsp ; mov rax, rsp ; sub rax, rdx ; ret)"},
    {"stack_push_pop_roundtrip", "stack", {0x57, 0x56, 0x58, 0x5a, 0x48, 0x01, 0xd0, 0xc3}, false, false, nullptr, {}, R"(push rdi ; push rsi ; pop rax ; pop rdx ; add rax, rdx ; ret)"},
    {"stack_push_load_top", "stack", {0x57, 0x48, 0x8b, 0x04, 0x24, 0x5a, 0xc3}, false, false, nullptr, {}, R"(push rdi ; mov rax, [rsp] ; pop rdx ; ret)"},
    {"stack_push2_load_second", "stack", {0x57, 0x56, 0x48, 0x8b, 0x44, 0x24, 0x08, 0x5a, 0x5a, 0xc3}, false, false, nullptr, {}, R"(push rdi ; push rsi ; mov rax, [rsp+8] ; pop rdx ; pop rdx ; ret)"},
    {"stack_pop_rsp_discards_increment", "stack", {0x49, 0x89, 0xe0, 0x41, 0x50, 0x5c, 0x48, 0x89, 0xe0, 0x4c, 0x29, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov r8, rsp ; push r8 ; pop rsp ; mov rax, rsp ; sub rax, r8 ; ret)"},
    {"control_mov_rax_rdi", "control", {0x48, 0x89, 0xf8, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; ret)"},
    {"control_add_plain", "control", {0x48, 0x89, 0xf8, 0x48, 0x01, 0xf0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; add rax, rsi ; ret)"},
    {"control_sub_rdx_rcx", "control", {0x48, 0x89, 0xd0, 0x48, 0x29, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdx ; sub rax, rcx ; ret)"},
    {"control_xor_zero", "control", {0x31, 0xc0, 0xc3}, false, false, nullptr, {}, R"(xor eax, eax ; ret)"},
    {"control_imul_plain", "control", {0x48, 0x89, 0xf8, 0x48, 0x0f, 0xaf, 0xc6, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; imul rax, rsi ; ret)"},
    {"control_shl_cl_plain", "control", {0x48, 0x89, 0xf8, 0x89, 0xd1, 0x48, 0xd3, 0xe0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov ecx, edx ; shl rax, cl ; ret)"},
    {"nofake_popcnt_rax_rdi_ret", "nofake", {0xf3, 0x48, 0x0f, 0xb8, 0xc7, 0xc3}, true, false, "popcnt", {0xf3, 0x48, 0xb8, 0xc7}, R"(popcnt rax, rdi ; ret)"},
    {"nofake_popcnt_before_add", "nofake", {0xf3, 0x48, 0x0f, 0xb8, 0xc7, 0x48, 0x83, 0xc0, 0x01, 0xc3}, true, false, "popcnt", {0xf3, 0x48, 0xb8, 0xc7}, R"(popcnt rax, rdi ; add rax, 1 ; ret)"},
    {"nofake_popcnt32_before_add", "nofake", {0xf3, 0x0f, 0xb8, 0xc7, 0x48, 0x83, 0xc0, 0x01, 0xc3}, true, false, "popcnt", {0xf3, 0xb8, 0xc7}, R"(popcnt eax, edi ; add rax, 1 ; ret)"},
    {"nofake_vpxor_then_add", "nofake", {0x48, 0x89, 0xf8, 0xc5, 0xf1, 0xef, 0xc9, 0x48, 0x83, 0xc0, 0x01, 0xc3}, true, false, "avx", {0xc5, 0xf1, 0xef, 0xc9}, R"(mov rax, rdi ; vpxor xmm1, xmm1, xmm1 ; add rax, 1 ; ret)"},
    {"nofake_pshufb_before_mov", "nofake", {0x66, 0x0f, 0x38, 0x00, 0xc1, 0x48, 0x89, 0xf8, 0xc3}, true, false, "ssse3", {0x66, 0xc1}, R"(pshufb xmm0, xmm1 ; mov rax, rdi ; ret)"},
    {"nofake_pshufb_fed_by_movq", "nofake", {0x66, 0x48, 0x0f, 0x6e, 0xc7, 0x66, 0x48, 0x0f, 0x6e, 0xce, 0x66, 0x0f, 0x38, 0x00, 0xc1, 0x66, 0x48, 0x0f, 0x7e, 0xc0, 0xc3}, true, false, "ssse3", {0x66, 0xc1}, R"(movq xmm0, rdi ; movq xmm1, rsi ; pshufb xmm0, xmm1 ; movq rax, xmm0 ; ret)"},
    {"nofake_crc32_r64_ret", "nofake", {0x48, 0x89, 0xf8, 0xf2, 0x48, 0x0f, 0x38, 0xf1, 0xc7, 0xc3}, true, false, "sse4.2", {0xf2, 0xf1, 0xc7}, R"(mov rax, rdi ; crc32 rax, rdi ; ret)"},
    {"nofake_cpuid_before_add", "nofake", {0x53, 0x89, 0xf8, 0x0f, 0xa2, 0x5b, 0x48, 0x83, 0xc0, 0x01, 0xc3}, true, true, nullptr, {0xa2}, R"(push rbx ; mov eax, edi ; cpuid ; pop rbx ; add rax, 1 ; ret)"},
    {"flags_imul64_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0x0f, 0xaf, 0xc6, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; imul rax, rsi ; seto al ; movzx eax, al ; ret)"},
    {"flags_imul3_32_jo", "flags", {0x69, 0xc7, 0xe8, 0x03, 0x00, 0x00, 0x70, 0x01, 0xc3, 0xb8, 0xff, 0xff, 0xff, 0xff, 0xc3}, false, false, nullptr, {}, R"(imul eax, edi, 1000 ; jo 1f ; ret ; 1: mov eax, -1 ; ret)"},
    {"flags_mul64_setc", "flags", {0x48, 0x89, 0xf8, 0x48, 0xf7, 0xe6, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mul rsi ; setc al ; movzx eax, al ; ret)"},
    {"flags_imul1_64_setc", "flags", {0x48, 0x89, 0xf8, 0x48, 0xf7, 0xee, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; imul rsi ; setc al ; movzx eax, al ; ret)"},
    {"flags_neg_setc", "flags", {0x48, 0x89, 0xf8, 0x48, 0xf7, 0xd8, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; neg rax ; setc al ; movzx eax, al ; ret)"},
    {"flags_neg_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0xf7, 0xd8, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; neg rax ; seto al ; movzx eax, al ; ret)"},
    {"flags_shl1_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0xd1, 0xe0, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; shl rax, 1 ; seto al ; movzx eax, al ; ret)"},
    {"flags_shr1_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0xd1, 0xe8, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; shr rax, 1 ; seto al ; movzx eax, al ; ret)"},
    {"flags_sar3_setc", "flags", {0x48, 0x89, 0xf8, 0x48, 0xc1, 0xf8, 0x03, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sar rax, 3 ; setc al ; movzx eax, al ; ret)"},
    {"flags_ror1_seto", "flags", {0x48, 0x89, 0xf8, 0x48, 0xd1, 0xc8, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; ror rax, 1 ; seto al ; movzx eax, al ; ret)"},
    {"flags_rol8_by_cl", "flags", {0x89, 0xf8, 0x89, 0xf1, 0xd2, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov ecx, esi ; rol al, cl ; ret)"},
    {"flags_rcr8_by_cl", "flags", {0x48, 0x39, 0xf7, 0x48, 0x89, 0xd0, 0xd2, 0xd8, 0xc3}, false, false, nullptr, {}, R"(cmp rdi, rsi ; mov rax, rdx ; rcr al, cl ; ret)"},
    {"flags_cmc_adc", "flags", {0x48, 0x39, 0xf7, 0xf5, 0xb8, 0x0a, 0x00, 0x00, 0x00, 0x48, 0x83, 0xd0, 0x00, 0xc3}, false, false, nullptr, {}, R"(cmp rdi, rsi ; cmc ; mov eax, 10 ; adc rax, 0 ; ret)"},
    {"flags_sbb_of", "flags", {0x48, 0x89, 0xf8, 0x48, 0x29, 0xf0, 0x48, 0x89, 0xd0, 0x48, 0x19, 0xc8, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; sub rax, rsi ; mov rax, rdx ; sbb rax, rcx ; seto al ; movzx eax, al ; ret)"},
    {"flags_dec_jnz_loop", "control", {0x31, 0xc0, 0x48, 0x89, 0xf9, 0x83, 0xe1, 0x0f, 0x74, 0x08, 0x48, 0x01, 0xf0, 0x48, 0xff, 0xc9, 0x75, 0xf8, 0xc3}, false, false, nullptr, {}, R"(xor eax, eax ; mov rcx, rdi ; and ecx, 15 ; jz 2f ; 1: add rax, rsi ; dec rcx ; jnz 1b ; 2: ret)"},
    {"flags_undef_zf_after_imul", "nofake", {0x48, 0x89, 0xf8, 0x48, 0x0f, 0xaf, 0xc6, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, true, false, nullptr, {}, R"(mov rax, rdi ; imul rax, rsi ; setz al ; movzx eax, al ; ret)"},
    {"flags_entry_cf_read", "nofake", {0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, true, false, nullptr, {}, R"(setc al ; movzx eax, al ; ret)"},
    {"partial_xchg_r64_87", "partial", {0x48, 0x87, 0xf7, 0x48, 0x89, 0xf0, 0x48, 0x29, 0xf8, 0xc3}, false, false, nullptr, {}, R"(xchg rsi, rdi ; mov rax, rsi ; sub rax, rdi ; ret)"},
    {"control_undecodable_tail_after_ret", "control", {0x48, 0x8d, 0x04, 0x37, 0xc3, 0xf3, 0x48, 0x0f, 0xb8, 0xc7, 0xc3}, false, false, nullptr, {}, R"(lea rax, [rdi+rsi] ; ret ; popcnt rax, rdi ; ret)"},
    {"nofake_branch_into_undecodable_tail", "nofake", {0x48, 0x85, 0xff, 0x74, 0x04, 0x48, 0x89, 0xf8, 0xc3, 0xf3, 0x48, 0x0f, 0xb8, 0xc6, 0xc3}, true, false, nullptr, {}, R"(test rdi, rdi ; je 1f ; mov rax, rdi ; ret ; 1: popcnt rax, rsi ; ret)"},
    // Rows added with llvm-mc -triple=x86_64 -filetype=obj and objcopy -O binary -j .text
    // (intel syntax). Each listing is the source of its bytes.
    {"div_u32_rem_edx", "div", {0x89, 0xf8, 0x31, 0xd2, 0xf7, 0xf6, 0x89, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; xor edx, edx ; div esi ; mov eax, edx ; ret)", false},
    {"div_u32_zero_de", "div", {0x89, 0xf8, 0x31, 0xd2, 0xf7, 0xf1, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; xor edx, edx ; div ecx ; ret)", false},
    {"div_u32_quot_overflow_de", "div", {0x89, 0xf8, 0x89, 0xf2, 0xf7, 0xf1, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov edx, esi ; div ecx ; ret)", false},
    {"div_u64_quot", "div", {0x48, 0x89, 0xf8, 0x31, 0xd2, 0x48, 0xf7, 0xf6, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; xor edx, edx ; div rsi ; ret)", false},
    {"div_u64_hi_overflow_de", "div", {0x48, 0x89, 0xf8, 0x48, 0x89, 0xf2, 0x48, 0xf7, 0xf1, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; mov rdx, rsi ; div rcx ; ret)", false},
    {"idiv_i32_quot_int_min_de", "div", {0x89, 0xf8, 0x99, 0xf7, 0xfe, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; cdq ; idiv esi ; ret)", false},
    {"idiv_i32_rem_signed", "div", {0x89, 0xf8, 0x99, 0xf7, 0xfe, 0x89, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; cdq ; idiv esi ; mov eax, edx ; ret)", false},
    {"idiv_i64_quot_int_min_de", "div", {0x48, 0x89, 0xf8, 0x48, 0x99, 0x48, 0xf7, 0xfe, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cqo ; idiv rsi ; ret)", false},
    {"idiv_i64_rem_signed", "div", {0x48, 0x89, 0xf8, 0x48, 0x99, 0x48, 0xf7, 0xfe, 0x48, 0x89, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cqo ; idiv rsi ; mov rax, rdx ; ret)", false},
    {"div_u8_quot_overflow_de", "div", {0x89, 0xf8, 0xf6, 0xf1, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; div cl ; movzx eax, ax ; ret)", false},
    {"div_u8_ah_remainder", "div", {0x89, 0xf8, 0x40, 0xf6, 0xf6, 0x0f, 0xb6, 0xc4, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; div sil ; movzx eax, ah ; ret)", false},
    {"div_u16_dx_ax_overflow_de", "div", {0x89, 0xf8, 0x89, 0xf2, 0x66, 0xf7, 0xf1, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov edx, esi ; div cx ; movzx eax, ax ; ret)", false},
    {"idiv_i8_int_min_de", "div", {0x66, 0x40, 0x0f, 0xbe, 0xc7, 0x40, 0xf6, 0xfe, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(movsx ax, dil ; idiv sil ; movzx eax, ax ; ret)", false},
    {"idiv_i8_rem_ah", "div", {0x66, 0x40, 0x0f, 0xbe, 0xc7, 0xf6, 0xf9, 0x0f, 0xb6, 0xc4, 0xc3}, false, false, nullptr, {}, R"(movsx ax, dil ; idiv cl ; movzx eax, ah ; ret)", false},
    {"imul16_ax_si_low", "imul16", {0x89, 0xf8, 0x66, 0x0f, 0xaf, 0xc6, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; imul ax, si ; movzx eax, ax ; ret)", false},
    {"imul16_ax_si_imm_7fff", "imul16", {0x89, 0xf8, 0x66, 0x69, 0xc6, 0xff, 0x7f, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; imul ax, si, 0x7fff ; movzx eax, ax ; ret)", false},
    {"imul16_one_op_signed_dxax", "imul16", {0x89, 0xf8, 0x66, 0xf7, 0xee, 0x0f, 0xb7, 0xc0, 0x0f, 0xb7, 0xd2, 0xc1, 0xe2, 0x10, 0x09, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; imul si ; movzx eax, ax ; movzx edx, dx ; shl edx, 16 ; or eax, edx ; ret)", false},
    {"mul16_one_op_unsigned_dxax", "imul16", {0x89, 0xf8, 0x66, 0xf7, 0xe6, 0x0f, 0xb7, 0xc0, 0x0f, 0xb7, 0xd2, 0xc1, 0xe2, 0x10, 0x09, 0xd0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mul si ; movzx eax, ax ; movzx edx, dx ; shl edx, 16 ; or eax, edx ; ret)", false},
    {"mul8_al_sil_ax", "imul16", {0x89, 0xf8, 0x40, 0xf6, 0xe6, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mul sil ; movzx eax, ax ; ret)", false},
    {"imul8_al_sil_ax", "imul16", {0x89, 0xf8, 0x40, 0xf6, 0xee, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; imul sil ; movzx eax, ax ; ret)", false},
    {"popcnt_rax_rdi", "popcnt", {0xf3, 0x48, 0x0f, 0xb8, 0xc7, 0xc3}, false, false, "popcnt", {}, R"(popcnt rax, rdi ; ret)", false},
    {"popcnt_eax_edi", "popcnt", {0xf3, 0x0f, 0xb8, 0xc7, 0xc3}, false, false, "popcnt", {}, R"(popcnt eax, edi ; ret)", false},
    {"popcnt_ax_di_keeps_upper", "popcnt", {0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x66, 0xf3, 0x0f, 0xb8, 0xc7, 0xc3}, false, false, "popcnt", {}, R"(mov rax, -1 ; popcnt ax, di ; ret)", false},
    {"popcnt_rax_jz_zf", "popcnt", {0xf3, 0x48, 0x0f, 0xb8, 0xc7, 0x74, 0x06, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x02, 0x00, 0x00, 0x00, 0xc3}, false, false, "popcnt", {}, R"(popcnt rax, rdi ; jz 1f ; mov eax, 1 ; ret ; 1: mov eax, 2 ; ret)", false},
    {"popcnt_rax_setz", "popcnt", {0xf3, 0x48, 0x0f, 0xb8, 0xc7, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, "popcnt", {}, R"(popcnt rax, rdi ; setz al ; movzx eax, al ; ret)", false},
    {"popcnt_eax_sete_zf", "popcnt", {0xf3, 0x0f, 0xb8, 0xc7, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, "popcnt", {}, R"(popcnt eax, edi ; sete al ; movzx eax, al ; ret)", false},
    {"rep_stosb_count_end", "rep", {0x49, 0x89, 0xf8, 0x48, 0x89, 0xf0, 0x48, 0x89, 0xd1, 0x83, 0xe1, 0x1f, 0xf3, 0xaa, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0x48, 0x01, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; mov rax, rsi ; mov rcx, rdx ; and ecx, 31 ; rep stosb ; mov rax, rdi ; sub rax, r8 ; add rax, rcx ; ret)", true},
    {"rep_stosd_count_end", "rep", {0x49, 0x89, 0xf8, 0x89, 0xf0, 0x48, 0x89, 0xd1, 0x83, 0xe1, 0x1f, 0xf3, 0xab, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0x48, 0x01, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; mov eax, esi ; mov rcx, rdx ; and ecx, 31 ; rep stosd ; mov rax, rdi ; sub rax, r8 ; add rax, rcx ; ret)", true},
    {"rep_stosq_count_end", "rep", {0x49, 0x89, 0xf8, 0x48, 0x89, 0xf0, 0x48, 0x89, 0xd1, 0x83, 0xe1, 0x1f, 0xf3, 0x48, 0xab, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0x48, 0x01, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; mov rax, rsi ; mov rcx, rdx ; and ecx, 31 ; rep stosq ; mov rax, rdi ; sub rax, r8 ; add rax, rcx ; ret)", true},
    {"rep_movsb_src_buf128", "rep", {0x49, 0x89, 0xf8, 0x48, 0x8d, 0xb7, 0x80, 0x00, 0x00, 0x00, 0x48, 0x89, 0xd1, 0x83, 0xe1, 0x1f, 0xf3, 0xa4, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0x49, 0x89, 0xf1, 0x4d, 0x29, 0xc1, 0x4c, 0x01, 0xc8, 0x48, 0x01, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; lea rsi, [rdi+128] ; mov rcx, rdx ; and ecx, 31 ; rep movsb ; mov rax, rdi ; sub rax, r8 ; mov r9, rsi ; sub r9, r8 ; add rax, r9 ; add rax, rcx ; ret)", true},
    {"rep_movsq_src_buf128", "rep", {0x49, 0x89, 0xf8, 0x48, 0x8d, 0xb7, 0x80, 0x00, 0x00, 0x00, 0x48, 0x89, 0xd1, 0x83, 0xe1, 0x0f, 0xf3, 0x48, 0xa5, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0x49, 0x89, 0xf1, 0x4d, 0x29, 0xc1, 0x4c, 0x01, 0xc8, 0x48, 0x01, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; lea rsi, [rdi+128] ; mov rcx, rdx ; and ecx, 15 ; rep movsq ; mov rax, rdi ; sub rax, r8 ; mov r9, rsi ; sub r9, r8 ; add rax, r9 ; add rax, rcx ; ret)", true},
    {"stosb_single_nonrep", "rep", {0x49, 0x89, 0xf8, 0x89, 0xf0, 0xaa, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; mov eax, esi ; stosb ; mov rax, rdi ; sub rax, r8 ; ret)", true},
    {"stosq_single_nonrep", "rep", {0x49, 0x89, 0xf8, 0x48, 0x89, 0xf0, 0x48, 0xab, 0x48, 0x89, 0xf8, 0x4c, 0x29, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; mov rax, rsi ; stosq ; mov rax, rdi ; sub rax, r8 ; ret)", true},
    {"movsq_single_nonrep", "rep", {0x49, 0x89, 0xf8, 0x48, 0x8d, 0xb7, 0x80, 0x00, 0x00, 0x00, 0x48, 0xa5, 0x48, 0x89, 0xf0, 0x4c, 0x29, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov r8, rdi ; lea rsi, [rdi+128] ; movsq ; mov rax, rsi ; sub rax, r8 ; ret)", true},
    {"mem_sum_bytes_loop", "loop", {0x31, 0xc0, 0x31, 0xc9, 0x83, 0xe2, 0x0f, 0x48, 0x39, 0xd1, 0x73, 0x0d, 0x44, 0x0f, 0xb6, 0x04, 0x0f, 0x4c, 0x01, 0xc0, 0x48, 0xff, 0xc1, 0xeb, 0xee, 0xc3}, false, false, nullptr, {}, R"(xor eax, eax ; xor ecx, ecx ; and edx, 15 ; 1: cmp rcx, rdx ; jae 2f ; movzx r8d, byte ptr [rdi+rcx] ; add rax, r8 ; inc rcx ; jmp 1b ; 2: ret)", true},
    {"mem_memset_al_loop", "loop", {0x89, 0xf0, 0x31, 0xc9, 0x83, 0xe2, 0x1f, 0x48, 0x39, 0xd1, 0x73, 0x08, 0x88, 0x04, 0x0f, 0x48, 0xff, 0xc1, 0xeb, 0xf3, 0x48, 0x89, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov eax, esi ; xor ecx, ecx ; and edx, 31 ; 1: cmp rcx, rdx ; jae 2f ; mov byte ptr [rdi+rcx], al ; inc rcx ; jmp 1b ; 2: mov rax, rcx ; ret)", true},
    {"mem_find_byte_early_exit", "loop", {0x31, 0xc9, 0x83, 0xe2, 0x1f, 0x48, 0x39, 0xd1, 0x73, 0x0b, 0x40, 0x38, 0x34, 0x0f, 0x74, 0x0d, 0x48, 0xff, 0xc1, 0xeb, 0xf0, 0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0xc3, 0x48, 0x89, 0xc8, 0xc3}, false, false, nullptr, {}, R"(xor ecx, ecx ; and edx, 31 ; 1: cmp rcx, rdx ; jae 2f ; cmp byte ptr [rdi+rcx], sil ; je 3f ; inc rcx ; jmp 1b ; 2: mov rax, -1 ; ret ; 3: mov rax, rcx ; ret)", true},
    {"mem_store_al_indexed_rcx", "loop", {0x89, 0xf0, 0x81, 0xe1, 0xff, 0x00, 0x00, 0x00, 0x88, 0x04, 0x0f, 0x48, 0x89, 0xc8, 0xc3}, false, false, nullptr, {}, R"(mov eax, esi ; and ecx, 255 ; mov byte ptr [rdi+rcx], al ; mov rax, rcx ; ret)", true},
    {"mem_sub_byte_rmw_indexed", "loop", {0x89, 0xf0, 0x81, 0xe2, 0xff, 0x00, 0x00, 0x00, 0x28, 0x04, 0x17, 0x0f, 0xb6, 0x04, 0x17, 0xc3}, false, false, nullptr, {}, R"(mov eax, esi ; and edx, 255 ; sub byte ptr [rdi+rdx], al ; movzx eax, byte ptr [rdi+rdx] ; ret)", true},
    {"mem_rmw_add_dword_plus8", "loop", {0x01, 0x77, 0x08, 0x8b, 0x47, 0x08, 0xc3}, false, false, nullptr, {}, R"(add dword ptr [rdi+8], esi ; mov eax, dword ptr [rdi+8] ; ret)", true},
    {"mem_rmw_inc_qword", "loop", {0x48, 0xff, 0x07, 0x48, 0x8b, 0x07, 0xc3}, false, false, nullptr, {}, R"(inc qword ptr [rdi] ; mov rax, qword ptr [rdi] ; ret)", true},
    {"mem_rmw_shl_dword_cl", "loop", {0xd3, 0x27, 0x8b, 0x07, 0xc3}, false, false, nullptr, {}, R"(shl dword ptr [rdi], cl ; mov eax, dword ptr [rdi] ; ret)", true},
    {"mem_adc_qword_stc", "loop", {0xf9, 0x48, 0x11, 0x37, 0x48, 0x8b, 0x07, 0xc3}, false, false, nullptr, {}, R"(stc ; adc qword ptr [rdi], rsi ; mov rax, qword ptr [rdi] ; ret)", true},
    {"mem_adc_qword_clc_carry", "loop", {0xf8, 0x48, 0x11, 0x57, 0x08, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(clc ; adc qword ptr [rdi+8], rdx ; setc al ; movzx eax, al ; ret)", true},
    {"branch_nested_diamonds", "control", {0x48, 0x39, 0xf7, 0x7c, 0x11, 0x48, 0x39, 0xca, 0x73, 0x06, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x02, 0x00, 0x00, 0x00, 0xc3, 0x48, 0x39, 0xca, 0x73, 0x06, 0xb8, 0x03, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x04, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(cmp rdi, rsi ; jl 1f ; cmp rdx, rcx ; jae 2f ; mov eax, 1 ; ret ; 2: mov eax, 2 ; ret ; 1: cmp rdx, rcx ; jae 3f ; mov eax, 3 ; ret ; 3: mov eax, 4 ; ret)", false},
    {"branch_cmp32_signed_jl_ignores_upper", "control", {0x39, 0xf7, 0x7c, 0x06, 0xb8, 0x01, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x02, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(cmp edi, esi ; jl 1f ; mov eax, 1 ; ret ; 1: mov eax, 2 ; ret)", false},
    {"branch_switch_jcc_chain", "control", {0x83, 0xff, 0x00, 0x74, 0x15, 0x83, 0xff, 0x01, 0x74, 0x16, 0x83, 0xff, 0x02, 0x74, 0x17, 0x83, 0xff, 0x07, 0x74, 0x18, 0xb8, 0xad, 0xde, 0x00, 0x00, 0xc3, 0xb8, 0x0a, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x14, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x1e, 0x00, 0x00, 0x00, 0xc3, 0xb8, 0x28, 0x00, 0x00, 0x00, 0xc3}, false, false, nullptr, {}, R"(cmp edi, 0 ; je 1f ; cmp edi, 1 ; je 2f ; cmp edi, 2 ; je 3f ; cmp edi, 7 ; je 4f ; mov eax, 0xdead ; ret ; 1: mov eax, 10 ; ret ; 2: mov eax, 20 ; ret ; 3: mov eax, 30 ; ret ; 4: mov eax, 40 ; ret)", false},
    {"max_signed_cmov", "control", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x48, 0x0f, 0x4c, 0xc6, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; cmovl rax, rsi ; ret)", false},
    {"max_unsigned_cmov", "control", {0x48, 0x89, 0xf8, 0x48, 0x39, 0xf0, 0x48, 0x0f, 0x42, 0xc6, 0xc3}, false, false, nullptr, {}, R"(mov rax, rdi ; cmp rax, rsi ; cmovb rax, rsi ; ret)", false},
    {"loop_early_exit_sum", "control", {0x31, 0xc0, 0x31, 0xc9, 0x48, 0x83, 0xf9, 0x08, 0x73, 0x12, 0x48, 0x39, 0xd1, 0x73, 0x0d, 0x48, 0x01, 0xf0, 0x48, 0x39, 0xf8, 0x77, 0x06, 0x48, 0xff, 0xc1, 0xeb, 0xe8, 0xc3, 0x48, 0x89, 0xc8, 0xc3}, false, false, nullptr, {}, R"(xor eax, eax ; xor ecx, ecx ; 1: cmp rcx, 8 ; jae 2f ; cmp rcx, rdx ; jae 2f ; add rax, rsi ; cmp rax, rdi ; ja 3f ; inc rcx ; jmp 1b ; 2: ret ; 3: mov rax, rcx ; ret)", false},
    {"control_ud2_traps", "control", {0x0f, 0x0b, 0xc3}, false, false, nullptr, {}, R"(ud2 ; ret)", false},
    {"control_int3_traps", "control", {0xcc, 0xc3}, false, false, nullptr, {}, R"(int3 ; ret)", false},
    {"control_ud2_on_zero_rdi", "control", {0x48, 0x85, 0xff, 0x75, 0x02, 0x0f, 0x0b, 0x48, 0x89, 0xf0, 0xc3}, false, false, nullptr, {}, R"(test rdi, rdi ; jnz 1f ; ud2 ; 1: mov rax, rsi ; ret)", false},
    {"addss_high", "partial", {0x66, 0x48, 0x0f, 0x6e, 0xcf, 0x66, 0x0f, 0xef, 0xd2, 0xf3, 0x0f, 0x58, 0xca, 0x66, 0x48, 0x0f, 0x7e, 0xc8, 0x48, 0xc1, 0xe8, 0x20, 0xc3}, false, false, nullptr, {}, R"(movq xmm1,rdi; pxor xmm2,xmm2; addss xmm1,xmm2; movq rax,xmm1; shr rax,32; ret)", false},
    {"movss_high", "partial", {0x66, 0x48, 0x0f, 0x6e, 0xcf, 0x66, 0x0f, 0xef, 0xd2, 0xf3, 0x0f, 0x10, 0xca, 0x66, 0x48, 0x0f, 0x7e, 0xc8, 0x48, 0xc1, 0xe8, 0x20, 0xc3}, false, false, nullptr, {}, R"(movq xmm1,rdi; pxor xmm2,xmm2; movss xmm1,xmm2; movq rax,xmm1; shr rax,32; ret)", false},
    {"movss_store_high", "partial", {0x66, 0x48, 0x0f, 0x6e, 0xcf, 0x66, 0x0f, 0xef, 0xd2, 0xf3, 0x0f, 0x11, 0xd1, 0x66, 0x48, 0x0f, 0x7e, 0xc8, 0x48, 0xc1, 0xe8, 0x20, 0xc3}, false, false, nullptr, {}, R"(movq xmm1,rdi; pxor xmm2,xmm2; movss xmm1,xmm2; movq rax,xmm1; shr rax,32; ret)", false},
    {"cmpss_high", "partial", {0x66, 0x48, 0x0f, 0x6e, 0xcf, 0x66, 0x0f, 0xef, 0xd2, 0xf3, 0x0f, 0xc2, 0xca, 0x00, 0x66, 0x48, 0x0f, 0x7e, 0xc8, 0x48, 0xc1, 0xe8, 0x20, 0xc3}, false, false, nullptr, {}, R"(movq xmm1,rdi; pxor xmm2,xmm2; cmpeqss xmm1,xmm2; movq rax,xmm1; shr rax,32; ret)", false},
    {"lzcnt_eax_edi", "shift", {0xf3, 0x0f, 0xbd, 0xc7, 0xc3}, false, false, "lzcnt", {}, R"(lzcnt eax, edi; ret)", false},
    {"tzcnt_rax_rdi", "shift", {0xf3, 0x48, 0x0f, 0xbc, 0xc7, 0xc3}, false, false, "bmi", {}, R"(tzcnt rax, rdi; ret)", false},
    {"lzcnt_ax_di_cf", "shift", {0x89, 0xf8, 0x66, 0xf3, 0x0f, 0xbd, 0xc7, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, "lzcnt", {}, R"(mov eax, edi; lzcnt ax, di; setc al; movzx eax, al; ret)", false},
    {"tzcnt_eax_edi_zf", "shift", {0xf3, 0x0f, 0xbc, 0xc7, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, "bmi", {}, R"(tzcnt eax, edi; setz al; movzx eax, al; ret)", false},
    {"bsr_edi_zf", "shift", {0x0f, 0xbd, 0xc7, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(bsr eax, edi; setz al; movzx eax, al; ret)", false},
    {"shld32_carry", "shift", {0x31, 0xc0, 0x89, 0xf8, 0x0f, 0xa4, 0xf0, 0x01, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(xor eax,eax; mov eax,edi; shld eax,esi,1; setc al; movzx eax,al; ret)", false},
    {"shrd64_carry_cl", "shift", {0xf9, 0x48, 0x89, 0xf8, 0x48, 0x0f, 0xad, 0xf0, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(stc; mov rax,rdi; shrd rax,rsi,cl; setc al; movzx eax,al; ret)", false},
    {"shld16_full", "shift", {0x89, 0xf8, 0x66, 0x0f, 0xa4, 0xf0, 0x10, 0xc3}, false, false, nullptr, {}, R"(mov eax,edi; shld ax,si,16; ret)", false},
    {"shrd32_overflow", "shift", {0x89, 0xf8, 0x0f, 0xac, 0xf0, 0x01, 0x0f, 0x90, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax,edi; shrd eax,esi,1; seto al; movzx eax,al; ret)", false},
    {"shld32_zero", "shift", {0x89, 0xf8, 0x0f, 0xa4, 0xf0, 0x01, 0x0f, 0x94, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax,edi; shld eax,esi,1; setz al; movzx eax,al; ret)", false},
    {"shld32_masked_zero", "shift", {0xf9, 0x89, 0xf8, 0x0f, 0xa4, 0xf0, 0x20, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(stc; mov eax,edi; shld eax,esi,32; setc al; movzx eax,al; ret)", false},
    {"shl16_cl_large", "shift", {0x89, 0xf8, 0x89, 0xf1, 0x66, 0xd3, 0xe0, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov ecx, esi ; shl ax, cl ; movzx eax, ax ; ret)", false},
    {"shr16_cl_large", "shift", {0x89, 0xf8, 0x89, 0xf1, 0x66, 0xd3, 0xe8, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov ecx, esi ; shr ax, cl ; movzx eax, ax ; ret)", false},
    {"sar16_cl_large", "shift", {0x89, 0xf8, 0x89, 0xf1, 0x66, 0xd3, 0xf8, 0x0f, 0xb7, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov ecx, esi ; sar ax, cl ; movzx eax, ax ; ret)", false},
    {"shl8_cl_large", "shift", {0x89, 0xf8, 0x89, 0xf1, 0xd2, 0xe0, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov ecx, esi ; shl al, cl ; movzx eax, al ; ret)", false},
    {"shr8_cl_large", "shift", {0x89, 0xf8, 0x89, 0xf1, 0xd2, 0xe8, 0x0f, 0xb6, 0xc0, 0xc3}, false, false, nullptr, {}, R"(mov eax, edi ; mov ecx, esi ; shr al, cl ; movzx eax, al ; ret)", false},
    // REG-X87-CONVERT: 1.75 rounds to 2 but truncates to 1. Compare all memory,
    // including the padding around the unaligned ten-byte copy of 1 + 2^-60.
    {"x87_rounding", "x87",
     {0xc7, 0x07, 0x00, 0x00, 0xe0, 0x3f, 0xd9, 0x07, 0xdb, 0x57, 0x04, 0xdf, 0x5f, 0x08, 0x31, 0xc0, 0xc3},
     false, false, nullptr, {}, R"(mov dword ptr [rdi],0x3fe00000 ; fld dword ptr [rdi] ; fist dword ptr [rdi+4] ; fistp word ptr [rdi+8] ; xor eax,eax ; ret)", true},
    {"x87_truncation", "x87",
     {0xc7, 0x07, 0x00, 0x00, 0xe0, 0x3f, 0xd9, 0x07, 0xdb, 0x4f, 0x04, 0x31, 0xc0, 0xc3},
     false, false, "sse3", {}, R"(mov dword ptr [rdi],0x3fe00000 ; fld dword ptr [rdi] ; fisttp dword ptr [rdi+4] ; xor eax,eax ; ret)", true},
    {"x87_mode", "x87",
     {0xd9, 0x3f, 0x81, 0xe6, 0x00, 0x0c, 0x00, 0x00, 0x81, 0xce, 0x7f, 0x03, 0x00, 0x00, 0x89, 0x77, 0x04, 0xd9, 0x6f, 0x04, 0xc7, 0x47, 0x08, 0x00, 0x00, 0x60, 0xc0, 0xd9, 0x47, 0x08, 0xdf, 0x7f, 0x10, 0xd9, 0x2f, 0x31, 0xc0, 0xc3},
     false, false, nullptr, {}, R"(fnstcw [rdi] ; and esi, 0xc00 ; or esi,0x37f ; mov [rdi+4],esi ; fldcw [rdi+4] ; mov dword ptr [rdi+8],0xc0600000 ; fld dword ptr [rdi+8] ; fistp qword ptr [rdi+16] ; fldcw [rdi] ; xor eax,eax ; ret)", true},
    {"x87_extended", "x87",
     {0x48, 0xb8, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x80, 0x48, 0x89, 0x07, 0x66, 0xc7, 0x47, 0x08, 0xff, 0x3f, 0xdb, 0x2f, 0xdb, 0x7f, 0x0b, 0x31, 0xc0, 0xc3},
     false, false, nullptr, {}, R"(movabs rax,0x8000000000000008 ; mov [rdi],rax ; mov word ptr [rdi+8],0x3fff ; fld tbyte ptr [rdi] ; fstp tbyte ptr [rdi+11] ; xor eax,eax ; ret)", true},
    {"x87_exactint", "x87",
     {0x48, 0x89, 0x37, 0xdf, 0x2f, 0xdf, 0x57, 0x08, 0xdf, 0x7f, 0x10, 0x31, 0xc0, 0xc3},
     false, false, nullptr, {}, R"(mov [rdi],rsi ; fild qword ptr [rdi] ; fist word ptr [rdi+8] ; fistp qword ptr [rdi+16] ; xor eax,eax ; ret)", true},
  };
  return kCases;
}

struct Input {
  uint64_t v[4];
};

// Edge values for each argument. Shift counts 0x3f/0x40 are included because only cl & 63 counts.
constexpr uint64_t kEdges[] = {
    0x0ull,
    0x1ull,
    0x2ull,
    0x3full,
    0x40ull,
    0x7full,
    0x80ull,
    0xffull,
    0x7fffull,
    0x8000ull,
    0xffffull,
    0x7fffffffull,
    0x80000000ull,
    0xffffffffull,
    0x100000000ull,
    0x7fffffffffffffffull,
    0x8000000000000000ull,
    0xffffffffffffffffull,
    0xff00ff00ff00ff00ull,
    0x0123456789abcdefull,
};
constexpr size_t kNumEdges = sizeof(kEdges) / sizeof(kEdges[0]);

// Same input list for every case: hand-picked boundary tuples, a systematic edge sweep, and a
// fixed-seed pseudo-random set. Deterministic, so the JSON dump matches the native run.
std::vector<Input> make_inputs() {
  std::vector<Input> out = {
      {{0x0ull, 0x0ull, 0x0ull, 0x0ull}},
      {{0xffffffffffffffffull, 0x1ull, 0x0ull, 0x0ull}},                  // unsigned carry out of add
      {{0x7fffffffffffffffull, 0x1ull, 0x0ull, 0x0ull}},                  // signed overflow of add
      {{0x8000000000000000ull, 0x8000000000000000ull, 0x1ull, 0x40ull}},
      {{0x80000000ull, 0x80000000ull, 0x80ull, 0x41ull}},                 // 32-bit sign boundary, count&63 == 1
      {{0x7fffffffull, 0x1ull, 0x0ull, 0x40ull}},                         // 32-bit overflow, count&63 == 0
      {{0xffffffffull, 0x1ull, 0x3full, 0x3ull}},
      {{0x12345678ull, 0x9abcdef0ull, 0x0ull, 0x1ull}},
  };
  for (size_t k = 0; k < kNumEdges; ++k) {
    out.push_back({{kEdges[k], kEdges[(k + 7) % kNumEdges], kEdges[(k + 13) % kNumEdges],
                    kEdges[(k + 3) % kNumEdges]}});
  }
  uint64_t s = 0x9e3779b97f4a7c15ull;
  auto next = [&s]() {
    s ^= s << 13;
    s ^= s >> 7;
    s ^= s << 17;
    return s;
  };
  for (int k = 0; k < 16; ++k) {
    Input in{};
    for (int a = 0; a < 4; ++a) {
      const uint64_t r = next();
      in.v[a] = ((r & 3u) == 0u) ? r : kEdges[(r >> 8) % kNumEdges];
    }
    out.push_back(in);
  }
  return out;
}

struct OracleVal {
  bool trap = false;         // the oracle child died of SIGFPE, SIGILL or SIGTRAP
  int trap_sig = 0;
  uint64_t value = 0;        // rax
  std::vector<uint8_t> mem;  // mem cases: the buffer after the call
};

// Compile modes. Row::modes is parallel to kModes.
struct CompileMode {
  const char* id;     // column name in reports and in the JSON dump
  const char* flags;  // appended after -std=c11
};
const CompileMode kModes[] = {
    {"O0", "-O0 -fwrapv"},
    {"O2", "-O2"},
    {"UBSAN", "-O1 -fsanitize=undefined -fno-sanitize-recover=all"},
};
constexpr size_t kNumModes = sizeof(kModes) / sizeof(kModes[0]);
constexpr size_t kUbsanMode = 2;  // index of the UBSAN entry in kModes

// Result of one compile mode for one case. tag is "-" (not reached), "SKIP", "PASS" or a failure tag.
struct ModeVerdict {
  bool ran = false;
  bool failure = false;
  std::string tag = "-";
  std::string detail;
};

struct Row {
  const Case* c = nullptr;
  std::string tag;  // PASS, UNSUPPORTED, ... ; for a mode failure, the first failing mode's tag
  std::string detail;
  bool failure = false;
  int width = 0;            // compare width in bits (0 if not compared)
  bool have_oracle = false;
  std::vector<OracleVal> oracle;   // one per input
  std::vector<ModeVerdict> modes;  // one per kModes entry
};

#if HEX_X86_ORACLE_NATIVE

using OracleFn = uint64_t (*)(uint64_t, uint64_t, uint64_t, uint64_t);

constexpr size_t kMemSize = 256;

// Fixed starting contents of the buffer for mem cases. make_driver() emits the same formula in C.
void fill_mem_pattern(uint8_t* buf) {
  for (size_t j = 0; j < kMemSize; ++j) {
    buf[j] = static_cast<uint8_t>(((j * 131u) + 17u) ^ (j >> 2));
  }
}

// Shared slot. The oracle child writes it, the parent reads it after waitpid().
struct OracleSlot {
  uint64_t rax;
  uint8_t mem[kMemSize];
};

// Preserve the CPU's SIGFPE at the machine-code boundary. ASan may inherit a
// SIGFPE handler in this forked child that converts an architectural trap to an
// ordinary exit; waitpid() then cannot distinguish the trap from a harness error.
// Limit the default disposition to this call and restore it on ordinary returns.
uint64_t call_oracle_instruction(OracleFn fn, uint64_t a, const Input& in) {
  struct sigaction raw_fpe {};
  struct sigaction saved_fpe {};
  raw_fpe.sa_handler = SIG_DFL;
  if (sigemptyset(&raw_fpe.sa_mask) != 0 ||
      sigaction(SIGFPE, &raw_fpe, &saved_fpe) != 0) {
    _exit(1);
  }
  const uint64_t value = fn(a, in.v[1], in.v[2], in.v[3]);
  if (sigaction(SIGFPE, &saved_fpe, nullptr) != 0) {
    _exit(1);
  }
  return value;
}

// Child side of one oracle run. Never returns.
[[noreturn]] void oracle_child(OracleFn fn, const Input& in, bool mem, OracleSlot* slot) {
  struct rlimit no_core = {0, 0};
  setrlimit(RLIMIT_CORE, &no_core);
  // RLIMIT_CORE does not stop a piped core_pattern handler (apport on Ubuntu
  // CI runners), which costs seconds per expected #DE trap. A non-dumpable
  // process makes no core dump at all.
  prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);
  alarm(5);
  if (mem) {
    alignas(16) uint8_t buf[kMemSize];
    fill_mem_pattern(buf);
    slot->rax = call_oracle_instruction(fn, static_cast<uint64_t>(reinterpret_cast<uintptr_t>(buf)), in);
    std::memcpy(slot->mem, buf, kMemSize);
  } else {
    slot->rax = call_oracle_instruction(fn, in.v[0], in);
  }
  _exit(0);
}

// Runs the case once per input. Each run is a forked child, so an architectural trap (SIGFPE,
// SIGILL, SIGTRAP) ends only that run and is recorded as a trap. Returns false when a run dies of
// any other signal, or when fork fails. `fault` then holds the signal number or a negative code.
bool run_oracle(const Case& c, const std::vector<Input>& inputs, std::vector<OracleVal>& out, int& fault) {
  out.clear();
  fault = 0;
  const size_t page = 4096;
  void* code_mem = mmap(nullptr, page, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (code_mem == MAP_FAILED) {
    fault = -1;
    return false;
  }
  std::memcpy(code_mem, c.code.data(), c.code.size());
  if (mprotect(code_mem, page, PROT_READ | PROT_EXEC) != 0) {
    munmap(code_mem, page);
    fault = -2;
    return false;
  }
  void* shared = mmap(nullptr, sizeof(OracleSlot), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (shared == MAP_FAILED) {
    munmap(code_mem, page);
    fault = -3;
    return false;
  }
  auto* slot = static_cast<OracleSlot*>(shared);
  const OracleFn fn = reinterpret_cast<OracleFn>(code_mem);

  bool ok = true;
  for (const Input& in : inputs) {
    std::fflush(nullptr);
    const pid_t pid = fork();
    if (pid < 0) {
      ok = false;
      fault = -4;
      break;
    }
    if (pid == 0) oracle_child(fn, in, c.mem, slot);
    int status = 0;
    if (waitpid(pid, &status, 0) < 0) {
      ok = false;
      fault = -5;
      break;
    }
    OracleVal v;
    if (WIFSIGNALED(status)) {
      const int sig = WTERMSIG(status);
      if (sig != SIGFPE && sig != SIGILL && sig != SIGTRAP) {
        ok = false;
        fault = sig;
        break;
      }
      v.trap = true;
      v.trap_sig = sig;
    } else if (WIFEXITED(status) && WEXITSTATUS(status) == 0) {
      v.value = slot->rax;
      if (c.mem) v.mem.assign(slot->mem, slot->mem + kMemSize);
    } else {
      ok = false;
      fault = -6;
      break;
    }
    out.push_back(std::move(v));
  }
  munmap(shared, sizeof(OracleSlot));
  munmap(code_mem, page);
  return ok;
}

// __builtin_cpu_supports() needs a literal argument, hence one branch per feature.
bool has_feature(const char* feature) {
  if (feature == nullptr) return true;
  if (std::strcmp(feature, "bmi") == 0) return __builtin_cpu_supports("bmi") != 0;
  if (std::strcmp(feature, "lzcnt") == 0) {
    unsigned a, b, c, d;
    return __get_cpuid(0x80000001u, &a, &b, &c, &d) && (c & (1u << 5u)) != 0u;
  }
  if (std::strcmp(feature, "popcnt") == 0) return __builtin_cpu_supports("popcnt") != 0;
  if (std::strcmp(feature, "avx") == 0) return __builtin_cpu_supports("avx") != 0;
  if (std::strcmp(feature, "sse3") == 0) return __builtin_cpu_supports("sse3") != 0;
  if (std::strcmp(feature, "ssse3") == 0) return __builtin_cpu_supports("ssse3") != 0;
  if (std::strcmp(feature, "sse4.2") == 0) return __builtin_cpu_supports("sse4.2") != 0;
  return false;
}

bool env_is_set(const char* name) {
  const char* v = std::getenv(name);
  return v != nullptr && *v != '\0' && std::strcmp(v, "0") != 0;
}

// Returns the return-type token of a definition "<type> <name>(" that starts a line.
bool find_return_type(const std::string& text, const std::string& fname, std::string& ret) {
  const std::string needle = fname + "(";
  size_t pos = 0;
  while ((pos = text.find(needle, pos)) != std::string::npos) {
    size_t line_start = 0;
    const size_t nl = text.rfind('\n', pos);
    if (nl != std::string::npos) line_start = nl + 1;
    const std::string head = text.substr(line_start, pos - line_start);
    if (!head.empty() && head.back() == ' ') {
      std::vector<std::string> toks;
      size_t i = 0;
      while (i < head.size()) {
        while (i < head.size() && head[i] == ' ') ++i;
        size_t j = i;
        while (j < head.size() && head[j] != ' ') ++j;
        if (j > i) toks.push_back(head.substr(i, j - i));
        i = j;
      }
      if (toks.size() == 1 || (toks.size() == 2 && toks[0] == "static")) {
        ret = toks.back();
        return true;
      }
    }
    pos += 1;
  }
  return false;
}

int ret_width_bits(const std::string& t) {
  if (t == "uint8" || t == "int8") return 8;
  if (t == "uint16" || t == "int16") return 16;
  if (t == "uint32" || t == "int32") return 32;
  if (t == "uint64" || t == "int64" || t == "uintptr_t") return 64;
  return 0;
}

uint64_t mask_for_bits(int bits) {
  return bits >= 64 ? 0xffffffffffffffffULL : ((1ULL << bits) - 1ULL);
}

bool is_ident_char(char ch) {
  return (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch == '_';
}

// Parses 0x<hex> or <decimal>, each with optional u/l suffixes.
bool parse_literal(const std::string& tok, uint64_t& out) {
  size_t i = 0;
  uint64_t v = 0;
  if (tok.size() > 2 && tok[0] == '0' && (tok[1] == 'x' || tok[1] == 'X')) {
    i = 2;
    const size_t start = i;
    while (i < tok.size() && std::isxdigit(static_cast<unsigned char>(tok[i]))) {
      const char ch = tok[i];
      const uint64_t d = (ch >= '0' && ch <= '9') ? static_cast<uint64_t>(ch - '0')
                         : static_cast<uint64_t>((ch | 0x20) - 'a' + 10);
      v = v * 16u + d;
      ++i;
    }
    if (i == start) return false;
  } else {
    const size_t start = i;
    while (i < tok.size() && tok[i] >= '0' && tok[i] <= '9') {
      v = v * 10u + static_cast<uint64_t>(tok[i] - '0');
      ++i;
    }
    if (i == start) return false;
  }
  for (; i < tok.size(); ++i) {
    if (std::strchr("uUlL", tok[i]) == nullptr) return false;
  }
  out = v;
  return true;
}

// Little-endian minimal byte string of v (at least one byte).
std::vector<uint8_t> le_bytes(uint64_t v) {
  std::vector<uint8_t> out;
  do {
    out.push_back(static_cast<uint8_t>(v & 0xffu));
    v >>= 8;
  } while (v != 0);
  return out;
}

// Returns "" when clean, else a short description of the violation.
//   - Comments are ignored (the emitter writes "/* x86_64 raw 0xNN */" for undecoded bytes).
//   - A memory access is allowed only when the listing itself has push, pop or a memory operand.
//   - A literal of two or more bytes must not match a contiguous run of the case bytes.
//   - A one-byte literal must not equal a byte listed in forbid (mid-instruction bytes).
std::string hygiene_violation(const std::string& raw_text, const std::vector<uint8_t>& code,
                              const std::vector<uint8_t>& forbid, bool mem_allowed) {
  std::string text;
  for (size_t i = 0; i < raw_text.size();) {
    if (raw_text.compare(i, 2, "/*") == 0) {
      const size_t end = raw_text.find("*/", i + 2);
      i = (end == std::string::npos) ? raw_text.size() : end + 2;
      continue;
    }
    text += raw_text[i++];
  }
  if (!mem_allowed && text.find("*(") != std::string::npos) {
    return "memory access not present in the instruction bytes";
  }
  size_t i = 0;
  while (i < text.size()) {
    if (!is_ident_char(text[i])) {
      ++i;
      continue;
    }
    size_t j = i;
    while (j < text.size() && is_ident_char(text[j])) ++j;
    if (std::isdigit(static_cast<unsigned char>(text[i]))) {
      uint64_t v = 0;
      if (parse_literal(text.substr(i, j - i), v)) {
        const std::vector<uint8_t> lit = le_bytes(v);
        char buf[160];
        if (lit.size() >= 2) {
          if (std::search(code.begin(), code.end(), lit.begin(), lit.end()) != code.end()) {
            std::snprintf(buf, sizeof buf, "literal 0x%llx is made of instruction bytes",
                          static_cast<unsigned long long>(v));
            return buf;
          }
        } else {
          for (uint8_t b : forbid) {
            if (lit[0] == b) {
              std::snprintf(buf, sizeof buf, "literal 0x%llx equals a mid-instruction byte",
                            static_cast<unsigned long long>(v));
              return buf;
            }
          }
        }
      }
    }
    i = j;
  }
  return "";
}

bool listing_has_memory_operand(const char* asm_text) {
  return std::strstr(asm_text, "push") != nullptr || std::strstr(asm_text, "pop") != nullptr ||
         std::strstr(asm_text, "[") != nullptr;
}

std::string make_temp_dir() {
  const char* base = std::getenv("TMPDIR");
  std::string tmpl = std::string((base && *base) ? base : "/tmp") + "/hex-x86-isa-XXXXXX";
  std::vector<char> buf(tmpl.begin(), tmpl.end());
  buf.push_back('\0');
  if (mkdtemp(buf.data()) == nullptr) return "";
  return std::string(buf.data());
}

std::string read_file(const std::string& path) {
  std::FILE* fp = std::fopen(path.c_str(), "rb");
  if (fp == nullptr) return "";
  std::string out;
  char chunk[4096];
  size_t n = 0;
  while ((n = std::fread(chunk, 1, sizeof chunk, fp)) > 0) out.append(chunk, n);
  std::fclose(fp);
  return out;
}

// First compiler or linker diagnostic line (the linker reports "undefined reference" on its own line).
std::string first_error_line(const std::string& text) {
  size_t pos = 0;
  while (pos < text.size()) {
    size_t eol = text.find('\n', pos);
    if (eol == std::string::npos) eol = text.size();
    const std::string line = text.substr(pos, eol - pos);
    if (line.find("error") != std::string::npos || line.find("undefined reference") != std::string::npos) {
      return line;
    }
    pos = eol + 1;
  }
  return text.substr(0, text.find('\n'));
}

std::string hex64(uint64_t v) {
  char buf[32];
  std::snprintf(buf, sizeof buf, "0x%016llx", static_cast<unsigned long long>(v));
  return buf;
}

// Builds the C driver: the emitted candidate text, then a main() that runs it once per input.
// Every input runs in a forked child: the child calls the candidate and prints one line, the
// parent prints a signal or exit line when the child did not finish normally.
std::string make_driver(const std::string& text, const std::string& fname, const std::string& ret,
                        int bits, const std::vector<Input>& inputs, bool mem) {
  // Generic prelude. The emitter sometimes omits its typedef block; when it repeats these typedefs
  // the identical redefinitions are legal C11. _POSIX_C_SOURCE is needed for fork() under -std=c11.
  std::string s =
      "#define _POSIX_C_SOURCE 200809L\n"
      "#include <stdio.h>\n"
      "#include <sys/prctl.h>\n"
      "#include <sys/types.h>\n"
      "#include <sys/wait.h>\n"
      "#include <unistd.h>\n"
      "typedef __UINT8_TYPE__ uint8;\n"
      "typedef __INT8_TYPE__ int8;\n"
      "typedef __UINT16_TYPE__ uint16;\n"
      "typedef __INT16_TYPE__ int16;\n"
      "typedef __UINT32_TYPE__ uint32;\n"
      "typedef __INT32_TYPE__ int32;\n"
      "typedef __UINT64_TYPE__ uint64;\n"
      "typedef __INT64_TYPE__ int64;\n"
      "typedef __UINT8_TYPE__ uint8_t;\n"
      "typedef __UINTPTR_TYPE__ uintptr_t;\n";
  s += text;
  if (s.empty() || s.back() != '\n') s += '\n';
  const std::string count = std::to_string(inputs.size());
  s += "\nint main(void)\n{\n";
  s += "    static const unsigned long long hex_inputs[" + count + "][4] = {\n";
  for (const Input& in : inputs) {
    s += "        {";
    for (int a = 0; a < 4; ++a) {
      s += hex64(in.v[a]);
      s += "ULL";
      if (a != 3) s += ", ";
    }
    s += "},\n";
  }
  s += "    };\n";
  s += "    " + ret + " (*hex_fn)() = (" + ret + " (*)())" + fname + ";\n";
  s += "    unsigned long long hex_i;\n";
  s += "    for (hex_i = 0; hex_i < " + count + "ULL; ++hex_i) {\n";
  s += "        int hex_st = 0;\n";
  s += "        pid_t hex_pid;\n";
  s += "        fflush(stdout);\n";
  s += "        hex_pid = fork();\n";
  s += "        if (hex_pid == 0) {\n";
  if (mem) {
    s += "            unsigned char hex_buf[256] __attribute__((aligned(16)));\n";
    s += "            unsigned int hex_j;\n";
  }
  s += "            " + ret + " hex_r;\n";
  if (mem) {
    s += "            for (hex_j = 0; hex_j < 256u; ++hex_j) "
         "hex_buf[hex_j] = (unsigned char)(((hex_j * 131u) + 17u) ^ (hex_j >> 2));\n";
  }
  s += "            prctl(PR_SET_DUMPABLE, 0, 0, 0, 0);\n";
  s += "            alarm(2);\n";
  const std::string arg0 = mem ? "(unsigned long long)(uintptr_t)hex_buf" : "hex_inputs[hex_i][0]";
  s += "            hex_r = hex_fn(" + arg0 + ", hex_inputs[hex_i][1], hex_inputs[hex_i][2], hex_inputs[hex_i][3]);\n";
  s += "            printf(\"%llu ok %016llx\", hex_i, (unsigned long long)hex_r & " +
       hex64(mask_for_bits(bits)) + ");\n";
  if (mem) {
    s += "            printf(\" \");\n";
    s += "            for (hex_j = 0; hex_j < 256u; ++hex_j) printf(\"%02x\", (unsigned int)hex_buf[hex_j]);\n";
  }
  s += "            printf(\"\\n\");\n";
  s += "            fflush(stdout);\n";
  s += "            _exit(0);\n";
  s += "        }\n";
  s += "        if (hex_pid < 0) {\n";
  s += "            printf(\"%llu fork\\n\", hex_i);\n";
  s += "            continue;\n";
  s += "        }\n";
  s += "        waitpid(hex_pid, &hex_st, 0);\n";
  s += "        if (WIFSIGNALED(hex_st)) {\n";
  s += "            printf(\"%llu signal %d\\n\", hex_i, WTERMSIG(hex_st));\n";
  s += "        } else if (!WIFEXITED(hex_st) || WEXITSTATUS(hex_st) != 0) {\n";
  s += "            printf(\"%llu exit %d\\n\", hex_i, WIFEXITED(hex_st) ? WEXITSTATUS(hex_st) : -1);\n";
  s += "        }\n";
  s += "        fflush(stdout);\n";
  s += "    }\n    return 0;\n}\n";
  return s;
}

// One line of driver output, parsed. kind is kNone when the input printed nothing usable.
struct DriverLine {
  enum Kind { kNone, kValue, kSignal, kExit };
  Kind kind = kNone;
  uint64_t value = 0;
  int num = 0;               // signal number or exit status
  std::vector<uint8_t> mem;  // mem cases: the buffer after the call
};

bool hex_to_bytes(const std::string& hex, std::vector<uint8_t>& out) {
  out.clear();
  if (hex.size() % 2 != 0) return false;
  for (size_t i = 0; i < hex.size(); i += 2) {
    if (!std::isxdigit(static_cast<unsigned char>(hex[i])) || !std::isxdigit(static_cast<unsigned char>(hex[i + 1]))) {
      return false;
    }
    out.push_back(static_cast<uint8_t>(std::stoul(hex.substr(i, 2), nullptr, 16)));
  }
  return true;
}

std::vector<DriverLine> parse_driver_output(const std::string& text, size_t n) {
  std::vector<DriverLine> out(n);
  std::istringstream lines(text);
  std::string line;
  while (std::getline(lines, line)) {
    std::istringstream ls(line);
    unsigned long long k = 0;
    std::string word;
    if (!(ls >> k >> word) || k >= n) continue;
    DriverLine& d = out[static_cast<size_t>(k)];
    if (word == "ok") {
      std::string hex_value;
      std::string hex_mem;
      if (!(ls >> hex_value)) continue;
      d.kind = DriverLine::kValue;
      d.value = std::strtoull(hex_value.c_str(), nullptr, 16);
      if (ls >> hex_mem) hex_to_bytes(hex_mem, d.mem);
    } else if (word == "signal") {
      if (ls >> d.num) d.kind = DriverLine::kSignal;
    } else if (word == "exit") {
      if (ls >> d.num) d.kind = DriverLine::kExit;
    }
  }
  return out;
}

bool write_text(const std::string& path, const std::string& text) {
  std::FILE* fp = std::fopen(path.c_str(), "wb");
  if (fp == nullptr) return false;
  const bool ok = std::fwrite(text.data(), 1, text.size(), fp) == text.size();
  return std::fclose(fp) == 0 && ok;
}

std::string compiler_name() {
  const char* cc_env = std::getenv("CC");
  return (cc_env != nullptr && *cc_env != '\0') ? cc_env : "cc";
}

// The first UBSan runtime error line in the text, or "".
std::string first_ubsan_line(const std::string& text) {
  size_t pos = 0;
  while (pos < text.size()) {
    size_t eol = text.find('\n', pos);
    if (eol == std::string::npos) eol = text.size();
    const std::string line = text.substr(pos, eol - pos);
    if (line.find("runtime error:") != std::string::npos) return line;
    pos = eol + 1;
  }
  return "";
}

// True when this compiler can build and run a program with the UBSAN mode flags.
bool ubsan_usable(const std::string& tmp, std::string& why) {
  const std::string src = tmp + "/ubsan_probe.c";
  const std::string bin = tmp + "/ubsan_probe.bin";
  const std::string log = tmp + "/ubsan_probe.log";
  if (!write_text(src, "int main(void) { volatile int x = 1; return x - 1; }\n")) {
    why = "cannot write the probe source";
    return false;
  }
  const std::string build = compiler_name() + " -std=c11 " + kModes[kUbsanMode].flags + " -o '" + bin +
                            "' '" + src + "' 2> '" + log + "'";
  if (std::system(build.c_str()) != 0) {
    why = "cannot build with UBSan: " + first_error_line(read_file(log));
    return false;
  }
  const std::string run = "'" + bin + "' > /dev/null 2>&1";
  if (std::system(run.c_str()) != 0) {
    why = "the UBSan probe program failed to run";
    return false;
  }
  return true;
}

std::string sig_name(int sig) {
  switch (sig) {
    case SIGFPE: return "SIGFPE";
    case SIGILL: return "SIGILL";
    case SIGTRAP: return "SIGTRAP";
    case SIGSEGV: return "SIGSEGV";
    case SIGBUS: return "SIGBUS";
    case SIGABRT: return "SIGABRT";
    case SIGALRM: return "SIGALRM";
    default: return "signal " + std::to_string(sig);
  }
}

std::string describe_input(const Input& in, bool mem) {
  std::string s = mem ? std::string("buf") : "rdi=" + hex64(in.v[0]);
  return s + " rsi=" + hex64(in.v[1]) + " rdx=" + hex64(in.v[2]) + " rcx=" + hex64(in.v[3]);
}

// A compiler has no shared writable source/log/binary with the other modes.
// Run at most two compilers per case; wait for all before executing any driver.
struct ModeBuild {
  std::string bin_path;
  std::string cc_log;
  ModeVerdict failure;
  pid_t compiler = -1;
};

void start_mode_build(ModeBuild& build, size_t mode_index, const Case& c,
                      const std::string& text, const std::string& ret, int width,
                      const std::vector<Input>& inputs, const std::string& tmp) {
  const CompileMode& mode = kModes[mode_index];
  const std::string base = tmp + "/" + c.name + "." + mode.id;
  const std::string src_path = base + ".c";
  build.bin_path = base + ".bin";
  build.cc_log = base + ".cc.log";
  if (!write_text(src_path, make_driver(text, c.name, ret, width, inputs, c.mem))) {
    build.failure = {true, true, "RUN_FAIL", "cannot write driver source"};
    return;
  }
  std::string command = compiler_name() + " -std=c11 " + mode.flags + " -o '" +
                         build.bin_path + "' '" + src_path + "' 2> '" + build.cc_log + "'";
  // Keep the existing CC command contract, including arguments accepted by the shell.
  char sh[] = "sh";
  char arg[] = "-c";
  char* const argv[] = {sh, arg, command.data(), nullptr};
  pid_t child = -1;
  const int result = posix_spawn(&child, "/bin/sh", nullptr, nullptr, argv, environ);
  if (result != 0) {
    build.failure = {true, true, "COMPILE_FAIL", "cannot start C compiler: " + std::to_string(result)};
    return;
  }
  build.compiler = child;
}

void wait_mode_build(ModeBuild& build) {
  if (build.compiler < 0) return;
  int status = 0;
  pid_t result;
  do {
    result = waitpid(build.compiler, &status, 0);
  } while (result < 0 && errno == EINTR);
  if (result != build.compiler || !WIFEXITED(status) || WEXITSTATUS(status) != 0) {
    build.failure = {true, true, "COMPILE_FAIL", first_error_line(read_file(build.cc_log))};
  }
  build.compiler = -1;
}

ModeVerdict run_mode(const ModeBuild& build, const Case& c, const std::string& ret, int width,
                     const std::vector<Input>& inputs, const std::vector<OracleVal>& oracle,
                     const std::string& out_path) {
  if (build.failure.failure) return build.failure;
  ModeVerdict mv;
  mv.ran = true;
  mv.tag = "PASS";
  const auto mode_fail = [&mv](const char* tag, const std::string& detail) {
    mv.failure = true;
    mv.tag = tag;
    mv.detail = detail;
    return mv;
  };
  const std::string run = "'" + build.bin_path + "' > '" + out_path + "' 2>&1";
  const int rc = std::system(run.c_str());
  const std::string output = read_file(out_path);
  const std::string ub = first_ubsan_line(output);
  if (!ub.empty()) return mode_fail("UBSAN", ub);
  if (rc == -1 || !WIFEXITED(rc) || WEXITSTATUS(rc) != 0) {
    std::string detail;
    if (rc != -1 && WIFSIGNALED(rc)) {
      detail = "driver killed by signal " + std::to_string(WTERMSIG(rc));
    } else if (rc != -1 && WEXITSTATUS(rc) > 128) {
      // The shell reports a child killed by signal N as 128 + N.
      detail = "driver killed by signal " + std::to_string(WEXITSTATUS(rc) - 128);
    } else {
      detail = "driver exit status " + std::to_string(rc == -1 ? -1 : WEXITSTATUS(rc));
    }
    return mode_fail("RUN_FAIL", detail);
  }

  const std::vector<DriverLine> got = parse_driver_output(output, inputs.size());
  const uint64_t mask = mask_for_bits(width);
  for (size_t k = 0; k < inputs.size(); ++k) {
    const DriverLine& d = got[k];
    const Input& in = inputs[k];
    const OracleVal& o = oracle[k];
    const std::string where = "input#" + std::to_string(k) + " " + describe_input(in, c.mem);
    const std::string oracle_text = o.trap ? "trap(" + sig_name(o.trap_sig) + ")" : hex64(o.value & mask);
    const std::string tail = " oracle=" + oracle_text + " (ret " + ret + ")";

    if (d.kind == DriverLine::kNone) return mode_fail("RUN_FAIL", "no output for input #" + std::to_string(k));
    if (d.kind == DriverLine::kExit) {
      return mode_fail("RUN_FAIL", "input #" + std::to_string(k) + " child exit status " + std::to_string(d.num));
    }
    if (d.kind == DriverLine::kSignal) {
      if (d.num == SIGSEGV) return mode_fail("SEGV", where + " candidate died of SIGSEGV" + tail);
      const bool architectural = d.num == SIGFPE || d.num == SIGILL || d.num == SIGTRAP;
      if (!architectural) return mode_fail("RUN_FAIL", "input #" + std::to_string(k) + " candidate killed by " + sig_name(d.num));
      if (o.trap) continue;
      return mode_fail("MISMATCH", where + " candidate=trap(" + sig_name(d.num) + ")" + tail);
    }

    // The candidate returned a value.
    const std::string cand_text = hex64(d.value & mask);
    if (o.trap) return mode_fail("MISMATCH", where + " candidate=" + cand_text + tail);
    if ((d.value & mask) != (o.value & mask)) {
      return mode_fail("MISMATCH", where + " candidate=" + cand_text + tail);
    }
    if (c.mem) {
      if (d.mem.size() != kMemSize || o.mem.size() != kMemSize) {
        return mode_fail("RUN_FAIL", "input #" + std::to_string(k) + " malformed buffer output");
      }
      for (size_t b = 0; b < kMemSize; ++b) {
        if (d.mem[b] != o.mem[b]) {
          char buf[200];
          std::snprintf(buf, sizeof buf, "%s buf[%zu] oracle=0x%02x candidate=0x%02x (ret %s)",
                        where.c_str(), b, static_cast<unsigned>(o.mem[b]), static_cast<unsigned>(d.mem[b]),
                        ret.c_str());
          return mode_fail("MISMATCH", buf);
        }
      }
    }
  }
  return mv;
}

// Progress trace on stderr (unbuffered). The native test runner hides it on
// PASS and prints its tail on TIMEOUT, so a CI log shows where a run stalls.
static double progress_seconds() {
  static const auto start = std::chrono::steady_clock::now();
  return std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count();
}

static void progress(const Case& c, const char* phase) {
  std::fprintf(stderr, "[x86_64_isa] %8.2fs %s: %s\n", progress_seconds(), c.name, phase);
}

Row evaluate(const Case& c, const std::vector<Input>& inputs, const std::string& tmp,
             const std::vector<bool>& mode_enabled) {
  Row row;
  row.c = &c;
  row.tag = "PASS";
  row.modes.assign(kNumModes, ModeVerdict{});

  if (!has_feature(c.cpu_feature)) {
    row.tag = "SKIP_CPU";
    row.detail = std::string("host lacks ") + c.cpu_feature;
    return row;
  }

  int fault = 0;
  progress(c, "oracle");
  row.have_oracle = run_oracle(c, inputs, row.oracle, fault);
  if (!row.have_oracle) {
    row.tag = "ORACLE_FAULT";
    row.detail = "native signal/fault " + std::to_string(fault);
    row.failure = true;
    return row;
  }

  std::string text;
  progress(c, "decompile");
  const HexStatus st = hex_engine_decompile_x86_64(
      c.code.data(), static_cast<uint32_t>(c.code.size()), kBaseAddr, c.name,
      static_cast<uint32_t>(std::strlen(c.name)), HEX_X86_ABI_SYSV_AMD64, 0u);
  if (st != HEX_OK) {
    row.tag = "UNSUPPORTED";
    row.detail = "status=" + std::to_string(static_cast<int>(st));
    if (!c.may_be_unsupported) {
      row.detail += " (required: this instruction is in the case)";
      row.failure = true;
    }
    return row;
  }
  {
    const char* p = hex_x86_64_decomp_get_text_ptr();
    const uint32_t n = hex_x86_64_decomp_get_text_len();
    if (p == nullptr || n == 0u) {
      row.tag = "RUN_FAIL";
      row.detail = "empty output text";
      row.failure = true;
      return row;
    }
    text.assign(p, n);
  }

  // "nofake" cases: checked before anything runs, because invented stores can crash the driver.
  // Values may also match by accident, so the text itself must be clean.
  if (std::strcmp(c.group, "nofake") == 0) {
    const std::string bad =
        hygiene_violation(text, c.code, c.mid_insn_bytes, listing_has_memory_operand(c.asm_text));
    if (!bad.empty()) {
      row.tag = "HYGIENE";
      row.detail = bad;
      row.failure = true;
      return row;
    }
  }

  std::string ret;
  if (!find_return_type(text, c.name, ret)) {
    row.tag = "NO_FUNCTION";
    row.detail = std::string("no definition of ") + c.name + " in output";
    row.failure = true;
    return row;
  }
  row.width = ret_width_bits(ret);
  if (row.width == 0) {
    row.tag = "BAD_RET_TYPE";
    row.detail = "return type '" + ret + "'";
    row.failure = true;
    return row;
  }

  progress(c, "build");
  ModeBuild builds[kNumModes];
  constexpr size_t kMaxConcurrentCompilers = 2;
  for (size_t mi = 0; mi < kNumModes; ++mi) {
    if (mi >= kMaxConcurrentCompilers) wait_mode_build(builds[mi - kMaxConcurrentCompilers]);
    if (mode_enabled[mi]) start_mode_build(builds[mi], mi, c, text, ret, row.width, inputs, tmp);
  }
  for (ModeBuild& build : builds) wait_mode_build(build);
  for (size_t mi = 0; mi < kNumModes; ++mi) {
    if (!mode_enabled[mi]) {
      row.modes[mi].tag = "SKIP";
      continue;
    }
    progress(c, kModes[mi].id);
    row.modes[mi] = run_mode(builds[mi], c, ret, row.width, inputs, row.oracle,
                             tmp + "/" + c.name + "." + kModes[mi].id + ".out");
    if (row.modes[mi].failure) {
      if (!row.failure) {
        row.failure = true;
        row.tag = row.modes[mi].tag;
      }
      if (!row.detail.empty()) row.detail += " | ";
      row.detail += std::string(kModes[mi].id) + " " + row.modes[mi].tag + " " + row.modes[mi].detail;
    }
  }
  return row;
}

// JSON dump for the WASM product test. Schema 2. "expected" holds one entry per input: "0x<hex64>"
// or "trap". Mem cases also carry "expected_mem_delta": per input, the list of [offset, value]
// pairs where the final buffer differs from the fixed pattern, or null for a trap.
bool write_dump(const std::string& path, const std::vector<Input>& inputs, const std::vector<Row>& rows) {
  std::FILE* fp = std::fopen(path.c_str(), "wb");
  if (fp == nullptr) return false;
  uint8_t pattern[kMemSize];
  fill_mem_pattern(pattern);

  std::string s;
  s += "{\n  \"schema\": 2,\n";
  s += "  \"generator\": \"cpp/tests/test_x86_64_isa_exec_oracle_native.cpp\",\n";
  s += "  \"abi\": \"sysv\",\n  \"emit_flags\": 0,\n";
  s += "  \"compile_modes\": [";
  for (size_t mi = 0; mi < kNumModes; ++mi) {
    if (mi != 0) s += ", ";
    s += "\"" + std::string(kModes[mi].id) + "\"";
  }
  s += "],\n";
  s += "  \"base_addr\": \"" + hex64(kBaseAddr) + "\",\n";
  s += "  \"inputs\": [\n";
  for (size_t k = 0; k < inputs.size(); ++k) {
    s += "    [\"" + hex64(inputs[k].v[0]) + "\", \"" + hex64(inputs[k].v[1]) + "\", \"" +
         hex64(inputs[k].v[2]) + "\", \"" + hex64(inputs[k].v[3]) + "\"]";
    s += (k + 1 < inputs.size()) ? ",\n" : "\n";
  }
  s += "  ],\n  \"cases\": [\n";
  bool first = true;
  for (const Row& r : rows) {
    if (!r.have_oracle || r.c->native_only) continue;
    if (!first) s += ",\n";
    first = false;
    s += "    {\"name\": \"" + std::string(r.c->name) + "\", ";
    s += "\"group\": \"" + std::string(r.c->group) + "\", ";
    s += "\"may_be_unsupported\": " + std::string(r.c->may_be_unsupported ? "true" : "false") + ", ";
    s += "\"mem\": " + std::string(r.c->mem ? "true" : "false") + ", ";
    s += "\"bytes\": \"";
    for (size_t b = 0; b < r.c->code.size(); ++b) {
      char buf[4];
      std::snprintf(buf, sizeof buf, "%02x", static_cast<unsigned>(r.c->code[b]));
      if (b != 0) s += ' ';
      s += buf;
    }
    s += "\", \"mid_insn_bytes\": [";
    for (size_t b = 0; b < r.c->mid_insn_bytes.size(); ++b) {
      if (b != 0) s += ", ";
      s += std::to_string(static_cast<unsigned>(r.c->mid_insn_bytes[b]));
    }
    s += "], \"asm\": \"" + std::string(r.c->asm_text) + "\", \"expected\": [";
    for (size_t k = 0; k < r.oracle.size(); ++k) {
      if (k != 0) s += ", ";
      s += r.oracle[k].trap ? std::string("\"trap\"") : "\"" + hex64(r.oracle[k].value) + "\"";
    }
    s += "]";
    if (r.c->mem) {
      s += ", \"expected_mem_delta\": [";
      for (size_t k = 0; k < r.oracle.size(); ++k) {
        if (k != 0) s += ", ";
        const OracleVal& o = r.oracle[k];
        if (o.trap || o.mem.size() != kMemSize) {
          s += "null";
          continue;
        }
        s += "[";
        bool first_delta = true;
        for (size_t b = 0; b < kMemSize; ++b) {
          if (o.mem[b] == pattern[b]) continue;
          char buf[32];
          std::snprintf(buf, sizeof buf, "%s[%zu, %u]", first_delta ? "" : ", ", b, static_cast<unsigned>(o.mem[b]));
          s += buf;
          first_delta = false;
        }
        s += "]";
      }
      s += "]";
    }
    s += "}";
  }
  s += "\n  ]\n}\n";
  const bool ok = std::fwrite(s.data(), 1, s.size(), fp) == s.size();
  std::fclose(fp);
  return ok;
}

#endif  // HEX_X86_ORACLE_NATIVE

}  // namespace

int main() {
#if HEX_X86_ORACLE_NATIVE
  __builtin_cpu_init();
  const bool report = env_is_set("HEX_X86_ORACLE_REPORT");
  const char* dump_path = std::getenv("HEX_X86_ORACLE_DUMP");
  const std::vector<Input> inputs = make_inputs();
  const std::string tmp = make_temp_dir();
  if (tmp.empty()) {
    std::printf("[x86_64_isa] FAIL: cannot create a temp dir\n");
    return 1;
  }

  std::vector<bool> mode_enabled(kNumModes, true);
  std::string ubsan_why;
  if (!ubsan_usable(tmp, ubsan_why)) {
    mode_enabled[kUbsanMode] = false;
    std::printf("[x86_64_isa] note: UBSAN mode skipped: %s\n", ubsan_why.c_str());
  }

  std::vector<Row> rows;
  for (const Case& c : cases()) rows.push_back(evaluate(c, inputs, tmp, mode_enabled));
  std::filesystem::remove_all(tmp);

  size_t failures = 0;
  size_t passed = 0;
  size_t skipped = 0;
  size_t unsupported_ok = 0;
  std::vector<size_t> mode_failures(kNumModes, 0);
  for (const Row& r : rows) {
    if (r.failure) ++failures;
    else if (r.tag == "PASS") ++passed;
    else if (r.tag == "SKIP_CPU") ++skipped;
    else if (r.tag == "UNSUPPORTED") ++unsupported_ok;
    for (size_t mi = 0; mi < kNumModes; ++mi) {
      if (r.modes[mi].failure) ++mode_failures[mi];
    }
  }

  if (report) {
    std::printf("%-44s %-8s %-13s %-5s %-36s %s\n", "case", "group", "result", "width", "modes", "detail");
    for (const Row& r : rows) {
      char width[8];
      if (r.width > 0) std::snprintf(width, sizeof width, "%d", r.width);
      else std::snprintf(width, sizeof width, "-");
      std::string modes;
      for (size_t mi = 0; mi < kNumModes; ++mi) {
        if (mi != 0) modes += ' ';
        modes += std::string(kModes[mi].id) + "=" + r.modes[mi].tag;
      }
      std::printf("%-44s %-8s %-13s %-5s %-36s %s\n", r.c->name, r.c->group, r.tag.c_str(), width,
                  modes.c_str(), r.detail.c_str());
    }
  } else if (failures > 0) {
    std::printf("[x86_64_isa] FAIL: %zu of %zu cases failed (HEX_X86_ORACLE_REPORT=1 prints the full table)\n",
                failures, rows.size());
    for (const Row& r : rows) {
      if (r.failure) std::printf("  %s: %s %s\n", r.c->name, r.tag.c_str(), r.detail.c_str());
    }
  } else {
    std::printf("[x86_64_isa] PASS: %zu cases match the native oracle, %zu unsupported (accepted), %zu skipped (cpu)\n",
                passed, unsupported_ok, skipped);
  }

  // Failing cases per compile mode, then the failing cases that never reached a compile.
  std::printf("[x86_64_isa] failing by compile mode:\n");
  for (size_t mi = 0; mi < kNumModes; ++mi) {
    std::string names;
    for (const Row& r : rows) {
      if (!r.modes[mi].failure) continue;
      if (!names.empty()) names += ", ";
      names += std::string(r.c->name) + " (" + r.modes[mi].tag + ")";
    }
    std::printf("  %s (%s): %zu%s%s%s\n", kModes[mi].id, kModes[mi].flags, mode_failures[mi],
                mode_enabled[mi] ? "" : " (not run: UBSan unavailable)", names.empty() ? "" : ": ",
                names.c_str());
  }
  std::printf("[x86_64_isa] failing before compile (UNSUPPORTED, ORACLE_FAULT, HYGIENE, ...):\n");
  for (const Row& r : rows) {
    bool in_mode = false;
    for (size_t mi = 0; mi < kNumModes; ++mi) in_mode = in_mode || r.modes[mi].failure;
    if (r.failure && !in_mode) std::printf("  %s (%s)\n", r.c->name, r.tag.c_str());
  }

  if (dump_path != nullptr && *dump_path != '\0') {
    if (!write_dump(dump_path, inputs, rows)) {
      std::printf("[x86_64_isa] FAIL: cannot write %s\n", dump_path);
      return 1;
    }
  }

  if (report) {
    std::printf("[x86_64_isa] report: %zu cases, %zu pass, %zu failing, %zu unsupported (accepted), %zu skipped (cpu)\n",
                rows.size(), passed, failures, unsupported_ok, skipped);
    return 0;
  }
  return failures > 0 ? 1 : 0;
#else
  std::printf("[x86_64_isa] SKIP: the native oracle needs Linux on x86-64\n");
  return 0;
#endif
}
