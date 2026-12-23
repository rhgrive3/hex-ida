#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>

#include "engine_runtime.hpp"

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

}  // namespace

int main() {
  // 1. Load 32-bit from pointer: ldr w0, [x0]; ret
  {
    const uint32_t w[] = {0xB9400000u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "load_u32");
    assert(c.find("*") != std::string::npos || c.find("[") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 2. Alias load/store sequence: ldr w8, [x0]; str w1, [x2]; mov w0, w8; ret
  {
    const uint32_t w[] = {0xB9400008u, 0xB9000041u, 0x2A0803E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 4u, 0x1000ULL, "alias_seq");
    assert(c.find("return") != std::string::npos);
  }
  // 3. Copy ptr + load + add + store: mov x2, x0; ldr w0, [x0]; add w1, w0, w1; str w1, [x2]; ret
  {
    const uint32_t w[] = {0xAA0003E2u, 0xB9400000u, 0x0B010001u, 0xB9000041u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 5u, 0x1000ULL, "xadd_seq");
    assert(c.find("+") != std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  // 4. Compound load + add imm + store
  {
    const uint32_t w[] = {0xB9400003u, 0x11000460u, 0xB9000041u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 4u, 0x1000ULL, "compound_seq");
    assert(c.find("+ 1") != std::string::npos);
  }
  // 5. Stack frame spill/reload
  {
    const uint32_t w[] = {0xD10043FFu, 0xF90003E0u, 0xF94003E0u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 5u, 0x1000ULL, "stack_roundtrip");
    assert(c.find("return") != std::string::npos);
  }
  // 6. Unallocated sh[1] addg/subg encodings must fail cleanly (not crash)
  {
    assert(hex_engine_init() == HEX_OK);
    const uint32_t addg_seq[] = {0x11800400u};
    const uint32_t subg_seq[] = {0x51800400u};
    assert(hex_engine_decompile_arm64(addg_seq, 1u, 0x1000ULL, "bad1", 4u, 0u) == HEX_ERR_UNSUPPORTED);
    assert(hex_engine_decompile_arm64(subg_seq, 1u, 0x1000ULL, "bad2", 4u, 0u) == HEX_ERR_UNSUPPORTED);
  }
  // 7. A GP store preserves address bits: a2 is uniformly dereferenced as uint32_t*
  // and stored into a1 (void**), lowering cleanly to `*a1 = a2;`.
  {
    const uint32_t w[] = {0xF9000001u, 0xB9400020u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 3u, 0x1000ULL, "store_address_bits");
    assert(c.find("uint32_t* a2") != std::string::npos);
    assert(c.find("void** a1") != std::string::npos);
    assert(c.find("*a1 = a2;") != std::string::npos);
  }
  // 8. STP lowers to two distinct writes of the pointer addresses into void** a1.
  {
    const uint32_t w[] = {0xA9000801u, 0xB9400020u, 0xB9400041u, 0x0B010000u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 5u, 0x1000ULL, "store_address_pair");
    assert(c.find("*a1 = a2;") != std::string::npos);
    assert(c.find("a1[1] = a3;") != std::string::npos);
  }
  // 9. A narrow store takes just the low byte of an X register's bits (a1 is uint8_t*).
  {
    const uint32_t w[] = {0xB9400028u, 0x39000001u, 0x2A0803E0u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 4u, 0x1000ULL, "store_low_address_byte");
    assert(c.find("uint8_t* a1") != std::string::npos);
    assert(c.find("*a1 = (uint64_t)a2;") != std::string::npos);
  }
  // 10. A byte store before a full-width read is a use of the low bits,
  // not evidence that the incoming register carries an 8-bit parameter.
  {
    const uint32_t w[] = {0x39000001u, 0xB9400020u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 3u, 0x1000ULL, "store_then_read_address");
    assert(c.find("uint8_t* a1") != std::string::npos);
    assert(c.find("uint32_t* a2") != std::string::npos);
    assert(c.find("*a1 = (uint64_t)a2;") != std::string::npos);
    assert(c.find("*a2") != std::string::npos);
  }
  {
    const uint32_t w[] = {0x39000001u, 0x91000420u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 3u, 0x1000ULL, "store_then_add_full_word");
    assert(c.find("uint64_t a2") != std::string::npos);
  }
  // A byte-only argument retains its narrow inferred type.
  {
    const uint32_t w[] = {0x39000001u, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 2u, 0x1000ULL, "store_only_byte");
    assert(c.find("uint8_t a2") != std::string::npos);
  }
  // A full-width promoted spill stores raw bits even if the reloaded
  // register is then used as a pointer. C must type only that load.
  {
    // sub sp,#16; cbz x2,.else; str x0,[sp,#8]; b .join;
    // .else: str x1,[sp,#8]; .join: ldr x8,[sp,#8]; ldr w0,[x8]; add sp,#16; ret
    const uint32_t w[] = {0xD10043FFu, 0xB4000062u, 0xF90007E0u,
                          0x14000002u, 0xF90007E1u, 0xF94007E8u,
                          0xB9400100u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 9u, 0x1000ULL, "stack_reload_pointer");
    assert(c.find("uint64_t sv_8;") != std::string::npos);
    assert(c.find("return *(uint32_t*)sv_8;") != std::string::npos);
  }
  // The same 64-bit slot feeding integer arithmetic stays integer.
  {
    const uint32_t w[] = {0xD10043FFu, 0xB4000062u, 0xF90007E0u,
                          0x14000002u, 0xF90007E1u, 0xF94007E8u,
                          0x91000500u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 9u, 0x1000ULL, "stack_reload_integer");
    assert(c.find("uint64_t sv_8;") != std::string::npos);
    assert(c.find("return sv_8 + 1;") != std::string::npos);
    assert(c.find("(void*)sv_8") == std::string::npos);
  }
  // Partial overwrite invalidates promotion of the overlapping 64-bit slot.
  {
    const uint32_t w[] = {0xD10043FFu, 0xF90003E0u, 0xB90003E1u,
                          0xF94003E0u, 0x910043FFu, 0xD65F03C0u};
    const std::string c = decompile_ir(w, 6u, 0x1000ULL, "stack_reload_partial");
    assert(c.find("uint64_t sv_16;") == std::string::npos);
    assert(c.find("return") != std::string::npos);
  }
  std::printf("test_arm64_memory_emit_native (unified IR): ALL PASS\n");
  return 0;
}
