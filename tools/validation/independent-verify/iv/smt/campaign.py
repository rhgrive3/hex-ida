"""SMT equivalence campaign over a corpus run directory.

The lifter-validation report is cached under the build directory keyed by
the hash of the lifter sources and tool versions, so proofs are always
judged against the validation of the exact lifter that produced them.
"""
from __future__ import annotations

import hashlib
import json
import multiprocessing as mp
import time
from collections import Counter
from pathlib import Path

from .. import oracle_unicorn, recompile, verify
from .. import toolchain as tc
from ..subject import build_from_source
from . import equiv, replay, validate

HERE = Path(__file__).resolve().parent


def lifter_hash():
    h = hashlib.sha256()
    h.update(tc.verifier_source_hash().encode())
    h.update(json.dumps(tc.tool_versions(), sort_keys=True).encode())
    return h.hexdigest()[:20]


def validated_classes(build_dir: str, samples=200, jobs=4):
    path = Path(build_dir) / f"lifter-validation-{lifter_hash()}-{samples}.json"
    if path.exists():
        rep = json.loads(path.read_text())
    else:
        with mp.get_context("fork").Pool(jobs) as pool:
            stats = pool.starmap(validate.validate_class, [(n, samples, 1) for n in validate.CLASSES])
        rep = {"lifterHash": lifter_hash(), "classes": {s["class"]: s for s in stats}}
        path.parent.mkdir(parents=True, exist_ok=True)
        from ..__main__ import _atomic_text
        _atomic_text(path, json.dumps(rep, indent=1))
    if rep.get("lifterHash") != lifter_hash() or set(rep.get("classes", {})) != set(validate.CLASSES):
        raise ValueError("invalid lifter validation inventory")
    ok = {c for c, s in rep["classes"].items() if s["validated"] and s["mismatch"] == 0
          and s["valid"] >= 40 and s.get("lifterFailures") == 0 and s.get("lifterLimitations") == 0
          and s.get("coveredPatterns") == s.get("requiredPatterns") == len(set(validate.CLASSES[c]))}
    # Classes without a random-encoding generator are trusted only through
    # whole-function agreement with QEMU (not used for proofs): none here.
    return ok, rep


def _job(args):
    rep, build_dir, timeout, validated, work = args
    sid = rep["id"]
    out = {"id": sid, "category": rep.get("category"), "execVerdict": rep.get("verdict")}
    if not rep.get("code") or rep.get("verdict") in ("decompile-refused", "not-recompilable", "link-unresolved"):
        out["kind"] = "out-of-scope"
        out["reason"] = rep.get("verdict")
        return out
    t0 = time.time()
    try:
        w = Path(work)
        subj = build_from_source(sid, rep["source"], rep["function"], rep["opt"], w)
        decl_mode = rep.get("declMode")
        if decl_mode not in ("neutral", "as-is"):
            out.update(kind="unknown", reason="missing-declaration-mode")
            return out
        if rep.get("configs", {}).get("O2sem", {}).get("build") != "ok":
            out.update(kind="out-of-scope", reason="execution-O2sem-not-built")
            return out
        b = recompile.build(subj, rep["code"], rep["function"], "O2sem", w, build_dir, decl_mode)
        if not b.ok:
            out.update(kind="out-of-scope", reason=f"recompile-{b.stage}")
            return out
        if (rep.get("subjectDigest") != subj.digest()
                or rep["configs"]["O2sem"].get("executableSha256") != tc.file_sha256(b.exe)):
            out.update(kind="unknown", reason="execution-binary-identity-not-established")
            return out
        po, pd = equiv.programs_for(subj, w / "orig.elf", b.exe, rep["function"])
        orig_exe = verify.original_exe(build_dir)
        uni = oracle_unicorn.run_plan if oracle_unicorn.available() else None

        def replayer(model, predicted, ncalls=0):
            return replay.confirm(subj, model, orig_exe, b.exe, w / "replay", predicted, verify.execute, uni, ncalls)
        r = equiv.check(subj, po, pd, set(validated), timeout_s=timeout, replayer=replayer)
        out.update(r)
    except Exception as e:  # noqa: BLE001 - typed unknown, never success
        out.update(kind="unknown", reason=f"exception:{type(e).__name__}:{str(e)[:160]}")
    out["seconds"] = round(time.time() - t0, 2)
    return out


def run_smt_campaign(a):
    run = Path(a.run)
    reps = [json.loads(l) for l in open(run / "results.jsonl")]
    if a.max_subjects:
        reps = reps[:a.max_subjects]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    build_dir = str(out / "build")
    tc.runtime_objects(build_dir)
    ok, vrep = validated_classes(build_dir, jobs=a.jobs)
    (out / "lifter-validation.json").write_text(json.dumps(vrep, indent=1))
    jobs = [(r, build_dir, a.timeout, sorted(ok), str(out / "work" / r["id"].replace("@", "_"))) for r in reps]
    rows = []
    t0 = time.time()
    with mp.get_context("fork").Pool(a.jobs) as pool:
        for k, r in enumerate(pool.imap_unordered(_job, jobs)):
            rows.append(r)
            if (k + 1) % 25 == 0:
                print(f"  [{k + 1}/{len(jobs)}] {time.time() - t0:.0f}s", flush=True)
    rows.sort(key=lambda r: r["id"])
    from ..__main__ import _atomic_text
    _atomic_text(out / "smt.jsonl", "".join(json.dumps(r) + "\n" for r in rows))
    kinds = Counter(r["kind"] for r in rows)
    reasons = Counter((r.get("reason") or "").split(":")[0] for r in rows if r["kind"] == "unknown")
    cross = Counter(f"{r.get('execVerdict')}->{r['kind']}" for r in rows)
    summary = {"subjects": len(rows), "kinds": dict(kinds), "unknownReasons": dict(reasons),
               "execVsSmt": dict(cross), "validatedClasses": sorted(ok),
               "wallSeconds": round(time.time() - t0, 1)}
    _atomic_text(out / "summary.json", json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=1))
    return 0
