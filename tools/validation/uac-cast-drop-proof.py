#!/usr/bin/env python3
"""
Z3 (QF_BV) proof for dropping a cast on an operand of a C binary operator
(`stripUac` in js/decompiler/ida-expr.js, `strip_uac` in
cpp/src/decompiler/ida_expr_tidy.cpp; REG-UAC-SIGN-CHANGE-CAST).

The rule rewrites `(T)e OP o` to `e OP o` when T is no narrower than e, the
usual arithmetic conversions reach the same common type C either way, and

    T == C  or  T == type(e)  or  (T wider than e and (e unsigned or T signed)).

`OP` sees both operands only after conversion to C, so the rewrite is sound iff
convert(C, convert(T, e)) == convert(C, e) for every value of e. This script
proves that for every admitted (e, T, o) triple over {8,16,32,64,128} x
{signed, unsigned}. As a negative control it also requires a differing value for
every triple the guard refuses, other than those where T is as wide as C (the
sign of T is then irrelevant; refusing them only keeps a redundant cast).

The condition proved is read out of both production sources, so a changed guard
fails here instead of leaving a proof of something else.
"""
import itertools
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
WIDTHS = (8, 16, 32, 64, 128)
TYPES = [(w, s) for w in WIDTHS for s in (True, False)]


def squash(text):
    return re.sub(r"\s+", "", text)


GUARDS = {
    "js/decompiler/ida-expr.js":
        "if(!(sameType(t,beforeC)||sameType(t,et)||(t.w>et.w&&(!et.s||t.s))))returnside;",
    "cpp/src/decompiler/ida_expr_tidy.cpp":
        "if(is_int(bc)&&same_type(c.arena,bc,ac)&&(same_type(c.arena,t,bc)||"
        "same_type(c.arena,t,et)||(t.w>et.w&&(!et.s||t.s)))){",
}
for rel, guard in GUARDS.items():
    if guard not in squash((ROOT / rel).read_text(encoding="utf-8")):
        sys.exit(f"{rel}: the cast-drop guard is not the one proved here")


def promote(t):
    return (32, True) if t[0] < 32 else t


def common(a, b):
    """C usual arithmetic conversions, rank = width."""
    a, b = promote(a), promote(b)
    if a[0] != b[0]:
        return a if a[0] > b[0] else b
    return (a[0], a[1] and b[1])


def convert(expr, src, dst):
    if dst[0] <= src[0]:
        return f"((_ extract {dst[0] - 1} 0) {expr})"
    op = "sign_extend" if src[1] else "zero_extend"
    return f"((_ {op} {dst[0] - src[0]}) {expr})"


def admitted(e, t, c):
    return t == c or t == e or (t[0] > e[0] and (not e[1] or t[1]))


cases = {}
for e, t, o in itertools.product(TYPES, repeat=3):
    if t[0] < e[0]:
        continue
    c = common(t, o)
    if common(e, o) != c:
        continue
    cases[(e, t, c)] = admitted(e, t, c)

script = ["(set-logic QF_BV)"]
for e, t, c in cases:
    script += [
        "(push)",
        f"(declare-const x (_ BitVec {e[0]}))",
        f"(assert (distinct {convert(convert('x', e, t), t, c)} {convert('x', e, c)}))",
        "(check-sat)",
        "(pop)",
    ]
run = subprocess.run(["z3", "-in"], input="\n".join(script), text=True,
                     capture_output=True, timeout=120, check=False)
verdicts = run.stdout.split()
if run.returncode != 0 or len(verdicts) != len(cases):
    sys.exit(f"z3 gave {len(verdicts)} verdicts for {len(cases)} cases: {run.stdout[:400]}{run.stderr[:400]}")
bad = [(case, ok, v) for (case, ok), v in zip(cases.items(), verdicts)
       if v != ("unsat" if ok or case[1][0] == case[2][0] else "sat")]
if bad:
    sys.exit("unexpected verdict: " + "; ".join(map(str, bad[:8])))
print(f"uac cast drop: {sum(cases.values())} admitted cases proved equal, "
      f"{verdicts.count('sat')} refused cases differ")
