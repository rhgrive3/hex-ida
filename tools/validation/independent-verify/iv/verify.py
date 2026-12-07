"""Per-function independent execution-differential verification.

Pipeline for one subject:
  1. Generate boundary-directed input vectors from the ORIGINAL prototype;
     every vector exists twice (poison A / poison B) with identical
     arguments and different unspecified state.
  2. Run the original under QEMU (primary) and Unicorn (replay oracle).
     Observables that differ between poison A/B are environment-dependent
     and masked; vectors on which QEMU and Unicorn disagree are excluded as
     oracle conflicts; vectors on which the original faults/times out are
     the undefined/exceptional domain and never count as a pass or a fail.
  3. Recompile the decompiler output in three regimes and run each with the
     same plan; compare only ABI-observable state.
  4. Re-run mismatching vectors with Apple-style extended narrow arguments to
     separate ABI-profile dependence from genuine mismatches.
The verdict is one of VERDICTS; nothing that was not executed and compared
is ever reported as `pass`.
"""
from __future__ import annotations

import random
import time
from dataclasses import dataclass, field
from pathlib import Path

from . import abi, contract, observe, oracle_unicorn, recompile
from . import toolchain as tc
from .plan import Plan, Vector, Regs, parse_results

VERDICTS = (
    "pass",                    # every normal-domain vector matched in every regime
    "pass-modulo-nan-payload", # only NaN payload bits differ (IEEE-unspecified)
    "mismatch",                # silent semantic difference (no loss flag declared)
    "mismatch-declared-loss",  # difference, but the decompiler raised a loss flag
    "fp-contraction-dependent", # mismatch explained by permitted FP contraction
    "abi-profile-dependent",   # differs only when narrow args carry upper garbage
    "ub-sensitive",            # emitted C depends on undefined behaviour
    "ordering-weakened",       # acquire/release/exclusive semantics lost
    "not-recompilable",        # emitted C does not compile
    "link-unresolved",         # emitted C references unknown symbols
    "decompile-refused",       # decompiler returned a non-OK status
    "inconclusive",            # no normal-domain vector, oracle conflict, harness failure
    "abi-ambiguous",           # return channel undecidable from machine code (register passthrough)
)
# fp-contraction-dependent is a separate non-pass, non-hard-failure classification.
FAILING = {"mismatch", "mismatch-declared-loss", "ub-sensitive", "ordering-weakened", "not-recompilable",
           "link-unresolved"}


@dataclass
class Options:
    vectors: int = 48
    seed: int = 1
    configs: tuple = ("O0", "O2sem", "O2ub")
    unicorn: bool = True
    decl_mode: str = "neutral"
    timeout_ms: int = 2000
    build_dir: str = field(default_factory=tc.private_build_dir)
    keep: bool = False
    extra_vectors: list = field(default_factory=list)  # [(arg values list, tags)]
    # Baseline emulation knobs (used to measure what weaker verifiers miss):
    observation: str = "full"   # "full" | "return-only"
    hint_code: str = ""         # decompiler text, used ONLY as a source of input constants
    garbage: bool = True        # unspecified upper bits / aliasing in inputs


def make_plan(subject, opts: Options, apple_extend=False, only=None):
    rng = random.Random(opts.seed * 1_000_003 + len(subject.words))
    dictionary = harvest_constants(subject.words, opts.hint_code) if opts.garbage else ()
    cfg = abi.InputConfig(count=opts.vectors, seed=opts.seed, upper_garbage=opts.garbage, aliasing=opts.garbage,
                          dictionary=dictionary,
                          pointer_alignment=8 if getattr(subject, "opt", None) is not None else 1)
    a_vecs, b_vecs, meta = [], [], []
    args_list = []
    for i in range(opts.vectors):
        args_list.append(abi.param_values(subject.proto, cfg, rng, i))
    for vals, tags in opts.extra_vectors:
        args_list.append(abi.ArgValues(list(vals), list(tags)))
    indices = range(len(args_list)) if only is None else only
    for i in indices:
        args = args_list[i]
        if apple_extend:
            args = _apple_extend(subject.proto, args)
        pa = abi.poison_regs(random.Random(opts.seed * 7919 + i * 2)) if opts.garbage else Regs()
        pb = abi.poison_regs(random.Random(opts.seed * 7919 + i * 2 + 1)) if opts.garbage else Regs()
        seed = opts.seed * 104729 + i
        a_vecs.append(Vector(abi.build_regs(subject.proto, args, pa), seed, tags=tuple(args.tags)))
        b_vecs.append(Vector(abi.build_regs(subject.proto, args, pb, vary_upper=opts.garbage,
                                           apple_extend=apple_extend), seed, tags=tuple(args.tags)))
        meta.append(args)
    plan = Plan(subject.images, subject.ext_kinds(), a_vecs + b_vecs, entry=subject.entry,
                timeout_ms=opts.timeout_ms)
    return plan, meta


def harvest_constants(words, code=""):
    """Integer constants that steer control flow in the original machine code
    (CMP/CMN/CCMP immediates, MOVZ/MOVN values, logical masks, TBZ bits) and
    integer literals of the emitted C, with their +-1 neighbours. Inputs only:
    they never influence what is compared or how a verdict is decided."""
    import re as _re
    from .smt.a64 import bits as _b, decode_bit_masks
    vals = set()
    for w in words:
        if (w & 0x1F800000) == 0x11000000 and (w >> 29) & 1:  # ADDS/SUBS imm (CMP/CMN)
            imm = _b(w, 21, 10) << (12 if _b(w, 22, 22) else 0)
            vals.update({imm, -imm})
        elif (w & 0x1FE00C10) == 0x1A400800:  # CCMP/CCMN imm
            vals.add(_b(w, 20, 16))
        elif (w & 0x1F800000) == 0x12800000:  # MOVZ/MOVN/MOVK
            v = _b(w, 20, 5) << (16 * _b(w, 22, 21))
            vals.update({v, ~v})
        elif (w & 0x1F800000) == 0x12000000:  # logical immediate
            try:
                vals.add(decode_bit_masks(_b(w, 22, 22), _b(w, 15, 10), _b(w, 21, 16), True, 64 if w >> 31 else 32)[0])
            except ValueError:
                pass
        elif (w & 0x7E000000) == 0x36000000:  # TBZ/TBNZ
            vals.add(1 << ((_b(w, 31, 31) << 5) | _b(w, 23, 19)))
    for m in _re.finditer(r"(?<![\w.])(0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)(?:ull|llu|ul|lu|ll|u|l)?(?![\w.])",
                          code or "", _re.IGNORECASE):
        literal = m.group(1)
        base = 16 if literal.lower().startswith("0x") else 8 if literal.startswith("0") else 10
        vals.add(int(literal, base))
    out = set()
    for v in vals:
        for d in (-1, 0, 1):
            out.add((v + d) & ((1 << 64) - 1))
    # Preserve both signed-boundary and positive-boundary literals.
    ordered = sorted(out)
    return tuple(ordered if len(ordered) <= 96 else ordered[:48] + ordered[-48:])


def _apple_extend(proto, args):
    vals = list(args.values)
    for i, t in enumerate(proto.params):
        if t in abi.INT_TYPES and abi.INT_TYPES[t][0] < 32:
            bits, signed = abi.INT_TYPES[t]
            low = vals[i] & ((1 << bits) - 1)
            if signed and low >> (bits - 1):
                low |= ((1 << 32) - 1) ^ ((1 << bits) - 1)
            vals[i] = (vals[i] & ~((1 << 32) - 1)) | low
    return abi.ArgValues(vals, [t for t in args.tags if t != "upper-garbage"] + ["apple-extended"])


_ORIG_EXE = {}


def original_exe(build_dir: str) -> Path:
    if build_dir not in _ORIG_EXE:
        # Bound to the runtime content hash: a stale harness is never reused.
        rt_dir = Path(tc.runtime_objects(build_dir)[0]).parent
        exe = rt_dir / "iv_original.exe"
        if not exe.exists():
            Path(build_dir).mkdir(parents=True, exist_ok=True)
            p = tc.link_harness(build_dir, exe)
            if p.rc:
                raise tc.ToolError("original harness link failed:\n" + p.err)
        _ORIG_EXE[build_dir] = exe
    return _ORIG_EXE[build_dir]


# A recompiled program that hangs on DEC_TIMEOUT_BUDGET vectors is not run on
# the remaining ones (status 4, "skipped"). Skipped vectors are never counted
# as agreement: a config with skipped vectors and no observed mismatch is
# `inconclusive` (timeout-budget), see _verdict.
DEC_TIMEOUT_BUDGET = 2


def execute(exe: Path, plan: Plan, workdir: Path, tag: str, linked_dut: bool = False,
            timeout_budget: int = DEC_TIMEOUT_BUDGET):
    """Run `plan` under QEMU. With linked_dut the header entry is cleared so
    the runtime calls the linked recompiled function (iv_dut) — never the
    original image that is also mapped for data references."""
    if linked_dut:
        from .elf import read_elf
        if any(v.entry_override for v in plan.vectors):
            raise VerifierSelfCheckError("recompiled plan must not override the DUT entry")
        sym = read_elf(exe).symbol("iv_dut")
        if sym is None or not sym.value:
            raise VerifierSelfCheckError("linked iv_dut is missing")
        expected_entries = [sym.value] * len(plan.vectors)
        plan = Plan(plan.images, plan.ext_kinds, plan.vectors, 0, plan.timeout_ms, plan.max_calls,
                    plan.ret_overrides, timeout_budget)
    else:
        expected_entries = [v.entry_override or plan.entry for v in plan.vectors]
    pf = workdir / f"plan_{tag}.bin"
    pf.write_bytes(plan.pack())
    n = len(plan.vectors)
    p = tc.run_qemu(exe, pf, timeout=max(30, plan.timeout_ms * n // 1000 + 30))
    res = parse_results(p.out, n)
    for result, expected in zip(res, expected_entries):
        if result.status != 9 and result.entry_used != expected:
            raise VerifierSelfCheckError(f"runtime entry {result.entry_used:#x} != expected {expected:#x}")
    return res, p


def verify_subject(subject, dec: dict, opts: Options, workdir: Path) -> dict:
    t0 = time.time()
    workdir.mkdir(parents=True, exist_ok=True)
    report = {
        "id": subject.id, "function": subject.name, "subjectDigest": subject.digest(),
        "proto": subject.proto.to_json(), "opt": subject.opt,
        "decompile": {k: dec.get(k) for k in ("status", "tier", "emitter", "loss", "ms")},
        "externs": [n for n, _ in subject.externs],
        "declMode": opts.decl_mode,
        "verificationSeed": opts.seed,
        "requestedConfigs": list(opts.configs),
    }
    if dec.get("status") != 0:
        report["verdict"] = "decompile-refused"
        report["seconds"] = round(time.time() - t0, 3)
        return report
    report["code"] = dec.get("code", "")

    if not opts.hint_code:
        opts = Options(**{**opts.__dict__, "hint_code": dec.get("code", "")})
    plan, meta = make_plan(subject, opts)
    n = len(meta)
    orig_res, proc = execute(original_exe(opts.build_dir), plan, workdir, "orig")
    if all(r.status == 9 for r in orig_res):
        report.update(verdict="inconclusive", reason="original-harness-failure", detail=proc.err[-800:])
        return report
    orig_a = [observe.observe(orig_res[i], subject, plan.vectors[i].regs) for i in range(n)]
    orig_b = [observe.observe(orig_res[n + i], subject, plan.vectors[n + i].regs) for i in range(n)]
    masks = [observe.env_dependent(orig_a[i], orig_b[i]) for i in range(n)]

    domain = []
    conflicts = 0
    uni = None
    replayed = {}
    if opts.unicorn:
        if not oracle_unicorn.available():
            report.update(verdict='inconclusive', reason='independent-oracle-unavailable')
            return report
        # Replay both poison states for every QEMU-normal pair. Exceptional
        # pairs are outside the comparison domain and may contain huge loops.
        indices = [j for i in range(n)
                   if orig_res[i].status == orig_res[n + i].status == 0
                   for j in (i, n + i)]
        if indices:
            a_plan = Plan(plan.images, plan.ext_kinds, [plan.vectors[j] for j in indices],
                          plan.entry, plan.timeout_ms, plan.max_calls, plan.ret_overrides)
            try:
                uni = oracle_unicorn.run_plan(a_plan)
                if len(uni) != len(indices):
                    raise ValueError("independent oracle result count mismatch")
                replayed = dict(zip(indices, uni))
            except Exception as e:
                report.update(verdict='inconclusive', reason='independent-oracle-failure', detail=str(e)[:500])
                return report
    for i in range(n):
        r = orig_res[i]
        if r.status in (4, 9) or orig_res[n + i].status in (4, 9):
            domain.append("harness-failure")
            continue
        if r.status != 0 or orig_res[n + i].status != 0:
            domain.append("exceptional")
            continue
        if opts.unicorn:
            pair = (i, n + i)
            if any(replayed[j].status in (2, 4, 9) for j in pair):
                domain.append("oracle-incomplete")
                continue
            disagreements = []
            for j in pair:
                expected = orig_a[i] if j == i else orig_b[i]
                u = observe.observe(replayed[j], subject, plan.vectors[j].regs)
                d = observe.compare(expected, u, masks[i] | {"abi.callee_saved"}, subject)
                if d:
                    disagreements.append({"vector": i, "poison": "A" if j == i else "B", "diffs": d[:3]})
            if disagreements:
                conflicts += 1
                domain.append("oracle-conflict")
                report.setdefault("oracleConflicts", []).extend(disagreements)
                continue
        domain.append("normal")
    normal = [i for i in range(n) if domain[i] == "normal"]
    report["returnPassthrough"] = bool(normal) and all(
        _ret_passthrough(subject, plan.vectors[i].regs, orig_res[i]) for i in normal)
    report["vectors"] = {"total": n, "normal": len(normal), "exceptional": domain.count("exceptional"),
                         "oracleConflict": conflicts, "oracleIncomplete": domain.count("oracle-incomplete"),
                         "harnessFailure": domain.count("harness-failure"),
                         "envMaskedObservables": sum(len(m) for m in masks),
                         "unicornReplayed": uni is not None, "unicornRequested": opts.unicorn,
                         "unicornVectors": len(replayed)}

    configs = {}
    builds = {}
    first_cex = None
    for cfg in opts.configs:
        b = recompile.build(subject, dec["code"], subject_dut_name(subject, dec), cfg, workdir, opts.build_dir,
                            opts.decl_mode)
        builds[cfg] = b
        if not b.ok:
            configs[cfg] = {"build": b.stage, "detail": b.detail[:600]}
            continue
        res = _execute_normal_first(b.exe, plan, normal, workdir, f"dec_{cfg}")
        _assert_executed_recompiled(subject, res)
        mism, nan_only, exc_div, unk_proto, skipped, failed = [], [], 0, [], [], []
        for i in normal:
            ok_all, soft = True, False
            if any(res[j].status == 4 for j in (i, n + i)):
                skipped.append(i)
            if any(res[j].status == 9 for j in (i, n + i)):
                failed.append(i)
            for j in (i, n + i):
                if res[j].status in (4, 9):
                    continue
                ob = observe.observe(res[j], subject, plan.vectors[j].regs)
                ex = orig_a[i] if j == i else orig_b[i]
                if opts.observation == "return-only":
                    ob, ex = observe.return_only(ob), observe.return_only(ex)
                diffs = observe.compare(ex, ob, masks[i], subject)
                hard = [d for d in diffs if d["kind"] not in observe.SOFT_KINDS]
                if hard:
                    ok_all = False
                    if first_cex is None or (cfg != "O2ub" and first_cex["config"] == "O2ub"):
                        first_cex = _cex(subject, plan, meta, i, j, cfg, ex, ob, hard)
                    break
                if diffs:
                    soft = True
                    if any(d["kind"] == "call-argument-unknown-proto" for d in diffs):
                        unk_proto.append(i)
            if not ok_all:
                mism.append(i)
            elif soft:
                nan_only.append(i)
        for i in range(n):
            if domain[i] == "exceptional" and res[i].status == 0:
                exc_div += 1
        configs[cfg] = {"build": "ok", "mismatches": len(mism), "mismatchVectors": mism,
                        "comparedVectors": len(normal) - len(set(skipped) | set(failed)),
                        "nanPayloadOnly": len(nan_only) - len(set(unk_proto)), "exceptionalDivergence": exc_div,
                        "unknownProtoArgDiffs": len(set(unk_proto)),
                        "budgetSkipped": len(set(skipped)),
                        "harnessFailure": len(set(failed)),
                        "executableSha256": tc.file_sha256(b.exe),
                        "injectedDecls": list(b.injected_decls)}
    report["configs"] = configs
    report["injectedDecls"] = sorted({d for b in builds.values() for d in b.injected_decls})
    if first_cex:
        report["counterexample"] = first_cex

    # Memory-ordering witnesses (structural; single-threaded runs cannot observe them).
    orig_ord = recompile.classify_ordering(subject.words)
    orders = {cfg: b.ordering for cfg, b in builds.items() if b.ok and b.ordering is not None}
    report["ordering"] = {"original": orig_ord, "recompiled": next(iter(orders.values()), None),
                          "byConfig": orders}
    weakened = {}
    for cfg, dec_ord in orders.items():
        missing = []
        for k in ("acquire", "release"):
            if orig_ord[k] > 0 and dec_ord[k] == 0 and dec_ord["barrier"] == 0:
                missing.append(k)
        if orig_ord["exclusive"] and not (dec_ord["exclusive"] or dec_ord["lse"]):
            missing.append("exclusive")
        if orig_ord["lse"] and not (dec_ord["exclusive"] or dec_ord["lse"]):
            missing.append("atomic")
        if orig_ord["barrier"] and not dec_ord["barrier"]:
            missing.append("barrier")
        if missing:
            weakened[cfg] = missing
    report["ordering"]["weakenedByConfig"] = weakened
    report["ordering"]["weakened"] = sorted({k for missing in weakened.values() for k in missing})

    report["abiContract"] = contract.check(dec["code"], subject_dut_name(subject, dec), subject.proto)
    report["verdict"] = _verdict(report, configs, builds, normal, subject, dec, opts, workdir, plan, meta)
    report["seconds"] = round(time.time() - t0, 3)
    return report


def _execute_normal_first(exe, plan, normal, workdir, tag):
    """Run the recompiled program with the compared (normal-domain) vectors
    first. The timeout budget then can only skip a compared vector after the
    recompiled program already hung on a compared vector (a termination
    mismatch); hangs on vectors where the original itself does not return
    normally only cut vectors that are never compared."""
    total = len(plan.vectors)
    n = total // 2
    order = [i for i in normal] + [n + i for i in normal]
    seen = set(order)
    order += [j for j in range(total) if j not in seen]
    p2 = Plan(plan.images, plan.ext_kinds, [plan.vectors[j] for j in order], plan.entry, plan.timeout_ms,
              plan.max_calls, plan.ret_overrides)
    r2, _p = execute(exe, p2, workdir, tag, linked_dut=True)
    res = [None] * total
    for k, j in enumerate(order):
        res[j] = r2[k]
    return res


class VerifierSelfCheckError(AssertionError):
    pass


def _assert_executed_recompiled(subject, res):
    """Self-check against the most dangerous verifier defect: comparing the
    original with itself. Every recompiled run must have entered code that is
    outside every original code image."""
    for r in res:
        if r.status == 9:
            continue
        if not r.entry_used:
            raise VerifierSelfCheckError("recompiled result has no entry address")
        for im in subject.images:
            if im.kind == 0 and im.addr <= r.entry_used < im.addr + len(im.data):
                raise VerifierSelfCheckError(
                    f"recompiled run entered original code at {r.entry_used:#x}")


def _ret_passthrough(subject, in_regs, res):
    """Return value equals the same register's value on entry (never written)."""
    for f, r, m in abi.ret_mask(subject.proto):
        before = in_regs.x[r] if f == "x" else in_regs.v[r]
        after = res.regs.x[r] if f == "x" else res.regs.v[r]
        if (before & m) != (after & m):
            return False
    return bool(abi.ret_mask(subject.proto))


def subject_dut_name(subject, dec):
    return dec.get("name") or subject.name


def _verdict(report, configs, builds, normal, subject, dec, opts, workdir, plan, meta):
    built = [c for c in configs if configs[c].get("build") == "ok"]
    if not built:
        stage = next(iter(configs.values())).get("build")
        return "link-unresolved" if stage == "link-unresolved" else "not-recompilable"
    if not normal:
        report["reason"] = "no-normal-domain-vector"
        return "inconclusive"
    hard_contract = report["abiContract"]["hard"]
    if hard_contract:
        # The emitted signature cannot produce the observable return channel:
        # any execution match on that channel is accidental register reuse.
        report["reason"] = "abi-contract:" + ";".join(hard_contract)
        no_exec_diff = not any(configs[c].get("mismatches") for c in built)
        if no_exec_diff and report.get("returnPassthrough") and \
                all(h.startswith("return-missing") for h in hard_contract):
            # The original never writes its return register (it returns an
            # argument register unchanged): from machine code alone this is
            # indistinguishable from a void function. Not a decompiler defect.
            return "abi-ambiguous"
        return "mismatch" if not dec.get("loss") else "mismatch-declared-loss"
    sem = [c for c in ("O0", "O2sem") if c in built]
    starved = [c for c in built if configs[c].get("budgetSkipped")]
    failed = [c for c in built if configs[c].get("harnessFailure")]
    domain = report.get("vectors", {})
    incomplete = (domain.get("harnessFailure", 0) or domain.get("oracleConflict", 0)
                  or domain.get("oracleIncomplete", 0))
    sem_bad = {c: configs[c]["mismatches"] for c in sem}
    ub_bad = configs.get("O2ub", {}).get("mismatches", 0)
    if sem and all(sem_bad[c] > 0 for c in sem):
        bad = [c for c in built if configs[c]["mismatches"]]
        complete = (all(c in built for c in opts.configs)
                    and not starved and not failed and not incomplete)
        if complete and all(_abi_profile_only(subject, dec, opts, workdir,
                                              configs[c]["mismatchVectors"], c) for c in bad):
            return "abi-profile-dependent"
        if complete and all(_contraction_only(subject, dec, opts, workdir,
                                               configs[c]["mismatchVectors"], c) for c in bad):
            # The original contains fused multiply-adds and the decompiled C
            # matches once the compiler may contract a*b+c: the output is
            # ambiguous under C's FP_CONTRACT, not silently wrong.
            return "fp-contraction-dependent"
        return "mismatch" if not dec.get("loss") else "mismatch-declared-loss"
    if report["ordering"]["weakened"]:
        return "ordering-weakened"
    if incomplete:
        report["reason"] = "incomplete-original-observations"
        return "inconclusive"
    if failed:
        report["reason"] = "candidate-harness-failure:" + ",".join(failed)
        return "inconclusive"
    if starved:
        report["reason"] = "timeout-budget:" + ",".join(starved)
        return "inconclusive"
    missing = [cfg for cfg in opts.configs if cfg not in built]
    if missing:
        # Matching evidence from a subset is not agreement across requested regimes.
        report["reason"] = "config-not-tested:" + ",".join(missing)
        return "inconclusive"
    if any(configs[c].get("mismatches") for c in built):
        if len(built) == 1 or any(c not in ("O0", "O2sem", "O2ub") for c in built):
            return "mismatch" if not dec.get("loss") else "mismatch-declared-loss"
        return "ub-sensitive"
    if any(configs[c].get("unknownProtoArgDiffs") for c in built):
        report["reason"] = "call arguments differ for a callee with unknown prototype"
        return "abi-ambiguous"
    if any(configs[c].get("nanPayloadOnly") for c in built):
        return "pass-modulo-nan-payload"
    return "pass"


def _contraction_only(subject, dec, opts, workdir, vecs, cfg):
    fc_cfg = {"O0": "O0fc", "O2sem": "O2fc", "O2ub": "O2ubfc"}.get(cfg)
    if fc_cfg is None or not vecs:
        return False
    if not any((w & 0xFF000000) == 0x1F000000 for w in subject.words):
        return False
    plan, _meta = make_plan(subject, opts, only=vecs)
    n = len(vecs)
    o, _ = execute(original_exe(opts.build_dir), plan, workdir, "orig_fc")
    b = recompile.build(subject, dec["code"], subject_dut_name(subject, dec), fc_cfg, workdir, opts.build_dir,
                        opts.decl_mode)
    if not b.ok:
        return False
    d, _ = execute(b.exe, plan, workdir, "dec_fc", linked_dut=True)
    for i in range(n):
        if (o[i].status != 0 or o[n + i].status != 0
                or d[i].status in (4, 9) or d[n + i].status in (4, 9)):
            return False
        ex = observe.observe(o[i], subject, plan.vectors[i].regs)
        exb = observe.observe(o[n + i], subject, plan.vectors[n + i].regs)
        mask = observe.env_dependent(ex, exb)
        for j, e in ((i, ex), (n + i, exb)):
            diffs = observe.compare(e, observe.observe(d[j], subject, plan.vectors[j].regs), mask, subject)
            if [x for x in diffs if x["kind"] not in observe.SOFT_KINDS]:
                return False
    return True


def _abi_profile_only(subject, dec, opts, workdir, vecs, cfg):
    """True if every mismatching vector matches once narrow integer
    arguments are extended Apple-style (bits <32 extended to 32 bits)."""
    if not any(t in abi.INT_TYPES and abi.INT_TYPES[t][0] < 32 for t in subject.proto.params):
        return False
    plan, _meta = make_plan(subject, opts, apple_extend=True, only=vecs)
    n = len(vecs)
    o, _ = execute(original_exe(opts.build_dir), plan, workdir, "orig_apple")
    b = recompile.build(subject, dec["code"], subject_dut_name(subject, dec), cfg, workdir, opts.build_dir,
                        opts.decl_mode)
    if not b.ok:
        return False
    d, _ = execute(b.exe, plan, workdir, "dec_apple", linked_dut=True)
    for i in range(n):
        if (o[i].status != 0 or o[n + i].status != 0
                or d[i].status in (4, 9) or d[n + i].status in (4, 9)):
            return False
        ex = observe.observe(o[i], subject, plan.vectors[i].regs)
        exb = observe.observe(o[n + i], subject, plan.vectors[n + i].regs)
        mask = observe.env_dependent(ex, exb)
        for j, e in ((i, ex), (n + i, exb)):
            if observe.compare(e, observe.observe(d[j], subject, plan.vectors[j].regs), mask, subject):
                return False
    return True


def _cex(subject, plan, meta, i, j, cfg, expected, actual, diffs):
    args = meta[i]
    return {
        "vector": i, "poison": "A" if j == i else "B", "config": cfg, "tags": list(args.tags),
        "regsHex": plan.vectors[j].regs.pack().hex(), "arenaSeed": plan.vectors[j].seed,
        "args": [{"type": t, "value": hex(v)} for t, v in zip(subject.proto.params, args.values)],
        "diffs": diffs[:8],
        "expected": {k: observe._fmt(v) for k, v in list(expected.items())[:24]},
        "actual": {k: observe._fmt(v) for k, v in list(actual.items())[:24]},
    }
