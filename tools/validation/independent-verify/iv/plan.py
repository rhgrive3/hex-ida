"""Execution plans (verifier -> AArch64 runtime) and result records.

The binary formats mirror runtime/iv_runtime.c exactly. A plan fully
determines an execution: images, stub return policy, and per-vector register
state + memory seed. Reproducing a verdict therefore only needs the plan
bytes (stored with every counterexample) and the two executables.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass, field

from . import toolchain as tc

REGS_SIZE = 784
CALLREC = struct.Struct("<II8Q128sQQ")
assert CALLREC.size == 4 + 4 + 64 + 128 + 8 + 8


@dataclass
class Regs:
    x: list = field(default_factory=lambda: [0] * 31)
    sp: int = 0
    nzcv: int = 0
    fpsr: int = 0
    v: list = field(default_factory=lambda: [0] * 32)  # 128-bit ints

    def pack(self) -> bytes:
        b = struct.pack("<31Q3Q", *[x & (2**64 - 1) for x in self.x], self.sp, self.nzcv, self.fpsr)
        b += b"".join((q & (2**128 - 1)).to_bytes(16, "little") for q in self.v)
        assert len(b) == REGS_SIZE
        return b

    @classmethod
    def unpack(cls, b: bytes) -> "Regs":
        vals = struct.unpack_from("<31Q3Q", b, 0)
        v = [int.from_bytes(b[272 + 16 * i:288 + 16 * i], "little") for i in range(32)]
        return cls(list(vals[:31]), vals[31], vals[32], vals[33], v)

    def copy(self) -> "Regs":
        return Regs(list(self.x), self.sp, self.nzcv, self.fpsr, list(self.v))


@dataclass
class Image:
    addr: int
    data: bytes
    kind: int  # 0 code, 1 data (restored per vector), 2 seeded per vector


@dataclass
class Vector:
    regs: Regs
    seed: int
    entry_override: int = 0
    tags: tuple = ()


@dataclass
class Plan:
    images: list
    ext_kinds: list  # (ret_kind, ptr_base)
    vectors: list
    entry: int = 0
    timeout_ms: int = 2000
    max_calls: int = 512
    # [(call index k, [x0..x7], [q0..q7])]: results of the k-th external call
    ret_overrides: list = field(default_factory=list)
    # Timeout budget: after this many timed-out vectors the rest are skipped
    # (status 4). 0 = run every vector.
    max_timeouts: int = 0

    def pack(self) -> bytes:
        def q(v):
            return struct.pack("<Q", v & (2**64 - 1))

        def pad(b):
            return b + b"\0" * ((-len(b)) % 8)
        out = [b"IVPLAN03", q(len(self.images)), q(len(self.ext_kinds)), q(len(self.vectors)),
               q(tc.EXT_BASE), q(tc.EXT_STRIDE), q(self.entry), q(self.timeout_ms), q(self.max_calls),
               q(self.max_timeouts)]
        for im in self.images:
            out += [q(im.addr), q(len(im.data)), q(im.kind), pad(im.data)]
        for kind, base in self.ext_kinds:
            out += [q(kind), q(base)]
        out.append(q(len(self.ret_overrides)))
        for k, xs, qs in self.ret_overrides:
            out += [q(k)] + [q(x) for x in xs] + [(v & (2**128 - 1)).to_bytes(16, "little") for v in qs]
        for v in self.vectors:
            out += [v.regs.pack(), q(v.seed), q(v.entry_override)]
        return b"".join(out)


@dataclass
class Call:
    id: int
    seq: int
    x: list
    q: list
    mem_digest: int
    x8: int


@dataclass
class Result:
    status: int  # 0 return, 1 signal, 2 timeout, 3 call limit, 4 skipped (budget), 9 harness failure
    signo: int
    fault_addr: int
    fault_pc: int
    regs: Regs | None
    calls: list
    blocks: dict  # addr -> 64 bytes
    entry_used: int = 0

    @property
    def status_name(self) -> str:
        return {0: "return", 1: "signal", 2: "timeout", 3: "call-limit", 4: "skipped",
                9: "harness-failure"}.get(
            self.status, f"status-{self.status}")


def ret_salt(seed: int) -> int:
    from .oracle_unicorn import mix
    return mix(seed, 0x5A17)


def parse_results(blob: bytes, nvec: int) -> list[Result]:
    res = []
    off = 0
    for _ in range(nvec):
        # A process can die at any byte of a frame, not only between frames.
        # Keep complete preceding observations and mark the unusable suffix
        # as infrastructure failure, never as a program signal or return.
        fixed = 16 + 32 + REGS_SIZE
        if len(blob) - off < fixed:
            break
        magic, status, signo, ncalls = struct.unpack_from("<IIII", blob, off)
        if magic != 0x31525649 or status not in (0, 1, 2, 3, 4, 9):
            break
        fault_addr, fault_pc, nblocks, entry_used = struct.unpack_from("<QQQQ", blob, off + 16)
        frame_size = fixed + ncalls * CALLREC.size + nblocks * 72
        if frame_size > len(blob) - off:
            break
        off += 48
        regs = Regs.unpack(blob[off:off + REGS_SIZE])
        off += REGS_SIZE
        calls = []
        for _c in range(ncalls):
            vals = CALLREC.unpack_from(blob, off)
            off += CALLREC.size
            qb = vals[10]
            calls.append(Call(vals[0], vals[1], list(vals[2:10]),
                              [int.from_bytes(qb[16 * i:16 * i + 16], "little") for i in range(8)],
                              vals[11], vals[12]))
        blocks = {}
        for _b in range(nblocks):
            addr = struct.unpack_from("<Q", blob, off)[0]
            blocks[addr] = blob[off + 8:off + 72]
            off += 72
        res.append(Result(status, signo, fault_addr, fault_pc, regs, calls, blocks, entry_used))
    while len(res) < nvec:
        # A runtime that died mid-plan leaves the rest without records: they
        # are harness failures, never silently dropped or counted as passes.
        res.append(Result(9, 0, 0, 0, None, [], {}))
    return res
