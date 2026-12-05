#include <cassert>
#include <cstdint>
#include <cstdio>
#include <initializer_list>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"
#include "engine_runtime.hpp"

namespace {
using namespace hex::decompiler::ir;

constexpr uint32_t kRet = 0xD65F03C0u;

// Encode LSE LDADD*/LDCLR*/LDEOR*/LDSET*/LDSMAX*/LDSMIN*/LDUMAX*/LDUMIN*/SWP*
// [31:30]=size (0=8,1=16,2=32,3=64), [23]=A, [22]=R, [20:16]=Rs, [15]=o3, [14:12]=opc, [9:5]=Rn, [4:0]=Rt
constexpr uint32_t enc_lse_rmw(uint32_t size, bool acq, bool rel, uint32_t rs,
                               bool o3, uint32_t opc, uint32_t rn, uint32_t rt) {
  return 0x38200000u | ((size & 3u) << 30u) | (acq ? (1u << 23u) : 0u) |
         (rel ? (1u << 22u) : 0u) | ((rs & 31u) << 16u) |
         (o3 ? (1u << 15u) : 0u) | ((opc & 7u) << 12u) |
         ((rn & 31u) << 5u) | (rt & 31u);
}

// Encode LSE CAS/CASA/CASL/CASAL
// [31:30]=size (0=8,1=16,2=32,3=64), [22]=L(acq), [20:16]=Rs(cmp), [15]=o0(rel), [9:5]=Rn, [4:0]=Rt(new)
constexpr uint32_t enc_lse_cas(uint32_t size, bool acq, bool rel,
                               uint32_t rs, uint32_t rn, uint32_t rt) {
  return 0x08A07C00u | ((size & 3u) << 30u) | (acq ? (1u << 22u) : 0u) |
         ((rs & 31u) << 16u) | (rel ? (1u << 15u) : 0u) |
         ((rn & 31u) << 5u) | (rt & 31u);
}

alignas(16) unsigned char g_emit[1024 * 1024];
alignas(16) unsigned char g_scratch[1536 * 1024];

std::string decompile_ok(std::initializer_list<uint32_t> words) {
  hex::Arena emit, scratch;
  emit.init_fixed(g_emit, sizeof(g_emit));
  scratch.init_fixed(g_scratch, sizeof(g_scratch));
  IrV2Inputs in{};
  in.words = words.begin();
  in.word_count = static_cast<uint32_t>(words.size());
  in.base_addr = 0x1000u;
  IrV2Result res{};
  const HexStatus st = decompile_arm64_ir_v2(emit, scratch, in, &res);
  if (st != HEX_OK || !res.validate.ok || res.validate.unhandled_op_count != 0u) {
    std::fprintf(stderr, "decompile failed: st=%d stage=%d unhandled=%u\n%.*s\n",
                 static_cast<int>(st), static_cast<int>(res.failed_stage),
                 res.validate.unhandled_op_count,
                 static_cast<int>(res.text_len), res.text ? res.text : "");
  }
  assert(st == HEX_OK);
  assert(res.validate.ok);
  assert(res.validate.unhandled_op_count == 0u);
  assert(res.text != nullptr && res.text_len > 0u);
  const std::string out(res.text, res.text_len);
  assert(out.find("__hex_pac_op") == std::string::npos);
  return out;
}

bool has(const std::string& s, const char* sub) {
  return s.find(sub) != std::string::npos;
}
}  // namespace

int main() {
  assert(hex_engine_init() == HEX_OK);

  // 1. LDADD* across 8/16/32/64-bit widths and all 4 memory orderings
  {
    const std::string c8 = decompile_ok({enc_lse_rmw(0, false, false, 2, false, 0, 1, 0), kRet});
    assert(has(c8, "__atomic_fetch_add") && has(c8, "uint8_t*") && has(c8, "__ATOMIC_RELAXED"));

    const std::string c16 = decompile_ok({enc_lse_rmw(1, true, false, 2, false, 0, 1, 0), kRet});
    assert(has(c16, "__atomic_fetch_add") && has(c16, "uint16_t*") && has(c16, "__ATOMIC_ACQUIRE"));

    const std::string c32 = decompile_ok({enc_lse_rmw(2, false, true, 2, false, 0, 1, 0), kRet});
    assert(has(c32, "__atomic_fetch_add") && has(c32, "uint32_t*") && has(c32, "__ATOMIC_RELEASE"));

    const std::string c64 = decompile_ok({enc_lse_rmw(3, true, true, 2, false, 0, 1, 0), kRet});
    assert(has(c64, "__atomic_fetch_add") && has(c64, "uint64_t*") && has(c64, "__ATOMIC_ACQ_REL"));
  }

  // 2. LDCLR (bitwise clear -> __atomic_fetch_and with ~val), LDEOR, LDSET, SWP
  {
    const std::string clr = decompile_ok({enc_lse_rmw(3, true, true, 2, false, 1, 1, 0), kRet});
    assert(has(clr, "__atomic_fetch_and") && has(clr, "~") && has(clr, "__ATOMIC_ACQ_REL"));

    const std::string eor = decompile_ok({enc_lse_rmw(2, false, false, 2, false, 2, 1, 0), kRet});
    assert(has(eor, "__atomic_fetch_xor") && has(eor, "__ATOMIC_RELAXED"));

    const std::string set = decompile_ok({enc_lse_rmw(3, true, false, 2, false, 3, 1, 0), kRet});
    assert(has(set, "__atomic_fetch_or") && has(set, "__ATOMIC_ACQUIRE"));

    const std::string swp = decompile_ok({enc_lse_rmw(2, false, true, 2, true, 0, 1, 0), kRet});
    assert(has(swp, "__atomic_exchange_n") && has(swp, "uint32_t*") && has(swp, "__ATOMIC_RELEASE"));
  }

  // 3. STADD (LDADD with Rt = XZR = 31): must NOT be dropped even though result is unused
  {
    const std::string stadd = decompile_ok({enc_lse_rmw(3, false, false, 2, false, 0, 1, 31), kRet});
    assert(has(stadd, "__atomic_fetch_add") && has(stadd, "__ATOMIC_RELAXED"));
  }

  // 4. CAS / CASA / CASL / CASAL across widths and orderings
  {
    const std::string cas8 = decompile_ok({enc_lse_cas(0, false, false, 0, 1, 2), kRet});
    assert(has(cas8, "__atomic_compare_exchange_n") && has(cas8, "uint8_t*") &&
           has(cas8, "__ATOMIC_RELAXED"));

    const std::string casa16 = decompile_ok({enc_lse_cas(1, true, false, 0, 1, 2), kRet});
    assert(has(casa16, "__atomic_compare_exchange_n") && has(casa16, "uint16_t*") &&
           has(casa16, "__ATOMIC_ACQUIRE"));

    const std::string casl32 = decompile_ok({enc_lse_cas(2, false, true, 0, 1, 2), kRet});
    assert(has(casl32, "__atomic_compare_exchange_n") && has(casl32, "uint32_t*") &&
           has(casl32, "__ATOMIC_RELEASE") && has(casl32, "__ATOMIC_RELAXED"));

    const std::string casal64 = decompile_ok({enc_lse_cas(3, true, true, 0, 1, 2), kRet});
    assert(has(casal64, "__atomic_compare_exchange_n") && has(casal64, "uint64_t*") &&
           has(casal64, "__ATOMIC_ACQ_REL") && has(casal64, "__ATOMIC_ACQUIRE"));

    // Unused CAS result (casal xzr-not-used: x3, x2, [x1], return xzr/void) must still emit
    const std::string cas_unused = decompile_ok({enc_lse_cas(3, false, true, 3, 1, 2), kRet});
    assert(has(cas_unused, "__atomic_compare_exchange_n"));
  }

  // 5. LDSMAX / LDSMIN / LDUMAX / LDUMIN (CAS loop with signed/unsigned comparison)
  {
    const std::string smax = decompile_ok({enc_lse_rmw(2, true, true, 2, false, 4, 1, 0), kRet});
    assert(has(smax, "__atomic_load_n") && has(smax, "__atomic_compare_exchange_n") &&
           has(smax, "int32_t") && has(smax, "__ATOMIC_ACQ_REL"));

    const std::string smin = decompile_ok({enc_lse_rmw(3, true, false, 2, false, 5, 1, 0), kRet});
    assert(has(smin, "__atomic_load_n") && has(smin, "__atomic_compare_exchange_n") &&
           has(smin, "int64_t") && has(smin, "__ATOMIC_ACQUIRE"));

    const std::string umax = decompile_ok({enc_lse_rmw(2, false, true, 2, false, 6, 1, 0), kRet});
    assert(has(umax, "__atomic_load_n") && has(umax, "__atomic_compare_exchange_n") &&
           has(umax, "__ATOMIC_RELEASE"));

    const std::string umin = decompile_ok({enc_lse_rmw(3, false, false, 2, false, 7, 1, 0), kRet});
    assert(has(umin, "__atomic_load_n") && has(umin, "__atomic_compare_exchange_n") &&
           has(umin, "__ATOMIC_RELAXED"));
  }

  // 6. Stack-address atomic (sp escape check via ir_op_is_atomic)
  {
    // sub sp, sp, #16; add x1, sp, #8; ldadd x2, x0, [x1]; add sp, sp, #16; ret
    const std::string sp_at = decompile_ok({
        0xD10043FFu,  // sub sp, sp, #16
        0x910023E1u,  // add x1, sp, #8
        enc_lse_rmw(3, false, false, 2, false, 0, 1, 0),
        0x910043FFu,  // add sp, sp, #16
        kRet,
    });
    assert(has(sp_at, "__atomic_fetch_add") && has(sp_at, "stack_frame"));
  }

  std::puts("[PASS] test_arm64_lse_atomics_native");
  return 0;
}
