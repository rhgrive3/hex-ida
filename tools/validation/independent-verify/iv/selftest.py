"""Self-test of the verifier (used by tests/independent-verify.test.mjs).

Every check is a statement about the verifier, not about the decompiler, so
the result does not change when the decompiler changes:

  identity   the original source as its own "decompilation" must pass
             (false-positive guard, incl. upper-garbage narrow args,
             memory side effects and external calls)
  mutants    hand-written wrong decompilations must be detected
  fixtures   every frozen regression fixture (minimal source + the defective
             decompiler output that was found) must still be detected on its
             minimal input
  lifter     a sample of SMT lifter encoding classes must agree with Unicorn
  smt        identity must be proven equivalent; a frozen defect must be
             nonequivalent and confirmed by concrete replay

Missing tools produce {"skipped": reason}; never a pass.
"""
from __future__ import annotations

import json
import shutil
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
FIXTURES = HERE / "regressions"
REQUIRED_FIXTURES = frozenset(["f_calls_abi_0_O1.json","f_calls_abi_3_O0.json","f_calls_abi_7_O1.json","f_fp_10_O1.json","f_fp_12_O0.json","f_int_expr_9_O2.json","f_loop_phi_2_O1.json","f_memory_alias_5_O1.json","f_simd_13_O1.json","f_simd_1_O2.json","f_simd_2_O1.json","f_simd_6_O1.json"])

def _complete_report_inventory(report):
    # Do not infer expected keys from an execution loop or its output.
    expected = json.loads(Path(__file__).with_name("selftest-inventory.json").read_text(encoding="utf-8"))
    if not isinstance(expected, dict) or set(expected) != {"identity", "mutants", "lifter"}:
        return False
    if any(not isinstance(keys, list) or not keys
           or any(not isinstance(key, str) or not key for key in keys)
           or len(set(keys)) != len(keys) for keys in expected.values()):
        return False
    return all(isinstance(report.get(section), dict) and set(report[section]) == set(keys)
               for section, keys in expected.items())


def load_fixtures(directory):
    files = sorted(directory.glob("*.json"))
    missing = REQUIRED_FIXTURES - {f.name for f in files}
    if missing:
        raise ValueError("missing required fixtures: " + ", ".join(sorted(missing)))
    seen = set()
    loaded = []
    for f in files:
        fx = json.loads(f.read_text())
        if fx["id"] in seen:
            raise ValueError("duplicate fixture ID: " + fx["id"])
        seen.add(fx["id"])
        loaded.append((f, fx))
    return loaded

SUBJECTS = {
    "st_narrow": ("""#include <stdint.h>
int32_t st_narrow(int32_t a, uint16_t b, int8_t c) {
  return (a >> 3) + (int32_t)b * (int32_t)c - (int32_t)((uint32_t)a >> 29);
}
""", {
        "return-drop": "#include <stdint.h>\nint32_t st_narrow(int32_t a, uint16_t b, int8_t c) "
                       "{ (void)a; (void)b; (void)c; return 0; }",
        "width-change": """#include <stdint.h>
int32_t st_narrow(int32_t a, uint16_t b, int8_t c) {
  return (a >> 3) + (int32_t)(uint8_t)b * (int32_t)c - (int32_t)((uint32_t)a >> 29);
}""",
        "signedness": """#include <stdint.h>
int32_t st_narrow(int32_t a, uint16_t b, int8_t c) {
  return (int32_t)((uint32_t)a >> 3) + (int32_t)b * (int32_t)c - (int32_t)((uint32_t)a >> 29);
}""",
    }),
    "st_mem": ("""#include <stdint.h>
void st_mem(uint32_t *p, uint64_t *q, uint32_t n) {
  for (uint32_t i = 0; i < (n & 7u); ++i) p[i] = p[i] * 3u + i;
  *q += n;
}
""", {
        "store-drop": """#include <stdint.h>
void st_mem(uint32_t *p, uint64_t *q, uint32_t n) {
  for (uint32_t i = 0; i < (n & 7u); ++i) p[i] = p[i] * 3u + i;
}""",
        "cond-invert": """#include <stdint.h>
void st_mem(uint32_t *p, uint64_t *q, uint32_t n) {
  for (uint32_t i = 0; i <= (n & 7u); ++i) p[i] = p[i] * 3u + i;
  *q += n;
}""",
        # Non-termination: exercises the recompiled-side timeout budget
        # (skipped vectors must never turn into a pass).
        "loop-hang": """#include <stdint.h>
void st_mem(uint32_t *p, uint64_t *q, uint32_t n) {
  for (uint32_t i = 0; i < (n & 7u);) p[i] = p[i] * 3u + i;
  *q += n;
}""",
    }),
    "st_call": ("""#include <stdint.h>
extern int64_t ext_a(int64_t, int32_t);
extern void ext_b(uint64_t *);
int64_t st_call(int64_t x, int32_t k, uint64_t *m) {
  int64_t r = ext_a(x + 1, k);
  ext_b(m);
  return r ^ x;
}
""", {
        "eval-order": """#include <stdint.h>
extern int64_t ext_a(int64_t, int32_t);
extern void ext_b(uint64_t *);
int64_t st_call(int64_t x, int32_t k, uint64_t *m) {
  ext_b(m);
  int64_t r = ext_a(x + 1, k);
  return r ^ x;
}""",
        "arg-misclassify": """#include <stdint.h>
extern int64_t ext_a(int64_t, int32_t);
extern void ext_b(uint64_t *);
int64_t st_call(int64_t x, int32_t k, uint64_t *m) {
  int64_t r = ext_a(x + 1, (int32_t)(int16_t)k);
  ext_b(m);
  return r ^ x;
}""",
    }),
}


# The original does not terminate on part of the input space (those vectors
# are "exceptional" and never compared). Identity must still pass although the
# recompiled side hangs there too (timeout budget must not starve compared
# vectors); a mutant that hangs on more inputs must be detected.
HANG_SRC = """#include <stdint.h>
uint32_t st_hang(uint32_t n, uint32_t m) {
  while ((n & 3u) == 3u) __asm__ volatile("");
  return n * 3u + m;
}
"""
HANG_MUT = HANG_SRC.replace("(n & 3u) == 3u", "(n & 1u) == 1u")


def _missing_tools():
    from . import toolchain as tc
    for exe in ("qemu-aarch64", "clang", "ld.lld"):
        if shutil.which(exe) is None:
            return f"{exe} not found"
    try:
        import z3  # noqa: F401
        import unicorn  # noqa: F401
    except ImportError as e:
        return f"python module missing: {e.name}"
    if not Path(tc.SYSROOT).exists():
        return f"aarch64 sysroot {tc.SYSROOT} not found"
    return None


def run_selftest(build_root: Path, with_smt=True):
    from . import toolchain as tc
    miss = _missing_tools()
    if miss:
        return {"skipped": miss}
    from .reduce import check_fixture
    from .subject import build_from_source
    from .verify import Options, original_exe, verify_subject
    t0 = time.time()
    build_dir = str(build_root / "build")
    tc.runtime_objects(build_dir)
    original_exe(build_dir)
    opts = Options(vectors=32, build_dir=build_dir)
    out = {"identity": {}, "mutants": {}, "fixtures": {}, "lifter": {}, "smt": {}}
    subjects = {}
    for name, (src, muts) in SUBJECTS.items():
        subj = build_from_source(name, src, name, "O1", build_root / name / "subj")
        subjects[name] = subj
        rep = verify_subject(subj, {"status": 0, "code": src}, opts, build_root / name / "identity")
        out["identity"][name] = rep["verdict"]
        for op, code in muts.items():
            r = verify_subject(subj, {"status": 0, "code": code}, opts, build_root / name / op)
            out["mutants"][f"{name}:{op}"] = r["verdict"]
    hsubj = build_from_source("st_hang", HANG_SRC, "st_hang", "O1", build_root / "st_hang" / "subj")
    hopts = Options(vectors=32, build_dir=build_dir, timeout_ms=250)
    hid = verify_subject(hsubj, {"status": 0, "code": HANG_SRC}, hopts, build_root / "st_hang" / "identity")
    out["identity"]["st_hang"] = hid["verdict"]
    out["mutants"]["st_hang:loop-cond"] = verify_subject(hsubj, {"status": 0, "code": HANG_MUT}, hopts,
                                                         build_root / "st_hang" / "mut")["verdict"]
    out["budget"] = {"originalNonTerminatingVectors": hid.get("vectors", {}).get("exceptional", 0)}
    for f, fx in load_fixtures(FIXTURES):
        r = check_fixture(fx, build_root / "fx" / f.stem, build_dir)
        out["fixtures"][fx["id"]] = r["frozenDetected"]
    from .smt import validate
    for cls in ("ADDSUB_REG", "BITFIELD", "CSEL", "LDST_REG", "LDSTP", "FP_DP2", "FCVT_INT"):
        s = validate.validate_class(cls, samples=60, seed=7, min_valid=20)
        out["lifter"][cls] = {"valid": s["valid"], "mismatch": s["mismatch"], "validated": s["validated"]}
    if with_smt:
        from . import recompile
        from .smt import equiv
        from .smt.campaign import validated_classes
        ok, _rep = validated_classes(build_dir)
        subj = subjects["st_narrow"]
        b = recompile.build(subj, SUBJECTS["st_narrow"][0], "st_narrow", "O2sem", build_root / "smt", build_dir)
        po, pd = equiv.programs_for(subj, build_root / "st_narrow" / "subj" / "orig.elf", b.exe, "st_narrow")
        out["smt"]["identity"] = equiv.check(subj, po, pd, ok, timeout_s=20)["kind"]
        b2 = recompile.build(subj, SUBJECTS["st_narrow"][1]["width-change"], "st_narrow", "O2sem",
                             build_root / "smt2", build_dir)
        po, pd = equiv.programs_for(subj, build_root / "st_narrow" / "subj" / "orig.elf", b2.exe, "st_narrow")
        from . import oracle_unicorn, verify
        from .smt import replay

        def replayer(model, predicted, ncalls=0):
            return replay.confirm(subj, model, original_exe(build_dir), b2.exe, build_root / "smt2" / "replay",
                                  predicted, verify.execute, oracle_unicorn.run_plan, ncalls)
        out["smt"]["width-change"] = equiv.check(subj, po, pd, ok, timeout_s=20, replayer=replayer)["kind"]
    out["seconds"] = round(time.time() - t0, 1)
    detected = ("mismatch", "mismatch-declared-loss")
    out["ok"] = (_complete_report_inventory(out)
                 and all(v == "pass" for v in out["identity"].values())
                 and all(v in detected for v in out["mutants"].values())
                 and bool(out["fixtures"]) and all(out["fixtures"].values())
                 and out["budget"]["originalNonTerminatingVectors"] >= 3
                 and all(v["validated"] for v in out["lifter"].values())
                 and (not with_smt or (out["smt"]["identity"] == "equivalent"
                                       and out["smt"]["width-change"] == "nonequivalent-confirmed")))
    return out
