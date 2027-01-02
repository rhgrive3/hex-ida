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

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/ir_decompile.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/decomp_session.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

namespace {
using namespace hex::decompiler::ir;
alignas(64) uint8_t scratch[8u * 1024u * 1024u];
alignas(64) uint8_t output[4u * 1024u * 1024u];

template <size_t N>
std::string decompile(const uint32_t (&words)[N], const char* name, bool expect_success = true,
                      const char* declared_return = nullptr,
                      const hex::decompiler::UserDecompileContext* ctx = nullptr,
                      IrV2OutputIntent intent = IrV2OutputIntent::Display,
                      const SsaCallProtoLookup* protos = nullptr) {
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
  in.user_ctx = ctx;
  in.output_intent = intent;
  if (protos) {
    in.protos = protos;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.callee_name = [](void*, uint64_t target, uint32_t* n) -> const char* {
      if (target != 0x2000u) return nullptr;
      *n = 6u;
      return "var_gp";
    };
  }
  static hex::decompiler::UserDecompileContext user{};
  if (declared_return) {
    user.reset();
    if (user.set_func(name, in.name_len, declared_return, std::strlen(declared_return)) != HEX_OK) {
      std::fprintf(stderr, "%s: could not set return type\n", name);
      std::abort();
    }
    in.user_ctx = &user;
  }
  IrV2Result res{};
  const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
  if (!expect_success) {
    if (status != HEX_ERR_UNSUPPORTED || res.status != status) {
      std::fprintf(stderr, "%s: expected unsupported, got status %d (result %d) stage %d loss %u\n",
                   name, status, res.status, res.failed_stage, res.loss_flags);
      std::abort();
    }

    // The raw IR result can retain rejected text for diagnostics. Ensure the
    // IR publication boundary never exposes it as the decompiled function.
    oa.reset();
    sa.reset();
    hex::decompiler::DecompSession session{};
    session.emit = &oa;
    session.scratch = &sa;
    session.uctx = in.user_ctx;
    if (intent == IrV2OutputIntent::Recompile) session.emit_flags = HEX_EMIT_FLAG_RECOMPILE_C;
    const auto published = hex::decompiler::passes::try_emit_arm64_ir_pipeline_session(
        session, words, N, in.base_addr, name, in.name_len);
    if (published != HEX_ERR_UNSUPPORTED || session.result.text != nullptr || session.result.text_len != 0u) {
      std::fprintf(stderr, "%s: expected unsupported without published C, got status %d and %u bytes\n",
                   name, published, session.result.text_len);
      std::abort();
    }
    return {};
  }
  if (status != HEX_OK || res.loss_flags != 0 || !res.text || !res.text_len ||
      (ctx && !res.user_ctx_applied)) {
    std::fprintf(stderr, "%s: status %d stage %d loss %u\n", name, status,
                 res.failed_stage, res.loss_flags);
    std::abort();
  }
  return std::string(res.text, res.text_len);
}

// Decompile and return the text even when the result carries loss flags.
template <size_t N>
std::string decompile_text(const uint32_t (&words)[N], const char* name, uint64_t base = 0x1000) {
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = base;
  in.name = name;
  in.name_len = std::strlen(name);
  IrV2Result res{};
  if (decompile_arm64_ir_v2(oa, sa, in, &res) != HEX_OK || !res.text) return {};
  return std::string(res.text, res.text_len);
}

// BR X8 after a MOVZ is a local branch only when X8 provably still holds a
// constant naming a local block. At base 0x1000, 0x1014 is `mov x0,#42; ret`.
void check_movz_indirect_branch_targets() {
  // movz x8,#0x1014; br x8; mov x0,#1; ret; ret; mov x0,#42; ret
  const uint32_t local[] = {0xd2820288u, 0xd61f0100u, 0xd2800020u, 0xd65f03c0u,
                            0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // movz x8,#0x1014,lsl #16 is 0x10140000, outside the function.
  const uint32_t shifted[] = {0xd2a20288u, 0xd61f0100u, 0xd2800020u, 0xd65f03c0u,
                              0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // The MOVZ result is overwritten by FMOV X8,D0 / UMOV X8,V0.D[0].
  const uint32_t fmov_over[] = {0xd2820288u, 0x9e660008u, 0xd61f0100u, 0xd2800020u,
                                0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  const uint32_t umov_over[] = {0xd2820288u, 0x4e083c08u, 0xd61f0100u, 0xd2800020u,
                                0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // At base 0x10000 the target 0x10014 is built with a shifted MOVZ plus MOVK
  // (X and W forms) and with MOV/ORR/EOR immediates; each must still resolve.
  // movz x8,#1,lsl #16; movk x8,#0x14; br x8; mov x0,#1; ret; mov x0,#42; ret
  const uint32_t shifted_local_x[] = {0xd2a00028u, 0xf2800288u, 0xd61f0100u, 0xd2800020u,
                                      0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // movz w8,#1,lsl #16; movk w8,#0x14; br x8; ...
  const uint32_t shifted_local_w[] = {0x52a00028u, 0x72800288u, 0xd61f0100u, 0xd2800020u,
                                      0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // mov w8,#0x10000; orr w8,w8,#0x10; eor x8,x8,#0x8; br x8; mov x0,#1; ret; mov x0,#42; ret
  const uint32_t logic_local[] = {0x52a00028u, 0x321c0108u, 0xd27d0108u, 0xd61f0100u,
                                  0xd2800020u, 0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // SCVTF D8,X1 and LDR D8,[X1] write V8, not X8, so the target stays known.
  // movz x8,#0x101c; scvtf d8,x1; ldr d8,[x1]; br x8; mov x0,#1; ret; ret; mov x0,#42; ret
  const uint32_t v8_writes[] = {0xd2820388u, 0x9e620028u, 0xfd400028u, 0xd61f0100u, 0xd2800020u,
                                0xd65f03c0u, 0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  for (const std::string& text : {decompile_text(shifted_local_x, "movz_shift_local_x", 0x10000u),
                                  decompile_text(shifted_local_w, "movz_shift_local_w", 0x10000u),
                                  decompile_text(logic_local, "logic_imm_local", 0x10000u),
                                  decompile_text(v8_writes, "movz_over_v8_writes")}) {
    if (text.find("return 42;") == std::string::npos) {
      std::fprintf(stderr, "shifted/logic constant did not resolve the local target\n%s\n", text.c_str());
      std::abort();
    }
  }
  if (decompile_text(local, "movz_local").find("return 42;") == std::string::npos) {
    std::fprintf(stderr, "movz_local: unshifted local target was not resolved\n");
    std::abort();
  }
  // BLRAAZ is a call (X8 is caller-saved) and AUTIA X8 rewrites X8 in place.
  // movz x8,#0x1018; blraaz x9 | autia x8,x10; br x8; mov x0,#1; ret; ret; mov x0,#42; ret
  const uint32_t blraaz_over[] = {0xd2820308u, 0xd63f093fu, 0xd61f0100u, 0xd2800020u,
                                  0xd65f03c0u, 0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  const uint32_t autia_over[] = {0xd2820308u, 0xdac11148u, 0xd61f0100u, 0xd2800020u,
                                 0xd65f03c0u, 0xd65f03c0u, 0xd2800540u, 0xd65f03c0u};
  // Inspect the actual decoded branch after SSA construction; a later C
  // rejection is not evidence that an indirect target was kept unresolved.
  auto check_unresolved = [&](const auto& words, uint32_t br_idx) {
    hex::Arena sa;
    sa.init_fixed(scratch, sizeof(scratch));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    const HexStatus st = build_arm64_ssa(sa, words, sizeof(words) / sizeof(words[0]),
                                         0x1000u, &opts, &fn);
    if (st != HEX_OK || !fn.dec || fn.dec[br_idx].kind != DEC_BR) {
      std::fprintf(stderr, "negative BR fixture: SSA status %d, index %u\n", st, br_idx);
      std::abort();
    }
  };
  // Positive control for the same SSA observation: the unshifted target
  // must actually rewrite DEC_BR to DEC_B. A failed C emission cannot
  // satisfy either of these first-divergence assertions (#10016).
  {
    hex::Arena sa;
    sa.init_fixed(scratch, sizeof(scratch));
    SsaFunction fn{};
    SsaBuildOptions opts{};
    const HexStatus st = build_arm64_ssa(sa, local, sizeof(local) / sizeof(local[0]),
                                         0x1000u, &opts, &fn);
    if (st != HEX_OK || !fn.dec || fn.dec[1u].kind != DEC_B) {
      std::fprintf(stderr, "positive BR fixture: SSA status %d, expected DEC_B\n", st);
      std::abort();
    }
  }
  check_unresolved(shifted, 1u);
  check_unresolved(fmov_over, 2u);
  check_unresolved(umov_over, 2u);
  check_unresolved(blraaz_over, 2u);
  check_unresolved(autia_over, 2u);
  const struct { const std::string text; const char* name; } wrong[] = {
      {decompile_text(shifted, "movz_shifted"), "movz_shifted"},
      {decompile_text(fmov_over, "movz_fmov_over"), "movz_fmov_over"},
      {decompile_text(umov_over, "movz_umov_over"), "movz_umov_over"},
      {decompile_text(blraaz_over, "movz_blraaz_over"), "movz_blraaz_over"},
      {decompile_text(autia_over, "movz_autia_over"), "movz_autia_over"}};
  for (const auto& w : wrong) {
    if (w.text.find("return 42;") != std::string::npos) {
      std::fprintf(stderr, "%s: resolved BR to the local return\n%s\n", w.name, w.text.c_str());
      std::abort();
    }
  }
}

// A diamond whose arms call known FP-returning functions and then return the
// merged V0 directly. The merged value can be rendered as 128-bit register
// bits; the return must reinterpret its low S/D bits, never convert them.
//   stp x29,x30,[sp,#-16]!; mov x29,sp; cbz x0,else; bl known_a; b join
//   else: bl known_b; join: ldp x29,x30,[sp],#16; ret
struct KnownFpProto {
  hex::abi::TypeDesc ret{};
};
bool resolve_known_fp(void* user, uint64_t target, uint32_t, hex::abi::CallPrototype* out) {
  if (target != 0x110cu && target != 0x1214u) return false;
  *out = hex::abi::CallPrototype{};
  out->has_args = true;
  out->has_return = true;
  out->fixed_param_count = -1;
  out->ret = static_cast<const KnownFpProto*>(user)->ret;
  return true;
}
const char* known_fp_name(void*, uint64_t target, uint32_t* len) {
  if (target == 0x110cu) { *len = 7u; return "known_a"; }
  if (target == 0x1214u) { *len = 7u; return "known_b"; }
  return nullptr;
}
std::string decompile_known_fp_join(bool is_double, const char* name) {
  static const uint32_t words[] = {0xa9bf7bfdu, 0x910003fdu, 0xb4000060u, 0x94000040u,
                                   0x14000002u, 0x94000080u, 0xa8c17bfdu, 0xd65f03c0u};
  KnownFpProto proto{};
  proto.ret.type_name = is_double ? "double" : "float";
  proto.ret.bits = is_double ? 64u : 32u;
  proto.ret.bytes = is_double ? 8u : 4u;
  const SsaCallProtoLookup lookup{resolve_known_fp, &proto};
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = 0x1000;
  in.name = name;
  in.name_len = std::strlen(name);
  in.protos = &lookup;
  in.callee_name = known_fp_name;
  IrV2Result res{};
  if (decompile_arm64_ir_v2(oa, sa, in, &res) != HEX_OK || res.loss_flags != 0 || !res.text) {
    std::fprintf(stderr, "%s: status %d stage %d loss %u\n", name, res.status, res.failed_stage, res.loss_flags);
    std::abort();
  }
  return std::string(res.text, res.text_len);
}

// Same CE-07 fixture as the ABI test, but execute the emitted call to
// distinguish correct operand order from two equal or swapped operands.
std::string decompile_ce07_call_order() {
  const uint32_t words[] = {0x94000064u, 0x1e604001u, 0x1e6e1000u,
                            0x940000c8u, 0xd2800000u, 0xd65f03c0u};
  auto resolve = [](void*, uint64_t target, uint32_t, hex::abi::CallPrototype* p) -> bool {
    if (target != 0x1190u) return false;
    *p = hex::abi::CallPrototype{};
    p->has_args = p->has_return = true;
    p->fixed_param_count = -1;
    p->ret.type_name = "double";
    p->ret.bits = 64u;
    p->ret.bytes = 8u;
    return true;
  };
  auto name = [](void*, uint64_t target, uint32_t* len) -> const char* {
    if (target == 0x1190u) { *len = 13u; return "ce07_producer"; }
    if (target == 0x132cu) { *len = 9u; return "ce07_sink"; }
    return nullptr;
  };
  const SsaCallProtoLookup lookup{resolve, nullptr};
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = sizeof(words) / sizeof(words[0]);
  in.base_addr = 0x1000u;
  in.name = "ce07_call_order";
  in.name_len = std::strlen(in.name);
  in.protos = &lookup;
  in.callee_name = name;
  IrV2Result res{};
  if (decompile_arm64_ir_v2(oa, sa, in, &res) != HEX_OK ||
      !res.validate.ok || res.validate.unknown_arg_count != 0u || !res.text ||
      res.loss_flags != HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS ||
      res.guessed_call_count == 0u) {
    std::fprintf(stderr, "ce07_call_order: status %d stage %d loss %u\n",
                 res.status, res.failed_stage, res.loss_flags);
    std::abort();
  }
  return std::string(res.text, res.text_len);
}

// Exercise a recovered floating C type whose consumer is an integer zero
// test. Construct typed IR explicitly so the fixture reaches the register-bit
// coercion, rather than the separate lowering for a decoded FMOV.
std::string lower_fp_register_zero(uint8_t width, const char* name) {
  hex::Arena sa, oa;
  sa.init_fixed(scratch, sizeof(scratch));
  oa.init_fixed(output, sizeof(output));
  IrInst insts[3]{};
  for (IrInst& ins : insts) {
    ins.src0 = ins.src1 = ins.src2 = ins.mem_token = ins.slot = kNoVal;
    ins.var_idx = -1;
  }
  insts[0].op = OP_PARAM;
  insts[0].width = width;
  insts[0].slot = reg_slot_vec(0u);
  insts[0].reg_class = REG_CLASS_VEC;
  for (uint32_t i = 1u; i < 3u; ++i) {
    insts[i].op = OP_CONST;
    insts[i].width = 64u;
    insts[i].block = i;
    insts[i].imm = i == 1u;
  }
  BlockTerm terms[3]{};
  terms[0].op = TERM_COND_ZERO;
  terms[0].val = 0u;
  terms[0].width = width;
  terms[0].succ_true = 1;
  terms[0].succ_false = 2;
  for (uint32_t i = 1u; i < 3u; ++i) {
    terms[i].op = TERM_RET;
    terms[i].val = i;
    terms[i].succ_true = terms[i].succ_false = -1;
  }
  uint64_t block_addrs[3] = {0x1000u, 0x1004u, 0x1008u};
  IrType value_types[3] = {
      width == 32u ? IrType::float32() : IrType::float64(), IrType::unknown(), IrType::unknown()};
  TypeSource sources[3] = {TypeSource::ABI, TypeSource::NONE, TypeSource::NONE};
  IrTypeMap types{3u, value_types, sources};
  uint32_t count = 3u;
  IrCBackendInput in{};
  in.insts = insts;
  in.io_inst_count = &count;
  in.inst_cap = 3u;
  in.block_terms = terms;
  in.block_count = 3u;
  in.block_addrs = block_addrs;
  in.types = &types;
  IrCBackendConfig cfg{};
  cfg.naming.default_func_name = name;
  cfg.naming.default_func_name_len = std::strlen(name);
  const auto res = run_ir_c_backend(oa, sa, in, cfg);
  if (!res.ok || res.validate_failed() || !res.printed.text || !res.printed.text_len) std::abort();
  return {res.printed.text, res.printed.text_len};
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
// REG-NARROW-NOT (independent-verify FINDINGS.md S5, f_int_expr_9@O2).
// `mvn w8,w1; cmp w0,w8,uxtb` printed `a1 >= ~a2`: the NOT was annotated with
// the uint8_t type inferred from its reader, so the printer dropped the
// extension as an identity cast. With w0 = 0 and w1 = 0xff, LO must be 0
// (0 < 0x00 is false), not 1 (0 < 0xffffff00). Run the emitted C of every
// narrowing extension against an independent model of the extended operand,
// for CMP/CMN with all 14 conditions and for the ADD/SUB result itself.
bool check_narrow_not_extension() {
  std::string code = R"C(#include <stdint.h>
static uint64_t ref(int sf, int sub, int option, int shift, int cond, uint64_t a, uint64_t b) {
    const uint64_t mask = sf ? UINT64_MAX : UINT32_MAX;
    const uint64_t top = sf ? UINT64_C(1) << 63 : UINT64_C(1) << 31;
    const int bits = 8 << (option & 3);
    uint64_t m = ~b & (UINT64_MAX >> (64 - bits));
    if ((option & 4) && ((m >> (bits - 1)) & 1)) m |= ~(UINT64_MAX >> (64 - bits));
    m = (m << shift) & mask;
    a &= mask;
    const uint64_t r = (sub ? a - m : a + m) & mask;
    if (cond == 14) return r;
    const int n = (r & top) != 0, z = r == 0, c = sub ? a >= m : r < a;
    const int v = ((sub ? (a ^ m) & (a ^ r) : (a ^ r) & (m ^ r)) & top) != 0;
    int h;
    switch (cond >> 1) {
        case 0: h = z; break;
        case 1: h = c; break;
        case 2: h = n; break;
        case 3: h = v; break;
        case 4: h = c && !z; break;
        case 5: h = n == v; break;
        default: h = n == v && !z; break;
    }
    return (uint64_t)(h ^ (cond & 1));
}
)C";
  std::string checks;
  unsigned count = 0u;
  for (const auto intent : {IrV2OutputIntent::Display, IrV2OutputIntent::Recompile})
  for (uint32_t sf = 0u; sf < 2u; ++sf)
  for (uint32_t option = 0u; option < 7u; ++option) {
    // The extension must be narrower than the operation (option 2/6 are W).
    if ((8u << (option & 3u)) >= (sf ? 64u : 32u)) continue;
    for (uint32_t sub = 0u; sub < 2u; ++sub)
    for (uint32_t cond = 0u; cond < 15u; ++cond) {
      const uint32_t shift = cond % 3u;
      const uint32_t arith = (sf << 31u) | (sub << 30u) | 0x0b280000u | (option << 13u) | (shift << 10u);
      const uint32_t mvn = 0x2a2103e8u | (sf << 31u);
      const std::string name = "narrow_not_" + std::to_string(count++);
      if (cond == 14u) {
        const uint32_t words[] = {mvn, arith, 0xd65f03c0u};
        code += decompile(words, name.c_str(), true, nullptr, nullptr, intent) + "\n";
      } else {
        const uint32_t words[] = {mvn, arith | 0x2000001fu, 0x1a9f07e0u | ((cond ^ 1u) << 12u), 0xd65f03c0u};
        code += decompile(words, name.c_str(), true, nullptr, nullptr, intent) + "\n";
      }
      checks += "        if ((uint64_t)" + name + "(a, b) != ref(" + std::to_string(sf) + ", " +
                std::to_string(sub) + ", " + std::to_string(option) + ", " + std::to_string(shift) +
                ", " + std::to_string(cond) + ", a, b)) { printf(\"" + name +
                " a=%llx b=%llx\\n\", (unsigned long long)a, (unsigned long long)b); ++bad; }\n";
    }
  }
  code += R"C(#include <stdio.h>
int main(void) {
    static const uint64_t s[] = {0, 1, 2, 0x7e, 0x7f, 0x80, 0xfe, 0xff, 0x100, 0x7fff, 0x8000, 0xffff,
        0x10000, 0x7fffffff, 0x80000000u, 0xffffff00u, 0xffffff7fu, 0xffffff80u, 0xffff0000u, 0xffff7fffu,
        0xffffffffu, UINT64_C(0x7fffffffffffffff), UINT64_C(0x8000000000000000), UINT64_MAX};
    const unsigned n = sizeof(s) / sizeof(s[0]);
    int bad = 0;
    for (unsigned i = 0; i < n; ++i) for (unsigned j = 0; j < n; ++j) {
        const uint64_t a = s[i], b = s[j];
)C" + checks + "    }\n    return bad != 0;\n}\n";
  char dir[] = "./.hex-ir-narrow-not-XXXXXX";
  if (!mkdtemp(dir)) return false;
  const std::string src = std::string(dir) + "/n.c", bin = std::string(dir) + "/run";
  {
    std::ofstream f(src);
    f << code;
  }
  char cc[] = "cc", std_flag[] = "-std=gnu11", opt[] = "-O1", ubsan[] = "-fsanitize=undefined",
       halt[] = "-fno-sanitize-recover=undefined", out[] = "-o";
  char* compile[] = {cc, std_flag, opt, ubsan, halt, out, const_cast<char*>(bin.c_str()),
                     const_cast<char*>(src.c_str()), nullptr};
  char* run[] = {const_cast<char*>(bin.c_str()), nullptr};
  if (count != 600u || !launch(cc, compile) || !launch(run[0], run)) {
    std::fprintf(stderr, "REG-NARROW-NOT: %u functions, extension of ~x lost (see %s)\n", count, src.c_str());
    return false;
  }
  unlink(src.c_str());
  unlink(bin.c_str());
  rmdir(dir);
  return true;
}

static std::string check_ccmp_display_conjunction() {
  // Original simple signed and unsigned scalar forms, built by the same
  // ARM64 decode/SSA/native emitter as the product. No source types supplied.
  const uint32_t and32[] = {0x6b01001fu, 0x7a43b044u, 0x1a9fd7e0u, 0xd65f03c0u};
  const uint32_t or32[] = {0x6b01001fu, 0x7a43a040u, 0x1a9fd7e0u, 0xd65f03c0u};
  const uint32_t and64[] = {0xeb01001fu, 0xfa43b044u, 0x1a9fd7e0u, 0xd65f03c0u};
  const uint32_t both_nz[] = {0x7100001fu, 0x7a401824u, 0x1a9f07e0u, 0xd65f03c0u};
  // CCMN, N-only and chained CCMP are deliberately not admitted.
  const uint32_t ccmn[] = {0x6b01001fu, 0x3a43b044u, 0x1a9fd7e0u, 0xd65f03c0u};
  const uint32_t raw_sign[] = {0x6b01001fu, 0x7a43b044u, 0x1a9f57e0u, 0xd65f03c0u};
  const uint32_t chained[] = {0x6b01001fu, 0x7a43b044u, 0x7a43c044u, 0x1a9fd7e0u, 0xd65f03c0u};
  const uint32_t wide_cset[] = {0x6b01001fu, 0x7a43b044u, 0x9a9fd7e0u, 0xd65f03c0u};
  // One CCMP also feeds a second CSET, or a conditional branch that
  // selects between that CSET value and a separate returned constant.
  const uint32_t shared[] = {0x6b01001fu, 0x7a43b044u, 0x1a9fd7e0u, 0x1a9f17e1u,
                            0x4a010000u, 0xd65f03c0u};
  const uint32_t shared_branch[] = {0x6b01001fu, 0x7a43b044u, 0x1a9fd7e0u, 0x54000040u,
                                   0xd65f03c0u, 0x52800040u, 0xd65f03c0u};
  const auto projected_and = decompile(and32, "ccmp_and32");
  const auto projected_or = decompile(or32, "ccmp_or32");
  const auto projected_wide = decompile(and64, "ccmp_and64");
  const auto projected_nz = decompile(both_nz, "ccmp_both_nz");
  auto has_only_boolean = [](const std::string& text, const char* op) {
    assert(text.find(op) != std::string::npos);
    assert(text.find(" >> ") == std::string::npos);
    assert(text.find(" ? ") == std::string::npos);
  };
  has_only_boolean(projected_and, " && ");
  has_only_boolean(projected_or, " || ");
  has_only_boolean(projected_wide, " && ");
  has_only_boolean(projected_nz, " && ");
  // REG-CCMP-FIXED-GP: the displayed Boolean still occupies a W register.
  const uint32_t fixed_gp[] = {0xa9bf7bfdu, 0x7100001fu, 0x7a401824u, 0x1a9f07e0u,
                               0x940003fcu, 0xa8c17bfdu, 0xd65f03c0u};
  hex::abi::TypeDesc arg{};
  arg.type_name = "uint32_t";
  arg.bits = 32u;
  arg.bytes = 4u;
  hex::abi::CallPrototype proto{};
  proto.args = &arg;
  proto.arg_count = 1u;
  proto.has_args = true;
  proto.variadic = true;
  proto.fixed_param_count = 1;
  proto.has_return = true;
  proto.ret.type_name = "uint32_t";
  proto.ret.bits = 32u;
  proto.ret.bytes = 4u;
  proto.ret.returns_value = true;
  SsaCallProtoLookup lookup{};
  lookup.user = &proto;
  lookup.resolve = [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* out) -> bool {
    *out = *static_cast<const hex::abi::CallPrototype*>(user);
    return true;
  };
  const auto call = decompile(fixed_gp, "ccmp_fixed", true, nullptr, nullptr,
                              IrV2OutputIntent::Display, &lookup);
  has_only_boolean(call, " && ");
  assert(call.find("var_gp(uint32_t, ...") != std::string::npos);
  for (const auto& other : {decompile(ccmn, "ccmp_add_flags"),
                            decompile(raw_sign, "ccmp_raw_signed"),
                            decompile(chained, "ccmp_chained"),
                            decompile(wide_cset, "wide_cset"),
                            decompile(shared, "ccmp_shared"),
                            decompile(shared_branch, "ccmp_shared_branch"),
                            decompile(and32, "ccmp_and32_strict", true, nullptr, nullptr,
                                      IrV2OutputIntent::Recompile)}) {
    assert(other.find(" >> ") != std::string::npos);
    assert(other.find(" && ") == std::string::npos);
    assert(other.find(" || ") == std::string::npos);
  }
  return projected_and + projected_or + projected_wide + projected_nz;
}

}  // namespace

int main() {
  check_movz_indirect_branch_targets();
  if (!check_narrow_not_extension()) return 1;
  // Barriers must never disappear into successful executable C.
  const uint32_t dmb[] = {0xd50339bfu, 0xf9400020u, 0xd65f03c0u};
  const uint32_t dsb[] = {0xd5033f9fu, 0xd65f03c0u};
  const uint32_t isb[] = {0xd5033fdfu, 0xd65f03c0u};
  decompile(dmb, "dmb_ordered_effect", false, nullptr, nullptr, IrV2OutputIntent::Recompile);
  decompile(dsb, "dsb_ordered_effect", false, nullptr, nullptr, IrV2OutputIntent::Recompile);
  decompile(isb, "isb_ordered_effect", false, nullptr, nullptr, IrV2OutputIntent::Recompile);
  // HEX-SDIV32-PRODUCT-SIGN: Clang 19 -O2 for signed x/10 and x%3.
  const uint32_t sdiv10[] = {0x528ccce8u, 0x72acccc8u, 0x9b287c08u,
      0xd37ffd09u, 0x9362fd08u, 0x0b090100u, 0xd65f03c0u};
  const uint32_t smod3[] = {0x528aaac8u, 0x72aaaaa8u, 0x9b287c08u,
      0xd37ffd09u, 0xd360fd08u, 0x0b090108u, 0x0b080508u, 0x4b080000u, 0xd65f03c0u};
  const auto sdiv10_c = decompile(sdiv10, "product_sign_sdiv10");
  const auto smod3_c = decompile(smod3, "product_sign_smod3");
  if (sdiv10_c.find(" / 10") == std::string::npos ||
      smod3_c.find(" % 3") == std::string::npos) {
    std::fprintf(stderr, "HEX-SDIV32-PRODUCT-SIGN: quotient/remainder not recovered:\n%s\n%s\n",
                 sdiv10_c.c_str(), smod3_c.c_str());
    std::abort();
  }
  // LSR64 by 34 does not preserve the sign bits that are still visible
  // in the low word (unlike LSR64 by exactly 32 in the %3 sequence).
  const uint32_t sdiv10_lsr[] = {0x528ccce8u, 0x72acccc8u, 0x9b287c08u,
      0xd37ffd09u, 0xd362fd08u, 0x0b090100u, 0xd65f03c0u};
  const auto sdiv10_lsr_c = decompile(sdiv10_lsr, "product_sign_lsr");
  assert(sdiv10_lsr_c.find(" / 10") == std::string::npos);
  // The sign of an unrelated X register is not the sign of the product.
  const uint32_t sdiv10_unrelated_sign[] = {0x528ccce8u, 0x72acccc8u, 0x9b287c08u,
      0xd37ffc29u, 0x9362fd08u, 0x0b090100u, 0xd65f03c0u};
  const auto sdiv10_unrelated_c = decompile(sdiv10_unrelated_sign, "product_sign_unrelated");
  assert(sdiv10_unrelated_c.find(" / 10") == std::string::npos);
  // q + (q << 2) is not q*3. Preserve the altered remainder sequence.
  const uint32_t smod3_shift2[] = {0x528aaac8u, 0x72aaaaa8u, 0x9b287c08u,
      0xd37ffd09u, 0xd360fd08u, 0x0b090108u, 0x0b080908u, 0x4b080000u, 0xd65f03c0u};
  const auto smod3_shift2_c = decompile(smod3_shift2, "product_sign_shift2");
  assert(smod3_shift2_c.find(" % 3") == std::string::npos);
  // ADDS w8,w8,w9; CSET w9,CS; ADD w0,w8,w9. Quotient rewrite must
  // preserve the separate carry live-use of both original ADD operands.
  const uint32_t sdiv10_flags[] = {0x528ccce8u, 0x72acccc8u, 0x9b287c08u,
      0xd37ffd09u, 0x9362fd08u, 0x2b090108u, 0x1a9f37e9u, 0x0b090100u, 0xd65f03c0u};
  const auto sdiv10_flags_c = decompile(sdiv10_flags, "product_sign_flags");
  assert(sdiv10_flags_c.find(" / 10") != std::string::npos);
  const uint32_t adc[] = {0xeb01001fu, 0x9a030040u, 0xd65f03c0u};  // cmp x0,x1; adc x0,x2,x3
  const uint32_t sbc[] = {0xeb01001fu, 0xda030040u, 0xd65f03c0u};  // cmp x0,x1; sbc x0,x2,x3
  const uint32_t adc_w[] = {0x6b01001fu, 0x1a030040u, 0xd65f03c0u};  // cmp w0,w1; adc w0,w2,w3
  const uint32_t ngc[] = {0xeb01001fu, 0xda0303e0u, 0xd65f03c0u};  // cmp x0,x1; ngc x0,x3
  const uint32_t unknown_carry[] = {0x9a010000u, 0xd65f03c0u};  // carry not defined by this function
  const uint32_t adcs[] = {0xeb01001fu, 0xba030040u, 0xd65f03c0u};
  const uint32_t q_copy[] = {0xad400420u, 0xad000400u, 0xd65f03c0u};  // two 16-byte lanes
  const uint32_t q_zero[] = {0x6f00e400u, 0xad000000u, 0xd65f03c0u};
  const uint32_t q_mix[] = {0x3dc00020u, 0x3d800000u, 0x9e660000u, 0xd65f03c0u};
  // LDR D1; CBZ X2, scalar; MOVI V0.16B,#0x55; B join;
  // scalar: FMOV S0,S1; join: STR Q0,[X1]; RET.
  const uint32_t q_fmov_join[] = {0xfd400001u, 0xb4000062u, 0x4f02e6a0u,
                                  0x14000002u, 0x1e204020u, 0x3d800020u, 0xd65f03c0u};
  const uint32_t word_wrap[] = {0x0b020449u, 0x8b090000u, 0xd65f03c0u};
  const uint32_t ror_w[] = {0x1ac12c00u, 0xd65f03c0u}; // ror w0,w0,w1
  const uint32_t ror_x[] = {0x9ac12c00u, 0xd65f03c0u}; // ror x0,x0,x1
  const uint32_t ror_load[] = {0xf9400000u, 0xf9400021u, 0x9ac12c00u, 0xd65f03c0u};
  // The live value in x0 is an address even though the untyped function's
  // recovered prototype is a GP return. Do not rely on implicit C conversion.
  const uint32_t store_return_address[] = {0x91002000u, 0xf9000001u, 0xd65f03c0u};
  // add x0,x0,#8; str x1,[x0]; mov w0,w0; ret
  const uint32_t store_return_low_address[] = {0x91002000u, 0xf9000001u, 0x2a0003e0u, 0xd65f03c0u};
  const uint32_t jump_table[] = {0x10000049u, 0x3860692au, 0x8b0a0929u, 0xd61f0120u};
  const uint32_t rev_whole_w[] = {0x5ac00800u, 0xd65f03c0u};
  const uint32_t rev_whole_x[] = {0xdac00c00u, 0xd65f03c0u};
  const uint32_t rev_whole_load[] = {0xf9400000u, 0xdac00c00u, 0xd65f03c0u};
  const uint32_t rev_whole_w_to_x[] = {0x5ac00800u, 0x8b010000u, 0xd65f03c0u};
  const uint32_t clz_w[] = {0x5ac01000u, 0xd65f03c0u};
  const uint32_t clz_x[] = {0xdac01000u, 0xd65f03c0u};
  const uint32_t clz_mem[] = {0xf9400000u, 0xdac01000u, 0xd65f03c0u};
  const uint32_t clz_shift[] = {0xdac01000u, 0xd3585c00u, 0xd65f03c0u};
  const uint32_t clz_stack[] = {0xd10043ffu, 0xb4000062u, 0xf90007e0u, 0x14000002u,
      0xf90007e1u, 0xf94007e2u, 0xf90007e3u, 0xf94007e4u, 0xdac01040u, 0x8b040000u,
      0x910043ffu, 0xd65f03c0u};
  const uint32_t rev16_w[] = {0x5ac00400u, 0xd65f03c0u};
  const uint32_t rev16_x[] = {0xdac00400u, 0xd65f03c0u};
  const uint32_t rev16_mem[] = {0xf9400000u, 0xdac00400u, 0xd65f03c0u};
  const uint32_t rev16_add[] = {0x8b010000u, 0xdac00400u, 0xd65f03c0u};
  const uint32_t rev_lane32_x[] = {0xdac00800u, 0xd65f03c0u};
  const uint32_t rev_lane32_mem[] = {0xf9400000u, 0xdac00800u, 0xd65f03c0u};
  const uint32_t rev_lane32_add[] = {0x8b010000u, 0xdac00800u, 0xd65f03c0u};
  const uint32_t word_sub[] = {0x4b020029u, 0x8b090000u, 0xd65f03c0u};
  const uint32_t word_mul[] = {0x1b027c29u, 0x8b090000u, 0xd65f03c0u};
  const uint32_t word_neg[] = {0x4b0103e9u, 0x8b090000u, 0xd65f03c0u};
  const uint32_t neon_add[] = {0x3dc00020u, 0x4ea08400u, 0x3d800000u, 0xd65f03c0u};
  const uint32_t cls_w[] = {0x5ac01400u, 0xd65f03c0u};
  const uint32_t cls_x[] = {0xdac01400u, 0xd65f03c0u};
  const uint32_t cls_mem[] = {0xf9400000u, 0xdac01400u, 0xd65f03c0u};
  const uint32_t cls_add[] = {0x8b010000u, 0xdac01400u, 0xd65f03c0u};
  const uint32_t rbit_w[] = {0x5ac00000u, 0xd65f03c0u};
  const uint32_t rbit_x[] = {0xdac00000u, 0xd65f03c0u};
  const uint32_t rbit_w_or[] = {0x5ac00000u, 0xaa010000u, 0xd65f03c0u};
  const uint32_t rbit_load_w[] = {0xb9400001u, 0x5ac00020u, 0xd65f03c0u};
  const uint32_t rbit_load_x[] = {0xf9400001u, 0xdac00020u, 0xd65f03c0u};
  const uint32_t fp_const[] = {0xd2933348u, 0xf2b33328u, 0xf2d33328u, 0xf2e7f728u,
                               0x9e670101u, 0x1e610800u, 0xd65f03c0u};  // fmul d0,d0,0.1
  // Integer→S/D fixed point, including the smallest and largest legal scales.
  const uint32_t fixed_s32_s[] = {0x1e02fc00u, 0xd65f03c0u};  // scvtf s0,w0,#1
  const uint32_t fixed_u32_d[] = {0x1e438000u, 0xd65f03c0u};  // ucvtf d0,w0,#32
  const uint32_t fixed_u64_s[] = {0x9e030000u, 0xd65f03c0u};  // ucvtf s0,x0,#64
  const uint32_t fixed_s64_d[] = {0x9e420400u, 0xd65f03c0u};  // scvtf d0,x0,#63
  const uint32_t fixed_u32_s[] = {0x1e038400u, 0xd65f03c0u};  // ucvtf s0,w0,#31
  const uint32_t fixed_s32_d[] = {0x1e428000u, 0xd65f03c0u};  // scvtf d0,w0,#32
  const uint32_t fixed_s64_s[] = {0x9e020000u, 0xd65f03c0u};  // scvtf s0,x0,#64
  const uint32_t fixed_u64_d[] = {0x9e43fc00u, 0xd65f03c0u};  // ucvtf d0,x0,#1
  const uint32_t fixed_invalid_w[] = {0x1e024000u, 0xd65f03c0u}; // W permits only 1–32 fractional bits
  const uint32_t fixed_inverse[] = {0x1e18e000u, 0xd65f03c0u}; // fcvtzs w0,s0,#8
  const uint32_t fixed_inverse_u64[] = {0x9e598000u, 0xd65f03c0u}; // fcvtzu x0,d0,#32
  const uint32_t fixed_inverse_s64[] = {0x9e580000u, 0xd65f03c0u}; // fcvtzs x0,d0,#64
  const uint32_t umov_w[] = {0x9e670000u, 0x0e0c3c00u, 0xd65f03c0u}; // fmov d0,x0; umov w0,v0.s[1]
  const uint32_t ins_extract[] = {0x4e0a1c00u, 0x0e0a3c00u, 0xd65f03c0u}; // ins v0.h[2],w0; umov w0,v0.h[2]
  const uint32_t ins_element_extract[] = {0x9e670001u, 0x6e0c0420u, 0x0e0c3c00u, 0xd65f03c0u};
  const uint32_t upper_move[] = {0x9eaf0000u, 0x9eae0000u, 0xd65f03c0u}; // fmov v0.d[1],x0; fmov x0,v0.d[1]
  const uint32_t umov_livein[] = {0x4e183c00u, 0xd65f03c0u};
  // umov x0, v0.d[1] of the live-in q0: the parameter is hex_vec128_t, which
  // AAPCS64 passes in q0. unsigned __int128 would be passed in x0/x1.
  const std::string umov_livein_c = decompile(umov_livein, "umov_livein");
  if (umov_livein_c.find("umov_livein(hex_vec128_t ") == std::string::npos ||
      umov_livein_c.find("(unsigned __int128 ") != std::string::npos) {
    std::fprintf(stderr, "umov_livein: Q parameter is not hex_vec128_t\n%s\n", umov_livein_c.c_str());
    std::abort();
  }
  const uint32_t smov_x[] = {0x9e670000u, 0x4e072c00u, 0xd65f03c0u};  // fmov d0,x0; smov x0,v0.b[3]
  const uint32_t smov_w_to_x[] = {0x9e670000u, 0x0e072c00u, 0x91000400u, 0xd65f03c0u};  // smov w0; add x0,#1
  const uint32_t smov_livein[] = {0x4e072c00u, 0xd65f03c0u};
  const uint32_t smov_q_load[] = {0x3dc00000u, 0x4e072c00u, 0xd65f03c0u};
  decompile(smov_livein, "smov_livein", true);
  // Execute the loaded Q case below for all possible signed byte values.
  const std::string smov_q_load_c = decompile(smov_q_load, "smov_q_load");
  decompile(fixed_invalid_w, "fixed_invalid_w", false);

  decompile(unknown_carry, "unknown_carry", false);
  decompile(adcs, "adcs", true);
  decompile(q_mix, "q_mix", true);
  const uint32_t q_mix_1b[] = {0x3dc00020u, 0x3d000000u, 0xd65f03c0u};
  decompile(q_mix_1b, "q_mix_1b", false);
  // #10016. Keep the destination expression visible, but never
  // publish an unresolved transfer as recompile-ready C.
  const auto partial = decompile_text(jump_table, "jump_table");
  assert(partial.find("    __hex_jumpout(") != std::string::npos);
  assert(partial.find("unresolved jump table") != std::string::npos);
  decompile(jump_table, "jump_table", false, nullptr, nullptr, IrV2OutputIntent::Recompile);

  // BFM (Rd=0, Rn=1), preserving the old destination. Exercise BFXIL,
  // wrapped BFI, and the full-width masks on both register widths.
  const uint32_t bfm_w_nonwrap[] = {0x33093820u, 0xd65f03c0u}; // r=9, s=14
  const uint32_t bfm_w_wrap[] = {0x331d0820u, 0xd65f03c0u};    // r=29, s=2
  const uint32_t bfm_w_full[] = {0x33007c20u, 0xd65f03c0u};    // r=0, s=31
  const uint32_t bfm_x_nonwrap[] = {0xb3493820u, 0xd65f03c0u}; // r=9, s=14
  const uint32_t bfm_x_wrap[] = {0xb3791c20u, 0xd65f03c0u};    // r=57, s=7
  const uint32_t bfm_x_full[] = {0xb340fc20u, 0xd65f03c0u};    // r=0, s=63

  std::string text = "#include <assert.h>\n#include <stdint.h>\n#include <string.h>\n";
  // Real source symbols with the former synthesized spellings must still be
  // callable as authored, without being invoked by lowered BFM instructions.
  text += R"c(
static unsigned external_bfm_calls;
uint32_t __hex_bfm32(uint64_t d, uint64_t n, unsigned r, unsigned s) {
    (void)d; (void)n; (void)r; (void)s;
    ++external_bfm_calls;
    return UINT32_C(0x11223344);
}
uint64_t __hex_bfm64(uint64_t d, uint64_t n, unsigned r, unsigned s) {
    (void)d; (void)n; (void)r; (void)s;
    ++external_bfm_calls;
    return UINT64_C(0x5566778899aabbcc);
}
)c";
  // REG-ADDS-W-GE: signed binary search with two loop-carried operands.
  // Preserve W wrap on the result, widen only the NZCV condition.
  const uint32_t search_words[] = {
    0x71000429, 0x540001cb, 0x2a1f03ea, 0x2b0a0128, 0x1a88a508, 0x13017d08,
    0xb868d80b, 0x6b02017f, 0x54000100, 0x5100050c, 0x6b02017f, 0x1a88a54a,
    0x1a8cb129, 0x6b09015f, 0x54fffead, 0x12800008, 0x2a0803e0, 0xd65f03c0,
  };
  const auto midpoint = decompile(search_words, "signed_search");
  assert(midpoint.find("43605") == std::string::npos);
  assert(midpoint.find(">= 0") != std::string::npos);
  const auto strict_midpoint = decompile(search_words, "strict_search", true, nullptr, nullptr,
                                         IrV2OutputIntent::Recompile);
  assert(strict_midpoint.find("43605") != std::string::npos);
  text += check_ccmp_display_conjunction();
  text += sdiv10_c;
  text += smod3_c;
  text += sdiv10_lsr_c;
  text += sdiv10_unrelated_c;
  text += smod3_shift2_c;
  text += sdiv10_flags_c;
  text += decompile(adc, "adc");
  text += decompile(sbc, "sbc");
  text += decompile(adc_w, "adc_w");
  text += decompile(ngc, "ngc");
  text += decompile(q_copy, "q_copy");
  text += decompile(q_zero, "q_zero");
  text += decompile(q_fmov_join, "q_fmov_join", true, "void");
  text += decompile(word_wrap, "word_wrap");
  // The real source symbols must not supply the semantics of an instruction.
  text += R"c(
static unsigned external_ror_calls;
uint32_t __hex_ror32(uint64_t x, uint64_t n) {
    (void)x; (void)n;
    ++external_ror_calls;
    return UINT32_C(0x12345678);
}
uint64_t __hex_ror64(uint64_t x, uint64_t n) {
    (void)x; (void)n;
    ++external_ror_calls;
    return UINT64_C(0x123456789abcdef0);
}
)c";
  text += decompile(ror_w, "ror_w");
  text += decompile(ror_x, "ror_x");
  text += decompile(ror_load, "ror_load");
  text += decompile(store_return_address, "store_return_address");
  text += decompile(store_return_address, "store_return_pointer", true, "void *");
  text += decompile(store_return_low_address, "store_return_low_address");
  // STR keeps the full X1 live, while the LDR/byte LDR uses the W1 view.
  const uint32_t scaled_sxtw[] = {0xf9000041u, 0xf861d800u, 0xd65f03c0u};
  const uint32_t scaled_uxtw[] = {0xf9000041u, 0xf8615800u, 0xd65f03c0u};
  const uint32_t scaled_lslx[] = {0xf9000041u, 0xf8617800u, 0xd65f03c0u};
  const uint32_t byte_sxtw[] = {0xf9000041u, 0x3861c800u, 0xd65f03c0u};
  const uint32_t byte_uxtw[] = {0xf9000041u, 0x38614800u, 0xd65f03c0u};
  const auto append_indexed = [&](const auto& words, const char* name, bool extends) {
    const auto c = decompile(words, name);
    if (extends && c.find("a1[") == std::string::npos) {
      std::fprintf(stderr, "missing extended subscript: %s\n", c.c_str());
      std::abort();
    }
    // Do not execute the old, potentially out-of-bounds C as a control.
    if (extends && c.find("a1[a2]") != std::string::npos) {
      std::fprintf(stderr, "dropped register-index extension: %s\n", name);
      std::abort();
    }
    text += c;
  };
  append_indexed(scaled_sxtw, "scaled_sxtw", true);
  append_indexed(scaled_uxtw, "scaled_uxtw", true);
  append_indexed(scaled_lslx, "scaled_lslx", false);
  append_indexed(byte_sxtw, "byte_sxtw", true);
  append_indexed(byte_uxtw, "byte_uxtw", true);
  const uint32_t preceding[] = {0xf85f8000u, 0xd65f03c0u}; // ldur x0, [x0, #-8]
  const uint32_t misaligned[] = {0xf85f9000u, 0xd65f03c0u};
  const auto prev = decompile(preceding, "preceding");
  if (prev.find("a1[-1]") == std::string::npos ||
      decompile(misaligned, "misaligned").find("a1[") != std::string::npos) {
    std::fprintf(stderr, "incorrect negative subscript: %s\n", prev.c_str());
    std::abort();
  }
  text += prev;
  // REG-SSA-MIXED-SIGN: zero-extend [x0], sign-extend [x0,#8], add X.
  const uint32_t mixed8[]  = {0x39400001u, 0x39802002u, 0x8B010040u, 0xD65F03C0u};
  const uint32_t mixed16[] = {0x79400001u, 0x79801002u, 0x8B010040u, 0xD65F03C0u};
  const uint32_t mixed32[] = {0xB9400001u, 0xB9800802u, 0x8B010040u, 0xD65F03C0u};
  const auto append_mixed = [&](const auto& words, const char* name, const char* access) {
    const auto c = decompile(words, name);
    if (c.find(access) == std::string::npos) {
      std::fprintf(stderr, "missing signed element load: %s\n", c.c_str());
      std::abort();
    }
    text += c;
  };
  append_mixed(mixed8, "mixed8", "(int8_t)a1[8]");
  append_mixed(mixed16, "mixed16", "(int16_t)a1[4]");
  append_mixed(mixed32, "mixed32", "(int32_t)a1[2]");
  // Both operands can be inferred as pointers from their other uses.
  // These controls compile as standalone C; arbitrary pointer sums are not executed.
  const uint32_t dual_ptr[] = {0xf9400023u, 0xf8617800u, 0xca030000u, 0xd65f03c0u};
  const uint32_t dual_ptr_base[] = {0xf9400023u, 0xf9400004u, 0xf8617800u, 0xca030000u,
                                    0xca040000u, 0xd65f03c0u};
  text += decompile(dual_ptr, "dual_ptr");
  text += decompile(dual_ptr_base, "dual_ptr_base");
  // A named field is no reason to turn a pointer-valued machine index
  // into a C array subscript. Compile this fixture, but do not invoke it.
  const uint32_t dual_named[] = {0xf9400023u, 0x8b011004u, 0xf9400480u, 0xca030000u, 0xd65f03c0u};
  static hex::decompiler::UserDecompileContext field_ctx{};
  field_ctx.reset();
  if (field_ctx.add_struct_field("Record", 6u, 8u, "payload", 7u, "uint64_t", 8u, 8u) != HEX_OK ||
      field_ctx.bind_var_struct("a1", 2u, "Record", 6u) != HEX_OK) {
    std::fputs("could not install named-index fixture metadata\n", stderr);
    std::abort();
  }
  text += R"c(
#include <stddef.h>
typedef struct { uint64_t reserved; uint64_t payload; } Record;
_Static_assert(sizeof(Record) == 16 && offsetof(Record, payload) == 8, "Record ABI layout");
)c";
  text += decompile(dual_named, "dual_named", true, nullptr, &field_ctx);
  // Existing source symbols must not act as the semantics of raw REV.
  text += R"c(
static unsigned rev_whole_external_calls;
uint32_t __hex_rev32(uint64_t x) { (void)x; ++rev_whole_external_calls; return 71; }
uint64_t __hex_rev64(uint64_t x) { (void)x; ++rev_whole_external_calls; return 72; }
static uint64_t rev_whole_ref(uint64_t x, unsigned width) {
    uint64_t r = 0;
    for (unsigned shift = 0; shift < width; shift += 8)
        r = (r << 8) | ((x >> shift) & UINT64_C(255));
    return r;
}
)c";
  text += decompile(rev_whole_w, "rev_whole_w");
  text += decompile(rev_whole_x, "rev_whole_x");
  text += decompile(rev_whole_load, "rev_whole_load");
  text += decompile(rev_whole_w_to_x, "rev_whole_w_to_x");
  text += R"c(
static unsigned external_bit_calls;
uint32_t __hex_clz32(uint64_t x) { (void)x; ++external_bit_calls; return 71; }
uint64_t __hex_clz64(uint64_t x) { (void)x; ++external_bit_calls; return 72; }
uint32_t __hex_rev16_32(uint64_t x) { (void)x; ++external_bit_calls; return 73; }
uint64_t __hex_rev16_64(uint64_t x) { (void)x; ++external_bit_calls; return 74; }
uint64_t __hex_rev32_64(uint64_t x) { (void)x; ++external_bit_calls; return 75; }
static unsigned clz_ref(uint64_t x, unsigned width) {
    unsigned n = 0;
    for (uint64_t mask = UINT64_C(1) << (width - 1); mask && !(x & mask); mask >>= 1) ++n;
    return n;
}
static uint64_t rev_lane_ref(uint64_t x, unsigned width, unsigned index_mask) {
    uint64_t r = 0;
    for (unsigned i = 0; i < width / 8; ++i)
        r |= ((x >> (8 * (i ^ index_mask))) & UINT64_C(255)) << (8 * i);
    return r;
}
)c";
  text += decompile(clz_w, "clz_w");
  text += decompile(clz_x, "clz_x");
  text += decompile(clz_mem, "clz_mem");
  text += decompile(clz_shift, "clz_shift");
  text += decompile(clz_stack, "clz_stack");
  text += decompile(rev16_w, "rev16_w");
  text += decompile(rev16_x, "rev16_x");
  text += decompile(rev16_mem, "rev16_mem");
  text += decompile(rev16_add, "rev16_add");
  text += decompile(rev_lane32_x, "rev_lane32_x");
  text += decompile(rev_lane32_mem, "rev_lane32_mem");
  text += decompile(rev_lane32_add, "rev_lane32_add");
  text += decompile(word_sub, "word_sub");
  text += decompile(word_mul, "word_mul");
  text += decompile(word_neg, "word_neg");
  decompile(neon_add, "neon_add", true);
  text += R"c(
static unsigned external_unary_bit_calls;
uint32_t __hex_cls32(uint64_t x) { (void)x; ++external_unary_bit_calls; return 81; }
uint64_t __hex_cls64(uint64_t x) { (void)x; ++external_unary_bit_calls; return 82; }
uint32_t __hex_rbit32(uint64_t x) { (void)x; ++external_unary_bit_calls; return 83; }
uint64_t __hex_rbit64(uint64_t x) { (void)x; ++external_unary_bit_calls; return 84; }
static unsigned cls_ref(uint64_t x, unsigned width) {
    const uint64_t sign = (x >> (width - 1)) & 1;
    unsigned n = 0;
    while (n + 1 < width && ((x >> (width - 2 - n)) & 1) == sign) ++n;
    return n;
}
static uint64_t rbit_ref(uint64_t x, unsigned width) {
    uint64_t y = 0;
    for (unsigned i = 0; i < width; ++i) y = (y << 1) | ((x >> i) & 1);
    return y;
}
)c";
  text += decompile(cls_w, "cls_w");
  text += decompile(cls_x, "cls_x");
  text += decompile(cls_mem, "cls_mem");
  text += decompile(cls_add, "cls_add");
  text += decompile(rbit_w, "rbit_w");
  text += decompile(rbit_x, "rbit_x");
  text += decompile(rbit_w_or, "rbit_w_or");
  text += decompile(rbit_load_w, "rbit_load_w");
  text += decompile(rbit_load_x, "rbit_load_x");
  text += decompile(fp_const, "fp_const");
  text += decompile(fixed_s32_s, "fixed_s32_s");
  text += decompile(fixed_u32_d, "fixed_u32_d");
  text += decompile(fixed_u64_s, "fixed_u64_s");
  text += decompile(fixed_s64_d, "fixed_s64_d");
  text += decompile(fixed_u32_s, "fixed_u32_s");
  text += decompile(fixed_s32_d, "fixed_s32_d");
  text += decompile(fixed_s64_s, "fixed_s64_s");
  text += decompile(fixed_u64_d, "fixed_u64_d");
  text += decompile(fixed_inverse, "fixed_inverse");
  text += decompile(fixed_inverse_u64, "fixed_inverse_u64");
  text += decompile(fixed_inverse_s64, "fixed_inverse_s64");
  text += lower_fp_register_zero(32u, "fp_register_zero32");
  text += lower_fp_register_zero(64u, "fp_register_zero64");
  text += decompile(bfm_w_nonwrap, "bfm_w_nonwrap");
  text += decompile(bfm_w_wrap, "bfm_w_wrap");
  text += decompile(bfm_w_full, "bfm_w_full");
  text += decompile(bfm_x_nonwrap, "bfm_x_nonwrap");
  text += decompile(bfm_x_wrap, "bfm_x_wrap");
  text += decompile(bfm_x_full, "bfm_x_full");
  text += decompile(umov_w, "umov_w");
  text += decompile(ins_extract, "ins_extract");
  text += decompile(ins_element_extract, "ins_element_extract");
  text += decompile(upper_move, "upper_move");
  text += decompile(smov_x, "smov_x");
  text += decompile(smov_w_to_x, "smov_w_to_x");
  text += smov_q_load_c;
  text += R"c(
static uint64_t known_a_bits, known_b_bits;
double known_a(void);
double known_b(void);
float known_af(void);
float known_bf(void);
)c";
  {
    // Rename the callees of the float variant so both variants link.
    std::string f32 = decompile_known_fp_join(false, "known_float_join");
    for (const char* from : {"known_a()", "known_b()"}) {
      const std::string to = std::string(from).insert(7, "f");
      for (size_t at = f32.find(from); at != std::string::npos; at = f32.find(from, at + 1)) f32.replace(at, 9, to);
    }
    text += decompile_known_fp_join(true, "known_double_join");
    text += f32;
  }
  text += R"c(
static uint64_t ce07_bits;
static uint64_t ce07_seen[2];
static unsigned ce07_count;
double ce07_producer(void) { double d; memcpy(&d, &ce07_bits, 8); return d; }
uint64_t ce07_sink(double a, double b) {
    memcpy(&ce07_seen[0], &a, 8);
    memcpy(&ce07_seen[1], &b, 8);
    ++ce07_count;
    return 0;
}
)c";
  text += decompile_ce07_call_order();
  text += R"c(
double known_a(void) { double d; memcpy(&d, &known_a_bits, 8); return d; }
double known_b(void) { double d; memcpy(&d, &known_b_bits, 8); return d; }
float known_af(void) { float f; uint32_t b = (uint32_t)known_a_bits; memcpy(&f, &b, 4); return f; }
float known_bf(void) { float f; uint32_t b = (uint32_t)known_b_bits; memcpy(&f, &b, 4); return f; }
static uint32_t bits32(float x) { uint32_t b; memcpy(&b, &x, sizeof b); return b; }
static uint64_t bits64(double x) { uint64_t b; memcpy(&b, &x, sizeof b); return b; }
static uint64_t bfm_reference(unsigned width, uint64_t dst, uint64_t src, unsigned r, unsigned s) {
    uint64_t result = 0;
    for (unsigned i = 0; i < width; ++i) {
        const unsigned j = (i + r) % width;
        const int inserted = r <= s ? i <= s - r : i >= width - r && j <= s;
        result |= (((inserted ? src >> j : dst >> i) & 1) << i);
    }
    return result;
}
static int known_fp_join_ok(void) {
    /* Normal values, signed zero and a NaN payload, on both branches. */
    static const uint64_t d[] = {UINT64_C(0x3ff0000000000000), UINT64_C(0x4000000000000000),
                                 UINT64_C(0x8000000000000000), UINT64_C(0x7ff80000000abcde)};
    static const uint32_t s[] = {UINT32_C(0x3f800000), UINT32_C(0x40000000),
                                 UINT32_C(0x80000000), UINT32_C(0x7fc0abcd)};
    for (unsigned i = 0; i < 4; ++i) {
        known_a_bits = d[i];
        known_b_bits = d[3 - i];
        if (bits64(known_double_join(1)) != d[i] || bits64(known_double_join(0)) != d[3 - i]) return 0;
        known_a_bits = s[i];
        known_b_bits = s[3 - i];
        if (bits32(known_float_join(1)) != s[i] || bits32(known_float_join(0)) != s[3 - i]) return 0;
    }
    return 1;
}
int main(void) {
    if (!known_fp_join_ok()) return 1;
    // Exercise signed overflow boundaries, high bits ignored by W-register
    // comparisons, and both truth values of each conditional producer.
    const uint64_t nx[] = {0, 1, 0x7fffffffu, 0x80000000u, 0xffffffffu,
                           UINT64_C(0x100000000), UINT64_C(0x7fffffffffffffff),
                           UINT64_C(0x8000000000000000), UINT64_MAX};
    for (unsigned i = 0; i < 9; ++i) for (unsigned j = 0; j < 9; ++j)
    for (unsigned k = 0; k < 9; ++k) for (unsigned l = 0; l < 9; ++l) {
        uint64_t a = nx[i], b = nx[j], c = nx[k], d = nx[l];
        if (ccmp_and32(a,b,c,d) != ((int32_t)a < (int32_t)b && (int32_t)c > (int32_t)d) ||
            ccmp_or32(a,b,c,d) != ((int32_t)a < (int32_t)b || (int32_t)c > (int32_t)d) ||
            ccmp_and64(a,b,c,d) != ((int64_t)a < (int64_t)b && (int64_t)c > (int64_t)d) ||
            ccmp_both_nz(a,b) != ((uint32_t)a != 0 && (uint32_t)b != 0)) return 1;
    }
    const int32_t signed_values[] = {
        INT32_MIN, INT32_MIN + 1, -21, -20, -19, -10, -9, -4, -3, -2, -1, 0,
        1, 2, 3, 4, 9, 10, 11, 19, 20, 21, INT32_MAX - 1, INT32_MAX
    };
    for (unsigned i = 0; i < sizeof(signed_values) / sizeof(signed_values[0]); ++i) {
        const int32_t x = signed_values[i];
        const uint64_t p = (uint64_t)((int64_t)x * INT64_C(0x66666667));
        const uint64_t unrelated = x < 0 ? UINT64_C(0) : UINT64_C(0x8000000000000000);
        const uint32_t floor_q = (uint32_t)((int64_t)p >> 34);
        const uint32_t carry = (uint32_t)(((uint64_t)floor_q + (p >> 63)) >> 32);
        if ((uint32_t)product_sign_sdiv10(x) != (uint32_t)(x / 10) ||
            (uint32_t)product_sign_smod3(x) != (uint32_t)(x % 3) ||
            (uint32_t)product_sign_lsr(x) != (uint32_t)((p >> 34) + (p >> 63)) ||
            (uint32_t)product_sign_unrelated(x, unrelated) != floor_q + (uint32_t)(unrelated >> 63) ||
            (uint32_t)product_sign_shift2(x) != (uint32_t)x - (uint32_t)(x / 3) * UINT32_C(5) ||
            (uint32_t)product_sign_flags(x) != (uint32_t)(x / 10) + carry) return 1;
    }
    if ((uint32_t)umov_w(UINT64_C(0x89abcdef12345678)) != UINT32_C(0x89abcdef) ||
        (uint32_t)ins_extract(UINT32_C(0xabcd9876)) != UINT32_C(0x9876) ||
        (uint32_t)ins_element_extract(UINT64_C(0x98765432abcdef01)) != UINT32_C(0xabcdef01) ||
        (uint64_t)upper_move(UINT64_C(0xfedcba9876543210)) != UINT64_C(0xfedcba9876543210)) return 1;
    for (uint32_t b = 0u; b < 256u; ++b) {
        const uint64_t x = UINT64_C(0xaabbccdd00112233) | ((uint64_t)b << 24);
        const int64_t expected = b < 128u ? (int64_t)b : (int64_t)b - 256;
        if (smov_x(x) != expected) return 1;
        uint64_t qwords[2] = {x, UINT64_C(0xdeadbeefcafebabe)};
        if ((int64_t)smov_q_load((void *)qwords) != expected) return 1;
        if ((uint64_t)smov_w_to_x(x) != (uint64_t)(uint32_t)expected + UINT64_C(1)) return 1;
    }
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
    for (unsigned i = 0; i < n; ++i) {
        for (unsigned j = 0; j < 128 + n; ++j) {
            uint64_t count = j < 128 ? j : v[j - 128];
            const unsigned cw = count & 31, cx = count & 63;
            const uint32_t w = (uint32_t)v[i];
            uint64_t x = v[i];
            const uint32_t rw = cw ? (w >> cw) | (w << (32 - cw)) : w;
            const uint64_t rx = cx ? (x >> cx) | (x << (64 - cx)) : x;
            assert((uint32_t)ror_w(x, count) == rw);
            assert((uint64_t)ror_x(x, count) == rx);
            assert((uint64_t)ror_load(&x, &count) == rx);
        }
    }
    assert(external_ror_calls == 0);
    assert(__hex_ror32(0, 0) == UINT32_C(0x12345678));
    assert(__hex_ror64(0, 0) == UINT64_C(0x123456789abcdef0));
    assert(external_ror_calls == 2);
    {
        const uint64_t inputs[] = {UINT64_C(0x4000000000000000),
                                   UINT64_C(0x8000000000000000),
                                   UINT64_C(0x7ff80000000abcde)};
        for (unsigned i = 0; i < sizeof(inputs) / sizeof(inputs[0]); ++i) {
            ce07_bits = inputs[i];
            ce07_count = 0;
            ce07_call_order();
            assert(ce07_count == 1);
            assert(ce07_seen[0] == UINT64_C(0x3ff0000000000000));
            assert(ce07_seen[1] == inputs[i]);
        }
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
    {
        uint64_t fmov_inputs[] = {UINT64_C(0x3ff0000000000000),
                                  UINT64_C(0x1234567889abcdef),
                                  UINT64_C(0xfff8123480000000)};
        for (unsigned i = 0; i < sizeof(fmov_inputs) / sizeof(fmov_inputs[0]); ++i) {
            uint64_t got[2] = {UINT64_MAX, UINT64_MAX};
            q_fmov_join((void *)&fmov_inputs[i], (void *)got, 0);
            assert(got[0] == (uint32_t)fmov_inputs[i] && got[1] == 0);
            q_fmov_join((void *)&fmov_inputs[i], (void *)got, 1);
            assert(got[0] == UINT64_C(0x5555555555555555));
            assert(got[1] == UINT64_C(0x5555555555555555));
        }
    }
    uint64_t slots[2] = {UINT64_C(0x0123456789abcdef), 0};
    const uint64_t stored = UINT64_C(0xfedcba9876543210);
    const uint64_t address = (uint64_t)store_return_address(slots, stored);
    assert(address == (uint64_t)(uintptr_t)&slots[1]);
    assert(slots[0] == UINT64_C(0x0123456789abcdef) && slots[1] == stored);
    uint64_t ptr_slots[2] = {UINT64_C(0x0123456789abcdef), 0};
    void *ptr = store_return_pointer(ptr_slots, stored);
    assert(ptr == &ptr_slots[1]);
    assert(ptr_slots[0] == UINT64_C(0x0123456789abcdef) && ptr_slots[1] == stored);
    const uint64_t wneg = UINT64_C(0x00000000ffffffff);
    const uint64_t upper_dirty = UINT64_C(0x0000000100000001);
    uint64_t sink = 0;
    uint64_t access_words[] = {17, 34, 51};
    uint8_t bytes_sp[] = {4, 9, 16};
    assert(preceding(&access_words[1]) == 17);
    uint8_t m8[9] = {UINT8_MAX, [8] = UINT8_C(0x80)};
    uint16_t m16[5] = {UINT16_MAX, [4] = UINT16_C(0x8000)};
    uint32_t m32[3] = {UINT32_MAX, [2] = UINT32_C(0x80000000)};
    assert(mixed8(m8) == INT8_MAX);
    assert(mixed16(m16) == INT16_MAX);
    assert(mixed32(m32) == INT32_MAX);
    m32[0] = 0;
    m32[2] = UINT32_MAX;
    assert((uint64_t)mixed32(m32) == UINT64_MAX);
    assert(scaled_sxtw(&access_words[1], wneg, &sink) == 17 && sink == wneg);
    assert(scaled_uxtw(&access_words[1], upper_dirty, &sink) == 51 && sink == upper_dirty);
    assert(scaled_lslx(&access_words[1], 1, &sink) == 51 && sink == 1);
    assert(byte_sxtw(&bytes_sp[1], wneg, &sink) == 4 && sink == wneg);
    assert(byte_uxtw(&bytes_sp[1], upper_dirty, &sink) == 16 && sink == upper_dirty);
    const uint64_t low_store_values[] = {0, 1, UINT64_C(0x8000000000000000), UINT64_MAX};
    for (unsigned i = 0; i < sizeof(low_store_values) / sizeof(low_store_values[0]); ++i) {
        uint64_t low_slots[2] = {UINT64_C(0x0123456789abcdef), 0};
        assert(store_return_low_address(low_slots, low_store_values[i]) ==
               (uint32_t)(uintptr_t)&low_slots[1]);
        assert(low_slots[0] == UINT64_C(0x0123456789abcdef) &&
               low_slots[1] == low_store_values[i]);
    }
    const uint64_t sample = UINT64_C(0x0102030405060708);
    assert((uint64_t)rev_whole_x(sample) == UINT64_C(0x0807060504030201));
    assert((uint32_t)rev_whole_w(sample) == UINT32_C(0x08070605));
    for (unsigned i = 0; i < 64u; ++i) {
        uint64_t probes[] = {0, UINT64_C(1) << i, sample, UINT64_MAX};
        for (unsigned j = 0; j < sizeof(probes) / sizeof(probes[0]); ++j) {
            const uint64_t x = probes[j];
            assert((uint32_t)rev_whole_w(x) == rev_whole_ref(x, 32));
            assert((uint64_t)rev_whole_x(x) == rev_whole_ref(x, 64));
            assert((uint64_t)rev_whole_load(&probes[j]) == rev_whole_ref(x, 64));
            assert(probes[j] == x);
            assert((uint64_t)rev_whole_w_to_x(x, UINT64_C(1) << 32) ==
                   rev_whole_ref(x, 32) + (UINT64_C(1) << 32));
        }
    }
    assert(rev_whole_external_calls == 0);
    assert(__hex_rev32(0) == 71 && __hex_rev64(0) == 72);
    assert(rev_whole_external_calls == 2);
    for (unsigned i = 0; i < 64u; ++i) {
        const uint64_t bit = UINT64_C(1) << i;
        uint64_t probes[] = {0, bit - 1, bit, bit + 1, UINT64_MAX, UINT64_C(0x0102030405060708)};
        for (unsigned j = 0; j < sizeof(probes) / sizeof(probes[0]); ++j) {
            const uint64_t x = probes[j];
            assert(clz_w(x) == clz_ref((uint32_t)x, 32));
            assert((uint64_t)clz_x(x) == clz_ref(x, 64));
            assert((uint64_t)clz_mem(&probes[j]) == clz_ref(x, 64));
            assert((uint64_t)clz_shift(x) == ((uint64_t)clz_ref(x, 64) << 40));
            assert((uint32_t)rev16_w(x) == rev_lane_ref(x, 32, 1));
            assert((uint64_t)rev16_x(x) == rev_lane_ref(x, 64, 1));
            assert((uint64_t)rev16_mem(&probes[j]) == rev_lane_ref(x, 64, 1));
            assert((uint64_t)rev16_add(x, 1) == rev_lane_ref(x + 1, 64, 1));
            assert((uint64_t)rev_lane32_x(x) == rev_lane_ref(x, 64, 3));
            assert((uint64_t)rev_lane32_mem(&probes[j]) == rev_lane_ref(x, 64, 3));
            assert((uint64_t)rev_lane32_add(x, 1) == rev_lane_ref(x + 1, 64, 3));
            assert(probes[j] == x);
        }
    }
    const uint64_t sign64 = UINT64_C(0x8000000000000000);
    assert((uint64_t)clz_stack(0, sign64, 1, sign64) == sign64 + 64u);
    assert((uint64_t)clz_stack(0, sign64, 0, sign64) == sign64);
    for (unsigned acc = 0; acc < n; ++acc) for (unsigned i = 0; i < n; ++i) {
        const uint64_t x = v[i];
        assert((uint64_t)word_neg(v[acc], x) == v[acc] + (uint32_t)(0u - (uint32_t)x));
        for (unsigned j = 0; j < n; ++j) {
            const uint64_t y = v[j];
            assert((uint64_t)word_sub(v[acc], x, y) == v[acc] + (uint32_t)((uint32_t)x - (uint32_t)y));
            assert((uint64_t)word_mul(v[acc], x, y) == v[acc] + (uint32_t)((uint32_t)x * (uint32_t)y));
        }
    }
    assert(external_bit_calls == 0);
    assert(__hex_clz32(0) == 71 && __hex_clz64(0) == 72);
    assert(__hex_rev16_32(0) == 73 && __hex_rev16_64(0) == 74 && __hex_rev32_64(0) == 75);
    assert(external_bit_calls == 5);
    for (unsigned i = 0; i < 64u; ++i) {
        const uint64_t bit = UINT64_C(1) << i;
        uint64_t probes[] = {0, UINT64_MAX, bit, ~bit, bit - 1, ~(bit - 1), UINT64_C(0x0123456789abcdef)};
        for (unsigned j = 0; j < sizeof(probes) / sizeof(probes[0]); ++j) {
            const uint64_t x = probes[j];
            uint32_t w = (uint32_t)x;
            uint64_t high = UINT64_C(0x1234567800000000);
            assert(cls_w(x) == cls_ref(w, 32));
            assert((uint64_t)cls_x(x) == cls_ref(x, 64));
            assert((uint64_t)cls_mem(&probes[j]) == cls_ref(x, 64));
            assert((uint64_t)cls_add(x, 1) == cls_ref(x + 1, 64));
            assert((uint32_t)rbit_w(x) == rbit_ref(w, 32));
            assert((uint64_t)rbit_x(x) == rbit_ref(x, 64));
            assert((uint64_t)rbit_w_or(x, high) == (high | rbit_ref(w, 32)));
            assert((uint32_t)rbit_load_w(&w) == rbit_ref((uint32_t)x, 32));
            assert((uint64_t)rbit_load_x(&probes[j]) == rbit_ref(x, 64));
            assert(probes[j] == x && w == (uint32_t)x);
        }
    }
    assert(external_unary_bit_calls == 0);
    assert(__hex_cls32(0) == 81 && __hex_cls64(0) == 82);
    assert(__hex_rbit32(0) == 83 && __hex_rbit64(0) == 84);
    assert(external_unary_bit_calls == 4);
    const double f = fp_const(1.0);
    uint64_t bits;
    memcpy(&bits, &f, sizeof(bits));
    assert(bits == UINT64_C(0x3fb999999999999a));
    const uint64_t fx[] = {
        0, 1, 3, 0x7fffff, 0x800001, 0xffffff, 0x1000000, 0x1000001, 0x1000003,
        0x7fffffff, 0x80000000, 0x80000001, 0xffffffff, 0x100000000,
        0x1fffffffffffffull, 0x20000000000000ull, 0x20000000000001ull, 0x20000000000003ull,
        0x7fffffffffffffffull, 0x8000000000000000ull, 0x8000000000000001ull, UINT64_MAX,
    };
    for (unsigned i = 0; i < sizeof(fx) / sizeof(fx[0]); ++i) {
        const uint64_t u64 = fx[i];
        const int64_t s64 = (int64_t)u64;
        const uint32_t u32 = (uint32_t)u64;
        const int32_t s32 = (int32_t)u32;
        assert(bits32(fixed_s32_s(s32)) == bits32((float)s32 * 0x1p-1f));
        assert(bits64(fixed_u32_d(u32)) == bits64((double)u32 * 0x1p-32));
        assert(bits32(fixed_u64_s(u64)) == bits32((float)u64 * 0x1p-64f));
        assert(bits64(fixed_s64_d(s64)) == bits64((double)s64 * 0x1p-63));
        assert(bits32(fixed_u32_s(u32)) == bits32((float)u32 * 0x1p-31f));
        assert(bits64(fixed_s32_d(s32)) == bits64((double)s32 * 0x1p-32));
        assert(bits32(fixed_s64_s(s64)) == bits32((float)s64 * 0x1p-64f));
        assert(bits64(fixed_u64_d(u64)) == bits64((double)u64 * 0x1p-1));
    }
    assert(bits32(fixed_s32_s(INT32_MIN)) == UINT32_C(0xce800000));  // -2^30
    assert(bits32(fixed_u64_s(UINT64_MAX)) == UINT32_C(0x3f800000)); // nearest 1
    assert(bits64(fixed_s64_d(INT64_MIN)) == UINT64_C(0xbff0000000000000)); // -1
    assert(bits64(fixed_s32_d(0)) == 0);
    if ((int32_t)fixed_inverse(1.25f) != 320 ||
        (int32_t)fixed_inverse(-1.251f) != -320 ||
        (int32_t)fixed_inverse(__builtin_inff()) != INT32_MAX ||
        (int32_t)fixed_inverse(-__builtin_inff()) != INT32_MIN ||
        (int32_t)fixed_inverse(__builtin_nanf("")) != 0 ||
        (uint64_t)fixed_inverse_u64(0.5) != UINT64_C(2147483648) ||
        (uint64_t)fixed_inverse_u64(-1.0) != 0 ||
        (uint64_t)fixed_inverse_u64(0x1p32) != UINT64_MAX ||
        (int64_t)fixed_inverse_s64(0.25) != INT64_C(4611686018427387904) ||
        (int64_t)fixed_inverse_s64(-0.5) != INT64_MIN ||
        (int64_t)fixed_inverse_s64(0.5) != INT64_MAX) return 1;
    const uint32_t w[] = {0, UINT32_C(0x80000000), 1, UINT32_C(0x7f800000),
                          UINT32_C(0x7fc00042), UINT32_C(0x7f800001)};
    const uint64_t x[] = {0, UINT64_C(0x8000000000000000), 1, UINT64_C(0x7ff0000000000000),
                          UINT64_C(0x7ff8000000000042), UINT64_C(0x7ff0000000000001)};
    for (unsigned i = 0; i < sizeof(w) / sizeof(w[0]); ++i) {
        float f;
        double d;
        memcpy(&f, &w[i], sizeof(f));
        memcpy(&d, &x[i], sizeof(d));
        assert(fp_register_zero32(f) == (w[i] == 0));
        assert(fp_register_zero64(d) == (x[i] == 0));
    }
    for (unsigned i = 0; i < n; ++i) for (unsigned j = 0; j < n; ++j) {
        const uint64_t d = v[i], s = v[j];
        assert(bfm_w_nonwrap(d, s) == bfm_reference(32, d, s, 9, 14));
        assert(bfm_w_wrap(d, s) == bfm_reference(32, d, s, 29, 2));
        assert(bfm_w_full(d, s) == (uint32_t)s);
        assert((uint64_t)bfm_x_nonwrap(d, s) == bfm_reference(64, d, s, 9, 14));
        assert((uint64_t)bfm_x_wrap(d, s) == bfm_reference(64, d, s, 57, 7));
        assert((uint64_t)bfm_x_full(d, s) == s);
    }
    assert(external_bfm_calls == 0);
    assert(__hex_bfm32(0, 0, 0, 0) == UINT32_C(0x11223344));
    assert(__hex_bfm64(0, 0, 0, 0) == UINT64_C(0x5566778899aabbcc));
    assert(external_bfm_calls == 2);
    return 0;
}
)c";
  // Run from the repository, which is executable even on hosts with noexec /tmp.
  char dir[] = "./.hex-ir-semantics-XXXXXX";
  if (!mkdtemp(dir)) {
    std::perror("cannot create native semantics test workspace");
    return 1;
  }
  const std::string source = std::string(dir) + "/run.c";
  const std::string binary = std::string(dir) + "/run";
  {
    std::ofstream file(source);
    file << text;
    file.close();
    if (!file) {
      std::fprintf(stderr, "Cannot write generated C fixture: %s\n", source.c_str());
      return 1;
    }
  }
  char cc[] = "cc", std[] = "-std=gnu11", opt[] = "-O2", san[] = "-fsanitize=undefined",
       fatal[] = "-fno-sanitize-recover=undefined", strict[] = "-Werror=int-conversion",
       strict_ptr[] = "-Werror=pointer-to-int-cast",
       strict_decl[] = "-Werror=implicit-function-declaration", out[] = "-o";
  char* compile[] = {cc, std, opt, san, fatal, strict, strict_ptr, strict_decl, out, const_cast<char*>(binary.c_str()),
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

  // Direct call with a proven float parameter (site->has_proto) must not
  // promote float -> double at the call site when compiled in a separate TU at -O0.
  {
    const uint32_t call_twice_words[] = {
        0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
        0x910003fdu,  // mov x29, sp
        0x1e204000u,  // fmov s0, s0 (establish 32-bit float parameter type)
        0x940003fdu,  // bl 0x2000 (from base 0x1000 + 12)
        0xa8c17bfdu,  // ldp x29, x30, [sp], #16
        0xd65f03c0u,  // ret
    };
    hex::abi::TypeDesc arg_desc{};
    arg_desc.type_name = "float";
    arg_desc.abi_class_hint = "float";
    arg_desc.bits = 32u;
    arg_desc.bytes = 4u;
    hex::abi::CallPrototype twice_proto{};
    twice_proto.args = &arg_desc;
    twice_proto.arg_count = 1u;
    twice_proto.has_args = true;
    twice_proto.fixed_param_count = 1;
    twice_proto.has_return = true;
    twice_proto.ret.type_name = "float";
    twice_proto.ret.abi_class_hint = "float";
    twice_proto.ret.bits = 32u;
    twice_proto.ret.bytes = 4u;
    twice_proto.ret.returns_value = true;
    SsaCallProtoLookup protos{};
    protos.user = &twice_proto;
    protos.resolve = [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* out) -> bool {
      *out = *static_cast<const hex::abi::CallPrototype*>(user);
      return true;
    };
    hex::decompiler::UserDecompileContext uctx{};
    uctx.reset();
    if (uctx.set_func("call_twice", 10u, "float", 5u) != HEX_OK) {
      std::fputs("call_twice: could not set return type\n", stderr);
      return 1;
    }
    hex::Arena sa, oa;
    sa.init_fixed(scratch, sizeof(scratch));
    oa.init_fixed(output, sizeof(output));
    IrV2Inputs in{};
    in.words = call_twice_words;
    in.word_count = sizeof(call_twice_words) / sizeof(call_twice_words[0]);
    in.base_addr = 0x1000;
    in.name = "call_twice";
    in.name_len = 10u;
    in.emit_stdint_header = true;
    in.protos = &protos;
    in.user_ctx = &uctx;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x2000ULL) {
        *out_len = 5u;
        return "twice";
      }
      return nullptr;
    };
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
    if (status != HEX_OK || !res.text || !res.text_len) {
      std::fprintf(stderr, "call_twice decompile failed: status=%d\n", status);
      return 1;
    }

    char fdir[] = "./.hex-ir-f32call-XXXXXX";
    if (!mkdtemp(fdir)) {
      std::perror("cannot create f32 call test workspace");
      return 1;
    }
    const std::string caller_c = std::string(fdir) + "/caller.c";
    const std::string callee_c = std::string(fdir) + "/callee.c";
    const std::string fbin = std::string(fdir) + "/run";
    {
      std::ofstream f(caller_c);
      f << "extern float twice(float);\n" << std::string(res.text, res.text_len)
        << "\n#include <assert.h>\n"
        << "int main(void) {\n"
        << "  assert(call_twice(3.5f) == 7.0f);\n"
        << "  assert(call_twice(-1.25f) == -2.5f);\n"
        << "  return 0;\n"
        << "}\n";
    }
    {
      std::ofstream f(callee_c);
      f << "float twice(float x) { return x * 2.0f; }\n";
    }
    char opt0[] = "-O0";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* fcompile[] = {cc, std, opt0, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                        const_cast<char*>(fbin.c_str()), const_cast<char*>(caller_c.c_str()),
                        const_cast<char*>(callee_c.c_str()), nullptr};
    char* frun[] = {const_cast<char*>(fbin.c_str()), nullptr};
    if (!launch(cc, fcompile) || !launch(frun[0], frun)) {
      std::fprintf(stderr, "Float-param direct call failed at -O0 (see %s)\n", caller_c.c_str());
      return 1;
    }
    unlink(caller_c.c_str());
    unlink(callee_c.c_str());
    unlink(fbin.c_str());
    rmdir(fdir);
  }

  // Known-prototype __int128 direct call must preserve typed call so upper 64 bits
  // of the 128-bit return are not truncated by an implicit int return.
  {
    static const uint32_t call_i128_words[] = {
        0xA9BF7BFDu,  // stp x29,x30,[sp,#-16]!
        0xD2800540u,  // mov x0, #42
        0xD28000E1u,  // mov x1, #7
        0x940003FDu,  // bl 0x2000 (from base 0x1000 + 12)
        0xCA010000u,  // eor x0, x0, x1
        0xA8C17BFDu,  // ldp x29,x30,[sp],#16
        0xD65F03C0u,  // ret
    };
    hex::abi::TypeDesc arg_desc{};
    arg_desc.type_name = "unsigned __int128";
    arg_desc.bits = 128u;
    arg_desc.bytes = 16u;
    arg_desc.is_signed = hex::abi::TriBool::FALSE_VAL;
    hex::abi::CallPrototype i128_proto{};
    i128_proto.args = &arg_desc;
    i128_proto.arg_count = 1u;
    i128_proto.has_args = true;
    i128_proto.fixed_param_count = -1;
    i128_proto.has_return = true;
    i128_proto.ret.type_name = "unsigned __int128";
    i128_proto.ret.bits = 128u;
    i128_proto.ret.bytes = 16u;
    i128_proto.ret.is_signed = hex::abi::TriBool::FALSE_VAL;
    i128_proto.ret.returns_value = true;
    SsaCallProtoLookup protos{};
    protos.user = &i128_proto;
    protos.resolve = [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* out) -> bool {
      *out = *static_cast<const hex::abi::CallPrototype*>(user);
      return true;
    };
    hex::Arena sa, oa;
    sa.init_fixed(scratch, sizeof(scratch));
    oa.init_fixed(output, sizeof(output));
    IrV2Inputs in{};
    in.words = call_i128_words;
    in.word_count = sizeof(call_i128_words) / sizeof(call_i128_words[0]);
    in.base_addr = 0x1000;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.name = "call_i128_hi";
    in.name_len = 12u;
    in.emit_stdint_header = true;
    in.protos = &protos;
    in.user_ctx = nullptr;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x2000ULL) {
        *out_len = 9u;
        return "transform";
      }
      return nullptr;
    };
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
    if (status != HEX_OK || !res.text || !res.text_len) {
      std::fprintf(stderr, "call_i128_hi decompile failed: status=%d stage=%d loss=0x%llx text=%.*s\n",
                   status, static_cast<int>(res.failed_stage),
                   static_cast<unsigned long long>(res.loss_flags),
                   static_cast<int>(res.text_len), res.text ? res.text : "");
      return 1;
    }
    char idir[] = "./.hex-ir-i128call-XXXXXX";
    if (!mkdtemp(idir)) {
      std::perror("cannot create i128 call test workspace");
      return 1;
    }
    const std::string caller_c = std::string(idir) + "/caller.c";
    const std::string callee_c = std::string(idir) + "/callee.c";
    const std::string ibin = std::string(idir) + "/run";
    {
      std::ofstream f(caller_c);
      f << "extern unsigned __int128 transform(unsigned __int128);\n" << std::string(res.text, res.text_len)
        << "\n#include <assert.h>\n"
        << "int main(void) {\n"
        << "  assert(call_i128_hi() == 37ULL);\n"
        << "  return 0;\n"
        << "}\n";
    }
    {
      std::ofstream f(callee_c);
      f << "#include <stdint.h>\n"
        << "unsigned __int128 transform(unsigned __int128 v) {\n"
        << "  uint64_t lo = (uint64_t)v;\n"
        << "  uint64_t hi = (uint64_t)(v >> 64);\n"
        << "  return ((unsigned __int128)(hi + 1ULL) << 64) | (lo + 3ULL);\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* icompile[] = {cc, std, opt0, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                        const_cast<char*>(ibin.c_str()), const_cast<char*>(caller_c.c_str()),
                        const_cast<char*>(callee_c.c_str()), nullptr};
    char* irun[] = {const_cast<char*>(ibin.c_str()), nullptr};
    if (!launch(cc, icompile) || !launch(irun[0], irun)) {
      std::fprintf(stderr, "128-bit direct call failed at -O0 (see %s)\n", caller_c.c_str());
      return 1;
    }
    unlink(caller_c.c_str());
    unlink(callee_c.c_str());
    unlink(ibin.c_str());
    rmdir(idir);
  }

  // (a) Known variadic call `float var_f32(float fixed, int32_t tag, ...)` with
  // an anonymous argument must emit a variadic prototype so the fixed `float`
  // is not default-promoted to `double` at -O0.
  {
    static const uint32_t call_var_f32_words[] = {
        0xA9BF7BFDu,  // stp x29,x30,[sp,#-16]!
        0x1E204000u,  // fmov s0, s0 (establish 32-bit float parameter type)
        0x528000A0u,  // mov w0, #5
        0xD2800141u,  // mov x1, #10
        0x940003FCu,  // bl 0x2000 (from base 0x1000 + 16)
        0xA8C17BFDu,  // ldp x29,x30,[sp],#16
        0xD65F03C0u,  // ret
    };
    hex::abi::TypeDesc arg_descs[3]{};
    arg_descs[0].type_name = "float";
    arg_descs[0].bits = 32u;
    arg_descs[0].bytes = 4u;
    arg_descs[0].abi_class_hint = "float";
    arg_descs[1].type_name = "int32_t";
    arg_descs[1].bits = 32u;
    arg_descs[1].bytes = 4u;
    arg_descs[1].is_signed = hex::abi::TriBool::TRUE_VAL;
    hex::abi::CallPrototype var_proto{};
    var_proto.args = arg_descs;
    var_proto.arg_count = 2u;
    var_proto.has_args = true;
    var_proto.variadic = true;
    var_proto.fixed_param_count = 2;
    var_proto.has_return = true;
    var_proto.ret.type_name = "float";
    var_proto.ret.bits = 32u;
    var_proto.ret.bytes = 4u;
    var_proto.ret.abi_class_hint = "float";
    var_proto.ret.returns_value = true;
    SsaCallProtoLookup protos{};
    protos.user = &var_proto;
    protos.resolve = [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* out) -> bool {
      *out = *static_cast<const hex::abi::CallPrototype*>(user);
      return true;
    };
    hex::Arena sa, oa;
    sa.init_fixed(scratch, sizeof(scratch));
    oa.init_fixed(output, sizeof(output));
    IrV2Inputs in{};
    in.words = call_var_f32_words;
    in.word_count = sizeof(call_var_f32_words) / sizeof(call_var_f32_words[0]);
    in.base_addr = 0x1000;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    hex::decompiler::UserDecompileContext uctx{};
    uctx.reset();
    if (uctx.set_func("call_var_f32", 12u, "float", 5u) != HEX_OK) return 1;
    in.name = "call_var_f32";
    in.name_len = 12u;
    in.emit_stdint_header = true;
    in.protos = &protos;
    in.user_ctx = &uctx;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x2000ULL) {
        *out_len = 7u;
        return "var_f32";
      }
      return nullptr;
    };
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
    if (status != HEX_OK || !res.text || !res.text_len) {
      std::fprintf(stderr, "call_var_f32 decompile failed: status=%d\n", status);
      return 1;
    }
    const std::string emitted(res.text, res.text_len);
    // A bitwise expression may be unsigned even though the callee's
    // fixed tag parameter is signed; the canonical declaration stays int32_t.
    if (emitted.find("extern float var_f32(float, int32_t, ...);") == std::string::npos) {
      std::fprintf(stderr, "call_var_f32 canonical fixed parameter mismatch\n");
      return 1;
    }
    // D0 is not a valid float argument expression without a proven S0 view.
    // A numeric cast from double would be wrong; refuse this lowering.
    uint32_t mismatched_words[sizeof(call_var_f32_words) / sizeof(call_var_f32_words[0])];
    for (uint32_t i = 0; i < in.word_count; ++i) mismatched_words[i] = call_var_f32_words[i];
    mismatched_words[1] = 0x1E604000u; // fmov d0,d0
    sa.reset(); oa.reset();
    IrV2Inputs mismatched = in;
    mismatched.words = mismatched_words;
    IrV2Result bad{};
    if (decompile_arm64_ir_v2(oa, sa, mismatched, &bad) != HEX_ERR_UNSUPPORTED) {
      std::fprintf(stderr, "mismatched fixed FP view was not rejected\n");
      return 1;
    }
    // Unsigned narrow loads also zero-extend into the fixed int register.
    for (uint32_t load : {0x39400040u, 0x79400040u}) { // ldrb/ldrh w0,[x2]
      uint32_t load_words[sizeof(call_var_f32_words) / sizeof(call_var_f32_words[0])];
      for (uint32_t i = 0; i < in.word_count; ++i) load_words[i] = call_var_f32_words[i];
      load_words[2] = load;
      sa.reset(); oa.reset();
      IrV2Inputs narrow = in;
      narrow.words = load_words;
      IrV2Result loaded{};
      if (decompile_arm64_ir_v2(oa, sa, narrow, &loaded) != HEX_OK || !loaded.text ||
          std::string(loaded.text, loaded.text_len).find("extern float var_f32(float, int32_t, ...);") == std::string::npos) {
        std::fprintf(stderr, "unsigned narrow-load fixed argument was not preserved\n");
        return 1;
      }
    }
    // MOV W0,#5 is an actual zero-extending architectural write, so the
    // same instruction sequence also supplies a fixed uint64_t parameter.
    arg_descs[1].type_name = "uint64_t";
    arg_descs[1].bits = 64u;
    arg_descs[1].bytes = 8u;
    arg_descs[1].is_signed = hex::abi::TriBool::FALSE_VAL;
    sa.reset(); oa.reset();
    IrV2Result wide_tag{};
    if (decompile_arm64_ir_v2(oa, sa, in, &wide_tag) != HEX_OK || !wide_tag.text ||
        std::string(wide_tag.text, wide_tag.text_len).find("extern float var_f32(float, uint64_t, ...);") == std::string::npos) {
      std::fprintf(stderr, "proven W-to-X fixed argument was not preserved\n");
      return 1;
    }
    uint32_t zext_words[sizeof(call_var_f32_words) / sizeof(call_var_f32_words[0])];
    for (uint32_t i = 0; i < in.word_count; ++i) zext_words[i] = call_var_f32_words[i];
    zext_words[2] = 0x53001C40u; // uxtb w0,w2
    sa.reset(); oa.reset();
    IrV2Inputs zext_in = in;
    zext_in.words = zext_words;
    IrV2Result zext{};
    if (decompile_arm64_ir_v2(oa, sa, zext_in, &zext) != HEX_OK || !zext.text ||
        std::string(zext.text, zext.text_len).find("extern float var_f32(float, uint64_t, ...);") == std::string::npos) {
      std::fprintf(stderr, "proven narrow OP_ZEXT W-to-X fixed argument was not preserved\n");
      return 1;
    }
    arg_descs[1].type_name = "uint32_t";
    arg_descs[1].bits = 32u;
    arg_descs[1].bytes = 4u;
    for (uint32_t ext : {0x53001C40u, 0x53003C40u}) { // uxtb/uxth w0,w2
      zext_words[2] = ext;
      sa.reset(); oa.reset();
      IrV2Result narrow_tag{};
      if (decompile_arm64_ir_v2(oa, sa, zext_in, &narrow_tag) != HEX_OK || !narrow_tag.text ||
          std::string(narrow_tag.text, narrow_tag.text_len).find("extern float var_f32(float, uint32_t, ...);") == std::string::npos) {
        std::fprintf(stderr, "narrow OP_ZEXT fixed uint32_t declaration was not preserved\n");
        return 1;
      }
    }
    if (emitted.find("extern float var_f32(float, ") == std::string::npos ||
        emitted.find(", ...);") == std::string::npos) {
      std::string flat = emitted;
      for (char& ch : flat) if (ch == '\n') ch = ' ';
      std::fprintf(stderr, "call_var_f32 missing variadic prototype: %s\n", flat.c_str());
      return 1;
    }
    char vdir[] = "./.hex-ir-varf32-XXXXXX";
    if (!mkdtemp(vdir)) return 1;
    const std::string caller_c = std::string(vdir) + "/caller.c";
    const std::string callee_c = std::string(vdir) + "/callee.c";
    const std::string vbin = std::string(vdir) + "/run";
    {
      std::ofstream f(caller_c);
      f << emitted
        << "\n#include <assert.h>\n"
        << "int main(void) {\n"
        << "  assert(call_var_f32(3.5f) == 22.0f);\n"
        << "  assert(call_var_f32(-1.25f) == 12.5f);\n"
        << "  return 0;\n"
        << "}\n";
    }
    {
      std::ofstream f(callee_c);
      f << "#include <stdarg.h>\n#include <stdint.h>\n"
        << "float var_f32(float fixed, int32_t tag, ...) {\n"
        << "  va_list ap;\n"
        << "  va_start(ap, tag);\n"
        << "  int extra = va_arg(ap, int);\n"
        << "  va_end(ap);\n"
        << "  return fixed * 2.0f + (float)tag + (float)extra;\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* vcompile[] = {cc, std, opt0, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                        const_cast<char*>(vbin.c_str()), const_cast<char*>(caller_c.c_str()),
                        const_cast<char*>(callee_c.c_str()), nullptr};
    char* vrun[] = {const_cast<char*>(vbin.c_str()), nullptr};
    if (!launch(cc, vcompile) || !launch(vrun[0], vrun)) {
      std::fprintf(stderr, "Variadic fixed-float call failed at -O0 (see %s)\n", caller_c.c_str());
      return 1;
    }
    // Unlike an inferred register-only tail, an explicitly classified
    // anonymous uint64_t has a known C type even for a small literal.
    arg_descs[1].type_name = "int32_t";
    arg_descs[1].bits = 32u;
    arg_descs[1].bytes = 4u;
    arg_descs[1].is_signed = hex::abi::TriBool::TRUE_VAL;
    arg_descs[2].type_name = "uint64_t";
    arg_descs[2].bits = 64u;
    arg_descs[2].bytes = 8u;
    arg_descs[2].is_signed = hex::abi::TriBool::FALSE_VAL;
    arg_descs[2].variadic_param = true;
    var_proto.arg_count = 3u;
    sa.reset(); oa.reset();
    IrV2Result typed_tail{};
    if (decompile_arm64_ir_v2(oa, sa, in, &typed_tail) != HEX_OK || !typed_tail.text) return 1;
    const std::string typed_text(typed_tail.text, typed_tail.text_len);
    if (typed_text.find("(uint64_t)10") == std::string::npos) {
      std::fprintf(stderr, "explicit anonymous uint64_t literal lost its type:\n%s\n", typed_text.c_str());
      return 1;
    }
    {
      std::ofstream f(caller_c);
      f << typed_text << "\n#include <assert.h>\nint main(void) { assert(call_var_f32(3.5f) == 22.0f); return 0; }\n";
    }
    {
      std::ofstream f(callee_c);
      f << "#include <stdarg.h>\n#include <stdint.h>\n"
        << "float var_f32(float fixed, int32_t tag, ...) { va_list ap; va_start(ap, tag); "
        << "uint64_t extra = va_arg(ap, uint64_t); va_end(ap); return fixed * 2.0f + (float)tag + (float)extra; }\n";
    }
    if (!launch(cc, vcompile) || !launch(vrun[0], vrun)) return 1;
    unlink(caller_c.c_str());
    unlink(callee_c.c_str());
    unlink(vbin.c_str());
    rmdir(vdir);
  }

  // (b1) Zero-argument function returning unsigned __int128 must preserve upper 64 bits.
  {
    static const uint32_t call_zero_i128_words[] = {
        0xA9BF7BFDu,  // stp x29,x30,[sp,#-16]!
        0x940003FFu,  // bl 0x2000 (from base 0x1000 + 4)
        0xCA010000u,  // eor x0, x0, x1
        0xA8C17BFDu,  // ldp x29,x30,[sp],#16
        0xD65F03C0u,  // ret
    };
    hex::abi::CallPrototype zero_proto{};
    zero_proto.args = nullptr;
    zero_proto.arg_count = 0u;
    zero_proto.has_args = true;
    zero_proto.fixed_param_count = -1;
    zero_proto.has_return = true;
    zero_proto.ret.type_name = "unsigned __int128";
    zero_proto.ret.bits = 128u;
    zero_proto.ret.bytes = 16u;
    zero_proto.ret.is_signed = hex::abi::TriBool::FALSE_VAL;
    zero_proto.ret.returns_value = true;
    SsaCallProtoLookup protos{};
    protos.user = &zero_proto;
    protos.resolve = [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* out) -> bool {
      *out = *static_cast<const hex::abi::CallPrototype*>(user);
      return true;
    };
    hex::Arena sa, oa;
    sa.init_fixed(scratch, sizeof(scratch));
    oa.init_fixed(output, sizeof(output));
    IrV2Inputs in{};
    in.words = call_zero_i128_words;
    in.word_count = sizeof(call_zero_i128_words) / sizeof(call_zero_i128_words[0]);
    in.base_addr = 0x1000;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    in.name = "call_zero_i128";
    in.name_len = 14u;
    in.emit_stdint_header = true;
    in.protos = &protos;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x2000ULL) {
        *out_len = 13u;
        return "get_random128";
      }
      return nullptr;
    };
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
    if (status != HEX_OK || !res.text || !res.text_len) {
      std::fprintf(stderr, "call_zero_i128 decompile failed: status=%d\n", status);
      return 1;
    }
    char zdir[] = "./.hex-ir-zero128-XXXXXX";
    if (!mkdtemp(zdir)) return 1;
    const std::string caller_c = std::string(zdir) + "/caller.c";
    const std::string callee_c = std::string(zdir) + "/callee.c";
    const std::string zbin = std::string(zdir) + "/run";
    {
      std::ofstream f(caller_c);
      f << std::string(res.text, res.text_len)
        << "\n#include <assert.h>\n"
        << "int main(void) {\n"
        << "  assert(call_zero_i128() == (0x1234ULL ^ 0x5678ULL));\n"
        << "  return 0;\n"
        << "}\n";
    }
    {
      std::ofstream f(callee_c);
      f << "#include <stdint.h>\n"
        << "unsigned __int128 get_random128(void) {\n"
        << "  return ((unsigned __int128)0x1234ULL << 64) | 0x5678ULL;\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* zcompile[] = {cc, std, opt0, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                        const_cast<char*>(zbin.c_str()), const_cast<char*>(caller_c.c_str()),
                        const_cast<char*>(callee_c.c_str()), nullptr};
    char* zrun[] = {const_cast<char*>(zbin.c_str()), nullptr};
    if (!launch(cc, zcompile) || !launch(zrun[0], zrun)) {
      std::fprintf(stderr, "Zero-arg 128-bit return call failed at -O0 (see %s)\n", caller_c.c_str());
      return 1;
    }
    unlink(caller_c.c_str());
    unlink(callee_c.c_str());
    unlink(zbin.c_str());
    rmdir(zdir);
  }

  // (b2) Variadic `double measure(unsigned __int128 seed, ...)` called with
  // both 0 anonymous args and 1 anonymous arg in the same function must share
  // one canonical variadic prototype and preserve both 128-bit input and FP return.
  {
    static const uint32_t call_var_i128_mix_words[] = {
        0xA9BF7BFDu,  // stp x29, x30, [sp, #-16]!
        0xB40000A0u,  // cbz x0, .L1
        0xD2800140u,  // mov x0, #10
        0xD2800041u,  // mov x1, #2
        0x940003FCu,  // bl 0x2000 (0 anonymous args)
        0x14000005u,  // b .Lend
        0xD2800280u,  // .L1: mov x0, #20
        0xD2800061u,  // mov x1, #3
        0xD28000A2u,  // mov x2, #5
        0x940003F7u,  // bl 0x2000 (1 anonymous arg)
        0xA8C17BFDu,  // .Lend: ldp x29, x30, [sp], #16
        0xD65F03C0u,  // ret
    };
    hex::abi::TypeDesc seed_desc{};
    seed_desc.type_name = "unsigned __int128";
    seed_desc.bits = 128u;
    seed_desc.bytes = 16u;
    seed_desc.is_signed = hex::abi::TriBool::FALSE_VAL;
    hex::abi::CallPrototype mix_proto{};
    mix_proto.args = &seed_desc;
    mix_proto.arg_count = 1u;
    mix_proto.has_args = true;
    mix_proto.variadic = true;
    mix_proto.fixed_param_count = 1;
    mix_proto.has_return = true;
    mix_proto.ret.type_name = "double";
    mix_proto.ret.bits = 64u;
    mix_proto.ret.bytes = 8u;
    mix_proto.ret.abi_class_hint = "double";
    mix_proto.ret.returns_value = true;
    SsaCallProtoLookup protos{};
    protos.user = &mix_proto;
    protos.resolve = [](void* user, uint64_t, uint32_t, hex::abi::CallPrototype* out) -> bool {
      *out = *static_cast<const hex::abi::CallPrototype*>(user);
      return true;
    };
    hex::Arena sa, oa;
    sa.init_fixed(scratch, sizeof(scratch));
    oa.init_fixed(output, sizeof(output));
    IrV2Inputs in{};
    in.words = call_var_i128_mix_words;
    in.word_count = sizeof(call_var_i128_mix_words) / sizeof(call_var_i128_mix_words[0]);
    in.base_addr = 0x1000;
    in.abi_variant = hex::abi::Arm64AbiVariant::AAPCS64;
    hex::decompiler::UserDecompileContext uctx{};
    uctx.reset();
    if (uctx.set_func("call_var_i128_mix", 17u, "double", 6u) != HEX_OK) return 1;
    in.name = "call_var_i128_mix";
    in.name_len = 17u;
    in.emit_stdint_header = true;
    in.protos = &protos;
    in.user_ctx = &uctx;
    in.callee_name = [](void*, uint64_t target, uint32_t* out_len) -> const char* {
      if (target == 0x2000ULL) {
        *out_len = 7u;
        return "measure";
      }
      return nullptr;
    };
    IrV2Result res{};
    const auto status = decompile_arm64_ir_v2(oa, sa, in, &res);
    if (status != HEX_OK || !res.text || !res.text_len) {
      std::fprintf(stderr, "call_var_i128_mix decompile failed: status=%d\n", status);
      return 1;
    }
    const std::string emitted(res.text, res.text_len);
    if (emitted.find("extern double measure(unsigned __int128, ...);") == std::string::npos) {
      std::fprintf(stderr, "call_var_i128_mix missing canonical variadic prototype:\n%s\n", emitted.c_str());
      return 1;
    }
    char mdir[] = "./.hex-ir-vari128-XXXXXX";
    if (!mkdtemp(mdir)) return 1;
    const std::string caller_c = std::string(mdir) + "/caller.c";
    const std::string callee_c = std::string(mdir) + "/callee.c";
    const std::string mbin = std::string(mdir) + "/run";
    {
      std::ofstream f(caller_c);
      f << emitted
        << "\n#include <assert.h>\n"
        << "int main(void) {\n"
        << "  assert(call_var_i128_mix(1) == 210.0);\n"
        << "  assert(call_var_i128_mix(0) == 5320.0);\n"
        << "  return 0;\n"
        << "}\n";
    }
    {
      std::ofstream f(callee_c);
      f << "#include <stdarg.h>\n#include <stdint.h>\n"
        << "double measure(unsigned __int128 seed, ...) {\n"
        << "  uint64_t lo = (uint64_t)seed;\n"
        << "  uint64_t hi = (uint64_t)(seed >> 64);\n"
        << "  int extra = 0;\n"
        << "  if (lo == 20ULL) {\n"
        << "    va_list ap;\n"
        << "    va_start(ap, seed);\n"
        << "    extra = va_arg(ap, int);\n"
        << "    va_end(ap);\n"
        << "  }\n"
        << "  return (double)(lo + hi * 100ULL + extra * 1000ULL);\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* mcompile[] = {cc, std, opt0, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                        const_cast<char*>(mbin.c_str()), const_cast<char*>(caller_c.c_str()),
                        const_cast<char*>(callee_c.c_str()), nullptr};
    char* mrun[] = {const_cast<char*>(mbin.c_str()), nullptr};
    if (!launch(cc, mcompile) || !launch(mrun[0], mrun)) {
      std::fprintf(stderr, "Variadic 128-bit mixed call failed at -O0 (see %s)\n", caller_c.c_str());
      return 1;
    }
    unlink(caller_c.c_str());
    unlink(callee_c.c_str());
    unlink(mbin.c_str());
    rmdir(mdir);
  }

  // Batch 1 independent semantic audit regressions (HEX-AUD-001/002/003/006/007):
  // FP non-associativity, NEON FCVTZS trunc-toward-zero, NEON SSHR sign-fill,
  // NEON 64-bit TBX upper-64 zeroing, and NEON FMAX sNaN quieting.
  {
    // REG-TPIDR-EL0. Preserve the complete read and the word-pointer
    // consumer. Non-AArch64 execution supplies its own target TLS image.
    const uint32_t tp_read[] = {0xd53bd040u, 0xd65f03c0u};
    const uint32_t tp_load[] = {0xd53bd048u, 0xb9401100u, 0xd65f03c0u};
    // REG-NEON-FABD. Overlap the destination with each input in turn,
    // then read back all 128 bits, including the cleared high half of 2S.
    const uint32_t fabd_2s[] = {0x3dc00000u, 0x3dc00021u, 0x2ea1d400u, 0x3d800040u, 0xd65f03c0u};
    const uint32_t fabd_4s[] = {0x3dc00000u, 0x3dc00021u, 0x6ea1d401u, 0x3d800041u, 0xd65f03c0u};
    const uint32_t fabd_2d[] = {0x3dc00000u, 0x3dc00021u, 0x6ee1d400u, 0x3d800040u, 0xd65f03c0u};
    // #10308: the result of FABD V2.4S,V0.4S,V1.4S is discarded. The
    // invalid exception for same-sign infinities must survive both sweeps.
    const uint32_t fabd_discard[] = {0x3dc00000u, 0x3dc00021u, 0x6ea1d402u, 0x52800020u, 0xd65f03c0u};
    // FABD V1.4S,V1.4S,V5.4S followed by ordered scalar additions of
    // lanes 0,1,2,3. Pairwise addition would give 2^24 + 2 instead of 2^24.
    const uint32_t fabd_sum[] = {
        0x3dc00001u, 0x3dc00025u, 0x0f000400u, 0x6ea5d421u, 0x1e212800u, 0x5e0c0422u,
        0x5e140424u, 0x5e1c0421u, 0x1e202842u, 0x1e242842u, 0x1e212840u, 0xbd000040u, 0xd65f03c0u};
    static const uint32_t aud001_fadd_words[] = {0x1E222821u, 0x1E212800u, 0xD65F03C0u};
    static const uint32_t aud001_fmul_words[] = {0x1E220821u, 0x1E210800u, 0xD65F03C0u};
    static const uint32_t aud002_4s_words[]   = {0x4EA1B800u, 0x0E043C00u, 0xD65F03C0u};
    static const uint32_t aud002_2d_words[]   = {0x4EE1B800u, 0x4E083C00u, 0xD65F03C0u};
    static const uint32_t aud003_16b_words[]  = {0x4F0F0400u, 0x0E013C00u, 0xD65F03C0u};
    static const uint32_t aud003_4s_words[]   = {0x4F3C0400u, 0x0E043C00u, 0xD65F03C0u};
    static const uint32_t aud006_tbx_words[]  = {0x0E021020u, 0x4E183C00u, 0xD65F03C0u};
    static const uint32_t aud007_fmax_words[] = {0x4E21F400u, 0x0E043C00u, 0xD65F03C0u};
    // #10201 C10-004. FMAX/FMIN V0,V0,V1 then UMOV X0,V0.D[1] exposes the upper lanes.
    static const uint32_t fmax_4s_hi[] = {0x4E21F400u, 0x4E183C00u, 0xD65F03C0u};
    static const uint32_t fmin_4s_hi[] = {0x4EA1F400u, 0x4E183C00u, 0xD65F03C0u};
    static const uint32_t fmax_2d_hi[] = {0x4E61F400u, 0x4E183C00u, 0xD65F03C0u};
    static const uint32_t fmin_2d_hi[] = {0x4EE1F400u, 0x4E183C00u, 0xD65F03C0u};

    char b1dir[] = "./.hex-ir-aud-b1-XXXXXX";
    if (!mkdtemp(b1dir)) return 1;
    const std::string b1c = std::string(b1dir) + "/b1.c";
    const std::string b1bin = std::string(b1dir) + "/run";
    {
      std::ofstream f(b1c);
      f << "#include <assert.h>\n#include <fenv.h>\n#include <stdint.h>\n#include <string.h>\n"
        << decompile(tp_read, "tp_read", true, nullptr, nullptr, IrV2OutputIntent::Recompile) << "\n"
        << decompile(tp_load, "tp_load", true, nullptr, nullptr, IrV2OutputIntent::Recompile) << "\n"
        << R"c(
#if !defined(__aarch64__)
static _Thread_local uint32_t target_tls[5];
uint64_t __hex_read_tpidr_el0(void) { return (uintptr_t)target_tls; }
#endif
)c"
        << decompile(fabd_2s, "fabd_2s") << "\n"
        << decompile(fabd_4s, "fabd_4s") << "\n"
        << decompile(fabd_2d, "fabd_2d") << "\n"
        << decompile(fabd_discard, "fabd_discard", true, nullptr, nullptr, IrV2OutputIntent::Recompile) << "\n"
        << decompile(fabd_sum, "fabd_sum", true, nullptr, nullptr, IrV2OutputIntent::Recompile) << "\n"
        << decompile(aud001_fadd_words, "aud001_fadd") << "\n"
        << decompile(aud001_fmul_words, "aud001_fmul") << "\n"
        << decompile(aud002_4s_words, "aud002_4s") << "\n"
        << decompile(aud002_2d_words, "aud002_2d") << "\n"
        << decompile(aud003_16b_words, "aud003_16b") << "\n"
        << decompile(aud003_4s_words, "aud003_4s") << "\n"
        << decompile(aud006_tbx_words, "aud006_tbx") << "\n"
        << decompile(aud007_fmax_words, "aud007_fmax") << "\n"
        << decompile(fmax_4s_hi, "fmax_4s_hi") << "\n"
        << decompile(fmin_4s_hi, "fmin_4s_hi") << "\n"
        << decompile(fmax_2d_hi, "fmax_2d_hi") << "\n"
        << decompile(fmin_2d_hi, "fmin_2d_hi") << "\n"
        << "static hex_vec128_t mk_v128(uint64_t lo, uint64_t hi) {\n"
        << "  unsigned __int128 u = ((unsigned __int128)hi << 64) | lo;\n"
        << "  hex_vec128_t v; memcpy(&v, &u, 16); return v;\n"
        << "}\n"
        << "int main(void) {\n"
        << R"c(
#if defined(__aarch64__)
  uint64_t tp;
  __asm__ volatile("mrs %0, tpidr_el0" : "=r"(tp));
  assert((uint64_t)tp_read() == tp);
#else
  assert((uint64_t)tp_read() == (uintptr_t)target_tls);
  target_tls[4] = 0xabcd1234u;
  assert((uint32_t)tp_load() == target_tls[4]);
  target_tls[4] = 17u;
  assert((uint32_t)tp_load() == 17u);
#endif
  float fa[4] = {-5.25f, -0.0f, 0x1p-149f, 2.5f}, fb[4] = {1.25f, 0.0f, 0.0f, -4.5f};
  float fr[4], expected[4] = {6.5f, 0.0f, 0x1p-149f, 7.0f};
  uint32_t inf_a[4] = {0,0,0,0x7f800000u}, inf_b[4] = {0,0,0,0x7f800000u};
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  assert(fabd_discard(inf_a, inf_b) == 1);
  assert(fetestexcept(FE_ALL_EXCEPT) == FE_INVALID);
  inf_b[3] = 0xff800000u;
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  assert(fabd_discard(inf_a, inf_b) == 1);
  assert(!fetestexcept(FE_ALL_EXCEPT));
  fabd_4s(fa, fb, fr);
  assert(memcmp(fr, expected, sizeof fr) == 0);
  fabd_2s(fa, fb, fr);
  expected[2] = expected[3] = 0.0f;
  assert(memcmp(fr, expected, sizeof fr) == 0);
  double da[2] = {1.0, -3.75}, db[2] = {0x1.0000000000001p0, 2.5}, dr[2];
  fabd_2d(da, db, dr);
  assert(dr[0] == 0x1p-52 && dr[1] == 6.25);
  // Default FPCR selects the first signaling NaN before either quiet
  // NaN. Verify payload, quieting and sign removal as raw lane bits.
  uint32_t fabd_a[] = {0xffc12345u, 0xff812345u, 0xffc12345u, 0xff800000u};
  uint32_t fabd_b[] = {0xff823456u, 0x7fc23456u, 0x7fc23456u, 0xff800000u};
  uint32_t fabd_want[] = {0x7fc23456u, 0x7fc12345u, 0x7fc12345u, 0x7fc00000u}, fabd_got[4];
  // REG-NEON-FABD. Signaling NaNs and same-sign infinity subtraction
  // accrue invalid even though the result payload is chosen by bit rules.
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  fabd_4s(fabd_a, fabd_b, fabd_got);
  assert(fetestexcept(FE_ALL_EXCEPT) == FE_INVALID);
  assert(memcmp(fabd_got, fabd_want, sizeof fabd_got) == 0);
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  fabd_2s(fabd_a, fabd_b, fabd_got);
  assert(fetestexcept(FE_ALL_EXCEPT) == FE_INVALID);
  fabd_want[2] = fabd_want[3] = 0;
  assert(memcmp(fabd_got, fabd_want, sizeof fabd_got) == 0);
  uint64_t fabd_ad[] = {0x7ff8123456789abcULL, 0xfff0123456789abcULL};
  uint64_t fabd_bd[] = {0xfff0123456789abdULL, 0x7ff0123456789abdULL}, fabd_rd[2];
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  fabd_2d(fabd_ad, fabd_bd, fabd_rd);
  assert(fetestexcept(FE_ALL_EXCEPT) == FE_INVALID);
  assert(fabd_rd[0] == 0x7ff8123456789abdULL && fabd_rd[1] == 0x7ff8123456789abcULL);
  // Quiet NaNs and opposite infinities leave the caller's status alone.
  // Only the high half contains equal infinities, so 2S must ignore them.
  fabd_b[0] = 0x7fc23456u;
  fabd_a[1] = 0x7f800000u;
  fabd_b[1] = 0xff800000u;
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  assert(feraiseexcept(FE_DIVBYZERO) == 0);
  fabd_2s(fabd_a, fabd_b, fabd_got);
  assert(fetestexcept(FE_ALL_EXCEPT) == FE_DIVBYZERO);
  assert(fabd_got[0] == 0x7fc12345u && fabd_got[1] == 0x7f800000u);
  assert(fabd_got[2] == 0 && fabd_got[3] == 0);
  fabd_4s(fabd_a, fabd_b, fabd_got);
  assert(fetestexcept(FE_ALL_EXCEPT) == (FE_DIVBYZERO | FE_INVALID));
  assert(fabd_got[2] == 0x7fc12345u && fabd_got[3] == 0x7fc00000u);
  assert(feclearexcept(FE_ALL_EXCEPT) == 0);
  float large[4] = {-0x1p24f, 1, -1, 1}, zero[4] = {0}, ordered;
  fabd_sum(large, zero, &ordered);
  assert(ordered == 0x1p24f);
)c"
        << "  assert(aud001_fadd(1.0f, 1e20f, -1e20f) == 1.0f);\n"
        << "  float r_mul = aud001_fmul(1e-30f, 1e30f, 1e30f);\n"
        << "  uint32_t r_mul_bits = 0; memcpy(&r_mul_bits, &r_mul, 4);\n"
        << "  assert(r_mul_bits == 0x7F800000u);\n"
        << "  assert(aud002_4s(mk_v128(0xBFC00000ULL, 0ULL)) == 0xFFFFFFFFu);\n"
        << "  assert((uint64_t)aud002_2d(mk_v128(0xBFF8000000000000ULL, 0ULL)) == 0xFFFFFFFFFFFFFFFFULL);\n"
        << "  assert(aud003_16b(mk_v128(0x80ULL, 0ULL)) == 0xC0u);\n"
        << "  assert(aud003_4s(mk_v128(0x80000000ULL, 0ULL)) == 0xF8000000u);\n"
        << "  assert((uint64_t)aud006_tbx(mk_v128(0x1122334455667788ULL, 0xDEADBEEFCAFEBABEULL), mk_v128(0, 0), mk_v128(0xFFFFFFFFFFFFFFFFULL, 0)) == 0ULL);\n"
        << "  assert(aud007_fmax(mk_v128(0x7F800001ULL, 0ULL), mk_v128(0x3F800000ULL, 0ULL)) == 0x7FC00001u);\n"
        // Ops 9/10 must quiet the sNaN in S[2] independently of the zero tie in S[3].
        << "  hex_vec128_t sn_z = mk_v128(0, 0x80000000FF800011ULL), qn_z = mk_v128(0, 0x000000007FC00022ULL);\n"
        << "  assert(fmax_4s_hi(sn_z, qn_z) == 0x00000000FFC00011ULL);\n"
        << "  assert(fmax_4s_hi(qn_z, sn_z) == 0x00000000FFC00011ULL);\n"
        << "  assert(fmin_4s_hi(sn_z, qn_z) == 0x80000000FFC00011ULL);\n"
        << "  assert(fmin_4s_hi(qn_z, sn_z) == 0x80000000FFC00011ULL);\n"
        << "  hex_vec128_t sn = mk_v128(0, 0xFFF0000000000011ULL), qn = mk_v128(0, 0x7FF8000000000022ULL);\n"
        << "  assert(fmax_2d_hi(sn, qn) == 0xFFF8000000000011ULL);\n"
        << "  assert(fmax_2d_hi(qn, sn) == 0xFFF8000000000011ULL);\n"
        << "  assert(fmin_2d_hi(sn, qn) == 0xFFF8000000000011ULL);\n"
        << "  assert(fmin_2d_hi(qn, sn) == 0xFFF8000000000011ULL);\n"
        << "  hex_vec128_t nz = mk_v128(0, 0x8000000000000000ULL), pz = mk_v128(0, 0);\n"
        << "  assert(fmax_2d_hi(nz, pz) == 0ULL);\n"
        << "  assert(fmax_2d_hi(pz, nz) == 0ULL);\n"
        << "  assert(fmin_2d_hi(nz, pz) == 0x8000000000000000ULL);\n"
        << "  assert(fmin_2d_hi(pz, nz) == 0x8000000000000000ULL);\n"
        // A lone qNaN distinguishes plain FMAX/FMIN from the numeric variants (11/12).
        << "  assert(fmax_4s_hi(qn_z, pz) == 0x7FC00022ULL);\n"
        << "  assert(fmin_4s_hi(pz, qn_z) == 0x7FC00022ULL);\n"
        << "  assert(fmax_2d_hi(pz, qn) == 0x7FF8000000000022ULL);\n"
        << "  assert(fmin_2d_hi(qn, pz) == 0x7FF8000000000022ULL);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0x7FC00011u, 0xFFC00022u, 0) == 0x7FC00011u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0xFFC00022u, 0x7FC00011u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0x7FC00011u, 0xFF800022u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0xFF800022u, 0x7FC00011u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0x7F800011u, 0xFF800022u, 0) == 0x7FC00011u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0x3F800000u, 0xFFC00022u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0xFFC00022u, 0x3F800000u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0u, 0x80000000u, 0) == 0u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0x80000000u, 0u, 0) == 0u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(9u, 32u, 1u, 0x3F800000u, 0x40000000u, 0) == 0x40000000u);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0x7FF8000000000011ULL, 0xFFF8000000000022ULL, 0) == 0x7FF8000000000011ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0xFFF8000000000022ULL, 0x7FF8000000000011ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0x7FF8000000000011ULL, 0xFFF0000000000022ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0xFFF0000000000022ULL, 0x7FF8000000000011ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0x7FF0000000000011ULL, 0xFFF0000000000022ULL, 0) == 0x7FF8000000000011ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0x3FF0000000000000ULL, 0xFFF8000000000022ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0xFFF8000000000022ULL, 0x3FF0000000000000ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0ULL, 0x8000000000000000ULL, 0) == 0ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0x8000000000000000ULL, 0ULL, 0) == 0ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(9u, 64u, 1u, 0x3FF0000000000000ULL, 0x4000000000000000ULL, 0) == 0x4000000000000000ULL);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0x7FC00011u, 0xFFC00022u, 0) == 0x7FC00011u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0xFFC00022u, 0x7FC00011u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0x7FC00011u, 0xFF800022u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0xFF800022u, 0x7FC00011u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0x7F800011u, 0xFF800022u, 0) == 0x7FC00011u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0x3F800000u, 0xFFC00022u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0xFFC00022u, 0x3F800000u, 0) == 0xFFC00022u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0u, 0x80000000u, 0) == 0x80000000u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0x80000000u, 0u, 0) == 0x80000000u);\n"
        << "  assert((uint32_t)__hex_neon_fp_binop(10u, 32u, 1u, 0x3F800000u, 0x40000000u, 0) == 0x3F800000u);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0x7FF8000000000011ULL, 0xFFF8000000000022ULL, 0) == 0x7FF8000000000011ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0xFFF8000000000022ULL, 0x7FF8000000000011ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0x7FF8000000000011ULL, 0xFFF0000000000022ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0xFFF0000000000022ULL, 0x7FF8000000000011ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0x7FF0000000000011ULL, 0xFFF0000000000022ULL, 0) == 0x7FF8000000000011ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0x3FF0000000000000ULL, 0xFFF8000000000022ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0xFFF8000000000022ULL, 0x3FF0000000000000ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0ULL, 0x8000000000000000ULL, 0) == 0x8000000000000000ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0x8000000000000000ULL, 0ULL, 0) == 0x8000000000000000ULL);\n"
        << "  assert((uint64_t)__hex_neon_fp_binop(10u, 64u, 1u, 0x3FF0000000000000ULL, 0x4000000000000000ULL, 0) == 0x3FF0000000000000ULL);\n"
        // C10-004. A lone qNaN loses to a number. An sNaN wins even against a qNaN.
        << "  for (unsigned op = 11; op <= 12; ++op) {\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 1, 0xFF800011u, 0x3F800000u, 0) == 0xFFC00011u);\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 1, 0x7FC00011u, 0x7F800022u, 0) == 0x7FC00022u);\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 1, 0x7F800011u, 0xFF800022u, 0) == 0x7FC00011u);\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 1, 0x7FC00011u, 0xFFC00022u, 0) == 0x7FC00011u);\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 2, 0x3F8000007FC00011ULL, 0xFFC0002240000000ULL, 0) == 0x3F80000040000000ULL);\n"
        << "    assert(__hex_neon_fp_binop(op, 64, 1, 0x3FF0000000000000ULL, 0xFFF0000000000022ULL, 0) == 0xFFF8000000000022ULL);\n"
        << "    assert(__hex_neon_fp_binop(op, 64, 1, 0x7FF0000000000011ULL, 0xFFF8000000000022ULL, 0) == 0x7FF8000000000011ULL);\n"
        << "    assert(__hex_neon_fp_binop(op, 64, 1, 0x7FF8000000000011ULL, 0xFFF8000000000022ULL, 0) == 0x7FF8000000000011ULL);\n"
        << "    assert(__hex_neon_fp_binop(op, 64, 1, 0x7FF8000000000011ULL, 0x4000000000000000ULL, 0) == 0x4000000000000000ULL);\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 1, 0x80000000u, 0, 0) == (op == 11 ? 0 : 0x80000000u));\n"
        << "    assert(__hex_neon_fp_binop(op, 64, 1, 0, 0x8000000000000000ULL, 0) == (op == 11 ? 0 : 0x8000000000000000ULL));\n"
        << "    assert(__hex_neon_fp_binop(op, 32, 1, 0x3F800000u, 0x40000000u, 0) == (op == 11 ? 0x40000000u : 0x3F800000u));\n"
        << "  }\n"
        << "  return 0;\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char opt2[] = "-O2";
    char no_fp_c[] = "-ffp-contract=off";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char lm[] = "-lm";
    char* opts_list[] = {opt0, opt2};
    for (char* opt_flag : opts_list) {
      char* b1_compile[] = {cc, std, opt_flag, no_fp_c, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                            const_cast<char*>(b1bin.c_str()), const_cast<char*>(b1c.c_str()), lm, nullptr};
      char* b1_run[] = {const_cast<char*>(b1bin.c_str()), nullptr};
      if (!launch(cc, b1_compile) || !launch(b1_run[0], b1_run)) {
        std::fprintf(stderr, "Batch 1 audit regressions failed at %s (see %s)\n", opt_flag, b1c.c_str());
        return 1;
      }
    }
    unlink(b1c.c_str());
    unlink(b1bin.c_str());
    rmdir(b1dir);
  }

  // Batch 2 independent semantic audit regressions (HEX-AUD-010/011/012/015 + S2):
  // W-register zero-ext across ir_expr_simplify, 32-bit scaled load wrap,
  // 64-bit diamond & rotating loop PHI width preservation, and magic-div Case E width guards.
  {
    // REG-SCCP-EDGE: a live predecessor has an infeasible edge to the join.
    // In the control, both values must remain selectable at run time.
    const uint32_t known_edge[] = {0xd2800028, 0xd2800c60, 0xb4000048, 0xd2800540, 0xd65f03c0};
    const uint32_t both_edges[] = {0xb4000060, 0xd2800540, 0x14000002, 0xd2800c60, 0xd65f03c0};
    const auto known_c = decompile(known_edge, "known_edge", true, nullptr, nullptr, IrV2OutputIntent::Recompile);
    const auto both_c = decompile(both_edges, "both_edges", true, nullptr, nullptr, IrV2OutputIntent::Recompile);
    assert(known_c.find("return 42;") != std::string::npos && known_c.find("99") == std::string::npos);
    // REG-DEMANDED-GP: ORR W8,W0,#0xff00; AND W0,W8,#255; RET
    // Only the low byte is observed. Preserve W conversion and execute both modes.
    const uint32_t mask_w[] = {0x32181c08u, 0x12001d00u, 0xd65f03c0u};
    const uint32_t mask_x[] = {0xb2781c08u, 0x92401d00u, 0xd65f03c0u};
    const auto low_w = decompile(mask_w, "low_w", true, nullptr, nullptr, IrV2OutputIntent::Recompile);
    const auto low_x = decompile(mask_x, "low_x");
    assert(low_w.find("return (uint32_t)a1 & 255;") != std::string::npos);
    assert(low_x.find("return a1 & 255;") != std::string::npos);
    static const uint32_t aud010_dblnot_words[]  = {0x2A2003E0u, 0x2A2003E0u, 0x8B010000u, 0xD65F03C0u};
    static const uint32_t aud010_mba_words[]     = {0x0A010008u, 0x0A210009u, 0x2A090100u, 0x8B020000u, 0xD65F03C0u};
    static const uint32_t aud010_csel_al_words[] = {0x7100001Fu, 0x1A82E020u, 0x8B030000u, 0xD65F03C0u};
    static const uint32_t aud011_scale32_words[] = {0x531E7421u, 0xB8616800u, 0xD65F03C0u};
    static const uint32_t aud012_diamond_words[] = {0x7100005Fu, 0x54000060u, 0xB9400000u, 0x14000002u, 0x8B030020u, 0xD65F03C0u};
    static const uint32_t aud015_add32_words[]   = {0x937FFC01u, 0xD37EFC21u, 0x0B010001u, 0x9342FC20u, 0xD65F03C0u};
    static const uint32_t aud015_cmp32_words[]   = {0x7100001Fu, 0x91000C01u, 0x9A80B021u, 0x9342FC20u, 0xD65F03C0u};

    char b2dir[] = "./.hex-ir-aud-b2-XXXXXX";
    if (!mkdtemp(b2dir)) return 1;
    const std::string b2c = std::string(b2dir) + "/b2.c";
    const std::string b2bin = std::string(b2dir) + "/run";
    {
      std::ofstream f(b2c);
      f << "#include <assert.h>\n#include <stdint.h>\n"
        << known_c << "\n" << both_c << "\n"
        << low_w << "\n" << low_x << "\n"
        << decompile(aud010_dblnot_words, "aud010_dblnot") << "\n"
        << decompile(aud010_mba_words, "aud010_mba") << "\n"
        << decompile(aud010_csel_al_words, "aud010_csel_al") << "\n"
        << decompile(aud011_scale32_words, "aud011_scale32") << "\n"
        << decompile(aud012_diamond_words, "aud012_diamond") << "\n"
        << decompile(aud015_add32_words, "aud015_add32") << "\n"
        << decompile(aud015_cmp32_words, "aud015_cmp32") << "\n"
        << "int main(void) {\n"
        << "  assert(known_edge() == 42 && both_edges(0) == 99 && both_edges(1ULL << 32) == 42);\n"
        << "  assert(low_w(0x12345678000000ffULL) == 255u && low_x(0x8000ff80ULL) == 128);\n"
        << "  assert((uint64_t)aud010_dblnot(0x1234567800000005ULL, 1ULL) == 6ULL);\n"
        << "  assert((uint64_t)aud010_mba(0x1234567800000005ULL, 0xFFULL, 1ULL) == 6ULL);\n"
        << "  assert((uint64_t)aud010_csel_al(0ULL, 0x1122334455667788ULL, 0ULL, 1ULL) == 0x55667789ULL);\n"
        << "  uint32_t arr[4] = {11u, 22u, 33u, 44u};\n"
        << "  assert(aud011_scale32((uint64_t)(uintptr_t)arr, 0x40000001ULL) == 22u);\n"
        << "  assert((uint64_t)aud012_diamond(arr, 0x100000000ULL, 0ULL, 5ULL) == 0x100000005ULL);\n"
        << "  assert((uint64_t)aud012_diamond(arr, 0x100000000ULL, 1ULL, 5ULL) == 11ULL);\n"
        << "  assert((uint64_t)aud015_add32((int64_t)-4LL) == 0x3FFFFFFFULL);\n"
        << "  assert((uint64_t)aud015_cmp32((int64_t)0x1FFFFFFFFLL) == 0x80000000ULL);\n"
        << "  return 0;\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char opt2[] = "-O2";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* opts_list[] = {opt0, opt2};
    for (char* opt_flag : opts_list) {
      char* b2_compile[] = {cc, std, opt_flag, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                            const_cast<char*>(b2bin.c_str()), const_cast<char*>(b2c.c_str()), nullptr};
      char* b2_run[] = {const_cast<char*>(b2bin.c_str()), nullptr};
      if (!launch(cc, b2_compile) || !launch(b2_run[0], b2_run)) {
        std::fprintf(stderr, "Batch 2 audit regressions failed at %s (see %s)\n", opt_flag, b2c.c_str());
        return 1;
      }
    }
    unlink(b2c.c_str());
    unlink(b2bin.c_str());
    rmdir(b2dir);
  }

  // Batch 3 independent semantic audit regressions (HEX-AUD-004/005/008/009/013/014/016/017):
  // Scalar S<->D bitcast overlap, NEON vec_u128_operand float/double bitcast,
  // 32-bit signed OP_SEXT/FCVTZS/mod/OP_SELECT W-reg zero-ext, SQDMULH elem broadcast,
  // 32-bit negative signed modulo divisor, and float 0.0f / v0 passthrough return recovery.
  {
    static const uint32_t aud004_s2d_words[]        = {0x1E212800u, 0x1E622800u, 0xD65F03C0u};
    static const uint32_t aud004_d2s_words[]        = {0x1E612800u, 0x1E222800u, 0xD65F03C0u};
    static const uint32_t aud004_s2strd_words[]     = {0x1E212800u, 0xFD000000u, 0xF9400000u, 0xD65F03C0u};
    static const uint32_t aud005_fsub2d_words[]     = {0x1E612800u, 0x1E622821u, 0x4EE1D400u, 0x4E083C00u, 0xD65F03C0u};
    static const uint32_t aud005_fmla_words[]       = {0x1E612800u, 0x5FC21800u, 0xD65F03C0u};
    static const uint32_t aud005_st1_words[]        = {0x1E612800u, 0x0D008400u, 0xF9400000u, 0xD65F03C0u};
    static const uint32_t aud008_sxtb_cmp_words[]   = {0x13001C00u, 0xEB01001Fu, 0x9A9F17E0u, 0xD65F03C0u};
    static const uint32_t aud008_sxtb_lsr_words[]   = {0x13001C00u, 0xD341FC00u, 0xD65F03C0u};
    static const uint32_t aud008_fcvtzs_cmp_words[] = {0x1E380000u, 0xEB01001Fu, 0x9A9F17E0u, 0xD65F03C0u};
    // Multi-use W results must retain the same upper-zero bits after C
    // materialization: both the 64-bit store and comparison observe X8.
    static const uint32_t aud008_sxtb_temp_words[] = {0x13001C08u, 0xF9000048u, 0xEB01011Fu, 0x1A9F17E0u, 0xD65F03C0u};
    static const uint32_t aud008_fcvtzs_temp_words[] = {0x1E380008u, 0xF9000048u, 0xEB01011Fu, 0x1A9F17E0u, 0xD65F03C0u};
    static const uint32_t aud008_mod3_cmp_words[]   = {0x52800068u, 0x1AC80C09u, 0x1B088120u, 0xEB01001Fu, 0x9A9F17E0u, 0xD65F03C0u};
    static const uint32_t aud009_csel32_words[]     = {0x7100001Fu, 0x1A820020u, 0xEB03001Fu, 0x9A9F17E0u, 0xD65F03C0u};
    static const uint32_t aud013_sqdmulh_4h_words[] = {0x0F61C000u, 0x0E063C00u, 0xD65F03C0u};
    static const uint32_t aud013_sqdmulh_4s_words[] = {0x4FA1C000u, 0x0E143C00u, 0xD65F03C0u};
    static const uint32_t aud014_mod_neg3_words[]   = {0x12800048u, 0x1AC80C09u, 0x1B088120u, 0xD65F03C0u};
    static const uint32_t aud016_c21_words[]        = {0x72000C08u, 0x540000E0u, 0x1E204001u, 0x2F00E400u, 0x1E212800u, 0x71000508u, 0x54FFFFC1u, 0xD65F03C0u, 0x2F00E400u, 0xD65F03C0u};
    static const uint32_t aud017_c22k_words[]       = {0x340000A1u, 0x1E601001u, 0x52800F68u, 0xF9000008u, 0x1E612800u, 0xD65F03C0u};
    // Separate RET blocks: the zero is width-polymorphic, but FCMP reads the
    // actual entry parameter at either S or D width. Exact C return type is
    // checked below, not merely a conversion of the returned number.
    static const uint32_t aud_fp32_zero_passthrough_words[] = {0x340000C1u, 0x1E202008u, 0x1A9FD7E8u, 0xB9000008u, 0x2F00E400u, 0xD65F03C0u, 0xD65F03C0u};
    static const uint32_t aud_fp64_zero_passthrough_words[] = {0x340000C1u, 0x1E602008u, 0x1A9FD7E8u, 0xB9000008u, 0x2F00E400u, 0xD65F03C0u, 0xD65F03C0u};
    static const uint32_t aud_fp_unknown_zero_passthrough_words[] = {0x34000060u, 0x2F00E400u, 0xD65F03C0u, 0xD65F03C0u};
    // FMOV to a GP register only reads bits, not an ABI type. Without
    // independent evidence even a single S/D view cannot prove the return.
    static const uint32_t aud_fp32_mov_gp_words[] = {0x340000A1u, 0x1E260008u, 0xB9000008u, 0x2F00E400u, 0xD65F03C0u, 0xD65F03C0u};
    static const uint32_t aud_fp64_mov_gp_words[] = {0x340000A1u, 0x9E660008u, 0xF9000008u, 0x2F00E400u, 0xD65F03C0u, 0xD65F03C0u};
    static const uint32_t aud_fp_conflicting_mov_gp_words[] = {0x340000E1u, 0x1E260008u, 0xB9000008u, 0x9E660009u, 0xF9000409u, 0x2F00E400u, 0xD65F03C0u, 0xD65F03C0u};
    // Clang emits identical movi d0,#0; ret for float and double zero.
    static const uint32_t aud_fp_zero_only_words[] = {0x2F00E400u, 0xD65F03C0u};
    // Independent incoming FP arguments must not inherit the result width.
    static const uint32_t aud_fp_s_cmp_d_zero_words[] = {0x1E202008u, 0x1A9FD7E8u, 0xB9000008u, 0x2F00E400u, 0xD65F03C0u};
    static const uint32_t aud_fp_d_store_s_zero_words[] = {0xFD000000u, 0x2F00E400u, 0xD65F03C0u};
    // Two distinct positive-zero producers merge at one RET.
    static const uint32_t aud_fp_zero_phi_words[] = {0x34000060u, 0x2F00E400u, 0x14000002u, 0x2F00E400u, 0xD65F03C0u};
    (void)decompile(aud_fp_zero_phi_words, "aud_fp_zero_phi_untyped", false);
    (void)decompile(aud_fp_zero_only_words, "aud_fp_zero_only_untyped", false);
    (void)decompile(aud_fp_unknown_zero_passthrough_words, "aud_fp_unknown_zero_passthrough", false);
    (void)decompile(aud_fp_conflicting_mov_gp_words, "aud_fp_conflicting_mov_gp", false);
    (void)decompile(aud_fp32_mov_gp_words, "aud_fp32_mov_gp_untyped", false);
    (void)decompile(aud_fp64_mov_gp_words, "aud_fp64_mov_gp_untyped", false);


    char b3dir[] = "./.hex-ir-aud-b3-XXXXXX";
    if (!mkdtemp(b3dir)) return 1;
    const std::string b3c = std::string(b3dir) + "/b3.c";
    const std::string b3bin = std::string(b3dir) + "/run";
    {
      std::ofstream f(b3c);
      f << "#include <assert.h>\n#include <stdint.h>\n#include <string.h>\n#include <math.h>\n"
        << "static uint32_t f32u(float x){uint32_t u;memcpy(&u,&x,4);return u;}\n"
        << "static uint64_t f64u(double x){uint64_t u;memcpy(&u,&x,8);return u;}\n"
        << "typedef unsigned char hex_vec128_t __attribute__((vector_size(16)));\n"
        << "static hex_vec128_t mk_v128(uint64_t lo, uint64_t hi){hex_vec128_t r; uint64_t t[2]={lo,hi}; memcpy(&r,t,16); return r;}\n"
        << decompile(aud004_s2d_words, "aud004_s2d") << "\n"
        << decompile(aud004_d2s_words, "aud004_d2s") << "\n"
        << decompile(aud004_s2strd_words, "aud004_s2strd") << "\n"
        << decompile(aud005_fsub2d_words, "aud005_fsub2d") << "\n"
        << decompile(aud005_fmla_words, "aud005_fmla") << "\n"
        << decompile(aud005_st1_words, "aud005_st1") << "\n"
        << decompile(aud008_sxtb_cmp_words, "aud008_sxtb_cmp") << "\n"
        << decompile(aud008_sxtb_lsr_words, "aud008_sxtb_lsr") << "\n"
        << decompile(aud008_fcvtzs_cmp_words, "aud008_fcvtzs_cmp") << "\n"
        << decompile(aud008_sxtb_temp_words, "aud008_sxtb_temp") << "\n"
        << decompile(aud008_fcvtzs_temp_words, "aud008_fcvtzs_temp") << "\n"
        << decompile(aud008_mod3_cmp_words, "aud008_mod3_cmp") << "\n"
        << decompile(aud009_csel32_words, "aud009_csel32") << "\n"
        << decompile(aud013_sqdmulh_4h_words, "aud013_sqdmulh_4h") << "\n"
        << decompile(aud013_sqdmulh_4s_words, "aud013_sqdmulh_4s") << "\n"
        << decompile(aud014_mod_neg3_words, "aud014_mod_neg3") << "\n"
        << decompile(aud016_c21_words, "aud016_c21") << "\n"
        << decompile(aud017_c22k_words, "aud017_c22k") << "\n"
        << decompile(aud_fp_zero_only_words, "aud_fp_zero_only_f32", true, "float") << "\n"
        << decompile(aud_fp_zero_only_words, "aud_fp_zero_only_f64", true, "double") << "\n"
        << decompile(aud_fp_s_cmp_d_zero_words, "aud_fp_s_cmp_d_zero", true, "double") << "\n"
        << decompile(aud_fp_d_store_s_zero_words, "aud_fp_d_store_s_zero", true, "float") << "\n"
        << decompile(aud_fp_zero_phi_words, "aud_fp_zero_phi_f32", true, "float") << "\n"
        << decompile(aud_fp_zero_phi_words, "aud_fp_zero_phi_f64", true, "double") << "\n"
        << decompile(aud_fp32_zero_passthrough_words, "aud_fp32_zero_passthrough") << "\n"
        << decompile(aud_fp64_zero_passthrough_words, "aud_fp64_zero_passthrough") << "\n"
        << decompile(aud_fp32_mov_gp_words, "aud_fp32_mov_gp", true, "float") << "\n"
        << decompile(aud_fp64_mov_gp_words, "aud_fp64_mov_gp", true, "double") << "\n"
        << decompile(aud_fp32_mov_gp_words, "aud_fp64_low32_mov_gp", true, "double") << "\n"
        << decompile(aud_fp_unknown_zero_passthrough_words, "aud_fp_declared32", true, "float") << "\n"
        << decompile(aud_fp_unknown_zero_passthrough_words, "aud_fp_declared64", true, "double") << "\n"
        << "int main(void) {\n"
        << "  assert(f64u(aud004_s2d(1.0f, 2.0f, 1.0)) == 0x3FF0000000000000ULL);\n"
        << "  assert(f32u(aud004_d2s(1.5, 0.25, 1.0f)) == 0x3F800000u);\n"
        << "  uint64_t slot = 0;\n"
        << "  assert((uint64_t)aud004_s2strd(&slot, 1.0f, 2.0f) == 0x40400000ULL);\n"
        << "  assert((uint64_t)aud005_fsub2d(1.5, 2.25, 1.0) == 0x3FE0000000000000ULL);\n"
        << "  assert(f64u(aud005_fmla(1.5, 2.25, mk_v128(0x3FF0000000000000ULL, 0x4000000000000000ULL))) == 0x4026800000000000ULL);\n"
        << "  assert((uint64_t)aud005_st1(&slot, 1.5, 2.25) == 0x400E000000000000ULL);\n"
        << "  assert(aud008_sxtb_cmp(0x80ULL, 0xFFFFFF80ULL) == 1ULL);\n"
        << "  assert((uint64_t)aud008_sxtb_lsr(0x80ULL) == 0x7FFFFFC0ULL);\n"
        << "  assert(aud008_fcvtzs_cmp(0ULL, 0xFFFFFFFBULL, -5.0f) == 1ULL);\n"
        << "  slot = 0;\n"
        << "  assert(aud008_sxtb_temp(0x80ULL, 0xFFFFFF80ULL, &slot) == 1ULL && slot == 0xFFFFFF80ULL);\n"
        << "  assert(aud008_sxtb_temp(0x7FULL, 0x7FULL, &slot) == 1ULL && slot == 0x7FULL);\n"
        << "  assert(aud008_sxtb_temp(0x80ULL, 0xFFFFFFFFFFFFFF80ULL, &slot) == 0ULL && slot == 0xFFFFFF80ULL);\n"
        << "  assert(aud008_fcvtzs_temp(0ULL, 0xFFFFFFFBULL, &slot, -5.0f) == 1ULL && slot == 0xFFFFFFFBULL);\n"
        << "  assert(aud008_fcvtzs_temp(0ULL, 5ULL, &slot, 5.0f) == 1ULL && slot == 5ULL);\n"
        << "  assert(aud008_fcvtzs_temp(0ULL, 0xFFFFFFFFFFFFFFFBULL, &slot, -5.0f) == 0ULL && slot == 0xFFFFFFFBULL);\n"
        << "  assert(aud008_mod3_cmp((int32_t)-5, 0xFFFFFFFEULL) == 1ULL);\n"
        << "  assert(aud009_csel32(0ULL, 0x1122334455667788ULL, 0ULL, 0x55667788ULL) == 1ULL);\n"
        << "  assert((aud013_sqdmulh_4h(mk_v128(0x1000200040004000ULL, 0ULL), mk_v128(0x3000400020001000ULL, 0ULL)) & 0xFFFFu) == 0x2000u);\n"
        << "  assert(aud013_sqdmulh_4s(mk_v128(0x4000000040000000ULL, 0x4000000040000000ULL), mk_v128(0x4000000000000000ULL, 0ULL)) == 0x20000000u);\n"
        << "  assert((uint32_t)aud014_mod_neg3(10) == 1u);\n"
        << "  assert(f32u(aud016_c21(5u, 1.25f)) == 0x40C80000u);\n"
        << "  assert(f32u(aud016_c21(0u, 1.25f)) == 0x00000000u);\n"
        << "  uint64_t out_p = 0;\n"
        << "  assert(f64u(aud017_c22k(&out_p, 1u, 3.5)) == 0x4016000000000000ULL && out_p == 123ULL);\n"
        << "  assert(f64u(aud017_c22k(&out_p, 0u, 3.5)) == 0x400C000000000000ULL);\n"
        << "  _Static_assert(_Generic(aud_fp_zero_only_f32(), float:1, default:0), \"FP32 zero ABI return\");\n"
        << "  _Static_assert(_Generic(aud_fp_zero_only_f64(), double:1, default:0), \"FP64 zero ABI return\");\n"
        << "  assert(f32u(aud_fp_zero_only_f32()) == 0u);\n"
        << "  assert(f64u(aud_fp_zero_only_f64()) == 0ULL);\n"
        << "  uint32_t fp_side_effect = 99u;\n"
        << "  uint64_t fp_stored = 99ULL;\n"
        << "  assert(f64u(aud_fp_s_cmp_d_zero((void*)&fp_side_effect, 1.5f)) == 0ULL && fp_side_effect == 1u);\n"
        << "  assert(f64u(aud_fp_s_cmp_d_zero((void*)&fp_side_effect, -1.5f)) == 0ULL && fp_side_effect == 0u);\n"
        << "  assert(f32u(aud_fp_d_store_s_zero((void*)&fp_stored, 0x1.0000000000001p+0)) == 0u && fp_stored == 0x3FF0000000000001ULL);\n"
        << "  _Static_assert(_Generic(aud_fp_zero_phi_f32(0u), float:1, default:0), \"zero PHI FP32 return\");\n"
        << "  _Static_assert(_Generic(aud_fp_zero_phi_f64(0u), double:1, default:0), \"zero PHI FP64 return\");\n"
        << "  assert(f32u(aud_fp_zero_phi_f32(0u)) == 0u && f32u(aud_fp_zero_phi_f32(1u)) == 0u);\n"
        << "  assert(f64u(aud_fp_zero_phi_f64(0u)) == 0ULL && f64u(aud_fp_zero_phi_f64(1u)) == 0ULL);\n"
        << "  fp_side_effect = 99u;\n"
        << "  _Static_assert(_Generic(aud_fp32_zero_passthrough((void*)&fp_side_effect, 0u, 1.5f), float:1, default:0), \"FP32 ABI return\");\n"
        << "  _Static_assert(_Generic(aud_fp64_zero_passthrough((void*)&fp_side_effect, 0u, 1.5), double:1, default:0), \"FP64 ABI return\");\n"
        << "  assert(f32u(aud_fp32_zero_passthrough((void*)&fp_side_effect, 0u, 1.5f)) == 0x3FC00000u && fp_side_effect == 99u);\n"
        << "  assert(f32u(aud_fp32_zero_passthrough((void*)&fp_side_effect, 1u, 1.5f)) == 0u && fp_side_effect == 1u);\n"
        << "  fp_side_effect = 99u;\n"
        << "  assert(f64u(aud_fp64_zero_passthrough((void*)&fp_side_effect, 0u, 1.5)) == 0x3FF8000000000000ULL && fp_side_effect == 99u);\n"
        << "  assert(f64u(aud_fp64_zero_passthrough((void*)&fp_side_effect, 1u, 1.5)) == 0ULL && fp_side_effect == 1u);\n"
        << "  assert(f32u(aud_fp32_zero_passthrough((void*)&fp_side_effect, 0u, -0.0f)) == 0x80000000u);\n"
        << "  assert(f64u(aud_fp64_zero_passthrough((void*)&fp_side_effect, 0u, -0.0)) == 0x8000000000000000ULL);\n"
        << "  uint32_t raw32 = 99u; uint64_t raw64 = 99ULL;\n"
        << "  _Static_assert(_Generic(aud_fp32_mov_gp((void*)&raw32, 0u, 1.5f), float:1, default:0), \"FMOV FP32 return\");\n"
        << "  _Static_assert(_Generic(aud_fp64_mov_gp((void*)&raw64, 0u, 1.5), double:1, default:0), \"FMOV FP64 return\");\n"
        << "  assert(f32u(aud_fp32_mov_gp((void*)&raw32, 0u, 1.5f)) == 0x3FC00000u && raw32 == 99u);\n"
        << "  assert(f32u(aud_fp32_mov_gp((void*)&raw32, 1u, 1.5f)) == 0u && raw32 == 0x3FC00000u);\n"
        << "  assert(f64u(aud_fp64_mov_gp((void*)&raw64, 0u, 1.5)) == 0x3FF8000000000000ULL && raw64 == 99ULL);\n"
        << "  assert(f64u(aud_fp64_mov_gp((void*)&raw64, 1u, 1.5)) == 0ULL && raw64 == 0x3FF8000000000000ULL);\n"
        << "  assert(f32u(aud_fp32_mov_gp((void*)&raw32, 0u, -0.0f)) == 0x80000000u);\n"
        << "  assert(f64u(aud_fp64_mov_gp((void*)&raw64, 0u, -0.0)) == 0x8000000000000000ULL);\n"
        << "  _Static_assert(_Generic(aud_fp64_low32_mov_gp((void*)&raw32, 0u, 1.5), double:1, default:0), \"FMOV S view does not determine double return width\");\n"
        << "  raw32 = 99u;\n"
        << "  assert(f64u(aud_fp64_low32_mov_gp((void*)&raw32, 0u, 0x1.0000000000001p+0)) == 0x3FF0000000000001ULL && raw32 == 99u);\n"
        << "  assert(f64u(aud_fp64_low32_mov_gp((void*)&raw32, 1u, 0x1.0000000000001p+0)) == 0ULL && raw32 == 1u);\n"
        << "  _Static_assert(_Generic(aud_fp_declared32(0u, 1.5f), float:1, default:0), \"declared FP32 return\");\n"
        << "  _Static_assert(_Generic(aud_fp_declared64(0u, 1.5), double:1, default:0), \"declared FP64 return\");\n"
        << "  assert(f32u(aud_fp_declared32(0u, 1.5f)) == 0x3FC00000u);\n"
        << "  assert(f32u(aud_fp_declared32(1u, 1.5f)) == 0u);\n"
        << "  assert(f64u(aud_fp_declared64(0u, 1.5)) == 0x3FF8000000000000ULL);\n"
        << "  assert(f64u(aud_fp_declared64(1u, 1.5)) == 0ULL);\n"
        << "  return 0;\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char opt2[] = "-O2";
    char no_fp_c[] = "-ffp-contract=off";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char lm[] = "-lm";
    char* opts_list[] = {opt0, opt2};
    for (char* opt_flag : opts_list) {
      char* b3_compile[] = {cc, std, opt_flag, no_fp_c, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                            const_cast<char*>(b3bin.c_str()), const_cast<char*>(b3c.c_str()), lm, nullptr};
      char* b3_run[] = {const_cast<char*>(b3bin.c_str()), nullptr};
      if (!launch(cc, b3_compile) || !launch(b3_run[0], b3_run)) {
        std::fprintf(stderr, "Batch 3 audit regressions failed at %s (see %s)\n", opt_flag, b3c.c_str());
        return 1;
      }
    }
    unlink(b3c.c_str());
    unlink(b3bin.c_str());
    rmdir(b3dir);
  }

  // Batch 4b independent semantic audit regression (HEX-AUD-022):
  // Escaped stack frame SP negative offset must normalize to stack_frame + (frame_size - abs_off)
  // rather than `stack_frame + 32 + 0xFFFFFFFFFFFFFFE0` (pointer-overflow UB under UBSan).
  {
    static const uint32_t aud022_sp_neg_words[] = {
        0xD10083FFu, 0xB90003E0u, 0xB90007E1u, 0x8B226BE8u, 0xB9400100u, 0x910083FFu, 0xD65F03C0u};

    char b4dir[] = "./.hex-ir-aud-b4-XXXXXX";
    if (!mkdtemp(b4dir)) return 1;
    const std::string b4c = std::string(b4dir) + "/b4.c";
    const std::string b4bin = std::string(b4dir) + "/run";
    const std::string aud022_code = decompile(aud022_sp_neg_words, "aud022_sp_neg");
    if (aud022_code.find("0xFFFFFFFFFFFFFFE0") != std::string::npos) {
      std::fprintf(stderr, "Batch 4b regression: pointer-overflow SP literal still emitted:\n%s\n", aud022_code.c_str());
      return 1;
    }
    {
      std::ofstream f(b4c);
      f << "#include <assert.h>\n#include <stdint.h>\n"
        << aud022_code << "\n"
        << "int main(void) {\n"
        << "  assert(aud022_sp_neg(111u, 222u, 0ULL) == 111u);\n"
        << "  assert(aud022_sp_neg(111u, 222u, 1ULL) == 222u);\n"
        << "  return 0;\n"
        << "}\n";
    }
    char opt0[] = "-O0";
    char opt2[] = "-O2";
    char ubsan[] = "-fsanitize=undefined";
    char ubsan_halt[] = "-fno-sanitize-recover=undefined";
    char* opts_list[] = {opt0, opt2};
    for (char* opt_flag : opts_list) {
      char* b4_compile[] = {cc, std, opt_flag, ubsan, ubsan_halt, strict, strict_ptr, strict_decl, out,
                            const_cast<char*>(b4bin.c_str()), const_cast<char*>(b4c.c_str()), nullptr};
      char* b4_run[] = {const_cast<char*>(b4bin.c_str()), nullptr};
      if (!launch(cc, b4_compile) || !launch(b4_run[0], b4_run)) {
        std::fprintf(stderr, "Batch 4b audit regression failed at %s (see %s)\n", opt_flag, b4c.c_str());
        return 1;
      }
    }
    unlink(b4c.c_str());
    unlink(b4bin.c_str());
    rmdir(b4dir);
  }

  std::puts("test_ir_c_semantics_native: carry, word wrap, 32-byte Q effects, FP constant, FP register-bit branch, and bitfield merge PASS");
  return 0;
}
