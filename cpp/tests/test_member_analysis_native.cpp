#include <algorithm>
#include <cassert>
#include <cstdint>
#include <cstring>
#include <initializer_list>
#include <vector>

using U = uint32_t;
using V = uint64_t;
extern "C" int32_t hex_member_scan(U*, U, U);
extern "C" int32_t hex_member_rank(U*, U, U);

namespace {
// Exercise the packed browser ABI, including alignment and the 1 MiB workspace.
struct Buffer {
  std::vector<V> words;
  U size;
  explicit Buffer(U bytes) : words((bytes + 7) / 8), size(bytes) {}
  U* data() { return reinterpret_cast<U*>(words.data()); }
  uint8_t* bytes() { return reinterpret_cast<uint8_t*>(words.data()); }
};

U modification(std::initializer_list<U> code, U mask = 3) {
  const U out = 80 + ((code.size() * 4 + 7) & ~7u);
  Buffer b(out + 16 * 48 + 16384 * 4 + 1024 * 1024);
  U* d = b.data();
  d[0] = d[17] = code.size();
  d[2] = 1; d[5] = 16;
  std::memcpy(d + 20, code.begin(), code.size() * 4);
  const int n = hex_member_scan(d, b.size, 0);
  assert(n >= 0 && d[10] == 1 && !d[11]);
  for (int i = 0; i < n; ++i) {
    const auto* row = b.bytes() + out + i * 48;
    if (row[8] == 1 && row[16] == 48) return row[10] & mask;
  }
  return 0;
}

// REG-MEMBER-ELEMENT (#10227 + #10229): an unknown index can
// suggest a shape while unchanged. It never becomes a labeled field.
void unknown_index() {
  for (U extra : {0xd503201fu, 0x1e380141u}) { // NOP or FCVTZS W1,S10
    const U code[] = {0x1e380121, 0xb8617808, 0x0b020108, extra, 0xb8217808, 0xd65f03c0};
    constexpr U out = 80 + sizeof(code);
    Buffer b(out + 16 * 48 + 16384 * 4 + 1024 * 1024);
    U* d = b.data();
    d[0] = d[17] = 6; d[2] = 1; d[5] = 16;
    std::memcpy(d + 20, code, sizeof(code));
    const int n = hex_member_scan(d, b.size, 0);
    assert(n >= 0 && d[10] == 1 && !d[11]);
    bool adds = false;
    for (int i = 0; i < n; ++i) {
      const auto* row = b.bytes() + out + i * 48;
      assert(row[8] != 1);
      if (row[8] == 7) adds |= (row[10] & 1) != 0;
    }
    assert(adds == (extra == 0xd503201fu));
  }
}

// #10229/5077962425: use the scanner's actual register-offset decoder.
// MOV W3,#1; LDR/STR W9,[X8,X3,LSL #2] updates +52 relative to X0.
// An inadmissible displacement must produce no write, even at +48.
void constant_index() {
  constexpr U out = 104;
  Buffer b(out + 16 * 48 + 16384 * 4 + 1024 * 1024);
  U* d = b.data();
  d[0] = d[17] = 6; d[2] = 1; d[5] = 16;
  d[20] = 0x9100c008; // ADD X8,X0,#48
  d[23] = 0x0b020129; // ADD W9,W9,W2
  d[25] = 0xd65f03c0;
  auto check = [&](U mov, U option, bool scaled, int expected) {
    const U mode = (option << 13) | (U(scaled) << 12);
    d[21] = mov; d[22] = 0xb8630909 | mode; d[24] = 0xb8230909 | mode;
    const int n = hex_member_scan(d, b.size, 0);
    assert(n >= 0 && d[10] == 1 && !d[11]);
    int writes = 0;
    for (int i = 0; i < n; ++i) {
      const auto* row = b.bytes() + out + i * 48;
      if (row[8] != 1) continue;
      V place;
      std::memcpy(&place, row + 16, sizeof(place));
      assert(expected >= 0 && place == U(expected));
      assert((row[10] & 3) == 1 && row[11] == 0 && row[32] == 1);
      ++writes;
    }
    assert(writes == (expected >= 0));
  };
  for (U option : {2u, 3u, 6u, 7u}) {
    check(0x52800023, option, true, 52);
    check(0x52800023, option, false, 49);
    check(0x52800003, option, true, 48);
    check(0x12800003, option, true, option == 6 ? 44 : -1); // W3 = 0xffffffff
    check(0x92800003, option, true, option >= 6 ? 44 : -1); // X3 = -1
    check(0xd2e80003, option, true, (option & 1) ? -1 : 48); // X3 = 1<<62
  }
  check(0x12800163, 6, true, 0);  // SXTW(-12) * 4
  check(0x12800183, 6, true, -1); // SXTW(-13) * 4
  check(0xd2f00003, 7, true, -1); // INT64_MIN
}

void scanner() {
  // REG-FLOAT-CONVERT (#10227): keep the arithmetic classification
  // through SCVTF, FADD and FCVTZS without reusing the old index bits.
  assert(modification({0xb9403008, 0x1e220101, 0x1e202821, 0x1e380028, 0xb9003008}, 15) == 1);
  assert(modification({0xbd403001, 0x5e21d821, 0x1e202821, 0x1e380028, 0xb9003008}, 15) == 1);
  // T1-B1: plain, shifted and extended 64-bit additions at [x0,#48].
  for (U add : {0x8b010108u, 0x8b010908u, 0x8b21c108u})
    assert(modification({0xf9401808, add, 0xf9001808}) == 1);
  // 2g-1: X0 as an arithmetic operand must not replace the loaded field.
  for (U r : {0u, 1u, 3u}) {
    assert(modification({0xf9401848, 0x8b000108u | r << 16, 0xf9001848}) == 1);
    assert(modification({0xf9401848, 0xcb000108u | r << 16, 0xf9001848}) == 2);
    assert(modification({0xf9401848, 0x8b000908u | r << 16, 0xf9001848}) == 1);
    assert(modification({0xb9403048, 0x0b000108u | r << 16, 0xb9003048}) == 1);
    assert(modification({0xb9403048, 0x4b000108u | r << 16, 0xb9003048}) == 2);
  }
  // T1-B2: narrow the index, or overwrite one byte before reloading it.
  const U addr = 0x8b010808, load = 0xb9403109, add = 0x0b020129, store = 0xb9003109;
  assert(modification({addr, load, add, addr, store}) == 1);
  assert(modification({addr, load, add, 0x2a0103e1, addr, store}) == 0);
  assert(modification({0xf9400801, addr, load, add, 0x39005403, 0xf9400801, addr, store}) == 0);
  constexpr U reload = 0xf9400801, sub = 0xd10103ff, save = 0xf9000be0, restore = 0xf9400be8, bl = 0x94000010;
  assert(modification({reload, addr, load, add, reload, addr, store}) == 1);
  assert(modification({sub, reload, addr, load, add, 0x910043e5, 0x9a8000a5, 0xf90008a3, reload, addr, store}) == 0);
  assert(modification({sub, reload, addr, load, add, 0xaa0003e5, 0xb4000043, 0x910043e5, 0xf90008a3, reload, addr, store}) == 0);
  assert(modification({0xb9401001, addr, load, add, 0xb9801001, addr, store}) == 0);
  assert(modification({sub, addr, load, add, 0xb90013e1, 0xb94013e1, addr, store}) == 0);
  assert(modification({addr, load, add, 0x1a810021, addr, store}) == 0);
  for (U select : {0x9a811421u, 0xda811021u, 0xda811421u})
    assert(modification({addr, load, add, select, addr, store}) == 0);
  assert(modification({addr, load, add, 0x1e270024, 0x9e660081, addr, store}) == 0);
  assert(modification({sub, addr, load, add, 0x9e670024, 0xbd0013e4, 0xbd4013e4, 0x9e660081, addr, store}) == 0);
  // T1-B2: FMOV through H or D[1], a select and unary transforms
  // cannot carry X1 unchanged. Only the D copy preserves the update.
  for (U back : {0x9ee600a1u, 0x9eae00a1u})
    assert(modification({addr, load, add, 0x9e670025, back, addr, store}) == 0);
  assert(modification({addr, load, add, 0x9eaf0025, 0x9e6600a1, addr, store}) == 0);
  for (U op : {0x1e250ca5u, 0x1e650ca5u, 0x1e2140a5u, 0x1e20c0a5u, 0x1e6558a5u, 0x1e6040a5u})
    assert(modification({addr, load, add, 0x9e670025, op, 0x9e6600a1, addr, store}) == (op == 0x1e6040a5u));
  // T1-B3: spill x0, move SP by an unknown amount, then try to reload.
  assert(modification({0xd10103ff, 0xf9000be0, 0xf9400be8, load, add, store}) == 1);
  assert(modification({0xd10103ff, 0xf9000be0, 0xcb2363ff, 0xf9400be8, load, add, store}) == 0);
  assert(modification({sub, save, 0x910043e8, bl, restore, load, add, store}) == 0);
  assert(modification({sub, save, 0x910103ff, bl, sub, restore, load, add, store}) == 0);
  assert(modification({sub, save, 0xeb2363ff, bl, restore, load, add, store}) == 1);
  assert(modification({sub, save, 0x910043f3, restore, load, add, store, 0xaa1303ea, 0xf9000143, 0xb5ffff43}) == 0);
  for (U offset : {0u, 8u, 16u, 32u})
    assert(modification({sub, save, 0x910003e8u | offset << 10, bl, restore, load, add, store}) == (offset == 32));
  assert(modification({sub, save, 0x910043ea, 0xaa1f0148, bl, restore, load, add, store}) == 0);
  // T1-B3: the first FP/SIMD transfer itself exposes the spill.
  for (U transfer : {0x9e670149u, 0x9eaf0149u, 0x4e080d49u, 0x4e181d49u, 0x9e02ed49u, 0x9e630149u})
    assert(modification({sub, save, 0x910043ea, transfer, bl, restore, load, add, store}) == 0);
  for (U publish : {0x9e660168u, 0xfd00002bu})
    assert(modification({sub, save, 0x910043ea, 0x9e670149, 0x4ea91d2b, publish, bl, restore, load, add, store}) == 0);
  // 2g-2: FMOV through D9[1] obscures the address used by STR X3,[X11].
  constexpr U copy = 0xaa0003e8, slot = 0x910043ea, upper = 0x9eaf0149, back = 0x9eae012b, replace = 0xf9000163;
  assert(modification({sub, save, copy, load, add, slot, upper, back, replace, restore, store}) == 0);
  assert(modification({sub, save, copy, load, add, slot, 0x9e670149, 0x9e66012b, replace, restore, store}) == 0);
  assert(modification({sub, save, copy, load, add, slot, upper, back, restore, store}) == 1);
  assert(modification({sub, save, copy, load, add, 0x910083ea, upper, back, replace, restore, store}) == 1);
  // T1-B4: split and fused negative products both subtract.
  assert(modification({0xbd403003, 0xbd401001, 0x1e20c021, 0x1e214000, 0x1e210800, 0x1e202863, 0xbd003003}) == 2);
  assert(modification({0xbd403003, 0xbd401001, 0x1e20c021, 0x1e214000, 0x1f010c03, 0xbd003003}) == 2);
  // T1-B4: FABS clears FNEG, while a branch around FNEG has unknown sign.
  assert(modification({0xbd403003, 0x1e214000, 0x1e20c000, 0x1e202863, 0xbd003003}) == 1);
  assert(modification({0xbd403003, 0xb4000041, 0x1e214000, 0x1e202863, 0xbd003003}) == 0);
  assert(modification({0xbd403003, 0xb4000041, 0x1e214021, 0x1e210800, 0x1e202863, 0xbd003003}) == 0);
  assert(modification({0xbd403003, 0x1e202863, 0x1e214063, 0xbd003003}) == 0);
  assert(modification({0xbd403003, 0x1e214021, 0x1e210800, 0x1e202863, 0xbd003003}) == 2);
}

// T1-B5: verify the scanner's raw edge flags and displacement before
// packing. Every extension and legal shift is exercised, including the
// commuted case where shifting the base would not preserve the address.
void forwarding() {
  constexpr U out = 96;
  Buffer b(out + 16 * 48 + 16384 * 4 + 1024 * 1024);
  U* d = b.data();
  d[0] = d[17] = 3; d[2] = 1; d[5] = 16; d[22] = 0x14000040;
  auto edge = [&](U first, U second, U flags, U displacement) {
    d[20] = first; d[21] = second;
    const int rows = hex_member_scan(d, b.size, 0);
    assert(rows > 0 && d[10] == 1 && !d[11]);
    int edges = 0;
    for (int i = 0; i < rows; ++i) {
      const auto* r = b.bytes() + out + i * 48;
      if (r[8] != 8) continue; // Passed rows for untouched arguments
      assert(U(r[11] | (r[10] << 1)) == flags && d[out / 4 + i * 12 + 3] == displacement);
      ++edges;
    }
    assert(edges == 1);
  };
  constexpr U nop = 0xd503201f, eight = 0xd2800102;
  for (U op : {0x8b020400u, 0x8b22c000u, 0x8b010000u, 0x8b000040u, 0x9b030040u, 0xca000040u})
    edge(nop, op, 0x63, 0);
  edge(0xb4000043, 0x91004000, 0x63, 0);
  // 2g-3/4: DUP loses exact identity and a join with SP keeps a stack
  // alias. Both results can still carry X0. A distinct load is clean.
  edge(0x4e080c05, 0x9e6600a0, 0x63, 0);
  edge(0x910043e4, 0x9a840000, 0x63, 0);
  edge(0xb4000043, 0x910043e0, 0x63, 0);
  edge(nop, 0xf9400c00, 0x23, 0);
  edge(eight, 0x8b000040, 0x33, 8);
  edge(eight, 0x8b000440, 0x63, 0);
  for (U option = 0; option < 8; ++option)
    for (U shift = 0; shift <= 4; ++shift)
      edge(eight, 0x8b220000 | option << 13 | shift << 10, 0x33, 8u << shift);
  for (U shift = 0; shift < 64; ++shift) {
    edge(eight, 0x8b020000 | shift << 10, shift <= 17 ? 0x33 : 0x63, shift <= 17 ? 8u << shift : 0);
    for (U op : {0x8b420000u, 0x8b820000u})
      edge(eight, op | shift << 10, 0x33, U(V(8) >> shift));
  }
}

void texts() {
  // T1-B6: a text table may contain both address forms once, in order.
  Buffer b(64 + 2 * 24 + 1024 * 1024);
  U* d = b.data();
  d[3] = 2; d[16] = d[22] = 256;
  assert(hex_member_scan(d, b.size, 1) == -1);
  d[27] = 1;
  assert(hex_member_scan(d, b.size, 1) == 0);
  d[27] = 2;
  assert(hex_member_scan(d, b.size, 1) == -1);
}

// #10227 and #10229 both used header word 2. An own-text hint and
// a caller of the same writer must coexist, with separate source sites.
void context_and_caller() {
  Buffer leads(32 + 16 + 16 + 2 * 16 + 16 + 2 * 8);
  U* l = leads.data();
  l[0] = l[2] = l[3] = 1; l[1] = 2;
  l[8] = 1; l[9] = 3; l[10] = 0x3f800000; l[11] = 1;
  l[12] = 1; l[13] = 0x3f800000;
  l[24] = 2; l[25] = 1; l[27] = 0x03000007;
  assert(hex_member_rank(l, leads.size, 3) == 2);
  assert(l[10] == 0x40400000 && l[19] == 1 && l[23] == 0);
  assert(l[28] == 1 && l[29] == 3 && l[30] == 2 && l[31] == 7);
  assert(hex_member_rank(l, leads.size - 8, 3) == -1);
  // REG-MEMBER-JOINT (tests/member-joint-answer.test.mjs): kind 3, a label beside
  // the field, adds 2 * 1.4 to the form and marks it as the answer. Kind 4 is unknown.
  l[10] = 0x3f800000; l[14] = 3;
  assert(hex_member_rank(l, leads.size, 3) == 2);
  assert(l[10] == 0x40733333 && l[5] == 1 && l[19] == 0);
  l[14] = 4;
  assert(hex_member_rank(l, leads.size, 3) == -1);
}

// REG-MEMBER-MASKED-LOOP (tests/member-masked-value.test.mjs): X0+4 and the
// reversed key at X0+8, plus W1, handed on to the setter of the same object.
void masked_loop() {
  constexpr U code[] = {0xd2800008, 0x52800169, 0x9100300a, 0x8b08000b, 0x3940116b, 0x3869680c, 0x4a0b018b,
    0x3828694b, 0x91000508, 0xd1000529, 0xf100111f, 0x54ffff01, 0xb9400fe8, 0x0b010101, 0x14000100};
  constexpr U words = sizeof(code) / 4, out = 80 + ((sizeof(code) + 7) & ~7u);
  Buffer b(out + 32 * 48 + 16384 * 4 + 1024 * 1024);
  U* d = b.data();
  const auto masked = [&](U changed, U word) {
    d[0] = d[17] = words; d[2] = 1; d[5] = 32; d[16] = 0;
    std::memcpy(d + 20, code, sizeof(code));
    if (changed < words) d[20 + changed] = word;
    const int n = hex_member_scan(d, b.size, 0);
    assert(n >= 0 && d[10] == 1);
    for (int i = 0; i < n; ++i) {
      const auto* row = b.bytes() + out + i * 48;
      if (row[8] != 7 || !(row[10] & 32)) continue;
      assert(row[9] == 4 && row[16] == 4 && row[28] == 4 && row[32] == 1 && row[33] == 2 && row[34] == 1 && row[35] == 1);
      return true;
    }
    return false;
  };
  d[2] = 1;
  // ADD X10,X0,#12 is no frame address: the loop writes the object itself.
  assert(!masked(words, 0));
  assert(masked(2, 0x910033ea));                                      // ADD X10,SP,#12
  // Any other word in the loop is either rejected or bounded.
  U seed = 1;
  for (U round = 0; round < 60000; ++round) {
    seed = seed * 1664525u + 1013904223u;
    const U at = seed >> 8 & 15, word = seed * 0x9e3779b1u;
    d[2] = 1; d[0] = d[17] = words; d[5] = 32; d[16] = 0;
    std::memcpy(d + 20, code, sizeof(code));
    d[22] = 0x910033ea;
    if (at < words) d[20 + at] = round & 1 ? word : d[20 + at] ^ 1u << (word >> 27);
    const int n = hex_member_scan(d, b.size, 0);
    assert(n >= 0 && n <= 32 && d[10] == 1);
  }
}

// REG-MEMBER-HELPER / REG-MEMBER-NEAREST (tests/member-masked-value.test.mjs).
void called_words() {
  const float one = 1;
  U bits; std::memcpy(&bits, &one, 4);
  constexpr U kOther = 0xffffffff;
  const auto hint = [&](std::initializer_list<U> mentions, std::initializer_list<U> calls) {
    const U m = mentions.size() / 4, c = calls.size() / 4;
    Buffer b(32 + (m + 2 * c) * 16);
    U* d = b.data();
    d[0] = m; d[1] = d[2] = c;
    std::copy(mentions.begin(), mentions.end(), d + 8);
    std::copy(calls.begin(), calls.end(), d + 8 + m * 4);
    const int n = hex_member_rank(d, b.size, 4);
    assert(n >= 0 && U(n) == d[4]);
    const U* row = d + 8 + (m + c) * 4;
    float weight = 0;
    if (n) std::memcpy(&weight, row + 1, 4);
    struct Out { int n; U callee, kind, text; float weight; };
    return Out{n, row[0], row[2], row[3], weight};
  };
  auto r = hint({1, 10, bits, 7}, {1, 12, 9, 1});
  assert(r.n == 1 && r.callee == 9 && r.kind == 1 && r.text == 7 && r.weight == 1);
  r = hint({1, 10, bits, 7}, {1, 200, 9, 1});
  assert(r.weight == .5f);                                            // far from the text
  r = hint({1, 10, bits, 7}, {1, 12, 9, 80});
  assert(r.weight > .09f && r.weight < .11f);                         // one of eighty callers
  r = hint({1, 10, bits, 7, 1, 300, bits, kOther}, {1, 305, 9, 1});
  assert(r.n == 1 && r.kind == 2);                                    // the other quantity stands beside the call
  r = hint({1, 10, bits, 7, 2, 10, bits, kOther}, {1, 12, 9, 2, 2, 12, 9, 2});
  assert(r.kind == 1);                                                // one caller each: the word asked for stays
  assert(hint({}, {1, 12, 9, 1}).n == 0);
}

// REG-MEMBER-GROWS / REG-MEMBER-DELEGATE (tests/member-masked-value.test.mjs).
void relayed_calls() {
  // op 5: {callers, flags, word, relayed}. Only a changed value named by its callers, with few callers.
  constexpr U kOther = 0xffffffff;
  const U named[] = {3, 1, 0, 0,  3, 1 | 16, 2, 0,  3, 1, 1, 0,  17, 1, 2, 0,  3, 1, 2, 1,  3, 256, 2, 0,  3, 2, 2, 0,
    3, 1 | 8, 2, 0,  3, 1 | 8 | 512, 2, 0,  3, 1, 2, 0};
  constexpr U n = sizeof(named) / 16;
  Buffer w(32 + sizeof(named) + 32);
  U* d = w.data();
  d[0] = n;
  std::memcpy(d + 8, named, sizeof(named));
  assert(hex_member_rank(d, w.size, 5) == 4 && d[4] == 4);
  const U expected[] = {1, 1, 6, kOther, 7, 0, 8, kOther};
  assert(!std::memcmp(d + 8 + n * 4, expected, sizeof(expected)));
  d[0] = n + 1;
  assert(hex_member_rank(d, w.size, 5) == -1);

  // op 6: sixty-four direct writers, five callers of the first one.
  constexpr U kList = 64, kCalls = 6;
  Buffer b(32 + (kList + kCalls + kList) * 16);
  U* m = b.data();
  const auto fill = [&](U relayed) {
    m[0] = kList; m[1] = kCalls; m[2] = kList;
    for (U i = 0; i < kList; ++i) {
      const double points = i ? 30 - i * .1 : 50;
      std::memcpy(m + 8 + i * 4, &points, 8);
      m[8 + i * 4 + 2] = 1000 + i; m[8 + i * 4 + 3] = i >= kList - relayed;
    }
    for (U i = 0; i < kCalls; ++i) { U* c = m + 8 + (kList + i) * 4; c[0] = 0; c[1] = 7; c[2] = 1 + (i < 5 ? i : 4); c[3] = i == 1; }
    m[8 + kList * 4 + 1] |= 0x80000000u;                              // function 1 pays
  };
  const auto directs = [&] {
    U count = 0;
    double last = 1e9;
    for (U i = 0; i < kList; ++i) {
      const U* out = m + 8 + (kList + kCalls + i) * 4;
      double points; std::memcpy(&points, out, 8);
      assert(points <= last); last = points;
      count += out[2] != kOther;
    }
    return count;
  };
  fill(0);
  assert(hex_member_rank(m, b.size, 6) == int32_t(kList) && directs() == 60);
  // The writer's own order: the payment last, a function with a text before it.
  const U* calls = m + 8 + kList * 4;
  assert(calls[2] == 3 && calls[(kCalls - 2) * 4 + 2] == 2 && calls[(kCalls - 1) * 4 + 2] == 1);
  fill(4);
  assert(hex_member_rank(m, b.size, 6) == int32_t(kList) && directs() == 60);
  fill(0); m[2] = 65;
  assert(hex_member_rank(m, b.size + 16, 6) == -1);
  fill(0); m[8 + kList * 4] = kList;
  assert(hex_member_rank(m, b.size, 6) == -1);
}

void ranking() {
  // T1-B5: label 48, writer 48 + 16*i, tail callers selecting 0 and 1.
  constexpr U out = 32 + 32 + 32 + 8, edges = out + 3 * 24 + 16384 * 4 + 8;
  Buffer b(edges + 2 * 16 + 4);
  U* d = b.data();
  d[0] = d[1] = 1; d[2] = 3; d[3] = 2;
  d[8] = 48;
  d[15] = 4 | (1 << 8) | (0x54 << 16);
  const float weight = 1;
  std::memcpy(d + 18, &weight, sizeof(weight));
  d[19] = 4; d[20] = 48;
  U* e = d + edges / 4;
  e[0] = 1; e[3] = 0x03010001;
  e[4] = 2; e[7] = 0x03020001;
  assert(hex_member_rank(d, b.size, 1) == 2);
  assert(d[out / 4 + 2] == 0 && d[out / 4 + 8] == 1);

  // T1-M2 (bounds.cpp): sites are zero-based word indices in both modes.
  for (U site : {0u, 16383u, 16384u, 65535u}) {
    e[7] = 0x03020000 | site;
    assert(hex_member_rank(d, b.size, 1) == (site < 16384 ? 2 : -1));
    Buffer leads(32 + 16 + 2 * 16 + 16 + 2 * 8);
    U* l = leads.data();
    l[0] = l[3] = l[8] = l[11] = 1; l[1] = 2; l[10] = 0x3f800000;
    l[20] = 2; l[21] = 1; l[23] = 0x03000000 | site;
    assert(hex_member_rank(l, leads.size, 3) == (site < 16384 ? 2 : -1));
    if (site < 16384) assert(l[26] == 2 && l[27] == site);
  }

  // T1-M2: inconsistent call totals, too many sites, impossible thunks.
  e[4] = 1; e[7] = 0x03020002;
  assert(hex_member_rank(d, b.size, 1) == -1);
  e[7] = 0x05020002;
  assert(hex_member_rank(d, b.size, 1) == -1);
  e[3] = 0x05010001;
  assert(hex_member_rank(d, b.size, 1) == 2);
  e[4] = 2;
  for (U flags : {0x82000000u, 0x85000000u, 0x83000001u, 0x83010000u}) {
    e[7] = flags;
    assert(hex_member_rank(d, b.size, 1) == -1);
  }
  // T1-B5: forwarding is mandatory on thunks and displaced objects.
  for (U flags : {0x83000000u, 0x93000000u, 0xa3000000u, 0xb2000000u, 0xb5000000u,
                  0xb3000001u, 0xb3010000u, 0x23010000u, 0x03420001u, 0x53000001u, 0xc3000000u, 0xf3000000u}) {
    e[7] = flags;
    assert(hex_member_rank(d, b.size, 1) == -1);
  }
  // T1-B5: 0x40 now marks a valid but unusable X0 path. Unlike an
  // ordinary unknown base it cannot contribute a third match or carry +16.
  e[7] = 0x43000001;
  assert(hex_member_rank(d, b.size, 1) == 2);
  e[6] = 16;
  assert(hex_member_rank(d, b.size, 1) == -1);
  e[6] = 0;
  e[7] = 0x03410001; // 65 is known out of range
  assert(hex_member_rank(d, b.size, 1) == 2);
  e[6] = 16;
  assert(hex_member_rank(d, b.size, 1) == -1);
  e[7] = 0x13410001;
  assert(hex_member_rank(d, b.size, 1) == 2);
  e[6] = 0;
  e[7] = 0xb3000000;
  assert(hex_member_rank(d, b.size, 1) == 3);
}
} // namespace

int main() {
  scanner();
  unknown_index();
  constant_index();
  forwarding();
  texts();
  context_and_caller();
  masked_loop();
  called_words();
  relayed_calls();
  ranking();
  return 0;
}
