// Exclusive-monitor (LL/SC) retry loops in the IR C backend.
//
// A single-register LDXR/LDAXR ... STXR/STLXR + CBNZ retry loop (an atomic
// read-modify-write or compare-and-swap) is lowered to
//   old = __atomic_load_n(p, ACQUIRE|RELAXED);
//   status = !__atomic_compare_exchange_n(p, &old, new, weak, combined_order, load_order);
// Anything that is not exactly that idiom keeps the diagnostic lowering, which
// the validator rejects (see analyze_llsc_loops in ir_c_backend.cpp).
//
// The words below come from clang --target=aarch64-linux-gnu -O2
// -mno-outline-atomics (source in the comments) and from hand-written asm.
#include <cstdlib>
#define CHECK_LL(c) do { if (!(c)) { std::fprintf(stderr, "LL/SC assertion failed: %s line %d\n", #c, __LINE__); std::abort(); } } while (0)
#include <cstdint>
#include <cstdio>
#include <string>

#include "decompiler/ir/ir_decompile.hpp"

using namespace hex::decompiler::ir;

namespace {

alignas(64) uint8_t scratch[16 * 1024 * 1024];
alignas(64) uint8_t out_buf[8 * 1024 * 1024];

struct Out {
  bool ok = false;
  bool validate_rejected = false;
  bool ssa_rejected = false;
  uint32_t unhandled = 0u;
  std::string text;
  bool display_marked = false;
};

template <size_t N>
Out run_as(const uint32_t (&words)[N], IrV2OutputIntent intent) {
  hex::Arena a, b;
  a.init_fixed(out_buf, sizeof(out_buf));
  b.init_fixed(scratch, sizeof(scratch));
  IrV2Inputs in{};
  in.words = words;
  in.word_count = N;
  in.base_addr = 0x1000u;
  in.output_intent = intent;
  IrV2Result out{};
  const HexStatus st = decompile_arm64_ir_v2(a, b, in, &out);
  Out r;
  r.ok = (st == HEX_OK && out.failed_stage == IRV2_OK);
  r.validate_rejected = (out.failed_stage == IRV2_VALIDATE && !out.validate.ok);
  r.ssa_rejected = (st == HEX_ERR_UNSUPPORTED && out.failed_stage == IRV2_SSA);
  r.unhandled = out.validate.unhandled_op_count;
  if (out.text && out.text_len != 0u) r.text.assign(out.text, out.text_len);
  r.display_marked = intent == IrV2OutputIntent::Display && r.ok && r.unhandled != 0u &&
                     (out.loss_flags & HEX_DECOMP_LOSS_UNSUPPORTED_INSN) != 0u &&
                     r.text.find("/* unresolved: __hex_ldxr/stxr/clrex") != std::string::npos;
  return r;
}

// Display shows an access that is not the idiom as a named helper with the loss
// flag. The fail-closed contract is the Recompile result of the same words.
template <size_t N>
Out run(const uint32_t (&words)[N]) {
  const Out shown = run_as(words, IrV2OutputIntent::Display);
  if (shown.ok && shown.unhandled == 0u) return shown;
  Out strict = run_as(words, IrV2OutputIntent::Recompile);
  strict.display_marked = shown.display_marked;
  return strict;
}

bool has(const Out& o, const char* s) { return o.text.find(s) != std::string::npos; }

// The idiom is lowered and the result carries no diagnostic helper.
void expect_lowered(const Out& o) {
  CHECK_LL(o.ok && o.unhandled == 0u);
  CHECK_LL(has(o, "__atomic_load_n("));
  CHECK_LL(has(o, "__atomic_compare_exchange_n("));
  CHECK_LL(!has(o, "__hex_"));
}

// Fail closed: the diagnostic helper is printed and the validator rejects it.
void expect_rejected(const Out& o) {
  CHECK_LL(!o.ok);
  CHECK_LL(o.validate_rejected && o.unhandled != 0u);
  CHECK_LL(has(o, "__hex_exclusive_"));
  CHECK_LL(o.display_marked);
}

}  // namespace

int main() {
  {
    // uint32_t f(uint32_t* p, uint32_t v) { return __atomic_fetch_add(p, v, __ATOMIC_SEQ_CST); }
    // ldaxr w8,[x0]; add w9,w8,w1; stlxr w10,w9,[x0]; cbnz w10,loop; mov w0,w8; ret
    const uint32_t w[] = {0x885ffc08u, 0x0b010109u, 0x880afc09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "do {") && has(o, "while ("));
    CHECK_LL(has(o, "(uint32_t*)"));
    CHECK_LL(has(o, "__ATOMIC_ACQUIRE"));   // LDAXR
    CHECK_LL(has(o, "__ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE")); // paired LDAXR/STLXR
    CHECK_LL(!has(o, "__ATOMIC_SEQ_CST"));
  }
  {
    // __atomic_fetch_add(p, 1, __ATOMIC_RELAXED): ldxr/stxr, no ordering.
    const uint32_t w[] = {0x885f7c08u, 0x11000509u, 0x880a7c09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "__ATOMIC_RELAXED, __ATOMIC_RELAXED"));
    CHECK_LL(!has(o, "__ATOMIC_ACQUIRE") && !has(o, "__ATOMIC_RELEASE"));
  }
  {
    // uint8_t f(uint8_t* p, uint8_t v) { return __atomic_fetch_or(p, v, __ATOMIC_ACQUIRE); }
    // ldaxrb w8,[x0]; orr w9,w8,w1; stxrb w10,w9,[x0]; cbnz ...
    const uint32_t w[] = {0x085ffc08u, 0x2a010109u, 0x080a7c09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "(uint8_t*)") && has(o, "__ATOMIC_ACQUIRE, __ATOMIC_ACQUIRE") && !has(o, "__ATOMIC_RELEASE"));
  }
  {
    // uint16_t f(uint16_t* p, uint16_t v) { return __atomic_fetch_and(p, v, __ATOMIC_RELEASE); }
    // ldxrh w8,[x0]; and w9,w8,w1; stlxrh w10,w9,[x0]; cbnz ...
    const uint32_t w[] = {0x485f7c08u, 0x0a010109u, 0x480afc09u, 0x35ffffaau, 0x2a0803e0u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "(uint16_t*)") && has(o, "__ATOMIC_RELEASE, __ATOMIC_RELAXED") && !has(o, "__ATOMIC_ACQUIRE"));
  }
  {
    // uint64_t f(uint64_t* p, uint64_t v) { return __atomic_fetch_sub(p, v, __ATOMIC_ACQ_REL); }
    // mov x8,x0; ldaxr x0,[x8]; sub x9,x0,x1; stlxr w10,x9,[x8]; cbnz w10,<ldaxr>; ret
    const uint32_t w[] = {0xaa0003e8u, 0xc85ffd00u, 0xcb010009u, 0xc80afd09u, 0x35ffffaau, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "(uint64_t*)") && has(o, "__ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE"));
  }
  {
    // __atomic_exchange_n whose result is unused: ldaxr wzr,[x0]; stlxr w8,w1,[x0]; cbnz w8,loop.
    // The load still happens (it supplies the CAS expected value).
    const uint32_t w[] = {0x885ffc1fu, 0x8808fc01u, 0x35ffffc8u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "__ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE"));
  }
  {
    // int f(uint32_t* p, uint32_t e, uint32_t d) { return __atomic_compare_exchange_n(p,&e,d,0,SEQ,SEQ); }
    // loop: ldaxr w8,[x0]; cmp w8,w1; b.ne fail; stlxr w8,w2,[x0]; cbnz w8,loop;
    //       mov w0,#1; ret; fail: mov w0,wzr; clrex; ret
    // The CAS form spans two blocks and its failure path ends in CLREX.
    const uint32_t w[] = {0x885ffc08u, 0x6b01011fu, 0x540000a1u, 0x8808fc02u, 0x35ffff88u,
                          0x52800020u, 0xd65f03c0u, 0x2a1f03e0u, 0xd5033f5fu, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "__ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE"));
    CHECK_LL(has(o, "return 0;") && has(o, "return 1;"));
    CHECK_LL(!has(o, "clrex"));  // no monitor state in C: the CLREX is dropped
  }
  {
    // 32-bit CAS with an in/out `expected` (clang -O2): same loop with relaxed orders.
    const uint32_t w[] = {0xb9400029u, 0x885f7c08u, 0x6b09011fu, 0x540000c1u, 0x880a7c02u, 0x35ffff8au,
                          0x52800020u, 0x360000a0u, 0x14000005u, 0x2a1f03e0u, 0xd5033f5fu, 0x37000040u,
                          0xb9000028u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "__ATOMIC_RELAXED") && !has(o, "__ATOMIC_ACQUIRE") && !has(o, "__ATOMIC_RELEASE"));
  }
  {
    // Same in/out CAS contract with full 64-bit X registers and 8-byte memory.
    const uint32_t w[] = {0xf9400029u, 0xc85f7c08u, 0xeb09011fu, 0x540000c1u, 0xc80a7c02u, 0x35ffff8au,
                          0x52800020u, 0x360000a0u, 0x14000005u, 0x2a1f03e0u, 0xd5033f5fu, 0x37000040u,
                          0xf9000028u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(has(o, "(uint64_t*)") && has(o, "__ATOMIC_RELAXED"));
  }
  {
    // A CLREX after a recognized loop is dropped; every exclusive access is accounted for.
    // loop: ldxr w8,[x0]; add w9,w8,#1; stxr w10,w9,[x0]; cbnz w10,loop; clrex; mov w0,w8; ret
    const uint32_t w[] = {0x885f7c08u, 0x11000509u, 0x880a7c09u, 0x35ffffaau, 0xd5033f5fu, 0x2a0803e0u, 0xd65f03c0u};
    const Out o = run(w);
    expect_lowered(o);
    CHECK_LL(!has(o, "clrex"));
  }

  // ---- Irregular shapes: every one keeps the rejected diagnostic form ----
  {
    // A plain store inside the loop (the memory token chain is broken).
    const uint32_t w[] = {0x885ffc08u, 0xb9000048u, 0x11000509u, 0x880afc09u, 0x35ffff8au, 0x2a0803e0u, 0xd65f03c0u};
    expect_rejected(run(w));
  }
  {
    // The store status is also returned (read outside the branch).
    const uint32_t w[] = {0x885ffc08u, 0x11000509u, 0x880afc09u, 0x35ffffaau, 0x2a0a03e0u, 0xd65f03c0u};
    expect_rejected(run(w));
  }
  {
    // A single attempt: the status is returned, nothing retries.
    const uint32_t w[] = {0x885f7c08u, 0x11000509u, 0x880a7c09u, 0x2a0a03e0u, 0xd65f03c0u};
    expect_rejected(run(w));
  }
  {
    // On failure control goes somewhere other than the load.
    const uint32_t w[] = {0x885f7c08u, 0x11000509u, 0x880a7c09u, 0x3500004au, 0xd65f03c0u, 0x12800000u, 0xd65f03c0u};
    expect_rejected(run(w));
  }
  {
    // The address register changes between LDXR and STXR.
    // At the function entry, X0 is also carried around the back edge into
    // block 0, which has no PHI: the SSA stage refuses it first (stable ID
    // PR10016-ENTRY-LOOP). Behind a NOP the loop has its PHIs and the
    // irregular shape keeps the rejected diagnostic form.
    const uint32_t w[] = {0x885f7c08u, 0x91001000u, 0x880a7c08u, 0x35ffffaau, 0xd65f03c0u};
    const Out o = run(w);
    CHECK_LL(!o.ok && o.ssa_rejected);
    const uint32_t wn[] = {0xd503201fu, 0x885f7c08u, 0x91001000u, 0x880a7c08u, 0x35ffffaau, 0xd65f03c0u};
    expect_rejected(run(wn));
  }
  {
    // LDXP/STXP pair loop is not an idiom this lowering handles.
    const uint32_t w[] = {0xc87f2408u, 0x91000508u, 0xc82a2408u, 0x35ffffaau, 0xd65f03c0u};
    expect_rejected(run(w));
  }
  {
    // Access size differs: ldxr w8 / stxrb.
    const uint32_t w[] = {0x885f7c08u, 0x11000509u, 0x080a7c09u, 0x35ffffaau, 0xd65f03c0u};
    expect_rejected(run(w));
  }
  {
    // A call between the load and the store.
    // At the function entry the call's X0 clobber is carried around the back
    // edge into block 0 and the next LDXR reads X0, so the SSA stage refuses
    // it first (stable ID PR10016-ENTRY-LOOP). Behind a NOP (the BL is
    // re-targeted to the same callee) it keeps the rejected diagnostic form.
    const uint32_t w[] = {0x885f7c08u, 0x97ffffd7u, 0x880a7c08u, 0x35ffffaau, 0xd65f03c0u};
    const Out o = run(w);
    CHECK_LL(!o.ok && o.ssa_rejected);
    const uint32_t wn[] = {0xd503201fu, 0x885f7c08u, 0x97ffffd6u, 0x880a7c08u, 0x35ffffaau, 0xd65f03c0u};
    expect_rejected(run(wn));
  }
  {
    // A recognized loop followed by an unpaired STXR: the whole function stays rejected.
    const uint32_t w[] = {0x885f7c08u, 0x11000509u, 0x880a7c09u, 0x35ffffaau, 0x880b7c29u, 0xd5033f5fu, 0xd65f03c0u};
    const Out o = run(w);
    expect_rejected(o);
    CHECK_LL(has(o, "__hex_clrex("));  // the CLREX is not dropped in a mixed function
  }
  {
    // CLREX between the load and the store clears the monitor: store cannot pair.
    const uint32_t w[] = {0x885f7c08u, 0xd5033f5fu, 0x880a7c08u, 0x35ffffaau, 0xd65f03c0u};
    const Out o = run(w);
    expect_rejected(o);
    CHECK_LL(has(o, "__hex_clrex("));
  }
  {
    // CLREX alone is a live monitor effect, not an empty function body.
    const uint32_t w[] = {0xd5033f5fu, 0xd65f03c0u};
    const Out o = run(w);
    CHECK_LL(!o.ok && has(o, "__hex_clrex("));
  }
  std::puts("test_arm64_llsc_native: ALL PASS");
  return 0;
}
