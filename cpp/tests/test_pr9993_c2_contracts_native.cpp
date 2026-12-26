// PR #9993 lane C2: bounded execution of recovered audit contracts outside the decompiler
// (ledger rows are named per section; regression IDs PR9993-B<batch>-<row>).
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <initializer_list>

#include "../src/engine_runtime.hpp"
#include "../src/targets/arm64_decode.hpp"
#include "../include/hex_type_system.hpp"
#include "../include/hex_hexsig.hpp"
#include "../include/hex_deobf.hpp"
#include "../src/analysis/arm64_value_scan.hpp"

extern "C" uint32_t hex_infer_arm64_abi_v2(const uint8_t* code_ptr, uint32_t code_len,
                                          uint8_t* out_ptr, uint32_t out_cap);
extern "C" uint32_t hex_engine_decompile_arm64_ir_v2_probe(
    const uint32_t* words, uint32_t n, uint32_t base_lo, uint32_t base_hi);

static int checks;
static int failed;
static void test(bool condition, const char* label) {
  ++checks;
  if (!condition) {
    ++failed;
    std::fprintf(stderr, "FAIL %d: %s\n", checks, label);
  }
}

// Rows 90/91 (PR9993-B7-90, PR9993-B8-91): the IR v2 probe must not wipe scratch
// allocations the caller still owns (the base called reset_shared_scratch_arena()).
static void engine_probe_scratch() {
  test(hex_engine_init() == HEX_OK, "init");
  hex_engine_scratch_reset();
  auto* held = static_cast<uint8_t*>(hex_engine_scratch_alloc(256u));
  test(held != nullptr, "scratch alloc");
  if (!held) return;
  for (unsigned i = 0; i < 256u; ++i) held[i] = static_cast<uint8_t>(i * 7u + 3u);
  const uint32_t used_before = hex::runtime::get_arena_stats().scratch_used;
  const uint32_t words[2] = {0x0b010000u, 0xd65f03c0u};
  for (int round = 0; round < 3; ++round) {
    (void)hex_engine_decompile_arm64_ir_v2_probe(words, 2u, 0x10000u, 0u);
  }
  test(hex::runtime::get_arena_stats().scratch_used == used_before, "probe keeps scratch high-water");
  bool intact = true;
  for (unsigned i = 0; i < 256u; ++i) intact &= held[i] == static_cast<uint8_t>(i * 7u + 3u);
  test(intact, "probe preserves caller scratch bytes");
  auto* next = static_cast<uint8_t*>(hex_engine_scratch_alloc(16u));
  test(next == nullptr || next >= held + 256u, "later scratch allocation does not reuse held bytes");
  test(hex_engine_decompile_get_text_ptr() == nullptr && hex_engine_decompile_get_text_len() == 0u,
       "probe clears last output");
  hex_engine_scratch_reset();
}

// Rows 90/91: an out_len that aliases the source text is rejected before anything is
// written (the base cleared *out_len first, corrupting src[0..3], then rewrote).
static void engine_rewrite_aliasing() {
  static const char kText[] = "void f(int *p) { p[1] = p[0]; }\n";
  alignas(4) char src[64];
  char dst[256];
  uint32_t len = 0xffffffffu;
  for (unsigned off = 0; off + 4u <= 32u; off += 4u) {
    std::memcpy(src, kText, sizeof(kText));
    auto* alias = reinterpret_cast<uint32_t*>(src + off);
    const HexStatus st = hex_engine_rewrite_typed_pointers_c(
        src, static_cast<uint32_t>(sizeof(kText) - 1u), dst, sizeof(dst), alias, 0u);
    test(st == HEX_ERR_INVALID_ARG, "out_len inside src rejected");
    test(std::memcmp(src, kText, sizeof(kText)) == 0, "src untouched when out_len aliases it");
  }
  std::memcpy(src, kText, sizeof(kText));
  len = 0xffffffffu;
  test(hex_engine_rewrite_typed_pointers_c(src, static_cast<uint32_t>(sizeof(kText) - 1u),
                                           nullptr, 16u, &len, 0u) == HEX_ERR_INVALID_ARG &&
           len == 0u,
       "null dst clears out_len");
  len = 0xffffffffu;
  const HexStatus ok = hex_engine_rewrite_typed_pointers_c(
      src, static_cast<uint32_t>(sizeof(kText) - 1u), dst, sizeof(dst), &len, 0u);
  test(ok == HEX_OK && len < sizeof(dst), "disjoint buffers are still accepted");
}

// Row 98 (PR9993-B8-98): RETAASPPC/RETABSPPC <label> keep all 16 imm16 bits. Encodings and
// targets from llvm-mc-18/llvm-objdump-18 (-mattr=+pauth-lr). The PR head mask 0xffdfe01f
// rejected imm16 >= 256, so these returns decoded as OTHER (not RET, not end, not PAC).
static void arm64_retaasppc_imm16() {
  struct Case { uint32_t w; uint64_t pc; const char* mn; uint64_t target; };
  static const Case kCases[] = {
      {0x5500001fU, 0x8U, "retaasppc", 0x8U},
      {0x55001fffU, 0x40U, "retaasppc", 0xfffffffffffffc44ULL},
      {0x5500201fU, 0x0U, "retaasppc", 0xfffffffffffffc00ULL},          // retaasppc #-1024
      {0x5520201fU, 0xcU, "retabsppc", 0xfffffffffffffc0cULL},
      {0x553fffffU, 0x4U, "retabsppc", 0xfffffffffffc0008ULL},          // retabsppc #-262140
      {0x5510001fU, 0xcU, "retaasppc", 0xfffffffffffe000cULL},
      {0x5520e01fU, 0x10044U, "retabsppc", 0xe444ULL},
  };
  for (const Case& c : kCases) {
    HexArm64Decoded d{};
    test(hex_arm64_decode_word(c.w, c.pc, &d) == HEX_OK, "retaasppc decode status");
    test(d.kind == HEX_ARM64_KIND_RET && d.is_end == 1U, "retaasppc is RET and end");
    test(hex_arm64_classify_word(c.w) == HEX_ARM64_KIND_RET, "retaasppc classify RET");
    test(hex_arm64_is_pac_word(c.w) == 1 && hex_arm64_is_decompiler_supported(c.w) == 0,
         "retaasppc is fail-closed PAC");
    test(std::strcmp(d.mn, c.mn) == 0, "retaasppc mnemonic");
    char expect[32];
    std::snprintf(expect, sizeof(expect), "#0x%llx", static_cast<unsigned long long>(c.target));
    test(std::strcmp(d.ops, expect) == 0, "retaasppc target operand");
  }
  // Negative controls (llvm-objdump-18: <unknown>): bit 22 / bit 23 set, Rt != 31.
  for (uint32_t w : {0x5540001fU, 0x5580201fU, 0x5500001eU}) {
    test(hex_arm64_classify_word(w) != HEX_ARM64_KIND_RET && hex_arm64_is_pac_word(w) == 0 &&
             hex_arm64_looks_like_end(w) == 0U,
         "non-retaasppc neighbours stay non-returns");
  }
}

// Row 26 (PR9993-B8-26): bump allocations honour the requested alignment as an absolute
// address (the batch-8 base aligned only the slot-relative offset, so align > 64 depended on
// where the linker placed the 64-byte aligned host backing). Desktop-tier switches stay
// fail-closed on the 8 MiB native backing (main contract; the batch-8 original grew the
// backing to the desktop size instead).
static void type_arena_alignment_and_profile() {
  test(hex_type_arena_init() == HEX_OK, "type arena init");
  test(hex_set_runtime_profile(HEX_PROFILE_DESKTOP) == HEX_ERR_RESOURCE_LIMIT &&
           hex_get_runtime_profile() == HEX_PROFILE_MOBILE,
       "desktop profile rejected on mobile-sized native backing");
  for (uint32_t slot : {5u, 6u, 7u, 8u}) {
    hex_type_arena_reset_slot(slot);
    for (uint32_t align : {1u, 2u, 8u, 64u, 128u, 256u, 4096u, 65536u}) {
      uint8_t* odd = hex_type_arena_bump_alloc(slot, 3u, 1u);
      uint8_t* p = hex_type_arena_bump_alloc(slot, 24u, align);
      test(odd != nullptr && p != nullptr, "bump allocation succeeds");
      test(p == nullptr || (reinterpret_cast<uintptr_t>(p) & (align - 1u)) == 0u,
           "bump allocation absolutely aligned");
      test(p == nullptr || odd == nullptr || p >= odd + 3, "aligned allocation after previous bytes");
    }
    test(hex_type_arena_bump_alloc(slot, 8u, 3u) == nullptr, "non power-of-two alignment rejected");
    hex_type_arena_reset_slot(slot);
  }
}

// Row 7 (PR9993-B9-7): post-index loads read at [Rn]; the writeback immediate is not
// the access offset. Encodings from llvm-mc-18 -show-encoding. stack_arg_bytes is the
// uint32 at byte offset 36 of HexArm64AbiScanV2 (static_assert in abi_param_scanner.cpp).
static uint32_t abi_scan_field(std::initializer_list<uint32_t> words, uint32_t field_off) {
  uint8_t code[64]{};
  uint32_t n = 0u;
  for (uint32_t w : words) {
    for (int b = 0; b < 4; ++b) code[n++] = static_cast<uint8_t>(w >> (8 * b));
  }
  alignas(8) uint8_t out[128]{};
  if (hex_infer_arm64_abi_v2(code, n, out, sizeof out) != 1u) return 0xffffffffu;
  uint32_t v = 0u;
  std::memcpy(&v, out + field_off, sizeof v);
  return v;
}
static uint32_t abi_scan_stack_arg_bytes(std::initializer_list<uint32_t> words) {
  return abi_scan_field(words, 36u);
}
static void abi_scan_post_index() {
  const uint32_t ret = 0xd65f03c0u;
  test(abi_scan_stack_arg_bytes({0xf84107e9u, ret}) == 8u, "ldr x9, [sp], #16 reads sp+0 (8 bytes)");
  test(abi_scan_stack_arg_bytes({0xb84047e9u, ret}) == 4u, "ldr w9, [sp], #4 reads sp+0 (4 bytes)");
  test(abi_scan_stack_arg_bytes({0xa8c12be9u, ret}) == 16u, "ldp x9, x10, [sp], #16 reads sp+0 (16 bytes)");
  // Negative controls: offset and pre-index forms do access sp+16.
  test(abi_scan_stack_arg_bytes({0xf9400be9u, ret}) == 24u, "ldr x9, [sp, #16] reads sp+16");
  test(abi_scan_stack_arg_bytes({0xf8410fe9u, ret}) == 24u, "ldr x9, [sp, #16]! reads sp+16");
  test(abi_scan_stack_arg_bytes({0xa9412be9u, ret}) == 32u, "ldp x9, x10, [sp, #16] reads sp+16");
  // PR9993-B9-7b (review of 14f7a124d): writeback to SP moves the live SP for later loads.
  const uint32_t sub16 = 0xd10043ffu, add16 = 0x910043ffu, str_x0 = 0xf90003e0u;
  test(abi_scan_stack_arg_bytes({sub16, str_x0, 0xf84107e9u, 0xf94003eau, ret}) == 8u,
       "sub sp,#16; str; ldr x9,[sp],#16; ldr x10,[sp] -> entry-sp+0 (8 bytes)");
  test(abi_scan_field({sub16, str_x0, 0xf84107e9u, 0xf94003eau, ret}, 32u) == 16u,
       "reported stack_frame_bytes stays the allocation total (16)");
  test(abi_scan_stack_arg_bytes({sub16, add16, 0xf94003eau, ret}) == 8u,
       "sub sp,#16; add sp,#16; ldr x10,[sp] -> 8 bytes");
  test(abi_scan_stack_arg_bytes({sub16, 0xa8c12be9u, 0xf94007ebu, ret}) == 16u,
       "sub sp,#16; ldp x9,x10,[sp],#16; ldr x11,[sp,#8] -> 16 bytes");
  test(abi_scan_stack_arg_bytes({0xd14007ffu, 0x914007ffu, 0xf94003eau, ret}) == 8u,
       "sub/add sp,#1,lsl#12 balance -> 8 bytes");
  // Negative control: an ordinary frame epilogue reads only the frame, not stack arguments.
  test(abi_scan_stack_arg_bytes({0xa9bf7bfdu, 0x910003fdu, 0xa8c17bfdu, ret}) == 0u,
       "stp x29,x30,[sp,#-16]!; mov x29,sp; ldp x29,x30,[sp],#16 -> 0");
}

extern "C" int32_t hex_auto_rtti_slots(uint8_t*, uint32_t, uint32_t, uint32_t, uint32_t,
    uint32_t, uint32_t, uint32_t, uint64_t, uint64_t, uint64_t, uint64_t, uint32_t);
extern "C" uint32_t hex_scan_arm64_vtable_refs(const uint8_t*, uint32_t, uint32_t, uint32_t,
    const uint32_t*, uint32_t, const uint64_t*, uint32_t, uint32_t*, uint32_t);

static void arm64_scan_contracts() {
  constexpr uint32_t ret = 0xd65f03c0, stp = 0xa9be7bfd, fp = 0x910003fd;
  test(abi_scan_stack_arg_bytes({stp,fp,0xf9400ba9,ret}) == 0, "B2-006 FP+16 is local in 32-byte frame");
  test(abi_scan_stack_arg_bytes({stp,fp,0xf94013a9,ret}) == 8, "B2-006 FP+32 is entry SP");
  test(abi_scan_stack_arg_bytes({stp,0x910043fd,0xf9400ba9,ret}) == 8, "B2-006 FP = SP+16");
  test(abi_scan_stack_arg_bytes({stp,fp,0xd280001d,0xf94013a9,ret}) == 0, "B2-006 clobbered FP");
  constexpr uint32_t x0 = 0xd2800000, x1 = 0xd2800001, x2 = 0xd2800022;
  test((abi_scan_field({x2,x0,ret},49)&255) == 1, "B2-006 scratch X2 does not make a Swift tuple");
  test((abi_scan_field({x2,x1,x0,ret},49)&255) == 6, "B2-006 contiguous tuple");
  test((abi_scan_field({x2,ret,x1,x0,ret},49)&255) == 2, "B2-006 separate return paths");
  test(abi_scan_field({0x69bf0fe2,ret},32) == 32, "B2-008 STGP [sp,#-32]!");
  test(abi_scan_field({0x29bf0fe2,ret},32) == 8, "B2-008 STP W pair uses 4-byte scale");

  auto refs = [](uint32_t middle) {
    const uint32_t words[] = {0x90000000, middle, 0x91008001};
    const uint32_t range[] = {0, sizeof words};
    const uint64_t addr = 0x1020;
    uint32_t out[2]{};
    return hex_scan_arm64_vtable_refs(reinterpret_cast<const uint8_t*>(words), sizeof words,
                                      0x1000, 0, range, 1, &addr, 1, out, 1);
  };
  test(refs(0xf2800020) == 0 && refs(0x92800020) == 0, "B2-007 MOVK/MOVN kill ADRP");
  test(refs(0xf9000020) == 1, "B2-007 STR reads X0");
  test(refs(0xf9400020) == 0 && refs(0xf8008401) == 0, "B2-007 load or base writeback kills X0");

  auto bits = [](std::initializer_list<uint32_t> words, unsigned count) {
    HexBitfieldAccess bf[4]{};
    HexStructFieldCandidate fields[4]{};
    HexUnionOverlapGroup groups[4]{};
    HexBitfieldStructSummary sum{};
    const auto rc = hex_bitfield_struct_scan(reinterpret_cast<const uint8_t*>(words.begin()),
        words.size()*4, bf, 4, fields, 4, groups, 4, &sum);
    test(rc == HEX_OK && sum.bf_count == count, "B2-005/009 bitfield count");
    return bf[0];
  };
  auto high = bits({0xf9400401,0xd378fc22,0x12001c40,ret},1);
  test(high.lsb == 56 && high.width == 8 && high.struct_offset == 8 &&
       high.bit_mask == 0xff00000000000000ull && (high.flags & HEX_BF_FLAG_64BIT),
       "B2-005 LSR X #56; AND W #255 extracts bits 56..63");
  bits({0xf9400401,0xd379fc22,0x12001c40,ret},0); // 57+8 > 64
  test(bits({0xa9c10801,0xd3442c23,ret},1).struct_offset == -1, "B2-009 pre LDP invalidates Rt");
  test(bits({0xa8c10801,0xd3442c43,ret},1).struct_offset == -1, "B2-009 post LDP invalidates Rt2");
  test(bits({0xa9410801,0xd3442c43,ret},1).struct_offset == 24, "B2-009 offset LDP keeps Rt2");

  for (unsigned stride : {4u,8u}) {
    alignas(8) uint8_t block[50]{};
    block[33] = block[33+stride] = 1;
    uint64_t target;
    const auto n = hex_auto_rtti_slots(block,34+2*stride,2,2,stride,2,0,0,0x1000,0,1,0x2000,0);
    std::memcpy(&target,block+16,8);
    test(n == 2 && target == 0x1100+stride, "B9-002 relative slot is based on actual stride");
  }
}

static void arm64_value_contracts() {
  using namespace hex::value_scan;
  State state{};
  Event events[16]{};
  auto scan = [&](std::initializer_list<uint32_t> words) {
    return hex_arm64_value_shapes(words.begin(), words.size(), &state, events, words.size());
  };
  constexpr uint32_t load=0xf9400441, inc=0x91000421, store=0xf9000441, ret=0xd65f03c0;
  scan({0x94000000, load, 0x8b00003f}); // BL; LDR X1; ADD XZR,X1,X0
  test(!state.reg[31].direction && !state.reg[31].amount, "B9-001 XZR discards tracked destination");
  test(scan({0xf9400443,0x8b1f0063,0xf9000443}) == 1 && events[0].amount == None,
       "B9-001 XZR source cannot carry Call");
  test(scan({ret,load,inc,0xf8008420,store}) == 0, "B9-003 STR [X1],#8 invalidates X1");
  test(scan({ret,load,inc,0xf8008c20,store}) == 0, "B9-003 STR [X1,#8]! invalidates X1");
  test(scan({ret,load,inc,0xf8008440,store}) == 0, "B9-003 source field base X2 changes");
  test(scan({ret,load,inc,0xf9000020,store}) == 1 && events[0].amount == Immediate,
       "B9-003 STR without writeback keeps X1");
}

extern "C" uint32_t hex_scan_arm64_jumptables(const uint8_t*, uint32_t, uint32_t, uint32_t,
                                               uint8_t*, uint32_t);
extern "C" uint32_t hex_scan_const_tables(const uint8_t*, uint32_t, uint8_t*, uint32_t);

static void arm64_switch_contracts() {
  uint8_t lsda[] = {0xff,0x03,6,1,4,0,4,8,1,1,0};
  HexLsdaHeader hdr{};
  HexLsdaCallSite site{};
  HexLsdaAction action{};
  auto parse = [&]() { return hex_lsda_parse(lsda,sizeof lsda,0x1000,&hdr,&site,1,&action,1); };
  test(parse() == HEX_ERR_INVALID_ARG, "B1-001 action 1 cannot start at TType base");
  lsda[8] = 0;
  test(parse() == HEX_OK && !hdr.action_count, "B1-001 empty action table and cleanup");
  lsda[8] = 1;
  lsda[2] = 8;
  test(parse() == HEX_OK && hdr.action_count == 1, "B1-001 nonempty action table");

  HexSwitchPlan plan{};
  HexSparseSwitchCase cases[8]{};
  uint32_t plans, count;
  auto detect = [&](std::initializer_list<uint32_t> words) {
    const auto* code = reinterpret_cast<const uint8_t*>(words.begin());
    const auto rc = hex_sparse_switch_detect(code,words.size()*4,0x1000,&plan,1,cases,8,&plans,&count);
    return rc == HEX_OK && plans == 1;
  };
  constexpr uint32_t nop = 0xd503201f;
  for (uint32_t w : {nop,0x310004a5u,0x94000001u,0xd63f0040u,0x1e210400u,0x1e610410u,0x7100103fu}) {
    // CMP W0,#4; ...; B.HI; ADRP; ADD; LDRSW; ADD; BR
    const std::initializer_list<uint32_t> words = {
        0x7100101f,w,0x54000148,0x90000009,0x91040129,0xb8a0792a,0x8b0a012a,0xd61f0140};
    const unsigned entries = w == nop ? 5 : 0;
    test(detect(words) && plan.table_va == 0x1100 && plan.case_count == entries,
         "B1-002 sparse bounds respect NZCV and call clobbers");
    uint8_t out[24]{};
    test(hex_scan_arm64_jumptables(reinterpret_cast<const uint8_t*>(words.begin()),words.size()*4,
         0x1000,0,out,1) == 1 && out[8] == entries, "B1-003 FCCMP/E cancels CMP");
  }
  // B1-002: MOV W0,#31 leaves NZCV intact but changes the table index.
  // Check both scheduling positions, with MOV W1,#31 as a control.
  for (bool before_branch : {false, true}) {
    for (uint32_t rd : {0u,1u}) {
      const uint32_t mov = 0x528003e0u | rd, hi = 0x54000148;
      const std::initializer_list<uint32_t> words = {
          0x7100101f, before_branch ? mov : hi, before_branch ? hi : mov,
          0x90000009,0x91040129,0xb8a0792a,0x8b0a012a,0xd61f0140};
      const unsigned entries = rd ? 5 : 0;
      test(detect(words) && plan.table_va == 0x1100 && plan.case_count == entries &&
           bool(plan.flags & HEX_SWITCH_FLAG_HAS_DEFAULT) == bool(rd),
           "B1-002 only a live checked index establishes sparse bounds");
      uint8_t out[24]{};
      test(hex_scan_arm64_jumptables(reinterpret_cast<const uint8_t*>(words.begin()),
           words.size()*4,0x1000,0,out,1) == 1 && out[8] == entries && (out[23] & 1) == rd,
           "B1-002 only a live checked index establishes jump table bounds");
    }
  }
  constexpr uint32_t eq = 0x540000c0, ne = 0x540000c1, ret = 0xd65f03c0;
  test(detect({0x31001c1f,eq,0x7100141f,eq,0x7100541f,ne,ret}) &&
       count == 3 && cases[0].case_value == -7 && cases[2].case_value == 21 &&
       cases[2].target_va == 0x1018 && plan.default_va == 0x102c,
       "B1-006 CMN -7 and final B.NE fallthrough");
  test(detect({0xb2601fe1,0xeb01001f,eq,0xf100101f,eq,0xf100141f,eq,ret}) &&
       count == 3 && cases[2].case_value == 0xff00000000LL, "B1-006 ORR X1,XZR,#mask");
  test(!detect({0xb2601fc1,0xeb01001f,eq,0xf100101f,eq,0xf100141f,eq,ret}),
       "B1-006 ORR from a nonzero register is not a constant");
  test(!detect({0x31001c1f,eq,0x7100141f,eq,0x7100541f,ne}),
       "B1-006 no fallthrough beyond end of input");
  // B1-006: B.NE skips the matching case to continue dispatching.
  // Preserve case 3's fallthrough, but 0x101c compares W0 with 4.
  test(detect({0x7100041f,0x54000120,0x7100081f,0x54000100,0x71000c1f,0x54000041,
               0x14000006,0x7100101f,0x54000080,0x52800000,ret,ret,ret,ret}) &&
       count == 4 && cases[2].target_va == 0x1018 && cases[3].target_va == 0x1030 &&
       !plan.default_va && !(plan.flags & HEX_SWITCH_FLAG_HAS_DEFAULT),
       "B1-006 B.NE to another comparison cannot prove a default");
  test(detect({0x7100041f,eq,0x7100081f,eq,0x71000c1f,0x54000041,
               ret,nop,0x7100101f,eq,ret,ret}) &&
       count == 3 && !plan.default_va && !(plan.flags & HEX_SWITCH_FLAG_HAS_DEFAULT),
       "B1-006 branch past RET to NOP and another comparison");
  test(detect({0x7100041f,eq,0x7100081f,eq,0x71000c1f,0x54000041,
               ret,0x2a0003e0,0x7100101f,eq,ret,ret}) &&
       count == 3 && !plan.default_va && !(plan.flags & HEX_SWITCH_FLAG_HAS_DEFAULT),
       "B1-006 MOV W0,W0 before another comparison is still dispatch");
  test(detect({0x7100041f,eq,0x7100081f,eq,0x71000c1f,0x54000041,
               ret,0x52800000,ret}) && count == 3 && plan.default_va == 0x101c,
       "B1-006 terminal B.NE to a default that returns zero");
  // B1-006: exhaust sf, imm12 and shift. CMN's Z holds precisely
  // for the unique additive inverse modulo 2^width.
  bool exact = true;
  for (uint32_t sf : {0u, 0x80000000u}) {
    for (uint32_t field = 0; field < 8192; ++field) {
      const uint64_t addend = (field & 4095u) * uint64_t(field < 4096 ? 1 : 4096);
      exact &= detect({sf | 0x3100001fu | (field << 10),eq,
                       sf | 0x7100141fu,eq,sf | 0x7100541fu,ne,ret}) && count == 3 &&
               (uint64_t(cases[0].case_value) + addend) == 0;
    }
    // Every logical immediate, including reserved masks. Construct it
    // independently by indexing a repeated run of ones bit by bit.
    for (uint32_t field = 0; field < 8192; ++field) {
      const unsigned s = field & 63, r = (field >> 6) & 63;
      const unsigned width = sf ? 64 : 32;
      unsigned period = 64;
      if (field < 4096) {
        period = 32;
        while (period && (period & s)) period >>= 1;
      }
      const unsigned ones = (s & (period - 1)) + 1;
      const bool valid = period <= width && ones < period;
      const bool found = detect({sf | 0x320003e1u | (field << 10),sf | 0x6b01001fu,eq,
                                 sf | 0x7100141fu,eq,sf | 0x7100541fu,eq,ret});
      exact &= valid == found;
      if (!valid) continue;
      uint64_t mask = 0;
      for (unsigned i = 0; i < width; ++i)
        if ((i + r) % period < ones) mask |= uint64_t{1} << i;
      bool matched = false;
      for (unsigned i = 0; i < count; ++i)
        matched |= cases[i].cmp_insn_off == 4 && uint64_t(cases[i].case_value) == mask;
      exact &= matched;
    }
  }
  test(exact, "B1-006 all CMN and ORR immediate fields");

  // B1-004: without type evidence these bytes admit both element sizes.
  const uint32_t data[] = {0x3f800000,0x3ff00000,0x3f800001,0x3ff00000,
                           0x3f800002,0x3ff00000,0x3f800003,0x3ff00000};
  uint8_t tables[32]{};
  test(hex_scan_const_tables(reinterpret_cast<const uint8_t*>(data),sizeof data,tables,2) == 2 &&
       tables[12] == 1 && tables[28] == 2, "B1-004 keep distinct f32/f64 hypotheses");
}

// B4-004: the spine after block 2 rewrites the dispatcher state from
// 3 to 5. Reconstructing a direct 2 -> 3 edge would skip that update.
static void cff_unmatched_update() {
  HexCffBlock blocks[7]{};
  for (uint32_t i = 0; i < 7; ++i) {
    auto& b = blocks[i];
    b.block_id = i;
    b.state_var_id = 1;
    b.has_match_state = i >= 2 && i <= 5;
    b.match_state = i;
    b.flags = HEX_CFF_BLK_UPDATES_STATE;
    b.next_state_true = i + 1;
  }
  blocks[0].flags |= HEX_CFF_BLK_ENTRY;
  blocks[0].next_state_true = 2;
  blocks[1].flags = HEX_CFF_BLK_HAS_SWITCH;
  blocks[5].flags = HEX_CFF_BLK_HAS_EXIT;
  blocks[6].next_state_true = 5;
  const HexCffEdge edges[] = {
    {0,1,1,0}, {1,2,4,0}, {1,3,4,0}, {1,4,4,0}, {1,5,4,0},
    {2,6,1,0}, {6,1,5,0}, {3,1,5,0}, {4,1,5,0}
  };
  HexCffUnflattenResult result{};
  HexCffEdge out[8]{};
  auto recover = [&]() { return hex_cff_unflatten(blocks,7,edges,9,out,8,&result); };
  test(recover() == HEX_OK && result.status == HEX_CFF_STATUS_ABORT_GUARD &&
       result.guard_fail_reason == HEX_CFF_GUARD_UNRESOLVED_EDGE && result.recovered_edge_count == 0,
       "B4-004 do not bypass an unmatched state update");
  blocks[6].flags = 0;
  test(recover() == HEX_OK && result.status == HEX_CFF_STATUS_RECOVERED &&
       result.recovered_edge_count == 4 && out[1].src_block == 2 && out[1].dst_block == 3,
       "B4-004 a transparent spine can be bypassed");
}

int main() {
  cff_unmatched_update();
  arm64_switch_contracts();
  arm64_scan_contracts();
  arm64_value_contracts();
  type_arena_alignment_and_profile();
  arm64_retaasppc_imm16();
  engine_probe_scratch();
  engine_rewrite_aliasing();
  abi_scan_post_index();
  std::printf("test_pr9993_c2_contracts_native: %d/%d checks passed\n", checks - failed, checks);
  return failed ? 1 : 0;
}
