// Edge cases of the batch scans that the wrappers cannot show directly, and
// reserved function names in RV64 output.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

#include "targets/riscv64_decomp.hpp"
#include "targets/arm64_decode.hpp"
#include "analysis/auto_rank_words.hpp"
#include "analysis/auto_condition_flow.hpp"
#include "hex_hexsig.hpp"

extern "C" int32_t hex_arm64_value_shapes(const uint32_t*, uint32_t, void*, void*, uint32_t);
extern "C" int32_t hex_arm64_scan_loop_kills(const uint32_t*, uint32_t, uint64_t, uint32_t, const uint32_t*, void*,
                                             void*, uint32_t, uint32_t*, uint32_t, uint32_t);
extern "C" HexStatus hex_arm64_program_scan_add_entry_kills(const uint32_t*, const uint32_t*, uint32_t);
extern "C" HexStatus hex_arm64_program_scan_init(uint32_t, uint32_t, uint32_t, uint32_t);
extern "C" HexStatus hex_arm64_program_scan_chunk(const uint32_t*, uint32_t, uint8_t*, uint64_t*, uint64_t*,
                                                  uint32_t, uint64_t*, uint64_t*, uint8_t*, uint32_t, uint32_t*);
extern "C" int32_t hex_auto_function_window(uint8_t*, uint32_t, uint32_t, uint64_t);
extern "C" int32_t hex_auto_function(uint8_t*, uint32_t, uint32_t, uint32_t, uint32_t);

extern "C" int32_t hex_auto_xref(uint32_t*, uint32_t, uint32_t, uint32_t, uint32_t);

static int g_failures = 0;
#define CHECK(cond) \
  do { \
    if (!(cond)) { \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++g_failures; \
    } \
  } while (0)

// REG-LOOP-KILL-VECTOR-BASE: L: <word>; b L.
static uint32_t kills(uint32_t word) {
  const uint32_t words[] = {word, 0x17FFFFFFu};
  const uint32_t marks[] = {0x80000001u, 1u << 15u};
  alignas(8) uint32_t state[100]{}, header[68]{};
  uint32_t mask[2]{};
  CHECK(hex_arm64_scan_loop_kills(words, 2u, 0x1000u, 0u, marks, state, header, 1u, mask, 2u, 1u) == 1);
  return mask[0];
}

static void test_pc_relative_zero_register_does_not_write_sp() {
  const uint32_t words[] = {
    0x9000001fu,  // adrp xzr, 0x1000
    0x910043e1u,  // add x1, sp, #16 (SP still unknown)
    0x1000001fu,  // adr xzr, . (discarded value, no reference)
    0x90000002u,  // adrp x2, 0x1000
    0x9100405fu,  // add sp, x2, #16 (legitimate SP materialization)
    0x9000001fu,  // adrp xzr, 0x1000 (must not overwrite that SP value)
    0x910023e1u,  // add x1, sp, #8 => 0x1018
    0xd65f03c0u,  // ret
  };
  for (const uint32_t flags : {0u, 1u}) {
    uint8_t kinds[8]{}, ref_kind[8]{};
    uint64_t call_from[8]{}, call_to[8]{}, ref_from[8]{}, ref_to[8]{};
    uint32_t counts[2]{};
    CHECK(hex_arm64_program_scan_init(0x1000u, 0u, 8u, flags) == HEX_OK);
    CHECK(hex_arm64_program_scan_chunk(words, 8u, kinds, call_from, call_to, 8u,
                                       ref_from, ref_to, ref_kind, 8u, counts) == HEX_OK);
    CHECK(counts[0] == 0u && counts[1] == 2u);
    CHECK(ref_from[0] == 0x1010u && ref_to[0] == 0x1010u);
    CHECK(ref_from[1] == 0x1018u && ref_to[1] == 0x1018u);
  }
  CHECK(kills(0x9000001fu) == 0u);  // ADRP to XZR does not kill SP at a loop header
  CHECK(kills(0x1000001fu) == 0u);  // ADR to XZR does not kill SP either
  CHECK(kills(0x90000002u) == (1u << 2u));
}

// REG-LOOP-FIRST-VISIT (#10197). Force a chunk boundary after each
// instruction, including the loop entry and both ADDs.
static void test_loop_first_visit() {
  constexpr uint32_t page = 0x9000000a, add = 0x9100414a, nop = 0xd503201f; // X10, +16
  constexpr uint32_t load = 0x3940014c, prefetch = 0xf9800140; // LDRB W12 / PRFM [X10]
  constexpr uint32_t umov = 0x4e183c0a; // MOV X10,V0.D[1] at YWP 0x100e71aa0
  CHECK(kills(umov) == (1u << 10));
  CHECK(kills(0x0e013c0au) == (1u << 10)); // UMOV W10,V0.B[0]
  CHECK(kills(0x4e042c0au) == (1u << 10)); // SMOV X10,V0.S[0]
  CHECK(kills(0x4e183c1fu) == 0);          // MOV XZR,V0.D[1]
  CHECK(kills(0x4e081c0au) == 0);          // INS V10.D[0],X0
  using Refs = std::vector<uint64_t>;
  for (const uint32_t flags : {0u, 1u, 4u, 12u}) {
    auto scan = [flags](std::vector<uint32_t> words, uint32_t header = 3, bool nested = false, uint32_t base = 10) {
      const uint32_t entries[] = {header, 5};
      const uint32_t masks[] = {1u << base, 1u << 12};
      CHECK(hex_arm64_program_scan_init(0x1000u, 0u, words.size(), flags) == HEX_OK);
      CHECK(hex_arm64_program_scan_add_entry_kills(entries, masks, nested ? 2 : 1) == HEX_OK);
      Refs refs;
      for (uint32_t word : words) {
        uint8_t kind{}, ref_kind{};
        uint64_t call_from{}, call_to{}, ref_from{}, ref_to{};
        uint32_t counts[2]{};
        CHECK(hex_arm64_program_scan_chunk(&word, 1, &kind, &call_from, &call_to, 1,
                                           &ref_from, &ref_to, &ref_kind, 1, counts) == HEX_OK);
        if (counts[1]) refs.push_back(ref_to);
      }
      return refs;
    };
    // ADD X2,X10,#24; ADD X10,X10,#16; LDRB. PRFM must not see
    // a promoted loop-carried value.
    CHECK((scan({page, add, nop, 0x91006142, add, load, prefetch, 0x54ffff81}) ==
           Refs{0x1010, 0x1028, 0x1020, 0x1020}));
    CHECK((scan({page, add, nop, 0x4e081c0a, add}) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, nop, umov, add, load}) == Refs{0x1010}));
    CHECK((scan({page, add, umov, add, load}, 0) == Refs{0x1010}));
    CHECK((scan({page, add, nop, 0x94000020, add, load}) == Refs{0x1010})); // BL
    CHECK((scan({page, add, nop, 0xd63f0000, add, load}) == Refs{0x1010})); // BLR X0
    CHECK((scan({page, add, nop, 0x14000002, add, load}) == Refs{0x1010})); // B
    // #1900/#2117: the speculative page is not a materialized pointer.
    CHECK((scan({page, nop, nop, add}) == Refs{}));
    CHECK((scan({page, add, page, nop, add}, 4) == Refs{0x1010}));
    CHECK((scan({page, nop, nop, load}) == Refs{0x1000}));
    CHECK((scan({page, add, nop, 0x9100415f}) == Refs{0x1010})); // ADD SP,X10,#16
    // A counted loop exits at +0x40, never at its first increment +0x20.
    // MOV X11,#3; loop: LDRB; ADD; SUBS X11,X11,#1; B.NE loop; LDRB
    CHECK((scan({page, add, 0xd280006b, load, add, 0xf100056b, 0x54ffffa1, load}) ==
           Refs{0x1010, 0x1010, 0x1020}));
    CHECK((scan({page, add, nop, add, nop, load}, 3, true) == Refs{0x1010, 0x1020}));
    // YWP 0x100167084: the loaded byte may be zero on the first visit.
    // The same CBNZ on a different register gives no such evidence.
    constexpr uint32_t next = 0x3840152b; // LDRB W11,[X9],#1
    CHECK((scan({page, add, nop, add, next, 0x35ffffcb, load}) == Refs{0x1010, 0x1020, 0x1020}));
    CHECK((scan({page, add, nop, add, next, 0x35ffffcc, load}) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, nop, add, next, 0x35ffffcb, add}) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, nop, nop, 0x54ffffe1, add}) == Refs{0x1010}));
    // MOVZ W11,#3; CBNZ W11,skip bypasses the first ADD.
    CHECK((scan({page, add, 0x5280006b, 0x3500006b, add, nop, load, 0x54ffff81}) == Refs{0x1010}));
    CHECK((scan({page, add, 0x5280006b, 0x3500006b, load}) == Refs{0x1010, 0x1010}));
    // Intervening NOP does not turn a constant into an unknown value.
    CHECK((scan({page, add, 0x5280006b, nop, 0x3500006b, add, nop, load, 0x54ffff61}) == Refs{0x1010}));
    CHECK((scan({page, add, nop, next, 0x3500006b, add}) == Refs{0x1010, 0x1020}));
    // #10205: TBNZ W11,#0,skip bypasses ADD for W11=3.
    CHECK((scan({page, add, 0x5280006b, 0x3700004b, add, 0x7100058c, 0x54ffffa1}) == Refs{0x1010}));
    // #10205: a completed pointer immediately before the header still
    // changes on each iteration. Keep the adjacent bare-page case (#6225).
    CHECK((scan({0xd280006b, page, add, load, add, 0xf100056b, 0x54ffffa1, load}) ==
           Refs{0x1010, 0x1010, 0x1020}));
    CHECK((scan({nop, nop, page, add, prefetch}) == Refs{0x1010, 0x1010}));
    // YWP 0x100c56fa8: outer X10 has not changed when an inner loop
    // counts in X12. Only the outer back-edge ends its first visit.
    CHECK((scan({nop, page, add, nop, nop, 0x9100058c, 0x54ffffe1, add, 0x54ffff61, load},
                3, true) == Refs{0x1010, 0x1020}));
    // YWP 0x100167078: LDRB W12,[X10]; CMP W11,W12; B.NE may fall through.
    constexpr uint32_t cmp = 0x6b0c017f, bne = 0x54000041;
    CHECK((scan({page, add, nop, load, cmp, bne, add}) == Refs{0x1010, 0x1010, 0x1020}));
    CHECK((scan({page, add, nop, load, 0x6b0b019f, bne ^ 1, add}) == Refs{0x1010, 0x1010, 0x1020}));
    CHECK((scan({page, add, nop, load, 0x6b0c019f, bne ^ 1, add}) == Refs{0x1010, 0x1010}));
    CHECK((scan({page, add, nop, load, 0x6b0d017f, bne, add}) == Refs{0x1010, 0x1010}));
    CHECK((scan({page, add, nop, load, cmp | 0x400, bne, add}) == Refs{0x1010, 0x1010}));
    CHECK((scan({page, add, nop, load, cmp, bne | 2, add}) == Refs{0x1010, 0x1010}));
    CHECK((scan({page, add, nop, nop, cmp, bne, add}) == Refs{0x1010}));
    // #10205: equality fallthrough after LDRB is impossible for 256.
    // W11 is the low word of X11; the latest MOVK wins in its own lane.
    constexpr uint32_t byte = 0x3940012c, half = 0x7940012c, mov256 = 0x5280200b;
    CHECK((scan({page, add, mov256, byte, cmp, bne, add}) == Refs{0x1010}));
    CHECK((scan({page, add, mov256, byte, 0x6b0b019f, bne, add}) == Refs{0x1010}));
    CHECK((scan({page, add, mov256, byte, cmp, bne ^ 1, add}) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, mov256, half, cmp, bne, add}) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, 0x52a0002b, half, cmp, bne, add}) == Refs{0x1010})); // 65536
    CHECK((scan({page, add, 0x1280000b, byte, cmp, bne, add}) == Refs{0x1010})); // -1
    CHECK((scan({page, add, 0x1280000b, 0xb940012c, cmp, bne, add}) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, 0xd2c0002b, byte, cmp, bne, add}) == Refs{0x1010, 0x1020})); // 1<<32
    CHECK((scan({page, add, mov256, nop, byte, cmp, bne, add}, 4) == Refs{0x1010}));
    CHECK((scan({page, add, mov256, 0x72801feb, byte, cmp, bne, add}, 4) == Refs{0x1010, 0x1020}));
    CHECK((scan({page, add, mov256, 0x72a0002b, half, cmp, bne, add}, 4) == Refs{0x1010}));
    // An adjacent ADR is already a complete address. Do not reuse its
    // increment at a counted-loop exit. PRFM may use the adjacent input.
    CHECK((scan({0xd280006b, 0x1000000a, load, add, 0xf100056b, 0x54ffffa1, load}, 2) ==
           Refs{0x1004, 0x1004, 0x1014}));
    CHECK((scan({0xd280006b, page, add, prefetch, add, 0xf100056b, 0x54ffffa1}) ==
           Refs{0x1010, 0x1010, 0x1020}));
    CHECK((scan({page, add, nop, prefetch}) == Refs{0x1010}));
    // YWP 0x10016679c: X22 survives BL. Accept only a direct W0 test here.
    constexpr uint32_t page22 = 0x90000016, add22 = 0x910042d6, bl = 0x94000020;
    CHECK((scan({page22, add22, nop, bl, 0x34000060, add22}, 3, false, 22) == Refs{0x1010, 0x1020}));
    CHECK((scan({page22, add22, nop, bl, 0x34000061, add22}, 3, false, 22) == Refs{0x1010}));
  }
}

// REG-FUNCTION-WINDOW-ABSENT
static std::vector<uint64_t> window(const std::vector<uint64_t>& starts, uint64_t anchor) {
  const uint32_t n = static_cast<uint32_t>(starts.size());
  std::vector<uint64_t> block(2u * n + 1024u * 3u);
  std::memcpy(block.data(), starts.data(), 8u * n);
  const int32_t count = hex_auto_function_window(reinterpret_cast<uint8_t*>(block.data()),
                                                 static_cast<uint32_t>(block.size() * 8u), n, anchor);
  CHECK(count >= 0);
  std::vector<uint64_t> out;
  for (int32_t i = 0; i < count; ++i) out.push_back(block[2u * n + 3u * static_cast<uint32_t>(i)]);
  return out;
}

// REG-TEXT-FOCUS: rows are a dense text ID times two, plus one if the text is
// about the goal. The heap buffer ends at the last row.
static int32_t text_focus(std::vector<uint32_t> rows, uint32_t evidence = 0) {
  std::vector<uint64_t> block((rows.size() + 1) / 2);
  std::memcpy(block.data(), rows.data(), rows.size() * 4);
  return hex_auto_function(reinterpret_cast<uint8_t*>(block.data()), static_cast<uint32_t>(rows.size() * 4),
                           20u, static_cast<uint32_t>(rows.size()), evidence);
}

static bool rv64_named(const char* name, const char* signature) {
  const uint8_t ret[] = {0x67u, 0x80u, 0u, 0u};
  if (hex_engine_decompile_riscv64(ret, 4u, 0x1000u, name, static_cast<uint32_t>(std::strlen(name)),
                                   HEX_RISCV64_ABI_LP64) != HEX_OK) return false;
  const std::string text(hex_riscv64_decomp_get_text_ptr(), hex_riscv64_decomp_get_text_len());
  return text.find(signature) != std::string::npos;
}

// REG-MERGE-SPAN-WIDE: rows {0, len} and {start, len} of one-byte elements.
static int32_t merge(uint32_t start, uint32_t len) {
  alignas(8) uint32_t p[] = {0u, 0u, len, 0u, 0u, 1u, 0u, start, len, 0u, 0u, 1u, 1u};
  return hex_auto_xref(p, sizeof(p), 7u, 2u, 0u);
}

// REG-RUST-V0-NAME: tests/rust-v0-goal-names.test.mjs has the same cases in JS.
static std::u16string rust_name(const std::u16string& name) {
  const std::vector<char16_t> exact(name.begin(), name.end());  // no terminator, so ASan sees overreads
  const auto c = hex::preset::callable({exact.data(), static_cast<uint32_t>(exact.size())});
  if (!c.rust) return u"";
  return std::u16string(c.owner.p, c.owner.n) + u"::" + std::u16string(c.leaf.p, c.leaf.n);
}
static void test_rust_names() {
  const std::u16string clone =
      u"_RNvXsz_NtCs8xXCd10qIOL_17cryptography_x5096commonNtB5_19AlgorithmParameters"
      u"NtNtCs25zxrg8kZAJ_4core5clone5Clone5clone";
  CHECK(rust_name(clone) == u"AlgorithmParameters::clone");
  CHECK(rust_name(u"_RNvMNtCs123_4game6playerNtB2_6Player8add_coin") == u"Player::add_coin");
  for (size_t n = 0; n < clone.size(); ++n) CHECK(rust_name(clone.substr(0, n)).empty());
  // Every single-character change either fails or still ends inside the symbol.
  for (size_t i = 0; i < clone.size(); ++i)
    for (char16_t c : {u'_', u'0', u'9', u'B', u'E', u'I', u'K', u'T', u'F', u'D', u'z'}) {
      std::u16string changed = clone;
      changed[i] = c;
      rust_name(changed);
    }
  // Ordinary names, self references and unbounded nesting.
  for (const char16_t* name : {u"_RewardCoin", u"_RC4_set_key", u"_RunLevel", u"_RNvB_4game", u"_RNvNvB2_1a1b",
                               u"_RNvC4game99x", u"_R", u"__R"})
    CHECK(rust_name(name).empty());
  CHECK(rust_name(u"_RINvC1a1b" + std::u16string(5000, u'R') + u"uE").empty());
  CHECK(rust_name(u"_RINvC1a1b" + std::u16string(5000, u'u') + u"E").empty());
}

// REG-PAC-SCAN: serial and parallel scans must agree with the decoder.
static void test_pac_scan() {
  const uint32_t words[] = {0xd503233f, 0xd50323bf, 0xd50320ff, 0xdac10020, 0xdac143e0,
    0xf8201420, 0xf8a01420, 0x5500201f, 0xd65f0bf0, 0xd73f092a, 0xd503201f};
  constexpr uint32_t n = sizeof(words)/sizeof(*words);
  for (uint32_t flags : {0u, 1u, 4u, 12u}) {
    uint8_t kinds[n]{}, refs[n]{};
    uint64_t from[n]{}, to[n]{}, rf[n]{}, rt[n]{};
    uint32_t counts[2]{};
    CHECK(hex_arm64_program_scan_init(0x1000, 0, n, flags) == HEX_OK);
    CHECK(hex_arm64_program_scan_chunk(words, n, kinds, from, to, n, rf, rt, refs, n, counts) == HEX_OK);
    for (uint32_t i=0; i<n; ++i) CHECK(kinds[i] == hex_arm64_classify_word(words[i]));
  }
  // REG-PAC-REGS: PACIA is read/modify/write, PACGA reads only Xn/Xm.
  const auto sign = hex::arm64::decode_reg_usage(0xdac10020);
  CHECK(sign.gp_read == 3 && sign.gp_write == 1);
  const auto generic = hex::arm64::decode_reg_usage(0x9ac23020);
  CHECK(generic.gp_read == 6 && generic.gp_write == 1);
  CHECK(hex::arm64::decode_reg_usage(0xd50323bf).gp_write == (1u << 30));
  CHECK(hex::arm64::decode_reg_usage(0xd503211f).gp_read == (3u << 16));
  CHECK(kills(0xdac10020) & 1u); // pacia x0, x1
  CHECK(kills(0xd503211f) & (1u << 17)); // pacia1716
  // REG-PAC-LINK: RETAASPPCR X16 consumes LR and X16, BLRAA writes LR.
  const auto ret = hex::arm64::decode_reg_usage(0xd65f0bf0);
  CHECK(ret.gp_read == 0x40010000 && ret.gp_write == 0);
  const auto call = hex::arm64::decode_reg_usage(0xd73f092a);
  CHECK(call.gp_read == 0x600 && call.gp_write == 0x40000000);
  // REG-PAC-BASE: signing the base after LDR/ADD invalidates the RMW.
  uint32_t rmw[] = {0xb9400801, 0x11000421, 0xdac10040, 0xb9000801};
  uint32_t state[384]{}, events[9]{};
  CHECK(hex_arm64_value_shapes(rmw, 4, state, events, 1) == 0);
  rmw[2] = 0xdac10043; // changing unrelated X3 preserves the event
  std::memset(state, 0, sizeof(state));
  CHECK(hex_arm64_value_shapes(rmw, 4, state, events, 1) == 1);
  const uint32_t amount[] = {0xb9400801, 0xb9400862, 0x0b020021, 0xdac10043, 0xb9000801};
  std::memset(state, 0, sizeof(state));
  CHECK(hex_arm64_value_shapes(amount, 5, state, events, 1) == 0);
  // LDRAA overwrites X1. UBFX must not reuse the previous field at +8.
  const uint32_t fields[] = {0xf9400401, 0xf8201421, 0xd3442c23, 0xd65f03c0};
  HexBitfieldAccess bf[4]{};
  HexStructFieldCandidate candidates[4]{};
  HexUnionOverlapGroup groups[4]{};
  HexBitfieldStructSummary summary{};
  CHECK(hex_bitfield_struct_scan(reinterpret_cast<const uint8_t*>(fields), sizeof(fields),
        bf, 4, candidates, 4, groups, 4, &summary) == HEX_OK);
  CHECK(summary.bf_count == 1 && bf[0].struct_offset == -1);
  for (uint32_t op : {0xd73f092au, 0x94000000u, 0xd63f0120u}) {
    const uint32_t lr[] = {0xf940041e, op, 0xd3442fc3, 0xd65f03c0};
    CHECK(hex_bitfield_struct_scan(reinterpret_cast<const uint8_t*>(lr), sizeof(lr),
          bf, 4, candidates, 4, groups, 4, &summary) == HEX_OK);
    CHECK(summary.bf_count == 1 && bf[0].struct_offset == -1);
  }
}

// REG-FLOW-PROBE: the 65th colliding address point exhausts insertion
// even when the caller never queries that slot. Return a batch warning.
static void test_probe_limit() {
  // REG-FLOW-PROTOCOL: even a single RET must advertise revised pass 7.
  uint32_t packet[] = {0, 0, 4, 0, 0, 0xd65f03c0};
  CHECK(hex::condition_flow::deep_batch(packet, sizeof(packet), 1, 0, 4, 0, 7) == HEX_OK);
  CHECK(packet[0] == 0x40000000u);
  constexpr uint32_t n = 65, index = 4 + 6*n;
  uint32_t buf[index+5]{};
  buf[0] = n;
  for (uint32_t i=0; i<n; ++i) buf[4+4*i+1] = i*8;
  buf[index+1] = 4;
  buf[index+4] = 0xd65f03c0;
  CHECK(hex::condition_flow::deep_batch(buf, sizeof(buf), 1, 1, 4, 0, 8) == HEX_OK);
  CHECK(buf[0] == (n | 0x80000000u));
}

int main() {
  test_pac_scan();
  test_probe_limit();
  test_rust_names();
  test_pc_relative_zero_register_does_not_write_sp();
  test_loop_first_visit();
  CHECK(merge(0x10u, 0x20u) == 0);
  CHECK(merge(0x80000000u, 0xC0000000u) != 0);

  // DEC-D2-007: LDR D1,literal targets V1. It neither changes X1
  // nor provides a GP base for field discovery.
  const uint32_t literal[] = {0xf9400441, 0x91000421, 0x5c000081, 0xf9000441};
  uint32_t state[384]{}, events[9]{};
  CHECK(hex_arm64_value_shapes(literal, 4, state, events, 1) == 1);
  CHECK(events[0] == 3 && events[1] == 8);
  // ARM64-R2-D6-001: self-adds with nonzero immediates change X1.
  CHECK(kills(0x91000421u) == 2u);
  CHECK(kills(0x91400421u) == 2u);
  CHECK(kills(0x91000021u) == 0u);
  CHECK(kills(0x91000041u) == 2u);
  // All 12-bit immediates, both shifts and every self-destination, including SP.
  // Addition modulo 2^64 fixes any input iff the increment is 0 modulo
  // 2^64. The maximum increment is 0xfff000, so literal zero is necessary.
  for (uint32_t reg = 0; reg < 32; ++reg) {
    for (uint32_t arg = 0; arg < 8192; ++arg) {
      const uint32_t w = 0x91000000u | (arg << 10) | (reg << 5) | reg;
      HexArm64PairedOffset p{};
      CHECK(hex_arm64_paired_offset(w, &p) && p.rn == reg && p.rd == reg);
      CHECK(p.imm == (arg % 4096) * (arg >= 4096 ? 4096u : 1u));
      CHECK(kills(w) == (arg % 4096 ? 1u << reg : 0u));
    }
  }
  CHECK(kills(0x3C810401u) == 1u);  // str q1,[x0],#16
  CHECK(kills(0x3C810C01u) == 1u);  // str q1,[x0,#16]!
  CHECK(kills(0x3DC00001u) == 0u);  // ldr q1,[x0]: X1 is not written

  using V = std::vector<uint64_t>;
  CHECK((window({0x100u, 0x200u, 0x300u}, 0x200u) == V{0x300u, 0x100u}));
  CHECK((window({0x100u, 0x300u, 0x400u}, 0x200u) == V{0x300u, 0x100u, 0x400u}));
  CHECK((window({0x300u}, 0x200u) == V{0x300u}));
  CHECK((window({0x100u}, 0x200u) == V{0x100u}));

  CHECK(text_focus({1u, 2u, 4u, 6u}) == 0);
  CHECK(text_focus({1u, 2u, 4u, 6u, 8u}) == 1);
  CHECK(text_focus({1u, 2u, 2u, 1u, 2u}) == 0);
  CHECK(text_focus({1u, 2u, 4u, 6u, 8u}, 1u << 15) == 0);
  CHECK(text_focus({0u, 2u, 4u, 6u, 8u}) == 0);
  CHECK(text_focus({3u}) == -1);
  CHECK(text_focus({1u}, 65536u) == -1);

  CHECK(rv64_named("sample", "uint64_t sample("));
  for (const char* name : {"uint64_t", "int32_t", "_Bool", "_Generic", "_Atomic", "while"})
    CHECK(rv64_named(name, (std::string("uint64_t fn_") + name + "(").c_str()));
  if (g_failures) return 1;
  std::puts("test_auto_scan_edges_native: PASS");
  return 0;
}
