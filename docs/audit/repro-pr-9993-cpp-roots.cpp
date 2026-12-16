// B8/63: drive real typed prototype materialization + root packing.
#include <cassert>
#include <cstdio>
#include "decompiler/ir/ir_decompile.cpp"

using namespace hex::decompiler::ir;
using namespace hex::abi;
static bool resolve(void* user, uint64_t, uint32_t, CallPrototype* out) {
  *out = *static_cast<CallPrototype*>(user);
  return true;
}

alignas(16) static unsigned char bytes[4u * 1024u * 1024u];
static void check_liveness(CallArgRootCtx& ctx, unsigned swift, unsigned fp) {
  // Three non-input GP constants and three distinct vector arguments.
  constexpr uint32_t words[] = {0xD2800034u, 0xD2800055u, 0xD2800076u,
      0x9E670084u,0x9E6700A5u,0x9E6700C6u, 0x94000004u,0xD65F03C0u};
  hex::Arena arena;
  arena.init_fixed(bytes,sizeof(bytes));
  SsaBuildOptions opts{};
  opts.call_arg_roots_user = &ctx;
  opts.call_arg_roots = resolve_call_arg_roots;
#if PHASE == 2
  opts.call_arg_roots_v2 = resolve_call_arg_roots_v2;
#endif
  SsaFunction fn{};
  auto st = build_and_optimize_arm64_ssa(arena,words,8,0x2000,&opts,&fn);
  assert(st == HEX_OK && fn.num_call_snaps == 1);
  const auto& shot = fn.call_snaps[0];
  auto live = [&](uint32_t id) {
    assert(id != kNoVal && id < fn.num_insts);
    return !fn.insts[id].dead;
  };
  for (unsigned k = 0; k < 3; ++k) {
    assert(live(shot.gp[20+k]) == (swift && PHASE != 0));
    assert(live(shot.vec[4+k]) == ((swift && PHASE == 0) || fp > k+4));
  }
}
int main() {

  unsigned cases = 0, aliases = 0;
  for (unsigned swift = 0; swift < 2; ++swift) {
    for (unsigned gp = 0; gp <= 8; ++gp) {
      for (unsigned fp = 0; fp <= 8; ++fp) {
        TypeDesc args[16]{};
        for (unsigned i = 0; i < gp + fp; ++i) {
          args[i].type_name = i < gp ? "uint64_t" : "double";
          args[i].bits = 64; args[i].bytes = 8;
        }
        CallPrototype proto{};
        proto.has_args = true; proto.args = args;
        proto.arg_count = gp+fp; proto.fixed_param_count = -1;
        SsaCallProtoLookup lookup{resolve,&proto};
        CallArgRootCtx ctx{swift ? Arm64AbiVariant::DARWIN_SWIFT_ARM64 : Arm64AbiVariant::AAPCS64,
                           &lookup};
        const auto mask = resolve_call_arg_roots(&ctx,1,0x1000);
        const auto g = (1ULL << gp) - 1, f = (1ULL << fp) - 1;
        constexpr unsigned fshift = PHASE == 2 ? 32 : 16;
        constexpr unsigned sshift = PHASE == 1 ? 24 : 20;
        assert(mask == (g | (f << fshift) | (swift ? 7ULL << sshift : 0)));
        aliases += ((mask >> fshift) & 255u) != f;
#if PHASE == 2
        SsaBuildOptions::SsaCallArgRootInfo info{};
        assert(resolve_call_arg_roots_v2(&ctx,1,0x1000,&info));
        assert(info.proto_known && info.reg_mask == mask);
        static_assert(SsaBuildOptions::kCallArgRootVecShift == 32 && kCallSnapGpRegs > 22);
#endif
        if (gp == 0) check_liveness(ctx,swift,fp);
        proto.has_args = false;
        assert(!resolve_call_arg_roots(&ctx,1,0x1000));
        ++cases;
      }
    }
  }
  std::printf("63 phase=%d cases=%u spurious-vector-masks=%u\n", PHASE, cases, aliases);
  assert(cases == 162 && aliases == (PHASE == 0 ? 63u : 0u));
}
