"""Counterexample minimisation and regression-case export.

Two independent reducers, both judged by the same execution oracle (QEMU,
original vs recompiled decompilation, prototype-driven observables):

  inputs  greedy, batched simplification of the failing register state:
          non-argument registers and the memory arena are zeroed when the
          failure does not depend on them, and each argument is shrunk
          (0 / 1 / all-ones / type-width truncation / highest- and
          lowest-set-bit removal / halving) while the failure keeps the same
          difference kind. All candidates of a round run in ONE plan, so a
          round costs two QEMU processes regardless of the candidate count.
  source  delta reduction of the subject's C source (statement deletion,
          dropping operands of top-level binary chains, literal shrinking).
          A candidate is kept only when it still compiles, is still
          decompiled, and the decompilation still fails with the same
          difference kind and the same declared-loss status (a silent defect
          must stay silent), so the reduced program reproduces the same
          defect class, not merely some failure.

The result is a self-contained regression fixture: minimal source, the
frozen (buggy) decompiler output, minimal inputs, expected/actual
observables and the WASM digest that produced it. `python3 -m iv regress`
replays fixtures; frozen-output replay needs no decompiler and checks the
verifier, live replay re-decompiles and reports open/fixed.
"""
from __future__ import annotations

import json
import multiprocessing as mp
import re
import time
from pathlib import Path

from . import abi, observe, recompile
from . import toolchain as tc
from .plan import Image, Plan, Vector
from .subject import BuildError, build_from_source
from .verify import Options, execute, original_exe, verify_subject

M64 = (1 << 64) - 1


# ------------------------------------------------------------------ oracle

class ExecOracle:
    """Original vs recompiled decompilation on explicit register states."""

    def __init__(self, subject, code, cfg, workdir: Path, build_dir: str, decl_mode="neutral"):
        self.subject = subject
        self.workdir = workdir
        self.build_dir = build_dir
        self.build = recompile.build(subject, code, subject.name, cfg, workdir, build_dir, decl_mode)
        self.runs = 0
        if not self.build.ok:
            raise RuntimeError(f"recompile failed: {self.build.stage}")

    def run(self, states):
        """states: [(Regs, seed, zero_arena)] -> [(kind-set or None, exp, act)]"""
        if not states:
            return []
        images = list(self.subject.images)
        out = []
        # Zeroed arena is a different image set, so group by that flag.
        for zero in (False, True):
            idx = [i for i, s in enumerate(states) if s[2] == zero]
            if not idx:
                continue
            ims = [Image(im.addr, b"\0" * len(im.data), 1) if (zero and im.kind == 2) else im for im in images]
            plan = Plan(ims, self.subject.ext_kinds(), [Vector(states[i][0], states[i][1]) for i in idx],
                        entry=self.subject.entry, timeout_ms=2000)
            tag = f"r{self.runs}"
            self.runs += 1
            ro, _ = execute(original_exe(self.build_dir), plan, self.workdir, tag + "o")
            # No timeout budget: every candidate must actually run (a
            # termination counterexample times out on every candidate).
            rd, _ = execute(self.build.exe, plan, self.workdir, tag + "d", linked_dut=True, timeout_budget=0)
            for k, i in enumerate(idx):
                eo = observe.observe(ro[k], self.subject, states[i][0])
                ad = observe.observe(rd[k], self.subject, states[i][0])
                if eo.get("term") != "return" or rd[k].status in (4, 9):
                    out.append((i, None, eo, ad))
                    continue
                d = [x for x in observe.compare(eo, ad, frozenset(), self.subject)
                     if x["kind"] not in observe.SOFT_KINDS]
                out.append((i, frozenset(x["kind"] for x in d), eo, ad))
        out.sort(key=lambda t: t[0])
        return [(k, e, a) for _i, k, e, a in out]


# ------------------------------------------------------------- input pass

def _arg_candidates(v, t):
    bits = abi.INT_TYPES[t][0] if t in abi.INT_TYPES else abi.FP_TYPES.get(t, 64)
    m = (1 << bits) - 1
    c = [0, 1, m, v & m]
    if v & m:
        x = v & m
        c += [x & ~(1 << (x.bit_length() - 1)), x & (x - 1), x >> 1, x ^ (1 << (x.bit_length() - 1))]
    if t == "v128":
        for k in range(4):
            lane = (v >> (32 * k)) & 0xFFFFFFFF
            if lane:
                c.append(v & ~(0xFFFFFFFF << (32 * k)))
                if lane & (lane - 1):
                    c.append((v & ~(0xFFFFFFFF << (32 * k))) | ((lane & -lane) << (32 * k)))
    if t == "bool":
        c = [0, 1]
    if t == "ptr":
        c = [tc.ARENA_PTR, tc.ARENA_PTR + 8 * ((v - tc.ARENA_PTR) // 16) if v > tc.ARENA_PTR else tc.ARENA_PTR]
    return [x for x in dict.fromkeys(c) if x != v]


def complexity(regs, proto, zero_arena):
    arg_regs = {(f, r) for _i, f, r in proto.assign()}
    s = 0
    for i in range(31):
        if ("x", i) in arg_regs or i in (29, 30):
            continue
        s += 8 if regs.x[i] else 0
    for i in range(32):
        if ("v", i) in arg_regs:
            continue
        s += 8 if regs.v[i] else 0
    for _i, f, r in proto.assign():
        v = regs.x[r] if f == "x" else regs.v[r]
        s += bin(v).count("1") + v.bit_length() / 16
    return s + (0 if zero_arena else 20) + (1 if regs.nzcv else 0)


def minimize_inputs(oracle, regs, seed, target_kinds, max_rounds=80):
    proto = oracle.subject.proto
    cur = (regs.copy(), seed, False)
    first = oracle.run([cur])[0]
    if not first[0] or not (first[0] & target_kinds):
        return None, {"reproduced": False}
    trace = {"reproduced": True, "rounds": 0, "start": complexity(cur[0], proto, cur[2])}
    for _round in range(max_rounds):
        cands = []
        # environment: all non-argument registers / flags / arena
        r0 = cur[0].copy()
        arg_regs = {(f, r) for _i, f, r in proto.assign()}
        for i in range(31):
            if ("x", i) not in arg_regs and i not in (29, 30):
                r0.x[i] = 0
        for i in range(32):
            if ("v", i) not in arg_regs:
                r0.v[i] = 0
        r0.nzcv = 0
        cands.append((r0, cur[1], cur[2]))
        if not cur[2]:
            cands.append((cur[0].copy(), cur[1], True))
        for i, f, r in proto.assign():
            v = cur[0].x[r] if f == "x" else cur[0].v[r]
            for nv in _arg_candidates(v, proto.params[i]):
                rr = cur[0].copy()
                if f == "x":
                    rr.x[r] = nv & M64
                else:
                    rr.v[r] = nv
                cands.append((rr, cur[1], cur[2]))
        base = complexity(cur[0], proto, cur[2])
        cands = [c for c in cands if complexity(c[0], proto, c[2]) < base]
        if not cands:
            break
        res = oracle.run(cands)
        ok = [(complexity(c[0], proto, c[2]), k, c) for k, (c, r) in enumerate(zip(cands, res))
              if r[0] and (r[0] & target_kinds)]
        trace["rounds"] += 1
        if not ok:
            break
        ok.sort(key=lambda t: (t[0], t[1]))
        cur = ok[0][2]
    final = oracle.run([cur])[0]
    if not final[0] or not (final[0] & target_kinds):
        trace["reproduced"] = False
        trace["reason"] = "final-witness-not-reproduced"
        return None, trace
    trace["end"] = complexity(cur[0], proto, cur[2])
    trace["oracleRuns"] = oracle.runs
    return (cur, final), trace


# ------------------------------------------------------------ source pass

def _body(src, fname):
    m = re.search(r"\b" + re.escape(fname) + r"\s*\([^)]*\)\s*\{", src)
    if not m:
        return None
    i, depth = m.end(), 1
    while i < len(src) and depth:
        depth += {"{": 1, "}": -1}.get(src[i], 0)
        i += 1
    return m.end(), i - 1


def _top_level_splits(expr):
    """Indices of the top-level binary operators of the lowest precedence
    present (| then ^ then & then + - then *), so dropping one operand keeps
    the remaining expression well-formed."""
    found, depth = [], 0
    for i, ch in enumerate(expr):
        if ch in "([":
            depth += 1
        elif ch in ")]":
            depth -= 1
        elif depth == 0 and ch in "+-^|&*" and 0 < i < len(expr) - 1 and expr[i - 1] == " " \
                and expr[i + 1] == " ":
            found.append((i, ch))
    for group in ("|", "^", "&", "+-", "*"):
        cuts = [i for i, ch in found if ch in group]
        if cuts:
            return cuts
    return []


_CAST = re.compile(r"^\(\s*(?:const\s+)?[A-Za-z_][\w\s]*\**\s*\)\s*")


def _balanced_outer(expr):
    if not (expr.startswith("(") and expr.endswith(")")):
        return False
    depth = 0
    for i, ch in enumerate(expr):
        depth += {"(": 1, ")": -1}.get(ch, 0)
        if depth == 0 and i < len(expr) - 1:
            return False
    return True


def _peel(expr):
    """Split expr into (prefix, core, suffix) through casts and outer parens."""
    pre, post = "", ""
    expr = expr.strip()
    while True:
        m = _CAST.match(expr)
        if m and _balanced_outer(expr[m.end():]):
            pre += expr[:m.end()] + "("
            post = ")" + post
            expr = expr[m.end() + 1:-1].strip()
            continue
        if _balanced_outer(expr):
            pre += "("
            post = ")" + post
            expr = expr[1:-1].strip()
            continue
        return pre, expr, post


def source_candidates(src, fname):
    span = _body(src, fname)
    if not span:
        return []
    b0, b1 = span
    body = src[b0:b1]
    lines = body.split("\n")
    out = []
    # 1. drop a statement line (not declarations of used names / return)
    for k, ln in enumerate(lines):
        s = ln.strip()
        if not s or s.startswith("return") or s in ("{", "}") or s.endswith("{") or s == "}":
            continue
        out.append(src[:b0] + "\n".join(lines[:k] + lines[k + 1:]) + src[b1:])
    # 2. drop one statement inside a compound line ("{ a; b; c; }")
    for m in re.finditer(r"(?<=[;{])\s*[^;{}()]+;", body):
        if m.group(0).strip().startswith("return"):
            continue
        out.append(src[:b0] + body[:m.start()] + body[m.end():] + src[b1:])
    # 3. drop one operand of a top-level binary chain (looking through casts
    #    and redundant parentheses) in return / assignment expressions
    for m in re.finditer(r"(return\s+|=\s*)([^;]+);", body):
        pre, expr, post = _peel(m.group(2))
        cuts = _top_level_splits(expr)
        for j in range(len(cuts) + 1):
            if not cuts:
                break
            lo = cuts[j - 1] + 2 if j > 0 else 0
            hi = cuts[j] - 1 if j < len(cuts) else len(expr)
            if j == 0:
                new = expr[cuts[0] + 2:]
            else:
                new = expr[:lo - 3] + expr[hi:]
            new = new.strip()
            nb = body[:m.start(2)] + pre + new + post + body[m.end(2):]
            out.append(src[:b0] + nb + src[b1:])
    # 3. shrink integer literals
    for m in re.finditer(r"\b(0x[0-9a-fA-F]+|\d{2,})(u|U|ull|ULL|ll|LL)?\b", body):
        val = int(m.group(1), 0)
        for nv in (1, val >> 4, val & 0xFF):
            if 0 < nv < val:
                nb = body[:m.start(1)] + hex(nv) + body[m.end(1):]
                out.append(src[:b0] + nb + src[b1:])
                break
    seen = set()
    uniq = []
    for c in out:
        if c != src and c not in seen:
            seen.add(c)
            uniq.append(c)
    uniq.sort(key=len)
    return uniq


def _probe_source(args):
    src, fname, opt, target_kinds, silent, work, build_dir, cfg, decl_mode = args
    try:
        subj = build_from_source("probe", src, fname, opt, Path(work))
    except (BuildError, ValueError):
        return None
    dec = _probe_source.dec.decompile("probe", subj.words, subj.entry, subj.name)
    if dec.get("status") != 0 or (silent and dec.get("loss")):
        return None
    opts = Options(vectors=32, configs=(cfg,), unicorn=False, decl_mode=decl_mode, build_dir=build_dir)
    rep = verify_subject(subj, dec, opts, Path(work) / "v")
    cex = rep.get("counterexample")
    if rep.get("verdict") not in ("mismatch", "mismatch-declared-loss") or not cex:
        return None
    kinds = {d["kind"] for d in cex["diffs"]}
    if not (kinds & target_kinds):
        return None
    return dec, rep


def minimize_source(src, fname, opt, target_kinds, silent, work: Path, build_dir, dec_client, budget=80,
                    cfg="O2sem", decl_mode="neutral"):
    _probe_source.dec = dec_client
    cur, best = src, None
    tried = 0
    improved = True
    while improved and tried < budget:
        improved = False
        for cand in source_candidates(cur, fname):
            if len(cand) >= len(cur) or tried >= budget:
                continue
            tried += 1
            r = _probe_source((cand, fname, opt, target_kinds, silent, str(work / f"s{tried}"), build_dir, cfg, decl_mode))
            if r:
                cur, best = cand, r
                improved = True
                break
    return cur, best, tried


# --------------------------------------------------------------- driver

def _regs_for_cex(subject, rep_cex, opts_seed=1):
    if "regsHex" in rep_cex and "arenaSeed" in rep_cex:
        from .plan import Regs
        return Regs.unpack(bytes.fromhex(rep_cex["regsHex"])), rep_cex["arenaSeed"]
    if opts_seed is None:
        raise ValueError("legacy counterexample does not record verification seed; rerun corpus")
    i = rep_cex["vector"]
    import random
    poison = abi.poison_regs(random.Random(opts_seed * 7919 + i * 2 + (0 if rep_cex["poison"] == "A" else 1)))
    vals = [int(a["value"], 16) for a in rep_cex["args"]]
    regs = abi.build_regs(subject.proto, abi.ArgValues(vals, []), poison)
    return regs, opts_seed * 104729 + i


def _fmt_obs(o):
    return {k: (v.hex() if isinstance(v, bytes) else hex(v) if isinstance(v, int) else v) for k, v in o.items()}


def reduce_one(rep, out: Path, build_dir: str, dec_client=None, do_source=True):
    t0 = time.time()
    sid = rep["id"]
    work = out / "work" / sid.replace("@", "_")
    cex = rep["counterexample"]
    decl_mode = rep.get("declMode", "neutral")
    target = frozenset(d["kind"] for d in cex["diffs"])
    subj = build_from_source(sid, rep["source"], rep["function"], rep["opt"], work / "orig")
    fx = {"id": sid, "function": rep["function"], "opt": rep["opt"], "category": rep.get("category"),
          "proto": subj.proto.to_json(), "decompileLoss": (rep.get("decompile") or {}).get("loss"),
          "diffKinds": sorted(target), "originalSource": rep["source"], "status": "open-defect"}
    # 1. source
    src, code = rep["source"], rep["code"]
    tried = 0
    if do_source and dec_client is not None:
        silent = not (rep.get("decompile") or {}).get("loss")
        msrc, best, tried = minimize_source(rep["source"], rep["function"], rep["opt"], target, silent,
                                            work / "src", build_dir, dec_client,
                                            cfg=cex.get("config", "O2sem"), decl_mode=decl_mode)
        if best:
            src, code = msrc, best[0]["code"]
            subj = build_from_source(sid, src, rep["function"], rep["opt"], work / "min")
            cex = best[1]["counterexample"]
            target = frozenset(d["kind"] for d in cex["diffs"]) & target or target
    fx["source"] = src
    fx["sourceReduction"] = {"from": len(rep["source"]), "to": len(src), "candidatesTried": tried}
    fx["frozenDecompilation"] = code
    # 2. inputs
    fx["config"] = cex.get("config", "O2sem")
    fx["declMode"] = decl_mode
    oracle = ExecOracle(subj, code, fx["config"], work / "inp", build_dir, decl_mode)
    regs, seed = _regs_for_cex(subj, cex, opts_seed=rep.get("verificationSeed"))
    got, trace = minimize_inputs(oracle, regs, seed, target)
    fx["inputReduction"] = trace
    if got is None:
        fx["minimized"] = False
        fx["seconds"] = round(time.time() - t0, 2)
        return fx
    (st, (kinds, eo, ad)) = got
    r, seed, zero = st
    fx["minimized"] = True
    fx["inputs"] = {"args": [{"type": t, "reg": f"{f}{n}", "value": hex(r.x[n] if f == "x" else r.v[n])}
                             for (i, f, n), t in zip(subj.proto.assign(), subj.proto.params)],
                    "x": [hex(v) for v in r.x], "v": [hex(v) for v in r.v], "nzcv": hex(r.nzcv),
                    "arenaSeed": seed, "zeroArena": zero, "sp": hex(r.sp), "fpsr": hex(r.fpsr)}
    fx["expected"] = _fmt_obs(eo)
    fx["actual"] = _fmt_obs(ad)
    fx["diffs"] = [d for d in observe.compare(eo, ad, frozenset(), subj) if d["kind"] not in observe.SOFT_KINDS][:6]
    fx["seconds"] = round(time.time() - t0, 2)
    return fx


def _job(args):
    rep, out, build_dir, wasm, do_source = args
    dec = None
    try:
        if do_source:
            from .decompiler import Decompiler
            dec = Decompiler(wasm)
        return reduce_one(rep, Path(out), build_dir, dec, do_source)
    except Exception as e:  # noqa: BLE001
        return {"id": rep["id"], "minimized": False, "error": f"{type(e).__name__}: {str(e)[:300]}"}
    finally:
        if dec:
            dec.close()


def _save_reduction_result(f, fxdir, failures):
    name = f["id"].replace("@", "_") + ".json"
    reproduced = bool(f.get("minimized") and f.get("inputs"))
    target = (fxdir if reproduced else failures) / name
    from .__main__ import _atomic_text
    _atomic_text(target, json.dumps(f, indent=1) + "\n")
    if reproduced:
        (failures / name).unlink(missing_ok=True)


def run_reduce(a):
    run = Path(a.run)
    reps = [json.loads(l) for l in open(run / "results.jsonl")]
    sel = [r for r in reps if r.get("counterexample") and r.get("verdict", "").startswith("mismatch")]
    if a.id:
        sel = [r for r in sel if any(i in r["id"] for i in a.id)]
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    build_dir = str(out / "build")
    tc.runtime_objects(build_dir)
    original_exe(build_dir)
    jobs = [(r, str(out), build_dir, getattr(a, "wasm", None), not getattr(a, "no_source", False)) for r in sel]
    t0 = time.time()
    with mp.get_context("fork").Pool(a.jobs) as pool:
        fixtures = list(pool.imap_unordered(_job, jobs))
    fixtures.sort(key=lambda f: f["id"])
    fxdir = out / "fixtures"
    fxdir.mkdir(exist_ok=True)
    failures = out / "unreproduced"
    failures.mkdir(exist_ok=True)
    for f in fixtures:
        _save_reduction_result(f, fxdir, failures)
    ok = [f for f in fixtures if f.get("minimized")]
    summary = {"counterexamples": len(fixtures), "minimized": len(ok),
               "minimizationSuccessRate": round(len(ok) / max(1, len(fixtures)), 3),
               "sourceBytes": {"before": sum(f.get("sourceReduction", {}).get("from", 0) for f in ok),
                               "after": sum(f.get("sourceReduction", {}).get("to", 0) for f in ok)},
               "inputComplexity": {"before": round(sum(f["inputReduction"]["start"] for f in ok), 1),
                                   "after": round(sum(f["inputReduction"]["end"] for f in ok), 1)},
               "errors": [f for f in fixtures if f.get("error")][:5],
               "wallSeconds": round(time.time() - t0, 1)}
    (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=1))
    return 0


# ------------------------------------------------------------- regression

def _fixture_vector(fx, subj):
    from .plan import Regs
    inp = fx["inputs"]
    r = Regs()
    r.x = [int(v, 16) for v in inp["x"]]
    r.v = [int(v, 16) for v in inp["v"]]
    r.nzcv = int(inp["nzcv"], 16)
    r.sp = int(inp.get("sp", "0"), 16)
    r.fpsr = int(inp.get("fpsr", "0"), 16)
    return r, inp["arenaSeed"], inp["zeroArena"]


def check_fixture(fx, work: Path, build_dir: str, dec_client=None):
    """frozen: the verifier must still detect the frozen defective output on
    the minimal input. live: the current decompiler's status for the case."""
    subj = build_from_source(fx["id"], fx["source"], fx["function"], fx["opt"], work / "subj")
    out = {"id": fx["id"]}
    cfg = fx.get("config", "O2sem")
    decl_mode = fx.get("declMode", "neutral")
    oracle = ExecOracle(subj, fx["frozenDecompilation"], cfg, work / "frozen", build_dir, decl_mode)
    kinds, _e, _a = oracle.run([_fixture_vector(fx, subj)])[0]
    out["frozenDetected"] = bool(kinds) and bool(set(kinds) & set(fx["diffKinds"]))
    if dec_client is not None:
        dec = dec_client.decompile(fx["id"], subj.words, subj.entry, subj.name)
        if dec.get("status") != 0:
            out["live"] = "decompile-refused"
        else:
            try:
                lo = ExecOracle(subj, dec["code"], cfg, work / "live", build_dir, decl_mode)
                k2, _e, _a = lo.run([_fixture_vector(fx, subj)])[0]
                rep = verify_subject(subj, dec, Options(vectors=32, configs=(cfg,), unicorn=False, decl_mode=decl_mode,
                                                        build_dir=build_dir), work / "livev")
                if k2 or rep.get("verdict", "").startswith("mismatch"):
                    out["live"] = "open"
                elif k2 is None:
                    out["live"] = "inconclusive"
                elif rep.get("verdict") == "pass":
                    out["live"] = "fixed"
                else:
                    out["live"] = rep.get("verdict")
            except RuntimeError as e:
                out["live"] = f"not-recompilable:{e}"
    return out


def run_regress(a):
    fixtures = sorted(Path(a.fixtures).glob("*.json"))
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    build_dir = str(out / "build")
    tc.runtime_objects(build_dir)
    original_exe(build_dir)
    dec = None
    if a.live:
        from .decompiler import Decompiler
        dec = Decompiler(a.wasm)
    rows = []
    seen = set()
    try:
        for f in fixtures:
            fx = {}
            try:
                fx = json.loads(f.read_text())
                if not isinstance(fx, dict) or not isinstance(fx.get('id'), str) or not fx['id']:
                    raise ValueError('invalid fixture ID')
                if fx['id'] in seen:
                    raise ValueError('duplicate fixture ID')
                seen.add(fx['id'])
                rows.append(check_fixture(fx, out / "work" / f.stem, build_dir, dec))
            except Exception as e:  # malformed or unreproducible fixture is a recorded failure
                rows.append({"id": fx.get("id", f.stem) if isinstance(fx, dict) else f.stem, "frozenDetected": False,
                             "error": f"{type(e).__name__}: {e}"})
    finally:
        if dec:
            dec.close()
    missed = [r["id"] for r in rows if not r["frozenDetected"]]
    summary = {"fixtures": len(rows), "frozenDetected": len(rows) - len(missed), "frozenMissed": missed,
               "live": {k: sum(1 for r in rows if r.get("live") == k) for k in sorted({r.get("live") for r in rows
                                                                                      if r.get("live")})}}
    (out / "regress.json").write_text(json.dumps({"summary": summary, "rows": rows}, indent=1) + "\n")
    print(json.dumps(summary, indent=1))
    return 1 if missed or not rows else 0
