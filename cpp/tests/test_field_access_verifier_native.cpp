#include "analysis/field_access_verifier.hpp"

#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <vector>

namespace {

// ============================================================================
// ARM64 / ARM64E instruction encoders for test fixtures
// ============================================================================

void push_u32(std::vector<uint8_t>& buf, uint32_t w) {
  buf.push_back(static_cast<uint8_t>(w & 0xFFu));
  buf.push_back(static_cast<uint8_t>((w >> 8) & 0xFFu));
  buf.push_back(static_cast<uint8_t>((w >> 16) & 0xFFu));
  buf.push_back(static_cast<uint8_t>((w >> 24) & 0xFFu));
}

constexpr uint32_t kArm64Ret = 0xD65F03C0u;
constexpr uint32_t kArm64Retaa = 0xD65F0BFFu;
constexpr uint32_t kArm64Retab = 0xD65F0FFFu;
constexpr uint32_t kArm64Paciasp = 0xD503233Fu;
constexpr uint32_t kArm64Autiasp = 0xD50323BFu;
constexpr uint32_t kArm64Nop = 0xD503201Fu;

uint32_t arm64_ldr_x_uimm(uint8_t rt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 7u) == 0u);
  const uint32_t imm12 = (byte_off >> 3) & 0xFFFu;
  return 0xF9400000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_str_x_uimm(uint8_t rt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 7u) == 0u);
  const uint32_t imm12 = (byte_off >> 3) & 0xFFFu;
  return 0xF9000000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_ldr_w_uimm(uint8_t rt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 3u) == 0u);
  const uint32_t imm12 = (byte_off >> 2) & 0xFFFu;
  return 0xB9400000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_str_w_uimm(uint8_t rt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 3u) == 0u);
  const uint32_t imm12 = (byte_off >> 2) & 0xFFFu;
  return 0xB9000000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_ldr_d_uimm(uint8_t vt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 7u) == 0u);
  const uint32_t imm12 = (byte_off >> 3) & 0xFFFu;
  return 0xFD400000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | vt;
}

uint32_t arm64_str_d_uimm(uint8_t vt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 7u) == 0u);
  const uint32_t imm12 = (byte_off >> 3) & 0xFFFu;
  return 0xFD000000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | vt;
}

uint32_t arm64_ldrsw_uimm(uint8_t rt, uint8_t rn, uint32_t byte_off) {
  assert((byte_off & 3u) == 0u);
  const uint32_t imm12 = (byte_off >> 2) & 0xFFFu;
  return 0xB9800000u | (imm12 << 10) | (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_ldr_x_reg(uint8_t rt, uint8_t rn, uint8_t rm) {
  // ldr xt, [xn, xm] (option=011 LSL, S=0)
  return 0xF8606800u | (static_cast<uint32_t>(rm) << 16) |
         (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_str_x_reg(uint8_t rt, uint8_t rn, uint8_t rm) {
  // str xt, [xn, xm]
  return 0xF8206800u | (static_cast<uint32_t>(rm) << 16) |
         (static_cast<uint32_t>(rn) << 5) | rt;
}

uint32_t arm64_adrp(uint8_t rd, uint64_t pc, uint64_t target_va) {
  const int64_t diff_pages =
      static_cast<int64_t>((target_va & ~0xFFFULL) - (pc & ~0xFFFULL)) / 4096;
  const uint32_t imm21 = static_cast<uint32_t>(diff_pages) & 0x1FFFFFu;
  const uint32_t immlo = imm21 & 3u;
  const uint32_t immhi = (imm21 >> 2) & 0x7FFFFu;
  return 0x90000000u | (immlo << 29) | (immhi << 5) | rd;
}

uint32_t arm64_movz_x(uint8_t rd, uint16_t imm16, uint8_t hw = 0u) {
  return 0xD2800000u | (static_cast<uint32_t>(hw & 3u) << 21) |
         (static_cast<uint32_t>(imm16) << 5) | rd;
}

uint32_t arm64_movk_x(uint8_t rd, uint16_t imm16, uint8_t hw) {
  return 0xF2800000u | (static_cast<uint32_t>(hw & 3u) << 21) |
         (static_cast<uint32_t>(imm16) << 5) | rd;
}

uint32_t arm64_mov_x_reg(uint8_t rd, uint8_t rm) {
  // orr xd, xzr, xm
  return 0xAA0003E0u | (static_cast<uint32_t>(rm) << 16) | rd;
}

uint32_t arm64_add_x_imm(uint8_t rd, uint8_t rn, uint16_t imm12) {
  return 0x91000000u | (static_cast<uint32_t>(imm12 & 0xFFFu) << 10) |
         (static_cast<uint32_t>(rn) << 5) | rd;
}

uint32_t arm64_add_x_reg(uint8_t rd, uint8_t rn, uint8_t rm) {
  return 0x8B000000u | (static_cast<uint32_t>(rm) << 16) |
         (static_cast<uint32_t>(rn) << 5) | rd;
}

uint32_t arm64_b(uint64_t pc, uint64_t target_va, bool link) {
  const int64_t diff = static_cast<int64_t>(target_va - pc) / 4;
  const uint32_t imm26 = static_cast<uint32_t>(diff) & 0x03FFFFFFu;
  return (link ? 0x94000000u : 0x14000000u) | imm26;
}

uint32_t arm64_braaz(uint8_t rn) {
  return 0xD61F081Fu | (static_cast<uint32_t>(rn) << 5);
}

// ============================================================================
// x86-64 helper encoders for test fixtures
// ============================================================================

void push_bytes(std::vector<uint8_t>& buf, std::initializer_list<uint8_t> bytes) {
  for (uint8_t b : bytes) buf.push_back(b);
}

void push_i32(std::vector<uint8_t>& buf, int32_t v) {
  push_u32(buf, static_cast<uint32_t>(v));
}

void push_x86_rel32_call_or_jmp(
    std::vector<uint8_t>& buf,
    uint8_t opcode,
    uint64_t func_va,
    uint64_t target_va) {
  const uint64_t next_pc = func_va + buf.size() + 5ULL;
  const int32_t rel = static_cast<int32_t>(static_cast<int64_t>(target_va - next_pc));
  buf.push_back(opcode);
  push_i32(buf, rel);
}

HexFieldVerifyRes run_single(
    const std::vector<uint8_t>& code,
    HexFieldVerifyReq req,
    const std::vector<HexFieldHelperEntry>& helpers = {},
    const std::vector<HexFieldIvarOffsetEntry>& ivars = {}) {
  req.code_off = 0u;
  req.code_len = static_cast<uint32_t>(code.size());
  HexFieldVerifyRes res{};
  const uint32_t n = hex_verify_field_access_batch(
      code.data(),
      static_cast<uint32_t>(code.size()),
      &req,
      1u,
      helpers.empty() ? nullptr : helpers.data(),
      static_cast<uint32_t>(helpers.size()),
      ivars.empty() ? nullptr : ivars.data(),
      static_cast<uint32_t>(ivars.size()),
      &res,
      1u);
  assert(n == 1u);
  return res;
}

// ============================================================================
// Test suites
// ============================================================================

void test_abi_and_boundaries() {
  assert(hex_field_verifier_abi_version() == 1u);
  uint8_t dummy[16] = {};
  HexFieldVerifyReq req{};
  HexFieldVerifyRes res{};

  assert(hex_verify_field_access_batch(nullptr, 16u, &req, 1u, nullptr, 0u, nullptr, 0u, &res, 1u) == 0u);
  assert(hex_verify_field_access_batch(dummy, 16u, nullptr, 1u, nullptr, 0u, nullptr, 0u, &res, 1u) == 0u);
  assert(hex_verify_field_access_batch(dummy, 16u, &req, 0u, nullptr, 0u, nullptr, 0u, &res, 1u) == 0u);
  assert(hex_verify_field_access_batch(dummy, 16u, &req, 1u, nullptr, 0u, nullptr, 0u, &res, 0u) == 0u);

  // Out-of-bounds code slice -> UNSUPPORTED
  req.arch = HEX_FIELD_ARCH_ARM64;
  req.code_off = 12u;
  req.code_len = 8u;
  assert(hex_verify_field_access_batch(dummy, 16u, &req, 1u, nullptr, 0u, nullptr, 0u, &res, 1u) == 1u);
  assert(res.completeness == HEX_COMPLETENESS_UNSUPPORTED);
  assert(res.getter == 0u && res.setter == 0u);

  // Unknown arch -> UNSUPPORTED
  req.arch = 99u;
  req.code_off = 0u;
  req.code_len = 4u;
  assert(hex_verify_field_access_batch(dummy, 16u, &req, 1u, nullptr, 0u, nullptr, 0u, &res, 1u) == 1u);
  assert(res.completeness == HEX_COMPLETENESS_UNSUPPORTED);

  // Truncated budget -> TRUNCATED
  std::vector<uint8_t> nops;
  for (int i = 0; i < 10; ++i) push_u32(nops, kArm64Nop);
  push_u32(nops, kArm64Ret);
  HexFieldVerifyReq trunc_req{};
  trunc_req.func_va = 0x10000ULL;
  trunc_req.target_offset = 0x18;
  trunc_req.arch = HEX_FIELD_ARCH_ARM64;
  trunc_req.call_conv = HEX_FIELD_CC_DARWIN_ARM64;
  trunc_req.self_reg = HEX_FIELD_REG_DEFAULT;
  trunc_req.max_insns = 4u;
  const HexFieldVerifyRes tres = run_single(nops, trunc_req);
  assert(tres.completeness == HEX_COMPLETENESS_TRUNCATED);
  assert(tres.insns_scanned == 4u);
}

void test_direct_all_arches() {
  // 1. ARM64 direct GP getter + setter + FP getter/setter + otherOffsets + mode filter
  {
    std::vector<uint8_t> code;
    push_u32(code, arm64_ldr_x_uimm(0u, 0u, 0x20u));  // ldr x0, [x0, #0x20]
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{};
    req.func_va = 0x100000ULL;
    req.target_offset = 0x20;
    req.arch = HEX_FIELD_ARCH_ARM64;
    req.call_conv = HEX_FIELD_CC_DARWIN_ARM64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    req.mode = HEX_FIELD_MODE_ANY;
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.setter == 0u && r.exclusive == 1u);
    assert(r.via == HEX_VIA_DIRECT && r.measured_size == 8u);
    assert(r.other_offsets == 0u && r.completeness == HEX_COMPLETENESS_EXACT);

    // Mode SETTER must filter out getter
    req.mode = HEX_FIELD_MODE_SETTER;
    const auto r_set_only = run_single(code, req);
    assert(r_set_only.getter == 0u && r_set_only.setter == 0u && r_set_only.via == HEX_VIA_NONE);
  }
  {
    // ARM64 direct double setter with an extra self read at another offset (exclusive=0)
    std::vector<uint8_t> code;
    push_u32(code, arm64_ldr_w_uimm(8u, 0u, 0x08u));  // ldr w8, [x0, #0x08] (other offset)
    push_u32(code, arm64_str_d_uimm(0u, 0u, 0x30u));  // str d0, [x0, #0x30]
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{};
    req.func_va = 0x100040ULL;
    req.target_offset = 0x30;
    req.arch = HEX_FIELD_ARCH_ARM64;
    req.call_conv = HEX_FIELD_CC_DARWIN_ARM64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req);
    assert(r.setter == 1u && r.getter == 0u && r.from_argument == 1u);
    assert(r.via == HEX_VIA_DIRECT && r.measured_size == 8u);
    assert(r.other_offsets == 1u && r.exclusive == 0u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }
  {
    // ARM64E direct getter with PACIASP + RETAB
    std::vector<uint8_t> code;
    push_u32(code, kArm64Paciasp);
    push_u32(code, arm64_ldr_d_uimm(0u, 0u, 0x28u));  // ldr d0, [x0, #0x28]
    push_u32(code, kArm64Retab);
    HexFieldVerifyReq req{};
    req.func_va = 0x100080ULL;
    req.target_offset = 0x28;
    req.arch = HEX_FIELD_ARCH_ARM64E;
    req.call_conv = HEX_FIELD_CC_DARWIN_ARM64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.exclusive == 1u && r.via == HEX_VIA_DIRECT && r.measured_size == 8u);
    assert((r.flags & HEX_FIELD_RES_FLAG_PAC_PRESENT) != 0u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }
  {
    // x86-64 SysV direct getter: mov rax, [rdi + 0x18]; ret
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8B, 0x47, 0x18, 0xC3});
    HexFieldVerifyReq req{};
    req.func_va = 0x200000ULL;
    req.target_offset = 0x18;
    req.arch = HEX_FIELD_ARCH_X86_64;
    req.call_conv = HEX_FIELD_CC_SYSV_X86_64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.exclusive == 1u && r.via == HEX_VIA_DIRECT && r.measured_size == 8u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }
  {
    // x86-64 SysV ObjC direct setter: mov [rdi + 0x18], rdx; ret
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x89, 0x57, 0x18, 0xC3});
    HexFieldVerifyReq req{};
    req.func_va = 0x200020ULL;
    req.target_offset = 0x18;
    req.arch = HEX_FIELD_ARCH_X86_64;
    req.call_conv = HEX_FIELD_CC_SYSV_X86_64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req);
    assert(r.setter == 1u && r.from_argument == 1u && r.exclusive == 1u);
    assert(r.via == HEX_VIA_DIRECT && r.measured_size == 8u);
  }
  {
    // x86-64 Win64 direct getter & setter (rcx=self, rdx=val, xmm1=fp val)
    // movsd xmm0, [rcx + 0x20]; ret
    std::vector<uint8_t> gcode;
    push_bytes(gcode, {0xF2, 0x0F, 0x10, 0x41, 0x20, 0xC3});
    HexFieldVerifyReq greq{};
    greq.func_va = 0x200040ULL;
    greq.target_offset = 0x20;
    greq.arch = HEX_FIELD_ARCH_X86_64;
    greq.call_conv = HEX_FIELD_CC_WIN64_X86_64;
    greq.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto gr = run_single(gcode, greq);
    assert(gr.getter == 1u && gr.exclusive == 1u && gr.via == HEX_VIA_DIRECT && gr.measured_size == 8u);

    // movsd [rcx + 0x20], xmm1; ret
    std::vector<uint8_t> scode;
    push_bytes(scode, {0xF2, 0x0F, 0x11, 0x49, 0x20, 0xC3});
    const auto sr = run_single(scode, greq);
    assert(sr.setter == 1u && sr.from_argument == 1u && sr.via == HEX_VIA_DIRECT && sr.measured_size == 8u);
  }
}

void test_indexed_ivar_all_arches() {
  const uint64_t ivar_var_va = 0x30039CULL;
  const std::vector<HexFieldIvarOffsetEntry> ivars = {{ivar_var_va, 0x48}};

  // ARM64: adrp x8, #0x300000; ldrsw x8, [x8, #0x39c]; ldr x0, [x0, x8]; ret
  {
    const uint64_t fva = 0x100100ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_adrp(8u, fva, ivar_var_va));
    push_u32(code, arm64_ldrsw_uimm(8u, 8u, 0x39Cu));
    push_u32(code, arm64_ldr_x_reg(0u, 0u, 8u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{};
    req.func_va = fva;
    req.target_offset = 0x48;
    req.arch = HEX_FIELD_ARCH_ARM64;
    req.call_conv = HEX_FIELD_CC_DARWIN_ARM64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req, {}, ivars);
    assert(r.getter == 1u && r.exclusive == 1u && r.via == HEX_VIA_INDEXED_IVAR);
    assert(r.measured_size == 8u && (r.flags & HEX_FIELD_RES_FLAG_INDEXED_RESOLVED) != 0u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }

  // ARM64E: paciasp; adrp x8; ldrsw x8,[x8,#0x39c]; str x2,[x0,x8]; retaa
  {
    const uint64_t fva = 0x100200ULL;
    std::vector<uint8_t> code;
    push_u32(code, kArm64Paciasp);
    push_u32(code, arm64_adrp(8u, fva + 4ULL, ivar_var_va));
    push_u32(code, arm64_ldrsw_uimm(8u, 8u, 0x39Cu));
    push_u32(code, arm64_str_x_reg(2u, 0u, 8u));
    push_u32(code, kArm64Retaa);
    HexFieldVerifyReq req{};
    req.func_va = fva;
    req.target_offset = 0x48;
    req.arch = HEX_FIELD_ARCH_ARM64E;
    req.call_conv = HEX_FIELD_CC_DARWIN_ARM64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req, {}, ivars);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_INDEXED_IVAR);
    assert((r.flags & HEX_FIELD_RES_FLAG_PAC_PRESENT) != 0u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }

  // x86-64 SysV: movsxd rcx, [rip + disp32]; mov rax, [rdi + rcx]; ret
  {
    const uint64_t fva = 0x200100ULL;
    std::vector<uint8_t> code;
    // 48 63 0D disp32  (movsxd rcx, dword ptr [rip + disp32])
    const int32_t disp = static_cast<int32_t>(static_cast<int64_t>(ivar_var_va - (fva + 7ULL)));
    push_bytes(code, {0x48, 0x63, 0x0D});
    push_i32(code, disp);
    // 48 8B 04 0F  (mov rax, [rdi + rcx])
    push_bytes(code, {0x48, 0x8B, 0x04, 0x0F, 0xC3});
    HexFieldVerifyReq req{};
    req.func_va = fva;
    req.target_offset = 0x48;
    req.arch = HEX_FIELD_ARCH_X86_64;
    req.call_conv = HEX_FIELD_CC_SYSV_X86_64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req, {}, ivars);
    assert(r.getter == 1u && r.exclusive == 1u && r.via == HEX_VIA_INDEXED_IVAR && r.measured_size == 8u);
  }

  // x86-64 Win64: movsxd r8, [rip + disp32]; mov [rcx + r8], rdx; ret
  {
    const uint64_t fva = 0x200200ULL;
    std::vector<uint8_t> code;
    // 4C 63 05 disp32  (movsxd r8, dword ptr [rip + disp32])
    const int32_t disp = static_cast<int32_t>(static_cast<int64_t>(ivar_var_va - (fva + 7ULL)));
    push_bytes(code, {0x4C, 0x63, 0x05});
    push_i32(code, disp);
    // 4A 89 14 01  (mov [rcx + r8], rdx) -> REX.W|REX.X=0x4A, 89, modrm=0x14 (reg=rdx, rm=4 SIB), sib=0x01 (scale=1, idx=r8(0), base=rcx(1))
    push_bytes(code, {0x4A, 0x89, 0x14, 0x01, 0xC3});
    HexFieldVerifyReq req{};
    req.func_va = fva;
    req.target_offset = 0x48;
    req.arch = HEX_FIELD_ARCH_X86_64;
    req.call_conv = HEX_FIELD_CC_WIN64_X86_64;
    req.self_reg = HEX_FIELD_REG_DEFAULT;
    const auto r = run_single(code, req, {}, ivars);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_INDEXED_IVAR && r.measured_size == 8u);
  }
}

void test_property_helpers_all_arches() {
  const uint64_t va_get_prop = 0x500000ULL;
  const uint64_t va_set_prop = 0x500010ULL;
  const uint64_t va_set_prop4 = 0x500020ULL;
  const uint64_t va_store_strong = 0x500030ULL;
  const uint64_t va_load_weak = 0x500040ULL;
  const uint64_t va_store_weak = 0x500050ULL;
  const uint64_t va_copy_struct = 0x500060ULL;
  const uint64_t va_arc_autorel = 0x500070ULL;
  const uint64_t va_got_get_prop = 0x501000ULL;

  const std::vector<HexFieldHelperEntry> helpers = {
      {va_get_prop, HEX_HELPER_OBJC_GET_PROPERTY, 0u, 0u},
      {va_set_prop, HEX_HELPER_OBJC_SET_PROPERTY, 0u, 0u},
      {va_set_prop4, HEX_HELPER_OBJC_SET_PROPERTY4, 0u, 0u},
      {va_store_strong, HEX_HELPER_OBJC_STORE_STRONG, 0u, 0u},
      {va_load_weak, HEX_HELPER_OBJC_LOAD_WEAK, 0u, 0u},
      {va_store_weak, HEX_HELPER_OBJC_STORE_WEAK, 0u, 0u},
      {va_copy_struct, HEX_HELPER_OBJC_COPY_STRUCT, 0u, 0u},
      {va_arc_autorel, HEX_HELPER_ARC_IDENTITY, 0u, 0u},
      {va_got_get_prop, HEX_HELPER_OBJC_GET_PROPERTY, 0u, 0u},
  };

  // --- 1. getProperty (ARM64 tail b, ARM64E braaz via GOT, x86-64 SysV jmp, Win64 jmp) ---
  {
    const uint64_t fva = 0x400000ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_movz_x(2u, 0x38u));
    push_u32(code, arm64_movz_x(3u, 1u));
    push_u32(code, arm64_b(fva + 8ULL, va_get_prop, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x38, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_GET_PROPERTY && r.exclusive == 1u);
    assert((r.flags & HEX_FIELD_RES_FLAG_TAIL_CALL) != 0u);
  }
  {
    // ARM64E indirect braaz via adrp+ldr GOT slot
    const uint64_t fva = 0x400040ULL;
    std::vector<uint8_t> code;
    push_u32(code, kArm64Paciasp);
    push_u32(code, arm64_movz_x(2u, 0x38u));
    push_u32(code, arm64_adrp(16u, fva + 8ULL, va_got_get_prop));
    push_u32(code, arm64_ldr_x_uimm(16u, 16u, 0u));
    push_u32(code, arm64_braaz(16u));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x38, 8u, HEX_FIELD_ARCH_ARM64E, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_GET_PROPERTY);
    assert((r.flags & HEX_FIELD_RES_FLAG_PAC_PRESENT) != 0u);
    assert((r.flags & HEX_FIELD_RES_FLAG_INDIRECT_HELPER) != 0u);
  }
  {
    // x86-64 SysV: mov edx, 0x38; mov ecx, 1; jmp objc_getProperty
    const uint64_t fva = 0x400100ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0xBA, 0x38, 0x00, 0x00, 0x00});  // mov edx, 0x38
    push_bytes(code, {0xB9, 0x01, 0x00, 0x00, 0x00});  // mov ecx, 1
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_get_prop);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x38, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_GET_PROPERTY && r.exclusive == 1u);
  }
  {
    // x86-64 Win64: mov r8d, 0x38; mov r9d, 1; jmp objc_getProperty
    const uint64_t fva = 0x400140ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0x41, 0xB8, 0x38, 0x00, 0x00, 0x00});  // mov r8d, 0x38
    push_bytes(code, {0x41, 0xB9, 0x01, 0x00, 0x00, 0x00});  // mov r9d, 1
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_get_prop);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x38, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_WIN64_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_GET_PROPERTY && r.exclusive == 1u);
  }

  // --- 2. setProperty (6-arg: offset=arg2, value=arg3) ---
  {
    // ARM64: mov x3, x2; movz x2, #0x40; b objc_setProperty
    const uint64_t fva = 0x400200ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_mov_x_reg(3u, 2u));
    push_u32(code, arm64_movz_x(2u, 0x40u));
    push_u32(code, arm64_b(fva + 8ULL, va_set_prop, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x40, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_SET_PROPERTY);
  }
  {
    // x86-64 SysV: mov rcx, rdx; mov edx, 0x40; jmp objc_setProperty
    const uint64_t fva = 0x400240ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x89, 0xD1});              // mov rcx, rdx
    push_bytes(code, {0xBA, 0x40, 0x00, 0x00, 0x00});  // mov edx, 0x40
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_set_prop);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x40, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_SET_PROPERTY);
  }

  // --- 3. setProperty4 (4-arg: value=arg2, offset=arg3) ---
  {
    // ARM64: movz x3, #0x40; movk x3, #0x1, lsl #16 (tests movz+movk -> 0x10040); b objc_setProperty_nonatomic_copy
    const uint64_t fva = 0x400300ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_movz_x(3u, 0x0040u, 0u));
    push_u32(code, arm64_movk_x(3u, 0x0001u, 1u));
    push_u32(code, arm64_b(fva + 8ULL, va_set_prop4, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x10040, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_SET_PROPERTY4);
  }
  {
    // x86-64 SysV: mov ecx, 0x50; jmp objc_setProperty_nonatomic_copy
    const uint64_t fva = 0x400340ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0xB9, 0x50, 0x00, 0x00, 0x00});
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_set_prop4);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x50, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_SET_PROPERTY4);
  }

  // --- 4. storeStrong ---
  {
    // ARM64: add x0, x0, #0x60; mov x1, x2; b objc_storeStrong
    const uint64_t fva = 0x400400ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_add_x_imm(0u, 0u, 0x60u));
    push_u32(code, arm64_mov_x_reg(1u, 2u));
    push_u32(code, arm64_b(fva + 8ULL, va_store_strong, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x60, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_STORE_STRONG);
  }
  {
    // x86-64 SysV: add rdi, 0x60; mov rsi, rdx; jmp objc_storeStrong
    const uint64_t fva = 0x400440ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x83, 0xC7, 0x60});  // add rdi, 0x60
    push_bytes(code, {0x48, 0x89, 0xD6});        // mov rsi, rdx
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_store_strong);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x60, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_STORE_STRONG);
  }

  {
    // ARM64 non-fragile ivar + storeStrong: adrp x8; ldrsw x8,[x8,#0x39c]; add x0,x0,x8; mov x1,x2; b objc_storeStrong
    const uint64_t fva = 0x400480ULL;
    const uint64_t ivar_va = 0x50239CULL;
    const std::vector<HexFieldIvarOffsetEntry> local_ivars = {{ivar_va, 0x68}};
    std::vector<uint8_t> code;
    push_u32(code, arm64_adrp(8u, fva, ivar_va));
    push_u32(code, arm64_ldrsw_uimm(8u, 8u, 0x39Cu));
    push_u32(code, arm64_add_x_reg(0u, 0u, 8u));
    push_u32(code, arm64_mov_x_reg(1u, 2u));
    push_u32(code, arm64_b(fva + 16ULL, va_store_strong, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x68, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers, local_ivars);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_STORE_STRONG);
    assert((r.flags & HEX_FIELD_RES_FLAG_INDEXED_RESOLVED) != 0u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }

  // --- 5. loadWeak + ARC identity passthrough (objc_autoreleaseReturnValue) ---
  {
    // ARM64E: paciasp; add x0, x0, #0x90; bl objc_loadWeakRetained; autiasp; b objc_autoreleaseReturnValue
    const uint64_t fva = 0x400500ULL;
    std::vector<uint8_t> code;
    push_u32(code, kArm64Paciasp);
    push_u32(code, arm64_add_x_imm(0u, 0u, 0x90u));
    push_u32(code, arm64_b(fva + 8ULL, va_load_weak, true));
    push_u32(code, kArm64Autiasp);
    push_u32(code, arm64_b(fva + 16ULL, va_arc_autorel, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x90, 8u, HEX_FIELD_ARCH_ARM64E, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.exclusive == 1u && r.via == HEX_VIA_LOAD_WEAK && r.measured_size == 8u);
    assert((r.flags & HEX_FIELD_RES_FLAG_ARC_PASSTHROUGH) != 0u);
    assert((r.flags & HEX_FIELD_RES_FLAG_PAC_PRESENT) != 0u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }
  {
    // x86-64 SysV: lea rdi, [rdi + 0x90]; call objc_loadWeakRetained; mov rdi, rax; jmp objc_autoreleaseReturnValue
    const uint64_t fva = 0x400540ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8D, 0xBF, 0x90, 0x00, 0x00, 0x00});  // lea rdi, [rdi + 0x90]
    push_x86_rel32_call_or_jmp(code, 0xE8u, fva, va_load_weak);
    push_bytes(code, {0x48, 0x89, 0xC7});                          // mov rdi, rax
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_arc_autorel);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x90, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_LOAD_WEAK && (r.flags & HEX_FIELD_RES_FLAG_ARC_PASSTHROUGH) != 0u);
  }

  // --- 6. storeWeak ---
  {
    // ARM64: add x0, x0, #0x90; mov x1, x2; b objc_storeWeak
    const uint64_t fva = 0x400600ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_add_x_imm(0u, 0u, 0x90u));
    push_u32(code, arm64_mov_x_reg(1u, 2u));
    push_u32(code, arm64_b(fva + 8ULL, va_store_weak, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x90, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_STORE_WEAK);
  }
  {
    // x86-64 Win64: lea rcx, [rcx + 0x90]; jmp objc_storeWeak (rdx already holds value)
    const uint64_t fva = 0x400640ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8D, 0x89, 0x90, 0x00, 0x00, 0x00});
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_store_weak);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x90, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_WIN64_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_STORE_WEAK);
  }

  // --- 7. copyStruct (getter & setter) ---
  {
    // ARM64 getter: add x1, x0, #0x70; mov x0, x8; movz x2, #0x20; b objc_copyStruct
    const uint64_t fva = 0x400700ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_add_x_imm(1u, 0u, 0x70u));
    push_u32(code, arm64_mov_x_reg(0u, 8u));
    push_u32(code, arm64_movz_x(2u, 0x20u));
    push_u32(code, arm64_b(fva + 12ULL, va_copy_struct, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x70, 0x20u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_COPY_STRUCT && r.measured_size == 0x20u);
  }
  {
    // ARM64 setter: add x0, x0, #0x70; add x1, sp, #0x10; movz x2, #0x20; b objc_copyStruct
    const uint64_t fva = 0x400740ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_add_x_imm(0u, 0u, 0x70u));
    push_u32(code, arm64_add_x_imm(1u, 31u, 0x10u));
    push_u32(code, arm64_movz_x(2u, 0x20u));
    push_u32(code, arm64_b(fva + 12ULL, va_copy_struct, false));
    HexFieldVerifyReq req{fva, 0u, 0u, 0x70, 0x20u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_COPY_STRUCT && r.measured_size == 0x20u);
  }
  {
    // x86-64 SysV getter (sret in rdi, self in rsi -> explicit self_reg=6):
    // lea rsi, [rsi + 0x70]; mov edx, 0x20; jmp objc_copyStruct
    const uint64_t fva = 0x400780ULL;
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8D, 0x76, 0x70});        // lea rsi, [rsi + 0x70]
    push_bytes(code, {0xBA, 0x20, 0x00, 0x00, 0x00});  // mov edx, 0x20
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, va_copy_struct);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x70, 0x20u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SYSV_X86_64, 6u, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_COPY_STRUCT && r.measured_size == 0x20u);
  }
}

void test_swift_and_cxx_all_arches() {
  const uint64_t va_swift_retain = 0x600000ULL;
  const std::vector<HexFieldHelperEntry> helpers = {
      {va_swift_retain, HEX_HELPER_ARC_IDENTITY, 0u, 0u},
  };

  // --- Swift self=x20 on ARM64 / ARM64E ---
  {
    // Getter with swift_retain ARC passthrough: ldr x0, [x20, #0x18]; bl swift_retain; ret
    const uint64_t fva = 0x410000ULL;
    std::vector<uint8_t> code;
    push_u32(code, kArm64Paciasp);
    push_u32(code, arm64_ldr_x_uimm(0u, 20u, 0x18u));
    push_u32(code, arm64_b(fva + 8ULL, va_swift_retain, true));
    push_u32(code, kArm64Retaa);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_ARM64E, HEX_FIELD_CC_SWIFT, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.exclusive == 1u && r.via == HEX_VIA_SWIFT_SELF && r.measured_size == 8u);
    assert((r.flags & HEX_FIELD_RES_FLAG_ARC_PASSTHROUGH) != 0u);
    assert((r.flags & HEX_FIELD_RES_FLAG_PAC_PRESENT) != 0u);
  }
  {
    // Swift setter on ARM64: str x0, [x20, #0x18]; ret (arg0=x0, self=x20)
    const uint64_t fva = 0x410040ULL;
    std::vector<uint8_t> code;
    push_u32(code, arm64_str_x_uimm(0u, 20u, 0x18u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_SWIFT, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_SWIFT_SELF && r.measured_size == 8u);
  }
  {
    // Swift getter & setter on x86-64 (self = r13, value = rdi)
    // mov rax, [r13 + 0x18]; ret  -> 49 8B 45 18 C3
    std::vector<uint8_t> gcode;
    push_bytes(gcode, {0x49, 0x8B, 0x45, 0x18, 0xC3});
    HexFieldVerifyReq req{0x410100ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_SWIFT, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto gr = run_single(gcode, req);
    assert(gr.getter == 1u && gr.exclusive == 1u && gr.via == HEX_VIA_SWIFT_SELF && gr.measured_size == 8u);

    // mov [r13 + 0x18], rdi; ret  -> 49 89 7D 18 C3
    std::vector<uint8_t> scode;
    push_bytes(scode, {0x49, 0x89, 0x7D, 0x18, 0xC3});
    const auto sr = run_single(scode, req);
    assert(sr.setter == 1u && sr.from_argument == 1u && sr.via == HEX_VIA_SWIFT_SELF && sr.measured_size == 8u);
  }

  // --- C++ this on ARM64 / ARM64E / x86-64 SysV / x86-64 Win64 ---
  {
    // ARM64 C++ setter: str w1, [x0, #0x14]; ret
    std::vector<uint8_t> code;
    push_u32(code, arm64_str_w_uimm(1u, 0u, 0x14u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x420000ULL, 0u, 0u, 0x14, 4u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_CXX_THIS, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_CXX_THIS && r.measured_size == 4u);
  }
  {
    // ARM64E C++ getter: paciasp; ldr w0, [x0, #0x14]; retab
    std::vector<uint8_t> code;
    push_u32(code, kArm64Paciasp);
    push_u32(code, arm64_ldr_w_uimm(0u, 0u, 0x14u));
    push_u32(code, kArm64Retab);
    HexFieldVerifyReq req{0x420020ULL, 0u, 0u, 0x14, 4u, HEX_FIELD_ARCH_ARM64E, HEX_FIELD_CC_CXX_THIS, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.via == HEX_VIA_CXX_THIS && r.measured_size == 4u);
    assert((r.flags & HEX_FIELD_RES_FLAG_PAC_PRESENT) != 0u);
  }
  {
    // x86-64 SysV C++ setter: mov [rdi + 0x14], esi; ret
    std::vector<uint8_t> code;
    push_bytes(code, {0x89, 0x77, 0x14, 0xC3});
    HexFieldVerifyReq req{0x420040ULL, 0u, 0u, 0x14, 4u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_CXX_THIS, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.setter == 1u && r.from_argument == 1u && r.via == HEX_VIA_CXX_THIS && r.measured_size == 4u);
  }
  {
    // x86-64 Win64 C++ getter & setter: mov eax, [rcx + 0x14]; ret  /  mov [rcx + 0x14], edx; ret
    std::vector<uint8_t> gcode;
    push_bytes(gcode, {0x8B, 0x41, 0x14, 0xC3});
    HexFieldVerifyReq req{0x420060ULL, 0u, 0u, 0x14, 4u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_CXX_WIN64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto gr = run_single(gcode, req);
    assert(gr.getter == 1u && gr.via == HEX_VIA_CXX_THIS && gr.measured_size == 4u);

    std::vector<uint8_t> scode;
    push_bytes(scode, {0x89, 0x51, 0x14, 0xC3});
    const auto sr = run_single(scode, req);
    assert(sr.setter == 1u && sr.from_argument == 1u && sr.via == HEX_VIA_CXX_THIS && sr.measured_size == 4u);
  }
}

void test_batch_mixed_arches() {
  std::vector<uint8_t> buf;
  // Fn 0 (ARM64 getter @ off 0)
  const uint32_t off0 = static_cast<uint32_t>(buf.size());
  push_u32(buf, arm64_ldr_w_uimm(0u, 0u, 0x10u));
  push_u32(buf, kArm64Ret);
  const uint32_t len0 = static_cast<uint32_t>(buf.size()) - off0;

  // Fn 1 (x86-64 SysV C++ setter @ off 8)
  const uint32_t off1 = static_cast<uint32_t>(buf.size());
  push_bytes(buf, {0x48, 0x89, 0x77, 0x28, 0xC3});
  const uint32_t len1 = static_cast<uint32_t>(buf.size()) - off1;

  HexFieldVerifyReq reqs[2] = {};
  reqs[0] = {0x1000ULL, off0, len0, 0x10, 4u, HEX_FIELD_ARCH_ARM64, HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_GETTER, 0u, 0u};
  reqs[1] = {0x2000ULL, off1, len1, 0x28, 8u, HEX_FIELD_ARCH_X86_64, HEX_FIELD_CC_CXX_THIS, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_SETTER, 0u, 0u};

  HexFieldVerifyRes out[2] = {};
  const uint32_t n = hex_verify_field_access_batch(
      buf.data(), static_cast<uint32_t>(buf.size()),
      reqs, 2u, nullptr, 0u, nullptr, 0u, out, 2u);
  assert(n == 2u);
  assert(out[0].getter == 1u && out[0].via == HEX_VIA_DIRECT && out[0].measured_size == 4u);
  assert(out[1].setter == 1u && out[1].from_argument == 1u && out[1].via == HEX_VIA_CXX_THIS && out[1].measured_size == 8u);
}

}  // namespace

void test_l10_wave2_regressions() {
  // [H-1] x86-64 SIB index multiply must not trigger signed integer overflow UB
  {
    // mov rax, 0x4000000000000000; mov rax, [rdi + rax*4]; ret
    // 0x4000000000000000ULL * 4ULL wraps cleanly to 0 in 64-bit unsigned arithmetic.
    std::vector<uint8_t> code;
    push_bytes(code, {
        0x48, 0xB8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40,
        0x48, 0x8B, 0x04, 0x87,
        0xC3,
    });
    HexFieldVerifyReq req{0x300000ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u && r.setter == 0u && r.other_offsets == 1u);
    assert(r.completeness == HEX_COMPLETENESS_EXACT);
  }

  // [H-2] ARM64 PRFM / PRFUM must be skipped as NOP (must not false-positive as LDR or clobber x0)
  {
    // prfm pldl1keep, [x0, #0x20]; ret  -> must NOT be a getter
    std::vector<uint8_t> code;
    push_u32(code, 0xF9801000u);  // prfm pldl1keep, [x0, #0x20]
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x300100ULL, 0u, 0u, 0x20, 8u, HEX_FIELD_ARCH_ARM64,
                          HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u && r.setter == 0u && r.other_offsets == 0u && r.via == HEX_VIA_NONE);
  }
  {
    // prfm pldl1keep, [x0, #0x40] followed by real ldr x0, [x0, #0x20]; ret
    // PRFM must neither clobber x0 (self) nor count as other_offsets.
    std::vector<uint8_t> code;
    push_u32(code, 0xF9802000u);  // prfm pldl1keep, [x0, #0x40]
    push_u32(code, arm64_ldr_x_uimm(0u, 0u, 0x20u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x300140ULL, 0u, 0u, 0x20, 8u, HEX_FIELD_ARCH_ARM64,
                          HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.exclusive == 1u && r.other_offsets == 0u && r.via == HEX_VIA_DIRECT);
  }

  // [H-3] ARM64 ADD (shifted register) LSR/ASR and ADD (extended register) option
  {
    // movz x9, #0x80; add x8, x0, x9, lsr #2 (=> self + 0x20); ldr x0, [x8, #0]; ret
    std::vector<uint8_t> code;
    push_u32(code, arm64_movz_x(9u, 0x80u));
    push_u32(code, 0x8B490808u);  // add x8, x0, x9, lsr #2
    push_u32(code, arm64_ldr_x_uimm(0u, 8u, 0u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req20{0x300200ULL, 0u, 0u, 0x20, 8u, HEX_FIELD_ARCH_ARM64,
                            HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r20 = run_single(code, req20);
    assert(r20.getter == 1u && r20.exclusive == 1u && r20.via == HEX_VIA_DIRECT);

    // Must NOT match 0x200 (old buggy LSL #2 calculation)
    HexFieldVerifyReq req200 = req20;
    req200.target_offset = 0x200;
    const auto r200 = run_single(code, req200);
    assert(r200.getter == 0u);
  }
  {
    // ADD (extended register) UXTB: movz x9, #0x120; add x8, x0, w9, uxtb #0 (=> self + 0x20); ldr x0, [x8]; ret
    // 0x8B290008: sf=1, op=0, S=0, 01011, opt=00, 1, rm=9, option=000(UXTB), imm3=0, rn=0, rd=8
    std::vector<uint8_t> code;
    push_u32(code, arm64_movz_x(9u, 0x0120u));
    push_u32(code, 0x8B290008u);
    push_u32(code, arm64_ldr_x_uimm(0u, 8u, 0u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x300240ULL, 0u, 0u, 0x20, 8u, HEX_FIELD_ARCH_ARM64,
                          HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.exclusive == 1u);
  }

  // [M-1] x86-64 SUB (0x29/0x2B), ADD mem (0x03), 0x83 /4 (AND), 0xFF /0 (INC) must clobber dst reg
  {
    // mov rax, [rdi + 0x18]; sub rax, rdx; ret  -> NOT a pure getter
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8B, 0x47, 0x18, 0x48, 0x29, 0xD0, 0xC3});
    HexFieldVerifyReq req{0x300300ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u);
  }
  {
    // mov rax, [rdi + 0x18]; and rax, 0x7 (48 83 E0 07); ret -> NOT a pure getter
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8B, 0x47, 0x18, 0x48, 0x83, 0xE0, 0x07, 0xC3});
    HexFieldVerifyReq req{0x300320ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u);
  }
  {
    // mov rax, [rdi + 0x18]; inc rax (48 FF C0); ret -> NOT a pure getter
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8B, 0x47, 0x18, 0x48, 0xFF, 0xC0, 0xC3});
    HexFieldVerifyReq req{0x300340ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u);
  }
  {
    // mov rax, [rdi + 0x18]; add rax, [rsi] (48 03 06); ret -> NOT a pure getter
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8B, 0x47, 0x18, 0x48, 0x03, 0x06, 0xC3});
    HexFieldVerifyReq req{0x300360ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u);
  }

  // [M-2] x86-64 MOV r32, imm32 zero-extension & MOV r8, imm8 (B0..B7) partial-reg clobber
  {
    // mov edx, 0x80000010; jmp objc_getProperty  -> offset must be +0x80000010 (zero-extended, NOT negative)
    const uint64_t fva = 0x300400ULL;
    const uint64_t stub_va = 0x500000ULL;
    const std::vector<HexFieldHelperEntry> helpers = {
        {stub_va, HEX_HELPER_OBJC_GET_PROPERTY, 0u, 0u},
    };
    std::vector<uint8_t> code;
    push_bytes(code, {0xBA, 0x10, 0x00, 0x00, 0x80});  // mov edx, 0x80000010
    push_x86_rel32_call_or_jmp(code, 0xE9u, fva, stub_va);
    HexFieldVerifyReq req{fva, 0u, 0u, 0x80000010LL, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req, helpers);
    assert(r.getter == 1u && r.via == HEX_VIA_GET_PROPERTY);
  }
  {
    // mov rax, [rdi + 0x18]; mov ah, 1 (B4 01); ret -> ah clobbers rax (NOT rsp), so getter == 0
    std::vector<uint8_t> code;
    push_bytes(code, {0x48, 0x8B, 0x47, 0x18, 0xB4, 0x01, 0xC3});
    HexFieldVerifyReq req{0x300440ULL, 0u, 0u, 0x18, 8u, HEX_FIELD_ARCH_X86_64,
                          HEX_FIELD_CC_SYSV_X86_64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u);
  }

  // [L-1] sign_extend exercised safely via extreme negative ARM64 B26 / LDUR displacements
  {
    // ldur x0, [x0, #-8]; ret  -> negative 9-bit sign_extend, no UB
    std::vector<uint8_t> code;
    push_u32(code, 0xF85F8000u);  // ldur x0, [x0, #-8]
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x300500ULL, 0u, 0u, -8, 8u, HEX_FIELD_ARCH_ARM64,
                          HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 1u && r.exclusive == 1u && r.measured_size == 8u);
  }

  // [L-2] ARM64 32-bit MOV Wd, Wm (sf == 0) must NOT propagate kSelfPlusOff
  {
    // mov w8, w0 (0x2A0003E8); ldr x0, [x8, #0x20]; ret -> w8 truncated self, must NOT be getter
    std::vector<uint8_t> code;
    push_u32(code, 0x2A0003E8u);  // mov w8, w0 (orr w8, wzr, w0)
    push_u32(code, arm64_ldr_x_uimm(0u, 8u, 0x20u));
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x300600ULL, 0u, 0u, 0x20, 8u, HEX_FIELD_ARCH_ARM64,
                          HEX_FIELD_CC_DARWIN_ARM64, HEX_FIELD_REG_DEFAULT, HEX_FIELD_MODE_ANY, 0u, 0u};
    const auto r = run_single(code, req);
    assert(r.getter == 0u && r.setter == 0u && r.via == HEX_VIA_NONE);
  }
}

// ARM64 audit B2-001..004, B2-008. Encodings checked with llvm-mc +mte.
static void test_arm64_effective_addresses() {
  auto verify = [](int64_t target, std::initializer_list<uint32_t> words,
                   uint8_t self = HEX_FIELD_REG_DEFAULT) {
    std::vector<uint8_t> code;
    for (auto w : words) push_u32(code, w);
    push_u32(code, kArm64Ret);
    HexFieldVerifyReq req{0x400000, 0, 0, target, 8, HEX_FIELD_ARCH_ARM64,
                          HEX_FIELD_CC_DARWIN_ARM64, self, HEX_FIELD_MODE_ANY, 0, 0};
    return run_single(code, req);
  };
  const uint32_t mov_self = arm64_mov_x_reg(8, 0), load = arm64_ldr_x_uimm(0, 8, 0);
  assert(verify(-8, {0x12800001, 0xf861d800}).getter);
  assert(!verify(-8, {0x12800001, 0xf8615800}).getter);  // UXTW
  // Check the complete option/S field and each bit of the input against
  // ExtendReg. Each output bit is a copy of one input bit or zero.
  for (unsigned opt = 0; opt < 8; ++opt) {
    for (unsigned s = 0; s <= 1; ++s) {
      for (unsigned bit = 0; bit < 64; ++bit) {
        const uint64_t raw = uint64_t{1} << bit;
        uint64_t extended = raw;
        if (opt == 2) extended = uint32_t(raw);
        if (opt == 6) extended = int32_t(raw);
        const uint32_t mov = arm64_movz_x(1, 1u << (bit % 16), bit / 16);
        const uint32_t ldr = 0xf8610800 | (opt << 13) | (s << 12);
        const int64_t target = int64_t(extended * (s ? 8 : 1));
        const auto result = verify(target, {mov, ldr});
        assert(bool(result.getter) == bool(opt & 2));
      }
    }
  }
  assert(!verify(16, {0x11004008, load}).getter);  // add w8,w0,#16
  assert(!verify(-16, {0x51004008, load}).getter);
  assert(verify(16, {0x91004008, load}).getter);
  assert(verify(0, {0x12800001, 0x11000421, 0xf8616800}).getter); // W wrap
  assert(verify(0xffffffff, {0x52800001, 0x51000421, 0xf8616800}).getter);
  assert(verify(0, {mov_self, 0xa8c20500}).getter); // ldp x0,x1,[x8],#32
  assert(!verify(32, {mov_self, 0xa8c20500}).getter);
  assert(verify(32, {mov_self, 0xa8c20500, load}).getter);
  assert(verify(16, {mov_self, 0xf8410d00}).getter); // ldr x0,[x8,#16]!
  assert(verify(16, {mov_self, 0xf8410d00, load}).getter);
  assert(verify(0, {mov_self, 0xf8010502}).from_argument); // str x2,[x8],#16
  assert(verify(16, {mov_self, 0xf8010502, load}).getter);
  assert(verify(32, {mov_self, 0xa9820d02, load}).getter);
  assert(verify(8, {arm64_ldr_x_uimm(0, 2, 8)}, 2).getter);
  assert(!verify(8, {arm64_ldr_x_uimm(0, 2, 8)}).getter);
  const auto tag = verify(16, {0x69008c02}); // stgp x2,x3,[x0,#16]
  assert(tag.setter && tag.from_argument && tag.measured_size == 8);
  assert(verify(24, {0x69008c02}).setter);
  assert(!verify(4, {0x69008c02}).setter);
}

int main() {
  test_arm64_effective_addresses();
  test_abi_and_boundaries();
  test_direct_all_arches();
  test_indexed_ivar_all_arches();
  test_property_helpers_all_arches();
  test_swift_and_cxx_all_arches();
  test_batch_mixed_arches();
  test_l10_wave2_regressions();
  std::printf("[PASS] test_field_access_verifier_native: all suites passed\n");
  return 0;
}
