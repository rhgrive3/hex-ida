#!/usr/bin/env python3
"""Check x86 integer identities with Z3 and exercise the production return matcher.

These are scoped lemmas, not a proof of the whole decompiler. CPU comparisons
live in test_x86_64_isa_exec_oracle_native.cpp. Optional baseline replay expects
six high-word mismatches, not six successes or missing inputs.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import subprocess
import sys
import tempfile
from typing import Any, Dict, List

import z3

ROOT = pathlib.Path(__file__).resolve().parents[3]


def run_formal_proofs():
    results = []

    def check(name, claim, *, domain=True, refute=False):
        solver = z3.Solver()
        solver.set(timeout=15000)
        solver.add(domain)
        if solver.check() != z3.sat:
            raise RuntimeError(f"{name}: empty or indeterminate domain")
        solver.add(z3.Not(claim))
        answer = solver.check()
        status = "REFUTED" if answer == z3.sat else "PROVEN" if answer == z3.unsat else "UNVERIFIED"
        results.append({
            "id": name, "status": status,
            "ok": answer == (z3.sat if refute else z3.unsat),
            "counterexample": str(solver.model()) if answer == z3.sat else None,
            "reason": solver.reason_unknown() if answer == z3.unknown else None,
        })

    x, y = z3.BitVecs("x y", 32)
    a, b = z3.BitVecs("a b", 64)
    zero = z3.ZeroExt(32, x)
    sign = z3.SignExt(32, x)
    low = z3.Extract(31, 0, a)
    check("P1_baseline_signed_return", zero == sign, refute=True)
    check("P2_eax_write", z3.ZeroExt(32, low) == a & 0xffffffff)
    check("P3_movsxd_cdqe", sign == z3.If(x < 0, zero | 0xffffffff00000000, zero))
    extensions, partial = [], []
    for w in (8, 16):
        narrow = z3.Extract(w - 1, 0, b)
        mask = (1 << w) - 1
        extensions.extend([
            z3.ZeroExt(32, z3.SignExt(32 - w, narrow)) ==
            z3.If(narrow < 0, (b & mask) | (0xffffffff ^ mask), b & mask),
            z3.ZeroExt(64 - w, narrow) == b & mask,
        ])
        partial.append(z3.Concat(z3.Extract(63, w, a), narrow) ==
                       (a & ~mask) | (b & mask))
    check("P4_movsx_movzx_to_eax", z3.And(*extensions))
    # Legacy scalar SSE keeps the upper dword of the low 64-bit lane.
    partial.append(z3.Concat(z3.Extract(63, 32, a), z3.Extract(31, 0, b)) ==
                   (a & 0xffffffff00000000) | (b & 0xffffffff))
    check("P5_partial_write", z3.And(*partial))
    check("P6_add32", z3.ZeroExt(32, x+y) == (zero + z3.ZeroExt(32, y)) & 0xffffffff)
    # Signed CDQ; IDIV, not an arbitrary EDX:EAX. Exclude both #DE cases.
    # Prove the return conversion, taking signed truncation toward zero
    # from SMT-LIB bvsdiv. This does not certify a division implementation.
    quotient = x / y
    check("P7_cdq_idiv32_return", z3.ZeroExt(32, quotient) ==
          (z3.SignExt(32, quotient) & 0xffffffff),
          domain=z3.And(y != 0, z3.Or(x != 0x80000000, y != -1)))
    # For any negative EAX the two legal exits agree in the low word only.
    choose = z3.Bool("cdqe_exit")
    joined = z3.If(choose, sign, zero)
    check("P8_mixed_exits", z3.And(zero != sign, (joined == sign) == choose,
                                  (joined == zero) == z3.Not(choose)), domain=x < 0)
    # A caller interpreting the same return as int32 or uint32 cannot recover
    # signedness from its low word. Check the exact ambiguity boundary.
    check("P9_widened_caller_views", z3.And(z3.Extract(31, 0, sign) == x,
                                          (zero != sign) == (x < 0)))

    for w in (16, 32, 64):
        src = z3.Extract(w-1, 0, b)
        dst = z3.Extract(w-1, 0, a)
        # Independent reference: concatenate the operands and take a window.
        # Enumerating the masked count avoids unconstrained host-language shifts.
        for left in (False, True):
            pair = z3.Concat(dst, src) if left else z3.Concat(src, dst)
            checks = []
            for n in range(1, min(w, 63 if w == 64 else 31) + 1):
                offset = w-n if left else n
                ref = z3.Extract(offset+w-1, offset, pair)
                carry = z3.Extract(offset+w, offset+w, pair) if left else z3.Extract(n-1, n-1, pair)
                full = (a << n | z3.LShR(b & ((1 << w)-1), w-n)) if left else (
                    z3.LShR(a & ((1 << w)-1), n) | (b << (w-n)))
                res = z3.Extract(w-1, 0, full)
                cf = z3.Extract(0, 0, z3.LShR(a, w-n if left else n-1))
                checks.extend([res == ref, cf == carry])
                if n == 1:
                    checks.append(z3.Extract(w-1, w-1, dst ^ res) ==
                                  (z3.Extract(w-1, w-1, dst) ^ z3.Extract(w-1, w-1, ref)))
            check(f"SH{'LD' if left else 'RD'}{w}_nonzero", z3.And(*checks))
        for leading in (False, True):
            # REG-X86-COUNT-F3: partition by the first set bit (or zero).
            # Proving each prefix separately avoids a 64-term symbolic sum
            # timing out on TZCNT64. Higher/lower unexamined bits stay free.
            position = z3.BitVecVal(w, 8)
            partitions = []
            for i in reversed(range(w)):
                bit = w - 1 - i if leading else i
                value = (63 - bit) - (64 - w) if leading else bit
                position = z3.If(z3.Extract(bit, bit, src) == 1, value, position)
                mask = ((1 << (i + 1)) - 1) << (bit if leading else 0)
                partitions.append((src & mask) == (1 << bit))
            checks = [(position == i) == match for i, match in enumerate(reversed(partitions))]
            checks.extend([(position == w) == (src == 0), z3.ULE(position, w)])
            check(f"{'LZ' if leading else 'TZ'}CNT{w}", z3.And(*checks))
    return results


def check_native_matcher():
    """Bind the EAX contract to actual clean/recompile and legacy output."""
    with tempfile.TemporaryDirectory() as td:
        exe = pathlib.Path(td) / "width"
        sources = ["targets/x86_64_decode", "targets/x86_64_decomp", "targets/x86_64_semantic_emit",
                   "cfg/cfg_engine", "cfg/loop_engine", "decompiler/c_emitter",
                   "decompiler/user_context", "decompiler/user_context_apply"]
        subprocess.run([os.environ.get("CXX", "c++"), "-std=c++20", "-Icpp/include", "-Icpp/src",
                        *[f"cpp/src/{s}.cpp" for s in sources],
                        "cpp/tests/test_x86_64_return_width_native.cpp", "-o", str(exe)],
                       cwd=ROOT, check=True, timeout=120)
        subprocess.run([str(exe)], check=True, timeout=15, stdout=sys.stderr)


def verify_baseline_six_cases(baseline_root: pathlib.Path, compiler: str = "gcc") -> List[Dict[str, Any]]:
    cases = [
        ("clang-O2", "f0074", 74),
        ("clang-O2", "f0097", 97),
        ("clang-O2", "f0122", 122),
        ("clang-Os", "f0074", 74),
        ("clang-Os", "f0097", 97),
        ("clang-Os", "f0122", 122),
    ]
    out: List[Dict[str, Any]] = []
    out_dir = baseline_root / "out"
    for variant, fn, idx in cases:
        dec_path = out_dir / variant / "decompiled.json"
        code_path = out_dir / variant / "code.json"
        cmp_path = out_dir / variant / "examples" / f"{fn}-compare.c"
        if not dec_path.exists() or not code_path.exists():
            out.append({"variant": variant, "id": fn, "status": "MISSING_BASELINE_FILE"})
            continue

        dec = json.loads(dec_path.read_text())
        code_list = json.loads(code_path.read_text())
        dr = next(r for r in dec["results"] if r["i"] == idx)
        cr = next(r for r in code_list if r["i"] == idx)
        raw_c = dr["c"]
        ret_sig = next(
            (ln.strip() for ln in raw_c.splitlines() if f"q{idx:04d}(" in ln and "typedef" not in ln),
            "",
        )
        # Extract reference function from *-compare.c (line starting with uint64_t fXXXX)
        ref_line = ""
        if cmp_path.exists():
            for ln in cmp_path.read_text().splitlines():
                if ln.startswith(f"uint64_t {fn}("):
                    ref_line = ln
                    break

        row: Dict[str, Any] = {
            "variant": variant,
            "id": fn,
            "addr": hex(cr["addr"]),
            "bytecode_hex": cr["code"],
            "wasm_hash": dec.get("hash"),
            "emitted_sig": ret_sig,
            "emitted_ret_type": ret_sig.split()[0] if ret_sig else None,
            "status": "EXTRACTED",
        }
        # Compare with fixed deterministic 256-vector harness if ref_line is present
        if ref_line:
            with tempfile.TemporaryDirectory() as td:
                src = pathlib.Path(td) / "cmp.c"
                exe = pathlib.Path(td) / "cmp"
                harness = f"""
#include <stdint.h>
#include <stdio.h>
{ref_line}
{raw_c}
static uint64_t splitmix64(uint64_t *s) {{
  uint64_t z = (*s += 0x9e3779b97f4a7c15ULL);
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  return z ^ (z >> 31);
}}
int main(void) {{
  static const uint64_t b[8] = {{0ULL,1ULL,0x7fffffffULL,0x80000000ULL,0xffffffffULL,0x7fffffffffffffffULL,0x8000000000000000ULL,0xffffffffffffffffULL}};
  uint64_t rng = 0x20270101A04ULL;
  int bad64 = 0, bad32 = 0, printed = 0;
  for (int k = 0; k < 256; k++) {{
    uint64_t x, y, z;
    if (k < 64) {{ x = b[k & 7]; y = b[(k >> 3) & 7]; z = b[(k * 3 + 1) & 7]; }}
    else {{ x = splitmix64(&rng); y = splitmix64(&rng); z = splitmix64(&rng); }}
    uint64_t ref = {fn}(x, y, z);
    uint64_t got = (uint64_t)q{idx:04d}(x, y, z);
    if (ref != got) {{
      bad64++;
      if (!printed) {{
        printf("CE 0x%llx 0x%llx 0x%llx 0x%llx 0x%llx\\n",
               (unsigned long long)x, (unsigned long long)y, (unsigned long long)z,
               (unsigned long long)ref, (unsigned long long)got);
        printed = 1;
      }}
    }}
    if ((uint32_t)ref != (uint32_t)got) bad32++;
  }}
  printf("SUMMARY %d %d\\n", bad64, bad32);
  return 0;
}}
"""
                src.write_text(harness)
                cproc = subprocess.run([compiler, "-O2", "-std=c11", str(src), "-o", str(exe)],
                                       capture_output=True, text=True, timeout=30)
                if cproc.returncode == 0:
                    rproc = subprocess.run([str(exe)], capture_output=True, text=True, timeout=30)
                    rproc.check_returncode()
                    ce = None
                    bad64 = bad32 = -1
                    for ln in rproc.stdout.splitlines():
                        if ln.startswith("CE "):
                            parts = ln.split()
                            ce = {"a": parts[1], "b": parts[2], "c": parts[3],
                                  "ref_u64": parts[4], "got_u64": parts[5]}
                        elif ln.startswith("SUMMARY "):
                            _, s64, s32 = ln.split()
                            bad64, bad32 = int(s64), int(s32)
                    row.update({
                        "status": "REPRODUCED_FAIL" if 0 < bad64 <= 256 and bad32 == 0 and ce
                                  else "UNEXPECTED_BASELINE",
                        "full_u64_discrepancies": bad64,
                        "low32_diagnostic_discrepancies": bad32,
                        "vectors": 256,
                        "first_counterexample": ce,
                        "note": "independent 256-vector harness (64 boundary + 192 splitmix64); baseline replay.log reports original corpus counts",
                    })
                else:
                    row["status"] = "COMPILE_ERROR"
                    row["stderr"] = cproc.stderr[:400]
        out.append(row)
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="A04 Independent Return-Width & Integer Semantics Verifier")
    ap.add_argument("--baseline-roundtrip", type=pathlib.Path, default=None,
                    help="Path to baseline/roundtrip directory for 6-case raw C verification")
    ap.add_argument("--compiler", default="gcc", help="C compiler to compile extracted C (default: gcc)")
    ap.add_argument("--json-out", type=pathlib.Path, default=None, help="Optional JSON report path")
    args = ap.parse_args()

    proofs = run_formal_proofs()
    check_native_matcher()
    rows = []
    ok = len(proofs) == 21 and all(p["ok"] for p in proofs)
    if args.baseline_roundtrip is not None:
        rows = verify_baseline_six_cases(args.baseline_roundtrip, args.compiler)
        ok = ok and len(rows) == 6 and all(r["status"] == "REPRODUCED_FAIL" for r in rows)
    report = {"solver": z3.get_version_string(), "proof_count": len(proofs), "proofs": proofs,
              "baseline_six_cases": rows, "ok": ok}
    txt = json.dumps(report, indent=2)
    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(txt + "\n")
    print(txt)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
