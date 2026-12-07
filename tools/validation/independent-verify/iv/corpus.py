"""Corpus driver: generate/build subjects, decompile, verify in parallel.

Workers each own one decompiler bridge (Node) process. Verdicts are cached
under a key that binds the subject bytes, the decompiler output text, the
verifier options and the full environment fingerprint (tool versions, WASM
hash, verifier source hash): a cache hit is only possible for a verdict
produced from identical inputs by an identical verifier.
"""
from __future__ import annotations

import hashlib
import json
import multiprocessing as mp
import os
import shutil
import time
import traceback
from dataclasses import asdict
from pathlib import Path

from . import toolchain as tc
from .subject import BuildError, build_from_source
from .verify import Options, VerifierSelfCheckError, verify_subject

_DEC = None
_WASM = None
_INIT_ERROR = None


class _IdentityDecompiler:
    """False-positive probe: the 'decompilation' is the original source
    itself, so every verdict other than pass is a verifier false positive
    (or an environment-dependent subject the verifier failed to mask)."""
    wasm_sha256 = "identity"

    def __init__(self):
        self.sources = {}

    def decompile(self, sid, words, base, name, flags=0):
        return {"status": 0, "tier": 0, "loss": 0, "code": self.sources[sid]}


def _init(wasm):
    global _DEC, _WASM, _INIT_ERROR
    _WASM = wasm
    _DEC = None
    _INIT_ERROR = None
    try:
        if wasm == "identity":
            _DEC = _IdentityDecompiler()
        else:
            from .decompiler import Decompiler
            _DEC = Decompiler(wasm)
    except Exception as e:
        # Pool replaces failed initializers indefinitely. Keep the worker alive
        # and return a typed failure for every affected subject instead.
        _INIT_ERROR = f"{type(e).__name__}: {e}"[:500]


def cache_key(subject, code, opts: Options, fp: dict) -> str:
    h = hashlib.sha256()
    h.update(subject.digest().encode())
    h.update(json.dumps({"source": subject.source, "opt": subject.opt, "function": subject.name}, sort_keys=True).encode())
    h.update(code.encode())
    o = asdict(opts)
    o.pop("build_dir", None)
    o.pop("keep", None)
    h.update(json.dumps(o, sort_keys=True, default=str).encode())
    h.update(json.dumps(fp, sort_keys=True).encode())
    return h.hexdigest()


def run_case(job):
    case, opt_level, opts_d, workroot, cache_dir, fp = job
    opts = Options(**opts_d)
    sid = f"{case['id']}@{opt_level}"
    work = Path(workroot) / sid.replace("@", "_")
    t0 = time.time()
    base = {"id": sid, "category": case["category"], "opt": opt_level, "seed": case["seed"]}
    if _INIT_ERROR is not None:
        return {**base, "verdict": "inconclusive", "reason": "decompiler-init-failed", "detail": _INIT_ERROR}
    try:
        subject = build_from_source(sid, case["source"], case["fname"], opt_level, work)
    except BuildError as e:
        return {**base, "verdict": "subject-build-failed", "stage": e.stage, "detail": e.detail[:500]}
    except ValueError as e:
        return {**base, "verdict": "out-of-scope", "detail": str(e)[:300]}
    if isinstance(_DEC, _IdentityDecompiler):
        _DEC.sources[sid] = case["source"]
    if _WASM != "identity" and _DEC.wasm_sha256 != fp["wasmSha256"]:
        return {**base, "verdict": "inconclusive", "reason": "wasm-changed-during-campaign"}
    try:
        dec = _DEC.decompile(sid, subject.words, subject.entry, subject.name)
    except Exception as e:
        return {**base, "verdict": "inconclusive", "reason": "decompiler-bridge-failed", "detail": str(e)[:300]}
    key = cache_key(subject, dec.get("code", "") + json.dumps(
        {k: dec.get(k) for k in ("status", "tier", "loss")}), opts, fp) if cache_dir else None
    if key:
        cf = Path(cache_dir) / key[:2] / f"{key}.json"
        if cf.exists():
            try:
                rep = json.loads(cf.read_text())
            except (OSError, ValueError):
                rep = None
            if not isinstance(rep, dict) or rep.get("cacheKey") != key:
                rep = None
        else:
            rep = None
        if rep is not None:
            # The verdict is a function of the cache key (identical machine
            # code, output text, options and environment); the job identity is
            # not, so it always comes from the current job.
            rep["cachedFrom"] = rep.get("id")
            rep.update(base)
            rep["cacheHit"] = True
            if not opts.keep:
                shutil.rmtree(work, ignore_errors=True)
            return rep
    try:
        rep = verify_subject(subject, dec, opts, work)
    except VerifierSelfCheckError as e:
        rep = {"id": sid, "verdict": "verifier-self-check-failed", "detail": str(e)}
    except Exception as e:  # noqa: BLE001 - typed, never counted as pass
        rep = {"id": sid, "verdict": "inconclusive", "reason": "verifier-exception",
               "detail": traceback.format_exc()[-1500:]}
    rep.update(base)
    rep["words"] = len(subject.words)
    rep["source"] = case["source"]
    rep["entry"] = subject.entry
    rep["seconds"] = round(time.time() - t0, 3)
    if key and rep.get("verdict") not in ("inconclusive", "verifier-self-check-failed"):
        cf.parent.mkdir(parents=True, exist_ok=True)
        from .__main__ import _atomic_text
        _atomic_text(cf, json.dumps({**rep, "cacheKey": key}))
    if not opts.keep and rep.get("verdict") in ("pass", "decompile-refused"):
        shutil.rmtree(work, ignore_errors=True)
    return rep


def run_corpus(cases, opt_levels, opts: Options, workroot: Path, jobs: int, wasm=None, cache_dir=None,
               progress=True):
    from .decompiler import DEFAULT_WASM
    wasm = str(wasm or DEFAULT_WASM)
    fp = tc.fingerprint(DEFAULT_WASM if wasm == "identity" else wasm)
    if wasm == "identity":
        fp = {**fp, "decompiler": "identity"}
    tc.runtime_objects(opts.build_dir)  # build once before forking
    from .verify import original_exe
    original_exe(opts.build_dir)
    jobs_list = [({"id": c.id, "category": c.category, "source": c.source, "fname": c.fname, "seed": c.seed},
                  o, asdict(opts), str(workroot), cache_dir, fp) for c in cases for o in opt_levels]
    results = []
    t0 = time.time()
    with mp.get_context("fork").Pool(jobs, initializer=_init, initargs=(wasm,)) as pool:
        for k, rep in enumerate(pool.imap_unordered(run_case, jobs_list, chunksize=1)):
            results.append(rep)
            if progress and (k + 1) % 25 == 0:
                print(f"  [{k + 1}/{len(jobs_list)}] {time.time() - t0:.0f}s", flush=True)
    return results, fp


def summarize(results, fp=None, wall=None):
    from collections import Counter
    verdicts = Counter(r["verdict"] for r in results)
    by_cat = {}
    for r in results:
        by_cat.setdefault(r.get("category", "?"), Counter())[r["verdict"]] += 1
    executed = [r for r in results
                if r.get("requestedConfigs")
                and not r.get("vectors", {}).get("harnessFailure")
                and not r.get("vectors", {}).get("oracleConflict")
                and not r.get("vectors", {}).get("oracleIncomplete")
                and all(
                    r.get("configs", {}).get(c, {}).get("build") == "ok"
                    and r["configs"][c].get("comparedVectors", 0) > 0
                    and not r["configs"][c].get("budgetSkipped")
                    and not r["configs"][c].get("harnessFailure")
                    for c in r["requestedConfigs"])]
    secs = [r.get("seconds", 0) for r in results]
    return {
        "subjects": len(results),
        "verdicts": dict(verdicts),
        "byCategory": {k: dict(v) for k, v in sorted(by_cat.items())},
        "executionVerified": len(executed),
        "silentMismatches": verdicts.get("mismatch", 0),
        "cpuSecondsTotal": round(sum(secs), 1),
        "wallSeconds": wall,
        "fingerprint": fp,
    }
