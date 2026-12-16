// PR9993 round 96, rows 8-10 (cpp/src/analysis/hexsig_engine.cpp B4/B6/B8): differential probe.
// Built once per revision; prints one line per scenario.
#include "hex_hexsig.hpp"
#include "hex_type_system.hpp"

#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

// ---- arena stubs: a single always-mounted slot ----
static uint8_t g_slot[1u << 23];
static uint32_t g_used = 0u;
extern "C" uint8_t* hex_type_arena_alloc_slot(uint32_t, uint32_t bytes) {
  if (bytes > sizeof(g_slot)) return nullptr;
  g_used = bytes;
  return g_slot;
}
extern "C" HexStatus hex_type_arena_slot_info(uint32_t slot, HexTypeArenaSlotInfo* out) {
  if (!out) return HEX_ERR_INVALID_ARG;
  std::memset(out, 0, sizeof(*out));
  out->slot_id = slot;
  out->capacity = sizeof(g_slot);
  out->used = g_used;
  out->flags = HEX_ARENA_FLAG_MOUNTED;
  out->generation = 7u;
  return HEX_OK;
}

namespace {
void w16(uint8_t* p, uint32_t o, uint16_t v) { p[o] = v & 0xFF; p[o + 1] = v >> 8; }
void w32(uint8_t* p, uint32_t o, uint32_t v) { for (int i = 0; i < 4; ++i) p[o + i] = (v >> (8 * i)) & 0xFF; }
void w64(uint8_t* p, uint32_t o, uint64_t v) { w32(p, o, (uint32_t)v); w32(p, o + 4, (uint32_t)(v >> 32)); }
uint32_t fnv32_pack(const uint8_t* p, uint32_t len) {
  uint32_t h = 0x811C9DC5u;
  for (uint32_t i = 0; i < len; ++i) { uint8_t b = (i >= 0x1C && i < 0x20) ? 0 : p[i]; h ^= b; h *= 0x01000193u; }
  return h;
}
struct Item {
  std::string name;
  std::vector<uint32_t> words;
  uint16_t base_conf;
  uint16_t eflags;
  int patch_word = -1;         // if >=0: overwrite norm/mask word (breaks exact hash)
  uint32_t patch_norm = 0, patch_mask = 0;
  uint8_t arch = HEX_SIG_ARCH_ARM64;
  std::vector<uint8_t> raw;    // x64 prologue bytes (when arch == X64)
  uint16_t tail_off = 0, tail_len = 0, tail_crc = 0;
};
uint16_t g_pack_version = 1;
std::vector<uint8_t> make_pack(const std::vector<Item>& items) {
  std::vector<uint8_t> pool; std::vector<std::pair<uint32_t, uint16_t>> locs;
  for (auto& it : items) { locs.push_back({(uint32_t)pool.size(), (uint16_t)it.name.size()}); for (char c : it.name) pool.push_back(c); pool.push_back(0); }
  const uint32_t eo = 32, n = items.size(), so = eo + n * 96, tot = so + pool.size();
  std::vector<uint8_t> b(tot, 0);
  b[0] = 'H'; b[1] = 'S'; b[2] = 'I'; b[3] = 'G';
  w16(b.data(), 4, g_pack_version); w16(b.data(), 6, HEX_SIG_ARCH_ARM64 | HEX_SIG_ARCH_X64);
  w32(b.data(), 8, n); w32(b.data(), 12, eo); w32(b.data(), 16, so); w32(b.data(), 20, pool.size()); w32(b.data(), 24, tot);
  for (uint32_t i = 0; i < n; ++i) {
    auto& it = items[i];
    std::vector<uint8_t> code(it.words.size() * 4);
    for (size_t k = 0; k < it.words.size(); ++k) w32(code.data(), k * 4, it.words[k]);
    if (it.arch == HEX_SIG_ARCH_X64) code = it.raw;
    uint8_t norm[32] = {}, mask[32] = {}; alignas(8) uint64_t h = 0;
    HexStatus nst = it.arch == HEX_SIG_ARCH_X64
        ? hex_hexsig_normalize_x64(code.data(), code.size(), norm, mask, &h)
        : hex_hexsig_normalize_arm64_ex(code.data(), code.size(), HEX_SIG_FLAG_CROSS_TOOLCHAIN, norm, mask, &h);
    if (nst != HEX_OK) { std::puts("norm fail"); }
    if (it.patch_word >= 0) { w32(norm, it.patch_word * 4, it.patch_norm); w32(mask, it.patch_word * 4, it.patch_mask); }
    const uint32_t e = eo + i * 96; const uint8_t pl = code.size() < 32 ? code.size() : 32;
    w64(b.data(), e, h); w32(b.data(), e + 8, locs[i].first); w16(b.data(), e + 12, locs[i].second);
    w16(b.data(), e + 0x14, it.eflags); b[e + 0x16] = it.arch; b[e + 0x17] = pl;
    w16(b.data(), e + 0x0E, it.tail_crc); w16(b.data(), e + 0x10, it.tail_off); w16(b.data(), e + 0x12, it.tail_len);
    w16(b.data(), e + 0x18, pl); w16(b.data(), e + 0x1A, 0); w16(b.data(), e + 0x1C, it.base_conf);
    std::memcpy(b.data() + e + 0x20, norm, 32); std::memcpy(b.data() + e + 0x40, mask, 32);
  }
  std::memcpy(b.data() + so, pool.data(), pool.size());
  w32(b.data(), 0x1C, fnv32_pack(b.data(), tot));
  return b;
}
std::vector<uint8_t> bytes(const std::vector<uint32_t>& w) {
  std::vector<uint8_t> c(w.size() * 4); for (size_t k = 0; k < w.size(); ++k) w32(c.data(), k * 4, w[k]); return c;
}
const std::vector<uint32_t> fnA = {0xA9BE7BFDu, 0x910003FDu, 0x90000001u, 0x91004021u,
                                   0x94000000u, 0xF100001Fu, 0xA8C27BFDu, 0xD65F03C0u};
// Plain fixed-bit function (no ADRP wildcards).
const std::vector<uint32_t> fnP = {0xA9BF7BFDu, 0x910003FDu, 0xD2800020u, 0xD2800041u,
                                   0x8B010000u, 0xF100001Fu, 0xA8C17BFDu, 0xD65F03C0u};
const uint32_t W = HEX_SIG_ENTRY_HAS_WILDCARDS;
void show(const char* tag, HexStatus st, const HexSigMatchResult& r) {
  std::printf("%s st=%d status=%u idx=%d conf=%u runner=%u cands=%u\n", tag, (int)st, r.status,
              (int)r.entry_index, r.confidence, r.runner_up_conf, r.candidate_count);
}
}  // namespace

int main() {
  std::setvbuf(stdout, nullptr, _IONBF, 0);
  const uint32_t F = HEX_SIG_FLAG_CROSS_TOOLCHAIN | HEX_SIG_FLAG_HASH_PREFILTER;
  HexSigMatchResult r{};
  // S1 min_confidence must gate the computed score, not base_confidence.
  {
    auto pk = make_pack({{"wild", fnA, 920, (uint16_t)W}});
    hex_hexsig_mount(pk.data(), pk.size());
    auto q = bytes(fnA);
    HexStatus st = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
    show("S1.min0", st, r);
    const uint32_t gate = r.confidence + 1u;  // above computed score, below base 920?
    std::printf("S1.gate=%u (base 920)\n", gate);
    st = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, gate, &r);
    show("S1.ex.gate", st, r);
    HexSigCandidate c[4]{};
    uint32_t n = hex_hexsig_match_fn_candidates(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, gate, 4, c, 4);
    std::printf("S1.cand.gate n=%u\n", n);
  }
  // S2a: exact short entry + longer VERSION_MASKED entry; masked scan must still run.
  {
    std::vector<uint32_t> q = fnP; q[5] = 0xF100041Fu;  // cmp x0,#1 instead of #0
    Item shortE{"short_exact", {fnP[0], fnP[1], fnP[2], fnP[3]}, 900, 0};
    Item longM{"long_masked", fnP, 900, (uint16_t)(W | HEX_SIG_ENTRY_VERSION_MASKED), 5, 0xF100001Fu & 0xFFC003FFu, 0xFFC003FFu};
    auto pk = make_pack({shortE, longM});
    hex_hexsig_mount(pk.data(), pk.size());
    auto qb = bytes(q);
    HexStatus st = hex_hexsig_match_fn_ex(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
    show("S2a.ex", st, r);
    HexSigCandidate c[4]{};
    uint32_t n = hex_hexsig_match_fn_candidates(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F, 0u, 4, c, 4);
    std::printf("S2a.cand n=%u", n); for (uint32_t i = 0; i < n && i < 4; ++i) std::printf(" [%u k%u p%u]", c[i].entry_index, c[i].match_kind, c[i].prologue_len); std::puts("");
  }
  // S2b: same, but the long entry carries only HAS_WILDCARDS (no VERSION_MASKED).
  {
    std::vector<uint32_t> q = fnP; q[5] = 0xF100041Fu;
    Item shortE{"short_exact", {fnP[0], fnP[1], fnP[2], fnP[3]}, 900, 0};
    Item longW{"long_wild", fnP, 900, (uint16_t)W, 5, 0xF100001Fu & 0xFFC003FFu, 0xFFC003FFu};
    auto pk = make_pack({shortE, longW});
    hex_hexsig_mount(pk.data(), pk.size());
    auto qb = bytes(q);
    HexStatus st = hex_hexsig_match_fn_ex(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
    show("S2b.ex", st, r);
    // Only the wildcard entry, no exact competitor: reachable at all?
    auto pk2 = make_pack({longW});
    hex_hexsig_mount(pk2.data(), pk2.size());
    st = hex_hexsig_match_fn_ex(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
    show("S2b.ex.only", st, r);
  }
  // S3: hex_hexsig_match_fn: longer prologue beats higher-confidence shorter one;
  //     same-name duplicates are not ambiguous.
  {
    Item shortHi{"short_hi", {fnP[0], fnP[1], fnP[2], fnP[3]}, 1000, 0};
    Item longLo{"long_lo", fnP, 700, 0};
    auto pk = make_pack({shortHi, longLo});
    hex_hexsig_mount(pk.data(), pk.size());
    auto qb = bytes(fnP);
    HexStatus st = hex_hexsig_match_fn(qb.data(), qb.size(), HEX_SIG_ARCH_ARM64, &r);
    show("S3.fn.longest", st, r);
    auto pk2 = make_pack({{"same", fnP, 900, 0}, {"same", fnP, 900, 0}});
    hex_hexsig_mount(pk2.data(), pk2.size());
    st = hex_hexsig_match_fn(qb.data(), qb.size(), HEX_SIG_ARCH_ARM64, &r);
    show("S3.fn.samename", st, r);
    auto pk3 = make_pack({{"one", fnP, 900, 0}, {"two", fnP, 900, 0}});
    hex_hexsig_mount(pk3.data(), pk3.size());
    st = hex_hexsig_match_fn(qb.data(), qb.size(), HEX_SIG_ARCH_ARM64, &r);
    show("S3.fn.distinct", st, r);
  }
  // S4: >32 candidates; the single longest-prologue entry is last.
  {
    std::vector<Item> items;
    for (int i = 0; i < 40; ++i) items.push_back({"s" + std::to_string(i), {fnP[0], fnP[1], fnP[2], fnP[3]}, 900, 0});
    items.push_back({"longest", fnP, 900, 0});
    auto pk = make_pack(items);
    hex_hexsig_mount(pk.data(), pk.size());
    auto qb = bytes(fnP);
    HexSigCandidate c[64]{};
    uint32_t n = hex_hexsig_match_fn_candidates(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F, 0u, 64, c, 64);
    bool has = false; for (uint32_t i = 0; i < n && i < 64; ++i) if (c[i].entry_index == 40u) has = true;
    std::printf("S4.cand n=%u first=%u longest_present=%d\n", n, n ? c[0].entry_index : 9999u, (int)has);
    n = hex_hexsig_match_fn_candidates(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F & ~HEX_SIG_FLAG_HASH_PREFILTER, 0u, 64, c, 64);
    has = false; for (uint32_t i = 0; i < n && i < 64; ++i) if (c[i].entry_index == 40u) has = true;
    std::printf("S4.cand.noprefilter n=%u first=%u longest_present=%d\n", n, n ? c[0].entry_index : 9999u, (int)has);
  }
  // ---- B6 scenarios ----
  // N1..N5: ARM64 normalizer ADRP-base tracking, legacy (flags 0) and cross-toolchain.
  {
    struct Seq { const char* tag; std::vector<uint32_t> w; };
    const std::vector<Seq> seqs = {
        {"N1.bl", {0x90000000u, 0x94000000u, 0xF9400401u}},       // adrp x0; bl; ldr x1,[x0,#8]
        {"N2.blr", {0x90000000u, 0xD63F0100u, 0xF9400401u}},      // adrp x0; blr x8; ldr x1,[x0,#8]
        {"N3.stp", {0x90000014u, 0xA90053F3u, 0xF9400681u}},      // adrp x20; stp x19,x20,[sp]; ldr x1,[x20,#8]
        {"N4.ldp", {0x90000014u, 0xA94053F3u, 0xF9400681u}},      // adrp x20; ldp x19,x20,[sp]; ldr x1,[x20,#8]
        {"N5.addsh", {0x90000014u, 0x91400294u, 0xD65F03C0u}},    // adrp x20; add x20,x20,#1,lsl#12
        {"N6.ldrlitfp", {0x90000000u, 0x1C000040u, 0xF9400401u}}, // adrp x0; ldr s0,lit; ldr x1,[x0,#8]
        {"N7.strb", {0x90000000u, 0x39000001u, 0xF9400401u}},     // adrp x0; strb w1,[x0]; ldr x1,[x0,#8]
        {"N8.ldur", {0x90000000u, 0xF85F8000u, 0xF9400401u}},     // adrp x0; ldur x0,[x0,#-8]; ldr x1,[x0,#8]
    };
    for (auto& s : seqs) {
      auto c = bytes(s.w);
      for (uint32_t fl : {0u, (uint32_t)HEX_SIG_FLAG_CROSS_TOOLCHAIN}) {
        uint8_t nm[32] = {}, mk[32] = {}; alignas(8) uint64_t h = 0;
        hex_hexsig_normalize_arm64_ex(c.data(), c.size(), fl, nm, mk, &h);
        std::printf("%s.%s", s.tag, fl ? "x" : "l");
        for (size_t k = 0; k < s.w.size(); ++k) {
          uint32_t m = mk[k * 4] | (mk[k * 4 + 1] << 8) | (mk[k * 4 + 2] << 16) | ((uint32_t)mk[k * 4 + 3] << 24);
          std::printf(" %08x", m);
        }
        std::puts("");
      }
    }
  }
  // X1..X4: x64 normalizer must skip immediates so the following RIP-relative disp is masked.
  {
    struct Seq { const char* tag; std::vector<uint8_t> b; };
    const std::vector<Seq> seqs = {
        // push imm32; mov rax,[rip+disp32]
        {"X1.push68", {0x68, 0x11, 0x22, 0x33, 0x44, 0x48, 0x8B, 0x05, 0xAA, 0xBB, 0xCC, 0xDD, 0xC3}},
        // mov al,imm8; call rel32
        {"X2.movb0", {0xB0, 0x05, 0xE8, 0xAA, 0xBB, 0xCC, 0xDD, 0xC3}},
        // imul eax,[rip+d],imm32 ; call rel32
        {"X3.imul69", {0x69, 0x05, 0xAA, 0xBB, 0xCC, 0xDD, 0x01, 0x02, 0x03, 0x04, 0xE8, 0x10, 0x20, 0x30, 0x40, 0xC3}},
        // test byte [rax],imm8 (F6 /0); call rel32
        {"X4.testF6", {0xF6, 0x00, 0x01, 0xE8, 0x10, 0x20, 0x30, 0x40, 0xC3}},
        // ret imm16 then call
        {"X5.retC2", {0xC2, 0x08, 0x00, 0xE8, 0x10, 0x20, 0x30, 0x40}},
    };
    for (auto& s : seqs) {
      uint8_t nm[32] = {}, mk[32] = {}; alignas(8) uint64_t h = 0;
      HexStatus st = hex_hexsig_normalize_x64(s.b.data(), s.b.size(), nm, mk, &h);
      std::printf("%s st=%d mask=", s.tag, (int)st);
      for (size_t k = 0; k < s.b.size() && k < 32; ++k) std::printf("%02x", mk[k]);
      std::puts("");
    }
  }
  // M1/M2: mount rejects base_confidence > 1000 and an all-wildcard prologue.
  {
    auto pk = make_pack({{"bad_conf", fnP, 1001, 0}});
    std::printf("M1.conf1001 mount=%d\n", (int)hex_hexsig_mount(pk.data(), pk.size()));
    Item z{"allwild", {fnP[0]}, 900, (uint16_t)W, 0, 0u, 0u};
    auto pk2 = make_pack({z});
    std::printf("M2.zerobits mount=%d\n", (int)hex_hexsig_mount(pk2.data(), pk2.size()));
    if (hex_hexsig_mount(pk2.data(), pk2.size()) == HEX_OK) {
      auto q = bytes({0x12345678u});
      HexStatus st = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
      show("M2.match", st, r);
    }
  }
  // A1: distinct names at the same prologue length but a decisive confidence margin.
  {
    std::vector<uint32_t> fw = fnA;  // wildcard-bearing (lower score) vs fully fixed peer
    auto pk = make_pack({{"strong", fnP, 1000, 0}, {"weak", fnP, 600, 0}});
    hex_hexsig_mount(pk.data(), pk.size());
    auto q = bytes(fnP);
    HexStatus st = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
    show("A1.margin", st, r);
    auto pk2 = make_pack({{"p", fnP, 900, 0}, {"q", fnP, 890, 0}});
    hex_hexsig_mount(pk2.data(), pk2.size());
    st = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
    show("A1.close", st, r);
  }
  // ---- B8 scenarios ----
  {
    // T1: ARM64 tail CRC with ADRP at the last word of the first 32-byte tail window and
    // its page-offset ADD in the second window.
    auto fnT = [](uint32_t addimm) {
      std::vector<uint32_t> w = fnP;              // words 0..7 (prologue)
      w.push_back(0x90000000u);                   // word 8: adrp x0
      w.push_back(0x91000000u | (addimm << 10));  // word 9: add x0,x0,#imm
      w.push_back(0xD65F03C0u);                   // word 10: ret
      return w;
    };
    // Independent oracle: CRC16-CCITT over (word & mask) for tail words 1..10.
    auto crc_of = [](const std::vector<uint32_t>& w, bool stream) {
      uint16_t c = 0xFFFF;
      for (size_t k = 1; k <= 10; ++k) {
        uint32_t m = 0xFFFFFFFFu;
        if (k == 8) m = 0x9F00001Fu;
        if (k == 9 && stream) m = 0xFF8003FFu;
        uint32_t v = w[k] & m;
        for (int bi = 0; bi < 4; ++bi) {
          c ^= (uint16_t)(((v >> (8 * bi)) & 0xFF) << 8);
          for (int t = 0; t < 8; ++t) c = (c & 0x8000) ? (uint16_t)((c << 1) ^ 0x1021) : (uint16_t)(c << 1);
        }
      }
      return c;
    };
    const auto q10 = fnT(0x10), q20 = fnT(0x20);
    for (uint16_t ver : {1, 2}) {
      g_pack_version = ver;
      for (int stream = 0; stream < 2; ++stream) {
        Item e{"tail", q10, 900, (uint16_t)HEX_SIG_ENTRY_HAS_TAIL_CRC};
        e.tail_off = 4; e.tail_len = 40; e.tail_crc = crc_of(q10, stream);
        e.words.resize(8);
        auto pk = make_pack({e});
        HexStatus ms = hex_hexsig_mount(pk.data(), pk.size());
        for (int qi = 0; qi < 2; ++qi) {
          auto qb = bytes(qi ? q20 : q10);
          HexStatus st = hex_hexsig_match_fn_ex(qb.data(), qb.size(), qb.size(), HEX_SIG_ARCH_ARM64, F, 0u, &r);
          char tag[64]; std::snprintf(tag, sizeof tag, "T1.v%u.%s.q%s mount=%d", ver, stream ? "streamcrc" : "windowcrc", qi ? "20" : "10", (int)ms);
          if (ms != HEX_OK) { std::printf("%s\n", tag); continue; }
          show(tag, st, r);
        }
      }
    }
    g_pack_version = 1;
  }
  {
    // T2: x64 tail CRC; CALL rel32 straddles the 32-byte window boundary (opcode at tail byte 30).
    std::vector<uint8_t> fx = {0x55, 0x48, 0x89, 0xE5, 0x53, 0x48, 0x83, 0xEC, 0x08, 0x89, 0xFB,
                               0x31, 0xC0, 0x48, 0x89, 0xC1, 0x48, 0x89, 0xCA, 0x48, 0x89, 0xD6,
                               0x48, 0x89, 0xF7, 0x48, 0x89, 0xF8, 0x90, 0x90, 0x90, 0x90};  // 32B
    std::vector<uint8_t> body = fx;
    for (int i = 0; i < 30; ++i) body.push_back(0x90);
    auto mk = [&](uint32_t rel) {
      std::vector<uint8_t> v = body;
      v.push_back(0xE8); for (int i = 0; i < 4; ++i) v.push_back((rel >> (8 * i)) & 0xFF);
      v.push_back(0xC3);
      return v;
    };
    auto qa = mk(0x11223344u), qbb = mk(0x55667788u);
    // tail = bytes [32, 32+36): 30 NOPs, E8 rel32, C3. Oracle masks rel32.
    auto crc_x = [&](const std::vector<uint8_t>& v) {
      uint16_t c = 0xFFFF;
      for (size_t k = 32; k < 68; ++k) {
        uint8_t b = (k >= 63 && k < 67) ? 0 : v[k];
        c ^= (uint16_t)(b << 8);
        for (int t = 0; t < 8; ++t) c = (c & 0x8000) ? (uint16_t)((c << 1) ^ 0x1021) : (uint16_t)(c << 1);
      }
      return c;
    };
    Item e{"xtail", {}, 900, (uint16_t)HEX_SIG_ENTRY_HAS_TAIL_CRC};
    e.arch = HEX_SIG_ARCH_X64; e.raw = fx; e.tail_off = 32; e.tail_len = 36; e.tail_crc = crc_x(qa);
    for (uint16_t ver : {1, 2}) {
      g_pack_version = ver;
      auto pk = make_pack({e});
      HexStatus ms = hex_hexsig_mount(pk.data(), pk.size());
      for (int qi = 0; qi < 2; ++qi) {
        auto& q = qi ? qbb : qa;
        HexStatus st = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_X64, HEX_SIG_FLAG_HASH_PREFILTER, 0u, &r);
        char tag[64]; std::snprintf(tag, sizeof tag, "T2.v%u.q%d mount=%d", ver, qi, (int)ms);
        if (ms != HEX_OK) { std::printf("%s\n", tag); continue; }
        show(tag, st, r);
      }
    }
    g_pack_version = 1;
  }
  {
    // T3: empty name rejected at mount.
    auto pk = make_pack({{"", fnP, 900, 0}});
    std::printf("T3.emptyname mount=%d\n", (int)hex_hexsig_mount(pk.data(), pk.size()));
    auto q = bytes(fnP);
    uint32_t n = 0;
    // T6: candidate dedupe by name keeps a consistent (name, entry) pair.
    std::vector<uint32_t> longer = fnP;
    auto pk6 = make_pack({{"dup", {fnP[0], fnP[1], fnP[2], fnP[3]}, 900, 0}, {"other", {fnP[0], fnP[1], fnP[2], fnP[3]}, 900, 0}, {"dup", longer, 900, 0}});
    hex_hexsig_mount(pk6.data(), pk6.size());
    HexSigCandidate c6[8]{};
    n = hex_hexsig_match_fn_candidates(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F & ~HEX_SIG_FLAG_HASH_PREFILTER, 0u, 8, c6, 8);
    std::printf("T6.dedupe n=%u", n);
    for (uint32_t i = 0; i < n && i < 8; ++i) std::printf(" [e%u off%u p%u]", c6[i].entry_index, c6[i].name_off, c6[i].prologue_len);
    std::puts("");
  }
  {
    // T5 (>4096 entries) is unreachable: kMaxPackBytes 224 KiB / 96 B < 4096.
    // T4 runs last: revisions without the alignment guard abort here under UBSan.
    auto q = bytes(fnP);
    uint32_t n = 0;
    // T4: misaligned out pointers.
    auto good = make_pack({{"ok", fnP, 900, 0}});
    hex_hexsig_mount(good.data(), good.size());
    alignas(8) uint8_t raw[sizeof(HexSigMatchResult) + 8] = {};
    HexStatus st4 = hex_hexsig_match_fn_ex(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, 0u,
                                          reinterpret_cast<HexSigMatchResult*>(raw + 4));
    std::printf("T4.misaligned_result st=%d\n", (int)st4);
    alignas(8) uint8_t craw[sizeof(HexSigCandidate) * 2 + 8] = {};
    n = hex_hexsig_match_fn_candidates(q.data(), q.size(), q.size(), HEX_SIG_ARCH_ARM64, F, 0u, 1, reinterpret_cast<HexSigCandidate*>(craw + 2), 1);
    std::printf("T4.misaligned_cand n=%u\n", n);
  }
  return 0;
}
