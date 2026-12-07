"""Static ABI-contract check of the emitted signature against ground truth.

Execution alone can be fooled by an *accidental* match: a function emitted
as `void` may still leave the right value in x0/v0 at one optimisation level
because its last computation happened to use that register. The ground-truth
prototype says which return channel is observable; if the emitted signature
cannot produce it (no return value, or the wrong register file), any match
on that channel is accidental and the subject is a mismatch.

Only channel-level facts are treated as hard defects. Width/parameter
differences are reported as information because they are legitimate when
the original never observes the dropped bits (execution decides those).
"""
from __future__ import annotations

import re

from .abi import FP_TYPES, INT_TYPES

C_SIG = re.compile(r"(?m)^\s*(?!static\b)([A-Za-z_][\w\s\*]*?)\s*\b(?P<name>\w+)\s*\((?P<args>[^)]*)\)\s*\{")
INT_W = {"int8_t": 8, "uint8_t": 8, "char": 8, "int16_t": 16, "uint16_t": 16, "int32_t": 32, "uint32_t": 32,
         "int": 32, "unsigned": 32, "int64_t": 64, "uint64_t": 64, "long": 64, "_Bool": 8, "bool": 8}
FP_W = {"float": 32, "double": 64}
VEC = ("hex_vec128_t", "float32x4_t", "uint32x4_t", "int32x4_t", "uint8x16_t", "int16x8_t", "uint64x2_t",
       "float64x2_t", "int8x16_t", "uint16x8_t", "int64x2_t")


def channel(ctype: str):
    t = " ".join(re.sub(r"\b(const|volatile|restrict)\b", "", ctype).split())
    if t == "void":
        return ("none", 0)
    if "*" in t:
        return ("x", 64)
    if t in FP_W:
        return ("v", FP_W[t])
    if t in VEC:
        return ("v", 128)
    if "__int128" in t:
        return ("x2", 128)
    if t in INT_W:
        return ("x", INT_W[t])
    from .abi import C_TYPE_MAP
    if C_TYPE_MAP.get(t) in INT_TYPES:
        return ("x", INT_TYPES[C_TYPE_MAP[t]][0])
    return ("unknown", 0)


def truth_channel(tag: str):
    if tag == "void":
        return ("none", 0)
    if tag in INT_TYPES:
        return ("x", INT_TYPES[tag][0])
    return ("v", FP_TYPES[tag])


def emitted_signature(code: str, fname: str):
    for m in C_SIG.finditer(code):
        if m.group("name") == fname:
            ret = m.group(1).strip()
            args = [a.strip() for a in m.group("args").split(",") if a.strip() and a.strip() != "void"]
            return ret, args
    return None


def check(code: str, fname: str, proto) -> dict:
    sig = emitted_signature(code, fname)
    if sig is None:
        return {"hard": ["signature-not-found"], "info": []}
    ret, args = sig
    hard, info = [], []
    want, have = truth_channel(proto.ret), channel(ret)
    if want[0] != "none":
        if have[0] == "none":
            hard.append(f"return-missing:{proto.ret}->void")
        elif have[0] not in ("unknown", want[0]) and not (want[0] == "x" and have[0] == "x2"):
            hard.append(f"return-class:{want[0]}->{have[0]}({ret})")
        elif have[0] == want[0] and have[1] < want[1]:
            info.append(f"return-narrowed:{want[1]}->{have[1]}")
    elif have[0] != "none":
        info.append(f"return-spurious:{ret}")
    # Classify emitted parameters by their declared type (register class),
    # not by the decompiler's naming convention.
    def _ptype(a):
        return re.sub(r"\b[A-Za-z_]\w*\s*$", "", a).strip() if not a.endswith("*") else a
    fp = [a for a in args if channel(_ptype(a) or a)[0] == "v"]
    gp = [a for a in args if a not in fp]
    want_gp = sum(1 for t in proto.params if t in INT_TYPES)
    want_fp = len(proto.params) - want_gp
    if len(gp) < want_gp:
        info.append(f"gp-params-fewer:{want_gp}->{len(gp)}")
    if len(gp) > want_gp:
        info.append(f"gp-params-more:{want_gp}->{len(gp)}")
    if len(fp) != want_fp:
        info.append(f"fp-params:{want_fp}->{len(fp)}")
    return {"hard": hard, "info": info, "emitted": {"ret": ret, "params": args}}
