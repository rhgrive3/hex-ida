"""Mutation testing of the verifier itself.

Decompiler output that the verifier accepted is deliberately broken with
operators modelled on real decompiler defect classes; each mutant is then
judged by three detectors:

  syntax      clang -fsyntax-only only (the G-RECOMPILE gate's power)
  return-only fixed corner inputs, no unspecified-bit garbage, return value
              only (the power of the existing runtime oracles)
  full        this verifier (all observables, garbage, aliasing, poison A/B,
              three compilation regimes)

A mutant that survives `full` is re-checked with 4x the vectors; survivors
of that are reported individually so they can be classified as equivalent
mutants (and, where the SMT backend proves it, removed from the denominator)
or as verifier blind spots.
"""
from __future__ import annotations

import json
import hashlib
import os
import tempfile
import multiprocessing as mp
import random
import re
import time
from collections import Counter, defaultdict
from dataclasses import asdict
from pathlib import Path

from . import toolchain as tc
from .subject import build_from_source
from .verify import Options, verify_subject

DETECTED = {"mismatch", "mismatch-declared-loss", "ub-sensitive", "ordering-weakened", "not-recompilable",
            "link-unresolved", "abi-profile-dependent"}

INT_TYPES = ["int8_t", "uint8_t", "int16_t", "uint16_t", "int32_t", "uint32_t", "int64_t", "uint64_t"]
NARROWER = {"uint64_t": "uint32_t", "int64_t": "int32_t", "uint32_t": "uint16_t", "int32_t": "int16_t",
            "uint16_t": "uint8_t", "int16_t": "int8_t"}
SIGNFLIP = {"int8_t": "uint8_t", "uint8_t": "int8_t", "int16_t": "uint16_t", "uint16_t": "int16_t",
            "int32_t": "uint32_t", "uint32_t": "int32_t", "int64_t": "uint64_t", "uint64_t": "int64_t"}


def _body_span(code: str, fname: str):
    m = re.search(r"\b" + re.escape(fname) + r"\s*\(([^)]*)\)\s*\{", code)
    if not m:
        return None
    return m


def _sites(pattern, text, start=0):
    return [m for m in re.finditer(pattern, text) if m.start() >= start]


def op_return_drop(code, fname, rng):
    m = _body_span(code, fname)
    out = []
    for r in _sites(r"\breturn\s+([^;]+);", code, m.end() if m else 0):
        if r.group(1).strip() in ("0", "0u"):
            continue
        out.append(code[:r.start()] + "return 0;" + code[r.end():])
    return out


def op_cond_invert(code, fname, rng):
    m = _body_span(code, fname)
    start = m.end() if m else 0
    out = []
    for r in _sites(r"\b(if|while)\s*\(", code, start):
        # find matching paren
        depth, i = 0, r.end() - 1
        while i < len(code):
            if code[i] == "(":
                depth += 1
            elif code[i] == ")":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        cond = code[r.end():i]
        if cond.strip() in ("1", "0"):
            continue
        out.append(code[:r.end()] + "!(" + cond + ")" + code[i:])
    flips = {"<": ">=", ">=": "<", ">": "<=", "<=": ">", "==": "!=", "!=": "=="}
    for r in _sites(r"(?<![<>=!&|-])(<=|>=|==|!=|<|>)(?![<>=])", code, start):
        if code[r.start() - 1:r.start()] == "-" or code[r.end():r.end() + 1] == ">":
            continue
        out.append(code[:r.start()] + flips[r.group(1)] + code[r.end():])
    return out


def op_width_change(code, fname, rng):
    m = _body_span(code, fname)
    start = m.start() if m else 0
    out = []
    for r in _sites(r"\((u?int(?:64|32|16)_t)\)", code, start):
        out.append(code[:r.start()] + f"({NARROWER[r.group(1)]})" + code[r.end():])
    for r in _sites(r"^(\s+)(u?int(?:64|32|16)_t)(\s+v\d+;)", code, start):
        out.append(code[:r.start()] + r.group(1) + NARROWER[r.group(2)] + r.group(3) + code[r.end():])
    return out


def op_cast_drop(code, fname, rng):
    m = _body_span(code, fname)
    start = m.end() if m else 0
    out = []
    for r in _sites(r"\((u?int(?:8|16|32|64)_t|double|float)\)(?=[\w(])", code, start):
        out.append(code[:r.start()] + code[r.end():])
    return out


def op_store_drop(code, fname, rng):
    m = _body_span(code, fname)
    start = m.end() if m else 0
    out = []
    for r in _sites(r"(?m)^\s*(\*\([^;]*\)|\w+\[[^;\]]*\]|__atomic_store_n\([^;]*\))\s*[-+|&^]?=?[^;=]*;\s*$", code, start):
        line = r.group(0)
        if "=" not in line and "__atomic_store" not in line:
            continue
        if "stack_frame" in line:
            continue  # a store into the emitted function's own frame is not observable
        out.append(code[:r.start()] + "\n" + code[r.end():])
    return out


def op_arg_misclassify(code, fname, rng):
    m = _body_span(code, fname)
    if not m:
        return []
    params = [p.strip() for p in m.group(1).split(",") if p.strip() and p.strip() != "void"]
    out = []
    for i, p in enumerate(params):
        pm = re.match(r"(.+?)\s*(\b\w+)$", p)
        if not pm:
            continue
        ty, name = pm.group(1).strip(), pm.group(2)
        alts = []
        if ty in NARROWER:
            alts.append(NARROWER[ty])
        if ty in SIGNFLIP:
            alts.append(SIGNFLIP[ty])
        if ty == "double":
            alts.append("float")
        if ty == "float":
            alts.append("double")
        for alt in alts:
            new = params[:i] + [f"{alt} {name}"] + params[i + 1:]
            out.append(code[:m.start(1)] + ", ".join(new) + code[m.end(1):])
    # swap two parameters of the same register class (misordered arguments)
    for i in range(len(params) - 1):
        a, b = params[i], params[i + 1]
        na, nb = a.split()[-1], b.split()[-1]
        if na.startswith("fa") == nb.startswith("fa"):
            new = params[:i] + [a.replace(na, nb), b.replace(nb, na)] + params[i + 2:]
            out.append(code[:m.start(1)] + ", ".join(new) + code[m.end(1):])
    return out


def op_eval_order(code, fname, rng):
    m = _body_span(code, fname)
    if not m:
        return []
    lines = code[m.end():].split("\n")
    base = code[:m.end()]
    out = []
    stmt = re.compile(r"^\s+[^{}#/]*;\s*$")
    # Only statements with an observable effect: a store through a pointer,
    # a call, or an atomic. Reordering two loads is not observable here.
    effect = re.compile(r"(^\s*\*\([^=]*\)\s*[-+|&^]?=(?!=)|\bsub_[0-9A-Fa-f]+\)?\(|__atomic)")
    for i in range(len(lines) - 1):
        a, b = lines[i], lines[i + 1]
        if not (stmt.match(a) and stmt.match(b)) or a.strip().startswith("return") or b.strip().startswith("return"):
            continue
        if not (effect.search(a) or effect.search(b)) or "stack_frame" in a + b:
            continue
        sw = lines[:i] + [b, a] + lines[i + 2:]
        out.append(base + "\n".join(sw))
    return out


def op_const_perturb(code, fname, rng):
    m = _body_span(code, fname)
    start = m.end() if m else 0
    out = []
    for r in _sites(r"(?<![\w.])(\d+|0x[0-9A-Fa-f]+)(u|ull|ll|ul)?(?![\w.])", code, start):
        v = int(r.group(1), 0)
        out.append(code[:r.start()] + str(v + 1) + (r.group(2) or "") + code[r.end():])
    return out


def op_signedness(code, fname, rng):
    m = _body_span(code, fname)
    start = m.end() if m else 0
    out = []
    for r in _sites(r"\((u?int(?:8|16|32|64)_t)\)", code, start):
        out.append(code[:r.start()] + f"({SIGNFLIP[r.group(1)]})" + code[r.end():])
    return out


def op_call_arg_swap(code, fname, rng):
    m = _body_span(code, fname)
    start = m.end() if m else 0
    out = []
    for r in _sites(r"\b(sub_[0-9A-Fa-f]+)\)?\(", code, start):
        i, depth, args, cur = r.end(), 1, [], ""
        while i < len(code) and depth:
            ch = code[i]
            if ch in "([":
                depth += 1
            elif ch in ")]":
                depth -= 1
                if depth == 0:
                    break
            if ch == "," and depth == 1:
                args.append(cur)
                cur = ""
            else:
                cur += ch
            i += 1
        args.append(cur)
        if len(args) >= 2:
            sw = [args[1], args[0]] + args[2:]
            out.append(code[:r.end()] + ",".join(sw) + code[i:])
            dropped = args[:-1]
            out.append(code[:r.end()] + ",".join(dropped) + code[i:])
    return out


OPERATORS = {
    "return-drop": op_return_drop,          # 戻り値の欠落
    "cond-invert": op_cond_invert,          # 条件反転
    "width-change": op_width_change,        # ビット幅変更
    "cast-drop": op_cast_drop,              # キャスト欠落
    "store-drop": op_store_drop,            # メモリ書き込みの消失
    "arg-misclassify": op_arg_misclassify,  # 引数の誤分類
    "eval-order": op_eval_order,            # 評価順序の変更
    "const-perturb": op_const_perturb,
    "signedness": op_signedness,
    "call-arg-swap": op_call_arg_swap,
}


def mutants_for(code, fname, rng, per_op=3):
    out = []
    for name, fn in OPERATORS.items():
        cands = [c for c in dict.fromkeys(fn(code, fname, rng)) if c != code]
        rng.shuffle(cands)
        for k, c in enumerate(cands[:per_op]):
            out.append((name, k, c))
    return out


def syntax_ok(code: str, work: Path) -> bool:
    work.mkdir(parents=True, exist_ok=True)
    f = work / "syn.c"
    f.write_text(code)
    p = tc.run(["clang", *tc.clang_target_args(), "-fsyntax-only", "-x", "c", "-std=gnu11", "-w",
                "-Wno-implicit-function-declaration", str(f)])
    return p.rc == 0


def _job(args):
    rep, opts_d, work, seed, per_op = args
    rng = random.Random(seed)
    decl_mode = rep.get("declMode")
    if decl_mode not in ("neutral", "as-is"):
        raise ValueError("mutation input missing declaration mode")
    opts_d = {**opts_d, "decl_mode": decl_mode}
    opts = Options(**opts_d)
    subj = build_from_source(rep["id"], rep["source"], rep["function"], rep["opt"], Path(work) / "subj")
    if subj.digest() != rep.get("subjectDigest"):
        raise ValueError("mutation input binary identity not established")
    muts = mutants_for(rep["code"], rep["function"], rng, per_op)
    if subj.proto.ret == "void":
        muts = [m for m in muts if m[0] != "return-drop"]  # equivalent by construction
    rows = []
    for op, k, code in muts:
        mw = Path(work) / f"{op}_{k}"
        dec = {"status": 0, "tier": 13, "loss": 0, "code": code}
        row = {"subject": rep["id"], "category": rep.get("category"), "op": op, "k": k}
        row["syntax"] = not syntax_ok(code, mw)
        legacy = Options(**{**opts_d, "vectors": 8, "observation": "return-only", "garbage": False,
                            "configs": ("O2sem",), "unicorn": False})
        try:
            rl = verify_subject(subj, dec, legacy, mw / "legacy")
            # This baseline measures observed return/termination differences,
            # not our added signature or memory-ordering checks.
            row["returnOnly"] = rl.get("configs", {}).get("O2sem", {}).get("mismatches", 0) > 0
            rf = verify_subject(subj, dec, opts, mw / "full")
            row["full"] = rf["verdict"] in DETECTED
            row["fullVerdict"] = rf["verdict"]
            if not row["full"]:
                big = Options(**{**opts_d, "vectors": opts.vectors * 4, "seed": opts.seed + 17})
                rb = verify_subject(subj, dec, big, mw / "big")
                row["full4x"] = rb["verdict"] in DETECTED
                if not row["full4x"]:
                    row["full4xVerdict"] = rb["verdict"]
                    row["survivor"] = code
                    row["declMode"] = decl_mode
                    row["subjectDigest"] = subj.digest()
                    row["executableSha256"] = rb.get("configs", {}).get("O2sem", {}).get("executableSha256")
                    row["executionPassed"] = rb["verdict"] in ("pass", "pass-modulo-nan-payload")
            if rf.get("counterexample"):
                row["killKinds"] = sorted({d["kind"] for d in rf["counterexample"]["diffs"]})
        except Exception as e:  # noqa: BLE001
            row["error"] = repr(e)[:300]
        rows.append(row)
    return rows


def _atomic_text(path, content):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as fh:
        tmp = Path(fh.name)
        try:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
            fh.close()
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def _read_corpus_snapshot(path):
    # The digest and parsed records must come from the same read. A corpus
    # writer can atomically replace the path at any time.
    data = path.read_bytes()
    reps = [json.loads(line) for line in data.splitlines()]
    if len({r["id"] for r in reps}) != len(reps):
        raise ValueError("duplicate corpus subject ID")
    return reps, hashlib.sha256(data).hexdigest()


def run_mutation_campaign(a):
    run = Path(a.run)
    reps, input_hash = _read_corpus_snapshot(run / "results.jsonl")
    base = [r for r in reps if r.get("verdict") in ("pass", "pass-modulo-nan-payload") and r.get("code")]
    rng = random.Random(a.seed)
    rng.shuffle(base)
    base = base[:a.max_subjects]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    opts = Options(vectors=48, seed=a.seed, build_dir=str(out / "build"))
    # Bind resume to the exact selected records, input data and experiment.
    path = out / "mutants.jsonl"
    identity = {"seed": a.seed, "maxSubjects": a.max_subjects,
                "cohort": hashlib.sha256(json.dumps(base, sort_keys=True).encode()).hexdigest(),
                "input": input_hash,
                "tools": tc.tool_versions(),
                "verifier": tc.verifier_source_hash()}
    manifest = out / "mutation-manifest.json"
    has_manifest = manifest.exists()
    if has_manifest:
        if json.loads(manifest.read_text()) != identity:
            raise ValueError("incompatible mutation resume; choose a new output directory")
    elif path.exists():
        raise ValueError("unbound legacy mutation checkpoint; choose a new output directory")
    rows = [json.loads(l) for l in path.read_text().splitlines()] if path.exists() else []
    if any(r["subject"] not in {s["id"] for s in base} for r in rows):
        raise ValueError("mutation checkpoint contains an unselected subject")
    tc.runtime_objects(opts.build_dir)
    from .verify import original_exe
    original_exe(opts.build_dir)
    # Do not bind a new output directory to a failed toolchain setup.
    if not has_manifest:
        _atomic_text(manifest, json.dumps(identity, sort_keys=True))
    if not path.exists():
        _atomic_text(path, "")
    done = {r["subject"] for r in rows}
    jobs = [(r, asdict(opts), str(out / "work" / r["id"].replace("@", "_")), a.seed + i, 3)
            for i, r in enumerate(base) if r["id"] not in done]
    t0 = time.time()
    with mp.get_context("fork").Pool(a.jobs) as pool:
        for k, rs in enumerate(pool.imap_unordered(_job, jobs)):
            rows.extend(rs)
            _atomic_text(path, "".join(json.dumps(r) + "\n" for r in rows))
            if (k + 1) % 10 == 0:
                print(f"  [{k + 1}/{len(jobs)}] {time.time() - t0:.0f}s mutants={len(rows)}", flush=True)
    summary = summarize_mutants(rows)
    summary["subjects"] = len(base)
    summary["wallSeconds"] = round(time.time() - t0, 1)
    (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary["overall"], indent=1))
    return 0


def summarize_mutants(rows):
    by_op = defaultdict(Counter)
    for r in rows:
        if "error" in r:
            by_op[r["op"]]["error"] += 1
            continue
        c = by_op[r["op"]]
        c["total"] += 1
        c["syntax"] += r["syntax"]
        c["returnOnly"] += r.get("returnOnly", False)
        c["full"] += r.get("full", False)
        c["full4x"] += r.get("full", False) or r.get("full4x", False)
    tot = Counter()
    for c in by_op.values():
        tot.update(c)

    def rates(c):
        n = max(1, c["total"])
        return {"total": c["total"], "syntax": round(c["syntax"] / n, 3), "returnOnly": round(c["returnOnly"] / n, 3),
                "full": round(c["full"] / n, 3), "full4x": round(c["full4x"] / n, 3),
                "survivors": c["total"] - c["full4x"], "errors": c["error"]}
    return {"overall": rates(tot), "byOperator": {k: rates(v) for k, v in sorted(by_op.items())}}


# ---------------------------------------------------------------- survivors

def _survivor_job(args):
    row, rep, build_dir, validated, work, timeout = args
    from . import oracle_unicorn, recompile, verify
    from .smt import equiv, replay
    out = {"subject": row["subject"], "op": row["op"], "k": row["k"]}
    w = Path(work)
    try:
        subj = build_from_source(rep["id"], rep["source"], rep["function"], rep["opt"], w / "subj")
        decl_mode = row.get("declMode")
        if decl_mode not in ("neutral", "as-is") or subj.digest() != row.get("subjectDigest"):
            out.update(smt="unknown", reason="mutation-source-identity-not-established")
            return out
        b = recompile.build(subj, row["survivor"], rep["function"], "O2sem", w, build_dir, decl_mode)
        if not b.ok:
            out["smt"] = "out-of-scope"
            return out
        if row.get("executableSha256") != tc.file_sha256(b.exe):
            out.update(smt="unknown", reason="mutation-binary-identity-not-established")
            return out
        out["executionPassed"] = bool(row.get("executionPassed"))
        po, pd = equiv.programs_for(subj, w / "subj" / "orig.elf", b.exe, rep["function"])
        uni = oracle_unicorn.run_plan if oracle_unicorn.available() else None

        def replayer(model, predicted, ncalls=0):
            return replay.confirm(subj, model, verify.original_exe(build_dir), b.exe, w / "replay", predicted,
                                  verify.execute, uni, ncalls)
        r = equiv.check(subj, po, pd, set(validated), timeout_s=timeout, replayer=replayer)
        out["smt"] = r["kind"]
        out["reason"] = r.get("reason")
        if r["kind"] == "nonequivalent-confirmed":
            # SMT-guided input: does the execution verifier detect the mutant
            # once the solver's witness is one of its vectors?
            inp = r["replay"]["inputs"]
            vals = []
            for i, f, n in subj.proto.assign():
                vals.append(int(inp[f"{f}{n}"], 16))
            opts = Options(vectors=8, build_dir=build_dir, decl_mode=decl_mode, extra_vectors=[(vals, ["smt-witness"])])
            rv = verify_subject(subj, {"status": 0, "code": row["survivor"]}, opts, w / "guided")
            out["guidedExecVerdict"] = rv["verdict"]
            out["witness"] = {k: inp[k] for k in sorted(inp)}
    except Exception as e:  # noqa: BLE001 - never counted as a kill
        out["smt"] = "unknown"
        out["reason"] = f"exception:{type(e).__name__}:{str(e)[:160]}"
    return out


def classify_survivors(a):
    """SMT classification of execution survivors: proven-equivalent mutants
    leave the denominator; confirmed non-equivalent ones are blind spots of
    the execution verifier that the hybrid (exec + SMT) closes."""
    from .smt.campaign import validated_classes
    mdir = Path(a.out)
    manifest = json.loads((mdir / "mutation-manifest.json").read_text())
    source = Path(a.run) / "results.jsonl"
    snapshot, input_hash = _read_corpus_snapshot(source)
    if (manifest.get("input") != input_hash
            or manifest.get("tools") != tc.tool_versions()
            or manifest.get("verifier") != tc.verifier_source_hash()):
        raise ValueError("mutation checkpoint does not match current input or verifier")
    rows = [json.loads(l) for l in open(mdir / "mutants.jsonl")]
    reps = {r["id"]: r for r in snapshot}
    if any(r["subject"] not in reps for r in rows):
        raise ValueError("mutation checkpoint references unknown subject")
    surv = [r for r in rows if r.get("survivor") and r["subject"] in reps]
    build_dir = str(mdir / "build")
    tc.runtime_objects(build_dir)
    from .verify import original_exe
    original_exe(build_dir)
    ok, _ = validated_classes(build_dir)
    jobs = [(r, reps[r["subject"]], build_dir, sorted(ok), str(mdir / "smtwork" / f"{r['subject']}_{r['op']}_{r['k']}"
                                                              .replace("@", "_")), a.timeout) for r in surv]
    t0 = time.time()
    with mp.get_context("fork").Pool(a.jobs) as pool:
        res = list(pool.imap_unordered(_survivor_job, jobs))
    with open(mdir / "survivors-smt.jsonl", "w") as fh:
        for r in res:
            fh.write(json.dumps(r) + "\n")
    total = sum(1 for r in rows if "error" not in r)
    killed = sum(1 for r in rows if "error" not in r and (r.get("full") or r.get("full4x")))
    kinds = Counter(r["smt"] for r in res)
    eq = kinds.get("equivalent", 0)
    conf = kinds.get("nonequivalent-confirmed", 0)
    guided = sum(1 for r in res if r.get("guidedExecVerdict") in DETECTED)
    by_op = defaultdict(Counter)
    for r in res:
        by_op[r["op"]][r["smt"]] += 1
    summary = {
        "mutants": total, "execKilled": killed, "survivors": len(surv), "survivorSmt": dict(kinds),
        "provenEquivalentMutants": eq,
        "execKillRateRaw": round(killed / max(1, total), 3),
        "execKillRateExcludingProvenEquivalent": round(killed / max(1, total - eq), 3),
        "hybridKillRateExcludingProvenEquivalent": round((killed + conf) / max(1, total - eq), 3),
        "confirmedExecBlindSpots": sum(1 for r in res if r["smt"] == "nonequivalent-confirmed" and r.get("executionPassed")),
        "confirmedPreviouslyInconclusive": sum(1 for r in res if r["smt"] == "nonequivalent-confirmed" and not r.get("executionPassed")),
        "smtGuidedExecKills": guided,
        "undecidedSurvivors": len(surv) - eq - conf,
        "byOperator": {k: dict(v) for k, v in sorted(by_op.items())},
        "wallSeconds": round(time.time() - t0, 1),
    }
    (mdir / "survivors-summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=1))
    return 0
