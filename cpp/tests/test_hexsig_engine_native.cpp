#include "hex_hexsig.hpp"
#include "hex_type_system.hpp"

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {

void write_u16(uint8_t* p, uint32_t off, uint16_t v) {
  p[off + 0] = static_cast<uint8_t>(v & 0xFFu);
  p[off + 1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
}

void write_u32(uint8_t* p, uint32_t off, uint32_t v) {
  p[off + 0] = static_cast<uint8_t>(v & 0xFFu);
  p[off + 1] = static_cast<uint8_t>((v >> 8) & 0xFFu);
  p[off + 2] = static_cast<uint8_t>((v >> 16) & 0xFFu);
  p[off + 3] = static_cast<uint8_t>((v >> 24) & 0xFFu);
}

void write_u64(uint8_t* p, uint32_t off, uint64_t v) {
  write_u32(p, off + 0, static_cast<uint32_t>(v & 0xFFFFFFFFULL));
  write_u32(p, off + 4, static_cast<uint32_t>(v >> 32));
}

uint32_t fnv32_pack(const uint8_t* p, uint32_t len) {
  uint32_t h = 0x811C9DC5u;
  for (uint32_t i = 0; i < len; ++i) {
    uint8_t b = (i >= 0x1Cu && i < 0x20u) ? 0u : p[i];
    h ^= static_cast<uint32_t>(b);
    h *= 0x01000193u;
  }
  return h;
}

std::vector<uint8_t> make_pack(const std::vector<std::pair<std::string, std::vector<uint32_t>>>& items) {
  std::vector<uint8_t> str_pool;
  std::vector<std::pair<uint32_t, uint16_t>> str_locs;
  for (const auto& it : items) {
    uint32_t off = static_cast<uint32_t>(str_pool.size());
    for (char c : it.first) str_pool.push_back(static_cast<uint8_t>(c));
    str_pool.push_back(0u);
    str_locs.push_back({off, static_cast<uint16_t>(it.first.size())});
  }

  const uint32_t entries_off = 32u;
  const uint32_t entry_count = static_cast<uint32_t>(items.size());
  const uint32_t str_pool_off = entries_off + entry_count * 96u;
  const uint32_t total_size = str_pool_off + static_cast<uint32_t>(str_pool.size());

  std::vector<uint8_t> buf(total_size, 0u);
  buf[0] = 'H'; buf[1] = 'S'; buf[2] = 'I'; buf[3] = 'G';
  write_u16(buf.data(), 0x04, 1u);
  write_u16(buf.data(), 0x06, HEX_SIG_ARCH_ARM64);
  write_u32(buf.data(), 0x08, entry_count);
  write_u32(buf.data(), 0x0C, entries_off);
  write_u32(buf.data(), 0x10, str_pool_off);
  write_u32(buf.data(), 0x14, static_cast<uint32_t>(str_pool.size()));
  write_u32(buf.data(), 0x18, total_size);

  for (uint32_t i = 0; i < entry_count; ++i) {
    const auto& words = items[i].second;
    std::vector<uint8_t> code(words.size() * 4u, 0u);
    for (size_t k = 0; k < words.size(); ++k) {
      write_u32(code.data(), static_cast<uint32_t>(k * 4u), words[k]);
    }
    uint8_t norm[32] = {};
    uint8_t mask[32] = {};
    alignas(8) uint64_t hash64 = 0ULL;
    const HexStatus st = hex_hexsig_normalize_arm64_ex(
        code.data(), static_cast<uint32_t>(code.size()), HEX_SIG_FLAG_CROSS_TOOLCHAIN,
        norm, mask, &hash64);
    assert(st == HEX_OK);

    const uint32_t eoff = entries_off + i * 96u;
    const uint8_t plen = static_cast<uint8_t>(code.size() < 32u ? code.size() : 32u);
    write_u64(buf.data(), eoff + 0x00, hash64);
    write_u32(buf.data(), eoff + 0x08, str_locs[i].first);
    write_u16(buf.data(), eoff + 0x0C, str_locs[i].second);
    write_u16(buf.data(), eoff + 0x14, HEX_SIG_ENTRY_HAS_WILDCARDS);
    buf[eoff + 0x16] = HEX_SIG_ARCH_ARM64;
    buf[eoff + 0x17] = plen;
    write_u16(buf.data(), eoff + 0x18, plen);
    write_u16(buf.data(), eoff + 0x1A, 0u);
    write_u16(buf.data(), eoff + 0x1C, 920u);
    std::memcpy(buf.data() + eoff + 0x20, norm, 32u);
    std::memcpy(buf.data() + eoff + 0x40, mask, 32u);
  }
  std::memcpy(buf.data() + str_pool_off, str_pool.data(), str_pool.size());
  write_u32(buf.data(), 0x1C, fnv32_pack(buf.data(), total_size));
  return buf;
}

void test_landing_pad_boundaries() {
  assert(hex_hexsig_strip_arm64_landing_pads(nullptr, 16u, 2u) == 0u);
  uint8_t tiny[7] = {};
  assert(hex_hexsig_strip_arm64_landing_pads(tiny, 0u, 2u) == 0u);
  assert(hex_hexsig_strip_arm64_landing_pads(tiny, 4u, 2u) == 0u);
  assert(hex_hexsig_strip_arm64_landing_pads(tiny, 7u, 2u) == 0u);

  uint8_t pads[16] = {};
  write_u32(pads, 0, 0xD503245Fu);  // bti c
  write_u32(pads, 4, 0xD503233Fu);  // paciasp
  write_u32(pads, 8, 0xD50324DFu);  // bti jc
  write_u32(pads, 12, 0xD65F03C0u); // ret
  assert(hex_hexsig_strip_arm64_landing_pads(pads, 16u, 0u) == 0u);
  assert(hex_hexsig_strip_arm64_landing_pads(pads, 16u, 2u) == 8u);
  assert(hex_hexsig_strip_arm64_landing_pads(pads, 16u, UINT32_MAX) == 12u);
  assert(hex_hexsig_strip_arm64_landing_pads(pads, 8u, 2u) == 4u);
}

void test_normalize_and_alignment() {
  uint8_t code[16] = {};
  write_u32(code, 0, 0x90000001u);  // adrp x1, #0
  write_u32(code, 4, 0xA9BE7BFDu);  // stp x29, x30, [sp, #-32]! (must NOT clear x1 in cross-toolchain)
  write_u32(code, 8, 0x91004021u);  // add x1, x1, #0x10
  write_u32(code, 12, 0xD65F03C0u); // ret

  uint8_t norm[32] = {};
  uint8_t mask[32] = {};
  alignas(8) uint8_t unaligned_buf[16] = {};
  uint64_t* bad_ptr = reinterpret_cast<uint64_t*>(unaligned_buf + 1);
  assert(hex_hexsig_normalize_arm64_ex(code, 16u, HEX_SIG_FLAG_CROSS_TOOLCHAIN, norm, mask, bad_ptr) == HEX_ERR_INVALID_ARG);

  alignas(8) uint64_t hash = 0ULL;
  assert(hex_hexsig_normalize_arm64_ex(code, 16u, HEX_SIG_FLAG_CROSS_TOOLCHAIN, norm, mask, &hash) == HEX_OK);
  // Third instruction mask must be 0xFF8003FF (ADRP tracking preserved across STP)
  const uint32_t m2 = static_cast<uint32_t>(mask[8]) |
                      (static_cast<uint32_t>(mask[9]) << 8) |
                      (static_cast<uint32_t>(mask[10]) << 16) |
                      (static_cast<uint32_t>(mask[11]) << 24);
  assert(m2 == 0xFF8003FFu);
}

void test_mount_heapsort_and_ambiguity() {
  const std::vector<uint32_t> fnA = {
      0xA9BE7BFDu, 0x910003FDu, 0x90000001u, 0x91004021u,
      0x94000000u, 0xF100001Fu, 0xA8C27BFDu, 0xD65F03C0u};
  const std::vector<uint32_t> fnShort = {0xD2800020u, 0xD65F03C0u};
  auto pack = make_pack({
      {"dup_sym_1", fnA},
      {"dup_sym_2", fnA},
      {"short_stub", fnShort},
  });
  assert(hex_hexsig_mount(pack.data(), static_cast<uint32_t>(pack.size())) == HEX_OK);

  uint8_t qbuf[36] = {};
  write_u32(qbuf, 0, 0xD503245Fu);  // bti c
  for (size_t i = 0; i < fnA.size(); ++i) {
    write_u32(qbuf, static_cast<uint32_t>(4u + i * 4u), fnA[i]);
  }
  HexSigMatchResult res = {};
  const uint32_t flags = HEX_SIG_FLAG_CROSS_TOOLCHAIN |
                         HEX_SIG_FLAG_STRIP_LANDING_PADS |
                         HEX_SIG_FLAG_SHORT_STUB_GUARD |
                         HEX_SIG_FLAG_HASH_PREFILTER;
  assert(hex_hexsig_match_fn_ex(qbuf, 36u, 36u, HEX_SIG_ARCH_ARM64, flags, 0u, &res) == HEX_OK);
  assert(res.status == HEX_SIG_MATCH_AMBIGUOUS);
  assert(res.entry_index != 0xFFFFFFFFu);

  // Short stub guard rejects 8B stub matching a 64B function
  uint8_t sbuf[8] = {};
  write_u32(sbuf, 0, fnShort[0]);
  write_u32(sbuf, 4, fnShort[1]);
  assert(hex_hexsig_match_fn_ex(sbuf, 8u, 64u, HEX_SIG_ARCH_ARM64, flags, 0u, &res) == HEX_OK);
  assert(res.status == HEX_SIG_MATCH_NONE);
  assert(hex_hexsig_match_fn_ex(sbuf, 8u, 8u, HEX_SIG_ARCH_ARM64, flags, 0u, &res) == HEX_OK);
  assert(res.status == HEX_SIG_MATCH_PROLOGUE);
}

void test_struct_feature_clobbers() {
  // C4-002/C4-C02: both feature recognizers must respect writes to x8.
  auto extract = [](uint32_t first, uint32_t middle, uint32_t last) {
    uint8_t code[12]{};
    write_u32(code, 0, first);
    write_u32(code, 4, middle);
    write_u32(code, 8, last);
    HexArm64StructReq req{0x400000ULL, 0u, sizeof(code)};
    HexArm64StructFeatures f{};
    uint64_t va = 0;
    uint32_t count = 0;
    assert(hex_hexsig_extract_arm64_struct_features_batch(
        code, sizeof(code), &req, 1u, 0x401000u, 0u, 0x402000u, 0u,
        &f, &va, 1u, &count) == 1u);
    assert(count == f.rodata_va_count);
    if (count) assert(va == 0x401020ULL);
    return f;
  };
  constexpr uint32_t adrp = 0xB0000008u, add = 0x91008108u;
  constexpr uint32_t mov = 0xD2801588u, svc = 0xD4000001u;
  for (uint32_t op : {0x94000000u, 0xD63F0000u, 0xD1000508u, 0xA94023E0u,
                      0xB24003E8u, 0x58000008u, 0xF8008D00u, 0xD65F03C0u}) {
    assert(extract(adrp, op, add).rodata_va_count == 0u);
    assert(extract(mov, op, svc).syscall_count == 0u);
  }
  // NOP, STR x8,[sp], LDR d8,literal and SUB x9,x8,#1 preserve x8.
  for (uint32_t op : {0xD503201Fu, 0xF90003E8u, 0x5C000008u, 0xD1000509u}) {
    assert(extract(adrp, op, add).rodata_va_count == 1u);
    const auto f = extract(mov, op, svc);
    assert(f.syscall_count == 1u && f.syscalls[0] == 172u);
  }
  const auto fresh = extract(mov, 0xD2800028u, svc);
  assert(fresh.syscall_count == 1u && fresh.syscalls[0] == 1u);
}

void test_struct_features_and_scoring_ub() {
  // Test near UINT64_MAX VA, negative ADRP displacement, >4096 insns clamp, zero hist, >4096 cand hist clamp
  std::vector<uint8_t> code(16u, 0u);
  write_u32(code.data(), 0, 0xB0000000u);  // adrp x0, +0x1000
  write_u32(code.data(), 4, 0x91008000u);  // add x0, x0, #0x20
  write_u32(code.data(), 8, 0xD2801588u);  // mov x8, #172 (getpid)
  write_u32(code.data(), 12, 0xD4000001u); // svc #0

  HexArm64StructReq reqs[2] = {
      {0x400000ULL, 0u, 16u},
      {UINT64_MAX - 4ULL, 0u, 16u},
  };
  HexArm64StructFeatures feats[2] = {};
  uint64_t rovas[16] = {};
  uint32_t ro_total = 0u;
  uint32_t done = hex_hexsig_extract_arm64_struct_features_batch(
      code.data(), 16u, reqs, 2u,
      0x401000u, 0u, 0x402000u, 0u,
      feats, rovas, 16u, &ro_total);
  assert(done == 2u);
  assert(feats[0].effective_insns == 4u);
  assert(feats[0].syscall_count == 1u && feats[0].syscalls[0] == 172u);
  assert(feats[0].rodata_va_count == 1u && rovas[feats[0].rodata_va_off] == 0x401020ULL);

  // Only combine the ADD with an ADRP that still reaches it.
  const auto refs_across = [&](uint32_t reg, uint32_t middle) {
    write_u32(code.data(), 0, 0xB0000000u | reg);
    write_u32(code.data(), 4, middle);
    write_u32(code.data(), 8, 0x91008000u | (reg << 5));
    write_u32(code.data(), 12, 0xD65F03C0u);
    assert(hex_hexsig_extract_arm64_struct_features_batch(
        code.data(), 16u, reqs, 1u, 0x401000u, 0u, 0x402000u, 0u,
        feats, rovas, 16u, &ro_total) == 1u);
    assert(ro_total == feats[0].rodata_va_count);
    if (ro_total) assert(rovas[0] == 0x401020ULL);
    return ro_total;
  };
  assert(refs_across(0, 0x94000000u) == 0u);  // BL clobbers X0
  assert(refs_across(19, 0x94000000u) == 1u); // preserves X19
  assert(refs_across(20, 0xA94053F3u) == 0u); // LDP X19,X20,[SP]
  assert(refs_across(20, 0xA90053F3u) == 1u); // STP X19,X20,[SP]
  assert(refs_across(0, 0xF8008401u) == 0u);  // STR X1,[X0],#8
  assert(refs_across(0, 0x9C000000u) == 1u);  // LDR Q0,literal
  assert(refs_across(0, 0x58000000u) == 0u);  // LDR X0,literal
  assert(refs_across(0, 0xD8000000u) == 1u);  // PRFM
  assert(refs_across(19, 0xC85F7C33u) == 0u); // LDXR X19,[X1]
  assert(refs_across(19, 0x9E660013u) == 0u); // FMOV X19,D0
  assert(refs_across(19, 0x9E670260u) == 1u); // FMOV D0,X19
  assert(refs_across(19, 0xD65F03C0u) == 0u); // RET

  for (uint32_t middle : {0x94000000u, 0xAA0103E8u}) { // BL, MOV X8,X1
    write_u32(code.data(), 0, 0xD2801588u);
    write_u32(code.data(), 4, middle);
    write_u32(code.data(), 8, 0xD4000001u);
    assert(hex_hexsig_extract_arm64_struct_features_batch(
        code.data(), 16u, reqs, 1u, 0u, 0u, 0u, 0u,
        feats, rovas, 16u, &ro_total) == 1u);
    assert(feats[0].syscall_count == 0u);
  }

  // Scoring: zero histogram -> 0, overflow-clamped cand_hist (> 4096) -> safe, tiny syscall !rec -> PASS
  uint32_t zero_hist[16] = {};
  HexStructScoreCand cands[2] = {};
  cands[0].cand_n = 3u;
  cands[0].pass_mode = HEX_STRUCT_PASS_SYSCALL;
  cands[0].cand_flags = 0u; // !rec tiny syscall wrapper
  cands[1].cand_n = 100000u;
  for (int i = 0; i < 16; ++i) cands[1].cand_hist[i] = 999999u;
  cands[1].pass_mode = HEX_STRUCT_PASS_STRING;
  cands[1].str_len = 6u;
  cands[1].cand_flags = HEX_STRUCT_CAND_HAS_REC;

  HexStructScoreOut scores[2] = {};
  HexStructGroupResult group = {};
  uint32_t sd = hex_hexsig_score_struct_batch(zero_hist, 3u, cands, 2u, 120u, scores, &group);
  assert(sd == 2u);
  assert(scores[0].passed == 1u);
  assert(scores[1].passed == 0u);
  assert(group.status == HEX_STRUCT_GROUP_PASS && group.best_idx == 0u);
}


void test_extra_boundaries_and_hsig_verify() {
  // 1) 4100-insn (16400 B) real clamp + negative ADRP displacement (valid + underflow at func_va = 0)
  std::vector<uint8_t> big_code(4100u * 4u, 0u);
  // Insn 0: ADRP x0, -1 page (immhi = 0x7FFFF, immlo = 3 => imm21 = 0x1FFFFF => -1 page)
  // Encoding: 0x90000000 | (3 << 29) | (0x7FFFF << 5) | 0 = 0xF0FFFFE0
  const uint32_t adrp_neg1 = 0xF0FFFFE0u;
  // Insn 1: ADD x0, x0, #0x40 => 0x91010000
  const uint32_t add_x0_40 = 0x91010000u;
  // Remaining insns: ADD x1, x1, #1 => 0x91000421
  for (uint32_t i = 0; i < 4100u; ++i) {
    uint32_t w = (i == 0u) ? adrp_neg1 : ((i == 1u) ? add_x0_40 : 0x91000421u);
    big_code[i * 4u + 0u] = static_cast<uint8_t>(w & 0xFFu);
    big_code[i * 4u + 1u] = static_cast<uint8_t>((w >> 8) & 0xFFu);
    big_code[i * 4u + 2u] = static_cast<uint8_t>((w >> 16) & 0xFFu);
    big_code[i * 4u + 3u] = static_cast<uint8_t>((w >> 24) & 0xFFu);
  }
  HexArm64StructReq reqs[2] = {};
  reqs[0].func_va = 0x402000ULL; // -1 page => 0x401000 + 0x40 = 0x401040 (valid)
  reqs[0].code_off = 0u;
  reqs[0].code_len = static_cast<uint32_t>(big_code.size());
  reqs[1].func_va = 0x0ULL; // -1 page underflows => rejected without UB
  reqs[1].code_off = 0u;
  reqs[1].code_len = 8u;

  HexArm64StructFeatures feats[2] = {};
  uint64_t ro_vas[32] = {};
  uint32_t ro_total = 0u;
  uint32_t done = hex_hexsig_extract_arm64_struct_features_batch(
      big_code.data(), static_cast<uint32_t>(big_code.size()),
      reqs, 2u, 0u, 0u, 0u, 0u, feats, ro_vas, 32u, &ro_total);
  assert(done == 2u);
  assert(feats[0].effective_insns == 4096u); // clamped from 4100 to kMaxStructInsns (4096)
  assert(feats[0].rodata_va_count == 1u);
  assert(ro_vas[feats[0].rodata_va_off] == 0x401040ULL);
  assert(feats[1].rodata_va_count == 0u);

  // 2) hex_hexsig_match_batch boundaries: req_count=0, req_count=257 clamp, code_off=UINT32_MAX, func_size=0/<skipped, code_len=1/3
  HexSigMatchResult out_res[260] = {};
  assert(hex_hexsig_match_batch(big_code.data(), 64u, nullptr, 0u, HEX_SIG_ARCH_ARM64, 0u, 800u, out_res) == 0u);
  std::vector<HexSigBatchReq> breqs(257u);
  for (uint32_t i = 0; i < 257u; ++i) {
    breqs[i].code_off = (i == 0u) ? 0xFFFFFFFFu : 0u;
    breqs[i].code_len = (i == 1u) ? 1u : ((i == 2u) ? 3u : 32u);
    breqs[i].func_size = (i == 3u) ? 0u : ((i == 4u) ? 2u : 32u);
    breqs[i].reserved = 0u;
  }
  uint32_t bdone = hex_hexsig_match_batch(
      big_code.data(), 64u, breqs.data(), 257u,
      HEX_SIG_ARCH_ARM64,
      HEX_SIG_FLAG_STRIP_LANDING_PADS | HEX_SIG_FLAG_SHORT_STUB_GUARD | HEX_SIG_FLAG_HASH_PREFILTER,
      800u, out_res);
  assert(bdone == 256u); // clamped to kMaxBatchReqs
  assert(out_res[0].status == HEX_SIG_MATCH_NONE);
  assert(out_res[1].status == HEX_SIG_MATCH_NONE);
  assert(out_res[2].status == HEX_SIG_MATCH_NONE);

  // 3) HEX_STRUCT_PASS_HSIG_VERIFY gate: size_sim >= 650 && cos >= 800 passes; size_sim=611 rejects
  uint32_t qh[16] = {1u, 0u, 0u, 2u, 10u, 0u, 5u, 4u, 6u, 8u, 2u, 4u, 6u, 4u, 1u, 1u}; // n=54
  HexStructScoreCand vcands[2] = {};
  for (int i = 0; i < 16; ++i) {
    vcands[0].cand_hist[i] = qh[i];
    vcands[1].cand_hist[i] = qh[i];
  }
  vcands[0].cand_n = 50u; // size_sim = 50/54 = 925 >= 650, cos = 1000 >= 800 -> PASS
  vcands[0].pass_mode = HEX_STRUCT_PASS_HSIG_VERIFY;
  vcands[0].cand_flags = HEX_STRUCT_CAND_HAS_REC;
  vcands[1].cand_n = 33u; // size_sim = 33/54 = 611 < 650 -> REJECT
  vcands[1].pass_mode = HEX_STRUCT_PASS_HSIG_VERIFY;
  vcands[1].cand_flags = HEX_STRUCT_CAND_HAS_REC;

  HexStructScoreOut vscores[2] = {};
  HexStructGroupResult vgroup = {};
  uint32_t vd = hex_hexsig_score_struct_batch(qh, 54u, vcands, 2u, 0u, vscores, &vgroup);
  assert(vd == 2u);
  assert(vscores[0].passed == 1u);
  assert(vscores[1].passed == 0u);
  assert(vgroup.status == HEX_STRUCT_GROUP_PASS && vgroup.best_idx == 0u);
}

void test_version_masked_and_candidates() {
  const std::vector<uint32_t> fnA = {
      0xA9BE7BFDu, 0x910003FDu, 0x90000001u, 0x91004021u,
      0x94000000u, 0xF100001Fu, 0xA8C27BFDu, 0xD65F03C0u};
  const std::vector<uint32_t> fnB = {
      0xA9BF7BFDu, 0x910003FDu, 0xD2800020u, 0x94000000u,
      0xF100001Fu, 0xB9400000u, 0xA8C17BFDu, 0xD65F03C0u};

  // Build pack with two colliding exact entries + one VERSION_MASKED entry (masking insn 5 imm)
  auto pack = make_pack({
      {"cand_alpha", fnA},
      {"cand_beta", fnA},
      {"masked_gamma", fnB},
  });
  // Set HEX_SIG_ENTRY_VERSION_MASKED on entry 2 and zero out imm12 bits of insn 5 in its mask
  const uint32_t e2_off = 32u + 2u * 96u;
  write_u16(pack.data(), e2_off + 0x14u, HEX_SIG_ENTRY_HAS_WILDCARDS | HEX_SIG_ENTRY_VERSION_MASKED);
  // Mask out imm12 of insn 5 (at byte offset 20..23)
  write_u32(pack.data(), e2_off + 0x20u + 20u, 0xB9400000u & 0xFFC003FFu);
  write_u32(pack.data(), e2_off + 0x40u + 20u, 0xFFC003FFu);
  write_u32(pack.data(), 0x1Cu, fnv32_pack(pack.data(), static_cast<uint32_t>(pack.size())));

  assert(hex_hexsig_mount(pack.data(), static_cast<uint32_t>(pack.size())) == HEX_OK);

  // 1) Multi-candidate return on colliding fnA (with bti + nop landing pads)
  std::vector<uint8_t> queryA((fnA.size() + 2u) * 4u, 0u);
  write_u32(queryA.data(), 0u, 0xD503241Fu); // bti
  write_u32(queryA.data(), 4u, 0xD503201Fu); // nop
  for (size_t i = 0; i < fnA.size(); ++i) {
    write_u32(queryA.data(), static_cast<uint32_t>((i + 2u) * 4u), fnA[i]);
  }
  const uint32_t flags = HEX_SIG_FLAG_CROSS_TOOLCHAIN | HEX_SIG_FLAG_STRIP_LANDING_PADS |
                         HEX_SIG_FLAG_SHORT_STUB_GUARD | HEX_SIG_FLAG_HASH_PREFILTER;
  HexSigCandidate cands[8] = {};
  const uint32_t cnt = hex_hexsig_match_fn_candidates(
      queryA.data(), static_cast<uint32_t>(queryA.size()),
      static_cast<uint32_t>(queryA.size()), HEX_SIG_ARCH_ARM64, flags, 800u, 8u, cands, 8u);
  assert(cnt == 2u);
  assert(cands[0].match_kind == HEX_SIG_CAND_MATCH_PROLOGUE);
  assert(cands[1].match_kind == HEX_SIG_CAND_MATCH_PROLOGUE);
  assert(cands[0].entry_index != cands[1].entry_index);

  // 2) VERSION_MASKED fallback when insn 5 imm12 differs in queryB
  std::vector<uint8_t> queryB(fnB.size() * 4u, 0u);
  for (size_t i = 0; i < fnB.size(); ++i) {
    uint32_t w = fnB[i];
    if (i == 5u) w = 0xB9400800u; // ldr w0, [x0, #8] (different imm12)
    write_u32(queryB.data(), static_cast<uint32_t>(i * 4u), w);
  }
  HexSigCandidate mcands[4] = {};
  const uint32_t mcnt = hex_hexsig_match_fn_candidates(
      queryB.data(), static_cast<uint32_t>(queryB.size()),
      static_cast<uint32_t>(queryB.size()), HEX_SIG_ARCH_ARM64, flags, 800u, 4u, mcands, 4u);
  assert(mcnt == 1u);
  assert(mcands[0].match_kind == HEX_SIG_CAND_MATCH_VERSION_MASKED);
  assert(mcands[0].entry_index == 2u);

  // 3) Invalid args return 0xFFFFFFFFu
  assert(hex_hexsig_match_fn_candidates(nullptr, 16u, 16u, HEX_SIG_ARCH_ARM64, flags, 0u, 4u, mcands, 4u) == 0xFFFFFFFFu);
  assert(hex_hexsig_match_fn_candidates(queryB.data(), 16u, 16u, HEX_SIG_ARCH_ARM64, flags, 0u, 0u, mcands, 4u) == 0xFFFFFFFFu);
}

void test_unsigned_struct_insn_bins() {
  uint8_t code[16] = {};
  write_u32(code, 0, 0x94000010u);  // bl #0x40 -> bin 2
  write_u32(code, 4, 0xD63F0020u);  // blr x1 -> bin 5
  write_u32(code, 8, 0xD61F0040u);  // br x2 -> bin 5
  write_u32(code, 12, 0xD65F0060u); // ret x3 -> bin 0
  HexArm64StructReq req{0x400000ULL, 0u, 16u};
  HexArm64StructFeatures feat{};
  uint32_t ro_tot = 0u;
  uint32_t done = hex_hexsig_extract_arm64_struct_features_batch(
      code, 16u, &req, 1u, 0u, 0u, 0u, 0u, &feat, nullptr, 0u, &ro_tot);
  assert(done == 1u);
  assert(feat.effective_insns == 4u);
  assert(feat.hist[0] == 1u); // RET
  assert(feat.hist[2] == 1u); // BL
  assert(feat.hist[5] == 2u); // BLR + BR
}

uint16_t crc16_ccitt_ref(const uint8_t* data, uint32_t len) {
  uint16_t crc = 0xFFFFu;
  for (uint32_t i = 0u; i < len; ++i) {
    crc ^= static_cast<uint16_t>(data[i]) << 8;
    for (int b = 0; b < 8; ++b) {
      if ((crc & 0x8000u) != 0u) {
        crc = static_cast<uint16_t>((crc << 1) ^ 0x1021u);
      } else {
        crc = static_cast<uint16_t>(crc << 1);
      }
    }
  }
  return crc;
}

std::vector<uint8_t> words_to_bytes(const std::vector<uint32_t>& words) {
  std::vector<uint8_t> out(words.size() * 4u, 0u);
  for (size_t i = 0; i < words.size(); ++i) {
    write_u32(out.data(), static_cast<uint32_t>(i * 4u), words[i]);
  }
  return out;
}

std::vector<uint8_t> make_single_tail_pack(
    const std::string& name,
    const std::vector<uint32_t>& prologue_words,
    const std::vector<uint32_t>& tail_words,
    uint32_t norm_flags) {
  auto pro_bytes = words_to_bytes(prologue_words);
  auto tail_bytes = words_to_bytes(tail_words);

  uint8_t pro_norm[32] = {};
  uint8_t pro_mask[32] = {};
  alignas(8) uint64_t pro_hash64 = 0ULL;
  assert(hex_hexsig_normalize_arm64_ex(
             pro_bytes.data(), static_cast<uint32_t>(pro_bytes.size()),
             norm_flags, pro_norm, pro_mask, &pro_hash64) == HEX_OK);

  // Expected tail CRC computed directly from the canonical slice normalizer.
  uint8_t tail_norm[32] = {};
  uint8_t tail_mask[32] = {};
  alignas(8) uint64_t tail_hash64 = 0ULL;
  assert(tail_bytes.size() <= 32u);
  assert(hex_hexsig_normalize_arm64_ex(
             tail_bytes.data(), static_cast<uint32_t>(tail_bytes.size()),
             norm_flags, tail_norm, tail_mask, &tail_hash64) == HEX_OK);
  const uint16_t tail_crc = crc16_ccitt_ref(tail_norm, static_cast<uint32_t>(tail_bytes.size()));

  const uint32_t entries_off = 32u;
  const uint32_t str_pool_off = entries_off + 96u;
  const uint32_t str_pool_len = static_cast<uint32_t>(name.size() + 1u);
  const uint32_t total_size = str_pool_off + str_pool_len;
  std::vector<uint8_t> buf(total_size, 0u);
  buf[0] = 'H'; buf[1] = 'S'; buf[2] = 'I'; buf[3] = 'G';
  write_u16(buf.data(), 0x04, 2u);
  write_u16(buf.data(), 0x06, HEX_SIG_ARCH_ARM64);
  write_u32(buf.data(), 0x08, 1u);
  write_u32(buf.data(), 0x0C, entries_off);
  write_u32(buf.data(), 0x10, str_pool_off);
  write_u32(buf.data(), 0x14, str_pool_len);
  write_u32(buf.data(), 0x18, total_size);

  const uint8_t plen = static_cast<uint8_t>(pro_bytes.size());
  write_u64(buf.data(), entries_off + 0x00, pro_hash64);
  write_u32(buf.data(), entries_off + 0x08, 0u);
  write_u16(buf.data(), entries_off + 0x0C, static_cast<uint16_t>(name.size()));
  write_u16(buf.data(), entries_off + 0x0E, tail_crc);
  write_u16(buf.data(), entries_off + 0x10, static_cast<uint16_t>(pro_bytes.size()));
  write_u16(buf.data(), entries_off + 0x12, static_cast<uint16_t>(tail_bytes.size()));
  write_u16(buf.data(), entries_off + 0x14, HEX_SIG_ENTRY_HAS_WILDCARDS | HEX_SIG_ENTRY_HAS_TAIL_CRC);
  buf[entries_off + 0x16] = HEX_SIG_ARCH_ARM64;
  buf[entries_off + 0x17] = plen;
  write_u16(buf.data(), entries_off + 0x18, static_cast<uint16_t>(pro_bytes.size() + tail_bytes.size()));
  write_u16(buf.data(), entries_off + 0x1A, 0u);
  write_u16(buf.data(), entries_off + 0x1C, 900u);
  std::memcpy(buf.data() + entries_off + 0x20, pro_norm, 32u);
  std::memcpy(buf.data() + entries_off + 0x40, pro_mask, 32u);
  std::memcpy(buf.data() + str_pool_off, name.data(), name.size());
  buf[str_pool_off + name.size()] = 0u;
  write_u32(buf.data(), 0x1C, fnv32_pack(buf.data(), total_size));
  return buf;
}

void test_arm64_tail_crc_normalizer_parity() {
  const std::vector<uint32_t> prologue = {
      0xA9BE7BFDu, // stp x29, x30, [sp, #-32]!
      0x910003FDu, // mov x29, sp
      0xD2800020u, // mov x0, #1
      0xD2800041u, // mov x1, #2
  };

  auto check_case = [&](uint32_t flags,
                        const std::vector<uint32_t>& ref_tail,
                        const std::vector<uint32_t>& alt_tail,
                        bool alt_should_match_full) {
    auto pack = make_single_tail_pack("tail_crc_fn", prologue, ref_tail, flags);
    assert(hex_hexsig_mount(pack.data(), static_cast<uint32_t>(pack.size())) == HEX_OK);

    std::vector<uint32_t> ref_fn = prologue;
    ref_fn.insert(ref_fn.end(), ref_tail.begin(), ref_tail.end());
    auto ref_bytes = words_to_bytes(ref_fn);

    std::vector<uint32_t> alt_fn = prologue;
    alt_fn.insert(alt_fn.end(), alt_tail.begin(), alt_tail.end());
    auto alt_bytes = words_to_bytes(alt_fn);

    HexSigMatchResult res_ref = {};
    if (flags == 0u) {
      assert(hex_hexsig_match_fn(
                 ref_bytes.data(), static_cast<uint32_t>(ref_bytes.size()),
                 HEX_SIG_ARCH_ARM64, &res_ref) == HEX_OK);
    } else {
      assert(hex_hexsig_match_fn_ex(
                 ref_bytes.data(), static_cast<uint32_t>(ref_bytes.size()),
                 static_cast<uint32_t>(ref_bytes.size()),
                 HEX_SIG_ARCH_ARM64, flags, 0u, &res_ref) == HEX_OK);
    }
    assert(res_ref.status == HEX_SIG_MATCH_FULL);

    HexSigMatchResult res_alt = {};
    if (flags == 0u) {
      assert(hex_hexsig_match_fn(
                 alt_bytes.data(), static_cast<uint32_t>(alt_bytes.size()),
                 HEX_SIG_ARCH_ARM64, &res_alt) == HEX_OK);
    } else {
      assert(hex_hexsig_match_fn_ex(
                 alt_bytes.data(), static_cast<uint32_t>(alt_bytes.size()),
                 static_cast<uint32_t>(alt_bytes.size()),
                 HEX_SIG_ARCH_ARM64, flags, 0u, &res_alt) == HEX_OK);
    }
    if (alt_should_match_full) {
      assert(res_alt.status == HEX_SIG_MATCH_FULL);
    } else {
      assert(res_alt.status == HEX_SIG_MATCH_NONE);
    }
  };

  for (uint32_t flags : {0u, static_cast<uint32_t>(HEX_SIG_FLAG_CROSS_TOOLCHAIN)}) {
    // 1) ADRP x0; BL; LDR x1, [x0, #8 vs #16]: BL clobbers caller-saved x0 -> imm12 NOT masked.
    check_case(
        flags,
        {0x90000000u, 0x94000004u, 0xF9400401u},
        {0x90000000u, 0x94000004u, 0xF9400801u},
        false);

    // 2) ADRP x20; LDP x19, x20, [sp]; LDR x1, [x20, #8 vs #16]: LDP overwrites Rt2 (x20) -> NOT masked.
    check_case(
        flags,
        {0x90000014u, 0xA94053F3u, 0xF9400681u},
        {0x90000014u, 0xA94053F3u, 0xF9400A81u},
        false);

    // 3) ADRP x20; STP x19, x20, [sp]; LDR x1, [x20, #8 vs #16]: STP preserves x20 -> imm12 IS masked.
    check_case(
        flags,
        {0x90000014u, 0xA90053F3u, 0xF9400681u},
        {0x90000014u, 0xA90053F3u, 0xF9400A81u},
        true);

    // 4) ADRP x20; LDRSW x20, [x1, #4]; LDR x2, [x20, #8 vs #16]: LDRSW (opc=2) overwrites x20 -> NOT masked.
    check_case(
        flags,
        {0x90000014u, 0xB9800434u, 0xF9400682u},
        {0x90000014u, 0xB9800434u, 0xF9400A82u},
        false);

    // STR pre-index: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8008e93u, 0xf9400681u},
                     {0x90000014u, 0xf8008e93u, 0xf9400a81u}, false);

    // STR post-index: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8008693u, 0xf9400681u},
                     {0x90000014u, 0xf8008693u, 0xf9400a81u}, false);

    // LDR pre-index: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8408e93u, 0xf9400681u},
                     {0x90000014u, 0xf8408e93u, 0xf9400a81u}, false);

    // LDR post-index: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8408693u, 0xf9400681u},
                     {0x90000014u, 0xf8408693u, 0xf9400a81u}, false);

    // SIMD STR pre-index: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0x3c810e93u, 0xf9400681u},
                     {0x90000014u, 0x3c810e93u, 0xf9400a81u}, false);

    // SIMD LDR post-index: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0x3cc10693u, 0xf9400681u},
                     {0x90000014u, 0x3cc10693u, 0xf9400a81u}, false);

    // STUR without writeback: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8008293u, 0xf9400681u},
                     {0x90000014u, 0xf8008293u, 0xf9400a81u}, true);

    // STR register offset: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8226a93u, 0xf9400681u},
                     {0x90000014u, 0xf8226a93u, 0xf9400a81u}, true);

    // STR writeback to unrelated base: address-base writeback is distinct from ordinary offset addressing.
    check_case(flags, {0x90000014u, 0xf8008eb3u, 0xf9400681u},
                     {0x90000014u, 0xf8008eb3u, 0xf9400a81u}, true);

    // 5) ADRP x20; ADD x20, x20, #0x1000 (sh=1) vs #0x10 (sh=0): sh+imm12 [22:10] masked -> SAME CRC.
    check_case(
        flags,
        {0x90000014u, 0x91400694u, 0xD503201Fu},
        {0x90000014u, 0x91004294u, 0xD503201Fu},
        true);
  }
}

void test_entry_cross_toolchain_flag_roundtrip() {
  // ARM64 ADR x20, #0x0; LDR x1, [x20, #0x8] in tail (bytes 32..39):
  // In legacy mode, ADR sets adrp_reg_mask[20]=1 so LDR imm12 is masked;
  // in cross-toolchain mode, ADR clears adrp_reg_mask[20]=0 so LDR imm12 is preserved.
  const std::vector<uint32_t> prol_legacy = {
      0xA9BF7BFDu, 0x910003FDu, 0xD2800020u, 0x91000400u,
      0x91000800u, 0x91000C00u, 0xA8C17BFDu, 0xD65F03C0u};
  const std::vector<uint32_t> prol_cross = {
      0xA9BF7BFDu, 0x910003FDu, 0xD2800040u, 0x91000400u,
      0x91000800u, 0x91000C00u, 0xA8C17BFDu, 0xD65F03C0u};
  const std::vector<uint32_t> tail = {0x10000014u, 0xF9400681u};
  const std::vector<uint32_t> tail_alt = {0x10000014u, 0xF9400A81u};

  auto concat = [](const std::vector<uint32_t>& a, const std::vector<uint32_t>& b) {
    std::vector<uint32_t> out = a;
    out.insert(out.end(), b.begin(), b.end());
    return words_to_bytes(out);
  };
  const auto code_legacy = concat(prol_legacy, tail);
  const auto code_cross = concat(prol_cross, tail);
  const auto code_cross_alt = concat(prol_cross, tail_alt);

  for (uint16_t ver : {uint16_t{1u}, uint16_t{2u}}) {
    // Build a single mixed pack containing both a legacy entry and a cross-toolchain entry (bit 5).
    auto pack_leg_tmp = make_pack({{"fn_leg", prol_legacy}});
    auto pack_crs_tmp = make_pack({{"fn_crs", prol_cross}});
    assert(pack_leg_tmp.size() == pack_crs_tmp.size());

    // Compute exact tail CRCs via native engine (first using dummy entries with known flags)
    auto calc_crc = [&](const std::vector<uint8_t>& code, uint32_t flags) -> uint16_t {
      auto p = make_pack({{"probe", prol_cross}});
      write_u16(p.data(), 0x04u, ver);
      write_u16(p.data(), 32u + 0x0Eu, 0x0000u);
      write_u16(p.data(), 32u + 0x10u, 32u);
      write_u16(p.data(), 32u + 0x12u, 8u);
      write_u16(p.data(), 32u + 0x14u, HEX_SIG_ENTRY_HAS_TAIL_CRC);
      write_u32(p.data(), 0x1Cu, fnv32_pack(p.data(), static_cast<uint32_t>(p.size())));
      assert(hex_hexsig_mount(p.data(), static_cast<uint32_t>(p.size())) == HEX_OK);
      // Probe via match_fn_ex with matching prologue: when CRC mismatches it doesn't write actual,
      // so compute exact CRC using reference CCITT on normalized tail.
      uint8_t norm[32]{};
      uint8_t mask[32]{};
      assert(hex_hexsig_normalize_arm64_ex(code.data() + 32u, 8u, flags, norm, mask, nullptr) == HEX_OK);
      uint16_t crc = 0xFFFFu;
      for (uint32_t i = 0u; i < 8u; ++i) {
        crc ^= static_cast<uint16_t>(static_cast<uint16_t>(norm[i]) << 8);
        for (uint32_t b = 0u; b < 8u; ++b) {
          crc = (crc & 0x8000u) ? static_cast<uint16_t>((crc << 1) ^ 0x1021u) : static_cast<uint16_t>(crc << 1);
        }
      }
      return crc;
    };

    const uint16_t crc_leg = calc_crc(code_legacy, 0u);
    const uint16_t crc_crs = calc_crc(code_cross, HEX_SIG_FLAG_CROSS_TOOLCHAIN);
    assert(crc_leg != crc_crs);

    auto mixed = make_pack({{"fn_leg", prol_legacy}, {"fn_crs", prol_cross}});
    write_u16(mixed.data(), 0x04u, ver);
    // Entry 0: legacy
    write_u16(mixed.data(), 32u + 0x0Eu, crc_leg);
    write_u16(mixed.data(), 32u + 0x10u, 32u);
    write_u16(mixed.data(), 32u + 0x12u, 8u);
    write_u16(mixed.data(), 32u + 0x14u, HEX_SIG_ENTRY_HAS_TAIL_CRC);
    // Entry 1: cross-toolchain (bit 5)
    write_u16(mixed.data(), 32u + 96u + 0x0Eu, crc_crs);
    write_u16(mixed.data(), 32u + 96u + 0x10u, 32u);
    write_u16(mixed.data(), 32u + 96u + 0x12u, 8u);
    write_u16(mixed.data(), 32u + 96u + 0x14u, HEX_SIG_ENTRY_HAS_TAIL_CRC | HEX_SIG_ENTRY_CROSS_TOOLCHAIN);
    write_u32(mixed.data(), 0x1Cu, fnv32_pack(mixed.data(), static_cast<uint32_t>(mixed.size())));
    assert(hex_hexsig_mount(mixed.data(), static_cast<uint32_t>(mixed.size())) == HEX_OK);

    // Default hex_hexsig_match_fn (flags = 0) MUST match BOTH legacy and cross-toolchain entries!
    HexSigMatchResult r_leg{};
    assert(hex_hexsig_match_fn(code_legacy.data(), static_cast<uint32_t>(code_legacy.size()), HEX_SIG_ARCH_ARM64, &r_leg) == HEX_OK);
    assert(r_leg.status == HEX_SIG_MATCH_FULL && r_leg.entry_index == 0u);

    HexSigMatchResult r_crs{};
    assert(hex_hexsig_match_fn(code_cross.data(), static_cast<uint32_t>(code_cross.size()), HEX_SIG_ARCH_ARM64, &r_crs) == HEX_OK);
    assert(r_crs.status == HEX_SIG_MATCH_FULL && r_crs.entry_index == 1u);

    // Mutated LDR imm12 after ADR MUST be rejected for cross-toolchain entry!
    HexSigMatchResult r_alt{};
    assert(hex_hexsig_match_fn(code_cross_alt.data(), static_cast<uint32_t>(code_cross_alt.size()), HEX_SIG_ARCH_ARM64, &r_alt) == HEX_OK);
    assert(r_alt.status == HEX_SIG_MATCH_NONE);

    // Also verify with HEX_SIG_FLAG_HASH_PREFILTER and hex_hexsig_match_fn_candidates (flags without CROSS_TOOLCHAIN).
    HexSigMatchResult r_pre{};
    assert(hex_hexsig_match_fn_ex(code_cross.data(), static_cast<uint32_t>(code_cross.size()),
                                  static_cast<uint32_t>(code_cross.size()), HEX_SIG_ARCH_ARM64,
                                  HEX_SIG_FLAG_HASH_PREFILTER, 0u, &r_pre) == HEX_OK);
    assert(r_pre.status == HEX_SIG_MATCH_FULL && r_pre.entry_index == 1u);

    HexSigCandidate cand{};
    const uint32_t nc = hex_hexsig_match_fn_candidates(
        code_cross.data(), static_cast<uint32_t>(code_cross.size()),
        static_cast<uint32_t>(code_cross.size()), HEX_SIG_ARCH_ARM64,
        HEX_SIG_FLAG_HASH_PREFILTER, 0u, 4u, &cand, 1u);
    assert(nc == 1u && cand.entry_index == 1u && cand.match_kind == HEX_SIG_CAND_MATCH_FULL);
  }
}

void test_empty_tail_flag_semantics() {
  const std::vector<uint32_t> words = {0xD2800020u,0xD65F03C0u};
  auto pack = make_pack({{"empty_tail",words}});
  write_u16(pack.data(),32u+0x0Eu,0x1234u);
  write_u16(pack.data(),32u+0x14u,HEX_SIG_ENTRY_HAS_WILDCARDS | HEX_SIG_ENTRY_HAS_TAIL_CRC);
  write_u32(pack.data(),0x1Cu,fnv32_pack(pack.data(),static_cast<uint32_t>(pack.size())));
  assert(hex_hexsig_mount(pack.data(),static_cast<uint32_t>(pack.size()))==HEX_OK);
  auto code=words_to_bytes(words);
  const uint32_t size=static_cast<uint32_t>(code.size());
  HexSigMatchResult result{};
  assert(hex_hexsig_match_fn_ex(code.data(),size,size,HEX_SIG_ARCH_ARM64,HEX_SIG_FLAG_CROSS_TOOLCHAIN,0u,&result)==HEX_OK);
  assert(result.status==HEX_SIG_MATCH_PROLOGUE);
  HexSigCandidate candidate{};
  assert(hex_hexsig_match_fn_candidates(code.data(),size,size,HEX_SIG_ARCH_ARM64,HEX_SIG_FLAG_CROSS_TOOLCHAIN,0u,1u,&candidate,1u)==1u);
  assert(candidate.match_kind==HEX_SIG_CAND_MATCH_PROLOGUE);
}

}  // namespace

int main() {
  test_landing_pad_boundaries();
  test_normalize_and_alignment();
  test_mount_heapsort_and_ambiguity();
  test_struct_feature_clobbers();
  test_struct_features_and_scoring_ub();
  test_extra_boundaries_and_hsig_verify();
  test_version_masked_and_candidates();
  test_empty_tail_flag_semantics();
  test_unsigned_struct_insn_bins();
  test_arm64_tail_crc_normalizer_parity();
  test_entry_cross_toolchain_flag_roundtrip();
  std::printf("test_hexsig_engine_native: ALL PASS\n");
  return 0;
}

