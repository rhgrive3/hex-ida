#!/usr/bin/env python3
"""
Z3 SMT-LIB2 (QF_BV) Equivalence Proof for IR Cast Collapse, Modular
Negative-Offset Normalization, and Shift-Based Sign-Extension Folding.

Uses the `z3` CLI directly (no Python z3-solver binding required) so it runs
identically in local environments and CI with plain `python3`.

Covers:
  1. Nested GP integer cast collapse Rule 4a (600 configurations):
       out_bits <= mid_bits  ==>  cast(out, cast(mid, x)) == cast(out, x)
     across all widths in {8, 16, 32, 64, 128} and signed/unsigned combinations.
  2. Nested GP integer cast collapse Rule 4b (100 configurations):
       src_bits <= mid_bits < out_bits AND
       (src_signed == mid_signed OR (not src_signed AND src_bits < mid_bits))
       ==>  cast(out, cast(mid, x)) == cast(out, x)
  3. Negative controls proving necessity of Rule 4b preconditions (3 SAT checks):
     - signed->unsigned same width before widening: (u64)(u32)(i32)x != (u64)(i32)x
     - narrowing at mid before widening: (u64)(u32)(u64)x != (u64)x
     - signed narrow->wider unsigned before widening: (u64)(u16)(i8)x != (u64)(i8)x
  4. Unsigned modular addition/subtraction of small negative constants (4 checks):
       x + (-k mod 2^w) == x - k (mod 2^w)
       x - (-k mod 2^w) == x + k (mod 2^w)
     for w in {32, 64} and k in [1, 0x100000].
  5. Shift-left + arithmetic-shift-right sign-extension idiom (5 checks):
       ASR(SHL(x, w - sb), w - sb) == SignExt(w - sb, Extract(sb - 1, 0, x))
     for (w=64, sb in {8, 16, 32}) and (w=32, sb in {8, 16}).

Usage:
  python3 tools/validation/cast-expr-simplify-proof.py
"""
import subprocess
import sys


def smt_cast(expr: str, src_w: int, src_s: bool, dst_w: int) -> str:
    if dst_w == src_w:
        return expr
    if dst_w < src_w:
        return f"((_ extract {dst_w - 1} 0) {expr})"
    ext = "sign_extend" if src_s else "zero_extend"
    return f"((_ {ext} {dst_w - src_w}) {expr})"


def run_z3_batch(checks: list[tuple[str, str, str]]) -> None:
    lines = ["(set-logic QF_BV)"]
    for label, body, _expected in checks:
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
        timeout=60,
        check=True,
    )
    results = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
    if len(results) != len(checks):
        raise AssertionError(
            f"Unexpected Z3 output count: got {len(results)}, expected {len(checks)}\n"
            f"stdout={proc.stdout[:400]}\nstderr={proc.stderr[:400]}"
        )
    for (label, _body, expected), got in zip(checks, results):
        if got != expected:
            raise AssertionError(
                f"PROOF FAILED [{label}]: expected {expected}, got {got}"
            )


def main() -> int:
    widths = [8, 16, 32, 64, 128]
    checks: list[tuple[str, str, str]] = []

    # 1. Rule 4a: narrowing or equal outer width drops mid GP integer cast.
    count_4a = 0
    for w_src in widths:
        for s_src in (False, True):
            for w_mid in widths:
                for s_mid in (False, True):
                    for w_out in widths:
                        if w_out > w_mid:
                            continue
                        for s_out in (False, True):
                            mid = smt_cast("x", w_src, s_src, w_mid)
                            lhs = smt_cast(mid, w_mid, s_mid, w_out)
                            rhs = smt_cast("x", w_src, s_src, w_out)
                            body = (
                                f"(declare-const x (_ BitVec {w_src}))\n"
                                f"(assert (distinct {lhs} {rhs}))"
                            )
                            checks.append((
                                f"4a src=({w_src},{s_src}) mid=({w_mid},{s_mid}) out=({w_out},{s_out})",
                                body,
                                "unsat",
                            ))
                            count_4a += 1

    # 2. Rule 4b: widening outer cast drops mid GP integer cast under exact precondition.
    count_4b = 0
    for w_src in widths:
        for s_src in (False, True):
            for w_mid in widths:
                if w_src > w_mid:
                    continue
                for s_mid in (False, True):
                    if not (s_src == s_mid or ((not s_src) and w_src < w_mid)):
                        continue
                    for w_out in widths:
                        if w_out <= w_mid:
                            continue
                        for s_out in (False, True):
                            mid = smt_cast("x", w_src, s_src, w_mid)
                            lhs = smt_cast(mid, w_mid, s_mid, w_out)
                            rhs = smt_cast("x", w_src, s_src, w_out)
                            body = (
                                f"(declare-const x (_ BitVec {w_src}))\n"
                                f"(assert (distinct {lhs} {rhs}))"
                            )
                            checks.append((
                                f"4b src=({w_src},{s_src}) mid=({w_mid},{s_mid}) out=({w_out},{s_out})",
                                body,
                                "unsat",
                            ))
                            count_4b += 1

    # 3. Negative controls: violating Rule 4b preconditions MUST be SAT.
    neg_specs = [
        ("neg_signed_to_unsigned_widen", 32, True, 32, False, 64),
        ("neg_narrow_before_widen", 64, False, 32, False, 64),
        ("neg_signed8_to_u16_widen", 8, True, 16, False, 64),
    ]
    for label, w_src, s_src, w_mid, s_mid, w_out in neg_specs:
        mid = smt_cast("x", w_src, s_src, w_mid)
        lhs = smt_cast(mid, w_mid, s_mid, w_out)
        rhs = smt_cast("x", w_src, s_src, w_out)
        body = (
            f"(declare-const x (_ BitVec {w_src}))\n"
            f"(assert (distinct {lhs} {rhs}))"
        )
        checks.append((label, body, "sat"))

    # 4. Unsigned modular add/sub negative constant normalization.
    for w in (32, 64):
        body_add = (
            f"(declare-const x (_ BitVec {w}))\n"
            f"(declare-const k (_ BitVec {w}))\n"
            f"(assert (bvuge k (_ bv1 {w})))\n"
            f"(assert (bvule k (_ bv1048576 {w})))\n"
            f"(assert (distinct (bvadd x (bvneg k)) (bvsub x k)))"
        )
        checks.append((f"mod_add_neg_{w}", body_add, "unsat"))
        body_sub = (
            f"(declare-const x (_ BitVec {w}))\n"
            f"(declare-const k (_ BitVec {w}))\n"
            f"(assert (bvuge k (_ bv1 {w})))\n"
            f"(assert (bvule k (_ bv1048576 {w})))\n"
            f"(assert (distinct (bvsub x (bvneg k)) (bvadd x k)))"
        )
        checks.append((f"mod_sub_neg_{w}", body_sub, "unsat"))

    # 5. Shift-left + arithmetic-shift-right sign-extension idiom.
    count_sext = 0
    for w, sbs in [(64, [8, 16, 32]), (32, [8, 16])]:
        for sb in sbs:
            sh = w - sb
            body = (
                f"(declare-const x (_ BitVec {w}))\n"
                f"(assert (distinct "
                f"(bvashr (bvshl x (_ bv{sh} {w})) (_ bv{sh} {w})) "
                f"((_ sign_extend {sh}) ((_ extract {sb - 1} 0) x))))"
            )
            checks.append((f"shift_sext_w{w}_sb{sb}", body, "unsat"))
            count_sext += 1

    run_z3_batch(checks)
    print(
        f"OK: Z3 proved all cast-collapse and expression rules "
        f"(rule4a={count_4a}, rule4b={count_4b}, neg_controls={len(neg_specs)}, "
        f"mod_neg=4, shift_sext={count_sext})"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
