"""AAPCS64 prototype model, observability masks and boundary-directed inputs.

Ground truth for *what is observable* comes from the subject's prototype
(the source declaration), never from the decompiler's inferred signature:
the recompiled function is called with the full architectural register
state, so a wrong inferred signature shows up as a behavioural difference.
"""
from __future__ import annotations

import random
import re
import struct
from dataclasses import dataclass, field

from . import toolchain as tc
from .plan import Regs

M64 = (1 << 64) - 1
INT_TYPES = {
    "i8": (8, True), "u8": (8, False), "i16": (16, True), "u16": (16, False),
    "i32": (32, True), "u32": (32, False), "i64": (64, True), "u64": (64, False),
    "bool": (8, False), "ptr": (64, False),
}
FP_TYPES = {"f32": 32, "f64": 64, "v128": 128}

C_TYPE_MAP = {
    "void": "void", "_Bool": "bool", "bool": "bool",
    "char": "i8", "signed char": "i8", "unsigned char": "u8", "int8_t": "i8", "uint8_t": "u8",
    "short": "i16", "unsigned short": "u16", "int16_t": "i16", "uint16_t": "u16",
    "int": "i32", "signed": "i32", "unsigned": "u32", "unsigned int": "u32", "int32_t": "i32",
    "uint32_t": "u32", "long": "i64", "unsigned long": "u64", "long long": "i64",
    "unsigned long long": "u64", "int64_t": "i64", "uint64_t": "u64", "size_t": "u64",
    "intptr_t": "i64", "uintptr_t": "u64", "ptrdiff_t": "i64",
    "float": "f32", "double": "f64",
    "float32x4_t": "v128", "uint32x4_t": "v128", "int32x4_t": "v128", "uint8x16_t": "v128",
    "int16x8_t": "v128", "uint64x2_t": "v128", "float64x2_t": "v128", "int8x16_t": "v128",
    "uint16x8_t": "v128", "int64x2_t": "v128",
}


def c_type(text: str) -> str:
    t = re.sub(r"\b(const|volatile|restrict|static|extern|register)\b", "", text)
    t = " ".join(t.split())
    if "*" in t or "[" in t:
        return "ptr"
    if t not in C_TYPE_MAP:
        raise ValueError(f"unsupported prototype type: {text!r}")
    return C_TYPE_MAP[t]


@dataclass
class Proto:
    ret: str
    params: list  # list of type tags
    name: str = ""
    variadic: bool = False

    def gp_params(self):
        return [i for i, t in enumerate(self.params) if t in INT_TYPES][:8]

    def assign(self):
        """Register assignment: list of (param index, 'x'|'v', regno)."""
        out, ngr, nvr = [], 0, 0
        for i, t in enumerate(self.params):
            if t in INT_TYPES:
                if ngr >= 8:
                    raise ValueError("stack-passed arguments are out of scope")
                out.append((i, "x", ngr))
                ngr += 1
            else:
                if nvr >= 8:
                    raise ValueError("stack-passed arguments are out of scope")
                out.append((i, "v", nvr))
                nvr += 1
        return out

    def to_json(self):
        return {"ret": self.ret, "params": self.params, "name": self.name}

    @classmethod
    def from_json(cls, d):
        return cls(d["ret"], list(d["params"]), d.get("name", ""))


PROTO_RE = re.compile(r"^\s*(?P<ret>[\w\s\*]+?)\s*\b(?P<name>\w+)\s*\((?P<args>[^)]*)\)")


def parse_proto(decl: str) -> Proto:
    m = PROTO_RE.match(re.sub(r"\bextern\b", " ", decl))
    if not m:
        raise ValueError(f"cannot parse prototype: {decl!r}")
    args = m.group("args").strip()
    params = []
    if args and args != "void":
        for a in args.split(","):
            a = a.strip()
            if a == "...":
                raise ValueError("variadic prototypes are out of scope")
            # Drop a trailing parameter name if present.
            mm = re.match(r"^(.*?)(\b[A-Za-z_]\w*)?\s*$", a)
            ty = a
            if mm and mm.group(2) and mm.group(1).strip() and mm.group(2) not in C_TYPE_MAP \
                    and mm.group(1).strip() not in ("unsigned", "signed", "long", "short"):
                ty = mm.group(1)
            params.append(c_type(ty))
    return Proto(c_type(m.group("ret")), params, m.group("name"))


# ---------------------------------------------------------------- observation

def ret_mask(proto: Proto):
    """(register file, regno, bit mask) of the observable return value."""
    t = proto.ret
    if t == "void":
        return []
    if t in INT_TYPES:
        bits = INT_TYPES[t][0]
        return [("x", 0, (1 << bits) - 1)]
    bits = FP_TYPES[t]
    return [("v", 0, (1 << bits) - 1)]


def arg_masks(proto: Proto):
    """Observable argument registers of a call to a callee with `proto`."""
    out = []
    for i, f, r in proto.assign():
        t = proto.params[i]
        bits = INT_TYPES[t][0] if f == "x" else FP_TYPES[t]
        out.append((f, r, (1 << bits) - 1))
    return out


# ---------------------------------------------------------------- input pools

def _int_pool(bits: int):
    m = (1 << bits) - 1
    smin = 1 << (bits - 1)
    base = [0, 1, 2, 3, m, m - 1, smin, smin - 1, smin + 1, 0x7F, 0x80, 0xFF, 0x100,
            0x7FFF, 0x8000, 0xFFFF, 0x10000, 0x7FFFFFFF, 0x80000000, 0xFFFFFFFF, 0x100000000,
            7, 8, 15, 16, 31, 32, 33, 63, 64, 65, 127, 255, 0x5555555555555555, 0xAAAAAAAAAAAAAAAA,
            0x0123456789ABCDEF, 0x8000000000000001]
    return sorted({v & m for v in base})


F64_SPECIAL = [0x0000000000000000, 0x8000000000000000, 0x3FF0000000000000, 0xBFF0000000000000,
               0x3FE0000000000000, 0x3FF8000000000000, 0x4004000000000000, 0xC004000000000000,
               0x7FF0000000000000, 0xFFF0000000000000, 0x7FF8000000000000, 0x7FF8000000000123,
               0xFFF8000000000000, 0x7FF0000000000001, 0x0000000000000001, 0x000FFFFFFFFFFFFF,
               0x0010000000000000, 0x7FEFFFFFFFFFFFFF, 0x41E0000000000000, 0x41DFFFFFFFE00000,
               0xC1E0000000200000, 0x41F0000000000000, 0x4340000000000001, 0x43E0000000000000,
               0xC3E0000000000000, 0x43F0000000000000, 0x3FB999999999999A, 0x4000000000000000]
F32_SPECIAL = [0x00000000, 0x80000000, 0x3F800000, 0xBF800000, 0x3F000000, 0x3FC00000, 0x40200000,
               0x7F800000, 0xFF800000, 0x7FC00000, 0x7FC00123, 0xFFC00000, 0x7F800001, 0x00000001,
               0x007FFFFF, 0x00800000, 0x7F7FFFFF, 0x4F000000, 0x4EFFFFFF, 0xCF000000, 0x4F800000,
               0x5F000000, 0xDF000000, 0x5F800000, 0x3DCCCCCD, 0x40000000]


def _rand_f64(rng):
    return struct.unpack("<Q", struct.pack("<d", rng.choice([1, -1]) * rng.random() * 10 ** rng.randint(-3, 6)))[0]


def _rand_f32(rng):
    return struct.unpack("<I", struct.pack("<f", rng.choice([1, -1]) * rng.random() * 10 ** rng.randint(-3, 4)))[0]


@dataclass
class InputConfig:
    count: int = 64
    seed: int = 1
    upper_garbage: bool = True  # AAPCS64 (Linux): narrow-argument upper bits unspecified
    null_pointers: bool = False
    aliasing: bool = True
    dictionary: tuple = ()  # constants harvested from the subject (comparison immediates etc.)
    pointer_alignment: int = 1  # source-backed corpus requires naturally aligned typed pointers


def poison_regs(rng) -> Regs:
    r = Regs()
    r.x = [rng.getrandbits(64) for _ in range(31)]
    r.v = [rng.getrandbits(128) for _ in range(32)]
    r.nzcv = rng.getrandbits(4) << 28
    r.fpsr = 0
    return r


@dataclass
class ArgValues:
    values: list
    tags: list = field(default_factory=list)


def param_values(proto: Proto, cfg: InputConfig, rng: random.Random, index: int) -> ArgValues:
    vals, tags = [], []
    ptr_values = []
    corner = index < 24  # first vectors walk the boundary pools deterministically
    for i, t in enumerate(proto.params):
        if t == "ptr":
            choice = rng.random()
            if cfg.aliasing and ptr_values and choice < 0.25:
                v = ptr_values[0] + rng.choice([0, 0, 1, 4, 8, -8])
                tags.append("alias")
            elif cfg.null_pointers and choice > 0.97:
                v = 0
                tags.append("null")
            else:
                v = tc.ARENA_PTR + rng.choice([0, 0, 0, 8, 16, 64, -64, 1, 3])
            if cfg.pointer_alignment > 1:
                v -= v % cfg.pointer_alignment
            if v % 8:
                tags.append("misaligned")
            ptr_values.append(v)
            vals.append(v & M64)
        elif t in INT_TYPES:
            bits, signed = INT_TYPES[t]
            pool = _int_pool(bits) if t != "bool" else [0, 1]
            dic = cfg.dictionary
            if corner:
                v = pool[(index * (i + 3) + i) % len(pool)]
            elif dic and 24 <= index < 24 + 2 * len(dic):
                # Deterministic walk over harvested constants (switch labels,
                # comparison immediates, masks) and their neighbours.
                v = dic[(index - 24 + i * 7) % len(dic)]
            elif dic and rng.random() < 0.3:
                v = rng.choice(dic)
            elif rng.random() < 0.6:
                v = rng.choice(pool)
            else:
                v = rng.getrandbits(bits)
            # Dictionary literals must not leak outside the ABI value width.
            v &= (1 << bits) - 1
            if t == 'bool':
                v &= 1
            if bits < 64 and cfg.upper_garbage and rng.random() < 0.7:
                v |= rng.getrandbits(64 - bits) << bits
                tags.append("upper-garbage")
            vals.append(v & M64)
        elif t == "f64":
            v = F64_SPECIAL[(index * (i + 5) + i) % len(F64_SPECIAL)] if corner or rng.random() < 0.5 \
                else _rand_f64(rng)
            vals.append(v | (rng.getrandbits(64) << 64) if cfg.upper_garbage else v)  # upper lane is garbage per AAPCS64
        elif t == "f32":
            v = F32_SPECIAL[(index * (i + 5) + i) % len(F32_SPECIAL)] if corner or rng.random() < 0.5 \
                else _rand_f32(rng)
            vals.append(v | (rng.getrandbits(96) << 32) if cfg.upper_garbage else v)
        elif t == "v128":
            lanes = [rng.choice(F32_SPECIAL + [rng.getrandbits(32)]) for _ in range(4)]
            vals.append(sum(l << (32 * k) for k, l in enumerate(lanes)))
        else:
            raise ValueError(t)
    return ArgValues(vals, tags)


def build_regs(proto: Proto, args: ArgValues, poison: Regs, vary_upper=False, apple_extend=False) -> Regs:
    r = poison.copy()
    for (i, f, reg) in proto.assign():
        t = proto.params[i]
        width = INT_TYPES[t][0] if f == "x" else FP_TYPES[t]
        if apple_extend and f == "x":
            width = max(32, width)
        mask = (1 << width) - 1
        val = args.values[i]
        if vary_upper:
            old = r.x[reg] if f == "x" else r.v[reg]
            val = (val & mask) | (old & ~mask)
        if f == "x":
            r.x[reg] = val
        else:
            r.v[reg] = val
    return r
