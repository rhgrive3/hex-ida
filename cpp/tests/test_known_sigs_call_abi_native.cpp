#include <cassert>
#include <cstdio>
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
