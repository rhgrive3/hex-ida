#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>
#include <vector>

#include "../src/decompiler/passes/arm64_memory_emit.hpp"

namespace {

struct OracleCase {
  const char* bin;
  const char* name;
  uint64_t base_addr;
  std::vector<uint32_t> words;
  std::string expected_js_code;
};

static void test_five_memory_functions_and_ltmp0_exact_parity() {
  const OracleCase cases[] = {
      {
          "arm64-threaded-int",
          "entry",
          0x1000ULL,
          {3531865609u, 2432713001u, 4177527785u, 3596551104u},
          "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
          "typedef __UINT64_TYPE__ uint64;\n"
          "void entry(void)\n"
          "{\n"
          "    uint64 var_0;\n"
          "    var_0 = 0x2000;\n"
          "    return;\n"
          "}",
      },
      {
          "arm64-threaded-mem",
          "copy_word",
          0x1034ULL,
          {4181721097u, 4177526825u, 3596551104u},
          "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
          "typedef __UINT64_TYPE__ uint64;\n"
          "typedef __UINTPTR_TYPE__ uintptr_t;\n"
          "/* hex: synthesized member-base structs. */\n"
          "typedef struct hex_struct_a1 { uint64 field_0; } hex_struct_a1;\n"
          "typedef struct hex_struct_a2 { uint64 field_0; } hex_struct_a2;\n"
          "void * copy_word(uint64 a1, uint64 a2)\n"
          "{\n"
          "    *(uint64 *)a2 = *(uint64 *)a1;\n"
          "    return (void *)(uintptr_t)(a1);\n"
          "}",
      },
      {
          "arm64-semantic-holdout",
          "memory_forward",
          0x1024ULL,
          {3506455551u, 4177527776u, 4181722081u, 2432698400u, 2432713727u, 3596551104u},
          "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
          "typedef __UINT64_TYPE__ uint64;\n"
          "uint64 memory_forward(uint64 a1)\n"
          "{\n"
          "    uint64 local_m10;\n"
          "    local_m10 = a1;\n"
          "    return a1 + 2;\n"
          "}",
      },
      {
          "x86_64-stripped-elf",
          "read_fields",
          0x210270ULL,
          {692134920u, 185073952u, 3596551104u},
          "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
          "typedef __INT32_TYPE__ int32;\n"
          "typedef __UINT64_TYPE__ uint64;\n"
          "typedef __UINT32_TYPE__ uint32_t;\n"
          "typedef __UINTPTR_TYPE__ uintptr_t;\n"
          "int32 read_fields(uint64 a1)\n"
          "{\n"
          "    return (*(uint32_t *)(a1 + 12)) + (*(uint32_t *)(a1 + 8));\n"
          "}",
      },
      {
          "x86_64-stripped-elf",
          "_ZNK5Thing6updateEi",
          0x2102a8ULL,
          {692134920u, 184615176u, 185139456u, 3596551104u},
          "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
          "typedef __INT32_TYPE__ int32;\n"
          "typedef __UINT64_TYPE__ uint64;\n"
          "typedef __UINT32_TYPE__ uint32_t;\n"
          "typedef __UINTPTR_TYPE__ uintptr_t;\n"
          "int32 ZNK5Thing6updateEi(uint64 a1, uint64 a2)\n"
          "{\n"
          "    return ((*(uint32_t *)(a1 + 8)) + a2) + (*(uint32_t *)(a1 + 12));\n"
          "}",
      },
      {
          "arm64_32-objc",
          "ltmp0",
          0x0ULL,
          {3506455551u, 2852127720u, 3103789032u, 2852193256u, 3103788008u, 1384121664u, 2432713727u, 3596551104u},
          "/* hex: fixed-width integer types (self-contained; standard names stay identical to <stdint.h>). */\n"
          "typedef __INT32_TYPE__ int32;\n"
          "typedef __UINT64_TYPE__ uint64;\n"
          "int32 ltmp0(uint64 a1, uint64 a2)\n"
          "{\n"
          "    uint64 local_m4;\n"
          "    uint64 local_m8;\n"
          "    local_m4 = a1;\n"
          "    local_m8 = a2;\n"
          "    return 42;\n"
          "}",
      },
  };

  std::vector<uint8_t> arena_buf(256 * 1024);
  hex::Arena arena;
  arena.init_fixed(arena_buf.data(), arena_buf.size());

  for (const auto& tc : cases) {
    arena.reset();
    const char* out_text = nullptr;
    uint32_t out_len = 0u;
    const HexLineMapEntry* out_lm = nullptr;
    uint32_t out_lm_count = 0u;

    const HexStatus st = hex::decompiler::passes::try_emit_arm64_memory(
        tc.words.data(),
        static_cast<uint32_t>(tc.words.size()),
        tc.base_addr,
        tc.name,
        static_cast<uint32_t>(std::strlen(tc.name)),
        HEX_EMIT_FLAG_JS_PARITY,
        arena,
        &out_text,
        &out_len,
        &out_lm,
        &out_lm_count);
    if (st != HEX_OK) {
      std::fprintf(stderr, "FAIL %s::%s status=%d\n", tc.bin, tc.name, static_cast<int>(st));
      assert(false);
    }
    const std::string got(out_text, out_len);
    if (got != tc.expected_js_code) {
      std::fprintf(stderr, "DIFF on %s::%s\n--- EXPECTED ---\n%s\n--- GOT ---\n%s\n",
                   tc.bin, tc.name, tc.expected_js_code.c_str(), got.c_str());
      assert(false);
    }
    assert(out_lm != nullptr && out_lm_count >= 2u);
    assert(out_lm[0].addr == tc.base_addr);
    std::printf("  [PASS 0-diff] %s::%s (%u bytes, %u linemap entries)\n",
                tc.bin, tc.name, out_len, out_lm_count);
  }
}

static void test_fail_closed_and_error_guards() {
  std::vector<uint8_t> arena_buf(64 * 1024);
  hex::Arena arena;
  arena.init_fixed(arena_buf.data(), arena_buf.size());

  const char* text = nullptr;
  uint32_t len = 0u;
  const HexLineMapEntry* lm = nullptr;
  uint32_t lm_cnt = 0u;

  // 1. Invalid args
  assert(hex::decompiler::passes::try_emit_arm64_memory(
             nullptr, 1, 0, "f", 1, 1, arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_INVALID_ARG);

  // 2. Pure arithmetic without memory ops -> HEX_ERR_UNSUPPORTED (defer to arithmetic path)
  const uint32_t pure_add[2] = {0x0b010000u, 0xd65f03c0u};
  assert(hex::decompiler::passes::try_emit_arm64_memory(
             pure_add, 2, 0x1000, "add", 3, 1, arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);

  // 3. ObjC method selector -> HEX_ERR_UNSUPPORTED
  const uint32_t copy_w[3] = {4181721097u, 4177526825u, 3596551104u};
  assert(hex::decompiler::passes::try_emit_arm64_memory(
             copy_w, 3, 0x20, "-[Foo count]", 12, 1, arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);

  // 4. Branch / ADRP instruction -> HEX_ERR_UNSUPPORTED
  const uint32_t with_adrp[3] = {2415919113u, 4177526825u, 3596551104u};
  assert(hex::decompiler::passes::try_emit_arm64_memory(
             with_adrp, 3, 0x1000, "f", 1, 1, arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);

  // 5. Unbalanced SP -> HEX_ERR_UNSUPPORTED
  const uint32_t unbalanced[3] = {3506455551u, 4177527776u, 3596551104u};
  assert(hex::decompiler::passes::try_emit_arm64_memory(
             unbalanced, 3, 0x1000, "f", 1, 1, arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);

  // 6. Tiny arena -> HEX_ERR_OOM
  std::vector<uint8_t> tiny(32);
  hex::Arena tiny_arena;
  tiny_arena.init_fixed(tiny.data(), tiny.size());
  assert(hex::decompiler::passes::try_emit_arm64_memory(
             copy_w, 3, 0x1034, "copy_word", 9, 1, tiny_arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_OOM);
}


static void test_wave9_review_regressions() {
  std::vector<uint8_t> arena_buf(64 * 1024);
  hex::Arena arena;
  arena.init_fixed(arena_buf.data(), arena_buf.size());

  // Reserve a small prefix to verify exact arena.used() rollback on error.
  void* prefix = arena.alloc_bytes(64);
  assert(prefix != nullptr);
  const size_t before_used = arena.used();

  const char* text = reinterpret_cast<const char*>(static_cast<uintptr_t>(1));
  uint32_t len = 99u;
  const HexLineMapEntry* lm = reinterpret_cast<const HexLineMapEntry*>(static_cast<uintptr_t>(1));
  uint32_t lm_cnt = 77u;

  // R1: bit-23 set ADD/SUB (ADDG/SUBG, 0x11800400 / 0x51800400) rejected
  {
    const uint32_t addg_seq[4] = {0x11800400u, 4181721097u, 4177526825u, 3596551104u};
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               addg_seq, 4, 0x1000, "addg_fn", 7, HEX_EMIT_FLAG_JS_PARITY,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);

    const uint32_t subg_seq[4] = {0x51800400u, 4181721097u, 4177526825u, 3596551104u};
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               subg_seq, 4, 0x1000, "subg_fn", 7, HEX_EMIT_FLAG_JS_PARITY,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
  }

  // R2: 32-bit SP update (sub wsp, wsp, #16 ... add wsp, wsp, #16) rejected
  {
    const uint32_t sp32_seq[4] = {0x510043ffu, 0xf90003e0u, 0x110043ffu, 0xd65f03c0u};
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               sp32_seq, 4, 0x1000, "sp32_fn", 7, HEX_EMIT_FLAG_JS_PARITY,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);
  }

  // R3: LDR -> non-SP STR -> subsequent MOV (aliasing reorder hazard) rejected
  {
    const uint32_t alias_seq[4] = {
        0xb9400008u,  // ldr w8, [x0]
        0xb9000041u,  // str w1, [x2]
        0x2a0803e0u,  // mov w0, w8
        0xd65f03c0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               alias_seq, 4, 0x1000, "alias_fn", 8, HEX_EMIT_FLAG_JS_PARITY,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);
  }

  // R3b: LDR -> ADD -> non-SP STR -> RET returning pre-store load (thread_xadd pattern) rejected
  {
    const uint32_t xadd_seq[5] = {
        0xaa0003e2u,  // mov x2, x0
        0xb9400000u,  // ldr w0, [x0]
        0x0b010001u,  // add w1, w0, w1
        0xb9000041u,  // str w1, [x2]
        0xd65f03c0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               xadd_seq, 5, 0x1000, "thread_xadd", 11, HEX_EMIT_FLAG_NONE,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);
  }

  // R3c: Compound expression containing Load (`ldr w3, [x0]; add w0, w3, #1; str w1, [x2]; ret`) rejected
  {
    const uint32_t compound_seq[4] = {
        0xb9400003u,  // ldr w3, [x0]
        0x11000460u,  // add w0, w3, #1
        0xb9000041u,  // str w1, [x2]
        0xd65f03c0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               compound_seq, 4, 0x1000, "compound_load_ret", 17, HEX_EMIT_FLAG_NONE,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);
  }

  // R4: OOM complete arena.used() rollback + output pointer zero-clear
  {
    std::vector<uint8_t> tiny(128);
    hex::Arena tiny_arena;
    tiny_arena.init_fixed(tiny.data(), tiny.size());
    void* p = tiny_arena.alloc_bytes(32);
    assert(p != nullptr);
    const size_t tiny_before = tiny_arena.used();

    text = reinterpret_cast<const char*>(static_cast<uintptr_t>(1));
    len = 42u;
    lm = reinterpret_cast<const HexLineMapEntry*>(static_cast<uintptr_t>(1));
    lm_cnt = 13u;
    const uint32_t copy_w[3] = {4181721097u, 4177526825u, 3596551104u};
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               copy_w, 3, 0x1034, "copy_word", 9, HEX_EMIT_FLAG_JS_PARITY,
               tiny_arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_OOM);
    assert(tiny_arena.used() == tiny_before);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);
  }

  // R5: Contradictory UXTW (unsigned 32-bit) and SXTW (signed 32-bit) indexing on the same param rejected
  {
    const uint32_t mixed_ext_seq[4] = {
        0xb8615800u,  // ldr w0, [x0, w1, uxtw #2]
        0xb861d842u,  // ldr w2, [x2, w1, sxtw #2]
        0x0b020000u,  // add w0, w0, w2
        0xd65f03c0u,  // ret
    };
    assert(hex::decompiler::passes::try_emit_arm64_memory(
               mixed_ext_seq, 4, 0x1000, "mixed_ext_idx", 13, HEX_EMIT_FLAG_NONE,
               arena, &text, &len, &lm, &lm_cnt) == HEX_ERR_UNSUPPORTED);
    assert(arena.used() == before_used);
    assert(text == nullptr && len == 0u && lm == nullptr && lm_cnt == 0u);
  }
}

}  // namespace

int main() {
  test_five_memory_functions_and_ltmp0_exact_parity();
  test_fail_closed_and_error_guards();
  test_wave9_review_regressions();
  std::printf("test_arm64_memory_emit_native (ASan+UBSan, 6/6 exact 0-diff + fail-closed): ALL PASS\n");
  return 0;
}
