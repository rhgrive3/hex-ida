#include <cassert>
#include <cstdio>
#include <cstring>
#include <initializer_list>
#include "decompiler/ir/ir_call_abi.hpp"
#include "decompiler/passes/arm64_ir_pipeline.hpp"

using hex::abi::CallPrototype;
using hex::abi::TypeDesc;
using hex::decompiler::passes::resolve_known_library_call_proto;

int main() {
  TypeDesc arg_buf[16]{};

  // 1) Known non-variadic allocator: malloc (and standard loader/PLT prefixes)
  const char* malloc_names[] = {
      "malloc",
      "_malloc",
      "imp.malloc",
      "plt.malloc",
      "sym.imp.malloc",
      "__imp_malloc",
      "j_malloc",
      "_malloc@PLT",
  };
  for (const char* name : malloc_names) {
    CallPrototype proto{};
    const bool ok = resolve_known_library_call_proto(name, &proto, arg_buf, 16u);
    assert(ok);
    assert(proto.has_args);
    assert(proto.arg_count == 1u);
    assert(!proto.variadic);
    assert(proto.has_return);
    assert(proto.ret.is_pointer == hex::abi::TriBool::TRUE_VAL);
  }

  // 2) Known variadic library function: printf preserves variadic flag and fixed arity
  {
    CallPrototype proto{};
    const bool ok = resolve_known_library_call_proto("printf", &proto, arg_buf, 16u);
    assert(ok);
    assert(proto.has_args);
    assert(proto.arg_count == 1u);
    assert(proto.variadic);
    assert(proto.fixed_param_count == 1);
  }

  // A genuine import carries source-level pointer evidence through ABI binding.
  for (const char* name : {"imp.lgammaf_r", "frexpf", "remquof", "modff", "sincosf"}) {
    CallPrototype proto{};
    assert(resolve_known_library_call_proto(name, &proto, arg_buf, 16u));
    hex::decomp::ir::IrCallSiteMaterialization mat{};
    hex::decomp::ir::materialize_call_abi(hex::abi::Arm64AbiVariant::AAPCS64, 0x2000u, proto, mat);
    const uint32_t idx = proto.arg_count - 1u;
    using Pointee = hex::decomp::ir::ScalarPointeeKind;
    const bool float_ptr = std::strcmp(name, "modff") == 0 || std::strcmp(name, "sincosf") == 0;
    assert(mat.args[idx].scalar_pointee == (float_ptr ? Pointee::F32 : Pointee::I32));
  }
  {
    CallPrototype proto{};
    assert(!resolve_known_library_call_proto("lgammaf_r", &proto, arg_buf, 16u));
    assert(!resolve_known_library_call_proto("j0f", &proto, arg_buf, 16u));
    assert(resolve_known_library_call_proto("plt.j0f", &proto, arg_buf, 16u));
    assert(proto.arg_count == 1u && proto.args[0].bits == 32u);
    assert(resolve_known_library_call_proto("j0f", &proto, arg_buf, 16u, true));
    assert(proto.arg_count == 1u && proto.args[0].bits == 32u);
    assert(resolve_known_library_call_proto("lgammaf_r", &proto, arg_buf, 16u, true));
    assert(proto.arg_count == 2u && std::strcmp(proto.args[1].type_name, "int *") == 0);
  }

  // B5-003: honor import decoration without treating arbitrary locals
  // with the same name as a verified library function.
  for (auto name : {"plt._j0f@PLT", "j__j1f", "__imp__y1f@LIBM"}) {
    CallPrototype proto{};
    assert(resolve_known_library_call_proto(name, &proto, arg_buf, 16u));
    assert(!proto.library_proto && proto.arg_count == 1u && proto.args[0].bits == 32u);
  }
  {
    CallPrototype proto{};
    assert(!resolve_known_library_call_proto("_lgammaf_r", &proto, arg_buf, 16u));
    assert(resolve_known_library_call_proto("_lgammaf_r@LIBM", &proto, arg_buf, 16u, true));
    assert(proto.library_proto && proto.arg_count == 2u);
    assert(!resolve_known_library_call_proto("plt._j0f_suffix", &proto, arg_buf, 16u));
  }

  // 3) Negative tests: unknown sub_* or user symbols must NEVER fabricate a prototype
  const char* unknown_names[] = {
      nullptr,
      "",
      "sub_401000",
      "sub_100004000",
      "imp.sub_401000",
      "my_custom_user_fn",
  };
  for (const char* name : unknown_names) {
    CallPrototype proto{};
    const bool ok = resolve_known_library_call_proto(name, &proto, arg_buf, 16u);
    assert(!ok);
  }

  std::printf("test_known_sigs_call_abi_native: ALL PASS\n");
  return 0;
}
