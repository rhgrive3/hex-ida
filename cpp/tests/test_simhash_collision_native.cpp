#include <cassert>
#include <cstdint>
#include <cstdio>
#include <unordered_set>
#include <vector>

#include "arm64_insn_bits.hpp"

// Link the same shared scanner used by the native verification candidate.
extern "C" uint32_t hex_fingerprint_arm64_func(const uint8_t*, uint32_t, uint8_t*);

namespace {

inline uint32_t next_rng(uint32_t& s) {
  s = s * 1664525u + 1013904223u;
  return s;
}

inline void write_u32_le(uint8_t* p, uint32_t val) {
  p[0] = static_cast<uint8_t>(val & 0xFFu);
  p[1] = static_cast<uint8_t>((val >> 8) & 0xFFu);
  p[2] = static_cast<uint8_t>((val >> 16) & 0xFFu);
  p[3] = static_cast<uint8_t>((val >> 24) & 0xFFu);
}

inline uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0]) |
         (static_cast<uint32_t>(p[1]) << 8u) |
         (static_cast<uint32_t>(p[2]) << 16u) |
         (static_cast<uint32_t>(p[3]) << 24u);
}

}  // namespace

int main() {
  // 1. Verify 0 constant bits across all 12 unigram + 144 bigram single-feature probes.
  //    A 2-instruction function (op0, op1) exercises unigrams and bigram (op0 -> op1),
  //    plus single-instruction functions for all 12 classes.
  static constexpr uint32_t kClassInsns[12] = {
      0xd503201fU,  // 0: OTHER/NOP (wait: check actual class insns)
      0xb9400000U,  // LDR
      0xb9000000U,  // STR
      0x11000400U,  // ADD
      0x1b017c00U,  // MUL
      0x4a010000U,  // EOR
      0x1e212800U,  // FADD
      0x4e284820U,  // AESE
      0x34000040U,  // CBZ
      0x94000010U,  // BL
      0xd63f0100U,  // BLR
      0xd65f03c0U,  // RET
  };

  // 1a. Isolated 1-instruction unigram probes for all 12 instruction classes.
  uint32_t unigram_bit_ones[64]{};
  uint8_t out[64]{};
  std::unordered_set<uint64_t> unigram_hashes;
  uint32_t unigram_classes_seen = 0u;
  for (int i = 0; i < 12; ++i) {
    uint8_t code[4]{};
    write_u32_le(code, kClassInsns[i]);
    assert(hex_fingerprint_arm64_func(code, 4u, out) == 1u);
    assert(read_u32_le(out + 8u) == 1u);   // insn_count == 1
    assert(read_u32_le(out + 12u) == 0u);  // unique_bigrams == 0
    const uint32_t cls = static_cast<uint32_t>(hex::arm64::classify_insn(kClassInsns[i]));
    assert(cls < 12u);
    assert(read_u32_le(out + 16u + cls * 4u) == 1u);
    unigram_classes_seen |= (1u << cls);
    const uint64_t h = static_cast<uint64_t>(read_u32_le(out)) |
                       (static_cast<uint64_t>(read_u32_le(out + 4)) << 32u);
    unigram_hashes.insert(h);
    for (int b = 0; b < 64; ++b) {
      if ((h >> b) & 1ULL) ++unigram_bit_ones[b];
    }
  }
  assert(unigram_hashes.size() == 12u);
  std::printf("  unigram_classes_seen=0x%03x\n", unigram_classes_seen);
  for (int b = 0; b < 64; ++b) {
    assert(unigram_bit_ones[b] > 0u && unigram_bit_ones[b] < 12u);
  }

  // 1b. Independently verify bigram contribution: same unigram multiset, different order -> different SimHash.
  {
    uint8_t seq_a[16]{};
    uint8_t seq_b[16]{};
    const int order_a[4] = {1, 2, 3, 1};
    const int order_b[4] = {1, 3, 2, 1};
    for (int k = 0; k < 4; ++k) {
      write_u32_le(seq_a + k * 4, kClassInsns[order_a[k]]);
      write_u32_le(seq_b + k * 4, kClassInsns[order_b[k]]);
    }
    uint8_t out_a[64]{};
    uint8_t out_b[64]{};
    assert(hex_fingerprint_arm64_func(seq_a, 16u, out_a) == 1u);
    assert(hex_fingerprint_arm64_func(seq_b, 16u, out_b) == 1u);
    const uint64_t ha = static_cast<uint64_t>(read_u32_le(out_a)) |
                        (static_cast<uint64_t>(read_u32_le(out_a + 4)) << 32u);
    const uint64_t hb = static_cast<uint64_t>(read_u32_le(out_b)) |
                        (static_cast<uint64_t>(read_u32_le(out_b + 4)) << 32u);
    assert(ha != hb);
  }

  // 1c. Verify 0 constant bits across all 144 2-instruction probes.
  uint32_t bit_ones[64]{};
  uint32_t probe_count = 0u;
  for (int i = 0; i < 12; ++i) {
    for (int j = 0; j < 12; ++j) {
      uint8_t code[8]{};
      write_u32_le(code, kClassInsns[i]);
      write_u32_le(code + 4, kClassInsns[j]);
      assert(hex_fingerprint_arm64_func(code, 8u, out) == 1u);
      const uint64_t h = static_cast<uint64_t>(read_u32_le(out)) |
                         (static_cast<uint64_t>(read_u32_le(out + 4)) << 32u);
      for (int b = 0; b < 64; ++b) {
        if ((h >> b) & 1ULL) ++bit_ones[b];
      }
      ++probe_count;
    }
  }
  for (int b = 0; b < 64; ++b) {
    assert(bit_ones[b] > 0u && bit_ones[b] < probe_count);
  }

  // 2. Verify < 1% exact collision rate on 1,000 random ARM64 functions (8..55 insns).
  uint32_t rng = 0x12345678u;
  std::unordered_set<uint64_t> seen;
  seen.reserve(1024u);
  constexpr uint32_t kFuncs = 1000u;
  for (uint32_t f = 0u; f < kFuncs; ++f) {
    const uint32_t len = 8u + (next_rng(rng) % 48u);
    std::vector<uint8_t> code(len * 4u);
    for (uint32_t i = 0u; i + 1u < len; ++i) {
      write_u32_le(code.data() + i * 4u, kClassInsns[next_rng(rng) % 12u]);
    }
    write_u32_le(code.data() + (len - 1u) * 4u, 0xd65f03c0U);
    assert(hex_fingerprint_arm64_func(code.data(), static_cast<uint32_t>(code.size()), out) == 1u);
    const uint64_t h = static_cast<uint64_t>(read_u32_le(out)) |
                       (static_cast<uint64_t>(read_u32_le(out + 4)) << 32u);
    seen.insert(h);
  }
  const uint32_t collisions = kFuncs - static_cast<uint32_t>(seen.size());
  std::printf("  1000 random funcs: unique=%zu, exact_collisions=%u\n", seen.size(), collisions);
  assert(collisions < 10u);  // < 1%

  std::printf("test_simhash_collision_native: ALL PASS\n");
  return 0;
}
