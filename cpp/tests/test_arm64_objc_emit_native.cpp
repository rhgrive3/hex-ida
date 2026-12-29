#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"
#include "decompiler/user_context.hpp"
#include "decompiler/known_call_sigs_table.hpp"

extern "C" uint32_t hex_engine_decompile_get_loss_flags(void);

namespace {

std::string decompile_ir(const uint32_t* words, uint32_t count, uint64_t base,
                         const char* name) {
  assert(hex_engine_init() == HEX_OK);
  const uint32_t nlen = name ? static_cast<uint32_t>(std::strlen(name)) : 0u;
  assert(hex_engine_decompile_arm64(words, count, base, name, nlen, HEX_EMIT_FLAG_NONE) == HEX_OK);
  assert(hex_engine_decompile_last_tier() == HEX_DECOMP_TIER_PASS_IR_PIPELINE);
  const char* txt = hex_engine_decompile_get_text_ptr();
  const uint32_t len = hex_engine_decompile_get_text_len();
  assert(txt != nullptr && len > 0u);
  const std::string out(txt, len);
  int p = 0, b = 0;
  for (char c : out) {
    if (c == '(') ++p; else if (c == ')') { --p; assert(p >= 0); }
    if (c == '{') ++b; else if (c == '}') { --b; assert(b >= 0); }
  }
  assert(p == 0 && b == 0);
  return out;
}

// REG-ARM64-SPILL-DIAMOND: clamp_hp's non-negative path uses W1
// and W2 as temporaries. The caller's former HP in W1 is not an input.
void test_word_diamond() {
  constexpr uint64_t target = 0x938;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  uint32_t body[] = {0xd10043ffu, 0xb9000fe0u, 0xb9400fe0u, 0x7100001fu, 0x540000ebu,
                     0xb9400fe2u, 0xb9400fe1u, 0x52800c80u, 0x7101905fu, 0x1a80d020u,
                     0x14000002u, 0x52800000u, 0x910043ffu, 0xd65f03c0u};
  const uint32_t caller[] = {0xa9be7bfdu, 0x910003fdu, 0xf9000fe0u, 0xb90017e1u,
                             0xf9400fe0u, 0xb9400001u, 0xb94017e0u, 0x4b000020u,
                             0x97ffff83u, 0x2a0003e1u, 0xf9400fe0u, 0xb9000001u,
                             0xf9400fe0u, 0xb9400000u, 0xa8c27bfdu, 0xd65f03c0u};
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, body, 14u) == HEX_ERR_UNSUPPORTED);
  assert(hex_engine_user_ctx_add_name(target, "clamp_hp", 8u) == HEX_OK);
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, body, 14u) == HEX_OK);
  const auto* proto = ctx.lookup_call_proto(target);
  assert(proto && proto->arg_count == 1u && proto->leaf_gp_writes == 6u);
  for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_FOLD_GLOBALS), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C)}) {
    assert(hex_engine_decompile_arm64(caller, 16u, 0xb0c, "apply_damage", 12u, flags) == HEX_OK);
    const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    const auto call = c.find("= clamp_hp(");
    assert(call != std::string::npos);
    const auto expression = c.substr(call, c.find(';', call) - call);
    assert(expression.find(" - ") != std::string::npos && expression.find(',') == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    for (uint32_t r = 1u; r <= 3u; ++r) {
      const uint32_t tail[] = {0xa9bf7bfdu, 0x52800080u | r, 0x12800000u, 0x97ffff88u,
                               0x8b000000u | (r << 16u), 0xa8c17bfdu, 0xd65f03c0u};
      const auto status = hex_engine_decompile_arm64(tail, 7u, 0xb0c, "entry", 5u, flags);
      if (r < 3u) {
        assert(status == HEX_ERR_UNSUPPORTED);  // X1 and X2 depend on the branch
      } else {
        assert(status == HEX_OK);
        const std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
        assert(out.find(" + (uint64_t)4;") != std::string::npos);
      }
    }
  }
  // REG-ARM64-DIAMOND-PAIR: the other arm now also defines X1. A
  // label alone cannot rule out a pair when the caller reads X0 + X1.
  // X2 is still written on only one arm.
  const uint32_t pair[] = {0xd10043ffu, 0xb9000fe0u, 0xb9400fe0u, 0x7100001fu, 0x540000ebu,
                           0xb9400fe2u, 0xb9400fe1u, 0x52800c80u, 0x7101905fu, 0x1a80d020u,
                           0x14000003u, 0x52800000u, 0x528000a1u, 0x910043ffu, 0xd65f03c0u};
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, pair, 15u) == HEX_OK);
  for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_FOLD_GLOBALS), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C),
                         uint32_t(HEX_EMIT_FLAG_SWIFT_ABI)}) {
    uint32_t use[] = {0xa9bf7bfdu, 0x52800081u, 0x12800000u, 0x97ffff88u,
                      0x8b010000u, 0xa8c17bfdu, 0xd65f03c0u};
    assert(hex_engine_decompile_arm64(use, 7u, 0xb0c, "entry", 5u, flags) == HEX_OK);
    const std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert(out.find("hex_ret_gp2_t") != std::string::npos);
    assert(out.find(".r0") != std::string::npos && out.find(".r1") != std::string::npos);
    use[4] = 0x8b020000u;  // ADD X0,X0,X2
    assert(hex_engine_decompile_arm64(use, 7u, 0xb0c, "entry", 5u, flags) == HEX_ERR_UNSUPPORTED);
  }
  // #10208: a Swift triple is still possible if both arms define X2.
  uint32_t triple[16]{};
  std::memcpy(triple, pair, 13u * sizeof(uint32_t));
  triple[10] = 0x14000004u;  // B to the shared frame teardown
  triple[13] = 0x528000c2u;  // MOV W2,#6
  triple[14] = pair[13];
  triple[15] = pair[14];
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, triple, 16u) == HEX_OK);
  const uint32_t use_third[] = {0xa9bf7bfdu, 0x52800081u, 0x12800000u, 0x97ffff88u,
                                0x8b020000u, 0xa8c17bfdu, 0xd65f03c0u};
  assert(hex_engine_decompile_arm64(use_third, 7u, 0xb0c, "entry", 5u, HEX_EMIT_FLAG_SWIFT_ABI) == HEX_OK);
  const std::string swift(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  assert(swift.find("hex_ret_gp3_t") != std::string::npos && swift.find(".r2") != std::string::npos);
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_name(target, "clamp_hp", 8u) == HEX_OK);
  auto reject = [&](unsigned i, uint32_t word) {
    const uint32_t saved = body[i];
    body[i] = word;
    assert(hex_engine_user_ctx_infer_arm64_leaf(target, body, 14u) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
    body[i] = saved;
  };
  reject(3u, 0x11000000u);   // branch depends on incoming flags
  reject(4u, 0x54ffffebu);   // backward edge
  reject(10u, 0x14000003u);  // skips frame teardown
  reject(11u, 0x2a0103e0u);  // W1 defined only on the other path
  reject(11u, 0xb94013e0u);  // incoming stack argument
  body[5] = 0xb9000be0u;     // slot initialized only on the other path
  reject(11u, 0xb9400be0u);
  hex_engine_user_ctx_reset();
}

// REG-ARM64-SPILL-ARGS. The two local reloads in this -O0 ELF leaf
// overwrite W1/W0. X2, used for a buffer copy in the caller, is unrelated.
void test_spilled_word_leaf() {
  constexpr uint64_t target = 0x4100;
  constexpr uint32_t ret = 0xd65f03c0u;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  auto bind = [&](uint32_t index, uint32_t replacement) {
    hex_engine_user_ctx_reset();
    uint32_t body[] = {0xd10043ffu, 0xb9000fe0u, 0xb9000be1u, 0xb9400fe1u,
                       0xb9400be0u, 0x0b000020u, 0x910043ffu, ret};
    body[index] = replacement;
    return hex_engine_user_ctx_infer_arm64_leaf(target, body, 8u);
  };
  assert(bind(7, ret) == HEX_OK);
  const auto* proto = ctx.lookup_call_proto(target);
  assert(proto && proto->arg_count == 2u);
  assert(proto->leaf_evidence && proto->leaf_gp_writes == 2u);  // LDR W1
  assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
  const uint32_t caller[] = {0xa9bf7bfdu, 0x52800122u, 0x52800081u, 0x52800060u,
                             0x9400003cu, 0xa8c17bfdu, ret};
  const auto forwarded = decompile_ir(caller, 7u, 0x4000, "entry");
  assert(forwarded.find("combine(3, 4)") != std::string::npos);
  assert(forwarded.find("extern void combine(") == std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  // REG-ARM64-SPILL-PAIR: a leaf can spill W0/W1 and return two updated
  // registers. The input summary must not force a scalar result or forward
  // the old W1. The caller consumes both X0 and X1 after the BL.
  const uint32_t pair[] = {0xd10043ffu, 0xb9000fe0u, 0xb9000be1u, 0xb9400fe0u, 0xb9400be1u,
                           0x11001400u, 0x11001c21u, 0x910043ffu, ret};
  const uint32_t use_pair[] = {0xa9bf7bfdu, 0x52800122u, 0x52800081u, 0x52800060u,
                               0x9400003cu, 0x8b010000u, 0xa8c17bfdu, ret};
  hex_engine_user_ctx_reset();
  assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, pair, 9u) == HEX_OK);
  for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_FOLD_GLOBALS), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C)}) {
    assert(hex_engine_decompile_arm64(use_pair, 8u, 0x4000, "entry", 5u, flags) == HEX_OK);
    const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    assert(c.find("hex_ret_gp2_t") != std::string::npos);
    assert(c.find("combine)(3, 4)") != std::string::npos);
    assert(c.find(".r0") != std::string::npos && c.find(".r1") != std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
  assert(ctx.lookup_call_proto(target)->ret_kind == hex_known_sigs::RET_NONE);

  // REG-ARM64-SPILL-TAIL: BL consumes only W0. Using an apparent pair
  // result instead of the caller's preserved X1 lost the constant 4.
  // For X2..X7 the leaf also overwrites W1, so all-or-none preservation
  // would be wrong even though the observed register is untouched.
  for (uint32_t r = 1u; r <= 7u; ++r) {
    const uint32_t tmp = r == 1u ? 0u : 1u;
    const uint32_t scalar[] = {0xd10043ffu, 0xb9000fe0u, 0xb9400fe0u | tmp,
                               0x11001400u | (tmp << 5u), 0x910043ffu, ret};
    const uint32_t use_tail[] = {0xa9bf7bfdu, 0x52800122u, 0x52800080u | r, 0x52800060u,
                                 0x9400003cu, 0x8b000000u | (r << 16u), 0xa8c17bfdu, ret};
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
    assert(hex_engine_user_ctx_infer_arm64_leaf(target, scalar, 6u) == HEX_OK);
    for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_FOLD_GLOBALS), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C)}) {
      assert(hex_engine_decompile_arm64(use_tail, 8u, 0x4000, "entry", 5u, flags) == HEX_OK);
      const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
      assert(c.find("combine(3)") != std::string::npos);
      assert(c.find(" + (uint64_t)4;") != std::string::npos);
      assert(c.find(".r1") == std::string::npos);
    }
    // Replacing the inferred prototype with an external record clears
    // all private preservation evidence, even with the same flag bits.
    const auto pe = *ctx.lookup_call_proto(target);
    assert(hex_engine_user_ctx_add_call_proto(target, pe.arg_count, pe.ret_kind, pe.proto_flags,
                                              pe.arg_kinds, pe.arg_count) == HEX_OK);
    assert(!ctx.lookup_call_proto(target)->leaf_evidence);
    assert(ctx.lookup_call_proto(target)->leaf_gp_writes == 0u);
  }

  assert(bind(5, 0x0b020020u) == HEX_OK);  // ADD W0,W1,W2 really reads W2
  assert(ctx.lookup_call_proto(target)->arg_count == 3u);
  assert(bind(2, 0xb9000be2u) == HEX_ERR_UNSUPPORTED);  // hole at W1
  assert(bind(3, 0xb94013e1u) == HEX_ERR_UNSUPPORTED);  // entry SP
  assert(bind(3, 0xb94003e1u) == HEX_ERR_UNSUPPORTED);  // uninitialized slot
  assert(bind(3, 0xb9400001u) == HEX_ERR_UNSUPPORTED);  // nonlocal load
  assert(bind(3, 0xf94007e1u) == HEX_ERR_UNSUPPORTED);  // wider load
  assert(bind(3, 0xb84047e1u) == HEX_ERR_UNSUPPORTED);  // post-index
  assert(bind(3, 0xb9400ff3u) == HEX_ERR_UNSUPPORTED);  // clobbers X19
  assert(bind(5, 0x94000042u) == HEX_ERR_UNSUPPORTED);  // nested call
  assert(bind(6, 0x910083ffu) == HEX_ERR_UNSUPPORTED);  // unbalanced SP
  assert(!ctx.lookup_call_proto(target));
  hex_engine_user_ctx_reset();
}

void test_leaf_memory_inputs() {
  using namespace hex_known_sigs;
  constexpr uint64_t target = 0x4100;
  constexpr uint32_t ret = 0xd65f03c0u;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  auto bind = [&](const uint32_t* body, uint32_t n) {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(target, "helper", 6u) == HEX_OK);
    return hex_engine_user_ctx_infer_arm64_leaf(target, body, n);
  };

  // REG-ARM64-LEAF-CCMP: LDR W8,[X0]; SUB W9,W8,#1; CMP W8,#2;
  // CCMP W9,#30,#0,HS; CSET W0,LO. The immediate is not an input.
  uint32_t test[] = {0xb9400008u, 0x51000509u, 0x7100091fu, 0x7a5e2920u, 0x1a9f27e0u, ret};
  assert(bind(test, 6u) == HEX_OK);
  auto* proto = ctx.lookup_call_proto(target);
  assert(proto && proto->leaf_evidence && proto->arg_count == 1u);
  assert(proto->ret_kind == RET_UINT);
  test[1] = 0x51000513u;  // W19 clobber, even when the comparison itself uses only W8.
  test[3] = 0x7a5e2900u;
  assert(bind(test, 6u) == HEX_ERR_UNSUPPORTED);
  test[1] = 0x51000509u;
  test[3] = 0x7a412120u;  // CCMP W9,W1,#0,HS
  assert(bind(test, 6u) == HEX_OK);
  assert(ctx.lookup_call_proto(target)->arg_count == 2u);
  for (uint32_t bad : {0x7a422120u, 0x7a532120u, 0x7a4b2120u}) { // hole, W19, uninitialized W11
    test[3] = bad;
    assert(bind(test, 6u) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  test[3] = 0x7a5e2920u;
  test[2] = 0xd503201fu;  // CCMP now depends on incoming NZCV.
  assert(bind(test, 6u) == HEX_ERR_UNSUPPORTED);

  // REG-ARM64-LEAF-COPY: a deliberately different layout from the
  // original three-byte copies. X2 is read after a store through X8.
  uint32_t copy[] = {
    0x52800088u, 0x8b080008u, 0x79400029u, 0x79000109u,
    0x3940084au, 0x3900080au, ret};
  assert(bind(copy, 7u) == HEX_OK);
  proto = ctx.lookup_call_proto(target);
  assert(proto && proto->leaf_evidence && proto->arg_count == 3u && proto->ret_kind == RET_NONE);
  assert(!proto->leaf_gp_defined && !proto->leaf_gp_writes);
  for (uint32_t i = 0; i < 3; ++i) assert(proto->arg_kinds[i] == PK_PTR);
  const uint32_t caller[] = {0xa9bf7bfdu, 0xd28000e0u, 0xd2800101u, 0x9400003du, 0xa8c17bfdu, ret};
  const auto text = decompile_ir(caller, 6u, 0x4000, "caller");
  assert(text.find("helper(") != std::string::npos && text.find("a3)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  for (uint32_t bad : {0x3940086au,  // X3, gap at X2
                       0x39400beau,  // SP
                       0x39400a6au,  // X19
                       0x394008eau,  // X7, gap
                       0x3940096au,  // undefined X11
                       0x3840144au,  // post-index writes X2
                       0x39400841u,  // clobbers W1
                       0x39400853u,  // clobbers W19
                       0x3d40084au,  // FP/SIMD
                       0x94000008u}) {
    copy[4] = bad;
    assert(bind(copy, 7u) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  copy[4] = 0x3940084au;
  copy[5] = 0x3900080bu;  // store of uninitialized W11
  assert(bind(copy, 7u) == HEX_ERR_UNSUPPORTED);
  hex_engine_user_ctx_reset();
}

void test_leaf_address_inputs() {
  using namespace hex_known_sigs;
  constexpr uint64_t target = 0x4100;
  constexpr uint32_t ret = 0xd65f03c0u;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  auto bind = [&](const uint32_t* body, uint32_t n) {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(target, "helper", 6u) == HEX_OK);
    return hex_engine_user_ctx_infer_arm64_leaf(target, body, n);
  };
  // REG-ARM64-LEAF-ADDRESS: ADRP X0; ADD X0,X0,#1304; MOV X1,#0.
  // A caller may use both result words. Neither was an input.
  const uint32_t address[] = {0xf0009a00u, 0x91146000u, 0xd2800001u, ret};
  assert(bind(address, 4u) == HEX_OK);
  const auto* proto = ctx.lookup_call_proto(target);
  assert(proto && proto->leaf_evidence && !proto->arg_count && proto->ret_kind == RET_NONE);
  assert(proto->leaf_gp_writes == 2u && proto->leaf_gp_defined == 2u);
  const uint32_t pair[] = {0xa9bf7bfdu, 0x9400003fu, 0x8b010000u, 0xa8c17bfdu, ret};
  const auto use = decompile_ir(pair, 5u, 0x4000, "parent");
  assert(use.find("hex_ret_gp2_t") != std::string::npos);
  assert(use.find(".r0") != std::string::npos && use.find(".r1") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  const uint32_t prepared[] = {0xa9bf7bfdu, 0xd2800000u, 0x9400003eu, 0xa8c17bfdu, ret};
  assert(decompile_ir(prepared, 5u, 0x4000, "parent").find("return helper();") != std::string::npos);
  const uint32_t single[] = {address[0], address[1], ret};
  assert(bind(single, 3u) == HEX_OK);
  proto = ctx.lookup_call_proto(target);
  assert(proto && !proto->arg_count && !proto->leaf_gp_writes && !proto->leaf_gp_defined);
  for (const uint32_t last : {0xf2800001u,  // MOVK reads the old X1
                              0xd2800002u,  // writes a different register
                              0x94000001u}) {  // nested call
    const uint32_t other[] = {address[0], address[1], last, ret};
    assert(bind(other, 4u) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  const uint32_t incoming[] = {address[0], 0x91146020u, address[2], ret};  // ADD X0,X1,#1304
  assert(bind(incoming, 4u) == HEX_ERR_UNSUPPORTED);
  hex_engine_user_ctx_reset();
}

// PR #10016: a caller writes only register zero. The callee consumes
// the next incoming register too, which a scan of caller writes misses.
void test_leaf_call_evidence() {
  using namespace hex_known_sigs;
  constexpr uint64_t target = 0x4100;
  constexpr uint32_t ret = 0xd65f03c0u;
  auto& ctx = hex::decompiler::get_user_decompile_context();
  auto bind = [&](uint32_t first) {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(target, "combine", 7u) == HEX_OK);
    const uint32_t body[] = {first, ret, 0x94000042u};  // next function is out of scope
    return hex_engine_user_ctx_infer_arm64_leaf(target, body, 3u);
  };
  const uint32_t gp[] = {0xd2800020u, 0x9400003fu, ret};  // mov x0,#1; bl; ret
  // REG-10194-GETTER: a global load is independent of the caller's arguments.
  hex_engine_user_ctx_reset();
  const uint32_t getter[] = {0x90009648u, 0xf9415d00u, ret};
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, getter, 3u) == HEX_OK);
  assert(ctx.lookup_call_proto(target)->arg_count == 0u);
  assert(ctx.lookup_call_proto(target)->leaf_evidence);
  assert(hex_engine_user_ctx_add_name(target, "readGlobal", 10u) == HEX_OK);
  const uint32_t caller[] = {0xa9bf7bfdu, 0x910003fdu, 0x9400003eu,
                             0xf9400008u, 0xf9400d01u, 0xa8c17bfdu, 0xd61f0020u};
  const auto output = decompile_ir(caller, 7, 0x4000, "-[App background:]");
  assert(output.find("readGlobal()") != std::string::npos);
  hex_engine_user_ctx_reset();
  for (uint32_t load : {0xf9415c00u, 0xf9415d01u, 0xf9015d00u, 0xb9415d00u}) {
    const uint32_t other[] = {getter[0], load, ret};
    assert(hex_engine_user_ctx_infer_arm64_leaf(target, other, 3u) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  assert(bind(0x8b010000u) == HEX_OK);  // add x0,x0,x1
  assert(decompile_ir(gp, 3, 0x4000, "parent").find("combine(1, a2)") != std::string::npos);
  assert(hex_engine_decompile_get_loss_flags() == HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  // Review 4927999935: the same add can update only the first field
  // of a pair. The parent consumes the untouched second field after BL.
  for (uint32_t add : {0x8b010000u, 0x1e212800u, 0x1e612800u}) {
    assert(bind(add) == HEX_OK);
    const uint32_t use[] = {0xa9bf7bfdu, 0x9400003fu, add, 0xa8c17bfdu, ret};
    for (uint32_t flags : {uint32_t(HEX_EMIT_FLAG_NONE), uint32_t(HEX_EMIT_FLAG_RECOMPILE_C)}) {
      assert(hex_engine_decompile_arm64(use, 5, 0x4000, "parent", 6, flags) == HEX_OK);
      const std::string c(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
      assert(c.find(add == 0x8b010000u ? " + a2;" : " + fa2;") != std::string::npos);
      assert(hex_engine_decompile_get_loss_flags() == HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    }
    // Even matching user-supplied kinds and flag bits do not prove
    // that the implementation of another target preserves X1/D1/S1.
    const auto pe = *ctx.lookup_call_proto(target);
    assert(hex_engine_user_ctx_add_call_proto(target, pe.arg_count, pe.ret_kind, 0,
                                              pe.arg_kinds, pe.arg_count) == HEX_OK);
    assert(!ctx.lookup_call_proto(target)->leaf_evidence);
    assert(hex_engine_decompile_arm64(use, 5, 0x4000, "parent", 6,
                                     HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
  }
  assert(bind(0xf9400000u) == HEX_OK);  // ldr x0,[x0] reads the address
  assert(ctx.lookup_call_proto(target)->arg_count == 1u);
  for (bool single : {true, false}) {
    const uint32_t add = single ? 0x1e212800u : 0x1e612800u;
    const uint32_t fp[] = {single ? 0x1e2e1000u : 0x1e6e1000u, 0x9400003fu, ret};
    assert(bind(add) == HEX_OK);  // fadd s0,s0,s1 or fadd d0,d0,d1
    for (bool declared : {false, true}) {
      if (declared) {
        const uint8_t kind = single ? PK_FLOAT : PK_DOUBLE;
        const uint8_t kinds[] = {kind, kind};
        assert(hex_engine_user_ctx_add_call_proto(target, 2, single ? RET_FLOAT : RET_DOUBLE,
                                                  0, kinds, 2) == HEX_OK);
        const uint32_t other[] = {0x91000400u, ret};
        assert(hex_engine_user_ctx_infer_arm64_leaf(target, other, 2) == HEX_ERR_UNSUPPORTED);
      }
      const auto text = decompile_ir(fp, 3, 0x4000, "parent");
      assert(text.find(single ? "float parent(" : "double parent(") != std::string::npos);
      assert(text.find(single ? "combine(1.0f, " : "combine(1.0, ") != std::string::npos);
      assert(text.find(single ? "(uint32_t)fa2" : "(uint64_t)fa2") != std::string::npos);
      assert(hex_engine_decompile_get_loss_flags() == (declared ? 0u : HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
    }
  }
  for (uint32_t invalid : {0x8b020000u,  // X2 with a hole at X1
                           0xf94003e0u,  // incoming stack
                           0x8b130000u,  // saved X19
                           0x8b080000u,  // indirect result X8
                           0x94000042u,  // nested call
                           0xf8408420u,  // ldr x0,[x1],#8
                           0x8b010009u}) {  // no result written
    assert(bind(invalid) == HEX_ERR_UNSUPPORTED);
    assert(!ctx.lookup_call_proto(target));
  }
  assert(bind(0x5a9f3000u) == HEX_ERR_UNSUPPORTED);  // CSINV uses incoming flags
  const uint32_t predicated[] = {0x11006408u, 0x7100791fu, 0x5a9f3000u, ret};
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, predicated, 4) == HEX_OK);
  assert(ctx.lookup_call_proto(target)->arg_count == 1u);
  hex_engine_user_ctx_reset();
  const uint32_t partial[] = {0x8b010000u};
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, partial, 1) == HEX_ERR_UNSUPPORTED);
  assert(hex_engine_user_ctx_infer_arm64_leaf(target, partial, 65) == HEX_ERR_INVALID_ARG);
  assert(!ctx.lookup_call_proto(target));
  hex_engine_user_ctx_reset();
}

// REG-OBJC-VOID-IMP: a forwarded register is never evidence of a third
// source parameter, but a genuine read still needs its original binding.
void test_void_method_display() {
  hex_engine_user_ctx_reset();
  constexpr char name[] = "-[Controller didLoad]";
  constexpr uint32_t display = HEX_EMIT_FLAG_FOLD_GLOBALS | HEX_EMIT_FLAG_OBJC_VOID_METHOD;
  auto emit = [&](const uint32_t* words, uint32_t n, uint32_t flags) {
    assert(hex_engine_decompile_arm64(words, n, 0x1025c0000, name, sizeof(name) - 1u, flags) == HEX_OK);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  const uint32_t body[] = {0xd100c3ff, 0xa9014ff4, 0xa9027bfd, 0x910083fd, 0xaa0003f3,
                           0x90000088, 0xf9438508, 0xa90023e0, 0x90000088, 0xf942bd01,
                           0x910003e0, 0x94000040, 0x90000088, 0xb98ef508, 0x38286a7f,
                           0xa9427bfd, 0xa9414ff4, 0x9100c3ff, 0xd65f03c0};
  const auto shown = emit(body, 19, display);
  assert(shown.find("void __Controller_didLoad_(id self, SEL _cmd)") != std::string::npos);
  assert(shown.find("return ") == std::string::npos);
  assert(shown.find("a3") == std::string::npos);
  assert(shown.find("*(uint64_t*)unk_1025D0578") != std::string::npos);
  assert(shown.find("(uint64_t)self") != std::string::npos);
  assert(shown == emit(body, 19, display));
  const auto original = emit(body, 19, HEX_EMIT_FLAG_FOLD_GLOBALS);
  assert(original.find("return v") != std::string::npos && original.find("a3") != std::string::npos);
  const uint32_t use_x2[] = {0xf9000002, 0xd65f03c0};  // str x2,[x0]; ret
  assert(emit(use_x2, 2, display) == emit(use_x2, 2, HEX_EMIT_FLAG_FOLD_GLOBALS));
  const uint32_t use_x1[] = {0xf9000001, 0xd65f03c0};  // str x1,[x0]; ret
  assert(emit(use_x1, 2, display).find("(uint64_t)_cmd") != std::string::npos);
  assert(emit(use_x1, 2, display | HEX_EMIT_FLAG_RECOMPILE_C) ==
         emit(use_x1, 2, HEX_EMIT_FLAG_RECOMPILE_C));
  assert(emit(use_x1, 2, HEX_EMIT_FLAG_OBJC_VOID_METHOD) == emit(use_x1, 2, HEX_EMIT_FLAG_NONE));
}

}  // namespace

int main() {
  // 1. ObjC getter returning constant 42: `-[Foo count]`
  {
    const uint32_t w[8] = {
        0xD10043FFu, 0xAA0003E8u, 0xB9000FE8u, 0xAA0103E8u,
        0xB9000BE8u, 0x52800540u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 8u, 0x1000ULL, "-[Foo count]");
    assert(c.find("42") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. ObjC method returning constant 7: `-[Bar value]`
  {
    const uint32_t w[8] = {
        0xD10043FFu, 0xAA0003E8u, 0xB9000FE8u, 0xAA0103E8u,
        0xB9000BE8u, 0x528000E0u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 8u, 0x2000ULL, "-[Bar value]");
    assert(c.find("7") != std::string::npos);
  }
  // 3. PACIBSP prologue ObjC method
  {
    const uint32_t w[9] = {
        0xD503237Fu,  // pacibsp
        0xD10043FFu, 0xAA0003E8u, 0xB9000FE8u, 0xAA0103E8u,
        0xB9000BE8u, 0x52800540u, 0x910043FFu, 0xD65F03C0u};
    // The body may look ordinary, but returning complete C after erasing
    // the signed LR write is not sound. Ordinary getters above still pass.
    constexpr char name[] = "+[Baz sharedCount]";
    assert(hex_engine_decompile_arm64(w, 9u, 0x3000ULL, name, sizeof(name) - 1u,
                                      HEX_EMIT_FLAG_RECOMPILE_C) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
    // Display shows the signing by name (REG-DISPLAY-UNMODELED-NAMED).
    const std::string c = decompile_ir(w, 9u, 0x3000ULL, name);
    assert(c.find("__hex_pacibsp(") != std::string::npos && c.find("return 42;") != std::string::npos);
  }
  // The linker stub loads the selector into x1, so the three method
  // arguments are the distinct values in x2-x4. An arbitrary x1 is not
  // an argument and cannot displace the x4 value.
  constexpr char stub[] = "_objc_msgSend$versionMajor:minor:micro:";
  constexpr uint64_t base = 0x4000ULL;
  constexpr uint64_t stub_addr = 0x4100ULL;
  {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u, 0xD2800124u,
      0x9400003Bu, 0xD65F03C0u,
    };  // mov x0,#1; mov x1,#99; mov x2,#7; mov x3,#8; mov x4,#9; bl stub; ret
    const std::string c = decompile_ir(w, sizeof(w) / sizeof(w[0]), base, "version_call");
    assert(c.find("[1 versionMajor:7 minor:8 micro:9]") != std::string::npos);
    assert(c.find("versionMajor:99") == std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
  }
  // Matching inferred shapes can preserve diagnostic inputs but do not prove
  // the method's ABI. The same explicit prototype remains a positive control.
  {
    constexpr uint8_t gp = hex_known_sigs::PK_UINT64;
    constexpr uint8_t arg_kinds[] = {gp, gp, gp, gp, gp};
    constexpr uint32_t kCallerInferred = 2u;
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u, 0xD2800124u,
      0x9400003Bu, 0xD65F03C0u,
    };
    for (const uint32_t flags : {kCallerInferred, 0u}) {
      hex_engine_user_ctx_reset();
      assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
      assert(hex_engine_user_ctx_add_call_proto(stub_addr, sizeof(arg_kinds),
                                                hex_known_sigs::RET_UINT64, flags,
                                                arg_kinds, sizeof(arg_kinds)) == HEX_OK);
      const std::string c = decompile_ir(w, sizeof(w) / sizeof(w[0]), base, "version_call");
      assert(c.find("[1 versionMajor:7 minor:8 micro:9]") != std::string::npos);
      const uint32_t loss = hex_engine_decompile_get_loss_flags();
      assert(loss == (flags ? HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS : 0u));
    }
  }
  // #10201: the bridge sees just the X0 prefix when a stub supplies X1.
  // A declared one-argument prototype is still incompatible with foo:.
  {
    constexpr char imported[] = "imp___stubs___objc_msgSend$foo:";
    constexpr uint8_t gp = hex_known_sigs::PK_UINT64;
    constexpr uint32_t kCallerInferred = 2u;
    const uint32_t w[] = {0xd2800020u, 0xd2800062u, 0x9400003eu, 0xd65f03c0u};
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, imported, sizeof(imported) - 1u) == HEX_OK);
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 1, hex_known_sigs::RET_UINT64,
                                              kCallerInferred, &gp, 1) == HEX_OK);
    const std::string c = decompile_ir(w, 4, base, "caller");
    assert(c.find("[1 foo:3]") != std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 1, hex_known_sigs::RET_UINT64,
                                              0, &gp, 1) == HEX_OK);
    assert(hex_engine_decompile_arm64(w, 4, base, "caller", 6,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);

    const uint32_t tail[] = {0xd2800062u, 0x1400003fu};  // mov x2,#3; b stub
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 0, hex_known_sigs::RET_UINT64,
                                              kCallerInferred, nullptr, 0) == HEX_OK);
    assert(decompile_ir(tail, 2, base, "forward").find("[a1 foo:3]") != std::string::npos);
    assert(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    assert(hex_engine_user_ctx_add_call_proto(stub_addr, 0, hex_known_sigs::RET_UINT64,
                                              0, nullptr, 0) == HEX_OK);
    assert(hex_engine_decompile_arm64(tail, 2, base, "forward", 7,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
  }
  // x4 cannot be recovered from this call: never publish a pseudo-expression
  // that substitutes a guessed zero and claims complete output.
  {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u,
      0xD503201Fu, 0x9400003Bu, 0xD65F03C0u,
    };
    assert(hex_engine_decompile_arm64(w, sizeof(w) / sizeof(w[0]), base, nullptr, 0u,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
  }
  {
    hex_engine_user_ctx_reset();
    assert(hex_engine_user_ctx_add_name(stub_addr, stub, sizeof(stub) - 1u) == HEX_OK);
    const uint32_t w[] = {
      0xD2800020u, 0xD2800C61u, 0xD28000E2u, 0xD2800103u,
      0x1E2E1000u, 0x9400003Bu, 0xD65F03C0u,
    };  // v0 has an FP candidate; x4 still has no method argument binding.
    assert(hex_engine_decompile_arm64(w, sizeof(w) / sizeof(w[0]), base, nullptr, 0u,
                                     HEX_EMIT_FLAG_NONE) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_get_text_len() == 0u);
  }
  hex_engine_user_ctx_reset();
  test_leaf_call_evidence();
  test_leaf_memory_inputs();
  test_leaf_address_inputs();
  test_spilled_word_leaf();
  test_word_diamond();
  test_void_method_display();
  std::printf("test_arm64_objc_emit_native (unified IR): ALL PASS\n");
  return 0;
}
