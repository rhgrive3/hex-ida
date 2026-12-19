// PR #9993 lane C2 replay for ledger row 11 (B8 jumptable_scanner.cpp, PR9993-B8-11).
//
// Shared-base PIC jump tables (table register == operand of the final relative add) must keep
// their table VA: the batch-8 base let the relative-base resolver consume the table ADRP/ADR,
// so the record was emitted without kFlagHasTableVa. Encodings come from llvm-mc-18
// (-triple=aarch64 -show-encoding).
//
// Build (PR head):  clang++ -std=c++20 -Icpp/include docs/audit/repro-pr-9993-c2-jumptable.cpp -o /tmp/jt
// Build (other blob): add -DJT_SRC='"/abs/path/jumptable_scanner.cpp"'
#ifndef JT_SRC
#define JT_SRC "../../cpp/src/analysis/jumptable_scanner.cpp"
#endif
#include JT_SRC

#include <cstdio>
#include <cstring>
#include <vector>

namespace {
int checks = 0;
int failed = 0;
void test(bool ok, const char* label) {
  ++checks;
  if (!ok) {
    ++failed;
    std::printf("FAIL %s\n", label);
  }
}

struct Rec {
  uint32_t br_off, cmp_off, entries;
  uint64_t table_va;
  uint8_t width, index, target, flags;
};

std::vector<Rec> scan(const std::vector<uint32_t>& words, uint64_t va) {
  std::vector<uint8_t> code(words.size() * 4u);
  for (size_t i = 0; i < words.size(); ++i) std::memcpy(&code[i * 4u], &words[i], 4u);
  uint8_t out[24u * 8u] = {};
  const uint32_t n = hex_scan_arm64_jumptables(code.data(), static_cast<uint32_t>(code.size()),
                                               static_cast<uint32_t>(va), static_cast<uint32_t>(va >> 32),
                                               out, 8u);
  std::vector<Rec> recs;
  for (uint32_t i = 0; i < n; ++i) {
    const uint8_t* r = out + i * 24u;
    Rec rec{};
    std::memcpy(&rec.br_off, r, 4);
    std::memcpy(&rec.cmp_off, r + 4, 4);
    std::memcpy(&rec.entries, r + 8, 4);
    uint32_t lo = 0, hi = 0;
    std::memcpy(&lo, r + 12, 4);
    std::memcpy(&hi, r + 16, 4);
    rec.table_va = static_cast<uint64_t>(lo) | (static_cast<uint64_t>(hi) << 32);
    rec.width = r[20];
    rec.index = r[21];
    rec.target = r[22];
    rec.flags = r[23];
    recs.push_back(rec);
  }
  return recs;
}
}  // namespace

int main() {
  for (uint64_t va : {0x100000ULL, 0x100ff8ULL & ~3ULL, 0x7fff0000ULL, 0x1'0000'1000ULL}) {
    // cmp w0,#5; b.hi #64; adrp x8,#8192; add x8,x8,#0x123; ldrsw x9,[x8,w0,uxtw #2]; add x8,x8,x9; br x8
    const std::vector<uint32_t> shared_adrp = {0x7100141fu, 0x54000208u, 0xd0000008u, 0x91048d08u,
                                               0xb8a05909u, 0x8b090108u, 0xd61f0100u};
    auto r = scan(shared_adrp, va);
    const uint64_t adrp_pc = va + 8u;
    test(r.size() == 1u, "shared adrp: one record");
    if (r.size() == 1u) {
      test((r[0].flags & 4u) != 0u, "shared adrp: table VA present");
      test(r[0].table_va == (adrp_pc & ~0xfffULL) + 8192u + 0x123u, "shared adrp: exact table VA");
      test(r[0].width == 4u && r[0].index == 0u && r[0].entries == 6u && r[0].target == 8u,
           "shared adrp: width/index/entries/target");
    }
    // cmp w0,#5; b.hi #64; adr x8,#64; ldrsw x9,[x8,w0,uxtw #2]; add x8,x9,x8; br x8
    const std::vector<uint32_t> shared_adr = {0x7100141fu, 0x54000208u, 0x10000208u, 0xb8a05909u,
                                              0x8b080128u, 0xd61f0100u};
    r = scan(shared_adr, va);
    test(r.size() == 1u, "shared adr (rm operand): one record");
    if (r.size() == 1u) {
      test((r[0].flags & 4u) != 0u && r[0].table_va == va + 8u + 64u, "shared adr: exact table VA");
      test(r[0].entries == 6u && r[0].index == 0u, "shared adr: bounds");
    }
    // Negative/positive control: clang compressed table with distinct ADR base.
    // cmp w0,#7; b.hi #64; adrp x9,#8192; add x9,x9,#0x40; adr x10,#16; ldrb w11,[x9,x0]; add x10,x10,x11,lsl #2; br x10
    const std::vector<uint32_t> distinct = {0x71001c1fu, 0x54000208u, 0xd0000009u, 0x91010129u,
                                            0x1000008au, 0x3860692bu, 0x8b0b094au, 0xd61f0140u};
    r = scan(distinct, va);
    test(r.size() == 1u, "distinct base: one record");
    if (r.size() == 1u) {
      test((r[0].flags & 4u) != 0u && r[0].table_va == ((va + 8u) & ~0xfffULL) + 8192u + 0x40u,
           "distinct base: table VA is the ldrb table, not the adr base");
      test(r[0].width == 1u && r[0].entries == 8u && r[0].target == 10u, "distinct base: width/entries");
    }
  }
  std::printf("repro-pr-9993-c2-jumptable: %d/%d checks passed\n", checks - failed, checks);
  return failed ? 1 : 0;
}
