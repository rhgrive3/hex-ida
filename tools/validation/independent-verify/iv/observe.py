"""Observable extraction and comparison.

Observables are derived from the *original* prototype and extern prototypes:
  - termination (return / signal / timeout / call limit)
  - return registers masked to the declared return width (x0 or v0)
  - every changed 64-byte memory block (arena + global data)
  - the external-call trace: callee id, declared argument registers,
    digest of all writable memory at the call
  - AAPCS64 callee-saved register and SP preservation
Anything the ABI leaves unspecified (upper bits of narrow values, scratch
registers, flags) is not observable and never compared.
"""
from __future__ import annotations

import math
import struct

from .abi import FP_TYPES, INT_TYPES, arg_masks, ret_mask

SOFT_KINDS = frozenset({"fp-nan-payload", "call-argument-unknown-proto"})
SIGNAMES = {4: "SIGILL", 5: "SIGTRAP", 7: "SIGBUS", 8: "SIGFPE", 11: "SIGSEGV", 6: "SIGABRT", 31: "SIGSYS"}


def is_nan(bits: int, width: int) -> bool:
    if width == 32:
        return (bits & 0x7F800000) == 0x7F800000 and bits & 0x007FFFFF != 0
    if width == 64:
        return (bits & 0x7FF0000000000000) == 0x7FF0000000000000 and bits & 0x000FFFFFFFFFFFFF != 0
    return False


def nan_sign_quiet_mask(width: int) -> int:
    """Bits which cannot change under the NaN-payload-only allowance."""
    if width == 32:
        return 0x80400000
    if width == 64:
        return 0x8008000000000000
    raise ValueError(f"unsupported NaN width: {width}")


def same_nan_payload_class(a: int, b: int, width: int) -> bool:
    return (is_nan(a, width) and is_nan(b, width)
            and ((a ^ b) & nan_sign_quiet_mask(width)) == 0)


def observe(res, subject, in_regs=None) -> dict:
    o = {}
    if res.status != 0:
        o["term"] = res.status_name + (f":{SIGNAMES.get(res.signo, res.signo)}" if res.status == 1 else "")
        return o
    o["term"] = "return"
    for f, r, m in ret_mask(subject.proto):
        val = (res.regs.x[r] if f == "x" else res.regs.v[r]) & m
        o[f"ret.{f}{r}"] = val
    for addr, blk in res.blocks.items():
        o[f"mem.{addr:#x}"] = blk
    protos = [p for _n, p in subject.externs]
    o["calls.count"] = len(res.calls)
    for c in res.calls:
        o[f"call{c.seq}.target"] = subject.externs[c.id][0] if c.id < len(subject.externs) else c.id
        o[f"call{c.seq}.memory"] = c.mem_digest
        p = protos[c.id] if c.id < len(protos) else None
        if p is None:
            # Unknown callee prototype: compare every argument register but
            # classify differences as ABI-ambiguous (the arity is unknown).
            for r in range(8):
                o[f"call{c.seq}.uarg.x{r}"] = c.x[r]
                o[f"call{c.seq}.uarg.v{r}"] = c.q[r]
            continue
        for f, r, m in arg_masks(p):
            o[f"call{c.seq}.arg.{f}{r}"] = (c.x[r] if f == "x" else c.q[r]) & m
    if in_regs is not None:
        bad = [f"x{k}" for k in range(19, 30) if res.regs.x[k] != in_regs.x[k]]
        bad += [f"d{k}" for k in range(8, 16) if (res.regs.v[k] & ((1 << 64) - 1)) != (in_regs.v[k] & ((1 << 64) - 1))]
        o["abi.callee_saved"] = ",".join(bad) or "ok"
        o["abi.sp"] = res.regs.sp
    return o


def ret_type_width(subject):
    t = subject.proto.ret
    if t in FP_TYPES:
        return FP_TYPES[t], True
    if t in INT_TYPES:
        return INT_TYPES[t][0], False
    return 0, False


def compare(expected: dict, actual: dict, masked=frozenset(), subject=None):
    """Return a list of differences (dicts). Keys in `masked` are skipped."""
    diffs = []
    if expected.get("term") != actual.get("term"):
        return [{"kind": "termination", "key": "term", "expected": expected.get("term"),
                 "actual": actual.get("term")}]
    keys = sorted(set(expected) | set(actual), key=_key_order)
    width, is_fp = ret_type_width(subject) if subject else (0, False)
    for k in keys:
        if k in masked or k == "term":
            continue
        e, a = expected.get(k, _ABSENT), actual.get(k, _ABSENT)
        if e == a:
            continue
        kind = _kind(k)
        if kind == "return-value" and is_fp and e is not _ABSENT and a is not _ABSENT \
                and same_nan_payload_class(e, a, width):
            kind = "fp-nan-payload"
        if kind == "memory" and e is not _ABSENT and a is not _ABSENT:
            first = next(i for i in range(len(e)) if e[i] != a[i])
            diffs.append({"kind": kind, "key": k, "firstByte": first, "expected": e.hex(), "actual": a.hex()})
            continue
        if kind == "memory":
            diffs.append({"kind": "memory", "key": k,
                          "expected": e.hex() if e is not _ABSENT else "unchanged",
                          "actual": a.hex() if a is not _ABSENT else "unchanged"})
            continue
        diffs.append({"kind": kind, "key": k, "expected": _fmt(e), "actual": _fmt(a)})
    return diffs


class _Absent:
    def __repr__(self):
        return "absent"


_ABSENT = _Absent()


def _fmt(v):
    if isinstance(v, int):
        return hex(v)
    if isinstance(v, bytes):
        return v.hex()
    return v if isinstance(v, str) else repr(v)


def _kind(key: str) -> str:
    if key.startswith("ret."):
        return "return-value"
    if key.startswith("mem."):
        return "memory"
    if key == "calls.count":
        return "call-count"
    if key.endswith(".target"):
        return "call-target"
    if key.endswith(".memory"):
        return "call-memory-state"
    if ".arg." in key:
        return "call-argument"
    if ".uarg." in key:
        return "call-argument-unknown-proto"
    if key.startswith("abi."):
        return "abi-violation"
    return "other"


def _key_order(k):
    order = {"term": 0, "calls.count": 1}
    return (order.get(k, 5 if k.startswith("call") else 3 if k.startswith("ret") else 4), k)


def env_dependent(obs_a: dict, obs_b: dict) -> frozenset:
    """Observables that differ between two runs of the *original* that only
    differ in unspecified state (scratch registers, flags, upper bits)."""
    return frozenset(k for k in set(obs_a) | set(obs_b) if obs_a.get(k, _ABSENT) != obs_b.get(k, _ABSENT))


def f64(bits):
    return struct.unpack("<d", struct.pack("<Q", bits & ((1 << 64) - 1)))[0]


def describe_value(v, t):
    if t == "f64":
        d = f64(v)
        return f"{d!r}" if not math.isnan(d) else f"nan({v:#x})"
    return hex(v)


def return_only(obs: dict) -> dict:
    """Observation power of a return-value-only oracle (baseline emulation)."""
    return {k: v for k, v in obs.items() if k == "term" or k.startswith("ret.")}
