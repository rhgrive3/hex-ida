// PR9993 round 96, rows 1-5 (cpp/src/abi/arm64_abi_classifier.cpp): differential harness
// Prints one line per case: "<id> <signature>". Uses only fields common to all
// audited revisions.
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <string>
#include "abi/arm64_abi_classifier.hpp"
using namespace hex::abi;

static uint64_t s = 0x9E3779B97F4A7C15ull;
static uint32_t rnd() { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return (uint32_t)(s >> 11); }
static uint32_t pick(std::initializer_list<uint32_t> v) { return v.begin()[rnd() % v.size()]; }

static std::string sigArgs(const ClassifiedCallArgs& o) {
  std::string r;
  char b[256];
  std::snprintf(b, sizeof b, "n=%u st=%u unk=%d part=%d uns=%d sw=%d%d%d|", o.arg_count, o.total_stack_bytes,
                o.stack_args_unknown, o.partial, o.unsupported, o.swift_self, o.swift_throws, o.swift_async);
  r += b;
  for (uint32_t i = 0; i < o.arg_count && i < kMaxClassifierArgs; ++i) {
    const ClassifiedArg& a = o.args[i];
    std::snprintf(b, sizeof b, "[%d L%d C%s r%u:", a.index, (int)a.location, abi_class_name(a.abi_class), a.reg_count);
    r += b;
    for (int k = 0; k < a.reg_count && k < (int)kMaxClassifierPieces; ++k) {
      std::snprintf(b, sizeof b, "%d.%d,", (int)a.regs[k].bank, a.regs[k].index);
      r += b;
    }
    std::snprintf(b, sizeof b, " so%u b%u B%u al%u p%d %s]", a.stack_offset, a.bits, a.bytes, a.alignment_bytes,
                  a.partial, a.reason ? a.reason : "-");
    r += b;
  }
  return r;
}
static std::string sigRet(const ClassifiedReturn& o) {
  char b[256];
  std::string r;
  std::snprintf(b, sizeof b, "v%d r%u b%u B%u ag%d ind%d part%d uns%d %s:", o.is_void, o.reg_count, o.bits, o.bytes,
                o.aggregate, o.indirect, o.partial, o.unsupported, o.reason ? o.reason : "-");
  r += b;
  for (int k = 0; k < o.reg_count && k < (int)kMaxClassifierPieces; ++k) {
    std::snprintf(b, sizeof b, "%d.%d,", (int)o.regs[k].bank, o.regs[k].index);
    r += b;
  }
  return r;
}


static TypeDesc T(const char* name, uint32_t bits, uint32_t bytes) {
  TypeDesc t{}; t.type_name = name; t.bits = bits; t.bytes = bytes; t.returns_value = true; return t;
}
static void runArgs(const char* id, int v, TypeDesc* a, uint32_t n) {
  CallPrototype p{}; p.args = a; p.arg_count = n; p.has_args = true; p.fixed_param_count = -1;
  ClassifiedCallArgs o{}; classify_arguments((Arm64AbiVariant)v, p, o);
  std::printf("%s_v%d %s\n", id, v, sigArgs(o).c_str());
}
static void runRet(const char* id, int v, TypeDesc r) {
  CallPrototype p{}; p.has_args = true; p.fixed_param_count = -1; p.has_return = true; p.ret = r;
  ClassifiedReturn o{}; classify_call_return((Arm64AbiVariant)v, p, o);
  std::printf("%s_v%d %s abi=%s\n", id, v, sigRet(o).c_str(), abi_class_name(o.abi_class));
}
int main(int argc, char** argv) {
  const char* only = argc > 1 ? argv[1] : nullptr;
  auto want = [&](const char* id) { return !only || std::strcmp(only, id) == 0; };
  if (want("T01")) for (int v = 0; v < 3; ++v) { CallPrototype p{}; p.has_args = true; p.arg_count = 2; p.fixed_param_count = -1; ClassifiedCallArgs o{}; classify_arguments((Arm64AbiVariant)v, p, o); std::printf("T01_nullargs_v%d %s\n", v, sigArgs(o).c_str()); }
  if (want("T02")) { TypeDesc a[1] = {T("struct Big", 320, 40)}; a[0].is_aggregate = TriBool::TRUE_VAL; runArgs("T02_darwin_agg40", 1, a, 1); }
  if (want("T03")) { TypeDesc a[1] = {T("_BitInt(256)", 256, 32)}; runArgs("T03_darwin_scalar256", 1, a, 1); TypeDesc b[1] = {T("_BitInt(96)", 96, 12)}; runArgs("T03_darwin_scalar96", 1, b, 1); }
  if (want("T04")) { TypeDesc a[10]; for (int i = 0; i < 10; ++i) a[i] = T("int", 32, 0); runArgs("T04_aapcs_scalar_bytes0", 0, a, 10); }
  if (want("T05")) { TypeDesc r = T("struct F", 64, 8); r.is_aggregate = TriBool::TRUE_VAL; r.is_hfa = TriBool::INVALID; r.element_bits = 32; r.member_count = 2; runRet("T05_ret_hfa_invalid", 0, r); }
  if (want("T06")) { TypeDesc r = T("struct F", 64, 8); r.is_aggregate = TriBool::TRUE_VAL; r.is_hfa = TriBool::TRUE_VAL; r.is_hva = TriBool::TRUE_VAL; r.element_bits = 32; r.member_count = 2; runRet("T06_ret_hfa_and_hva", 0, r); }
  if (want("T07")) { static MemberDesc m[1]{}; m[0].type_name = "__int128"; m[0].bits = 128; m[0].bytes = 16; m[0].alignment = 16; TypeDesc a[2] = {T("int", 32, 4), T("struct W", 128, 16)}; a[1].is_aggregate = TriBool::TRUE_VAL; a[1].has_layout = true; a[1].members = m; a[1].member_count = 1; runArgs("T07_aapcs_member_align16", 0, a, 2); }
  if (want("T09")) { static MemberDesc m[4]{}; for (int i = 0; i < 2; ++i) { m[i].type_name = "long"; m[i].bits = 64; m[i].bytes = 8; m[i].byte_offset = 8u * i; m[i].alignment = i == 0 ? 32 : 8; } TypeDesc a[9]; for (int i = 0; i < 8; ++i) a[i] = T("long", 64, 8); a[8] = T("struct A32", 128, 16); a[8].is_aggregate = TriBool::TRUE_VAL; a[8].alignment = 32; a[8].has_layout = true; a[8].members = m; a[8].member_count = 2; runArgs("T09_darwin_stack_align32", 1, a, 9); TypeDesc b[1] = {a[8]}; runArgs("T09b_darwin_align32_first", 1, b, 1); }
  if (want("T10")) { TypeDesc sv = T("vec", 0, 0); sv.abi_class_hint = "sve"; runRet("T10_ret_sve", 0, sv); }
  if (want("T11")) { static MemberDesc m[2]{}; for (int i = 0; i < 2; ++i) { m[i].type_name = "float"; m[i].bits = 32; m[i].bytes = 8; m[i].byte_offset = 8u * i; } TypeDesc r = T("struct F", 128, 16); r.is_aggregate = TriBool::TRUE_VAL; r.is_hfa = TriBool::TRUE_VAL; r.has_layout = true; r.members = m; r.member_count = 2; runRet("T11_ret_hfa_elem_bytes_mismatch", 0, r); }
  if (want("T12")) { TypeDesc r = T("void*", 128, 16); r.is_pointer = TriBool::TRUE_VAL; runRet("T12_ret_ptr128", 0, r); }
  if (want("T13")) { static MemberDesc sub[2]{}; for (int i = 0; i < 2; ++i) { sub[i].type_name = "float"; sub[i].bits = 32; sub[i].bytes = 4; sub[i].byte_offset = 4u * i; } static MemberDesc m[2]{}; for (int i = 0; i < 2; ++i) { m[i].type_name = "struct P"; m[i].bits = 64; m[i].bytes = 8; m[i].byte_offset = 8u * i; m[i].sub_members = sub; m[i].sub_member_count = 2; } TypeDesc r = T("struct Q", 128, 16); r.is_aggregate = TriBool::TRUE_VAL; r.is_hfa = TriBool::TRUE_VAL; r.has_layout = true; r.members = m; r.member_count = 2; runRet("T13_ret_nested_hfa", 0, r); }
  if (want("T14")) { TypeDesc a[2] = {T("void*", 64, 8), T("void*", 64, 8)}; a[0].swift_role = (SwiftParamRole)7; runArgs("T14_swift_bad_role", 2, a, 2); }
  if (want("T15")) { static MemberDesc m[2]{}; m[0].type_name = "int"; m[0].bits = 0xFFFFFFF0u; m[0].bytes = 4; m[1].type_name = "int"; m[1].bits = 0x20u; m[1].bytes = 4; m[1].byte_offset = 4; TypeDesc a[1] = {T("struct O", 64, 8)}; a[0].is_aggregate = TriBool::TRUE_VAL; a[0].has_layout = true; a[0].members = m; a[0].member_count = 2; for (int v = 0; v < 3; ++v) runArgs("T15_member_bits_wrap", v, a, 1); }
  if (want("T16")) { static MemberDesc m[1]{}; m[0].type_name = "int"; m[0].bits = 32; m[0].bytes = 4; TypeDesc a[1] = {T("struct P", 64, 8)}; a[0].is_aggregate = TriBool::TRUE_VAL; a[0].has_layout = true; a[0].members = m; a[0].member_count = 1; a[0].padding_count = 1; a[0].padding = nullptr; for (int v = 0; v < 3; ++v) runArgs("T16_padding_null", v, a, 1); }
  return 0;
}
