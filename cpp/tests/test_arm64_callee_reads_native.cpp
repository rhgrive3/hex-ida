// REG-CALLEE-READS: register and stack arguments that a direct callee provably
// never reads, and the unknown-argument gaps this closes in Recompile C.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

#include "decompiler/ir/arm64_callee_reads.hpp"
#include "decompiler/known_call_sigs_table.hpp"
#include "decompiler/user_context.hpp"
#include "engine_runtime.hpp"

using namespace hex::decompiler::ir;

extern "C" uint32_t hex_engine_decompile_get_loss_flags(void);

static int g_failures = 0;
#define CHECK(cond) \
  do { \
    if (!(cond)) { \
      std::fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
      ++g_failures; \
    } \
  } while (0)

static constexpr uint64_t kVa = 0x100000ULL;
static uint32_t bl(uint32_t at, uint32_t to) { return 0x94000000u | ((to - at) & 0x3FFFFFFu); }
static uint32_t b(uint32_t at, uint32_t to) { return 0x14000000u | ((to - at) & 0x3FFFFFFu); }

static Arm64CalleeReads prove(const std::vector<uint32_t>& code, uint32_t at = 0u, uint32_t* missing = nullptr) {
  const size_t bytes = 16u << 20;
  auto buf = std::make_unique<uint8_t[]>(bytes);
  hex::Arena arena;
  arena.init_fixed(buf.get(), bytes);
  const Arm64CodeRegion region{kVa, code.data(), static_cast<uint32_t>(code.size())};
  const uint64_t target = kVa + 4ULL * at;
  Arm64CalleeReads out{};
  uint64_t need[4]{};
  uint32_t n = 0u;
  CHECK(analyze_arm64_callee_reads(arena, &region, 1u, &target, 1u, &out, need, 4u, &n) == HEX_OK);
  if (missing) *missing = n;
  return out;
}
static bool nothing_proven(const Arm64CalleeReads& r) { return r.reads == ~0ULL && r.stack; }

static void test_register_reads() {
  // PR #10194 DEC-R9-001. XPACI/D, PACIA/AUTIA X0,X2, PACIZA.
  for (uint32_t w : {0xDAC143E0u, 0xDAC147E0u, 0xDAC10040u, 0xDAC11040u, 0xDAC123E0u}) {
    const auto pac = prove({w, 0xD65F03C0u});
    CHECK(!pac.never_reads_gp(0u) && pac.never_reads_gp(1u));
  }
  CHECK(!prove({0xDAC10020u, 0xD65F03C0u}).never_reads_gp(1u)); // PACIA X0,X1
  CHECK(!prove({0x9AC13040u, 0xD65F03C0u}).never_reads_gp(1u)); // PACGA X0,X2,X1
  // DEC-R9-001: PACGA X2,X3,X4 writes X2 without consuming the old value.
  const auto ga = prove({0x9AC43062u, 0xD65F03C0u});
  CHECK(ga.never_reads_gp(2u) && !ga.never_reads_gp(3u) && !ga.never_reads_gp(4u));
  CHECK(!prove({0x9AC43042u, 0xD65F03C0u}).never_reads_gp(2u)); // Rd aliases Rn
  // add x0,x0,x2; ret
  Arm64CalleeReads r = prove({0x8B020000u, 0xD65F03C0u});
  CHECK(!r.never_reads_gp(0u) && r.never_reads_gp(1u) && !r.never_reads_gp(2u) && r.never_reads_gp(8u));
  CHECK(r.never_reads_vec_args() && !r.stack);
  // mov x1,#1; add x0,x0,x1; ret: X1 is defined first.
  r = prove({0xD2800021u, 0x8B010000u, 0xD65F03C0u});
  CHECK(r.never_reads_gp(1u));
  // cbz x0,+8; mov x1,#1; add x0,x0,x1; ret: one path keeps the entry X1.
  r = prove({0xB4000040u, 0xD2800021u, 0x8B010000u, 0xD65F03C0u});
  CHECK(!r.never_reads_gp(1u));
  // movk x1,#1; ret keeps 48 bits of X1; ins v3.s[0],w4 keeps 96 bits of V3.
  CHECK(!prove({0xF2800021u, 0xD65F03C0u}).never_reads_gp(1u));
  r = prove({0x4E041C83u, 0xD65F03C0u});
  CHECK(!r.never_reads_gp(4u) && !r.never_reads_vec_args());
  // sqdmulh v0.8h,v0.8h,v1.h[1]: bit 20 is part of the index, not of Vm.
  CHECK(((prove({0x4F51C000u, 0xD65F03C0u}).reads >> 33u) & 1u) != 0u);
  // orr/bic v0.4s,#1 modify V0. movi and mvni define it.
  CHECK(!prove({0x4F001420u, 0xD65F03C0u}).never_reads_vec_args());
  CHECK(!prove({0x6F001420u, 0xD65F03C0u}).never_reads_vec_args());
  CHECK(prove({0x4F000420u, 0xD65F03C0u}).never_reads_vec_args());
  CHECK(prove({0x6F000420u, 0xD65F03C0u}).never_reads_vec_args());
  // str x8,[x0]; ret
  CHECK(!prove({0xF9000008u, 0xD65F03C0u}).never_reads_gp(8u));
}

static void test_stack_reads() {
  CHECK(prove({0xF94003E0u, 0xD65F03C0u}).stack);                            // ldr x0,[sp]
  CHECK(!prove({0xF81F0FE0u, 0xF84107E0u, 0xD65F03C0u}).stack);              // str x0,[sp,#-16]!; ldr x0,[sp],#16
  // sub sp,sp,#16; ldr x0,[sp,#8] / [sp,#16]; add sp,sp,#16; ret
  CHECK(!prove({0xD10043FFu, 0xF94007E0u, 0x910043FFu, 0xD65F03C0u}).stack);
  CHECK(prove({0xD10043FFu, 0xF9400BE0u, 0x910043FFu, 0xD65F03C0u}).stack);
  // stp x29,x30,[sp,#-16]!; mov x29,sp; ldr x0,[x29,#16]; ldp x29,x30,[sp],#16; ret
  CHECK(prove({0xA9BF7BFDu, 0x910003FDu, 0xF9400BA0u, 0xA8C17BFDu, 0xD65F03C0u}).stack);
  CHECK(!prove({0xA9BF7BFDu, 0x910003FDu, 0xF94007A0u, 0xA8C17BFDu, 0xD65F03C0u}).stack);
  // add x8,sp,#0; ldr x0,[x8]: through a copied base. va_start does the same.
  CHECK(prove({0x910003E8u, 0xF9400100u, 0xD65F03C0u}).stack);
  // stp x29,x30,[sp,#-16]!; mov x29,sp; movi v29.16b,#1; ldr x0,[x29,#16]; ldp; ret:
  // a write of V29 does not change the frame address in X29.
  CHECK(prove({0xA9BF7BFDu, 0x910003FDu, 0x4F00E43Du, 0xF9400BA0u, 0xA8C17BFDu, 0xD65F03C0u}).stack);
  // REG-CALLEE-READS-STORED-FRAME: stp x29,x30,[sp,#-32]!; add x29,sp,#32;
  // str x29,[sp,#16]; ldr x9,[sp,#16]; ldr x0,[x9]; ldp x29,x30,[sp],#32; ret.
  // X9 is the entry SP again.
  CHECK(prove({0xA9BE7BFDu, 0x910083FDu, 0xF9000BFDu, 0xF9400BE9u, 0xF9400120u, 0xA8C27BFDu, 0xD65F03C0u}).stack);
  // add x29,sp,#16 and ldr x0,[x9,#16] reach the same address.
  CHECK(prove({0xA9BE7BFDu, 0x910043FDu, 0xF9000BFDu, 0xF9400BE9u, 0xF9400920u, 0xA8C27BFDu, 0xD65F03C0u}).stack);
  // stp x29,x30,[sp,#-16]!; mov x29,sp; cbz x0,+12; ldp x29,x30,[sp],#16; ret;
  // bl g; and the next function: stp x29,x30,[sp,#-16]!; ldp; ret. g: brk #0.
  CHECK(!prove({0xA9BF7BFDu, 0x910003FDu, 0xB4000060u, 0xA8C17BFDu, 0xD65F03C0u, bl(5u, 9u), 0xA9BF7BFDu,
                0xA8C17BFDu, 0xD65F03C0u, 0xD4200000u}).stack);
  // The first form through stlr x29,[x0]; ldr x9,[x0].
  CHECK(prove({0xA9BE7BFDu, 0x910083FDu, 0xC89FFC1Du, 0xF9400009u, 0xF9400120u, 0xA8C27BFDu, 0xD65F03C0u}).stack);
  // sub sp,sp,#32; add x8,sp,#16; str x8,[sp,#8]; ldr x9,[sp,#8]; ldr x0,[x9];
  // add sp,sp,#32; ret stores the address of a local object.
  CHECK(!prove({0xD10083FFu, 0x910043E8u, 0xF90007E8u, 0xF94007E9u, 0xF9400120u, 0x910083FFu, 0xD65F03C0u}).stack);
  // ldr x0,[sp,x1,lsl #3]
  CHECK(prove({0xF8617BE0u, 0xD65F03C0u}).stack);
}

static void test_interprocedural() {
  // f: stp x29,x30,[sp,#-16]!; bl g; ldp x29,x30,[sp],#16; ret    g: mov x0,x3; ret
  std::vector<uint32_t> code = {0xA9BF7BFDu, bl(1u, 4u), 0xA8C17BFDu, 0xD65F03C0u, 0xAA0303E0u, 0xD65F03C0u};
  Arm64CalleeReads r = prove(code);
  CHECK(r.never_reads_gp(0u) && r.never_reads_gp(1u) && !r.never_reads_gp(3u) && !r.stack);
  // A recursive callee converges: g calls itself.
  code = {0xB40000A0u, 0xA9BF7BFDu, bl(2u, 0u), 0xAA0203E0u, 0xA8C17BFDu, 0xD65F03C0u};  // cbz x0,+20
  r = prove(code);
  CHECK(!r.never_reads_gp(2u) && r.never_reads_gp(1u));
  // An indirect call and an import stub can read every argument.
  r = prove({0xA9BF7BFDu, 0xD63F0120u, 0xA8C17BFDu, 0xD65F03C0u});  // blr x9
  CHECK(nothing_proven(r));
  r = prove({0x90000010u, 0xF9400210u, 0xD61F0200u});               // adrp/ldr/br x16
  CHECK(!r.never_reads_gp(0u) && !r.never_reads_gp(8u) && !r.never_reads_vec_args() && r.stack);
  // helper: ldr x0,[sp,x1]; ret with X1 = 16 reads above the frame of f.
  CHECK(prove({0xA9BF7BFDu, 0xD2800201u, bl(2u, 5u), 0xA8C17BFDu, 0xD65F03C0u, 0xF8616BE0u, 0xD65F03C0u}).stack);
  // mov x9,sp; bl helper; helper: ldr x0,[x9,#16]; ret
  CHECK(prove({0xA9BF7BFDu, 0x910003E9u, bl(2u, 5u), 0xA8C17BFDu, 0xD65F03C0u, 0xF9400920u, 0xD65F03C0u}).stack);
  // stp x19,x30,[sp,#-16]!; bl h; mov x0,x1; ldp x19,x30,[sp],#16; ret
  // h: cbz x0,+12; mov x1,#1; ret; mov x19,#2; ret. X1 survives the second return.
  CHECK(!prove({0xA9BF7BF3u, bl(1u, 5u), 0xAA0103E0u, 0xA8C17BF3u, 0xD65F03C0u, 0xB4000060u, 0xD2800021u,
                0xD65F03C0u, 0xD2800053u, 0xD65F03C0u}).never_reads_gp(1u));
  // mov x1,#0; br x9 (and braa x9,x10) read X9 from the caller: an outlined
  // fragment, so nothing is concluded about X1.
  CHECK(!prove({0xD2800001u, 0xD61F0120u}).never_reads_gp(1u));
  CHECK(!prove({0xD2800001u, 0xD71F092Au}).never_reads_gp(1u));
  // A tail branch passes our own stack arguments on.
  CHECK(prove({b(0u, 1u), 0xF94003E0u, 0xD65F03C0u}).stack);
}

static void test_nonstandard_callees() {
  CHECK(nothing_proven(prove({0xAA1303E0u, 0xD65F03C0u})));                 // mov x0,x19; ret
  CHECK(nothing_proven(prove({0xAA0003F3u, 0xD65F03C0u})));                 // mov x19,x0; ret
  CHECK(nothing_proven(prove({0xA9BF4FF4u, 0xD65F03C0u})));                 // stp x20,x19,[sp,#-16]!; ret
  // stp x20,x19,[sp,#-16]!; mov x19,x1; mov x0,x19; ldp x20,x19,[sp],#16; ret
  const Arm64CalleeReads r = prove({0xA9BF4FF4u, 0xAA0103F3u, 0xAA1303E0u, 0xA8C14FF4u, 0xD65F03C0u});
  CHECK(r.never_reads_gp(0u) && !r.never_reads_gp(1u) && !r.stack);
  // The same with X19 and X20 exchanged at the reload.
  CHECK(nothing_proven(prove({0xA9BF4FF4u, 0xAA0103F3u, 0xAA1303E0u, 0xA8C153F3u, 0xD65F03C0u})));
  // REG-CALLEE-READS-SLOT-REUSED: str x19,[sp,#-16]!; mov x19,#42; <store>;
  // ldr x19,[sp],#16; ret. A store to the slot is lost, one beside it is not.
  for (const uint32_t over : {0xF90003E0u, 0x390007E0u, 0xA90007E0u, 0xC89FFFE0u, 0x3D8003E0u, 0xF90003FFu})
    CHECK(nothing_proven(prove({0xF81F0FF3u, 0xD2800553u, over, 0xF84107F3u, 0xD65F03C0u})));
  CHECK(prove({0xF81F0FF3u, 0xD2800553u, 0xF90007E0u, 0xF84107F3u, 0xD65F03C0u}).never_reads_gp(1u));
  // The same spill and reload twice: the second spill stores the entry value.
  CHECK(prove({0xF81F0FF3u, 0xD2800553u, 0xF84107F3u, 0xF81F0FF3u, 0xD2800553u, 0xF84107F3u, 0xD65F03C0u})
            .never_reads_gp(1u));
  // REG-CALLEE-READS-TRAP: cbz w0,+8; ret; str w1,[x20]; brk #0 needs X20 on
  // its own path. So does the same read behind a call to `ret`, which returns.
  CHECK(nothing_proven(prove({0x34000040u, 0xD65F03C0u, 0xB9000281u, 0xD4200000u})));
  CHECK(nothing_proven(prove({0x34000040u, 0xD65F03C0u, bl(2u, 5u), 0xB9000281u, 0xD4200000u, 0xD65F03C0u})));
  // An outlined `ldr x0,[x29,#16]; ret` reads the stack arguments of its caller.
  CHECK(prove({0xA9BF7BFDu, 0x910003FDu, bl(2u, 5u), 0xA8C17BFDu, 0xD65F03C0u, 0xF9400BA0u, 0xD65F03C0u}).stack);
}

static void test_missing_and_limits() {
  uint32_t missing = 0u;
  CHECK(nothing_proven(prove({0xD503201Fu}, 0u, &missing)) && missing == 1u);  // runs off the map
  CHECK(nothing_proven(prove({0xD65F03C0u}, 9u, &missing)) && missing == 1u);
  CHECK(nothing_proven(prove({0x00FFFFFFu, 0xD65F03C0u})));                    // undecodable
  // A call graph larger than the node limit must not leave optimistic results.
  {
    std::vector<uint32_t> chain;
    for (uint32_t i = 0u; i < 2150u; ++i) {
      chain.push_back(0xA9BF7BFDu);
      chain.push_back(bl(4u * i + 1u, 4u * (i + 1u)));
      chain.push_back(0xA8C17BFDu);
      chain.push_back(0xD65F03C0u);
    }
    chain.insert(chain.end(), {0xAA0703E0u, 0xD65F03C0u});  // the last one reads X7
    CHECK(!prove(chain).never_reads_gp(7u));
  }
  // An unrelated sibling target keeps its proven contract when another target overflows kMaxNodes.
  {
    constexpr uint32_t kChainLen = 2150u;
    std::vector<uint32_t> code;
    for (uint32_t i = 0u; i < kChainLen; ++i) {
      code.push_back(0xA9BF7BFDu);
      code.push_back(bl(4u * i + 1u, 4u * (i + 1u)));
      code.push_back(0xA8C17BFDu);
      code.push_back(0xD65F03C0u);
    }
    const uint32_t sib_idx = static_cast<uint32_t>(code.size());
    code.push_back(0xD2800540u);  // mov x0, #42
    code.push_back(0xD65F03C0u);  // ret
    const uint64_t targets[] = {kVa + 4ULL * sib_idx, kVa};
    const auto mem = std::make_unique<uint8_t[]>(16u << 20);
    hex::Arena arena;
    arena.init_fixed(mem.get(), 16u << 20);
    const Arm64CodeRegion reg{kVa, code.data(), static_cast<uint32_t>(code.size())};
    Arm64CalleeReads out[2]{};
    CHECK(analyze_arm64_callee_reads(arena, &reg, 1u, targets, 2u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract && out[0].proven_gp_argc == 0u && out[0].proven_gp_returns_x0);
    CHECK(!out[1].proven_gp_contract);
  }
}

// The product path: engine exports, demand-driven mapping, Recompile C.
static void test_callee_reads_resolve_unknown_arguments() {
  // Corpus function 505: void f(p) { g(p->a); return h(p->a, <X1 left by g>, p->b); }
  //   stp x20,x19,[sp,#-32]!; stp x29,x30,[sp,#16]; add x29,sp,#16; mov x19,x0; ldr x0,[x0,#32]
  //   bl g; ldp x0,x2,[x19,#32]; ldp x29,x30,[sp,#16]; ldp x20,x19,[sp],#32; b h
  const std::vector<uint32_t> f = {0xA9BE4FF4u, 0xA9017BFDu, 0x910043FDu, 0xAA0003F3u, 0xF9401000u,
                                   bl(5u, 0x100u), 0xA9420A60u, 0xA9417BFDu, 0xA8C24FF4u, b(9u, 0x110u)};
  const uint32_t g[] = {0x91000400u, 0xD65F03C0u};             // add x0,x0,#1; ret
  const uint32_t ignores_x1[] = {0x8B020000u, 0xD65F03C0u};    // add x0,x0,x2; ret
  const uint32_t reads_x1[] = {0x8B010040u, 0xD65F03C0u};      // add x0,x2,x1; ret
  CHECK(hex_engine_init() == HEX_OK);
  const uint32_t count = static_cast<uint32_t>(f.size());
  auto run = [&](const uint32_t* h) {
    if (h) {
      uint64_t need[8]{};
      CHECK(hex_engine_callee_code_missing(f.data(), count, kVa, 0u, need, 8u) == 2u);
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(16u));
      CHECK(p != nullptr);
      std::memcpy(p, g, 8u);
      std::memcpy(p + 2, h, 8u);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, 2u) == HEX_OK);
      CHECK(hex_engine_callee_code_map(kVa + 0x440u, 0u, p + 2, 2u) == HEX_OK);
      CHECK(hex_engine_callee_code_missing(f.data(), count, kVa, 0u, need, 8u) == 0u);
    }
    return hex_engine_decompile_arm64(f.data(), count, kVa, "f", 1u, HEX_EMIT_FLAG_RECOMPILE_C);
  };
  hex_engine_scratch_reset();
  CHECK(run(nullptr) == HEX_ERR_UNSUPPORTED);
  CHECK(run(ignores_x1) == HEX_OK);
  const std::string text(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  CHECK(text.find("sub_100440(v") != std::string::npos);
  // Clearing, resetting and a callee that does read X1 restore the rejection.
  hex_engine_callee_code_clear();
  CHECK(run(nullptr) == HEX_ERR_UNSUPPORTED);
  CHECK(run(reads_x1) == HEX_ERR_UNSUPPORTED);
  hex_engine_scratch_reset();
  CHECK(run(ignores_x1) == HEX_OK);
  hex_engine_scratch_reset();
  CHECK(run(nullptr) == HEX_ERR_UNSUPPORTED);
}

// REG-CALLEE-FORWARDED-GP: MOV X0,#7; BL add(X0,X1) must pass the
// unchanged X1. Only the register inputs are established, not the C type.
static void test_forwarded_gp_inputs() {
  constexpr uint32_t ret = 0xD65F03C0u;
  constexpr uint32_t add = 0x8B010000u;
  const std::vector<uint32_t> caller = {0xA9BF7BFDu, 0xD28000E0u, bl(2u, 0x100u), 0xA8C17BFDu, ret};
  const std::vector<uint32_t> pair = {add, ret};
  CHECK(hex_engine_init() == HEX_OK);
  auto run = [](const std::vector<uint32_t>& words, const std::vector<uint32_t>& body, uint32_t flags) {
    hex_engine_scratch_reset();
    if (!body.empty()) {
      const uint32_t bytes = static_cast<uint32_t>(body.size() * sizeof(uint32_t));
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(bytes));
      CHECK(p != nullptr);
      std::memcpy(p, body.data(), bytes);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, static_cast<uint32_t>(body.size())) == HEX_OK);
    }
    CHECK(hex_engine_decompile_arm64(words.data(), static_cast<uint32_t>(words.size()), kVa, "f", 1u, flags) == HEX_OK);
    CHECK(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  for (const auto flags : {HEX_EMIT_FLAG_NONE, HEX_EMIT_FLAG_RECOMPILE_C}) {
    CHECK(run(caller, {}, flags).find("sub_100400(7)") != std::string::npos);
    CHECK(run(caller, pair, flags).find("sub_100400(7, a2)") != std::string::npos);
    // REG-CALLEE-UNREAD-FP (fixture 3124): D0 loaded from [X1]
    // overwrites the apparent FP argument before storing it to [X0].
    const std::vector<uint32_t> mixed = {
        0xA9BF7BFDu, 0xD28000E0u, 0xD2800121u, 0x1E6E1000u, bl(4u, 0x100u), 0xD2800260u, 0xA8C17BFDu, ret};
    const std::vector<uint32_t> copy = {0xFD400020u, 0xFD000000u, ret};
    CHECK(run(mixed, copy, flags).find("sub_100400(7, 9)") != std::string::npos);
    for (const auto& unproven : std::vector<std::vector<uint32_t>>{
             {},                                   // no callee map
             {copy[0], copy[1]},                   // missing RET
             {copy[1], copy[0], ret},              // stores the incoming D0
             {copy[0], copy[1], 0xF94003E0u, ret}}) { // reads [SP]
      CHECK(run(mixed, unproven, flags).find("7, 9, 1.0") != std::string::npos);
    }
    // X3 and later are outside the legacy inline operands. Exercise DCE
    // for every possible suffix ending in X2..X7, and for a plain B.
    std::vector<uint32_t> body = pair;
    std::string args = "a2";
    for (uint32_t r = 2u; r <= 7u; ++r) {
      body.insert(body.end() - 1, 0x8B000000u | (r << 16u));  // add x0,x0,xr
      args += ", a" + std::to_string(r + 1u);
      CHECK(run(caller, body, flags).find("sub_100400(7, " + args + ")") != std::string::npos);
      CHECK(run({b(0u, 0x100u)}, body, flags).find("sub_100400(a1, " + args + ")") != std::string::npos);
    }
    // BL opaque overwrites X1. An input read by add is not evidence
    // that its value survived from this caller's own entry.
    const std::vector<uint32_t> after_call = {
        0xA9BF7BFDu, bl(1u, 0x110u), 0xD28000E0u, bl(3u, 0x100u), 0xA8C17BFDu, ret};
    CHECK(run(after_call, pair, flags) == run(after_call, {}, flags));
  }
  // Only one path overwrites X1. This join must not become the entry a2.
  const std::vector<uint32_t> joined = {
      0xA9BF7BFDu, 0xB4000040u, bl(2u, 0x110u), 0xD28000E0u, bl(4u, 0x100u), 0xA8C17BFDu, ret};
  CHECK(run(joined, pair, HEX_EMIT_FLAG_NONE) == run(joined, {}, HEX_EMIT_FLAG_NONE));
  const auto plain = run(caller, {}, HEX_EMIT_FLAG_NONE);
  for (const auto& body : std::vector<std::vector<uint32_t>>{
           {add},                                 // unmapped RET
           {0xD2800021u, add, ret},                // MOV X1,#1 defines the local
           {0x8B020000u, ret},                     // X0,X2, no X1
           {0xB4000040u, add, ret},                // CBZ X0 skips the only read of X1
           {add, 0xF94003E0u, ret},                // LDR X0,[SP]
           {add, 0xF9000100u, ret},                // STR X0,[X8]
           {add, 0x1E602800u, ret}}) {             // FADD D0,D0,D0
    CHECK(run(caller, body, HEX_EMIT_FLAG_NONE) == plain);
  }
  CHECK(run(caller, pair, HEX_EMIT_FLAG_SWIFT_ABI) == run(caller, {}, HEX_EMIT_FLAG_SWIFT_ABI));
  CHECK(hex_engine_decompile_set_abi_profile(1u) == HEX_OK);
  CHECK(run(caller, pair, HEX_EMIT_FLAG_NONE).find("sub_100400(7, a2)") != std::string::npos);
  CHECK(hex_engine_decompile_set_abi_profile(0u) == HEX_OK);
  hex_engine_scratch_reset();
}

// REG-SSA-MAPPED-LAYOUT. Forward X0 into the linked-list sum leaf. Neither
// the name nor the call ABI reveals the five 64-bit reads at 0..32.
static void test_mapped_layout() {
  constexpr uint32_t ret = 0xd65f03c0u;
  const std::vector<uint32_t> wrapper = {0xa9bf7bfdu, bl(1, 0x100), 0xa8c17bfdu, ret};
  const std::vector<uint32_t> sum = {
      0xa9400801u, 0x8b020021u, 0xa9410c02u, 0x8b020021u, 0xf9401002u, 0x8b030020u,
      0x8b020000u, ret};
  CHECK(hex_engine_init() == HEX_OK);
  auto run = [](const std::vector<uint32_t>& words, const std::vector<uint32_t>& body,
                uint32_t flags, bool conflict = false, bool declared = false) {
    hex_engine_scratch_reset();
    hex_engine_user_ctx_reset();
    hex_engine_callee_code_clear();
    if (declared) {
      const uint8_t kind = hex_known_sigs::PK_UINT64;
      CHECK(hex_engine_user_ctx_add_call_proto(kVa + 0x400u, 1u, hex_known_sigs::RET_UINT64,
                                               0u, &kind, 1u) == HEX_OK);
    }
    if (!body.empty()) {
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(body.size() * 4u));
      CHECK(p != nullptr);
      std::memcpy(p, body.data(), body.size() * 4u);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, body.size()) == HEX_OK);
      if (conflict) CHECK(hex_engine_callee_code_map(kVa + 0x404u, 0u, p, 1u) == HEX_OK);
    }
    CHECK(hex_engine_decompile_arm64(words.data(), words.size(), kVa, "f", 1, flags) == HEX_OK);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  // #10312 + #10308: the WASM display path binds the mapped GP
  // contract before the independent leaf-layout proof runs.
  const uint32_t display = HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;
  CHECK(run(wrapper, sum, display).find("f(uint64_t* a1") != std::string::npos);
  CHECK(run(wrapper, sum, display, true).find("f(uint64_t* a1") == std::string::npos);
  CHECK(run(wrapper, sum, display, false, true).find("f(uint64_t a1") != std::string::npos);
  for (const auto flags : {HEX_EMIT_FLAG_NONE, HEX_EMIT_FLAG_RECOMPILE_C}) {
    const auto plain = run(wrapper, {}, flags);
    CHECK(plain.find("f(uint64_t a1") != std::string::npos);
    CHECK(run(wrapper, sum, flags).find("f(uint64_t* a1") != std::string::npos);
    CHECK(run(wrapper, {0xb9400000u, ret}, flags).find("f(uint32_t* a1") != std::string::npos);
    CHECK(run(wrapper, sum, flags, true) == plain);
    for (const auto& invalid : std::vector<std::vector<uint32_t>>{
             {0xf9400000u},                         // missing RET
             {0x2a0003e0u, 0xf9400000u, ret},       // MOV W0,W0 truncates the base
             {0xf9400001u, 0x8b000020u, ret},      // return includes the base
             {0xf9400001u, 0xb9400000u, 0x8b010000u, ret}, // overlapping widths
             {0xf9000000u, 0xf9400000u, ret}}) {   // store of the base itself
      CHECK(run(wrapper, invalid, flags) == plain);
    }
    const std::vector<uint32_t> escape = {
        0xa9bf7bfdu, 0xf9000020u, bl(2, 0x100), 0xa8c17bfdu, ret};
    CHECK(run(escape, sum, flags) == run(escape, {}, flags));
    const std::vector<uint32_t> truncate = {
        0xa9bf7bfdu, 0x2a0003e0u, bl(2, 0x100), 0xa8c17bfdu, ret};
    CHECK(run(truncate, sum, flags) == run(truncate, {}, flags));
    CHECK(run(wrapper, sum, flags | HEX_EMIT_FLAG_SWIFT_ABI) == run(wrapper, {}, flags | HEX_EMIT_FLAG_SWIFT_ABI));
  }
  hex_engine_scratch_reset();
}

// REG-DISPLAY-CALLEE-X0: a singleton accessor initializes X0 on either
// arm before an unmapped call/exit. The previous result must not feed it.
static void test_overwritten_x0() {
  constexpr uint32_t ret = 0xd65f03c0u;
  constexpr uint32_t save = 0xa9bf7bfdu, restore = 0xa8c17bfdu;
  const std::vector<uint32_t> caller = {save, bl(1u, 0x200u), bl(2u, 0x100u), restore, ret};
  const std::vector<uint32_t> first = {save, bl(1u, 0x100u), restore, ret};
  // ADRP X8; LDAR X8,[X8]; CMN X8,#1; B.EQ common; MOV W0,#1;
  // BL initialize; common: ADRP X8; LDR X0,[X8]; LDP; B opaque
  const std::vector<uint32_t> forwards = {
      save, 0x90000008u, 0xc8dffd08u, 0xb100051fu, 0x54000060u, 0x52800020u,
      bl(6u, 0x300u), 0x90000008u, 0xf9400100u, restore, b(10u, 0x400u)};
  // PR #10250, review 5089299698: X1 and X2 can escape to the
  // initializer or the fast tail. Only the variant replacing both is
  // eligible to discard all three legacy inline input candidates.
  auto accessor = forwards;
  accessor.insert(accessor.begin() + 1u, {0x52800021u, 0x52800042u});
  accessor[8] = bl(8u, 0x300u);
  accessor[12] = b(12u, 0x400u);
  CHECK(hex_engine_init() == HEX_OK);
  auto run = [&](const std::vector<uint32_t>& code, const std::vector<uint32_t>& body, uint32_t flags) {
    hex_engine_scratch_reset();
    if (!body.empty()) {
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(body.size() * 4u));
      CHECK(p != nullptr);
      std::memcpy(p, body.data(), body.size() * 4u);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, body.size()) == HEX_OK);
    }
    CHECK(hex_engine_decompile_arm64(code.data(), code.size(), kVa, "f", 1u, flags) == HEX_OK);
    CHECK(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  const auto flags = HEX_EMIT_FLAG_FOLD_GLOBALS;
  for (const auto& words : {caller, first}) {
    const auto plain = run(words, {}, flags);
    CHECK(plain.find("return sub_100400()") == std::string::npos);
    CHECK(run(words, forwards, flags) == plain);
    for (unsigned r : {1u, 2u}) {
      auto partial = accessor;
      partial[r] = 0xd503201fu;
      CHECK(run(words, partial, flags) == plain);
    }
    const auto shown = run(words, accessor, flags);
    CHECK(shown.find("return sub_100400()") != std::string::npos);
    if (words.size() == caller.size()) CHECK(shown.find("sub_100800(a1, a2, a3);") != std::string::npos);
    for (uint32_t pos : {5u, 8u}) {
      auto consumes_x1 = forwards;
      consumes_x1[pos] = 0x91000420u; // ADD X0,X1,#1 observes the incoming X1.
      CHECK(run(words, consumes_x1, flags) == plain);
    }
    for (uint32_t pos : {7u, 10u}) {
      for (uint32_t w : {0xd503201fu, 0xaa0003e0u, 0xaa0303e0u, 0xf2800020u, 0x91000460u, 0xaa1403e0u, 0x00ffffffu}) {
        auto other = accessor;
        other[pos] = w;  // no write, self-read, incoming X3, MOVK, incoming X20, or undecodable
        CHECK(run(words, other, flags) == plain);
      }
    }
    auto other = accessor;
    other[8] = bl(8u, 13u);
    other.push_back(0xaa0103e0u);  // the mapped nested call observes the wrapper's X1
    other.push_back(ret);
    CHECK(run(words, other, flags) == plain);
    other = accessor;
    other[5] = 0x91000508u;  // ADD X8,X8,#1 leaves incoming flags for B.EQ
    CHECK(run(words, other, flags) == plain);
    other[5] = accessor[5];
    other[6] = 0x54ffffe0u;  // backward B.EQ
    CHECK(run(words, other, flags) == plain);
    other[6] = accessor[6];
    other.resize(9u);  // conditional arm off the map
    CHECK(run(words, other, flags) == plain);
    CHECK(run(words, accessor, HEX_EMIT_FLAG_SWIFT_ABI) == run(words, {}, HEX_EMIT_FLAG_SWIFT_ABI));
    CHECK(run(words, accessor, HEX_EMIT_FLAG_RECOMPILE_C) == run(words, {}, HEX_EMIT_FLAG_RECOMPILE_C));
  }
  const std::vector<uint32_t> controls = {save, 0xd28000e1u, bl(2u, 0x100u), restore, ret};
  CHECK(run(controls, accessor, flags) == run(controls, {}, flags));
  // REG-CALLEE-VOID-X0: a verified void release cannot supply X0 to
  // MOV W0,#2; MOV W1,#13; MOV W2,#0; BL init. Keep other origins.
  using namespace hex_known_sigs;
  const std::vector<uint32_t> init{save, 0x52800040u, 0x528001a1u, 0x52800002u, bl(4u, 0x300u), restore, ret};
  const uint8_t kind = PK_PTR;
  auto bind_first = [&](uint32_t ret_kind) {
    hex_engine_user_ctx_reset();
    CHECK(hex_engine_user_ctx_add_call_proto(kVa + 0x800u, 1u, ret_kind, 0u, &kind, 1u) == HEX_OK);
  };
  CHECK(run(caller, init, flags) == run(caller, {}, flags));
  bind_first(RET_UINT64);
  CHECK(run(caller, init, flags) == run(caller, {}, flags));
  bind_first(RET_VOID);
  const auto unresolved = run(caller, {}, flags);
  CHECK(unresolved.find("return sub_100400();") == std::string::npos);
  const auto fixed = run(caller, init, flags);
  CHECK(fixed.find("__hex_unknown_post_call_x(") == std::string::npos);
  CHECK(fixed.find("return sub_100400();") != std::string::npos);
  for (uint32_t w : {0xaa0003e0u, 0xf2800020u, 0xaa1403e0u, 0x91000420u, 0x00ffffffu}) {
    auto other = init;
    other[1] = w;
    CHECK(run(caller, other, flags) == unresolved);
  }
  auto mapped = init;
  mapped[4] = bl(4u, 7u);
  mapped.push_back(0xaa0103e0u);  // Reads the wrapper's W1, not the caller's.
  mapped.push_back(ret);
  auto run_proven = [&](const std::vector<uint32_t>& body) {
    hex_engine_scratch_reset();
    auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(body.size() * 4u));
    CHECK(p != nullptr);
    std::memcpy(p, body.data(), body.size() * 4u);
    CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, body.size()) == HEX_OK);
    CHECK(hex_engine_decompile_arm64(caller.data(), caller.size(), kVa, "f", 1u, flags) == HEX_OK);
    CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  CHECK(run_proven(mapped).find("return sub_100400();") != std::string::npos);
  {
    auto reads_caller_x1 = mapped;
    reads_caller_x1[2] = 0x52800040u;  // Replaces mov w1,#13: incoming X1 escapes (non-contiguous gp_mask=0x2).
    CHECK(run(caller, reads_caller_x1, flags) == unresolved);
    auto still_closed = mapped;
    still_closed[3] = 0x52800040u;  // W1 is still defined at [2]; child only reads W1 -> proven 0-arg uint64_t().
    CHECK(run_proven(still_closed).find("return sub_100400();") != std::string::npos);
  }
  const std::vector<uint32_t> with_x1 = {save, bl(1u, 0x200u), 0xd28000e1u, bl(3u, 0x100u), restore, ret};
  CHECK(run(with_x1, init, flags) == run(with_x1, {}, flags));
  hex_engine_user_ctx_reset();
  hex_engine_scratch_reset();
}

// REG-ARM64-ACCESSOR: the first RET in a tagged field getter follows
// TBNZ. Both paths return X0 and observe only the incoming X0. Replacing
// the load on the second path with LDR X0,[X1] invalidates that contract.
static void test_accessor_contract() {
  constexpr uint32_t ret = 0xd65f03c0u;
  const std::vector<uint32_t> tagged = {
      0xaa0003e8u, 0x91004000u, 0x39c09d08u, 0x37f80048u, ret, 0xf9400000u, ret};
  const std::vector<uint32_t> nullable = {0xb4000060u, 0xb9400000u, ret, 0x12800000u, ret};
  const std::vector<uint32_t> bounds = {
      0xb9413808u, 0x51110509u, 0x7110c91fu, 0x7a5e2920u, 0x1a9f27e0u, ret};
  CHECK(hex_engine_init() == HEX_OK);
  auto run = [&](const std::vector<uint32_t>& body, bool expected, bool recompile = false) {
    hex_engine_scratch_reset();
    hex_engine_user_ctx_reset();
    hex_engine_callee_code_clear();
    const uint32_t caller[] = {0xa9bf7bfdu, 0xd28000e0u, 0xd2800121u, bl(3, 0x100), 0xa8c17bfdu, ret};
    const auto bytes = body.size() * sizeof(uint32_t);
    auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(bytes));
    CHECK(p != nullptr);
    std::memcpy(p, body.data(), bytes);
    CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, body.size()) == HEX_OK);
    const uint32_t flags = recompile ? HEX_EMIT_FLAG_RECOMPILE_C :
        HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;
    CHECK(hex_engine_decompile_arm64(caller, 6, kVa, "f", 1, flags) == HEX_OK);
    const std::string text(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) == expected);
    if (expected) {
      CHECK(text.find("extern uint64_t sub_100400(uint64_t)") != std::string::npos);
      CHECK(text.find("sub_100400(7)") != std::string::npos);
    }
  };
  run(tagged, true);
  run(nullable, true);
  run(bounds, true);
  // The bridge tries leaf inference before mapping a callee. Exercise
  // this route, too, with the existing 32-bit comparison result.
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t direct[] = {0xa9bf7bfdu, 0xd28000e0u, 0xd2800121u, bl(3, 0x100), 0xa8c17bfdu, ret};
  const auto target = kVa + 0x400u;
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(target, bounds.data(), bounds.size()) == HEX_OK);
  const auto render = [&]() {
    CHECK(hex_engine_decompile_arm64(direct, 6, kVa, "f", 1,
          HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  CHECK(render().find("extern uint32_t sub_100400(uint64_t)") != std::string::npos);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
  const uint8_t kinds[] = {hex_known_sigs::PK_UINT64, hex_known_sigs::PK_UINT64};
  CHECK(hex_engine_user_ctx_add_call_proto(target, 2u, hex_known_sigs::RET_UINT64, 0, kinds, 2u) == HEX_OK);
  CHECK(render().find("sub_100400(7, 9)") != std::string::npos);
  run(tagged, false, true);
  for (auto w : {0xf9400020u, 0xf94003e0u, 0xf9400101u, 0xf9400120u, 0xfd400000u,
                 0xf9000000u, 0x94000001u, 0x17ffffffu, 0x54000020u, 0xd61f0100u}) {
    auto other = tagged;
    other[5] = w; // X1 input, SP, second output, uninitialized X9, FP, store, call, loop, flags, BR
    CHECK(!prove(other).word_accessor);
    // Forms reading X1, writing X1/D0, storing to [X0], or looping on one branch
    // can still satisfy the weaker proven_gp_contract (REG-ARM64-GP-CONTRACT).
    // SP, X9, incoming flags (b.eq), and BR must remain unresolved.
    // Note: 0x94000001u is `bl +4` targeting the mapped `ret` at other[6], which
    // yields unpoisoned x0_ret == 3 (`passthrough | defined`) under proven_gp_contract.
    const bool rejected_by_both =
        w == 0xf94003e0u || w == 0xf9400120u || w == 0x54000020u || w == 0xd61f0100u;
    if (rejected_by_both) run(other, false);
  }
  {
    auto unmapped_bl = tagged;
    unmapped_bl[5] = 0x94000010u;  // genuinely unmapped BL target outside body
    CHECK(!prove(unmapped_bl).word_accessor);
    run(unmapped_bl, false);
  }
  auto truncated = tagged;
  truncated.pop_back();
  run(truncated, false);
  auto unchanged = nullable;
  unchanged[3] = ret; // one path passes through X0 (0), one loads [X0]: unpoisoned x0_ret == 3
  CHECK(!prove(unchanged).word_accessor);
  run(unchanged, true);
  // Local flags, matching code snapshots, and a definition at each
  // join are required even when the incoming GP mask is unchanged.
  auto incoming_flags = bounds;
  incoming_flags[2] = 0x51000108u;
  CHECK(!prove(incoming_flags).word_accessor);
  auto join = nullable;
  join[0] = 0xb4000040u; // CBZ X0 jumps directly to RET
  CHECK(!prove(join).word_accessor);
  auto another = tagged;
  another[5] = 0xf9400020u;
  const Arm64CodeRegion overlap[] = {{kVa, tagged.data(), 7u}, {kVa + 20, &another[5], 1u}};
  const auto mem = std::make_unique<uint8_t[]>(16u << 20);
  hex::Arena arena;
  arena.init_fixed(mem.get(), 16u << 20);
  Arm64CalleeReads result{};
  CHECK(analyze_arm64_callee_reads(arena, overlap, 2, &kVa, 1, &result, nullptr, 0, nullptr) == HEX_OK);
  CHECK(!result.word_accessor);
  hex_engine_callee_code_clear();
}

static void test_map_validation() {
  hex_engine_scratch_reset();
  auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(16u));
  p[0] = 0xD65F03C0u;
  static const uint32_t outside[] = {0xD65F03C0u};
  CHECK(hex_engine_callee_code_map(0x1000u, 0u, nullptr, 1u) == HEX_ERR_INVALID_ARG);
  CHECK(hex_engine_callee_code_map(0x1000u, 0u, outside, 1u) == HEX_ERR_INVALID_ARG);
  CHECK(hex_engine_callee_code_map(0x1002u, 0u, p, 1u) == HEX_ERR_INVALID_ARG);
  CHECK(hex_engine_callee_code_map(0x1000u, 0u, p, 0u) == HEX_ERR_INVALID_ARG);
  CHECK(hex_engine_callee_code_map(0x1000u, 0u, p, 0x40000000u) == HEX_ERR_INVALID_ARG);
  CHECK(hex_engine_callee_code_map(0xFFFFFFFCu, 0xFFFFFFFFu, p, 2u) == HEX_ERR_INVALID_ARG);
  for (uint32_t i = 0u; i < 512u; ++i) CHECK(hex_engine_callee_code_map(0x1000u, 0u, p, 1u) == HEX_OK);
  CHECK(hex_engine_callee_code_map(0x1000u, 0u, p, 1u) == HEX_ERR_RESOURCE_LIMIT);
  hex_engine_callee_code_clear();
  CHECK(hex_engine_callee_code_map(0x1000u, 0u, p, 1u) == HEX_OK);
  hex_engine_scratch_reset();
}

static void test_cond_tail_targets() {
  constexpr uint64_t kBase = 0x100000000ull;
  // [0]: b.eq +0x100 (out of func -> kBase + 0x100)
  // [1]: b.ne +0x08  (in func -> kBase + 0x0c, must be ignored)
  // [2]: cbz x0, -0x20 (out of func -> kBase + 0x08 - 0x20 = 0xFFFFFFE8)
  // [3]: tbnz w1, #3, +0x80 (out of func -> kBase + 0x0c + 0x80 = kBase + 0x8c)
  // [4]: b.eq +0xf0 (duplicate of kBase + 0x100, must be deduplicated)
  // [5]: ret
  const uint32_t code[] = {
      0x54000800u, // b.eq +0x100
      0x54000041u, // b.ne +0x08 (intra-function)
      0xb4ffff00u, // cbz x0, -0x20
      0x37180401u, // tbnz w1, #3, +0x80
      0x54000780u, // b.eq +0xf0 (same as [0])
      0xd65f03c0u, // ret
  };
  uint64_t out[8]{};
  const uint32_t n = collect_arm64_direct_targets(code, 6u, kBase, out, 8u);
  CHECK(n == 3u);
  CHECK(out[0] == kBase + 0x100ull);
  CHECK(out[1] == kBase + 0x08ull - 0x20ull);
  CHECK(out[2] == kBase + 0x0cull + 0x80ull);
  // Negative control: cap=0 or all intra-function branches yields 0 targets.
  const uint32_t intra[] = {
      0x54000041u, // b.ne +8
      0xb4000020u, // cbz x0, +4
      0xd65f03c0u, // ret
  };
  CHECK(collect_arm64_direct_targets(intra, 3u, kBase, out, 8u) == 0u);
  CHECK(collect_arm64_direct_targets(code, 6u, kBase, out, 0u) == 0u);
  // Negative control: invalid B.cond with bit 4 == 1 is not B.cond.
  const uint32_t not_bcond[] = {0x54000810u, 0xd65f03c0u};
  CHECK(collect_arm64_direct_targets(not_bcond, 2u, kBase, out, 8u) == 0u);
}

// REG-CALLEE-UNREAD-TAIL (arm64_01, corpus idx 4929 / sub_101919EC0):
// When a direct BL callee reads X0 only after a branch (so entry_gp_inputs !=
// reads & 0xFF and callee_gp_end == 0), proven-unread trailing GP (X2..X7) and
// VEC (V0..V7) values must still be trimmed without inventing a prototype.
static void test_callee_unread_tail_trimmed() {
  constexpr uint32_t ret = 0xD65F03C0u;
  // Caller: stp x29,x30; mov x0,#7; mov x1,#9; mov x2,#11; mov x3,#13; fmov d0,#1.0; bl +0x400; ldp; ret
  const std::vector<uint32_t> caller = {
      0xA9BF7BFDu, 0xD28000E0u, 0xD2800121u, 0xD2800162u, 0xD28001A3u,
      0x1E6E1000u, bl(6u, 0x100u), 0xA8C17BFDu, ret};
  // bzero-like loop: cbz x1, ret; strb wzr, [x0], #1; subs x1, x1, #1; b.ne -8; ret
  const std::vector<uint32_t> bzero_like = {
      0xB4000081u, 0x3800141Fu, 0xF1000421u, 0x54FFFFC1u, ret};
  CHECK(hex_engine_init() == HEX_OK);
  auto run = [&](const std::vector<uint32_t>& body, bool expect_unknown_loss = true) {
    hex_engine_scratch_reset();
    hex_engine_user_ctx_reset();
    hex_engine_callee_code_clear();
    if (!body.empty()) {
      const auto bytes = body.size() * sizeof(uint32_t);
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(bytes));
      CHECK(p != nullptr);
      std::memcpy(p, body.data(), bytes);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, body.size()) == HEX_OK);
    }
    CHECK(hex_engine_decompile_arm64(caller.data(), caller.size(), kVa, "f", 1u,
                                     HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const bool has_unknown = (hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u;
    CHECK(has_unknown == expect_unknown_loss);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  const auto unmapped = run({});
  CHECK(unmapped.find("sub_100400(7, 9, 11, 13, 1.0)") != std::string::npos);
  const auto trimmed = run(bzero_like, false);
  CHECK(trimmed.find("sub_100400(7, 9)") != std::string::npos);
  // Negative controls:
  // 1) Missing RET (unproven): keep all caller candidates.
  CHECK(run({0xB4000081u, 0x3800141Fu, 0xF1000421u, 0x54FFFFC1u}) == unmapped);
  // 2) Callee reads X2 after the branch: keep X2, trim X3 and D0.
  const std::vector<uint32_t> reads_x2 = {
      0xB4000081u, 0x38001402u, 0xF1000421u, 0x54FFFFC1u, ret};
  CHECK(run(reads_x2, false).find("sub_100400(7, 9, 11)") != std::string::npos);
  // 3) Callee reads D0 after the branch (contiguous X0,X1,D0 + passthrough X0):
  // keep D0, trim X2 and X3, and resolve via proven passthrough-X0 contract.
  const std::vector<uint32_t> reads_d0 = {
      0xB4000081u, 0xFD000000u, 0xF1000421u, 0x54FFFFC1u, ret};
  CHECK(run(reads_d0, false).find("1.0") != std::string::npos);
  CHECK(run(reads_d0, false).find("11") == std::string::npos);
  // 4) Callee reads [SP] (stack == true): keep all caller candidates.
  const std::vector<uint32_t> reads_sp = {
      0xB4000081u, 0x3800141Fu, 0xF1000421u, 0x54FFFFC1u, 0xF94003E8u, ret};
  CHECK(run(reads_sp) == unmapped);
  hex_engine_callee_code_clear();
}

// REG-CALLEE-READS-TRAILING-GP (corpus idx 766):
//   ldp x1, x2, [x0, #16]
//   ldr x3, [x0, #32]
//   ldrb w0, [x20]
//   b sub_100400
// When sub_100400 provably reads only X0 (and never X1..X7 or stack),
// drop the dead trailing GP operands while keeping HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS.
static void test_trailing_unread_gp_dropped() {
  constexpr uint32_t ret = 0xD65F03C0u;
  const std::vector<uint32_t> caller = {
      0xA9410801u,  // ldp x1, x2, [x0, #16]
      0xF9401003u,  // ldr x3, [x0, #32]
      0x39400280u,  // ldrb w0, [x20]
      b(3u, 0x100u) // b kVa + 0x400
  };
  auto run = [&](const std::vector<uint32_t>& body) {
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    if (!body.empty()) {
      const uint32_t bytes = static_cast<uint32_t>(body.size() * sizeof(uint32_t));
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(bytes));
      CHECK(p != nullptr);
      std::memcpy(p, body.data(), bytes);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, static_cast<uint32_t>(body.size())) == HEX_OK);
    }
    CHECK(hex_engine_decompile_arm64(caller.data(), static_cast<uint32_t>(caller.size()), kVa, "f", 1u,
                                     HEX_EMIT_FLAG_NONE) == HEX_OK);
    CHECK((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  // Reads only W0 (ands w8, w0, #0xff; mov x0, x8; ret): X1..X3 must be dropped.
  const std::string only_x0 = run({0x12001C08u, 0xAA0803E0u, ret});
  CHECK(only_x0.find("sub_100400((uint8_t)*in_x20);") != std::string::npos);
  // Negative control 1: reads X0 and X2 (hole at X1): must NOT drop X1 or shift X2.
  const std::string reads_x0_x2 = run({0x8B020000u, ret});
  // #10308 / #10312: the alias lvalues are materialized as ordinary
  // uint64_t values for the call ABI. Require every argument in order.
  const std::string prefix = "sub_100400((uint8_t)*in_x20, "
      "((uint64_t){(*(__hex_alias_u64*)&a1[2])}), "
      "((uint64_t){(*(__hex_alias_u64*)&a1[3])})";
  const std::string full = prefix + ", ((uint64_t){(*(__hex_alias_u64*)&a1[4])}));";
  CHECK(reads_x0_x2.find(prefix + ");") != std::string::npos);
  CHECK(reads_x0_x2.find("= (*(__hex_alias_u64*)&a1[4]);") != std::string::npos);
  // Negative control 2: reads [SP]: stack unproven, must keep trailing GP args.
  const std::string reads_stack = run({0xF94003E8u, 0x8B080000u, ret});
  CHECK(reads_stack.find(full) != std::string::npos);
  // Negative control 3: unmapped callee: must keep all trailing GP args.
  const std::string unmapped = run({});
  CHECK(unmapped.find(full) != std::string::npos);
  hex_engine_callee_code_clear();
  hex_engine_scratch_reset();
}

static void test_proven_gp_contract() {
  constexpr uint32_t ret = 0xd65f03c0u;
  // Positive: 0-arg void (`ret`)
  {
    const auto r = prove({ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && !r.proven_gp_returns_x0);
  }
  // Positive: 0-arg returning X0 (`mov x0, #42; ret`)
  {
    const auto r = prove({0xd2800540u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && r.proven_gp_returns_x0);
  }
  // Positive: 2-arg returning X0 (`add x0, x0, x1; ret`)
  {
    const auto r = prove({0x8b010000u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 2u && r.proven_gp_returns_x0);
  }
  // Positive: 3-arg void (`str x2, [x0]; str x1, [x0, #8]; ret`)
  {
    const auto r = prove({0xf9000002u, 0xf9000401u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 3u && !r.proven_gp_returns_x0);
  }
  // Negative: non-contiguous GP mask (X0, X2)
  {
    const auto r = prove({0x8b020000u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Negative: stack read
  {
    const auto r = prove({0xf94003e0u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Positive: pure passthrough|defined X0 (`cbz x0, +8; mov x0, #1; ret`) is soundly uint64_t f(uint64_t).
  {
    const auto r = prove({0xb4000040u, 0xd2800020u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && r.proven_gp_returns_x0);
  }
  // Negative: reads incoming NZCV flags (`b.eq +8; mov x0, #1; ret`)
  {
    const auto r = prove({0x54000040u, 0xd2800020u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Negative: unmapped call
  {
    const auto r = prove({0x94000004u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Negative: indirect tail branch (`br x8`)
  {
    const auto r = prove({0xd61f0100u});
    CHECK(!r.proven_gp_contract);
  }
  // Positive: wrapper calling a known fixed-ABI void import (`Arm64KnownCallee`)
  {
    constexpr uint64_t kImport = kVa + 0x1000ull;
    const std::vector<uint32_t> code = {
        0xa9bf7bfdu, 0x910003fdu,
        0x94000000u | (static_cast<uint32_t>((kImport - (kVa + 8u)) >> 2u) & 0x3ffffffu),
        0xa8c17bfdu, ret,
    };
    const auto mem = std::make_unique<uint8_t[]>(16u << 20);
    hex::Arena arena;
    arena.init_fixed(mem.get(), 16u << 20);
    const Arm64CodeRegion reg{kVa, code.data(), static_cast<uint32_t>(code.size())};
    const Arm64KnownCallee known[] = {{kImport, 1ULL, 0ULL}};  // void imp(void*)
    Arm64CalleeReads out{};
    uint32_t missing = 0u;
    CHECK(analyze_arm64_callee_reads(arena, &reg, 1u, &kVa, 1u, &out, nullptr, 0u, &missing, known, 1u) == HEX_OK);
    CHECK(missing == 0u);
    CHECK(out.proven_gp_contract && out.proven_gp_argc == 1u && !out.proven_gp_returns_x0);
  }
  // Negative: mixed void known callee + mov x0, #1 must NOT claim proven_gp_returns_x0
  // (void callee clobbers X0 rather than preserving entry X0 passthrough).
  {
    constexpr uint64_t kImport = kVa + 0x1000ull;
    const std::vector<uint32_t> code = {
        0xb40000a0u,  // cbz x0, +20 (idx 5)
        0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
        0x94000000u | (static_cast<uint32_t>((kImport - (kVa + 8u)) >> 2u) & 0x3ffffffu),
        0xa8c17bfdu,  // ldp x29, x30, [sp], #16
        ret,
        0xd2800020u,  // mov x0, #1
        ret,
    };
    const auto mem = std::make_unique<uint8_t[]>(16u << 20);
    hex::Arena arena;
    arena.init_fixed(mem.get(), 16u << 20);
    const Arm64CodeRegion reg{kVa, code.data(), static_cast<uint32_t>(code.size())};
    const Arm64KnownCallee known[] = {{kImport, 1ULL, 0ULL}};  // void imp(void*)
    Arm64CalleeReads out{};
    uint32_t missing = 0u;
    CHECK(analyze_arm64_callee_reads(arena, &reg, 1u, &kVa, 1u, &out, nullptr, 0u, &missing, known, 1u) == HEX_OK);
    CHECK(missing == 0u);
    CHECK(!out.proven_gp_returns_x0);
    CHECK(out.proven_gp_contract && out.proven_gp_argc == 1u);
  }
  // Positive: pure void function (passthrough X0 on one path, void-clobber on another -> 9u)
  {
    constexpr uint64_t kImport = kVa + 0x1000ull;
    const std::vector<uint32_t> code = {
        0xb40000a0u,  // cbz x0, +20 (idx 5)
        0xa9bf7bfdu,  // stp x29, x30, [sp, #-16]!
        0x94000000u | (static_cast<uint32_t>((kImport - (kVa + 8u)) >> 2u) & 0x3ffffffu),
        0xa8c17bfdu,  // ldp x29, x30, [sp], #16
        ret,
        ret,
    };
    const auto mem = std::make_unique<uint8_t[]>(16u << 20);
    hex::Arena arena;
    arena.init_fixed(mem.get(), 16u << 20);
    const Arm64CodeRegion reg{kVa, code.data(), static_cast<uint32_t>(code.size())};
    const Arm64KnownCallee known[] = {{kImport, 1ULL, 0ULL}};  // void imp(void*)
    Arm64CalleeReads out{};
    uint32_t missing = 0u;
    CHECK(analyze_arm64_callee_reads(arena, &reg, 1u, &kVa, 1u, &out, nullptr, 0u, &missing, known, 1u) == HEX_OK);
    CHECK(missing == 0u);
    CHECK(!out.proven_gp_returns_x0);
    CHECK(out.proven_gp_contract && out.proven_gp_argc == 1u);
  }
  // PR #10312: both result banks are defined. The original test preferred X0;
  // arithmetic alone cannot distinguish a float result from an integer result.
  {
    // fadd s0, s0, s1; mov x0, #1; ret
    const auto r_both = prove({0x1e212800u, 0xd2800020u, ret});
    CHECK(!r_both.proven_gp_contract && !r_both.proven_sparse_gp_contract);
    CHECK(!r_both.proven_fixed_stack_contract && !r_both.proven_sret_x8);
    CHECK(!r_both.proven_gp_returns_x0 && !r_both.proven_gp_returns_x0_x1 && r_both.proven_vec_ret == 0u);
    // Losing the guessed type must not erase separately established reads.
    CHECK((r_both.reads & (3ULL << 32u)) == (3ULL << 32u) && !r_both.stack);
  }
  // Positive & Negative: Display-only pure leaf X8 sret contract (W11-4A + W11-4B guards)
  {
    // 0x10185a004: ldr d0,[x0]; ldr d1,[x1]; fadd.2s v0,v0,v1; str d0,[x8]; ret
    const auto r1 = prove({0xfd400000u, 0xfd400021u, 0x0e21d400u, 0xfd000100u, ret});
    CHECK(!r1.proven_gp_contract);
    CHECK(r1.proven_sret_x8 && r1.proven_gp_argc == 2u && r1.proven_vec_argc == 0u);
    CHECK(!r1.proven_gp_returns_x0 && r1.proven_vec_ret == 0u);

    // 0x10185a03c: ldr d1,[x0]; fmul.2s v0,v1,v0[0]; str d0,[x8]; ret
    const auto r2 = prove({0xfd400001u, 0x0f809020u, 0xfd000100u, ret});
    CHECK(!r2.proven_gp_contract);
    CHECK(r2.proven_sret_x8 && r2.proven_gp_argc == 1u && r2.proven_vec_argc == 1u);
    CHECK(!r2.proven_gp_returns_x0 && r2.proven_vec_ret == 0u);

    // Negative (W11-4B): add x0, x0, x8; ret (X8 read as ALU operand, X0 modified)
    const auto r3 = prove({0x8b080000u, ret});
    CHECK(!r3.proven_sret_x8);

    // Negative (W11-4B): str x8, [x0]; ret (X8 used as store value, not base!)
    const auto r4 = prove({0xf9000008u, ret});
    CHECK(!r4.proven_sret_x8);

    // Negative (W11-4B): cbz x8, +8; str d0, [x8]; ret (X8 tested in branch)
    const auto r5 = prove({0xb4000048u, 0xfd000100u, ret});
    CHECK(!r5.proven_sret_x8);

    // Positive (W11-4B): scalar FP leaf storing to [x8] must NOT collide with proven_vec_ret
    // ldr d0,[x0]; fadd d0,d0,d1; str d0,[x8]; ret
    const auto r6 = prove({0xfd400001u, 0x1e612800u, 0xfd000100u, ret});
    CHECK(!r6.proven_gp_contract);
    CHECK(r6.proven_sret_x8 && r6.proven_vec_ret == 0u && !r6.proven_gp_returns_x0);
  }
  // Positive & Negative: direct tail-call B in Display mode vs Recompile mode
  {
    const std::vector<uint32_t> callee = {0xf9000001u, ret};  // void(uint64_t, uint64_t)
    const uint32_t caller[] = {b(0u, 0x100u)};
    auto run_tail = [&](bool recompile) {
      hex_engine_scratch_reset();
      hex_engine_user_ctx_reset();
      hex_engine_callee_code_clear();
      const auto bytes = callee.size() * sizeof(uint32_t);
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(bytes));
      CHECK(p != nullptr);
      std::memcpy(p, callee.data(), bytes);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, callee.size()) == HEX_OK);
      const uint32_t flags = recompile ? HEX_EMIT_FLAG_RECOMPILE_C :
          HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;
      CHECK(hex_engine_decompile_arm64(caller, 1u, kVa, "tail_f", 6u, flags) == HEX_OK);
      return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    };
    const std::string disp = run_tail(false);
    CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
    CHECK(disp.find("extern void sub_100400(uint64_t, uint64_t)") != std::string::npos);
    (void)run_tail(true);
    CHECK((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);
    hex_engine_callee_code_clear();
  }
}

static void test_proven_leaf_contract() {
  constexpr uint64_t kVa = 0x100000ull;
  constexpr uint64_t kTarget = kVa + 0x400ull;
  constexpr uint32_t kRet = 0xd65f03c0u;
  auto bl_off = [](uint32_t idx, uint32_t word_off) {
    return 0x94000000u | ((word_off - idx) & 0x03ffffffu);
  };
  const uint32_t caller[] = {
      0xa9bf7bfdu,       // stp x29, x30, [sp, #-16]!
      0xd28000e0u,       // mov x0, #7
      0xd2800121u,       // mov x1, #9
      bl_off(3u, 0x100), // bl kTarget
      0xa8c17bfdu,       // ldp x29, x30, [sp], #16
      kRet,
  };
  const auto render_flags = [&](uint32_t flags) {
    CHECK(hex_engine_decompile_arm64(caller, 6u, kVa, "f", 1u, flags) == HEX_OK);
    return std::string(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
  };
  constexpr uint32_t kDisplay = HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS;

  // Positive 1: pure 2-arg GP leaf (add x0, x0, x1; ret).
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t add_leaf[] = {0x8b010000u, kRet};
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(kTarget, add_leaf, 2u) == HEX_OK);
  (void)render_flags(kDisplay);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));

  // Negative control 1: non-display (no FOLD_GLOBALS) keeps proven_leaf inactive.
  (void)render_flags(HEX_EMIT_FLAG_SOLE_RENDERER);
  CHECK((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);

  // Positive 2: ADRP X8; LDR X0, [X8, #0]; RET (0-arg getter).
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t getter[] = {0x90000008u, 0xf9400100u, kRet};
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(kTarget, getter, 3u) == HEX_OK);
  (void)render_flags(kDisplay);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));

  // Positive 3: copy_leaf_inputs (ldrh w9, [x1]; strh w9, [x0]; ret).
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t copy_leaf[] = {0x79400029u, 0x79000009u, kRet};
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(kTarget, copy_leaf, 3u) == HEX_OK);
  (void)render_flags(kDisplay);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));

  // Positive 3b: ADRP X0; ADD X0, X0, #0; MOV X1, #0; RET is a proven 0-arg (X0, X1) leaf in Display mode.
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t two_reg[] = {0x90000000u, 0x91000000u, 0xd2800001u, kRet};
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(kTarget, two_reg, 4u) == HEX_OK);
  (void)render_flags(kDisplay);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
  // Negative control 2: non-display mode keeps two-reg proven_leaf inactive.
  (void)render_flags(HEX_EMIT_FLAG_SOLE_RENDERER);
  CHECK((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);

  // Positive 4: pure single-block scalar FP leaf (fadd d0, d0, d1; ret).
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t fadd_leaf[] = {0x1e612800u, kRet};
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(kTarget, fadd_leaf, 2u) == HEX_OK);
  (void)render_flags(kDisplay);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
  // Negative control 3: non-display mode keeps FP proven_leaf inactive.
  (void)render_flags(HEX_EMIT_FLAG_SOLE_RENDERER);
  CHECK((hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u);

  // Positive 5: direct tail-call B kTarget to a proven_leaf.
  hex_engine_scratch_reset();
  hex_engine_user_ctx_reset();
  hex_engine_callee_code_clear();
  const uint32_t tail_caller[] = {
      0xd28000e0u, // mov x0, #7
      0xd2800121u, // mov x1, #9
      0x140000feu, // b kTarget (+0x3f8 from word 2 = kVa + 0x400)
  };
  const uint32_t add_leaf_t[] = {0x8b010000u, kRet};
  CHECK(hex_engine_user_ctx_infer_arm64_leaf(kTarget, add_leaf_t, 2u) == HEX_OK);
  CHECK(hex_engine_decompile_arm64(tail_caller, 3u, kVa, "ft", 2u, kDisplay) == HEX_OK);
  CHECK(!(hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS));
}

static void test_atomic_effects_and_known_stubs() {
  using namespace hex::decompiler::ir;
  constexpr uint32_t kRet = 0xd65f03c0u;
  auto check_fx = [](uint32_t w, uint64_t exp_r, uint64_t exp_w, const char* what) {
    DecInsn d{};
    CHECK(decode_arm64_word(w, 0x1000u, 0x1000u, 1u, &d));
    const Arm64RegEffects fx = arm64_reg_effects(w, d);
    if (fx.reads != exp_r || fx.writes != exp_w) {
      std::fprintf(stderr, "%s: reads=0x%llx (exp 0x%llx) writes=0x%llx (exp 0x%llx)\n",
                   what, (unsigned long long)fx.reads, (unsigned long long)exp_r,
                   (unsigned long long)fx.writes, (unsigned long long)exp_w);
      ++g_failures;
    }
  };
  // LDAR W8, [X9] (0x88dffd28): reads X9, writes X8 (must NOT read X0 or X8).
  check_fx(0x88dffd28u, (1ULL << 9), (1ULL << 8), "LDAR W8,[X9]");
  // LDARB W8, [X8] (0x08dffd08): reads X8, writes X8 (must NOT read X0).
  check_fx(0x08dffd08u, (1ULL << 8), (1ULL << 8), "LDARB W8,[X8]");
  // STLR W8, [X9] (0x889ffd28): reads X8|X9, writes nothing (must NOT read X0).
  check_fx(0x889ffd28u, (1ULL << 8) | (1ULL << 9), 0ULL, "STLR W8,[X9]");
  // LDADD W10, W8, [X9] (0xb82a0128): reads X9|X10, writes X8 (must NOT read X0 or X8).
  check_fx(0xb82a0128u, (1ULL << 9) | (1ULL << 10), (1ULL << 8), "LDADD W10,W8,[X9]");

  // Negative control: callee doing LDAR W0, [X1]; RET reads X1 only (non-contiguous GP).
  {
    alignas(8) static uint8_t buf[1u << 21];
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    const uint32_t code[] = {0x88dffc20u, kRet};  // LDAR W0, [X1]; RET
    const Arm64CodeRegion regions[] = {{0x2000u, code, 2u}};
    const uint64_t targets[] = {0x2000u};
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].never_reads_gp(0u));
    CHECK(!out[0].never_reads_gp(1u));
    CHECK(!out[0].proven_gp_contract);
  }

  // Positive: magic-static-style 0-arg callee calling known ___cxa_guard_acquire/release.
  // Negative control: same callee without known_callees fails closed.
  {
    alignas(8) static uint8_t buf[1u << 21];
    const uint64_t kBase = 0x3000u;
    const uint64_t kAcq = 0x4000u;
    const uint64_t kRel = 0x4010u;
    auto bl_to = [](uint64_t pc, uint64_t dst) {
      const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
      return 0x94000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
    };
    const uint32_t code[] = {
      0x90000008u,                      // +00: adrp x8, #0
      0x08dffd08u,                      // +04: ldarb w8, [x8]
      0x36000068u,                      // +08: tbz w8, #0, +12 (-> +20)
      0x90000000u,                      // +0c: adrp x0, #0
      kRet,                             // +10: ret
      0x90000000u,                      // +14: adrp x0, #0
      bl_to(kBase + 0x18u, kAcq),       // +18: bl ___cxa_guard_acquire
      0x34ffffa0u,                      // +1c: cbz w0, -12 (-> +0c)
      0x90000000u,                      // +20: adrp x0, #0
      bl_to(kBase + 0x24u, kRel),       // +24: bl ___cxa_guard_release
      0x17fffff9u,                      // +28: b -28 (-> +0c)
    };
    const Arm64CodeRegion regions[] = {{kBase, code, static_cast<uint32_t>(sizeof(code) / 4u)}};
    const uint64_t targets[] = {kBase};
    const Arm64KnownCallee known[] = {
      {kAcq, 1ULL, 1ULL},   // int ___cxa_guard_acquire(void*)
      {kRel, 1ULL, 0ULL},   // void ___cxa_guard_release(void*)
    };
    hex::Arena arena1;
    arena1.init_external(buf, sizeof(buf));
    Arm64CalleeReads out_ok[1]{};
    CHECK(analyze_arm64_callee_reads(arena1, regions, 1u, targets, 1u, out_ok,
                                     nullptr, 0u, nullptr, known, 2u) == HEX_OK);
    CHECK(out_ok[0].proven_gp_contract);
    CHECK(out_ok[0].proven_gp_argc == 0u);
    CHECK(out_ok[0].proven_gp_returns_x0);

    hex::Arena arena2;
    arena2.init_external(buf, sizeof(buf));
    Arm64CalleeReads out_miss[1]{};
    CHECK(analyze_arm64_callee_reads(arena2, regions, 1u, targets, 1u, out_miss,
                                     nullptr, 0u, nullptr, nullptr, 0u) == HEX_OK);
    CHECK(!out_miss[0].proven_gp_contract);
  }
}

static void test_noreturn_known_callee_and_trap() {
  alignas(8) static uint8_t buf[1u << 21];
  constexpr uint32_t kRet = 0xd65f03c0u;
  const uint64_t kBase = 0x5000u;
  const uint64_t kThrow = 0x6000u;
  const uint64_t kAbort = 0x6010u;
  auto bl_to = [](uint64_t pc, uint64_t dst) {
    const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
    return 0x94000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
  };
  auto b_to = [](uint64_t pc, uint64_t dst) {
    const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
    return 0x14000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
  };
  const Arm64KnownCallee known_nr[] = {
    {kThrow, 0x7ULL, 0ULL, true},  // void ___cxa_throw(void*, void*, void*) noreturn
    {kAbort, 0ULL, 0ULL, true},    // void _abort(void) noreturn
  };

  // Positive 1: Error path calls noreturn ___cxa_throw (followed by dead code that
  // would otherwise read X9 and break x0_ret). Normal path returns X0.
  {
    const uint32_t code[] = {
      0xb4000060u,                      // +00: cbz x0, +12 (-> +0c)
      0xf9400000u,                      // +04: ldr x0, [x0]
      kRet,                             // +08: ret
      0xd2800001u,                      // +0c: mov x1, #0
      0xd2800002u,                      // +10: mov x2, #0
      bl_to(kBase + 0x14u, kThrow),     // +14: bl ___cxa_throw (noreturn)
      0xaa0903e0u,                      // +18: mov x0, x9 (dead after noreturn)
      kRet,                             // +1c: ret (dead after noreturn)
    };
    const Arm64CodeRegion regions[] = {{kBase, code, static_cast<uint32_t>(sizeof(code) / 4u)}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out,
                                     nullptr, 0u, nullptr, known_nr, 2u) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_argc == 1u);
    CHECK(out[0].proven_gp_returns_x0);

    // Negative control: without noreturn=true, dead fallthrough reads X9 and fails closed.
    const Arm64KnownCallee known_ret[] = {
      {kThrow, 0x7ULL, 0ULL, false},
    };
    hex::Arena arena2;
    arena2.init_external(buf, sizeof(buf));
    Arm64CalleeReads out_bad[1]{};
    CHECK(analyze_arm64_callee_reads(arena2, regions, 1u, targets, 1u, out_bad,
                                     nullptr, 0u, nullptr, known_ret, 1u) == HEX_OK);
    CHECK(!out_bad[0].proven_gp_contract);
  }

  // Positive 2: All-noreturn function (tail-call B to noreturn _abort) establishes
  // a void proven_gp_contract with sp_exit == kNoExit and x0_ret == 0.
  {
    const uint32_t code[] = {
      0xb4000040u,                      // +00: cbz x0, +8 (-> +08)
      b_to(kBase + 0x04u, kAbort),      // +04: b _abort (noreturn)
      0xd4200020u,                      // +08: brk #1
    };
    const Arm64CodeRegion regions[] = {{kBase, code, static_cast<uint32_t>(sizeof(code) / 4u)}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out,
                                     nullptr, 0u, nullptr, known_nr, 2u) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_argc == 1u);
    CHECK(!out[0].proven_gp_returns_x0);
  }

  // Negative: noreturn path that reads unpassed X20 before calling noreturn callee
  // MUST retain X20 and fail closed (no proven_gp_contract).
  {
    const uint32_t code[] = {
      0xb4000040u,                      // +00: cbz x0, +8 (-> +08)
      kRet,                             // +04: ret
      0xb9000281u,                      // +08: str w1, [x20]
      bl_to(kBase + 0x0cu, kAbort),     // +0c: bl _abort (noreturn)
    };
    const Arm64CodeRegion regions[] = {{kBase, code, static_cast<uint32_t>(sizeof(code) / 4u)}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out,
                                     nullptr, 0u, nullptr, known_nr, 2u) == HEX_OK);
    CHECK(!out[0].proven_gp_contract);
  }
}

static void test_x0_ret_lattice_propagation() {
  constexpr uint32_t ret = 0xd65f03c0u;
  constexpr uint32_t save = 0xa9bf7bfdu;     // stp x29, x30, [sp, #-16]!
  constexpr uint32_t restore = 0xa8c17bfdu;  // ldp x29, x30, [sp], #16
  // Positive 1: wrapper calling a returning callee discovered later.
  {
    const auto r = prove({save, bl(1u, 4u), restore, ret, 0xd2800540u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && r.proven_gp_returns_x0);
  }
  // Positive 2: wrapper calling a void 2-arg callee discovered later.
  {
    const auto r = prove({save, bl(1u, 4u), restore, ret, 0xf9000001u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 2u && !r.proven_gp_returns_x0);
  }
  // Positive 3: self-recursive function returning X0 on base case.
  {
    // cbz x0, +20; stp x29,x30,[sp,#-16]!; sub x0,x0,#1; bl 0; ldp x29,x30,[sp],#16; ret; mov x0,#1; ret
    const auto r = prove({0xb40000c0u, save, 0xd1000400u, bl(3u, 0u), restore, ret, 0xd2800020u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && r.proven_gp_returns_x0);
  }
  // Negative 1: unmapped BL target still poisons x0_ret and stack.
  {
    const auto r = prove({save, bl(1u, 0x40u), restore, ret});
    CHECK(!r.proven_gp_contract && r.stack);
  }
  // Negative 2: mapped callee reading caller stack ([sp]) rejects wrapper.
  {
    const auto r = prove({save, bl(1u, 4u), restore, ret, 0xf94003e0u, ret});
    CHECK(!r.proven_gp_contract && r.stack);
  }
  // Negative 3: indirect call (blr x9) rejects wrapper.
  {
    const auto r = prove({save, 0xd63f0120u, restore, ret});
    CHECK(!r.proven_gp_contract && r.stack);
  }
  // Positive 4: pure passthrough|defined X0 (`cbz x0, +8; mov x0, #1; ret`) has x0_ret == 3 (unpoisoned)
  // and !stack, so it is soundly uint64_t f(uint64_t).
  {
    const auto r = prove({0xb4000040u, 0xd2800020u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && r.proven_gp_returns_x0);
  }
  // Negative 4: mixed x0_ret WITH unknown callee poisoning (`x0_ret & 4`) stays rejected.
  {
    const auto r = prove({0xb4000060u, save, 0xd63f0120u, restore, ret});
    CHECK(!r.proven_gp_contract && r.stack);
  }
  // Positive 5: known callee returning FP sets bit 32 in written so caller's v0_state is poisoned (4),
  // not falsely treated as void/passthrough when V0 is read.
  {
    constexpr uint64_t kFpImp = kVa + 0x1000ull;
    const std::vector<uint32_t> code = {
        save,
        0x94000000u | (static_cast<uint32_t>((kFpImp - (kVa + 4u)) >> 2u) & 0x3ffffffu),
        restore, ret,
    };
    const auto mem = std::make_unique<uint8_t[]>(16u << 20);
    hex::Arena arena;
    arena.init_fixed(mem.get(), 16u << 20);
    const Arm64CodeRegion reg{kVa, code.data(), static_cast<uint32_t>(code.size())};
    const Arm64KnownCallee known[] = {{kFpImp, 1ULL << 32u, 1ULL << 32u}};  // double imp(double)
    Arm64CalleeReads out{};
    CHECK(analyze_arm64_callee_reads(arena, &reg, 1u, &kVa, 1u, &out, nullptr, 0u, nullptr, known, 1u) == HEX_OK);
    // V0 is returned with unknown width (only bit 32 set in written), so proven_gp_contract fails closed.
    CHECK(!out.proven_gp_contract && !out.stack);
  }
}

static void test_proven_vec_contract() {
  constexpr uint32_t ret = 0xd65f03c0u;
  constexpr uint32_t save = 0xa9bf7bfdu;     // stp x29, x30, [sp, #-16]!
  constexpr uint32_t restore = 0xa8c17bfdu;  // ldp x29, x30, [sp], #16
  // Positive 1: double f(double) — `fadd d0, d0, d0; ret`
  {
    const auto r = prove({0x1e602800u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 1u && r.proven_vec_arg_bits[0] == 64u && r.proven_vec_ret == 64u);
  }
  // Positive 2: float f(float, float) — `fadd s0, s0, s1; ret`
  {
    const auto r = prove({0x1e212800u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 2u && r.proven_vec_arg_bits[0] == 32u && r.proven_vec_arg_bits[1] == 32u &&
          r.proven_vec_ret == 32u);
  }
  // Positive 3: void f(uint64_t, double) — `str d0, [x0]; ret`
  {
    const auto r = prove({0xfd000000u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 1u && r.proven_vec_arg_bits[0] == 64u && r.proven_vec_ret == 0u);
  }
  // Positive 4: void f(uint64_t, float, double) — `str s0, [x0]; str d1, [x0, #8]; ret`
  {
    const auto r = prove({0xbd000000u, 0xfd000401u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 2u && r.proven_vec_arg_bits[0] == 32u && r.proven_vec_arg_bits[1] == 64u &&
          r.proven_vec_ret == 0u);
  }
  // Positive 5: uint64_t f(double) — `fcvtzs x0, d0; ret`
  {
    const auto r = prove({0x9e780000u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 1u && r.proven_vec_arg_bits[0] == 64u && r.proven_vec_ret == 0u);
  }
  // Positive 6: void f(uint64_t, hex_vec128_t) — `str q0, [x0]; ret`
  {
    const auto r = prove({0x3d800000u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 1u && r.proven_vec_arg_bits[0] == 128u && r.proven_vec_ret == 0u);
  }
  // Positive 7: double f() — `ldr d0, [pc, #8]; ret`
  {
    const auto r = prove({0x5c000040u, ret, 0x00000000u, 0x3ff00000u});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 0u && r.proven_vec_ret == 64u);
  }
  // Positive 8: wrapper calling a `double f(double)` helper.
  {
    const auto r = prove({save, bl(1u, 4u), restore, ret, 0x1e602800u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 0u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 1u && r.proven_vec_arg_bits[0] == 64u && r.proven_vec_ret == 64u);
  }
  // Positive 9: pure passthrough|defined V0 (`cbz x0, +8; fadd d0, d0, d0; ret`) is soundly double f(uint64_t, double).
  {
    const auto r = prove({0xb4000040u, 0x1e602800u, ret});
    CHECK(r.proven_gp_contract && r.proven_gp_argc == 1u && !r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 1u && r.proven_vec_arg_bits[0] == 64u && r.proven_vec_ret == 64u);
  }
  // Negative 1: non-contiguous vector mask (V1 without V0: `fadd d0, d1, d1; ret`)
  {
    const auto r = prove({0x1e612820u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Negative 2: non-contiguous vector mask with GP (`str d1, [x0]; ret`)
  {
    const auto r = prove({0xfd000001u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Negative 3: stack read with FP (`ldr d0, [sp]; ret`)
  {
    const auto r = prove({0xfd4003e0u, ret});
    CHECK(!r.proven_gp_contract && r.stack);
  }
  // Negative 4: indirect call with FP (`blr x9; fadd d0, d0, d0; ret`)
  {
    const auto r = prove({save, 0xd63f0120u, 0x1e602800u, restore, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Negative 5: mixed V0 return width (`cbz x0, +12; fmov s0, #1.0; ret; fmov d0, #1.0; ret`)
  // When vec_mask == 0, pure-GP contract is preserved for V0 scratch, but proven_vec_ret stays 0.
  {
    const auto r = prove({0xb4000060u, 0x1e2e1000u, ret, 0x1e6e1000u, ret});
    CHECK(r.proven_vec_ret == 0u);
  }
  // Negative 6: mixed V0 return width with vec_mask != 0 (`cbz x0, +12; fadd s0, s0, s0; ret; fadd d0, d0, d0; ret`)
  {
    const auto r = prove({0xb4000060u, 0x1e202800u, ret, 0x1e602800u, ret});
    CHECK(!r.proven_gp_contract);
  }
}

static void test_post_index_writeback_and_named_noreturn() {
  constexpr uint32_t ret = 0xd65f03c0u;
  // Positive 1: bzero-style loop using post-index store `strb wzr, [x0], #1`.
  // Writeback to X0 is definite, so x0_state becomes defined (not poisoned 4u)
  // and the whole function proves a clean 2-arg GP contract with vec_argc=0.
  {
    const auto r = prove({
        0xb4000081u,  // cbz x1, +16 (ret)
        0x3800141fu,  // strb wzr, [x0], #1
        0xf1000421u,  // subs x1, x1, #1
        0x54ffffc1u,  // b.ne -8
        ret,
    });
    CHECK(r.reads == ((1ULL << 30u) | 3ULL));
    CHECK(!r.stack);
    CHECK(r.proven_gp_contract);
    CHECK(r.proven_gp_argc == 2u);
    CHECK(r.proven_gp_returns_x0);
    CHECK(r.proven_vec_argc == 0u);
    CHECK(r.proven_vec_ret == 0u);
  }
  // Positive 2: exact arm64_reg_effects for non-overlapping post-index store.
  {
    const uint32_t w = 0x3800141fu;  // strb wzr, [x0], #1
    DecInsn d{};
    CHECK(decode_arm64_for_lifting(w, kVa, kVa, 1u, &d));
    const auto e = arm64_reg_effects(w, d);
    CHECK(e.writes == 1ULL);
    CHECK((e.may_write & 1ULL) != 0ULL);
  }
  // Negative/soundness: overlapping GP store writeback `str x0, [x0], #8` is
  // constrained unpredictable; Rn must stay may_write only, not definite write.
  {
    const uint32_t w = 0xf8008400u;  // str x0, [x0], #8
    DecInsn d{};
    CHECK(decode_arm64_for_lifting(w, kVa, kVa, 1u, &d));
    const auto e = arm64_reg_effects(w, d);
    CHECK((e.writes & 1ULL) == 0ULL);
    CHECK((e.may_write & 1ULL) != 0ULL);
  }
  // Negative/soundness: `str x0, [x0], #8` inside a function poisons X0 and
  // fails closed for proven_gp_contract.
  {
    const auto r = prove({0xf8008400u, ret});
    CHECK(!r.proven_gp_contract);
  }
  // Positive 3: arm64_ir_pipeline resolves noreturn imports in ctx.names (e.g.
  // ___stack_chk_fail) into known[] even when not present in ctx.call_protos.
  {
    const uint64_t callee_va = kVa + 0x500ULL;
    const uint64_t stub_va = kVa + 0x600ULL;
    const uint64_t caller_va = kVa + 0x700ULL;
    auto bl_to = [](uint64_t pc, uint64_t dst) {
      const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
      return 0x94000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
    };
    // Callee: takes X0, X1; on branch calls stub_va (___stack_chk_fail); else returns X0 + X1.
    const uint32_t callee_words[] = {
        0xb4000060u,                        // +00: cbz x0, +12 (fail)
        0x8b010000u,                        // +04: add x0, x0, x1
        ret,                                // +08: ret
        bl_to(callee_va + 0x0cu, stub_va),  // +0c: bl stub_va (___stack_chk_fail)
        0xd4200020u,                        // +10: brk #1
    };
    // Unknown stub body: indirect jump `br x16` (would poison V0..V7 if not known noreturn).
    const uint32_t stub_words[] = {0xd61f0200u};
    // Caller: calls callee_va with X0, X1 and returns result.
    const uint32_t caller_words[] = {
        0xa9bf7bfdu,                          // +00: stp x29, x30, [sp, #-16]!
        0x910003fdu,                          // +04: mov x29, sp
        bl_to(caller_va + 0x08u, callee_va),  // +08: bl callee_va
        0xa8c17bfdu,                          // +0c: ldp x29, x30, [sp], #16
        ret,                                  // +10: ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(callee_words) + sizeof(stub_words)));
    CHECK(p != nullptr);
    std::memcpy(p, callee_words, sizeof(callee_words));
    std::memcpy(p + 5, stub_words, sizeof(stub_words));
    CHECK(hex_engine_callee_code_map(callee_va, 0u, p, 5u) == HEX_OK);
    CHECK(hex_engine_callee_code_map(stub_va, 0u, p + 5, 1u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    uctx.add_name(stub_va, "___stack_chk_fail", 17u);
    CHECK(uctx.add_call_proto(stub_va, 0, hex_known_sigs::RET_UINT64, 2u | 4u, nullptr, 0) == HEX_OK);
    const auto st = hex_engine_decompile_arm64(caller_words, 5u, caller_va, "f", 1u, 0u);
    CHECK(st == HEX_OK);
    const std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    uctx.reset();
    hex_engine_callee_code_clear();
    CHECK(!out.empty());
    CHECK(out.find("f0") == std::string::npos);
    CHECK(out.find("d0") == std::string::npos);
  }
}

static void test_pac_hint_effects_and_bcond_tail_contract() {
  // Positive: PACIASP/AUTIASP/PACIBSP/AUTIBSP/PACIAZ/AUTIAZ/PACIBZ/AUTIBZ/XPACLRI
  // operate on X30 only (never X16/X17).
  const uint32_t x30_only[] = {
      0xD503231Fu, // paciaz
      0xD503233Fu, // paciasp
      0xD503235Fu, // pacibz
      0xD503237Fu, // pacibsp
      0xD503239Fu, // autiaz
      0xD50323BFu, // autiasp
      0xD50323DFu, // autibz
      0xD50323FFu, // autibsp
      0xD50320FFu, // xpaclri
  };
  for (uint32_t w : x30_only) {
    DecInsn d{};
    CHECK(decode_arm64_for_lifting(w, 0x1000u, 0x1000u, 1u, &d));
    const Arm64RegEffects e = arm64_reg_effects(w, d);
    CHECK(e.reads == (1ULL << 30u));
    CHECK(e.may_write == (1ULL << 30u));
  }
  // Negative/soundness: PACIA1716/PACIB1716/AUTIA1716/AUTIB1716 still read X16|X17
  // and may_write X17.
  const uint32_t x1716[] = {
      0xD503211Fu, // pacia1716
      0xD503215Fu, // pacib1716
      0xD503219Fu, // autia1716
      0xD50321DFu, // autib1716
  };
  for (uint32_t w : x1716) {
    DecInsn d{};
    CHECK(decode_arm64_for_lifting(w, 0x1000u, 0x1000u, 1u, &d));
    const Arm64RegEffects e = arm64_reg_effects(w, d);
    CHECK(e.reads == ((1ULL << 16u) | (1ULL << 17u)));
    CHECK(e.may_write == (1ULL << 17u));
  }
  // Positive: out-of-function B.cond tailcall to a PACIASP..AUTIASP pure leaf
  // gets a proven GP contract (previously poisoned by fake X16|X17 reads).
  constexpr uint64_t kBase = 0x100000000ull;
  constexpr uint64_t kLeaf = 0x100000100ull;
  constexpr uint64_t kBadLeaf = 0x100000200ull;
  const uint32_t caller[] = {
      0xF100041Fu, // cmp x0, #1
      0x540007E1u, // b.ne +0xfc -> kLeaf (0x100000100)
      0xD2800000u, // mov x0, #0
      0xD65F03C0u, // ret
  };
  const uint32_t leaf[] = {
      0xD503233Fu, // paciasp
      0x8B010000u, // add x0, x0, x1
      0xD50323BFu, // autiasp
      0xD65F03C0u, // ret
  };
  const uint32_t bad_leaf[] = {
      0xD503211Fu, // pacia1716 (reads X16/X17)
      0x8B010000u, // add x0, x0, x1
      0xD65F03C0u, // ret
  };
  uint64_t targets[4]{};
  const uint32_t nt = collect_arm64_direct_targets(caller, 4u, kBase, targets, 4u);
  CHECK(nt == 1u);
  CHECK(targets[0] == kLeaf);
  const Arm64CodeRegion regions[] = {
      {kLeaf, leaf, 4u},
      {kBadLeaf, bad_leaf, 3u},
  };
  const uint64_t query[2] = {kLeaf, kBadLeaf};
  Arm64CalleeReads reads[2]{};
  std::vector<uint8_t> buf(4u * 1024u * 1024u);
  hex::Arena arena;
  arena.init_fixed(buf.data(), buf.size());
  CHECK(analyze_arm64_callee_reads(arena, regions, 2u, query, 2u, reads, nullptr, 0u, nullptr) == HEX_OK);
  CHECK(reads[0].proven_gp_contract);
  CHECK(reads[0].proven_gp_argc == 2u);
  CHECK(reads[0].proven_gp_returns_x0);
  CHECK(!reads[0].stack);
  CHECK(!reads[1].proven_gp_contract);
}

void test_transitive_noreturn_bl_stops_fallthrough() {
  // Helper at kHelper calls a known noreturn import (kThrow) and never returns.
  // Callee at kCallee calls kHelper via BL on its cold path; immediately after
  // the BL sits a non-AAPCS64 next-function prologue reading X20. Transitive
  // noreturn propagation must prevent fallthrough into that prologue.
  constexpr uint64_t kThrow = 0x10004000u;
  constexpr uint64_t kHelper = 0x10001000u;
  constexpr uint64_t kCallee = 0x10002000u;
  auto enc_bl = [](uint64_t pc, uint64_t target) -> uint32_t {
    const int64_t delta = static_cast<int64_t>(target - pc) >> 2;
    return 0x94000000u | (static_cast<uint32_t>(delta) & 0x03FFFFFFu);
  };
  const uint32_t helper[] = {
      0xAA0003E0u,               // mov x0, x0 (reads x0)
      enc_bl(kHelper + 4u, kThrow),
      0xD4200020u,               // brk #1
  };
  const uint32_t callee[] = {
      0xB4000060u,               // cbz x0, +12 (kCallee + 12)
      0xAA0003E0u,               // mov x0, x0
      0xD65F03C0u,               // ret
      enc_bl(kCallee + 12u, kHelper),
      0xAA1403E0u,               // mov x0, x20 (adjacent function prologue; unreachable!)
      0xD65F03C0u,               // ret
  };
  const Arm64CodeRegion regions[] = {
      {kHelper, helper, 3u},
      {kCallee, callee, 6u},
  };
  const Arm64KnownCallee known[] = {
      {kThrow, 1ULL, 0ULL, true}, // noreturn void(void*)
  };
  const uint64_t query[2] = {kHelper, kCallee};
  Arm64CalleeReads reads[2]{};
  std::vector<uint8_t> buf(4u * 1024u * 1024u);
  hex::Arena arena;
  arena.init_fixed(buf.data(), buf.size());
  CHECK(analyze_arm64_callee_reads(arena, regions, 2u, query, 2u, reads,
                                   nullptr, 0u, nullptr, known, 1u) == HEX_OK);
  CHECK(reads[0].proven_gp_contract);
  CHECK(reads[0].proven_gp_argc == 1u);
  CHECK(!reads[0].proven_gp_returns_x0);
  CHECK(reads[1].proven_gp_contract);
  CHECK(reads[1].proven_gp_argc == 1u);
  CHECK(!reads[1].stack);
}


static void test_wave13_chkstk_sret_noreturn_and_neg_off() {
  auto enc_bl = [](uint64_t pc, uint64_t target) -> uint32_t {
    const int64_t diff = static_cast<int64_t>(target - pc) / 4;
    return 0x94000000u | (static_cast<uint32_t>(diff) & 0x03FFFFFFu);
  };

  // 1. ___chkstk_darwin BLR preserves X0..X8, X19..X30, V0..V31, SP and proves GP contract.
  {
    const uint64_t kCallee = 0x100005000ULL;
    const uint32_t body[] = {
        0xD10083FFu, // sub sp, sp, #32
        0xA9017BFDu, // stp x29, x30, [sp, #16]
        0x910043FDu, // add x29, sp, #16
        0xD2800409u, // mov x9, #32
        0xD2800010u, // mov x16, #0 (GOT pointer stand-in)
        0xD63F0200u, // blr x16 (___chkstk_darwin)
        0x8B010000u, // add x0, x0, x1
        0xA9417BFDu, // ldp x29, x30, [sp, #16]
        0x910083FFu, // add sp, sp, #32
        0xD65F03C0u, // ret
    };
    const Arm64CodeRegion regions[] = {{kCallee, body, 10u}};
    const uint64_t query[1] = {kCallee};
    Arm64CalleeReads reads[1]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    const uint64_t chkstk_pcs[1] = {kCallee + 20u};
    uctx.chkstk_blr_pcs = chkstk_pcs;
    uctx.chkstk_blr_count = 1u;
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, query, 1u, reads,
                                     nullptr, 0u, nullptr, nullptr, 0u) == HEX_OK);
    uctx.reset();
    CHECK(reads[0].proven_gp_contract);
    CHECK(reads[0].proven_gp_argc == 2u);
    CHECK(reads[0].proven_gp_returns_x0);
    CHECK(!reads[0].stack);
  }

  // 2. Non-leaf X8 sret with mov x19, x8 + known call + noreturn assert + store to [x19],
  //    plus proven_noreturn flag on a noreturn helper.
  {
    const uint64_t kCallee = 0x100006000ULL;
    const uint64_t kMalloc = 0x100007000ULL;
    const uint64_t kAbort  = 0x100007100ULL;
    const uint64_t kNrWrap = 0x100006400ULL;
    const uint32_t callee[] = {
        0xA9BE7BFDu,               // stp x29, x30, [sp, #-32]!
        0xF9000BF3u,               // str x19, [sp, #16]
        0xAA0803F3u,               // mov x19, x8
        0xB40000C0u,               // cbz x0, +24 (kCallee + 36 -> mov x0, x19; bl abort)
        enc_bl(kCallee + 16u, kMalloc),
        0xF9000260u,               // str x0, [x19]
        0xF9400BF3u,               // ldr x19, [sp, #16]
        0xA8C27BFDu,               // ldp x29, x30, [sp], #32
        0xD65F03C0u,               // ret
        0xAA1303E0u,               // mov x0, x19 (passing x8 alias to noreturn is allowed)
        enc_bl(kCallee + 40u, kAbort),
    };
    const uint32_t nr_wrap[] = {
        enc_bl(kNrWrap, kAbort),
        0xD4200020u,               // brk #1
    };
    const Arm64CodeRegion regions[] = {
        {kCallee, callee, 11u},
        {kNrWrap, nr_wrap, 2u},
    };
    const Arm64KnownCallee known[] = {
        {kMalloc, 1ULL, 1ULL, false},
        {kAbort,  1ULL, 0ULL, true},
    };
    const uint64_t query[2] = {kCallee, kNrWrap};
    Arm64CalleeReads reads[2]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    CHECK(analyze_arm64_callee_reads(arena, regions, 2u, query, 2u, reads,
                                     nullptr, 0u, nullptr, known, 2u) == HEX_OK);
    CHECK(reads[0].proven_sret_x8);
    CHECK(!reads[0].proven_gp_contract);
    CHECK(reads[0].proven_gp_argc == 1u);
    CHECK(reads[1].proven_gp_contract);
    CHECK(reads[1].proven_noreturn);
    CHECK(reads[1].proven_gp_argc == 1u);
  }

  // 3. Negative-offset upper-bound join keeps stack==false without treating
  //    inexact stack-pointer offset as a valid callee-save spill slot.
  {
    const uint64_t kCallee = 0x100008000ULL;
    const uint32_t body[] = {
        0xD10103FFu, // sub sp, sp, #64
        0x910043E9u, // add x9, sp, #16   (off[9] = -48)
        0xB4000040u, // cbz x0, +8
        0x910083E9u, // add x9, sp, #32   (off[9] = -32)
        0xF9400120u, // ldr x0, [x9]      (joined off[9] = -32, inexact; still < 0!)
        0x910103FFu, // add sp, sp, #64
        0xD65F03C0u, // ret
    };
    const Arm64CodeRegion regions[] = {{kCallee, body, 7u}};
    const uint64_t query[1] = {kCallee};
    Arm64CalleeReads reads[1]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, query, 1u, reads, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(reads[0].proven_gp_contract);
    CHECK(reads[0].proven_gp_argc == 1u);
    CHECK(reads[0].proven_gp_returns_x0);
    CHECK(!reads[0].stack);
  }
}

void test_wave14_soundness_and_fp_v0_passthrough() {
  using namespace hex::decompiler::ir;
  // 1. Inexact store invalidates callee-save spill slot (HIGH 1 fix).
  {
    const uint64_t kCallee = 0x100009000ULL;
    const uint32_t body[] = {
        0xD10103FFu, // sub sp, sp, #64
        0xF90007F3u, // str x19, [sp, #8]   (spill x19 at -56)
        0x910003E9u, // add x9, sp, #0      (off[9] = -64)
        0xB4000040u, // cbz x0, +8
        0x910043E9u, // add x9, sp, #16     (off[9] = -48 -> join off[9]=-48, inexact)
        0xF900013Fu, // str xzr, [x9]       (inexact store <= -48 -> must invalidate spill at -56!)
        0xF94007F3u, // ldr x19, [sp, #8]   (reload clobbered slot -> x19 not safely restored)
        0x910103FFu, // add sp, sp, #64
        0xD65F03C0u, // ret
    };
    const Arm64CodeRegion regions[] = {{kCallee, body, 9u}};
    const uint64_t query[1] = {kCallee};
    Arm64CalleeReads reads[1]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, query, 1u, reads, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(!reads[0].proven_gp_contract);
  }

  // 2. Infinite loop without trap or noreturn callee must NOT be proven_noreturn (HIGH 3 fix).
  {
    const uint64_t kCallee = 0x100009100ULL;
    const uint32_t body[] = {
        0xAA0003E1u, // mov x1, x0
        0x14000000u, // b .  (infinite loop, no trap/noreturn exit)
    };
    const Arm64CodeRegion regions[] = {{kCallee, body, 2u}};
    const uint64_t query[1] = {kCallee};
    Arm64CalleeReads reads[1]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, query, 1u, reads, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(!reads[0].proven_noreturn);
    CHECK(!reads[0].proven_gp_contract);
  }

  // 3. Known callee with v0_ret_bits=2 (double) propagates exact proven_vec_ret == 64 (Mechanism 2).
  {
    const uint64_t kCallee = 0x100009200ULL;
    const uint64_t kHelper = 0x100009280ULL;
    const uint32_t body[] = {
        0xA9BF7BFDu, // stp x29, x30, [sp, #-16]!
        0x9400001Fu, // bl +0x7c (0x100009280)
        0xA8C17BFDu, // ldp x29, x30, [sp], #16
        0xD65F03C0u, // ret
    };
    const Arm64CodeRegion regions[] = {{kCallee, body, 4u}};
    const Arm64KnownCallee known[] = {{kHelper, (1ULL << 32u), (1ULL << 32u), false, 2u}};
    const uint64_t query[1] = {kCallee};
    Arm64CalleeReads reads[1]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, query, 1u, reads, nullptr, 0u, nullptr, known, 1u) == HEX_OK);
    CHECK(reads[0].proven_gp_contract);
    CHECK(reads[0].proven_vec_argc == 1u);
    CHECK(reads[0].proven_vec_ret == 64u);
  }
}


static void test_wave15_noreturn_ssa_and_x8_callee_saved() {
  // 1. Callee saves sret X8 in X19 across a BL to a helper that saves/restores X19.
  {
    const uint64_t kCallee = 0x100009400ULL;
    const uint64_t kHelper = 0x100009480ULL;
    auto bl_to = [](uint64_t pc, uint64_t dst) {
      const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
      return 0x94000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
    };
    // Callee: stp x19, x30, [sp, #-16]!; mov x19, x8; bl kHelper; str x0, [x19]; ldp x19, x30, [sp], #16; ret
    const uint32_t callee_body[] = {
        0xA9BF7BF3u,                            // stp x19, x30, [sp, #-16]!
        0xAA0803F3u,                            // mov x19, x8
        bl_to(kCallee + 0x08u, kHelper),        // bl kHelper
        0xF9000260u,                            // str x0, [x19]
        0xA8C17BF3u,                            // ldp x19, x30, [sp], #16
        0xD65F03C0u,                            // ret
    };
    // Helper: saves/restores x19 (so x19 is in written, NOT clobbers), returns x0 + 1
    const uint32_t helper_body[] = {
        0xF81F0FF3u,                            // str x19, [sp, #-16]!
        0xD2800033u,                            // mov x19, #1
        0x8B130000u,                            // add x0, x0, x19
        0xF84107F3u,                            // ldr x19, [sp], #16
        0xD65F03C0u,                            // ret
    };
    const Arm64CodeRegion regions[] = {
        {kCallee, callee_body, 6u},
        {kHelper, helper_body, 5u},
    };
    const uint64_t query[1] = {kCallee};
    Arm64CalleeReads reads[1]{};
    std::vector<uint8_t> buf(4u * 1024u * 1024u);
    hex::Arena arena;
    arena.init_fixed(buf.data(), buf.size());
    CHECK(analyze_arm64_callee_reads(arena, regions, 2u, query, 1u, reads, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(reads[0].proven_sret_x8);
    CHECK(reads[0].proven_gp_argc == 1u);
  }

  // 2. Verified-noreturn callee followed by EH landing pad reading X0 in caller:
  // ssa_opts.is_noreturn_target terminates the block at BL so X0 is not treated as returned.
  {
    const uint64_t kThrow = 0x100009600ULL;
    const uint64_t kCaller = 0x100009700ULL;
    auto bl_to = [](uint64_t pc, uint64_t dst) {
      const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
      return 0x94000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
    };
    // Throw helper: always traps (verified_noreturn, 0 args).
    const uint32_t throw_body[] = {0xD4200020u};  // brk #1
    // Caller: if (x0 == 0) { bl kThrow; /* adjacent block reads x0 */ mov x0, x0; ret; } return x0;
    const uint32_t caller_body[] = {
        0xA9BF7BFDu,                            // +00: stp x29, x30, [sp, #-16]!
        0xB4000060u,                            // +04: cbz x0, +12 (+0x10)
        0xA8C17BFDu,                            // +08: ldp x29, x30, [sp], #16
        0xD65F03C0u,                            // +0c: ret
        bl_to(kCaller + 0x10u, kThrow),         // +10: bl kThrow (verified_noreturn)
        0x91000400u,                            // +14: add x0, x0, #1 (unreachable landing pad)
        0xA8C17BFDu,                            // +18: ldp x29, x30, [sp], #16
        0xD65F03C0u,                            // +1c: ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(throw_body)));
    CHECK(p != nullptr);
    std::memcpy(p, throw_body, sizeof(throw_body));
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kThrow), static_cast<uint32_t>(kThrow >> 32u), p, 1u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    const auto st = hex_engine_decompile_arm64(caller_body, 8u, kCaller, "f_nr", 4u, 0u);
    CHECK(st == HEX_OK);
    const std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    uctx.reset();
    hex_engine_callee_code_clear();
    CHECK(out.find("sub_100009600()") != std::string::npos);
    CHECK(out.find("__builtin_unreachable()") != std::string::npos);
  }
}

static void test_wave16_passthrough_x0_and_true_ret_use() {
  const uint64_t kCtor = 0x100009800ULL;
  const uint64_t kZero = 0x100009900ULL;
  const uint64_t kSret = 0x100009A00ULL;
  const uint64_t kCaller = 0x100009B00ULL;
  auto bl_to = [](uint64_t pc, uint64_t dst) {
    const int64_t d = (static_cast<int64_t>(dst) - static_cast<int64_t>(pc)) / 4;
    return 0x94000000u | (static_cast<uint32_t>(d) & 0x3FFFFFFu);
  };

  // 1. Passthrough X0 (e.g., C++ ctor returning this in X0 without writing X0):
  // str x1, [x0]; ret -> proven_gp_passthrough_x0 == true, caller uses X0 -> resolved.
  {
    const uint32_t ctor_body[] = {
        0xF9000001u,  // str x1, [x0]
        0xD65F03C0u,  // ret
    };
    const uint32_t caller_body[] = {
        0xA9BF7BFDu,                          // stp x29, x30, [sp, #-16]!
        bl_to(kCaller + 0x04u, kCtor),        // bl kCtor
        0x91002000u,                          // add x0, x0, #8 (uses returned X0)
        0xA8C17BFDu,                          // ldp x29, x30, [sp], #16
        0xD65F03C0u,                          // ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(ctor_body)));
    CHECK(p != nullptr);
    std::memcpy(p, ctor_body, sizeof(ctor_body));
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kCtor), static_cast<uint32_t>(kCtor >> 32u), p, 2u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    CHECK(hex_engine_decompile_arm64(caller_body, 5u, kCaller, "f_ctor", 6u, HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const bool has_unknown = (hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u;
    CHECK(!has_unknown);
    uctx.reset();
    hex_engine_callee_code_clear();
  }

  // 2. Subsequent 0-arg direct call must not falsely mark preceding sret X8 call's X0 as used:
  // kSret writes [x8] and clobbers x0; kZero takes 0 args; caller calls kSret then kZero.
  {
    const uint32_t sret_body[] = {
        0xF9000100u,  // str x0, [x8]
        0xD2800020u,  // mov x0, #1
        0xD65F03C0u,  // ret
    };
    const uint32_t zero_body[] = {
        0xD2800040u,  // mov x0, #2
        0xD65F03C0u,  // ret
    };
    const uint32_t caller_body[] = {
        0xD10083FFu,                          // sub sp, sp, #32
        0xA9017BFDu,                          // stp x29, x30, [sp, #16]
        0x910003E8u,                          // mov x8, sp
        bl_to(kCaller + 0x0Cu, kSret),        // bl kSret (sret x8, 1 gp arg)
        bl_to(kCaller + 0x10u, kZero),        // bl kZero (0 gp args)
        0xA9417BFDu,                          // ldp x29, x30, [sp, #16]
        0x910083FFu,                          // add sp, sp, #32
        0xD65F03C0u,                          // ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p1 = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(sret_body)));
    auto* p2 = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(zero_body)));
    CHECK(p1 != nullptr && p2 != nullptr);
    std::memcpy(p1, sret_body, sizeof(sret_body));
    std::memcpy(p2, zero_body, sizeof(zero_body));
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kSret), static_cast<uint32_t>(kSret >> 32u), p1, 3u) == HEX_OK);
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kZero), static_cast<uint32_t>(kZero >> 32u), p2, 2u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    CHECK(hex_engine_decompile_arm64(caller_body, 8u, kCaller, "f_sret_seq", 10u, HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const bool has_unknown = (hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u;
    CHECK(!has_unknown);
    uctx.reset();
    hex_engine_callee_code_clear();
  }
}


static void test_wave17_uniform_passthrough_self_call_and_clobber_guard() {
  constexpr uint64_t kCaller = 0x100000ULL;
  constexpr uint64_t kCtor = 0x100400ULL;
  constexpr uint64_t kCtorD0 = 0x100800ULL;
  auto bl_to = [](uint64_t pc, uint64_t target) -> uint32_t {
    const int64_t delta = static_cast<int64_t>(target - pc) / 4;
    return 0x94000000u | (static_cast<uint32_t>(delta) & 0x03FFFFFFu);
  };

  // 1. Mixed unused + used call sites to the same passthrough-X0 callee must
  // emit a uniform uint64_t declaration with zero declaration conflict.
  {
    const uint32_t ctor_body[] = {
        0xF9000001u,  // str x1, [x0]
        0xD65F03C0u,  // ret (preserves X0 -> proven_gp_passthrough_x0)
    };
    const uint32_t caller_body[] = {
        0xA9BF7BFDu,                          // stp x29, x30, [sp, #-16]!
        0x910003FDu,                          // mov x29, sp
        0xAA0003F3u,                          // mov x19, x0
        bl_to(kCaller + 0x0Cu, kCtor),        // bl kCtor (X0 unused)
        0xAA1303E0u,                          // mov x0, x19
        0xD2800041u,                          // mov x1, #2
        bl_to(kCaller + 0x18u, kCtor),        // bl kCtor (X0 used as return)
        0xA8C17BFDu,                          // ldp x29, x30, [sp], #16
        0xD65F03C0u,                          // ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p1 = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(ctor_body)));
    CHECK(p1 != nullptr);
    std::memcpy(p1, ctor_body, sizeof(ctor_body));
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kCtor), static_cast<uint32_t>(kCtor >> 32u), p1, 2u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    CHECK(hex_engine_decompile_arm64(caller_body, 9u, kCaller, "f_mix_pt", 8u, HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const bool has_unknown = (hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u;
    CHECK(!has_unknown);
    uctx.reset();
    hex_engine_callee_code_clear();
  }

  // 2. Passthrough-X0 callee that also writes D0 as scratch (e.g. C++ ctor
  // initializing a double field) resolves cleanly when caller uses X0 and not D0.
  {
    const uint32_t ctor_d0_body[] = {
        0x1E601000u,  // fmov d0, #2.0 (writes D0 -> proven_vec_ret == 64)
        0xFD000000u,  // str d0, [x0] (preserves X0 -> proven_gp_passthrough_x0)
        0xD65F03C0u,  // ret
    };
    const uint32_t caller_body[] = {
        0xA9BF7BFDu,                          // stp x29, x30, [sp, #-16]!
        0x910003FDu,                          // mov x29, sp
        bl_to(kCaller + 0x08u, kCtorD0),      // bl kCtorD0
        0xF900041Fu,                          // str xzr, [x0, #8] (uses X0, not D0)
        0xA8C17BFDu,                          // ldp x29, x30, [sp], #16
        0xD65F03C0u,                          // ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p2 = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(ctor_d0_body)));
    CHECK(p2 != nullptr);
    std::memcpy(p2, ctor_d0_body, sizeof(ctor_d0_body));
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kCtorD0), static_cast<uint32_t>(kCtorD0 >> 32u), p2, 3u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    CHECK(hex_engine_decompile_arm64(caller_body, 6u, kCaller, "f_ctor_d0", 9u, HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const bool has_unknown = (hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u;
    CHECK(!has_unknown);
    uctx.reset();
    hex_engine_callee_code_clear();
  }

  // 3. Direct self-recursive proven_gp_contract resolves without unknown call args.
  {
    const uint32_t self_body[] = {
        0xB40000C0u,                          // cbz x0, +24 (ret)
        0xA9BF7BFDu,                          // stp x29, x30, [sp, #-16]!
        0x910003FDu,                          // mov x29, sp
        0xD1000400u,                          // sub x0, x0, #1
        bl_to(kCaller + 0x10u, kCaller),      // bl kCaller (self-recursive)
        0xA8C17BFDu,                          // ldp x29, x30, [sp], #16
        0xD65F03C0u,                          // ret
    };
    CHECK(hex_engine_init() == HEX_OK);
    hex_engine_scratch_reset();
    hex_engine_callee_code_clear();
    auto* p3 = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(self_body)));
    CHECK(p3 != nullptr);
    std::memcpy(p3, self_body, sizeof(self_body));
    CHECK(hex_engine_callee_code_map(static_cast<uint32_t>(kCaller), static_cast<uint32_t>(kCaller >> 32u), p3, 7u) == HEX_OK);
    auto& uctx = hex::decompiler::get_user_decompile_context();
    uctx.reset();
    CHECK(hex_engine_decompile_arm64(self_body, 7u, kCaller, "f_self_rec", 10u, HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const bool has_unknown = (hex_engine_decompile_get_loss_flags() & HEX_DECOMP_LOSS_UNKNOWN_CALL_ARGS) != 0u;
    CHECK(!has_unknown);
    uctx.reset();
    hex_engine_callee_code_clear();
  }
}

static void test_wave18_vreg_fallback_and_gp2_return() {
  alignas(8) static uint8_t buf[1u << 21];
  constexpr uint32_t kRet = 0xd65f03c0u;
  const uint64_t kBase = 0x8000u;

  // Positive 1: Pure V-register AdvSIMD/Crypto fallback (FADDP scalar pairwise,
  // UMLSL three-different, SHA1H, SHA512SU0) does not abort callee analysis
  // and tracks vector reads/writes conservatively.
  {
    const uint32_t code[] = {
      0x7e30da10u,  // faddp s16, v16.2s (reads v16, writes v16)
      0x2ea7a201u,  // umlsl v1.2d, v16.2s, v7.2s (reads v1,v16,v7; writes v1)
      0x5e280803u,  // sha1h s3, s0 (reads v0; writes v3)
      0xcec08230u,  // sha512su0 v16.2d, v17.2d (reads v16,v17; writes v16)
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 5u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    // Unpassed v16/v17 read must be detected (fail closed on contract, not decode_fail).
    CHECK(!out[0].proven_gp_contract);
  }
  // Positive 2: Same V-reg fallback using only V0..V1 produces a clean proven_gp_contract.
  {
    const uint32_t code[] = {
      0x5e280801u,  // sha1h s1, s0 (reads v0, writes v1)
      0x7e30d821u,  // faddp s1, v1.2s (reads v1, writes v1)
      0xd2800020u,  // mov x0, #1
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 4u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_argc == 0u);
    CHECK(out[0].proven_vec_argc == 1u);
    CHECK(out[0].proven_gp_returns_x0);
  }
  // Positive 3: 2-GP pair return (both X0 and X1 defined on every RET) sets proven_gp_returns_x0_x1.
  {
    const uint32_t code[] = {
      0xf9400001u,  // ldr x1, [x0]
      0x91002000u,  // add x0, x0, #8
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 3u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_argc == 1u);
    CHECK(out[0].proven_gp_returns_x0);
    CHECK(out[0].proven_gp_returns_x0_x1);
  }
  // Negative 4: One path leaves X1 untouched (passthrough) -> proven_gp_returns_x0_x1 MUST be false.
  {
    const uint32_t code[] = {
      0xb4000060u,  // cbz x0, +12 (-> +0c)
      0xd2800021u,  // mov x1, #1
      0xd2800040u,  // mov x0, #2
      kRet,
      0xd2800060u,  // mov x0, #3 (X1 untouched!)
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 6u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_returns_x0);
    CHECK(!out[0].proven_gp_returns_x0_x1);
  }
  // Positive 5: SUBHN2 (opc=6, Q=1) preserves lower 64 bits of Vd -> must read vec(rd).
  {
    const uint32_t code[] = {
      0x4e216002u,  // subhn2 v2.16b, v0.8h, v1.8h (reads v0, v1, and lower half of v2)
      0xd2800020u,  // mov x0, #1
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 3u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_argc == 0u);
    CHECK(out[0].proven_vec_argc == 3u);
    CHECK(out[0].proven_gp_returns_x0);
  }
}

static void test_w28_bounded_up_local_guards() {
  using namespace hex::decompiler::ir;
  alignas(8) static uint8_t buf[1u << 21];
  constexpr uint64_t kBase = 0x50000u;
  constexpr uint32_t kRet = 0xd65f03c0u;

  // Positive 1: bounded_up_local forward loop with B.LO (bound=16, step=8) on 32-byte local frame.
  {
    const uint32_t code[] = {
      0xd10083ffu,  // sub sp, sp, #32
      0x910003ebu,  // mov x11, sp (#10312: shifted ADD reads XZR for rn=31)
      0xd2800009u,  // mov x9, #0
      0x8b09016au,  // add x10, x11, x9   (loop target: kBase + 12)
      0xf9000140u,  // str x0, [x10]
      0x91002129u,  // add x9, x9, #8
      0xf100413fu,  // cmp x9, #16
      0x54ffff83u,  // b.lo -16          (-> kBase + 12)
      0x910083ffu,  // add sp, sp, #32
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 10u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(out[0].proven_gp_argc == 1u);
    CHECK(!out[0].stack);
  }

  // Positive 2: bound < step (bound=8, step=16) with B.LO must not underflow (max_idx == 0).
  {
    const uint32_t code[] = {
      0xd10083ffu,  // sub sp, sp, #32
      0x910003ebu,  // mov x11, sp (#10312: shifted ADD reads XZR for rn=31)
      0xd2800009u,  // mov x9, #0
      0x8b09016au,  // add x10, x11, x9
      0xf9000140u,  // str x0, [x10]
      0x91004129u,  // add x9, x9, #16
      0xf100213fu,  // cmp x9, #8
      0x54ffff83u,  // b.lo -16
      0x910083ffu,  // add sp, sp, #32
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 10u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(out[0].proven_gp_contract);
    CHECK(!out[0].stack);
  }

  // Negative control: DEC_BLR inside loop body must reject bounded_up_local and fail closed.
  {
    const uint32_t code[] = {
      0xd10083ffu,  // sub sp, sp, #32
      0x910003ebu,  // mov x11, sp (#10312: shifted ADD reads XZR for rn=31)
      0xd2800009u,  // mov x9, #0
      0x8b09016au,  // add x10, x11, x9
      0xd63f0020u,  // blr x1
      0xf9000140u,  // str x0, [x10]
      0x91002129u,  // add x9, x9, #8
      0xf100413fu,  // cmp x9, #16
      0x54ffff63u,  // b.lo -20
      0x910083ffu,  // add sp, sp, #32
      kRet,
    };
    const Arm64CodeRegion regions[] = {{kBase, code, 11u}};
    const uint64_t targets[] = {kBase};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, regions, 1u, targets, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    CHECK(!out[0].proven_gp_contract);
  }
}

static void test_round1_hardening_negative_controls() {
  alignas(8) static uint8_t buf[1u << 21];
  auto run_one = [&](const uint32_t* words, uint32_t count) -> Arm64CalleeReads {
    const Arm64CodeRegion reg{0x10000ULL, words, count};
    const uint64_t tgts[1] = {0x10000ULL};
    hex::Arena arena;
    arena.init_external(buf, sizeof(buf));
    Arm64CalleeReads out[1]{};
    CHECK(analyze_arm64_callee_reads(arena, &reg, 1u, tgts, 1u, out, nullptr, 0u, nullptr) == HEX_OK);
    return out[0];
  };

  // 1) Bounded post-index loop negative controls:
  // (a) MOVZ with lsl #16 (non-zero shift) must NOT prove bounded_post.
  {
    const uint32_t w[] = {
        0xD10103FFu,  // sub sp, sp, #64
        0x910003E8u,  // mov x8, sp
        0x52A00049u,  // movz w9, #2, lsl #16 (aux != 0)
        0xF800851Fu,  // str xzr, [x8], #8
        0xD1000529u,  // sub x9, x9, #1
        0xF100013Fu,  // cmp x9, #0
        0x54FFFFA1u,  // b.ne -12 (loop)
        0x910103FFu,  // add sp, sp, #64
        0xD65F03C0u,  // ret
    };
    const auto r = run_one(w, 9u);
    CHECK(r.stack);
  }
  // (b) Intervening flag-clobbering ADDS between CMP x8, x9 and B.NE must NOT prove bounded_post.
  {
    const uint32_t w[] = {
        0xD10103FFu,  // sub sp, sp, #64
        0x910003E8u,  // mov x8, sp
        0x910103E9u,  // add x9, sp, #64
        0xF800851Fu,  // str xzr, [x8], #8
        0xEB09011Fu,  // cmp x8, x9
        0xB100054Au,  // adds x10, x10, #1 (clobbers NZCV!)
        0x54FFFFA1u,  // b.ne -12
        0x910103FFu,  // add sp, sp, #64
        0xD65F03C0u,  // ret
    };
    const auto r = run_one(w, 9u);
    CHECK(r.stack);
  }
  // (c) External branch into loop header bypassing MOVZ must NOT prove bounded_post.
  {
    const uint32_t w[] = {
        0xD10103FFu,  // sub sp, sp, #64
        0x910003E8u,  // mov x8, sp
        0xB4000040u,  // cbz x0, +8 (jumps over movz directly into loop header!)
        0x52800049u,  // movz w9, #2
        0xF800851Fu,  // str xzr, [x8], #8  <-- header has 2 branch_in edges
        0xF1000529u,  // subs x9, x9, #1
        0x54FFFFC1u,  // b.ne -8
        0x910103FFu,  // add sp, sp, #64
        0xD65F03C0u,  // ret
    };
    const auto r = run_one(w, 9u);
    CHECK(r.stack);
  }

  // 2) AES 2-reg: AESE v0.16b, v1.16b reads BOTH v0 and v1; AESMC reads v1 only.
  {
    const uint32_t w_aese[] = {0x4E284820u, 0xD65F03C0u};   // aese v0.16b, v1.16b; ret
    const auto r_aese = run_one(w_aese, 2u);
    CHECK(((r_aese.reads >> 32u) & 0x3u) == 0x3u);

    const uint32_t w_aesmc[] = {0x4E286820u, 0xD65F03C0u};  // aesmc v0.16b, v1.16b; ret
    const auto r_aesmc = run_one(w_aesmc, 2u);
    CHECK(((r_aesmc.reads >> 32u) & 0x3u) == 0x2u);
  }

  // 3) proven_gp_returns_x0 must be FALSE when x0_ret == 3u and X0 is NOT an input.
  {
    const uint32_t w[] = {
        0xB4000041u,  // cbz x1, +8 (ret with untouched X0)
        0xD2800020u,  // mov x0, #1
        0xD65F03C0u,  // ret
    };
    const auto r = run_one(w, 3u);
    CHECK(!r.proven_gp_returns_x0);
  }

  // 4) Darwin variadic non-Darwin gating negative control:
  //    Under abi_profile == 1u (DARWIN_ARM64), `_printf` is registered in known callees
  //    with reads = x0 only (0x1), so a wrapper calling `_printf` only forwards x0 (not x1).
  //    Under abi_profile == 0u (AAPCS64), `_printf` must NOT get the Darwin register-only
  //    variadic mask, so the wrapper's call to `_printf` remains unresolved and x1 is kept.
  {
    constexpr uint32_t save = 0xA9BF7BFDu;
    constexpr uint32_t restore = 0xA8C17BFDu;
    constexpr uint32_t ret = 0xD65F03C0u;
    // caller at kVa: mov x0, #1; mov x1, #2; bl kVa+0x400; ret
    const std::vector<uint32_t> caller = {
        save,
        0xD2800020u,      // mov x0, #1
        0xD2800041u,      // mov x1, #2
        bl(3u, 0x100u),   // bl kVa + 0x400
        restore,
        ret,
    };
    // callee at kVa+0x400: stp x29,x30,[sp,#-16]!; bl kVa+0x800 (_printf); ldp; ret
    const std::vector<uint32_t> callee = {
        save,
        bl(1u, 0x100u),   // bl kVa + 0x800 (_printf)
        restore,
        ret,
    };
    CHECK(hex_engine_init() == HEX_OK);
    auto run_prof = [&](uint32_t prof, bool verified = true) {
      hex_engine_scratch_reset();
      hex_engine_user_ctx_reset();
      CHECK(hex_engine_decompile_set_abi_profile(prof) == HEX_OK);
      CHECK(hex_engine_user_ctx_add_name(kVa + 0x800u, "_printf", 7u) == HEX_OK);
      if (verified) {
        auto& ctx = hex::decompiler::get_user_decompile_context();
        CHECK(ctx.add_call_proto(kVa + 0x800u, 0, hex_known_sigs::RET_UINT64, 2u | 4u, nullptr, 0) == HEX_OK);
      }
      auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(callee.size() * 4u));
      CHECK(p != nullptr);
      std::memcpy(p, callee.data(), callee.size() * 4u);
      CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0u, p, callee.size()) == HEX_OK);
      CHECK(hex_engine_decompile_arm64(caller.data(), caller.size(), kVa, "f", 1u,
                                       HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
      std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
      CHECK(hex_engine_decompile_set_abi_profile(0u) == HEX_OK);
      hex_engine_user_ctx_reset();
      hex_engine_scratch_reset();
      return out;
    };
    const std::string out_darwin = run_prof(1u);
    const std::string out_aapcs = run_prof(0u);
    CHECK(run_prof(1u, false).find("sub_100400(1)") == std::string::npos);
    CHECK(out_darwin != out_aapcs);
    CHECK(out_darwin.find("sub_100400(1)") != std::string::npos);
    CHECK(out_aapcs.find("sub_100400(1)") == std::string::npos);
  }
}

// #10312: the incoming values and flags of a wrapper are independent
// of the entry state of the function it calls.
static void test_wrapper_entry_contracts() {
  constexpr uint32_t ret = 0xd65f03c0u;
  for (uint32_t use : {0x9a010000u, 0x1e610c00u}) { // adc x0,x0,x1 / fcsel d0,d0,d1,eq
    CHECK(!prove({use, ret}).proven_gp_contract);
    CHECK(prove({0xf100001fu, use, ret}).proven_gp_contract); // cmp x0,#0
  }
  // Save X19 on only one arm, then reload on both.
  CHECK(nothing_proven(prove({0xd10043ffu, 0xb4000040u, 0xf90003f3u, 0xf94003f3u, 0x910043ffu, ret})));
  // The indexed STR can overwrite the X19 spill at X9=SP, X1=0.
  CHECK(nothing_proven(prove({0xf81f0ff3u, 0x910003e9u, 0xf8216920u, 0xf84107f3u, ret})));
  // A jump to the header can bypass the only zero initializer.
  CHECK(prove({0xd10083ffu, 0x910003ebu, 0xb4000040u, 0xd2800009u, 0x8b09016au, 0xf9000140u,
               0x91002129u, 0xf100413fu, 0x54ffff83u, 0x910083ffu, ret}).stack);
  const auto wrapper = prove({0xa9bf7bfdu, 0x91000400u, bl(2, 5), 0xa8c17bfdu, ret, ret});
  CHECK(wrapper.proven_gp_returns_x0 && !wrapper.proven_gp_passthrough_x0);
  const auto fp_wrapper = prove({0xa9bf7bfdu, 0x1e612800u, bl(2, 5), 0xa8c17bfdu, ret, ret});
  CHECK(fp_wrapper.proven_vec_ret == 64u);
  const uint32_t code[] = {0xa9bf7bfdu, bl(1, 8), 0xa8c17bfdu, ret};
  const Arm64CodeRegion region{kVa, code, 4u};
  const Arm64KnownCallee known{kVa + 32u, 3ULL << 32u, 1u, false, 0u, false, false, 1u | (2u << 2u)};
  alignas(8) static uint8_t buf[1u << 21];
  hex::Arena arena;
  arena.init_external(buf, sizeof(buf));
  Arm64CalleeReads summary{};
  CHECK(analyze_arm64_callee_reads(arena, &region, 1, &kVa, 1, &summary, nullptr, 0, nullptr, &known, 1) == HEX_OK);
  CHECK(summary.proven_gp_contract && summary.proven_vec_argc == 2);
  CHECK(summary.proven_vec_arg_bits[0] == 32 && summary.proven_vec_arg_bits[1] == 64);
}

static void test_signed_load_contract() {
  CHECK(hex_engine_init() == HEX_OK);
  for (uint32_t load : {0x39c00000u, 0x39800000u}) { // ldrsb w0 / x0, [x0]
    hex_engine_scratch_reset();
    hex_engine_user_ctx_reset();
    hex_engine_callee_code_clear();
    const uint32_t body[] = {0x91000400u, 0xd65f03c0u}; // add x0,x0,#1; ret
    auto* p = static_cast<uint32_t*>(hex_engine_scratch_alloc(sizeof(body)));
    CHECK(p != nullptr);
    std::memcpy(p, body, sizeof(body));
    CHECK(hex_engine_callee_code_map(kVa + 0x400u, 0, p, 2) == HEX_OK);
    const uint32_t caller[] = {0xa9bf7bfdu, load, bl(2, 0x100), 0xa8c17bfdu, 0xd65f03c0u};
    CHECK(hex_engine_decompile_arm64(caller, 5, kVa, "f", 1,
                                     HEX_EMIT_FLAG_SOLE_RENDERER | HEX_EMIT_FLAG_FOLD_GLOBALS) == HEX_OK);
    const std::string out(hex_engine_decompile_get_text_ptr(), hex_engine_decompile_get_text_len());
    CHECK(out.find("sub_100400(uint64_t)") != std::string::npos);
    CHECK((out.find("sub_100400((uint32_t)") != std::string::npos) == (load == 0x39c00000u));
  }
  hex_engine_callee_code_clear();
  hex_engine_scratch_reset();
}

int main() {
  test_signed_load_contract();
  test_wrapper_entry_contracts();
  test_register_reads();
  test_stack_reads();
  test_interprocedural();
  test_nonstandard_callees();
  test_missing_and_limits();
  test_callee_reads_resolve_unknown_arguments();
  test_forwarded_gp_inputs();
  test_mapped_layout();
  test_overwritten_x0();
  test_accessor_contract();
  test_map_validation();
  test_cond_tail_targets();
  test_callee_unread_tail_trimmed();
  test_trailing_unread_gp_dropped();
  test_proven_gp_contract();
  test_proven_vec_contract();
  test_proven_leaf_contract();
  test_atomic_effects_and_known_stubs();
  test_noreturn_known_callee_and_trap();
  test_x0_ret_lattice_propagation();
  test_post_index_writeback_and_named_noreturn();
  test_pac_hint_effects_and_bcond_tail_contract();
  test_transitive_noreturn_bl_stops_fallthrough();
  test_wave13_chkstk_sret_noreturn_and_neg_off();
  test_wave14_soundness_and_fp_v0_passthrough();
  test_wave15_noreturn_ssa_and_x8_callee_saved();
  test_wave16_passthrough_x0_and_true_ret_use();
  test_wave17_uniform_passthrough_self_call_and_clobber_guard();
  test_wave18_vreg_fallback_and_gp2_return();
  test_w28_bounded_up_local_guards();
  test_round1_hardening_negative_controls();
  if (g_failures) {
    std::fprintf(stderr, "%d failure(s)\n", g_failures);
    return 1;
  }
  std::puts("test_arm64_callee_reads_native: PASS");
  return 0;
}
