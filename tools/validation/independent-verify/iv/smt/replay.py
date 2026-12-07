"""Concrete confirmation of SMT counterexamples on the execution harness.

A SAT difference is only a *candidate*: it may come from a lifter defect or
from freedom the symbolic model has but the real environment does not
(callee side effects, clobbered registers). To confirm it, the query is
re-solved under the harness environment's exact rules:

  * external call results chosen by the solver are replayed exactly
    through the plan's return-override table (runtime/iv_runtime.c),
    scratch registers the stubs do not let us choose are pinned,
  * callees do not write memory (the stubs do not),
  * pointer parameters point into the arena (so every dereference maps),

and the model (registers + memory contents of every writable image) becomes
an explicit plan vector executed under QEMU for the original and the
recompiled function, plus a Unicorn replay of the original. The candidate is
`confirmed` only when (1) QEMU and Unicorn agree on the original, (2) both
programs' return values match the SMT model's prediction (so the lifter and
the hardware model agree on this very input), and (3) the observables differ.
"""
from __future__ import annotations

import z3

from .. import observe
from .. import toolchain as tc
from ..plan import Image, Plan, Regs, Vector

M64 = (1 << 64) - 1


def environment_constraints(subject, merged_target, ncalls):
    """Constraints restricting the symbolic environment to what the harness
    can reproduce. Callee results (x0-x7, q0-q7) are free: the model's values
    are replayed through the plan's return-override table. What the stubs do
    NOT let us choose is pinned: the scratch registers x9-x17 hold the
    constants of iv_ext_common, and a pointer-returning callee returns into
    the arena so the replay dereferences mapped memory."""
    cs = []
    kinds = subject.ext_kinds()
    for k in range(ncalls):
        tgt = merged_target(k)
        fixed = [z3.BitVec(f"call{k}_clob_x{r}", 64) == 0xC100 + r for r in range(9, 16)]
        fixed.append(z3.BitVec(f"call{k}_clob_x17", 64) == 0xC111)
        fixed.extend(z3.BitVec(f"call{k}_clob_v{r}", 128) == 0 for r in range(16, 32))
        fixed.extend(z3.Not(z3.Bool(f"call{k}_{flag}")) for flag in ("n", "z", "c", "v"))
        cs.append(z3.Implies(tgt >= 0, z3.And(*fixed)))
        for idx, (kind, _base) in enumerate(kinds):
            cs.append(z3.Implies(tgt == idx, z3.BitVec(f"call{k}_clob_x16", 64) == idx))
            if kind == 1:
                x0 = z3.BitVec(f"call{k}_ret_x0", 64)
                cs.append(z3.Implies(tgt == idx, z3.And(z3.UGE(x0, tc.ARENA_BASE + 0x200),
                                                       z3.ULT(x0, tc.ARENA_BASE + tc.ARENA_SIZE - 0x200))))
                if getattr(subject, "opt", None) is not None:
                    cs.append(z3.Implies(tgt == idx, (x0 & 7) == 0))
    return cs


def model_overrides(m, ncalls):
    out = []
    for k in range(ncalls):
        def ev(name, w):
            return m.eval(z3.BitVec(name, w), model_completion=True).as_long()
        xs = [ev(f"call{k}_ret_x0", 64), ev(f"call{k}_ret_x1", 64)] + [ev(f"call{k}_clob_x{r}", 64)
                                                                        for r in range(2, 8)]
        qs = [ev(f"call{k}_ret_v0", 128)] + [ev(f"call{k}_clob_v{r}", 128) for r in range(1, 8)]
        out.append((k, xs, qs))
    return out


def pointer_constraints(subject):
    cs = []
    lo, hi = tc.ARENA_BASE + 0x200, tc.ARENA_BASE + tc.ARENA_SIZE - 0x200
    for i, f, r in subject.proto.assign():
        if subject.proto.params[i] == "ptr" and f == "x":
            x = z3.BitVec(f"in_x{r}", 64)
            cs += [z3.UGE(x, lo), z3.ULT(x, hi)]
            if getattr(subject, "opt", None) is not None:
                cs.append((x & 7) == 0)
        elif subject.proto.params[i] == "bool" and f == "x":
            cs.append(z3.ULE(z3.Extract(7, 0, z3.BitVec(f"in_x{r}", 64)), z3.BitVecVal(1, 8)))
    return cs


def _array_bytes(m, arr, lo, size):
    """Concrete bytes of model array `arr` over [lo, lo+size)."""
    e = m.eval(arr, model_completion=True)
    entries, default = {}, None
    while True:
        if z3.is_store(e):
            a, b = e.arg(1), e.arg(2)
            if z3.is_bv_value(a) and z3.is_bv_value(b):
                entries.setdefault(a.as_long(), b.as_long())
                e = e.arg(0)
                continue
            break
        if z3.is_const_array(e) and z3.is_bv_value(e.arg(0)):
            default = e.arg(0).as_long()
        break
    if default is None:
        out = bytearray(size)
        for i in range(size):
            out[i] = m.eval(z3.Select(arr, z3.BitVecVal(lo + i, 64)), model_completion=True).as_long()
        return bytes(out)
    out = bytearray([default]) * size
    for a, b in entries.items():
        if lo <= a < lo + size:
            out[a - lo] = b
    return bytes(out)


def model_vector(m, subject):
    regs = Regs()
    regs.x = [m.eval(z3.BitVec(f"in_x{i}", 64), model_completion=True).as_long() for i in range(31)]
    regs.v = [m.eval(z3.BitVec(f"in_v{i}", 128), model_completion=True).as_long() for i in range(32)]
    regs.nzcv = sum(int(z3.is_true(m.eval(z3.Bool(n), model_completion=True))) << b
                    for n, b in (("in_n", 31), ("in_z", 30), ("in_c", 29), ("in_v", 28)))
    heap = z3.Array("in_heap", z3.BitVecSort(64), z3.BitVecSort(8))
    images = []
    for im in subject.images:
        if im.kind == 0:
            images.append(im)
        else:
            images.append(Image(im.addr, _array_bytes(m, heap, im.addr, len(im.data)), 1))
    return regs, images


def confirm(subject, m, orig_exe, dec_exe, workdir, predicted, execute, unicorn_run=None, ncalls=0):
    """Run the model on QEMU (and Unicorn). Returns (status, evidence)."""
    regs, images = model_vector(m, subject)
    vec = Vector(regs, 1)
    over = model_overrides(m, ncalls)
    plan = Plan(images, subject.ext_kinds(), [vec], entry=subject.entry, timeout_ms=2000, ret_overrides=over)
    workdir.mkdir(parents=True, exist_ok=True)
    ro, _ = execute(orig_exe, plan, workdir, "replay_orig")
    rd, _ = execute(dec_exe, plan, workdir, "replay_dec", linked_dut=True)
    oo = observe.observe(ro[0], subject, regs)
    od = observe.observe(rd[0], subject, regs)
    ev = {"inputs": {**{f"x{i}": hex(regs.x[i]) for i in range(8)},
                     **{f"v{i}": hex(regs.v[i]) for i in range(8)}, "nzcv": hex(regs.nzcv)},
          "calleeResults": [{"call": k, "x0": hex(xs[0]), "v0": hex(qs[0])} for k, xs, qs in over],
          "original": {k: (v.hex() if isinstance(v, bytes) else (hex(v) if isinstance(v, int) else v))
                       for k, v in oo.items() if k.startswith(("ret", "term", "calls"))},
          "recompiled": {k: (v.hex() if isinstance(v, bytes) else (hex(v) if isinstance(v, int) else v))
                         for k, v in od.items() if k.startswith(("ret", "term", "calls"))}}
    if ro[0].status in (4, 9) or rd[0].status in (4, 9):
        return "harness-failure", ev
    if oo.get("term") != "return":
        return "original-not-normal", ev
    # The symbolic paths model normal returns. A concrete signal/timeout
    # cannot validate a predicted normal return, even if execution differs.
    if od.get("term") != "return":
        return "candidate-not-normal", ev
    if unicorn_run is None:
        return "independent-oracle-unavailable", ev
    if unicorn_run is not None:
        u = unicorn_run(Plan(images, subject.ext_kinds(), [vec], subject.entry, 2000, 512, over))
        ou = observe.observe(u[0], subject, regs)
        if observe.compare(oo, ou, {"abi.callee_saved"}, subject):
            return "oracle-conflict", ev
    # The lifter's prediction must match the hardware model on this input.
    for side, obs in (("orig", oo), ("dec", od)):
        for key, val in predicted.get(side, {}).items():
            if key not in obs or obs[key] != val:
                actual = obs.get(key)
                ev["predictionMismatch"] = {"side": side, "key": key, "predicted": hex(val),
                                            "observed": hex(actual) if isinstance(actual, int) else actual}
                return "model-divergence", ev
    diffs = [d for d in observe.compare(oo, od, frozenset(), subject) if d["kind"] not in observe.SOFT_KINDS]
    ev["diffs"] = diffs[:6]
    return ("confirmed" if diffs else "not-reproduced"), ev
