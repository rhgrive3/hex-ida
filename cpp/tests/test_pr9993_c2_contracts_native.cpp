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

int main() {
  type_arena_alignment_and_profile();
  arm64_retaasppc_imm16();
  engine_probe_scratch();
  engine_rewrite_aliasing();
  abi_scan_post_index();
  std::printf("test_pr9993_c2_contracts_native: %d/%d checks passed\n", checks - failed, checks);
  return failed ? 1 : 0;
}
