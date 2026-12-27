#include <vector>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>

extern "C" {
uint32_t hex_swift_unwrap_arm64_thunk_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const uint8_t* reqs_ptr,
    uint32_t req_count,
    const uint8_t* stub_ranges_ptr,
    uint32_t stub_range_count,
    uint32_t arch_flags,
    uint8_t* out_ptr,
    uint32_t max_out);

uint32_t hex_swift_resolve_vtable_labels_batch(
    const uint8_t* methods_ptr,
    uint32_t method_count,
    uint8_t* out_ptr,
    uint32_t max_out);

struct HexSwiftAccessorReq {
  uint64_t accessor_va;
  uint32_t code_off;
  uint32_t code_len;
  uint64_t descriptor_va;
};

struct HexSwiftAccessorRes {
  uint64_t static_metadata_va;
  uint64_t generic_instantiator_va;
  uint32_t kind_flags;
  uint32_t reserved;
};

uint32_t hex_swift_inspect_metadata_accessor_batch(
    const uint8_t* code_buf,
    uint32_t code_buf_len,
    const HexSwiftAccessorReq* reqs,
    uint32_t req_count,
    HexSwiftAccessorRes* out_res,
    uint32_t out_cap_count);
}

namespace {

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

uint32_t read_u32(const uint8_t* p, uint32_t off) {
  return static_cast<uint32_t>(p[off]) |
         (static_cast<uint32_t>(p[off + 1]) << 8) |
         (static_cast<uint32_t>(p[off + 2]) << 16) |
         (static_cast<uint32_t>(p[off + 3]) << 24);
}

uint16_t read_u16(const uint8_t* p, uint32_t off) {
  return static_cast<uint16_t>(p[off]) |
         static_cast<uint16_t>(static_cast<uint16_t>(p[off + 1]) << 8);
}

uint32_t enc_b(int32_t disp_bytes, bool link) {
  const uint32_t imm26 = static_cast<uint32_t>(disp_bytes >> 2) & 0x03FFFFFFu;
  return (link ? 0x94000000u : 0x14000000u) | imm26;
}

void test_boundaries_and_max_out() {
  uint8_t dummy[32] = {};
  assert(hex_swift_unwrap_arm64_thunk_batch(nullptr, 16u, dummy, 1u, nullptr, 0u, 0u, dummy, 1u) == 0u);
  assert(hex_swift_unwrap_arm64_thunk_batch(dummy, 16u, dummy, 1u, nullptr, 0u, 0u, dummy, 0u) == 0u);
  assert(hex_swift_resolve_vtable_labels_batch(nullptr, 1u, dummy, 1u) == 0u);
  assert(hex_swift_resolve_vtable_labels_batch(dummy, 1u, dummy, 0u) == 0u);
}

void test_three_modes_and_inline_rejections() {
  // Stub range: [0x20000, 0x21000)
  uint8_t stubs[16] = {};
  write_u64(stubs, 0, 0x20000ULL);
  write_u64(stubs, 8, 0x21000ULL);

  // Code buffer holding 5 cases (each 32 bytes):
  // 0: mode 0 (arm64e PAC witness thunk: pacibsp; bl +0x100; retab) -> valid 0x10104
  // 1: mode 1 (valid __deallocating_deinit: pacibsp; bl +0x200 (0x10204); b +0xFFFC -> 0x20004 stub) -> valid 0x10204
  // 2: mode 1 (inline deinit with LDP x1, x2, [x0] before BL) -> REJECTED
  // 3: mode 2 (valid __allocating_init: bl stub 0x20000; b init 0x10500) -> valid 0x10500
  // 4: mode 2 (inline init with STP x1, x2, [x0] after alloc BL) -> REJECTED
  uint8_t code[160] = {};
  // Case 0 @ VA 0x10000
  write_u32(code, 0, 0xD503237Fu);         // pacibsp
  write_u32(code, 4, enc_b(0x100, true));  // bl 0x10104
  write_u32(code, 8, 0xD65F0FFFu);         // retab

  // Case 1 @ VA 0x10000
  write_u32(code, 32, 0xD503237Fu);         // pacibsp
  write_u32(code, 36, enc_b(0x200, true));  // bl 0x10204 (non-stub)
  write_u32(code, 40, enc_b(0x10000, false)); // b 0x20008 (stub)

  // Case 2 @ VA 0x10000 (inline LDP [x0])
  write_u32(code, 64, 0xA9400801u);         // ldp x1, x2, [x0]
  write_u32(code, 68, enc_b(0x200, true));  // bl 0x10204
  write_u32(code, 72, enc_b(0x10000, false)); // b 0x20008

  // Case 3 @ VA 0x10000 (valid __allocating_init)
  write_u32(code, 96, enc_b(0x10000, true)); // bl 0x20000 (stub)
  write_u32(code, 100, enc_b(0x4FC, false)); // b 0x10500 (non-stub)

  // Case 4 @ VA 0x10000 (inline STP [x0] after alloc)
  write_u32(code, 128, enc_b(0x10000, true)); // bl 0x20000 (stub)
  write_u32(code, 132, 0xA9000801u);          // stp x1, x2, [x0]
  write_u32(code, 136, enc_b(0x4F8, false));  // b 0x10500

  uint8_t reqs[5 * 24] = {};
  uint32_t modes[5] = {0u, 1u, 1u, 2u, 2u};
  for (uint32_t i = 0; i < 5u; ++i) {
    uint8_t* r = reqs + i * 24u;
    write_u64(r, 0, 0x10000ULL);
    write_u32(r, 8, i * 32u);
    write_u32(r, 12, 32u);
    write_u32(r, 16, modes[i]);
  }

  uint8_t out[5 * 16] = {};
  uint32_t done = hex_swift_unwrap_arm64_thunk_batch(code, sizeof(code), reqs, 5u, stubs, 1u, 0u, out, 5u);
  assert(done == 5u);
  assert(read_u32(out, 0 * 16 + 0) == 1u && read_u32(out, 0 * 16 + 8) == 0x10104u);
  assert(read_u32(out, 1 * 16 + 0) == 1u && read_u32(out, 1 * 16 + 8) == 0x10204u);
  assert(read_u32(out, 2 * 16 + 0) == 0u);  // inline LDP rejected
  assert(read_u32(out, 3 * 16 + 0) == 1u && read_u32(out, 3 * 16 + 8) == 0x10500u);
  assert(read_u32(out, 4 * 16 + 0) == 0u);  // inline STP rejected

  // Fail-closed when stub_range_count == 0 for mode 1/2
  uint8_t out_no_stub[5 * 16] = {};
  hex_swift_unwrap_arm64_thunk_batch(code, sizeof(code), reqs, 5u, nullptr, 0u, 0u, out_no_stub, 5u);
  assert(read_u32(out_no_stub, 1 * 16 + 0) == 0u);
  assert(read_u32(out_no_stub, 3 * 16 + 0) == 0u);

  // arm64_32 boundary check: target > 0xFFFFFFFF rejected when arch_flags & 1
  uint8_t req32[24] = {};
  write_u64(req32, 0, 0xFFFFFFF0ULL);
  write_u32(req32, 8, 0u);
  write_u32(req32, 12, 16u);
  write_u32(req32, 16, 0u);
  uint8_t out32[16] = {};
  hex_swift_unwrap_arm64_thunk_batch(code, sizeof(code), req32, 1u, nullptr, 0u, 1u, out32, 1u);
  assert(read_u32(out32, 0) == 0u);
}

void test_vtable_labels_fail_closed_field_idx() {
  uint8_t in[3 * 8] = {};
  write_u32(in, 0, 0x01u);  // Init
  write_u32(in, 4, 0u);
  write_u32(in, 8, 0x12u);  // Instance Getter
  write_u32(in, 12, 1u);
  write_u32(in, 16, 0x50u); // Instance Async Method
  write_u32(in, 20, 2u);

  uint8_t out[3 * 8] = {};
  uint32_t done = hex_swift_resolve_vtable_labels_batch(in, 3u, out, 3u);
  assert(done == 3u);
  assert(read_u16(out, 0) == 1u && read_u16(out, 2) == 0xFFFFu && read_u16(out, 4) == 0u);
  assert(read_u16(out, 8) == 2u && read_u16(out, 10) == 0xFFFFu && read_u16(out, 12) == 0xFFFFu);
  assert(read_u16(out, 16) == 0u && read_u16(out, 18) == 0xFFFFu && (read_u16(out, 22) & 4u) != 0u);
}


uint64_t read_u64(const uint8_t* p, size_t off) {
  uint64_t v = 0;
  for (int i = 0; i < 8; ++i) v |= (static_cast<uint64_t>(p[off + static_cast<size_t>(i)]) << (i * 8));
  return v;
}

void test_extra_branch_overflow_clamps_and_inline_ops() {
  // 1) B min negative (-128 MiB: imm26 = 0x02000000) valid vs underflow at 0x1000
  //    B max positive (+128 MiB - 4: imm26 = 0x01FFFFFF) overflow at UINT64_MAX - 4
  uint8_t bcode[8] = {};
  write_u32(bcode, 0, 0x16000000u); // B -0x08000000
  write_u32(bcode, 4, 0x15FFFFFFu); // B +0x07FFFFFC

  uint8_t breqs[3 * 24] = {};
  // req 0: va = 0x10000000 -> target = 0x08000000 (valid)
  write_u64(breqs, 0, 0x10000000ULL);
  write_u32(breqs, 8, 0u); write_u32(breqs, 12, 4u); write_u32(breqs, 16, 0u);
  // req 1: va = 0x1000 -> underflows -> must be rejected cleanly
  write_u64(breqs, 24, 0x1000ULL);
  write_u32(breqs, 32, 0u); write_u32(breqs, 36, 4u); write_u32(breqs, 40, 0u);
  // req 2: va = UINT64_MAX - 4 -> overflows -> must be rejected cleanly
  write_u64(breqs, 48, 0xFFFFFFFFFFFFFFFBULL);
  write_u32(breqs, 56, 4u); write_u32(breqs, 60, 4u); write_u32(breqs, 64, 0u);

  uint8_t bout[3 * 16] = {};
  uint32_t bdone = hex_swift_unwrap_arm64_thunk_batch(bcode, sizeof(bcode), breqs, 3u, nullptr, 0u, 0u, bout, 3u);
  assert(bdone == 3u);
  assert(read_u32(bout, 0) == 1u && read_u64(bout, 8) == 0x08000000ULL);
  assert(read_u32(bout, 16) == 0u);
  assert(read_u32(bout, 32) == 0u);

  // 2) Clamp checks: req_count > 1024, stub_range_count > 1024, method_count > 2048
  std::vector<uint8_t> many_reqs(1030u * 24u, 0u);
  std::vector<uint8_t> many_out(1030u * 16u, 0u);
  std::vector<uint8_t> many_stubs(1030u * 16u, 0u);
  uint32_t mdone = hex_swift_unwrap_arm64_thunk_batch(
      bcode, sizeof(bcode), many_reqs.data(), 1030u,
      many_stubs.data(), 1030u, 0u, many_out.data(), 1030u);
  assert(mdone == 1024u);

  std::vector<uint8_t> many_v_in(2050u * 8u, 0u);
  std::vector<uint8_t> many_v_out(2050u * 8u, 0u);
  uint32_t vdone = hex_swift_resolve_vtable_labels_batch(many_v_in.data(), 2050u, many_v_out.data(), 2050u);
  assert(vdone == 2048u);

  // 3) -O inline side-effect rejections (LDUR, ADD x0, STUR, STLR) and non-terminated 2-BL rejection
  // Mode 1 (__deallocating_deinit): stub range [0x20000, 0x21000)
  uint8_t stub_r[16] = {};
  write_u64(stub_r, 0, 0x20000ULL);
  write_u64(stub_r, 8, 0x21000ULL);

  auto check_rejected = [&](const uint32_t* insns, uint32_t cnt, uint32_t mode) {
    uint8_t buf[32] = {};
    for (uint32_t i = 0; i < cnt; ++i) write_u32(buf, i * 4u, insns[i]);
    uint8_t rq[24] = {};
    write_u64(rq, 0, 0x10000ULL);
    write_u32(rq, 8, 0u); write_u32(rq, 12, cnt * 4u); write_u32(rq, 16, mode);
    uint8_t ro[16] = {};
    hex_swift_unwrap_arm64_thunk_batch(buf, cnt * 4u, rq, 1u, stub_r, 1u, 0u, ro, 1u);
    assert(read_u32(ro, 0) == 0u);
  };

  // Mode 1 (__deallocating_deinit): LDUR x1, [x0, #8] BEFORE first BL (inline deinit indicator)
  const uint32_t seq_ldur[3] = {0xF8408001u, 0x94000040u, 0x14004000u};
  check_rejected(seq_ldur, 3u, 1u);
  // Mode 1 (__deallocating_deinit): ADD x0, x0, #0x10 BEFORE first BL (inline deinit indicator)
  const uint32_t seq_addx0[3] = {0x91004000u, 0x94000040u, 0x14004000u};
  check_rejected(seq_addx0, 3u, 1u);
  // Mode 2 (__allocating_init): BL stub (0x20000), STUR x1, [x0, #8], B non-stub (0x10100)
  const uint32_t seq_stur[3] = {0x94004000u, 0xF8008001u, 0x14000040u};
  check_rejected(seq_stur, 3u, 2u);
  // Mode 2 (__allocating_init): BL stub (0x20000), STLR x1, [x0], B non-stub (0x10100)
  const uint32_t seq_stlr[3] = {0x94004000u, 0xC89FFC01u, 0x14000040u};
  check_rejected(seq_stlr, 3u, 2u);
  // Non-terminated 2-BL without RET/B
  const uint32_t seq_nonterm[3] = {0x94000040u, 0x94004000u, 0xD503201Fu};
  check_rejected(seq_nonterm, 3u, 1u);
}


uint32_t enc_adrp(uint32_t rd, uint64_t pc, uint64_t target_page) {
  int64_t diff = static_cast<int64_t>(target_page) - static_cast<int64_t>(pc & ~0xFFFULL);
  int64_t imm = diff >> 12;
  uint32_t immlo = static_cast<uint32_t>(imm) & 3u;
  uint32_t immhi = (static_cast<uint32_t>(imm >> 2)) & 0x7FFFFu;
  return 0x90000000u | (immlo << 29) | (immhi << 5) | (rd & 31u);
}

uint32_t enc_add_imm(uint32_t rd, uint32_t rn, uint32_t imm12) {
  return 0x91000000u | ((imm12 & 0xFFFu) << 10) | ((rn & 31u) << 5) | (rd & 31u);
}

void test_inspect_metadata_accessor_batch() {
  uint8_t dummy[8] = {};
  HexSwiftAccessorReq bad_req = {};
  HexSwiftAccessorRes bad_res = {};
  assert(hex_swift_inspect_metadata_accessor_batch(nullptr, 8u, &bad_req, 1u, &bad_res, 1u) == 0xFFFFFFFFu);
  assert(hex_swift_inspect_metadata_accessor_batch(dummy, 8u, nullptr, 1u, &bad_res, 1u) == 0xFFFFFFFFu);
  assert(hex_swift_inspect_metadata_accessor_batch(dummy, 8u, &bad_req, 1u, nullptr, 1u) == 0xFFFFFFFFu);
  assert(hex_swift_inspect_metadata_accessor_batch(dummy, 8u, &bad_req, 1u, &bad_res, 0u) == 0xFFFFFFFFu);

  uint8_t code[128] = {};
  // Case 0 @ 0x100008b08: Struct Ma (adrp x0, 0x10000c000; add x0, x0, #0x468; mov x1, #0; ret)
  write_u32(code, 0, enc_adrp(0u, 0x100008b08ULL, 0x10000c000ULL));
  write_u32(code, 4, enc_add_imm(0u, 0u, 0x468u));
  write_u32(code, 8, 0xD2800001u);
  write_u32(code, 12, 0xD65F03C0u);

  // Case 1 @ 0x1000067a8: Class Ma (stp; mov; adrp x0, 0x100010000; add x0, x0, #0x568; bl +0x200; mov x1, #0; ldp; ret)
  write_u32(code, 32, 0xA9BF7BFDu);
  write_u32(code, 36, 0x910003FDu);
  write_u32(code, 40, enc_adrp(0u, 0x1000067b0ULL, 0x100010000ULL));
  write_u32(code, 44, enc_add_imm(0u, 0u, 0x568u));
  write_u32(code, 48, enc_b(0x200, true));
  write_u32(code, 52, 0xD2800001u);
  write_u32(code, 56, 0xA8C17BFDu);
  write_u32(code, 60, 0xD65F03C0u);

  // Case 2 @ 0x100008c30: Generic Ma (adrp x4, 0x10000a000; add x4, x4, #0x22c; b +0x4c -> 0x100008c84)
  write_u32(code, 64, enc_adrp(4u, 0x100008c30ULL, 0x10000a000ULL));
  write_u32(code, 68, enc_add_imm(4u, 4u, 0x22cu));
  write_u32(code, 72, enc_b(0x4c, false));

  // Case 3 @ 0x100009000: Generic Ma with mismatched descriptor_va -> must NOT report generic_instantiator_found
  write_u32(code, 96, enc_adrp(4u, 0x100009000ULL, 0x10000a000ULL));
  write_u32(code, 100, enc_add_imm(4u, 4u, 0x22cu));
  write_u32(code, 104, enc_b(0x4c, false));

  HexSwiftAccessorReq reqs[4] = {
      {0x100008b08ULL, 0u, 16u, 0x10000a0c8ULL},
      {0x1000067a8ULL, 32u, 32u, 0x10000a11cULL},
      {0x100008c30ULL, 64u, 12u, 0x10000a22cULL},
      {0x100009000ULL, 96u, 12u, 0x100009999ULL},
  };
  HexSwiftAccessorRes res[4] = {};
  uint32_t done = hex_swift_inspect_metadata_accessor_batch(code, sizeof(code), reqs, 4u, res, 4u);
  assert(done == 4u);
  assert(res[0].kind_flags == 1u && res[0].static_metadata_va == 0x10000c468ULL);
  assert(res[1].kind_flags == 5u && res[1].static_metadata_va == 0x100010568ULL);
  assert(res[2].kind_flags == 2u && res[2].generic_instantiator_va == 0x100008c84ULL);
  assert(res[3].kind_flags == 0u && res[3].generic_instantiator_va == 0ULL);
}
}  // namespace

static void test_swift_register_tracking() {
  auto inspect = [](std::initializer_list<uint32_t> words) {
    HexSwiftAccessorReq req{0x1000,0,static_cast<uint32_t>(words.size()*4),0x1120};
    HexSwiftAccessorRes result{};
    assert(hex_swift_inspect_metadata_accessor_batch(
        reinterpret_cast<const uint8_t*>(words.begin()),req.code_len,&req,1,&result,1) == 1);
    return result;
  };
  const uint32_t page = 0x90000000, add = enc_add_imm(0,0,0x100), ret = 0xd65f03c0;
  assert(inspect({page,add,enc_add_imm(0,0,32),ret}).static_metadata_va == 0x1120);
  assert(inspect({page,enc_add_imm(1,0,256),enc_add_imm(0,1,32),ret}).static_metadata_va == 0x1120);
  assert(inspect({page,add,enc_add_imm(4,0,32),0x14000008}).kind_flags == 2);
  assert(!inspect({page,add,0xd2800000,ret}).kind_flags);
  assert(!inspect({page,add,enc_add_imm(0,9,32),ret}).kind_flags);
  assert(!inspect({page,ret}).kind_flags); // bare ADRP lacks ADD
  auto witness = [&](uint32_t middle) {
    uint8_t req[24]{}, out[16]{};
    const uint32_t words[] = {0x94000040,middle,ret};
    write_u64(req,0,0x10000);
    write_u32(req,12,sizeof words);
    assert(hex_swift_unwrap_arm64_thunk_batch(reinterpret_cast<const uint8_t*>(words),
        sizeof words,req,1,nullptr,0,0,out,1) == 1);
    return read_u32(out,0);
  };
  assert(!witness(0xd2800000)); // MOV X0,#0
  assert(!witness(0x1e2703e0)); // FMOV S0,WZR
  assert(witness(0xa8c17bfd));  // LDP X29,X30,[SP],#16
}

int main() {
  test_swift_register_tracking();
  test_boundaries_and_max_out();
  test_three_modes_and_inline_rejections();
  test_vtable_labels_fail_closed_field_idx();
  test_extra_branch_overflow_clamps_and_inline_ops();
  test_inspect_metadata_accessor_batch();
  std::printf("test_objc_swift_metadata_native: ALL PASS\n");
  return 0;
}

