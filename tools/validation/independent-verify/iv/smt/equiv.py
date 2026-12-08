"""SMT equivalence of an original function and its recompiled decompilation.

Both sides are AArch64 machine code (the decompiled C is compiled with the
`O2sem` regime), executed symbolically by the same validated lifter from the
same symbolic initial state. Observables are the ABI-visible ones defined by
the ground-truth prototype (iv/observe.py): masked return register, final
heap, and the external-call trace (target, declared argument registers,
heap at the call).

Result kinds (never conflated):
  equivalent                 complete exploration of both sides, only
                             validated instruction classes, UNSAT difference
  nonequivalent-confirmed    SAT, and the model replayed on QEMU reproduces
                             a concrete behavioural difference
  nonequivalent-unconfirmed  SAT but the replay did not reproduce it (or the
                             model is not replayable): a lifter/model issue
                             until shown otherwise; never counted as a bug
  unknown                    timeout, bound, unsupported or unvalidated
                             instruction, solver unknown, stack escape
  out-of-scope               nothing comparable (no recompilable output, ...)
Assumptions of every proof: AAPCS64 caller, default FPCR, heap pointers do
not point into the callee's own frame, externals are deterministic
functions of their (call index, arguments, memory), read-only images have
their link-time contents.
"""
from __future__ import annotations

import time

import z3

from .. import abi
from ..observe import nan_sign_quiet_mask
from .. import toolchain as tc
from ..elf import read_elf
from . import replay, symex

RESULT_KINDS = ("equivalent", "nonequivalent-confirmed", "nonequivalent-unconfirmed", "unknown", "out-of-scope")


def _ro_sections(elf):
    out = []
    for s in elf.sections:
        # Code is read-only too: literal pools and linker range-extension
        # thunks (ldr x16, =target; br x16) load from executable sections.
        if s.alloc and not s.writable and not s.nobits and s.size:
            out.append((s.addr, s.data))
    return out


def _code_map(elf, only=None):
    code = {}
    for s in elf.sections:
        if s.alloc and s.executable and not s.nobits:
            if only and not (only[0] < s.addr + s.size and s.addr < only[1]):
                continue
            for i in range(0, s.size - 3, 4):
                code[s.addr + i] = int.from_bytes(s.data[i:i + 4], "little")
    return code


def _immutable_ranges(images):
    ranges = []
    for lo, data in sorted(images, key=lambda item: item[0]):
        hi = lo + len(data)
        if not data:
            continue
        if ranges and lo <= ranges[-1][1]:
            ranges[-1] = (ranges[-1][0], max(hi, ranges[-1][1]))
        else:
            ranges.append((lo, hi))
    return tuple(ranges)


def _external_pointer_regs(subject):
    regs = {}
    for idx, (_name, proto) in enumerate(subject.externs):
        if proto is None:
            regs[idx] = None
            continue
        try:
            regs[idx] = tuple(r for i, f, r in proto.assign() if f == "x" and proto.params[i] == "ptr")
        except ValueError:
            regs[idx] = None
    return regs


def programs_for(subject, orig_elf_path, dec_exe_path, dut_name):
    orig = read_elf(orig_elf_path)
    exe = read_elf(dec_exe_path)
    orig_ro = _ro_sections(orig)
    dec_ro = _ro_sections(exe)
    protected = _immutable_ranges(orig_ro + dec_ro)
    extern_ptr_regs = _external_pointer_regs(subject)
    n = len(subject.externs)
    po = symex.Program("orig", _code_map(orig), orig_ro, tc.EXT_BASE, n, tc.EXT_STRIDE, subject.entry,
                       extern_ptr_regs, protected, strict_memory=True)
    sym = exe.symbol(dut_name)
    if sym is None:
        raise KeyError(f"{dut_name} not in recompiled executable")
    pd = symex.Program("dec", _code_map(exe), dec_ro + orig_ro, tc.EXT_BASE, n, tc.EXT_STRIDE,
                       sym.value, extern_ptr_regs, protected, strict_memory=True)
    return po, pd


def _path_condition(path):
    return z3.And(*(path.state.cond + path.state.assumptions))


def _merge(paths, getter, default):
    out = default
    for p in reversed(paths):
        out = z3.If(_path_condition(p), getter(p.state), out)
    return out


def _establish_common_domain(sol, orig, dec):
    # Model restrictions encountered during execution are NOT independent
    # environmental axioms. In particular a candidate-only access cannot
    # remove original inputs. Preserve original-only restrictions (e.g. a
    # dead original load removed by optimization), but prove that every
    # original admissible path is covered by a candidate admissible path.
    if not orig or not dec:
        return "no-returned-path"
    oc = z3.Or(*[z3.And(*p.state.cond) for p in orig])
    od = z3.Or(*[_path_condition(p) for p in orig])
    dd = z3.Or(*[_path_condition(p) for p in dec])

    def query(*constraints):
        sol.push()
        try:
            sol.add(*constraints)
            return sol.check()
        finally:
            sol.pop()

    common = query(od, dd)
    if common != z3.sat:
        return "empty-common-domain" if common == z3.unsat else "common-domain-unknown"
    coverage = query(od, z3.Not(dd))
    if coverage != z3.unsat:
        return "path-domain-difference" if coverage == z3.sat else "path-domain-unknown"
    # Retain the reverse control-path completeness check. After proving
    # od implies dd, their intersection below is exactly the original domain.
    reverse = query(dd, z3.Not(oc))
    if reverse != z3.unsat:
        return "path-domain-difference" if reverse == z3.sat else "path-domain-unknown"
    # Candidate control paths not covered by their restrictions are not
    # needed once original-domain coverage has been established.
    sol.add(od, dd)
    return None


def _fp_return_equal(a, b, width):
    from .a64 import fp_is_nan_bits
    # PR #10025: payload-only allowance must not erase sign or quiet/sNaN.
    mask = z3.BitVecVal(nan_sign_quiet_mask(width), width)
    return z3.Or(a == b, z3.And(fp_is_nan_bits(a, width), fp_is_nan_bits(b, width),
                                ((a ^ b) & mask) == 0))


def _ret_obs(st, proto):
    outs = []
    for f, r, m in abi.ret_mask(proto):
        width = m.bit_length()
        val = st.x[r] if f == "x" else st.v[r]
        outs.append(z3.Extract(width - 1, 0, val))
    return outs


def _shared_abi_constraints(subject):
    # Independently declared input domain, shared by both sides BEFORE any
    # execution. The corpus only allocates pointer arguments in this arena.
    # Model-specific restrictions must not silently eliminate a legal input.
    return replay.pointer_constraints(subject)


def check(subject, po, pd, validated_classes, timeout_s=20, max_visits=70, max_steps=6000, replayer=None):
    t0 = time.time()
    res = {"kind": "unknown", "assumptions": ["aapcs64-caller", "default-fpcr", "heap-not-in-callee-frame",
                                              "deterministic-externals", "ro-images-at-link-contents",
                                              "pointer-arguments-in-mapped-arena",
                                              "symbolic-memory-disjoint-from-immutable-images",
                                              "fp-return-nan-payload-only-same-sign-and-quiet-bit",
                                              "no-alignment-faults", "store-exclusive-succeeds",
                                              "single-threaded"]}
    shared = _shared_abi_constraints(subject)
    sides = {}
    for tag, prog in (("orig", po), ("dec", pd)):
        ex = symex.Executor(prog, tag, max_steps=max_steps, max_visits=max_visits,
                            solver_timeout_ms=max(500, timeout_s * 100), deadline=time.time() + timeout_s * 1.5)
        initial = symex.initial_state(prog, tag)
        initial.assumptions.extend(shared)
        ends = ex.run(initial)
        kinds = {}
        for e in ends:
            kinds[e.kind] = kinds.get(e.kind, 0) + 1
        classes = set().union(*[e.state.classes for e in ends]) if ends else set()
        sides[tag] = {"ends": ends, "kinds": kinds, "classes": classes, "unknownBranches": ex.unknown_branches,
                      "detail": [e.detail for e in ends if e.kind != "returned"][:3]}
        res[f"{tag}Paths"] = kinds
        if time.time() - t0 > timeout_s * 3:
            res["reason"] = "exploration-time"
            res["seconds"] = round(time.time() - t0, 2)
            return res
    for tag in ("orig", "dec"):
        s = sides[tag]
        bad = {k: v for k, v in s["kinds"].items() if k != "returned"}
        if bad:
            res["reason"] = f"{tag}-incomplete:" + ",".join(f"{k}={v}" for k, v in bad.items())
            res["detail"] = s["detail"]
            res["seconds"] = round(time.time() - t0, 2)
            return res
        if "STACK_ESCAPE" in s["classes"]:
            res["reason"] = f"{tag}-stack-escape"
            res["seconds"] = round(time.time() - t0, 2)
            return res
    used = sides["orig"]["classes"] | sides["dec"]["classes"]
    res["classes"] = sorted(used)
    unvalidated = sorted(c for c in used if c not in validated_classes)
    O, D = sides["orig"]["ends"], sides["dec"]["ends"]
    sol = z3.Solver()
    sol.set("timeout", timeout_s * 1000)
    sol.add(*shared)
    domain_error = _establish_common_domain(sol, O, D)
    if domain_error:
        res["reason"] = domain_error
        return res
    diffs = []
    labels = []
    # return value
    proto = subject.proto
    ro = [_merge(O, lambda st, k=k: _ret_obs(st, proto)[k], z3.BitVecVal(0, _ret_obs(O[0].state, proto)[k].size()))
          for k in range(len(_ret_obs(O[0].state, proto)))]
    rd = [_merge(D, lambda st, k=k: _ret_obs(st, proto)[k], z3.BitVecVal(0, _ret_obs(D[0].state, proto)[k].size()))
          for k in range(len(_ret_obs(D[0].state, proto)))]
    for a, b in zip(ro, rd):
        if proto.ret in ("f32", "f64"):
            w = 32 if proto.ret == "f32" else 64
            diffs.append(z3.Not(_fp_return_equal(a, b, w)))
        else:
            diffs.append(a != b)
        labels.append("return-value")
    # Compare ABI preservation, not the arbitrary values of caller-saved
    # registers. The concrete oracle records the same preservation flags.
    for reg in range(19, 30):
        incoming = z3.BitVec(f"in_x{reg}", 64)
        def preserved(st, reg=reg, incoming=incoming):
            return st.x[reg] == incoming
        diffs.append(_merge(O, preserved, z3.BoolVal(False)) != _merge(D, preserved, z3.BoolVal(False)))
        labels.append(f"abi.x{reg}")
    for reg in range(8, 16):
        incoming = z3.Extract(63, 0, z3.BitVec(f"in_v{reg}", 128))
        def preserved(st, reg=reg, incoming=incoming):
            return z3.Extract(63, 0, st.v[reg]) == incoming
        diffs.append(_merge(O, preserved, z3.BoolVal(False)) != _merge(D, preserved, z3.BoolVal(False)))
        labels.append(f"abi.d{reg}")
    def sp_delta(st):
        return z3.BitVecVal((st.sp - symex.SP0) & ((1 << 64) - 1), 64)
    diffs.append(_merge(O, sp_delta, z3.BitVecVal(0, 64)) != _merge(D, sp_delta, z3.BitVecVal(0, 64)))
    labels.append("abi.sp")
    # final heap: two heaps built on the same base array can only differ at
    # an address one of them stored to, so compare exactly those bytes; with
    # different bases fall back to extensional array inequality.
    zero_heap = z3.K(z3.BitVecSort(64), z3.BitVecVal(0, 8))
    ho = _merge(O, lambda st: st.heap, zero_heap)
    hd = _merge(D, lambda st: st.heap, zero_heap)
    diffs.append(_heap_diff([p.state.heap for p in O + D], ho, hd))
    labels.append("memory")
    # call trace
    nmax = max([len(p.state.calls) for p in O + D] + [0])
    co = _merge(O, lambda st: z3.IntVal(len(st.calls)), z3.IntVal(-1))
    cd = _merge(D, lambda st: z3.IntVal(len(st.calls)), z3.IntVal(-1))
    diffs.append(co != cd)
    labels.append("call-count")
    callee_heaps = []
    for i in range(nmax):
        def tgt(st, i=i):
            return z3.IntVal(st.calls[i].target) if i < len(st.calls) else z3.IntVal(-1)
        diffs.append(_merge(O, tgt, z3.IntVal(-1)) != _merge(D, tgt, z3.IntVal(-1)))
        labels.append(f"call{i}.target")

        def hp(st, i=i):
            return st.calls[i].heap if i < len(st.calls) else zero_heap
        hco, hcd = _merge(O, hp, zero_heap), _merge(D, hp, zero_heap)
        callee_heaps.append((i, hco, hcd))
        bases = [p.state.calls[i].heap for p in O + D if i < len(p.state.calls)]
        diffs.append(z3.And(co > i, _heap_diff(bases, hco, hcd)))
        labels.append(f"call{i}.memory")
        # declared argument registers of the callee (by target id on each path)
        for (idx, (_name, eproto)) in enumerate(subject.externs):
            if eproto is None:
                # Unknown callee prototype: any argument register may matter.
                # A difference only here is ABI-ambiguous (see below), never
                # silently ignored by an `equivalent` result.
                for r in range(8):
                    def uarg(st, i=i, r=r):
                        return st.calls[i].args_x[r] if i < len(st.calls) else z3.BitVecVal(0, 64)
                    diffs.append(z3.And(_merge(O, tgt, z3.IntVal(-1)) == idx,
                                        _merge(O, uarg, z3.BitVecVal(0, 64)) != _merge(D, uarg, z3.BitVecVal(0, 64))))
                    labels.append(f"call{i}.uarg.x{r}")
                    def varg(st, i=i, r=r):
                        return st.calls[i].args_v[r] if i < len(st.calls) else z3.BitVecVal(0, 128)
                    diffs.append(z3.And(_merge(O, tgt, z3.IntVal(-1)) == idx,
                                        _merge(O, varg, z3.BitVecVal(0, 128)) != _merge(D, varg, z3.BitVecVal(0, 128))))
                    labels.append(f"call{i}.uarg.v{r}")
                continue
            for f, r, m in abi.arg_masks(eproto):
                width = m.bit_length()

                def arg(st, i=i, f=f, r=r, width=width):
                    if i >= len(st.calls):
                        return z3.BitVecVal(0, width)
                    c = st.calls[i]
                    return z3.Extract(width - 1, 0, c.args_x[r] if f == "x" else c.args_v[r])
                diffs.append(z3.And(_merge(O, tgt, z3.IntVal(-1)) == idx,
                                    _merge(O, arg, z3.BitVecVal(0, width)) != _merge(D, arg, z3.BitVecVal(0, width))))
                labels.append(f"call{i}.arg.{f}{r}")
    sol.push()
    sol.add(z3.Or(*diffs))
    r = sol.check()
    res["seconds"] = round(time.time() - t0, 2)
    if r == z3.unsat:
        if unvalidated:
            res["reason"] = "unvalidated-classes:" + ",".join(unvalidated)
            return res
        if sides["orig"]["unknownBranches"] or sides["dec"]["unknownBranches"]:
            res["reason"] = "solver-unknown-during-exploration"
            return res
        res["kind"] = "equivalent"
        return res
    if r == z3.unknown:
        res["reason"] = "solver-timeout"
        return res
    m = sol.model()
    res["kind"] = "nonequivalent-unconfirmed"
    res["differing"] = [lab for lab, d in zip(labels, diffs) if z3.is_true(m.eval(d, model_completion=True))][:6]
    if res["differing"] and all(".uarg." in lab for lab in res["differing"]):
        # Retry without the unknown-prototype argument registers: if nothing
        # else can differ, the arity is the only question -> unknown.
        sol.pop()
        sol.push()
        sol.add(z3.Or(*[d for lab, d in zip(labels, diffs) if ".uarg." not in lab]))
        r = sol.check()
        if r != z3.sat:
            res["kind"] = "unknown"
            res["reason"] = "unknown-callee-prototype-arguments"
            return res
        m = sol.model()
        res["differing"] = [lab for lab, d in zip(labels, diffs) if z3.is_true(m.eval(d, model_completion=True))][:6]
    if unvalidated:
        res["unvalidatedClasses"] = unvalidated
    if replayer is None:
        res["reason"] = "no-replay"
        return res
    # Re-solve under the harness environment and replay concretely.
    sol.push()

    def mt(k):
        to = _merge(O, lambda st: z3.IntVal(st.calls[k].target) if k < len(st.calls) else z3.IntVal(-1),
                    z3.IntVal(-1))
        td = _merge(D, lambda st: z3.IntVal(st.calls[k].target) if k < len(st.calls) else z3.IntVal(-1),
                    z3.IntVal(-1))
        return z3.If(to != -1, to, td)
    for c in replay.environment_constraints(subject, mt, nmax):
        sol.add(c)
    for c in replay.pointer_constraints(subject):
        sol.add(c)
    # stub callees never write memory: the heap after call k is the heap at it
    for i, hco, _hcd in callee_heaps:
        after = z3.Array(f"call{i}_heap", z3.BitVecSort(64), z3.BitVecSort(8))
        sol.add(z3.Implies(co > i, after == hco))
    r2 = sol.check()
    if r2 != z3.sat:
        res["reason"] = "not-replayable-in-harness-environment" if r2 == z3.unsat else "replay-solve-timeout"
        return res
    m2 = sol.model()
    predicted = {"orig": {}, "dec": {}}
    for k, (f, reg, mask) in enumerate(abi.ret_mask(proto)):
        predicted["orig"][f"ret.{f}{reg}"] = m2.eval(ro[k], model_completion=True).as_long()
        predicted["dec"][f"ret.{f}{reg}"] = m2.eval(rd[k], model_completion=True).as_long()
    try:
        status, ev = replayer(m2, predicted, nmax)
    except Exception as e:  # noqa: BLE001 - a failed replay is never a confirmation
        res["reason"] = f"replay-error:{type(e).__name__}:{str(e)[:120]}"
        return res
    res["replay"] = {"status": status, **ev}
    res["seconds"] = round(time.time() - t0, 2)
    if status == "confirmed":
        res["kind"] = "nonequivalent-confirmed"
    else:
        res["reason"] = f"replay-{status}"
    return res


def _heap_root(h):
    while z3.is_store(h):
        h = h.arg(0)
    return h


def _store_addrs(h, out):
    while z3.is_store(h):
        out.append(h.arg(1))
        h = h.arg(0)


def _heap_diff(path_heaps, merged_a, merged_b):
    roots = {_heap_root(h).get_id() for h in path_heaps}
    if len(roots) != 1:
        return merged_a != merged_b
    addrs = []
    for h in path_heaps:
        _store_addrs(h, addrs)
    seen, uniq = set(), []
    for a in addrs:
        if a.get_id() not in seen:
            seen.add(a.get_id())
            uniq.append(a)
    if not uniq:
        return z3.BoolVal(False)
    return z3.Or(*[z3.Select(merged_a, a) != z3.Select(merged_b, a) for a in uniq])


