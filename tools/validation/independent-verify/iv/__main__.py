"""CLI: python3 -m iv <command> ...   (run from tools/validation/independent-verify)

  corpus   generate the semantic-boundary corpus and verify every function
  mutate   mutation-test the verifier (kill rate of injected decompiler defects)
  smt      SMT equivalence check over a corpus run directory
  reduce   minimise a counterexample into a regression case
  regress  replay regression fixtures (frozen: verifier power; --live: product status)
  selftest verifier self-test (identity / mutants / fixtures / lifter / SMT)
  env      print the environment fingerprint
"""
from __future__ import annotations

import argparse
import json
import os
import tempfile
import sys
import time
from pathlib import Path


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


def main(argv=None):
    ap = argparse.ArgumentParser(prog="iv")
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("corpus")
    c.add_argument("--per-category", type=int, default=6)
    c.add_argument("--categories", default="")
    c.add_argument("--opts", default="O0,O1,O2")
    c.add_argument("--seed", type=int, default=1)
    c.add_argument("--vectors", type=int, default=48)
    c.add_argument("--jobs", type=int, default=4)
    c.add_argument("--out", required=True)
    c.add_argument("--wasm", default=None)
    c.add_argument("--cache", default=None)
    c.add_argument("--no-unicorn", action="store_true")
    c.add_argument("--decl-mode", default="neutral", choices=["neutral", "as-is"])
    c.add_argument("--keep", action="store_true")
    m = sub.add_parser("mutate")
    m.add_argument("--run", required=True, help="corpus output directory (results.jsonl)")
    m.add_argument("--out", required=True)
    m.add_argument("--max-subjects", type=int, default=60)
    m.add_argument("--jobs", type=int, default=4)
    m.add_argument("--seed", type=int, default=1)
    m.add_argument("--survivors", action="store_true", help="SMT-classify survivors of an existing --out")
    m.add_argument("--timeout", type=int, default=20)
    s = sub.add_parser("smt")
    s.add_argument("--run", required=True)
    s.add_argument("--out", required=True)
    s.add_argument("--timeout", type=int, default=20)
    s.add_argument("--jobs", type=int, default=4)
    s.add_argument("--max-subjects", type=int, default=0)
    r = sub.add_parser("reduce")
    r.add_argument("--run", required=True)
    r.add_argument("--id", action="append", default=[])
    r.add_argument("--out", required=True)
    r.add_argument("--jobs", type=int, default=4)
    r.add_argument("--wasm", default=None)
    r.add_argument("--no-source", action="store_true", help="only minimise inputs (no decompiler needed)")
    g = sub.add_parser("regress")
    g.add_argument("--fixtures", default=str(Path(__file__).resolve().parent.parent / "regressions"))
    g.add_argument("--out", required=True)
    g.add_argument("--live", action="store_true", help="also re-decompile with the current WASM")
    g.add_argument("--wasm", default=None)
    t = sub.add_parser("selftest")
    t.add_argument("--out", required=True)
    t.add_argument("--no-smt", action="store_true")
    sub.add_parser("env")
    a = ap.parse_args(argv)

    if a.cmd == "env":
        from . import toolchain as tc
        from .decompiler import DEFAULT_WASM
        print(json.dumps(tc.fingerprint(DEFAULT_WASM), indent=2))
        return 0
    if a.cmd == "corpus":
        from . import cgen
        from .corpus import run_corpus, summarize
        from .verify import Options
        out = Path(a.out)
        out.mkdir(parents=True, exist_ok=True)
        cats = [x for x in a.categories.split(",") if x] or None
        cases = cgen.generate(a.per_category, a.seed, cats)
        opts = Options(vectors=a.vectors, seed=a.seed, unicorn=not a.no_unicorn, decl_mode=a.decl_mode,
                       build_dir=str(out / "build"), keep=a.keep)
        t0 = time.time()
        results, fp = run_corpus(cases, a.opts.split(","), opts, out / "work", a.jobs, a.wasm, a.cache)
        wall = round(time.time() - t0, 1)
        results.sort(key=lambda r: r["id"])
        _atomic_text(out / "results.jsonl", "".join(json.dumps(rep) + "\n" for rep in results))
        summary = summarize(results, fp, wall)
        summary["generator"] = cgen.GEN_VERSION
        _atomic_text(out / "summary.json", json.dumps(summary, indent=2) + "\n")
        print(json.dumps({k: summary[k] for k in ("subjects", "verdicts", "wallSeconds")}, indent=1))
        return 0
    if a.cmd == "mutate":
        from .mutate import classify_survivors, run_mutation_campaign
        return classify_survivors(a) if a.survivors else run_mutation_campaign(a)
    if a.cmd == "smt":
        from .smt.campaign import run_smt_campaign
        return run_smt_campaign(a)
    if a.cmd == "reduce":
        from .reduce import run_reduce
        return run_reduce(a)
    if a.cmd == "selftest":
        from .selftest import run_selftest
        res = run_selftest(Path(a.out), with_smt=not a.no_smt)
        print(json.dumps(res, indent=1))
        return 0 if res.get("ok") or res.get("skipped") else 1
    if a.cmd == "regress":
        from .reduce import run_regress
        return run_regress(a)
    return 2


if __name__ == "__main__":
    sys.exit(main())
