#!/usr/bin/env python3
"""
Z3 SMT-LIB2 (QF_BV) Equivalence Proof + Production Matcher Conformance Harness
for IR Cast Collapse, Modular Negative-Offset Normalization, and Shift-Based
Sign-Extension Folding.

Uses the `z3` CLI directly (no Python z3-solver binding required) AND compiles
and runs a small C++20 verification probe linked directly against the ACTUAL
production C++ implementation (`c_printer.cpp`, `ir_expr_simplify.cpp`,
`ir_c_backend.cpp`) so any drift between production matcher preconditions and
the SMT-proved domain immediately fails CI (per docs/REWRITE_PROOF_POLICY.md).

Covers:
  1. Exhaustive GP integer cast collapse across ALL 1,000 triples
     (w_src, s_src, w_mid, s_mid, w_out, s_out) for widths {8, 16, 32, 64, 128}:
     - Z3 proves exact equivalence/non-equivalence for every triple.
     - Production `print_c_function` is executed on every triple; EVERY triple
       collapsed by production MUST be Z3-UNSAT, and EVERY Z3-SAT triple MUST
       NOT be collapsed by production.
     - Also verifies Rules 4a (300 configs) and 4b (50 configs) + 3 explicit
       Rule 4b negative controls.
  2. Production `simplify_ir_expressions` shift-pair sign-extension matcher:
     - Runs production matcher on a grid of (w, s1, s2) including mismatched
       shifts, invalid widths, and boundary shift counts.
     - Every rewrite `OP_ASR(OP_SHL(x, s1), s2) -> OP_SEXT(x, sb)` actually
       performed by production is proved UNSAT in Z3, and all unsound pairs
       are verified rejected.
  3. Production `run_ir_c_backend` modular negative-offset normalization:
     - Runs production backend + printer on `OP_ADD(x, c)` and `OP_SUB(x, c)`
       for w in {32, 64} across inside-range and boundary-outside constants.
     - Every emitted `(emitted_op, emitted_k)` is proved bit-equivalent to
       `(orig_op, c)` mod 2^w in Z3, and the full range k in [1, 0x100000] is
       universally proved in Z3.

  4. Display-only conditional-compare/CSET projection: check every emitted
     comparison over the finite width/condition/immediate/polarity matrix
     against architectural NZCV semantics and prove its typed comparison
     over the entire operand domain. No assumed source C argument types.

Usage:
  python3 tools/validation/cast-expr-simplify-proof.py
"""
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]

PROBE_CPP = r'''
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include <string>

#include <hex_core/hex_core.hpp>

#include "decompiler/ir/ir_c_backend.hpp"
#include "decompiler/ir/c_printer.hpp"
#include "decompiler/ir/ir_expr_simplify.hpp"
#include "decompiler/ir/ir_ssa.hpp"
#include "decompiler/ir/ir_ssa_sccp.hpp"
#include "decompiler/ir/ir_global_display.hpp"

using namespace hex::decompiler::ir;

static CType make_gp_ctype(uint16_t bits, bool is_signed) {
  return is_signed ? CType::i(bits) : CType::u(bits);
}

static const char* gp_cast_token(uint16_t bits, bool is_signed) {
  switch (bits) {
    case 8u: return is_signed ? "(int8_t)" : "(uint8_t)";
    case 16u: return is_signed ? "(int16_t)" : "(uint16_t)";
    case 32u: return is_signed ? "(int32_t)" : "(uint32_t)";
    case 64u: return is_signed ? "(int64_t)" : "(uint64_t)";
    case 128u: return is_signed ? "(__int128)" : "(unsigned __int128)";
    default: return "";
  }
}

// REG-DISPLAY-ZERO: deliberately disagree with the variable annotation.
// The emitted parameter declaration determines whether a cast truncates.
static void probe_zero_tests() {
  static uint8_t ast[32768], out[262144];
  const CCmpOp ops[] = {CCMP_EQ, CCMP_NE, CCMP_LT};
  for (unsigned compact = 0; compact <= 1; ++compact)
  for (unsigned bits = 8; bits <= 64; bits *= 2)
  for (unsigned sign = 0; sign <= 1; ++sign)
  for (unsigned width = 32; width <= 64; width *= 2)
  for (unsigned op = 0; op < 3; ++op)
  for (unsigned rhs = 0; rhs <= 1; ++rhs) {
    hex::Arena aa, oa;
    aa.init_fixed(ast, sizeof(ast)); oa.init_fixed(out, sizeof(out));
    CAstBuilder b(&aa);
    CDecl param = b.make_decl("x", make_gp_ctype(bits, sign));
    CExpr* cast = b.make_cast(CType::u(width), b.make_var("x", CType::u(8)));
    cast->flags |= kCExprFlagKeepCast;
    CStmt* ret = b.make_return(b.make_compare(ops[op], cast, b.make_const_int(rhs)));
    CFuncAst fn{};
    fn.name = "zero_test"; fn.ret_type = CType::i(32);
    fn.params = &param; fn.param_count = 1; fn.body = b.make_block(&ret, 1);
    CPrinterOptions opts{};
    opts.compact_zero_tests = compact;
    const auto r = print_c_function(oa, fn, opts);
    const char* start = r.ok && r.text ? strstr(r.text, "return ") : nullptr;
    const char* end = start ? strchr(start, ';') : nullptr;
    if (!end) { fprintf(stderr, "zero test missing"); return; }
    printf("ZERO %u %u %u %u %u %u | %.*s\n", compact, bits, sign, width, op, rhs,
           (int)(end-start-7), start+7);
  }
}

static void probe_cast_collapse() {
  static uint8_t ast_mem[256 * 1024];
  static uint8_t pr_mem[256 * 1024];
  const uint16_t widths[5] = {8u, 16u, 32u, 64u, 128u};

  for (int si = 0; si < 5; ++si) {
    for (int ss = 0; ss < 2; ++ss) {
      for (int mi = 0; mi < 5; ++mi) {
        for (int ms = 0; ms < 2; ++ms) {
          for (int oi = 0; oi < 5; ++oi) {
            for (int os = 0; os < 2; ++os) {
              hex::Arena ast_arena;
              hex::Arena pr_arena;
              ast_arena.init_fixed(ast_mem, sizeof(ast_mem));
              pr_arena.init_fixed(pr_mem, sizeof(pr_mem));
              CAstBuilder b(&ast_arena);

              const CType t_src = make_gp_ctype(widths[si], ss != 0);
              const CType t_mid = make_gp_ctype(widths[mi], ms != 0);
              const CType t_out = make_gp_ctype(widths[oi], os != 0);

              CDecl params[1]{};
              params[0] = b.make_decl(hex::StringView("x", 1u), t_src);

              CExpr* vx = b.make_var(hex::StringView("x", 1u), t_src);
              CExpr* mid_cast = b.make_cast(t_mid, vx);
              mid_cast->flags |= kCExprFlagKeepCast;
              CExpr* out_cast = b.make_cast(t_out, mid_cast);
              out_cast->flags |= kCExprFlagKeepCast;

              CStmt* stmts[1] = {b.make_return(out_cast)};
              CStmt* body = b.make_block(stmts, 1u);

              CFuncAst fn{};
              fn.name = hex::StringView("probe_fn", 8u);
              fn.ret_type = t_out;
              fn.params = params;
              fn.param_count = 1u;
              fn.body = body;

              CPrinterOptions opts{};
              opts.emit_function_header = true;
              opts.elide_redundant_casts = true;
              const CPrintResult pr = print_c_function(pr_arena, fn, opts);
              if (!pr.ok || !pr.text) {
                fprintf(stderr, "PROBE_PRINT_FAIL\n");
                return;
              }
              const char* ret_pos = strstr(pr.text, "return ");
              if (!ret_pos) {
                fprintf(stderr, "PROBE_NO_RET\n");
                return;
              }
              const char* semi = strchr(ret_pos, ';');
              char expr_buf[256]{};
              const size_t n = semi ? static_cast<size_t>(semi - (ret_pos + 7)) : 0u;
              if (n >= sizeof(expr_buf)) {
                fprintf(stderr, "PROBE_LONG_EXPR\n");
                return;
              }
              memcpy(expr_buf, ret_pos + 7, n);
              expr_buf[n] = '\0';

              const char* out_tok = gp_cast_token(widths[oi], os != 0);
              const char* mid_tok = gp_cast_token(widths[mi], ms != 0);
              char expect_two[128]{};
              char expect_one[128]{};
              snprintf(expect_two, sizeof(expect_two), "%s%sx", out_tok, mid_tok);
              snprintf(expect_one, sizeof(expect_one), "%sx", out_tok);

              int collapsed = -1;
              if (strcmp(expr_buf, expect_two) == 0) {
                collapsed = 0;
              } else if (strcmp(expr_buf, expect_one) == 0 || strcmp(expr_buf, "x") == 0) {
                collapsed = 1;
              } else {
                char expect_two_p[128]{};
                snprintf(expect_two_p, sizeof(expect_two_p), "%s(%sx)", out_tok, mid_tok);
                if (strcmp(expr_buf, expect_two_p) == 0) {
                  collapsed = 0;
                } else {
                  fprintf(stderr, "UNEXPECTED_CAST_EXPR %u %d %u %d %u %d: [%s]\n",
                          widths[si], ss, widths[mi], ms, widths[oi], os, expr_buf);
                  return;
                }
              }
              printf("CAST %u %d %u %d %u %d %d\n",
                     widths[si], ss, widths[mi], ms, widths[oi], os, collapsed);
            }
          }
        }
      }
    }
  }
}

// Symbolically execute MaskedWord, including its admission predicate.
struct Symbol {
  std::string s;
  Symbol(uint64_t n) : s("(_ bv" + std::to_string(n) + " 64)") {}
  Symbol(std::string t) : s(t) {}
  Symbol operator~() const { return Symbol("(bvnot " + s + ")"); }
  Symbol operator&(Symbol b) const { return Symbol("(bvand " + s + " " + b.s + ")"); }
  Symbol operator|(Symbol b) const { return Symbol("(bvor " + s + " " + b.s + ")"); }
  std::string operator!=(Symbol b) const { return "(distinct " + s + " " + b.s + ")"; }
  std::string operator==(Symbol b) const { return "(= " + s + " " + b.s + ")"; }
};

// REG-SCCP-EDGE. Lift a real diamond. Replay the production worklist with
// both possible predicate outcomes and distinct operands. An unknown test
// must join equal values but must preserve a conflicting PHI.
static void probe_sccp() {
  static uint8_t scratch[1024 * 1024];
  hex::Arena arena;
  arena.init_fixed(scratch, sizeof(scratch));
  const uint32_t code[] = {0xd2800028, 0xd2800c60, 0xb4000048, 0xd2800540, 0xd65f03c0};
  SsaFunction f{};
  if (build_arm64_ssa(arena, code, 5, 0x1000, nullptr, &f) != HEX_OK || f.num_blocks != 3) abort();
  uint32_t* facts = arena.alloc<uint32_t>(f.num_insts);
  auto& term = f.terms[0];
  const auto test = term.val;
  auto& phi = f.insts[f.terms[2].val];
  const auto saved = phi;
  if (!facts || phi.op != OP_PHI || phi.phi_cnt != 2) abort();
  // The optional plan cannot leave a partially rewritten PHI on exhaustion.
  hex::Arena tiny;
  uint8_t short_buffer[24];
  tiny.init_fixed(short_buffer, sizeof(short_buffer));
  if (sccp::propagate(tiny, f, facts) || tiny.used() || phi.op != OP_PHI) abort();
  auto& other = f.insts[f.phi_args[phi.phi_off + 1].val];
  if (other.op != OP_CONST || other.imm != 42 || f.insts[test].op != OP_CONST) abort();
  auto run = [&](uint64_t x, bool known, bool equal) {
    phi = saved;
    term.val = known ? test : kNoVal;
    f.insts[test].imm = x;
    other.imm = equal ? 99 : 42;
    if (!sccp::propagate(arena, f, facts)) {
      if (phi.op != OP_PHI) abort();
      return -1;
    }
    if (phi.op != OP_CONST || phi.width != 64 || phi.phi_cnt || (phi.imm != 99 && phi.imm != 42)) abort();
    return phi.imm == 99 ? 1 : 0;
  };
  for (unsigned w : {32u, 64u})
  for (int bit = -1; bit < int(w); ++bit)
  for (unsigned cond : {0u, 1u}) {
    term.width = w;
    term.op = bit < 0 ? TERM_COND_ZERO : TERM_COND_BIT;
    term.bit_pos = bit < 0 ? 0 : bit;
    term.cond = cond;
    const int zero = run(0, true, false);
    const int nonzero = run(1ULL << term.bit_pos, true, false);
    if (run(0, false, true) != 1 || run(0, false, false) != -1) abort();
    auto decision = sccp::takes_branch(term, Symbol("x"));
    printf("SCCP %u %d %u %d %d | %s\n", w, bit, cond, zero, nonzero, decision.c_str());
  }
}

// INSERT_MASKED_WORD

static void probe_demanded_bits() {
  using Step = MaskedWord<Symbol>;
  const IrOp ops[] = {OP_AND, OP_OR, OP_XOR};
  Step::Known k{Symbol("zero"), Symbol("one")};
  for (unsigned i = 0; i < 3; ++i) {
    Step producer{ops[i], Symbol("m")};
    auto out = producer.forward(k);
    for (unsigned j = 0; j < 2; ++j) {
      Step consumer{ops[j], Symbol("n")};
      auto ok = producer.redundant(k, consumer.demanded() & Symbol("width"));
      printf("BITS %u %u | %s | %s | %s\n", i, j, out.zero.s.c_str(), out.one.s.c_str(), ok.c_str());
    }
  }
}

static void probe_shift_sext() {
  const uint8_t widths[3] = {16u, 32u, 64u};
  const uint64_t shifts[12] = {0u, 1u, 7u, 8u, 15u, 16u, 24u, 31u, 32u, 48u, 56u, 63u};

  for (int wi = 0; wi < 3; ++wi) {
    const uint8_t w = widths[wi];
    for (int i1 = 0; i1 < 12; ++i1) {
      for (int i2 = 0; i2 < 12; ++i2) {
        const uint64_t s1 = shifts[i1];
        const uint64_t s2 = shifts[i2];

        IrInst insts[8]{};
        insts[0].block = 0u; insts[0].op = OP_PARAM; insts[0].width = w;
        insts[0].reg_class = REG_CLASS_GP; insts[0].slot = 0u;

        insts[1].block = 0u; insts[1].op = OP_CONST; insts[1].width = w;
        insts[1].reg_class = REG_CLASS_GP; insts[1].imm = s1;

        insts[2].block = 0u; insts[2].op = OP_SHL; insts[2].width = w;
        insts[2].reg_class = REG_CLASS_GP; insts[2].src0 = 0u; insts[2].src1 = 1u;

        insts[3].block = 0u; insts[3].op = OP_CONST; insts[3].width = w;
        insts[3].reg_class = REG_CLASS_GP; insts[3].imm = s2;

        insts[4].block = 0u; insts[4].op = OP_ASR; insts[4].width = w;
        insts[4].reg_class = REG_CLASS_GP; insts[4].src0 = 2u; insts[4].src1 = 3u;

        uint32_t inst_count = 5u;
        BlockTerm terms[1]{};
        terms[0].op = TERM_RET;
        terms[0].val = 4u;

        ExprSimplifyConfig cfg{};
        ExprSimplifyStats stats{};
        simplify_ir_expressions(insts, &inst_count, 8u, terms, 1u, &cfg, nullptr, &stats);

        const IrInst& out_ins = insts[4];
        const int rewritten = (out_ins.op == OP_SEXT && out_ins.src0 == 0u) ? 1 : 0;
        const uint64_t sb = rewritten ? out_ins.imm : 0ULL;
        printf("SEXT %u %llu %llu %d %llu\n",
               w, static_cast<unsigned long long>(s1),
               static_cast<unsigned long long>(s2), rewritten,
               static_cast<unsigned long long>(sb));
      }
    }
  }
}

static void probe_neg_offset() {
  static uint8_t out_mem[256 * 1024];
  static uint8_t scr_mem[256 * 1024];

  const uint64_t vals32[] = {
      0ULL, 1ULL, 0x100000ULL, 0x100001ULL, 0x7fffffffULL, 0x80000000ULL,
      0xffefffffULL, 0xfff00000ULL, 0xfffffff0ULL, 0xffffffffULL};
  const uint64_t vals64[] = {
      0ULL, 1ULL, 0x100000ULL, 0x100001ULL, 0x7fffffffULL, 0x80000000ULL,
      0xffffffffULL, 0xffffffffffefffffULL, 0xfffffffffff00000ULL,
      0xfffffffffffffff0ULL, 0xffffffffffffffffULL};

  auto run_one = [&](uint8_t w, IrOp op, uint64_t c) {
    hex::Arena out_arena;
    hex::Arena scr_arena;
    out_arena.init_fixed(out_mem, sizeof(out_mem));
    scr_arena.init_fixed(scr_mem, sizeof(scr_mem));

    IrInst insts[8]{};
    insts[0].block = 0u; insts[0].op = OP_PARAM; insts[0].width = w;
    insts[0].reg_class = REG_CLASS_GP; insts[0].slot = 0u; insts[0].pc = 0x2000ULL;

    insts[1].block = 0u; insts[1].op = OP_CONST; insts[1].width = w;
    insts[1].reg_class = REG_CLASS_GP; insts[1].imm = c; insts[1].pc = 0x2004ULL;

    insts[2].block = 0u; insts[2].op = op; insts[2].width = w;
    insts[2].reg_class = REG_CLASS_GP; insts[2].src0 = 0u; insts[2].src1 = 1u; insts[2].pc = 0x2008ULL;

    uint32_t inst_count = 3u;
    BlockTerm terms[1]{};
    terms[0].op = TERM_RET;
    terms[0].val = 2u;
    terms[0].pc = 0x200cULL;

    const uint64_t block_addrs[1] = {0x2000ULL};
    IrCBackendInput in{};
    in.insts = insts;
    in.io_inst_count = &inst_count;
    in.inst_cap = 8u;
    in.block_terms = terms;
    in.block_count = 1u;
    in.entry_block = 0u;
    in.block_addrs = block_addrs;

    IrCBackendConfig cfg{};
    cfg.ret_type = CType::u(w);
    cfg.printer.emit_function_header = true;
    cfg.printer.elide_redundant_casts = true;

    const IrCBackendResult res = run_ir_c_backend(out_arena, scr_arena, in, cfg);
    if (!res.ok || !res.printed.ok || !res.printed.text) {
      fprintf(stderr, "BACKEND_FAIL w=%u c=%llu\n", w, static_cast<unsigned long long>(c));
      return;
    }
    const char* ret_pos = strstr(res.printed.text, "return ");
    if (!ret_pos) {
      fprintf(stderr, "BACKEND_NO_RET\n");
      return;
    }
    const char* semi = strchr(ret_pos, ';');
    char expr_buf[256]{};
    const size_t n = semi ? static_cast<size_t>(semi - (ret_pos + 7)) : 0u;
    if (n >= sizeof(expr_buf)) {
      fprintf(stderr, "PROBE_NEGOFF_LONG_EXPR\n");
      return;
    }
    memcpy(expr_buf, ret_pos + 7, n);
    expr_buf[n] = '\0';
    printf("NEGOFF %u %s %llu | %s\n",
           w, (op == OP_ADD ? "add" : "sub"),
           static_cast<unsigned long long>(c), expr_buf);
  };

  for (uint64_t c : vals32) {
    run_one(32u, OP_ADD, c);
    run_one(32u, OP_SUB, c);
  }
  for (uint64_t c : vals64) {
    run_one(64u, OP_ADD, c);
    run_one(64u, OP_SUB, c);
  }
}

// REG-ADDS-W-GE: run the real expression builder and C printer.
static void probe_adds() {
  static uint8_t out[262144], scratch[262144];
  struct FlagCase { IrOp op; unsigned cc; uint64_t rhs = 0; };
  const FlagCase cases[] = {{OP_FLAG_ADD, 10}, {OP_FLAG_ADD, 11}, {OP_FLAG_ADD, 0},
                            {OP_FLAG_ADD, 2}, {OP_FLAG_SUB, 4}, {OP_FLAG_TST, 1},
                            {OP_FLAG_ADD, 0, 1}, {OP_FLAG_ADD, 0, 0x7fffffff},
                            {OP_FLAG_ADD, 0, 0x80000000}, {OP_FLAG_ADD, 0, 0x100000001ULL}};
  for (auto [op, cc, rhs] : cases) {
    hex::Arena oa, sa;
    oa.init_fixed(out, sizeof(out)); sa.init_fixed(scratch, sizeof(scratch));
    IrInst ins[8]{};
    for (unsigned i=0; i<5; ++i) {
      ins[i].src0 = ins[i].src1 = ins[i].src2 = ins[i].mem_token = kNoVal;
      ins[i].op = OP_PARAM; ins[i].reg_class = REG_CLASS_GP;
      ins[i].slot = i; ins[i].width = 64; ins[i].pc = 0x1000 + i*4;
    }
    if (rhs) { ins[1].op = OP_CONST; ins[1].imm = rhs; }
    ins[4].op = op; ins[4].reg_class = REG_CLASS_FLAGS;
    ins[4].width = 32; ins[4].src0 = 0; ins[4].src1 = 1;
    ins[5] = ins[3]; ins[5].op = OP_SELECT; ins[5].src0 = 4;
    ins[5].src1 = 2; ins[5].src2 = 3; ins[5].subop = cc;
    uint32_t count = 6;
    BlockTerm t{}; t.op = TERM_RET; t.val = 5; t.pc = 0x1040;
    const uint64_t addr = 0x1000;
    IrCBackendInput it{};
    it.insts = ins; it.io_inst_count = &count; it.inst_cap = 8;
    it.block_terms = &t; it.block_count = 1; it.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.display_abi_gaps = true; cfg.ret_type = CType::u(64);
    cfg.printer.emit_function_header = true; cfg.printer.elide_redundant_casts = true;
    const auto r = run_ir_c_backend(oa, sa, it, cfg);
    const char* ret = r.ok && r.printed.ok ? strstr(r.printed.text, "return ") : nullptr;
    const char* end = ret ? strchr(ret, ';') : nullptr;
    if (!end) { fprintf(stderr, "ADDS output missing"); return; }
    printf("%s %u | %.*s\n", cc >= 10 ? "ADDS" : "WORD", cc, (int)(end-ret-7), ret+7);
  }
}

static void probe_ccmp_cset() {
  static uint8_t out_mem[256 * 1024], scr_mem[256 * 1024];
  // Full condition pair, immediate, select polarity, and independent width
  // combinations for exactly the pure-input display matcher.
  const uint8_t conditions[] = {0, 1, 2, 3, 8, 9, 10, 11, 12, 13};
  const uint8_t widths[] = {32, 64};
  for (uint8_t gwidth : widths) for (uint8_t hwidth : widths)
  for (uint8_t gate : conditions) for (uint8_t hit : conditions)
  for (uint8_t imm = 0; imm < 16; ++imm) for (uint8_t polarity = 0; polarity < 2; ++polarity) {
    hex::Arena oa, sa;
    oa.init_fixed(out_mem, sizeof(out_mem));
    sa.init_fixed(scr_mem, sizeof(scr_mem));
    IrInst ins[12]{};
    for (uint32_t i = 0; i < 11u; ++i) {
      ins[i].src0 = ins[i].src1 = ins[i].src2 = ins[i].mem_token = kNoVal;
      ins[i].block = 0;
      ins[i].reg_class = REG_CLASS_GP;
      ins[i].width = 32;
      ins[i].pc = 0x1000u + i*4u;
    }
    for (uint8_t i = 0; i < 4; ++i) {
      ins[i].op = OP_PARAM;
      ins[i].slot = i;
      ins[i].width = 64;
    }
    ins[4].op = ins[5].op = OP_FLAG_SUB;
    ins[4].reg_class = ins[5].reg_class = REG_CLASS_FLAGS;
    ins[4].width = gwidth; ins[5].width = hwidth;
    ins[4].src0 = 0; ins[4].src1 = 1; ins[5].src0 = 2; ins[5].src1 = 3;
    ins[6].op = OP_CONST; ins[6].imm = imm;
    ins[7].op = OP_FLAG_CCMP; ins[7].reg_class = REG_CLASS_FLAGS;
    ins[7].src0 = 4; ins[7].src1 = 5; ins[7].src2 = 6; ins[7].subop = gate;
    ins[8].op = OP_CONST; ins[8].imm = polarity;
    ins[9].op = OP_CONST; ins[9].imm = 1 - polarity;
    ins[10].op = OP_SELECT; ins[10].src0 = 7; ins[10].src1 = 8; ins[10].src2 = 9;
    ins[10].subop = hit;
    uint32_t count = 11;
    BlockTerm t{};
    t.op = TERM_RET; t.val = 10; t.pc = 0x1040;
    const uint64_t addr = 0x1000;
    IrCBackendInput it{};
    it.insts = ins; it.io_inst_count = &count; it.inst_cap = 12;
    it.block_terms = &t; it.block_count = 1; it.entry_block = 0; it.block_addrs = &addr;
    IrCBackendConfig cfg{};
    cfg.display_abi_gaps = true;
    cfg.ret_type = CType::u(32);
    cfg.printer.emit_function_header = true;
    cfg.printer.elide_redundant_casts = true;
    const auto r = run_ir_c_backend(oa, sa, it, cfg);
    const char* text = r.ok && r.printed.ok ? r.printed.text : nullptr;
    const char* params = text ? strstr(text,
        "uint64_t a1, uint64_t a2, uint64_t a3, uint64_t a4)") : nullptr;
    const char* ret = params ? strstr(params, "return ") : nullptr;
    const char* end = ret ? strchr(ret, ';') : nullptr;
    if (!ret || !end) {
      fprintf(stderr, "CCMP production projection disappeared (%u %u %u %u %u %u)\n",
              gwidth, hwidth, gate, hit, imm, polarity);
      return;
    }
    printf("CCMP %u %u %u %u %u %u | %.*s\n", gwidth, hwidth, gate, hit, imm, polarity,
           (int)(end - ret - 7), ret + 7);
  }
}

// REG-SELECT-SHIFT: exercise both actual output modes. Include mismatched
// count masks and non-Boolean arms so over-broad matchers fail the probe.
static void probe_select_shift() {
  static uint8_t out[262144], scratch[262144];
  const IrOp ops[] = {OP_SHL, OP_LSR, OP_ASR};
  const uint8_t conditions[] = {0, 1, 2, 3, 8, 9, 10, 11, 12, 13};
  for (unsigned display = 0; display <= 1; ++display)
  for (unsigned w = 32; w <= 64; w += 32)
  for (unsigned mask = 31; mask <= 63; mask += 32)
  for (unsigned op = 0; op < 3; ++op)
  for (unsigned arm = 0; arm < 3; ++arm)
  for (uint8_t cc : conditions) {
    hex::Arena oa, sa;
    oa.init_fixed(out, sizeof(out)); sa.init_fixed(scratch, sizeof(scratch));
    IrInst ins[12]{};
    for (unsigned i = 0; i < 10; ++i) {
      ins[i].src0 = ins[i].src1 = ins[i].src2 = ins[i].mem_token = kNoVal;
      ins[i].op = OP_PARAM; ins[i].reg_class = REG_CLASS_GP;
      ins[i].slot = i; ins[i].width = i < 3 ? 64 : w; ins[i].pc = 0x1000 + i*4;
    }
    ins[3].op = OP_FLAG_SUB; ins[3].reg_class = REG_CLASS_FLAGS;
    ins[3].src0 = 0; ins[3].src1 = 1;
    ins[4].op = ins[5].op = ins[7].op = OP_CONST;
    ins[4].imm = arm == 2 ? 5 : arm;
    ins[5].imm = arm == 2 ? 2 : 1 - arm;
    ins[6].op = OP_SELECT; ins[6].src0 = 3; ins[6].subop = cc;
    ins[6].src1 = 4; ins[6].src2 = 5;
    ins[7].imm = mask;
    ins[8].op = OP_AND; ins[8].src0 = 2; ins[8].src1 = 7;
    ins[9].op = ops[op]; ins[9].src0 = 6; ins[9].src1 = 8;
    uint32_t count = 10;
    BlockTerm t{}; t.op = TERM_RET; t.val = 9; t.pc = 0x1040;
    const uint64_t addr = 0x1000;
    IrCBackendInput it{};
    it.insts = ins; it.io_inst_count = &count; it.inst_cap = 12;
    it.block_terms = &t; it.block_count = 1; it.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.display_abi_gaps = display; cfg.ret_type = CType::u(w);
    cfg.printer.emit_function_header = true; cfg.printer.elide_redundant_casts = true;
    const auto r = run_ir_c_backend(oa, sa, it, cfg);
    const char* params = r.ok && r.printed.ok ? strstr(r.printed.text,
        "uint64_t a1, uint64_t a2, uint64_t a3)") : nullptr;
    const char* ret = params ? strstr(params, "return ") : nullptr;
    const char* end = ret ? strchr(ret, ';') : nullptr;
    if (!end) { fprintf(stderr, "select/shift missing: %s", r.printed.text); return; }
    printf("SHIFT %u %u %u %u %u %u | %.*s\n", display, w, mask, op, arm, cc,
           (int)(end-ret-7), ret+7);
  }
}

// REG-NARROW-NOT: an extension reader makes type inference annotate MVN with
// a narrow type. Feed every integer annotation to the production backend and
// printer so an annotation can never select the printed operand width.
static void probe_narrow_not() {
  static uint8_t out[262144], scratch[262144];
  for (unsigned display = 0; display <= 1; ++display)
  for (unsigned w = 32; w <= 64; w += 32)
  for (unsigned dst = 32; dst <= 64; dst += 32)
  for (unsigned sb = 8; sb < dst; sb *= 2)
  for (unsigned sign = 0; sign <= 1; ++sign)
  for (unsigned ann = 0; ann < 9; ++ann) {
    hex::Arena oa, sa;
    oa.init_fixed(out, sizeof(out)); sa.init_fixed(scratch, sizeof(scratch));
    IrInst ins[4]{};
    for (unsigned i = 0; i < 3; ++i) {
      ins[i].src0 = ins[i].src1 = ins[i].src2 = ins[i].mem_token = kNoVal;
      ins[i].reg_class = REG_CLASS_GP; ins[i].pc = 0x1000 + i*4;
    }
    ins[0].op = OP_PARAM; ins[0].width = 64;
    ins[1].op = OP_NOT; ins[1].width = w; ins[1].src0 = 0;
    ins[2].op = sign ? OP_SEXT : OP_ZEXT; ins[2].width = dst; ins[2].src0 = 1; ins[2].imm = sb;
    IrType tys[4] = {IrType::uint_n(64), IrType::unknown(), IrType::unknown(), IrType::unknown()};
    if (ann) tys[1] = (ann & 1) ? IrType::uint_n(8u << ((ann - 1) / 2)) : IrType::int_n(8u << ((ann - 1) / 2));
    TypeSource srcs[4]{};
    IrTypeMap types{}; types.value_count = 3; types.types = tys; types.sources = srcs;
    uint32_t count = 3;
    BlockTerm t{}; t.op = TERM_RET; t.val = 2; t.pc = 0x1040;
    const uint64_t addr = 0x1000;
    IrCBackendInput it{};
    it.insts = ins; it.io_inst_count = &count; it.inst_cap = 4; it.types = &types;
    it.block_terms = &t; it.block_count = 1; it.block_addrs = &addr;
    IrCBackendConfig cfg{}; cfg.display_abi_gaps = display; cfg.ret_type = CType::u(dst);
    cfg.printer.emit_function_header = true; cfg.printer.elide_redundant_casts = true;
    const auto r = run_ir_c_backend(oa, sa, it, cfg);
    const char* params = r.ok && r.printed.ok ? strstr(r.printed.text, "(uint64_t a1)") : nullptr;
    const char* ret = params ? strstr(params, "return ") : nullptr;
    const char* end = ret ? strchr(ret, ';') : nullptr;
    if (!end) { fprintf(stderr, "narrow NOT missing: %s", r.printed.text ? r.printed.text : ""); return; }
    printf("NOTEXT %u %u %u %u %u %u | %.*s\n", display, w, dst, sb, sign, ann,
           (int)(end-ret-7), ret+7);
  }
}

// REG-GLOBAL-DISPLAY-SCALE: run the production matcher on `(base)unk_P op k`.
static void probe_global_fold() {
  static uint8_t ast[32768], out[262144];
  const CType bases[] = {CType::u(64), CType::i(64), CType::u(32), CType::ptr_to(CType::u(8)),
                         CType::ptr_to(CType::i(8)), CType::ptr_to(CType::u(16)), CType::ptr_to(CType::u(64)),
                         CType::ptr_to(CType::void_t())};
  const uint64_t pages[] = {0ull, 0x1025D0000ull, 0xFFFFFFFFFFFFF000ull};
  const uint64_t ks[] = {0ull, 8ull, 2280ull, 4095ull, 0x7fffffffull, 0x80000000ull, 0xfffffff8ull,
                         0xffffffffffffffe0ull};
  const char* names[] = {"unk_0", "unk_1025D0000", "unk_FFFFFFFFFFFFF000"};
  for (unsigned t = 0; t < 8; ++t)
  for (unsigned p = 0; p < 3; ++p)
  for (unsigned k = 0; k < 8; ++k)
  for (unsigned width = 32; width <= 64; width *= 2)
  for (unsigned form = 0; form < 3; ++form) {  // base + k, k + base, base - k
    hex::Arena aa, oa;
    aa.init_fixed(ast, sizeof(ast)); oa.init_fixed(out, sizeof(out));
    CAstBuilder b(&aa);
    CExpr* base = b.make_cast(bases[t], b.make_var(names[p], CType::ptr_to(CType::void_t())));
    CExpr* c = b.make_const_int(ks[k], CType::u(width), false);
    CExpr* e = form == 1 ? b.make_binary(CBIN_ADD, c, base, bases[t])
                         : b.make_binary(form == 2 ? CBIN_SUB : CBIN_ADD, base, c, bases[t]);
    CStmt* ret = b.make_return(e);
    CFuncAst fn{};
    fn.name = "f"; fn.ret_type = bases[t]; fn.body = b.make_block(&ret, 1);
    fold_global_addresses(aa, &fn, nullptr, 0u, nullptr);
    uint64_t shown = 0;
    const bool folded = ret->expr->kind == CEXPR_CAST;
    if (folded) shown = strtoull(std::string(ret->expr->lhs->text.data(), ret->expr->lhs->text.size()).c_str() + 4, nullptr, 16);
    printf("GLOBAL %u %llu %llu %u %u %d %llu\n", t, (unsigned long long)pages[p], (unsigned long long)ks[k], width,
           form, folded ? 1 : 0, (unsigned long long)shown);
  }
}

int main() {
  probe_global_fold();
  probe_narrow_not();
  probe_zero_tests();
  probe_select_shift();
  probe_adds();
  probe_ccmp_cset();
  probe_cast_collapse();
  probe_sccp();
  probe_demanded_bits();
  probe_shift_sext();
  probe_neg_offset();
  return 0;
}
'''


def smt_cast(expr: str, src_w: int, src_s: bool, dst_w: int) -> str:
    if dst_w == src_w:
        return expr
    if dst_w < src_w:
        return f"((_ extract {dst_w - 1} 0) {expr})"
    ext = "sign_extend" if src_s else "zero_extend"
    return f"((_ {ext} {dst_w - src_w}) {expr})"


def run_z3_batch(checks: list[tuple[str, str]]) -> list[str]:
    lines = ["(set-logic QF_BV)"]
    for label, body in checks:
        lines.append(f"; {label}")
        lines.append("(push 1)")
        lines.append(body)
        lines.append("(check-sat)")
        lines.append("(pop 1)")
    smt = "\n".join(lines) + "\n"
    proc = subprocess.run(
        ["z3", "-T:30", "-in"],
        input=smt,
        text=True,
        capture_output=True,
        timeout=90,
        check=True,
    )
    results = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    if len(results) != len(checks):
        raise AssertionError(
            f"Unexpected Z3 output count: got {len(results)}, expected {len(checks)}\n"
            f"stdout={proc.stdout[:400]}\nstderr={proc.stderr[:400]}"
        )
    return results


def resolve_cxx() -> str:
    for cand in ("clang++", "g++", "c++"):
        found = shutil.which(cand)
        if found:
            return found
    raise RuntimeError("No C++20 compiler (clang++/g++/c++) found to run production matcher probe")


def run_production_probe() -> tuple[
    dict[tuple[int, int, int, int, int, int], bool],
    list[tuple[int, int, int, bool, int]],
    list[tuple[int, str, int, str]],
    list[tuple[tuple[int, ...], str]],
]:
    cxx = resolve_cxx()
    prod_sources = [
        ROOT / "cpp/src/decompiler/ir/c_printer.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_expr_simplify.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_ssa.cpp",
        ROOT / "cpp/src/decompiler/ir/arm64_decode.cpp",
        ROOT / "cpp/src/cfg/loop_engine.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_c_backend.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_frame_display.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_global_display.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_ctype_bridge.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_naming.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_structurer.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_c_validate.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_objc_swift.cpp",
        ROOT / "cpp/src/decompiler/ir/ir_type_env.cpp",
        ROOT / "cpp/src/analysis/til_engine.cpp",
        ROOT / "cpp/src/analysis/type_arena.cpp",
        ROOT / "cpp/src/decompiler/mba_simplifier.cpp",
        ROOT / "cpp/src/decompiler/user_context.cpp",
        ROOT / "cpp/src/cfg/cfg_engine.cpp",
    ]
    with tempfile.TemporaryDirectory(prefix="hex_proof_probe_") as tmp:
        probe_cpp = pathlib.Path(tmp) / "probe.cpp"
        probe_bin = pathlib.Path(tmp) / "probe"
        # Instantiate the production template directly, as in magic-division-proof.py.
        source = (ROOT / "cpp/src/decompiler/ir/ir_expr_simplify.cpp").read_text()
        start = source.index("template<class Word>\nstruct MaskedWord")
        definition = source[start:source.index("struct MaskedUse", start)]
        probe_cpp.write_text(PROBE_CPP.replace("// INSERT_MASKED_WORD", definition), encoding="utf-8")
        cmd = [
            cxx, "-std=c++20", "-O0",
            f"-I{ROOT / 'cpp/include'}",
            f"-I{ROOT / 'cpp/src'}",
            str(probe_cpp),
            *[str(s) for s in prod_sources],
            "-o", str(probe_bin),
        ]
        comp = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        if comp.returncode != 0:
            raise RuntimeError(f"Failed to compile production probe:\n{comp.stderr}")
        run = subprocess.run([str(probe_bin)], capture_output=True, text=True, timeout=60)
        if run.returncode != 0 or run.stderr.strip():
            raise RuntimeError(
                f"Production probe failed (rc={run.returncode}):\n{run.stderr}"
            )

    cast_obs: dict[tuple[int, int, int, int, int, int], bool] = {}
    sext_obs: list[tuple[int, int, int, bool, int]] = []
    negoff_obs: list[tuple[int, str, int, str]] = []

    prove_sccp([line for line in run.stdout.splitlines() if line.startswith("SCCP ")])
    prove_demanded_bits([line for line in run.stdout.splitlines() if line.startswith("BITS ")])
    prove_global_fold([line for line in run.stdout.splitlines() if line.startswith("GLOBAL ")])
    prove_zero_tests([line for line in run.stdout.splitlines() if line.startswith("ZERO ")])
    prove_narrow_not_extension([line for line in run.stdout.splitlines() if line.startswith("NOTEXT ")])
    prove_word_flags([line for line in run.stdout.splitlines() if line.startswith("WORD ")])
    prove_select_shift([line for line in run.stdout.splitlines() if line.startswith("SHIFT ")])
    prove_adds_projection([line for line in run.stdout.splitlines() if line.startswith("ADDS ")])
    ccmp_obs = []
    for line in run.stdout.splitlines():
        if line.startswith("CCMP "):
            left, expr = line.split(" | ", 1)
            ccmp_obs.append((tuple(int(x) for x in left.split()[1:]), expr))
        elif line.startswith("CAST "):
            parts = line.split()
            key = tuple(int(x) for x in parts[1:7])
            cast_obs[key] = (int(parts[7]) == 1)
        elif line.startswith("SEXT "):
            parts = line.split()
            sext_obs.append((int(parts[1]), int(parts[2]), int(parts[3]), int(parts[4]) == 1, int(parts[5])))
        elif line.startswith("NEGOFF "):
            left, expr = line.split(" | ", 1)
            parts = left.split()
            negoff_obs.append((int(parts[1]), parts[2], int(parts[3]), expr.strip()))

    return cast_obs, sext_obs, negoff_obs, ccmp_obs


def prove_sccp(lines):
    """REG-SCCP-EDGE. Check production branch and selected arm against ARM64."""
    expected = {(w, bit, c) for w in (32, 64) for bit in range(-1, w) for c in (0, 1)}
    checks = []
    for line in lines:
        fields, predicate = line.split(" | ")
        w, bit, cond, zero, nonzero = map(int, fields.split()[1:])
        expected.remove((w, bit, cond))
        if (zero, nonzero) != (1 - cond, cond):
            raise AssertionError(f"Incorrect production PHI arm: {fields}")
        # Derive the reference independently by extracting the tested field.
        # The joined arm labels stand for arbitrary X-register contents.
        hi, lo = (w - 1, 0) if bit < 0 else (bit, bit)
        equality = "distinct" if cond else "="
        reference = f"({equality} ((_ extract {hi} {lo}) x) (_ bv0 {hi - lo + 1}))"
        checks.append((fields, f"""
(declare-const x (_ BitVec 64))
(declare-const a (_ BitVec 64))
(declare-const b (_ BitVec 64))
(assert (distinct (ite {predicate} a b) (ite {reference} a b)))
"""))
    if expected:
        raise AssertionError("Missing SCCP arm witnesses")
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"{label}: {verdict}")
    print(f"SCCP: {len(checks) * 4} native joins, {len(checks)} whole-domain UNSAT")


def prove_demanded_bits(lines):
    """REG-DEMANDED-GP. Induct over the bounded chain, then prove the use rewrite."""
    ops = ("bvand", "bvor", "bvxor")
    expected = {(i, j) for i in range(3) for j in range(2)}
    checks = []
    for line in lines:
        fields, zero, one, ok = line.split(" | ")
        i, j = map(int, fields.split()[1:])
        expected.remove((i, j))
        # Arbitrary 64-bit input and constants. For W arithmetic the invariant
        # only concerns the low word. ZEXT b is AND ((1<<b)-1), sampled in the
        # native matcher matrix. The root still forces the original GP width.
        for w in (32, 64):
            checks.append((f"GP {w} {ops[i]} -> {ops[j]}", f"""
(declare-const x (_ BitVec 64))
(declare-const m (_ BitVec 64))
(declare-const n (_ BitVec 64))
(declare-const zero (_ BitVec 64))
(declare-const one (_ BitVec 64))
(define-fun width () (_ BitVec 64) (_ bv{(1 << w) - 1} 64))
(define-fun known ((v (_ BitVec 64)) (z (_ BitVec 64)) (o (_ BitVec 64))) Bool
  (= (bvand width (bvor (bvand v z) (bvand (bvnot v) o))) (_ bv0 64)))
(define-fun y () (_ BitVec 64) ({ops[i]} x m))
(assert (known x zero one))
(assert (or (not (known y {zero} {one}))
            (and {ok} (distinct (bvand width ({ops[j]} y n)) (bvand width ({ops[j]} x n))))))
"""))
    if expected:
        raise AssertionError("Missing GP transfer cases")
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"{label}: {verdict}")
    print(f"Demanded GP bits: {len(checks)} whole-domain UNSAT")


def prove_global_fold(lines):
    """REG-GLOBAL-DISPLAY-SCALE: page + k is shown as one address."""
    # Pointee bytes of each probed base; 0: integer base narrower than an address.
    scale = (1, 1, 0, 1, 1, 2, 8, 1)
    seen, folded_count, checks = set(), 0, []
    for line in lines:
        t, page, k, width, form, folded, shown = map(int, line.split()[1:])
        seen.add((t, page, k, width, form))
        expected = t in (0, 3, 4) and form != 2 and k <= 0x7fffffff and page + k < 1 << 64
        if bool(folded) != expected:
            raise AssertionError(f"Global fold admission: {line}")
        if not folded:
            continue
        folded_count += 1
        const = f"((_ zero_extend {64 - width}) ((_ extract {width - 1} 0) (_ bv{k} 64)))"
        checks.append((line, f"(assert (distinct (bvadd (_ bv{page} 64) (bvmul (_ bv{scale[t]} 64) {const}))"
                             f" (_ bv{shown} 64)))"))
    if len(seen) != 8 * 3 * 8 * 2 * 3:
        raise AssertionError(f"Missing global fold witnesses: {len(seen)}")
    # Whole admitted domain: for every page and 0 <= k < 2^31 without a carry,
    # the C sum is the mathematical address, whether the literal is an int or
    # an unsigned 64-bit constant.
    domain = ("(declare-const p (_ BitVec 64))\n(declare-const k (_ BitVec 64))\n"
              "(assert (bvule k #x000000007fffffff))\n(assert (bvule p (bvsub #xffffffffffffffff k)))\n")
    low = "((_ extract 31 0) k)"
    exact = "(bvadd ((_ zero_extend 1) p) ((_ zero_extend 1) k))"
    for ext in ("zero_extend", "sign_extend"):
        checks.append((f"global {ext}", domain + f"(assert (distinct {exact}"
                       f" ((_ zero_extend 1) (bvadd p ((_ {ext} 32) {low})))))"))
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"{label}: {verdict}")
    # Negative control: a uint32_t* base would scale the constant.
    control = domain + "(assert (distinct (bvadd p k) (bvadd p (bvmul #x0000000000000004 k))))"
    if run_z3_batch([("global scaled", control)]) != ["sat"]:
        raise AssertionError("Global fold negative control")
    print(f"Global addresses: {len(lines)} production witnesses, {folded_count} folded, {len(checks)} UNSAT")


def prove_zero_tests(lines):
    expected = {(compact, bits, sign, width, op, rhs)
                for compact in (0, 1) for bits in (8, 16, 32, 64) for sign in (0, 1)
                for width in (32, 64) for op in range(3) for rhs in (0, 1)}
    checks = []
    for line in lines:
        key, text = line.split(" | ", 1)
        case = tuple(map(int, key.split()[1:]))
        if case not in expected:
            raise AssertionError(f"Unexpected zero test {case}")
        expected.remove(case)
        compact, bits, sign, width, op, rhs = case
        identity = bits == width and not sign
        elide = compact and bits <= width and op < 2 and rhs == 0
        prefix = "" if identity or elide else f"(uint{width}_t)"
        relation = ("==", "!=", "<")[op]
        if text != f"{prefix}x {relation} {rhs}":
            raise AssertionError(f"Zero comparison {case}: {text}")
        if elide:
            cast = smt_cast("x", bits, sign, width)
            checks.append((str(case), f"""
(declare-const x (_ BitVec {bits}))
(assert (distinct (= x (_ bv0 {bits})) (= {cast} (_ bv0 {width}))))
"""))
    if expected:
        raise AssertionError("Missing zero tests")
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"{label}: {verdict}")
    print(f"Zero tests: {len(lines)} production witnesses, {len(checks)} whole-domain UNSAT")


def prove_narrow_not_extension(lines):
    # Evaluate the emitted cast chain with C's integer promotions and prove
    # it equal to the A64 extension of the W/X NOT for every register value.
    expected = {(display, w, dst, sb, sign, ann)
                for display in (0, 1) for w in (32, 64) for dst in (32, 64)
                for sb in (8, 16, 32) if sb < dst for sign in (0, 1) for ann in range(9)}
    shape = re.compile(r"((?:\(u?int(?:8|16|32|64)_t\))*)~((?:\(u?int(?:8|16|32|64)_t\))*)a1")

    def casts(text, expr, width, signed):
        for unsigned, bits in reversed(re.findall(r"\((u?)int(\d+)_t\)", text)):
            expr = smt_cast(expr, width, signed, int(bits))
            width, signed = int(bits), not unsigned
        return expr, width, signed

    def emitted(text, dst):
        parsed = shape.fullmatch(text)
        if not parsed:
            raise AssertionError(f"Unexpected NOT extension shape: {text}")
        expr, width, signed = casts(parsed[2], "x", 64, False)
        if width < 32:  # integer promotion to int
            expr, width, signed = smt_cast(expr, width, signed, 32), 32, True
        expr, width, signed = casts(parsed[1], f"(bvnot {expr})", width, signed)
        return smt_cast(expr, width, signed, dst)  # conversion to the return type

    def check(label, text, w, dst, sb, sign):
        machine = smt_cast(f"(bvnot {smt_cast('x', 64, False, w)})", w, False, sb)
        machine = smt_cast(machine, sb, bool(sign), dst)
        return label, f"""
(declare-const x (_ BitVec 64))
(assert (distinct {emitted(text, dst)} {machine}))
"""

    checks = []
    for line in lines:
        key, text = line.split(" | ", 1)
        case = tuple(map(int, key.split()[1:]))
        if case not in expected:
            raise AssertionError(f"Unexpected NOT extension witness {case}")
        expected.remove(case)
        checks.append(check(f"{case} {text}", text, *case[1:5]))
    if expected:
        raise AssertionError(f"Missing {len(expected)} NOT extension witnesses")
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"NOT extension {label}: {verdict}")
    # Negative control: the S5 text without its narrowing cast must be refuted.
    if run_z3_batch([check("lost_uxtb", "~(uint32_t)a1", 32, 32, 8, 0)]) != ["sat"]:
        raise AssertionError("Lost UXTB on NOT was not refuted")
    print(f"NOT extension: {len(lines)} production witnesses, {len(checks)} whole-domain UNSAT, 1 control SAT")


def prove_word_flags(lines):
    # Match the typed C operands before proving that every bit of the word
    # agrees, including the sign bit, zero test and wrap used for carry.
    if lines != [
        "WORD 0 | (uint32_t)a1 + (uint32_t)a2 == 0 ? a3 : a4",
        "WORD 2 | (uint32_t)a1 + (uint32_t)a2 < (uint32_t)a1 ? a3 : a4",
        "WORD 4 | (int32_t)((uint32_t)a1 - (uint32_t)a2) < 0 ? a3 : a4",
        "WORD 1 | ((uint32_t)a1 & (uint32_t)a2) != 0 ? a3 : a4",
        # #10114: CMN W must wrap at UINT32_MAX + 1. The first three
        # literals fit int or unsigned int. A wider RHS needs truncation.
        "WORD 0 | (uint32_t)a1 + 1 == 0 ? a3 : a4",
        "WORD 0 | (uint32_t)a1 + 0x7FFFFFFF == 0 ? a3 : a4",
        "WORD 0 | (uint32_t)a1 + 0x80000000 == 0 ? a3 : a4",
        "WORD 0 | (uint32_t)a1 + (uint32_t)0x100000001 == 0 ? a3 : a4",
    ]:
        raise AssertionError(f"Unexpected word flag projections: {lines}")
    checks = [(op, f"""
(declare-const a (_ BitVec 32))
(declare-const b (_ BitVec 32))
(assert (distinct ({op} a b)
  ((_ extract 31 0) ({op} ((_ zero_extend 32) a) ((_ zero_extend 32) b)))))
""") for op in ("bvadd", "bvsub", "bvand")]
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"{label}: {verdict}")


def prove_select_shift(lines):
    # Check the emitted C, including the actual integer promotions. The SUB
    # comparisons themselves are proved against NZCV in prove_ccmp_projection.
    ops = {0: "==", 1: "!=", 2: ">=", 3: "<", 8: ">", 9: "<=",
           10: ">=", 11: "<", 12: ">", 13: "<="}
    expected = {(display, w, mask, op, arm, cc)
                for display in (0, 1) for w in (32, 64) for mask in (31, 63)
                for op in range(3) for arm in range(3) for cc in ops}
    for line in lines:
        key, text = line.split(" | ", 1)
        case = tuple(map(int, key.split()[1:]))
        if case not in expected:
            raise AssertionError(f"Unexpected select/shift witness {case}")
        expected.remove(case)
        display, w, mask, op, arm, cc = case
        direct = display and w == 32 and arm < 2
        cast = f"(int{w}_t)" if cc >= 10 else "(uint32_t)" if w == 32 else ""
        cmp = ops[cc ^ int(direct and arm == 0)]
        pred = f"{cast}a1 {cmp} {cast}a2"
        if not direct:
            pred += (" ? 0 : 1", " ? 1 : 0", " ? 5 : 2")[arm]
        left = f"(int{w}_t)" if op == 2 else f"(uint{w}_t)"
        if direct and op == 2:
            left = ""  # A comparison already returns signed int.
        count = f"(uint32_t)a3 & {mask}" if w == 32 else f"a3 & {mask}"
        if not display or mask != w - 1:
            if w == 64:
                count = f"(uint32_t)({count})"
            count += f" & {w - 1}"
        result = f"{left}({pred}) {'<<' if op == 0 else '>>'} ({count})"
        if op == 2 and w == 32:
            result = f"(uint32_t)({result})"
        if text != result:
            raise AssertionError(f"select/shift {case}: {text} != {result}")
    if expected:
        raise AssertionError(f"Missing {len(expected)} select/shift witnesses")

    checks = []
    for w in (32, 64):
        # REG-DISPLAY-RETURN. C predicates produce signed int 0/1. Model
        # direct return conversion versus a cast to the return type followed
        # by assignment. Sign and zero extension agree on both values.
        checks.append((f"return_predicate_{w}", f"""
(declare-const p Bool)
(define-fun c () (_ BitVec 32) (ite p (_ bv1 32) (_ bv0 32)))
(assert (distinct ((_ sign_extend {w-32}) c) (ite p (_ bv1 {w}) (_ bv0 {w}))))
"""))
        # The outer uint32_t count conversion and mask are redundant
        # exactly on an already bounded count. Check all source bits.
        for shift in ("bvshl", "bvlshr", "bvashr"):
            checks.append((f"{shift}_{w}", f"""
(declare-const x (_ BitVec {w}))
(declare-const s (_ BitVec 64))
(define-fun k () (_ BitVec {w}) (bvand ((_ extract {w-1} 0) s) (_ bv{w-1} {w})))
(define-fun old () (_ BitVec {w})
  ((_ zero_extend {w-32}) (bvand ((_ extract 31 0) k) (_ bv{w-1} 32))))
(assert (or (bvuge k (_ bv{w} {w})) (distinct ({shift} x k) ({shift} x old))))
"""))
    for t in (0, 1):
        pred = "c" if t else "(not c)"
        checks.append((f"select_{t}", f"""
(declare-const c Bool)
(assert (distinct (ite c (_ bv{t} 32) (_ bv{1-t} 32))
                  (ite {pred} (_ bv1 32) (_ bv0 32))))
"""))
    for (label, _), verdict in zip(checks, run_z3_batch(checks), strict=True):
        if verdict != "unsat":
            raise AssertionError(f"{label}: {verdict}")
    print(f"Select/shift: {len(lines)} production witnesses, {len(checks)} whole-domain UNSAT")


def prove_adds_projection(lines):
    checks = []
    for cc, op, pred, line in zip((10, 11), (">=", "<"), ("bvsge", "bvslt"), lines, strict=True):
        expected = f"ADDS {cc} | (int64_t)(int32_t)a1 + (int64_t)(int32_t)a2 {op} 0 ? a3 : a4"
        if line != expected:
            raise AssertionError(f"Unexpected ADDS predicate: {line}")
        checks.append((f"ADDS_{cc}", f"""
(declare-const x (_ BitVec 64))
(declare-const y (_ BitVec 64))
(define-fun a () (_ BitVec 32) ((_ extract 31 0) x))
(define-fun b () (_ BitVec 32) ((_ extract 31 0) y))
(define-fun sign ((v (_ BitVec 32))) Bool (bvslt v (_ bv0 32)))
(define-fun n () Bool (sign (bvadd a b)))
(define-fun v () Bool (and (= (sign a) (sign b)) (distinct n (sign a))))
(define-fun sum () (_ BitVec 64) (bvadd ((_ sign_extend 32) a) ((_ sign_extend 32) b)))
(assert (or (bvslt sum (_ bv18446744069414584320 64)) (bvsgt sum (_ bv4294967294 64))
            (distinct ({"=" if cc == 10 else "distinct"} n v) ({pred} sum (_ bv0 64)))))
"""))
    if run_z3_batch(checks) != ["unsat", "unsat"]:
        raise AssertionError("ADDS predicate or widened bound not proved")
    print("ADDS GE/LT: both emitted signed predicates proved")


def prove_vector_byte_ops():
    # The executable matcher probe rejects a changed mask, extraction,
    # emitted operand order, stale register use or a changed predicate.
    subprocess.run(["node", "tools/validation/arm64-projection-probe.mjs"],
                   cwd=ROOT, check=True, timeout=90)
    # REG-ARM64-VECTOR-BYTES. EXT extracts a window from Vm:Vn. The
    # printer uses unsigned shifts and handles zero without a shift.
    inputs = """
(declare-const n (_ BitVec 128))
(declare-const m (_ BitVec 128))
(declare-const a (_ BitVec 128))
"""
    checks = []
    for shift in range(0, 128, 8):
        projected = "n" if not shift else (
            f"(bvor (bvlshr n (_ bv{shift} 128)) (bvshl m (_ bv{128-shift} 128)))"
        )
        checks.append((f"ext_{shift}", inputs +
                       f"(assert (distinct ((_ extract {127+shift} {shift}) (concat m n)) {projected}))"))
    # REG-ARM64-EOR3 also projects EXT .8B and B[0] insertion into
    # a nonzero destination. Check preservation of the complete upper part.
    for shift in range(0, 64, 8):
        projected = "lo" if not shift else (
            f"(bvor (bvlshr lo (_ bv{shift} 64)) (bvshl hi (_ bv{64-shift} 64)))"
        )
        checks.append((f"ext64_{shift}", inputs + f"""
(define-fun lo () (_ BitVec 64) ((_ extract 63 0) n))
(define-fun hi () (_ BitVec 64) ((_ extract 63 0) m))
(assert (distinct ((_ extract {63+shift} {shift}) (concat hi lo)) {projected}))
"""))
    checks.append(("insert_byte_zero", inputs + """
(assert (distinct (concat ((_ extract 127 8) m) ((_ extract 7 0) n))
                  (bvor (bvand m (bvnot (_ bv255 128))) (bvand n (_ bv255 128)))))
"""))
    checks.append(("eor3", inputs + """
(assert (distinct (bvxor n (bvxor m a)) (bvxor (bvxor n m) a)))
"""))
    checks.append(("fmov_eor", inputs + """
(assert (distinct ((_ extract 63 0) (bvxor n m))
                  (bvxor ((_ extract 63 0) n) ((_ extract 63 0) m))))
"""))
    checks.append(("insert_after_zero", inputs + """
(assert (distinct (concat (_ bv0 120) ((_ extract 7 0) n)) (bvand n (_ bv255 128))))
"""))
    for width in (32, 64):
        checks.append((f"adds_z_{width}", inputs + f"""
(define-fun sum () (_ BitVec 128) (bvadd n m))
(assert (distinct (= ((_ extract {width-1} 0) sum) (_ bv0 {width}))
                  (= (bvadd ((_ extract {width-1} 0) n) ((_ extract {width-1} 0) m)) (_ bv0 {width}))))
"""))
        # REG-ARM64-ADDS-FLAGS (#10101). N and Z use the wrapped
        # register. C is bit W of the zero-extended sum. V means that
        # the true signed sum differs from the extended wrapped result.
        checks.append((f"adds_flags_{width}", inputs + f"""
(define-fun l () (_ BitVec {width}) ((_ extract {width-1} 0) n))
(define-fun r () (_ BitVec {width}) ((_ extract {width-1} 0) m))
(define-fun add () (_ BitVec {width}) (bvadd l r))
(define-fun neg ((x (_ BitVec {width}))) Bool (bvslt x (_ bv0 {width})))
(define-fun wide () (_ BitVec {width+1}) (bvadd ((_ zero_extend 1) l) ((_ zero_extend 1) r)))
(define-fun trueSum () (_ BitVec {width+1}) (bvadd ((_ sign_extend 1) l) ((_ sign_extend 1) r)))
(define-fun carry () Bool (= ((_ extract {width} {width}) wide) #b1))
(define-fun ov () Bool (distinct trueSum ((_ sign_extend 1) add)))
(define-fun lt () Bool (or (and (neg l) (neg r)) (and (or (neg l) (neg r)) (neg add))))
(define-fun zero () Bool (= add (_ bv0 {width})))
(assert (or (distinct ((_ extract {width-1} 0) wide) add)
            (distinct carry (bvult add l))
            (distinct ov (neg (bvand (bvnot (bvxor l r)) (bvxor l add))))
            (distinct (distinct (neg add) ov) lt)
            (distinct (and carry (not zero)) (and (bvult add l) (not zero)))
            (distinct (or zero (distinct (neg add) ov)) (or zero lt))))
"""))
    for (label, _), result in zip(checks, run_z3_batch(checks), strict=True):
        if result != "unsat":
            raise AssertionError(f"ARM64 byte reduction {label}: {result}")
    print(f"ARM64 vector byte reduction: {len(checks)} whole-domain UNSAT")


def prove_ccmp_projection(observations):
    # Independent A64 ConditionHolds; NZCV = N:8 Z:4 C:2 V:1. Check
    # every actual display predicate, including fallback=1/0 and inversion
    # of the select arms. Each distinct typed comparison emitted by the
    # matcher is then proved against architectural SUB flags by Z3.
    conds = (0, 1, 2, 3, 8, 9, 10, 11, 12, 13)
    expected = {(ww, yw, gc, hc, imm, hi) for ww in (32, 64) for yw in (32, 64)
                for gc in conds for hc in conds for imm in range(16) for hi in range(2)}
    if len(observations) != len(expected):
        raise AssertionError(f"CCMP probe cardinality {len(observations)}/{len(expected)}")
    def holds(cc, nzcv):
        n, z, c, v = (bool(nzcv & bit) for bit in (8, 4, 2, 1))
        return {
            0: z, 1: not z, 2: c, 3: not c,
            8: c and not z, 9: not c or z, 10: n == v,
            11: n != v, 12: not z and n == v, 13: z or n != v,
        }[cc]

    leaf = r"(?:\((u?int(?:32|64)_t)\))?a([1-4])\s*(==|!=|<=|>=|<|>)\s*(?:\((u?int(?:32|64)_t)\))?a([1-4])"
    expr_re = re.compile(rf"\s*{leaf}\s*(&&|\|\|)\s*{leaf}\s*")
    oracle = {
        0: "z", 1: "(not z)", 2: "c", 3: "(not c)",
        8: "(and c (not z))", 9: "(or (not c) z)", 10: "(= n v)",
        11: "(distinct n v)", 12: "(and (not z) (= n v))",
        13: "(or z (distinct n v))",
    }
    proof_set = set()
    for key, text in observations:
        if key not in expected:
            raise AssertionError(f"Unexpected or repeated CCMP witness {key}")
        expected.remove(key)
        ww, yw, gc, hc, imm, hi = key
        parsed = expr_re.fullmatch(text)
        if not parsed:
            raise AssertionError(f"CCMP packed or non-reference expression {key}: {text}")
        lt, lx, op1, rt, rx, join, lt2, lx2, op2, rt2, rx2 = parsed.groups()
        cc = hc ^ (hi == 0)
        fallback = holds(cc, imm)
        if (join == "||") != fallback:
            raise AssertionError(f"CCMP wrong fallback {key}: {text}")
        for width, c, op, lty, left, rty, right, expected_args in (
                (ww, gc ^ fallback, op1, lt, lx, rt, rx, ("1", "2")),
                (yw, cc, op2, lt2, lx2, rt2, rx2, ("3", "4"))):
            # Uncast probe parameter declarations are uint64_t. Otherwise
            # require both explicit comparison operands to admit the same
            # width/signedness (avoid proving a guessed C promotion).
            lty = lty or "uint64_t"
            rty = rty or "uint64_t"
            if (left, right) != expected_args or lty != rty or str(width) not in lty:
                raise AssertionError(f"CCMP wrong SSA operand/type {key}: {text}")
            proof_set.add((width, c, op, lty.startswith("int")))
    assert not expected, f"Missing CCMP projection observations: {len(expected)}"

    checks = [
        (f"ccmp_composition_{fallback}", f"""
(declare-const g Bool)
(declare-const h Bool)
(assert (distinct (ite (ite g h {fallback}) (_ bv1 32) (_ bv0 32))
                  (ite {projection} (_ bv1 32) (_ bv0 32))))
""")
        for fallback, projection in (("false", "(and g h)"), ("true", "(or (not g) h)"))
    ]
    for w, cc, op, signed in sorted(proof_set):
        smt_op = {"==": "=", "!=": "distinct"}.get(op)
        if smt_op is None:
            smt_op = "bv" + ("s" if signed else "u") + {
                "<": "lt", "<=": "le", ">": "gt", ">=": "ge",
            }[op]
        body = f"""
(declare-const a (_ BitVec {w}))
(declare-const b (_ BitVec {w}))
(define-fun d () (_ BitVec {w}) (bvsub a b))
(define-fun n () Bool (= ((_ extract {w-1} {w-1}) d) #b1))
(define-fun z () Bool (= d (_ bv0 {w})))
(define-fun c () Bool (bvuge a b))
(define-fun v () Bool (= ((_ extract {w-1} {w-1}) (bvand (bvxor a b) (bvxor a d))) #b1))
(assert (distinct {oracle[cc]} ({smt_op} a b)))
"""
        checks.append((f"ccmp_w{w}_{cc}_{smt_op}", body))
    for (label, _), result in zip(checks, run_z3_batch(checks), strict=True):
        if result != "unsat":
            raise AssertionError(f"CCMP emitted predicate disproved: {label}: {result}")
    print(f"CCMP display proof: {len(observations)} production witnesses, {len(checks)} whole-domain UNSAT")


def main() -> int:
    widths = [8, 16, 32, 64, 128]

    # ------------------------------------------------------------------
    # Step 1: Run actual production C++ matchers over finite domains
    # ------------------------------------------------------------------
    cast_obs, sext_obs, negoff_obs, ccmp_obs = run_production_probe()
    prove_ccmp_projection(ccmp_obs)
    prove_vector_byte_ops()
    if len(cast_obs) != 1000:
        raise AssertionError(f"Expected 1000 cast observations from production CPrinter, got {len(cast_obs)}")

    # ------------------------------------------------------------------
    # Step 2: Build complete Z3 SMT-LIB2 batch tied to production outputs
    # ------------------------------------------------------------------
    z3_checks: list[tuple[str, str]] = []

    # 2a. Full 1,000-triple GP integer cast collapse truth table (Z3 oracle).
    cast_keys: list[tuple[int, int, int, int, int, int]] = []
    for w_src in widths:
        for s_src in (0, 1):
            for w_mid in widths:
                for s_mid in (0, 1):
                    for w_out in widths:
                        for s_out in (0, 1):
                            key = (w_src, s_src, w_mid, s_mid, w_out, s_out)
                            cast_keys.append(key)
                            mid = smt_cast("x", w_src, bool(s_src), w_mid)
                            lhs = smt_cast(mid, w_mid, bool(s_mid), w_out)
                            rhs = smt_cast("x", w_src, bool(s_src), w_out)
                            body = (
                                f"(declare-const x (_ BitVec {w_src}))\n"
                                f"(assert (distinct {lhs} {rhs}))"
                            )
                            z3_checks.append((f"cast_all_{key}", body))

    # 2b. Universal negative-offset modular identity for k in [1, 0x100000].
    univ_negoff_start = len(z3_checks)
    for w in (32, 64):
        z3_checks.append((
            f"mod_add_neg_{w}",
            f"(declare-const x (_ BitVec {w}))\n"
            f"(declare-const k (_ BitVec {w}))\n"
            f"(assert (bvuge k (_ bv1 {w})))\n"
            f"(assert (bvule k (_ bv1048576 {w})))\n"
            f"(assert (distinct (bvadd x (bvneg k)) (bvsub x k)))",
        ))
        z3_checks.append((
            f"mod_sub_neg_{w}",
            f"(declare-const x (_ BitVec {w}))\n"
            f"(declare-const k (_ BitVec {w}))\n"
            f"(assert (bvuge k (_ bv1 {w})))\n"
            f"(assert (bvule k (_ bv1048576 {w})))\n"
            f"(assert (distinct (bvsub x (bvneg k)) (bvadd x k)))",
        ))

    # 2c. Production shift-pair observations: prove EVERY rewrite actually made
    #     by `simplify_ir_expressions` is UNSAT, and check canonical pairs.
    sext_check_start = len(z3_checks)
    sext_rewritten: list[tuple[int, int, int, int]] = []
    for w, s1, s2, rewritten, sb in sext_obs:
        if rewritten:
            sext_rewritten.append((w, s1, s2, sb))
            if sb == 0 or sb >= w:
                raise AssertionError(f"Production shift-sext produced invalid sb={sb} for w={w}")
            eff_s1 = s1 & (w - 1)
            eff_s2 = s2 & (w - 1)
            body = (
                f"(declare-const x (_ BitVec {w}))\n"
                f"(assert (distinct "
                f"(bvashr (bvshl x (_ bv{eff_s1} {w})) (_ bv{eff_s2} {w})) "
                f"((_ sign_extend {w - sb}) ((_ extract {sb - 1} 0) x))))"
            )
            z3_checks.append((f"prod_sext_w{w}_s{s1}_{s2}_sb{sb}", body))

    # 2d. Production negative-offset observations: parse the COMPLETE emitted C
    #     expression from `run_ir_c_backend` (failing closed on any unmodeled
    #     syntax or mismatched/narrowing cast width) and prove exact bit-vector
    #     equivalence in Z3.
    if len(negoff_obs) != 42:
        raise AssertionError(f"Expected 42 NEGOFF observations from production backend, got {len(negoff_obs)}")
    negoff_check_start = len(z3_checks)
    ident_re_by_w = {
        w: re.compile(rf"^(?:\(uint{w}_t\))?a1$") for w in (32, 64)
    }
    bin_re_by_w = {
        w: re.compile(
            rf"^(?:\(uint{w}_t\))?a1\s*([+-])\s*"
            rf"(?:\(uint{w}_t\))?(0x[0-9a-fA-F]+|[0-9]+)(?:ULL|U)?$"
        )
        for w in (32, 64)
    }
    # Self-check (HeyDeer Finding #3): a narrowing cast like `(uint32_t)a1 - 1`
    # on a 64-bit op MUST be rejected by the parser rather than treated as 64-bit.
    assert bin_re_by_w[64].fullmatch("(uint32_t)a1 - 1") is None
    assert ident_re_by_w[64].fullmatch("(uint32_t)a1") is None
    for w, ir_op, c_val, expr in negoff_obs:
        orig_bv = "bvadd" if ir_op == "add" else "bvsub"
        mask = (1 << w) - 1
        c_masked = c_val & mask
        stripped = expr.strip()
        if ident_re_by_w[w].fullmatch(stripped):
            rhs_smt = "x"
        else:
            m = bin_re_by_w[w].fullmatch(stripped)
            if not m:
                raise AssertionError(
                    f"Unmodeled backend NEGOFF expression for ({w}, {ir_op}, {c_val:#x}): {stripped!r}"
                )
            emitted_op = "bvadd" if m.group(1) == "+" else "bvsub"
            emitted_k = int(m.group(2), 0)
            if emitted_k < 0 or emitted_k > mask:
                raise AssertionError(
                    f"Emitted constant {emitted_k:#x} out of {w}-bit range in {stripped!r}"
                )
            rhs_smt = f"({emitted_op} x (_ bv{emitted_k} {w}))"
        body = (
            f"(declare-const x (_ BitVec {w}))\n"
            f"(assert (distinct ({orig_bv} x (_ bv{c_masked} {w})) {rhs_smt}))"
        )
        z3_checks.append((f"prod_negoff_w{w}_{ir_op}_{c_masked:#x}", body))

    # ------------------------------------------------------------------
    # Step 3: Run Z3 and cross-check every production decision
    # ------------------------------------------------------------------
    results = run_z3_batch(z3_checks)

    # 3a. Verify ALL 1,000 production CPrinter cast-collapse decisions!
    prod_collapsed_total = 0
    prod_rejected_unsound = 0
    rule4a_count = 0
    rule4b_count = 0
    for idx, key in enumerate(cast_keys):
        w_src, s_src, w_mid, s_mid, w_out, s_out = key
        z3_res = results[idx]
        prod_collapsed = cast_obs[key]
        if z3_res not in ("unsat", "sat"):
            raise AssertionError(f"Z3 returned {z3_res} for cast triple {key}")
        if prod_collapsed:
            prod_collapsed_total += 1
            if z3_res != "unsat":
                raise AssertionError(
                    f"UNSOUND PRODUCTION CAST COLLAPSE: CPrinter collapsed "
                    f"(src=({w_src},{s_src}), mid=({w_mid},{s_mid}), out=({w_out},{s_out})) "
                    f"but Z3 proved it NOT equivalent (sat)!"
                )
        else:
            if z3_res == "sat":
                prod_rejected_unsound += 1

        # Count distinct Rule 4a / Rule 4b configs (s_out=0 representative).
        if s_out == 0:
            if w_out <= w_mid:
                assert z3_res == "unsat", f"Rule 4a expected unsat for {key}"
                rule4a_count += 1
            elif w_src <= w_mid and (s_src == s_mid or ((not s_src) and w_src < w_mid)):
                assert z3_res == "unsat", f"Rule 4b expected unsat for {key}"
                rule4b_count += 1

    # Explicit negative controls (both Z3-SAT and production-rejected).
    neg_specs = [
        (32, 1, 32, 0, 64, 0),  # (u64)(u32)(i32)x
        (64, 0, 32, 0, 64, 0),  # (u64)(u32)(u64)x
        (8, 1, 16, 0, 64, 0),   # (u64)(u16)(i8)x
    ]
    key_to_idx = {k: i for i, k in enumerate(cast_keys)}
    for k in neg_specs:
        if results[key_to_idx[k]] != "sat":
            raise AssertionError(f"Negative control {k} unexpectedly UNSAT")
        if cast_obs[k]:
            raise AssertionError(f"Production CPrinter collapsed unsound negative control {k}")

    # 3b. Verify universal negative-offset proofs.
    for i in range(univ_negoff_start, sext_check_start):
        if results[i] != "unsat":
            raise AssertionError(f"Universal mod-neg proof failed: {z3_checks[i][0]} -> {results[i]}")

    # 3c. Verify EVERY production shift-pair rewrite is Z3-UNSAT and exact expected set matched.
    for offset, (w, s1, s2, sb) in enumerate(sext_rewritten):
        got = results[sext_check_start + offset]
        if got != "unsat":
            raise AssertionError(
                f"UNSOUND PRODUCTION SHIFT-SEXT: simplify_ir_expressions rewrote "
                f"(w={w}, s1={s1}, s2={s2}) -> OP_SEXT(sb={sb}) but Z3 returned {got}!"
            )
    probe_shifts = (0, 1, 7, 8, 15, 16, 24, 31, 32, 48, 56, 63)
    expected_sext = {
        (w, s1, s2, w - (s1 & (w - 1)))
        for w in (32, 64)
        for s1 in probe_shifts
        for s2 in probe_shifts
        if (s1 & (w - 1)) == (s2 & (w - 1))
        and (w - (s1 & (w - 1))) in (8, 16, 32)
        and (w - (s1 & (w - 1))) < w
    }
    if set(sext_rewritten) != expected_sext:
        raise AssertionError(
            f"Production shift-sext set mismatch: got {sorted(sext_rewritten)}, expected {sorted(expected_sext)}"
        )

    # 3d. Verify EVERY production negative-offset backend emission is Z3-UNSAT.
    for offset, obs in enumerate(negoff_obs):
        got = results[negoff_check_start + offset]
        if got != "unsat":
            raise AssertionError(
                f"UNSOUND PRODUCTION NEG-OFFSET EMISSION: {obs} -> Z3 returned {got}!"
            )

    print(
        f"OK: Z3 + production matcher conformance proved "
        f"(cast_triples=1000, prod_collapsed={prod_collapsed_total}, "
        f"prod_rejected_unsound={prod_rejected_unsound}, "
        f"rule4a={rule4a_count}, rule4b={rule4b_count}, neg_controls={len(neg_specs)}, "
        f"mod_neg_univ=4, mod_neg_prod={len(negoff_obs)}, "
        f"shift_sext_grid={len(sext_obs)}, shift_sext_rewritten={len(sext_rewritten)})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
