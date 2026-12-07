"""Second concrete oracle for the ORIGINAL machine code (Unicorn engine).

QEMU user mode is the primary oracle. Every original execution is replayed
here with a byte-identical plan (images, arena seed, stub policy); vectors on
which the two engines disagree are excluded as `oracle-conflict` instead of
being blamed on the decompiler. Unicorn shares QEMU's ancestry, so the
independent third oracle for integer code is the SMT lifter (smt/).
"""
from __future__ import annotations

from . import toolchain as tc
from .plan import Call, Regs, Result

M64 = (1 << 64) - 1
RET_MAGIC = 0x7FFF0000
STACK_TOP = 0x7FF00000
STACK_SIZE = 0x100000


def mix(a, b):
    x = ((a * 0x9E3779B97F4A7C15) & M64) ^ ((b + 0x632BE59BD9B4E019) & M64)
    x ^= x >> 31
    x = (x * 0xBF58476D1CE4E5B9) & M64
    x ^= x >> 29
    return x


def xorshift(s):
    s ^= (s << 13) & M64
    s ^= s >> 7
    s ^= (s << 17) & M64
    return s & M64


def stub_results(sid, k, ext_kind, vec_seed, overrides=()):
    """Mirror of iv_ext_record (runtime/iv_runtime.c): x0-x7, q0-q7 after
    the k-th external call (to stub `sid`) in a vector with seed vec_seed."""
    import struct
    seed = mix(sid + 1, k + 1) ^ mix(vec_seed, 0x5A17)
    rx = [mix(seed, 100 + r) for r in range(8)]
    kind, base = ext_kind
    if kind == 1:
        rx[0] = (base + (rx[0] & 0x3C0)) & M64
    qs = [mix(seed, 200 + r) | (mix(seed, 300 + r) << 64) for r in range(8)]
    if kind in (2, 3):
        v = rx[1] % 2001
        if kind == 2:
            qs[0] = struct.unpack("<Q", struct.pack("<d", v / 8.0 - 125.0))[0]
        else:
            qs[0] = struct.unpack("<I", struct.pack("<f", v / 8.0 - 125.0))[0]
    for ok, oxs, oqs in overrides:
        if ok == k:
            rx, qs = list(oxs), list(oqs)
    return rx, qs


def seeded_bytes(seed, index, size):
    s = mix(seed, index + 1) | 1
    out = bytearray()
    for _k in range(0, size, 8):
        s = xorshift(s)
        out += s.to_bytes(8, "little")
    return bytes(out[:size])


def available() -> bool:
    try:
        import unicorn  # noqa: F401
        return True
    except Exception:  # noqa: BLE001
        return False


def run_plan(plan, insn_limit=20_000_000):
    from unicorn import Uc, UcError, UC_ARCH_ARM64, UC_MODE_ARM, UC_HOOK_CODE
    from unicorn import arm64_const as A

    results = []
    xregs = [getattr(A, f"UC_ARM64_REG_X{i}") for i in range(29)] + [A.UC_ARM64_REG_X29, A.UC_ARM64_REG_X30]
    qregs = [getattr(A, f"UC_ARM64_REG_Q{i}") for i in range(32)]
    for vec in plan.vectors:
        uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
        # Enable FP/SIMD (CPACR_EL1.FPEN) – unicorn starts with it disabled on some builds.
        try:
            uc.reg_write(A.UC_ARM64_REG_CPACR_EL1, 0x300000)
        except Exception:  # noqa: BLE001
            pass
        pages = set()
        for im in plan.images:
            lo, hi = im.addr & ~0xFFF, (im.addr + len(im.data) + 0xFFF) & ~0xFFF
            for pg in range(lo, hi, 0x1000):
                pages.add(pg)
        nstub = len(plan.ext_kinds)
        if nstub:
            lo, hi = tc.EXT_BASE & ~0xFFF, (tc.EXT_BASE + nstub * tc.EXT_STRIDE + 0xFFF) & ~0xFFF
            pages.update(range(lo, hi, 0x1000))
        for pg in sorted(pages):
            uc.mem_map(pg, 0x1000)
        uc.mem_map(STACK_TOP - STACK_SIZE, STACK_SIZE)
        uc.mem_map(RET_MAGIC, 0x1000)
        initial = []
        for idx, im in enumerate(plan.images):
            data = seeded_bytes(vec.seed, idx, len(im.data)) if im.kind == 2 else im.data
            uc.mem_write(im.addr, data)
            initial.append(data)
        if nstub:
            uc.mem_write(tc.EXT_BASE, b"\x1f\x20\x03\xd5" * (nstub * tc.EXT_STRIDE // 4))  # nops
        r = vec.regs
        for i in range(29):
            uc.reg_write(xregs[i], r.x[i])
        uc.reg_write(A.UC_ARM64_REG_X29, r.x[29])
        uc.reg_write(A.UC_ARM64_REG_X30, RET_MAGIC)
        for i in range(32):
            uc.reg_write(qregs[i], r.v[i])
        uc.reg_write(A.UC_ARM64_REG_NZCV, r.nzcv)
        uc.reg_write(A.UC_ARM64_REG_FPSR, r.fpsr)
        uc.reg_write(A.UC_ARM64_REG_FPCR, 0)
        uc.reg_write(A.UC_ARM64_REG_SP, STACK_TOP - 0x1000)
        calls = []
        state = {"status": 0, "signo": 0, "count": 0}

        def mem_digest():
            h = 0xCBF29CE484222325
            for im in plan.images:
                if im.kind == 0:
                    continue
                for b in uc.mem_read(im.addr, len(im.data)):
                    h ^= b
                    h = (h * 0x100000001B3) & M64
            return h

        def hook(uc_, addr, size, _user):
            if nstub and tc.EXT_BASE <= addr < tc.EXT_BASE + nstub * tc.EXT_STRIDE:
                sid = (addr - tc.EXT_BASE) // tc.EXT_STRIDE
                if len(calls) >= plan.max_calls:
                    state["status"] = 3
                    uc_.emu_stop()
                    return
                x = [uc_.reg_read(xregs[i]) for i in range(8)]
                q = [uc_.reg_read(qregs[i]) for i in range(8)]
                calls.append(Call(sid, len(calls), x, q, mem_digest(), uc_.reg_read(A.UC_ARM64_REG_X8)))
                rx, qs = stub_results(sid, len(calls) - 1, plan.ext_kinds[sid], vec.seed, plan.ret_overrides)
                for k in range(8):
                    uc_.reg_write(xregs[k], rx[k])
                for k in range(8):
                    uc_.reg_write(qregs[k], qs[k])
                for reg, val in zip(range(9, 16), range(0xC109, 0xC110)):
                    uc_.reg_write(xregs[reg], val)
                uc_.reg_write(xregs[16], sid)
                uc_.reg_write(xregs[17], 0xC111)
                for k in range(16, 32):
                    uc_.reg_write(qregs[k], 0)
                uc_.reg_write(A.UC_ARM64_REG_NZCV, 0)
                uc_.reg_write(A.UC_ARM64_REG_FPSR, 0)
                uc_.reg_write(A.UC_ARM64_REG_PC, uc_.reg_read(A.UC_ARM64_REG_X30))

        if nstub:
            uc.hook_add(UC_HOOK_CODE, hook, begin=tc.EXT_BASE, end=tc.EXT_BASE + nstub * tc.EXT_STRIDE - 1)
        entry = vec.entry_override or plan.entry
        try:
            uc.emu_start(entry, RET_MAGIC, count=insn_limit)
        except UcError as e:
            state["status"] = 1
            msg = str(e)
            state["signo"] = 4 if "INSN_INVALID" in msg or "EXCEPTION" in msg else 11
        if state["status"] == 0 and uc.reg_read(A.UC_ARM64_REG_PC) != RET_MAGIC:
            state["status"] = 2
        out = Regs()
        out.x = [uc.reg_read(xregs[i]) for i in range(31)]
        out.v = [uc.reg_read(qregs[i]) for i in range(32)]
        out.sp = (uc.reg_read(A.UC_ARM64_REG_SP) - (STACK_TOP - 0x1000)) & M64
        blocks = {}
        for idx, im in enumerate(plan.images):
            if im.kind == 0:
                continue
            now = bytes(uc.mem_read(im.addr, len(im.data)))
            for k in range(0, len(now), 64):
                if now[k:k + 64] != initial[idx][k:k + 64]:
                    blocks[im.addr + k] = now[k:k + 64].ljust(64, b"\0")
        results.append(Result(state["status"], state["signo"], 0, 0, out, calls, blocks))
    return results
