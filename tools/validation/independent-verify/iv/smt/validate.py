"""Differential validation of the Z3 AArch64 lifter against Unicorn.

For every encoding class, random instruction words of that class are
executed once from a random architectural state in both Unicorn and the
lifter (with concrete inputs). All GP registers, SP, NZCV, all 32 vector
registers, the PC and every byte of the memory window are compared.

A class is `validated` only with zero disagreements over at least
`min_valid` executed samples; the equivalence checker refuses to report a
proof that used any class not in the validated set.
"""
from __future__ import annotations

import json
import random
import zlib

import z3

from . import symex
from .a64 import Unsupported

CLASSES = {
    "ADDSUB_IMM": [(0x1F800000, 0x11000000)],
    "LOGIC_IMM": [(0x1F800000, 0x12000000)],
    "MOVW": [(0x1F800000, 0x12800000)],
    "BITFIELD": [(0x1F800000, 0x13000000)],
    "EXTR": [(0x1FA00000, 0x13800000)],
    "LOGIC_REG": [(0x1F000000, 0x0A000000)],
    "ADDSUB_REG": [(0x1F200000, 0x0B000000)],
    "ADDSUB_EXT": [(0x1F200000, 0x0B200000)],
    "ADC": [(0x1FE0FC00, 0x1A000000)],
    "CCMP": [(0x3FE00410, 0x3A400000)],
    "CSEL": [(0x1FE00800, 0x1A800000)],
    "DP2": [(0x7FE0FC00, 0x1AC00000 | (k << 10)) for k in (2, 3, 8, 9, 10, 11)],
    "DP1": [(0x7FFFFC00, 0x5AC00000 | (k << 10)) for k in range(6)],
    "DP3": [(0x7FE00000, 0x1B000000),
            (0xFFE00000, 0x9B200000), (0xFFE00000, 0x9BA00000),
            (0xFFE0FC00, 0x9B407C00), (0xFFE0FC00, 0x9BC07C00)],
    "ADR": [(0x1F000000, 0x10000000)],
    "BCOND": [(0xFF000010, 0x54000000)],
    "CBZ": [(0x7E000000, 0x34000000)],
    "TBZ": [(0x7E000000, 0x36000000)],
    "B": [(0xFC000000, 0x14000000)],
    "BL": [(0xFC000000, 0x94000000)],
    "LDST_UIMM": [(0x3B000000, 0x39000000)],
    "LDST_UIMM_V": [(0x3F000000, 0x3D000000)],
    "LDST_IMM9": [(0x3F200000, 0x38000000)],
    "LDST_IMM9_V": [(0x3F200000, 0x3C000000)],
    "LDST_REG": [(0x3F200C00, 0x38200800)],
    "LDST_REG_V": [(0x3F200C00, 0x3C200800)],
    "LDSTP": [(0x3E000000, 0x28000000)],
    "LDSTP_V": [(0x3E000000, 0x2C000000)],
    "LDR_LIT": [(0xFF000000, v) for v in (0x18000000, 0x58000000, 0x98000000, 0x1C000000, 0x5C000000, 0x9C000000)],
    "LDAR": [(0x3FFFFC00, 0x08DFFC00)],
    "STLR": [(0x3FFFFC00, 0x089FFC00)],
    "FMOV_GP": [(0xFFFFFC00, 0x1E260000), (0xFFFFFC00, 0x1E270000), (0xFFFFFC00, 0x9E660000),
                (0xFFFFFC00, 0x9E670000)],
    "CVTF": [(0x7FBEFC00, 0x1E220000)],
    "FCVT_INT": [(0x7FA6FC00, 0x1E200000)],
    "FP_DP2": [(0xFFA0FC00, 0x1E200800 | (k << 12)) for k in (0, 1, 2, 3, 4, 5, 8)],
    "FP_DP1": [(0xFFBFFC00, 0x1E204000 | (k << 15)) for k in (0, 1, 2, 3)] +
              [(0xFFFFFC00, 0x1E22C000), (0xFFFFFC00, 0x1E624000)],
    "FCMP": [(0xFFA0FC07, 0x1E202000)],
    "FCSEL": [(0xFFA00C00, 0x1E200C00)],
    "FCCMP": [(0xFFA00C00, 0x1E200400)],
    "FMOV_IMM": [(0xFFA01FE0, 0x1E201000)],
    # Control transfer through a register (target is concrete in every sample).
    "BR": [(0xFFFFFC1F, 0xD61F0000), (0xFFFFFC1F, 0xD63F0000), (0xFFFFFC1F, 0xD65F0000)],
    # Only architectural NOP is modelled; feature-dependent hints are refused.
    "HINT": [(0xFFFFFFFF, 0xD503201F)],
    "BARRIER": [(0xFFFFF0FF, 0xD50330BF), (0xFFFFF0FF, 0xD503309F), (0xFFFFF0FF, 0xD50330DF)],
    "CLREX": [(0xFFFFF0FF, 0xD503305F)],
    "LDAXR": [(0x3FFF7C00, 0x085F7C00)],
    "STXR": [(0x3FE07C00, 0x08007C00)],
    "PRFM": [(0xFFC00000, 0xF9800000), (0xFF000000, 0xD8000000),
             (0xFFE00C00, 0xF8A00800), (0xFFE00C00, 0xF8800000)],
    "FMADD": [(0xFF800000, 0x1F000000)],
    "SIMD_INT3": [(0x9F20FC00, 0x0E200400 | (k << 11))
                  for k in (0b10000, 0b00001, 0b00101, 0b10011, 0b10010, 0b10001, 0b00110, 0b00111, 0b00011)],
    "SIMD_FP3": [(0x9F20FC00, 0x0E20D400), (0x9F20FC00, 0x0E20DC00)],
    "SIMD_SHIFT": [(0x9F80FC00, 0x0F000400), (0x9F80FC00, 0x0F005400)],
    "SIMD_MODIMM": [(0x9FF80400, 0x0F000400)],
    "SIMD_COPY": [(0x9FE08400, 0x0E000400)],
    "SIMD_EXT": [(0xBFE08400, 0x2E000000)],
}

CODE = 0x10000000
WIN = 0x20000000
WIN_SIZE = 0x4000
SPWIN = symex.SP0 - 0x2000
SPWIN_SIZE = 0x4000

FP_SPECIAL = [0x0, 0x8000000000000000, 0x3FF0000000000000, 0x7FF0000000000000, 0xFFF0000000000000,
              0x7FF8000000000000, 0x7FF0000000000001, 0x7FF4000000000123, 0x0000000000000001, 0x41E0000000000000,
              0xC1E0000000200000, 0x43E0000000000000, 0x4340000000000001, 0x3FE0000000000000, 0xBFF8000000000000,
              0x7FC00000, 0x7F800001, 0x3F800000, 0xBF000000, 0x4F000000, 0xCF000000, 0x7F800000, 0x00000001,
              0x5F000000, 0x40400000]


def _local_branch(w, rng):
    """Keep most PC-relative branch targets inside the mapped code page so the
    reference executes taken branches instead of faulting on the fetch."""
    if rng.random() < 0.15:
        return w
    off = rng.randrange(-0, 0x3F0)
    if (w & 0x7C000000) == 0x14000000:  # B / BL
        return (w & 0xFC000000) | off
    if (w & 0xFF000010) == 0x54000000 or (w & 0x7E000000) == 0x34000000:  # B.cond / CBZ
        return (w & ~(0x7FFFF << 5)) | (off << 5)
    if (w & 0x7E000000) == 0x36000000:  # TBZ
        return (w & ~(0x3FFF << 5)) | (off << 5)
    return w


def _rand_state(rng, w):
    xs = [rng.choice([rng.getrandbits(64), rng.getrandbits(8), (1 << 63) | rng.getrandbits(4), 0,
                      0xFFFFFFFF, 0x7FFFFFFF, 0x80000000, (1 << 64) - 1]) for _ in range(31)]
    # Memory classes: point every base register into the window, keep indices small.
    if (w & 0x0A000000) == 0x08000000:
        rn, rm = (w >> 5) & 31, (w >> 16) & 31
        for r in range(31):
            if rng.random() < 0.5:
                xs[r] = WIN + 0x1000 + rng.randrange(0, 0x1000, 1 if rng.random() < 0.2 else 8)
        if rn != 31:
            xs[rn] = WIN + 0x1000 + rng.randrange(0, 0x1000, 8 if rng.random() < 0.8 else 1)
        if rm != 31:
            xs[rm] = rng.choice([rng.randrange(0, 0x40), (1 << 64) - rng.randrange(1, 0x40),
                                 0xFFFFFFF0 + rng.randrange(0, 16), rng.randrange(0, 0x100)])
    if (w & 0xFF9FFC1F) == 0xD61F0000:  # BR/BLR/RET: concrete in-page target
        rn = (w >> 5) & 31
        if rn != 31:
            xs[rn] = CODE + 4 * rng.randrange(1, 0x400)
    vs = []
    for _ in range(32):
        lo = rng.choice(FP_SPECIAL + [rng.getrandbits(64), rng.getrandbits(32)])
        vs.append(lo | (rng.getrandbits(64) << 64))
    nzcv = rng.getrandbits(4) << 28
    return xs, vs, nzcv


def run_unicorn(w, xs, vs, nzcv, mem, spmem, codebytes, exclusive=False):
    from unicorn import Uc, UcError, UC_ARCH_ARM64, UC_MODE_ARM
    from unicorn import arm64_const as A
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    try:
        uc.reg_write(A.UC_ARM64_REG_CPACR_EL1, 0x300000)
    except Exception:  # noqa: BLE001
        pass
    uc.mem_map(CODE, 0x1000)
    uc.mem_map(WIN, WIN_SIZE)
    uc.mem_map(SPWIN, SPWIN_SIZE)
    uc.mem_write(CODE, w.to_bytes(4, "little") + codebytes[4:])
    uc.mem_write(WIN, mem)
    uc.mem_write(SPWIN, spmem)
    xr = [getattr(A, f"UC_ARM64_REG_X{i}") for i in range(29)] + [A.UC_ARM64_REG_X29, A.UC_ARM64_REG_X30]
    qr = [getattr(A, f"UC_ARM64_REG_Q{i}") for i in range(32)]
    for i in range(31):
        uc.reg_write(xr[i], xs[i])
    for i in range(32):
        uc.reg_write(qr[i], vs[i])
    uc.reg_write(A.UC_ARM64_REG_SP, symex.SP0)
    uc.reg_write(A.UC_ARM64_REG_NZCV, nzcv)
    try:
        if exclusive:
            # LDXR into ZR, then STXR without resetting the emulator monitor.
            prep = (w & 0xC00003E0) | 0x085F7C1F
            uc.mem_write(CODE + 0xff8, prep.to_bytes(4, 'little') + w.to_bytes(4, 'little'))
            uc.emu_start(CODE + 0xff8, CODE + 0x1000, count=2)
        else:
            uc.emu_start(CODE, CODE + 0x1000, count=1)
    except UcError as e:
        return None, str(e)
    out = {
        "x": [uc.reg_read(xr[i]) for i in range(31)],
        "sp": uc.reg_read(A.UC_ARM64_REG_SP),
        "nzcv": uc.reg_read(A.UC_ARM64_REG_NZCV) & 0xF0000000,
        "v": [uc.reg_read(qr[i]) for i in range(32)],
        "pc": uc.reg_read(A.UC_ARM64_REG_PC) - (0xffc if exclusive else 0),
        "mem": bytes(uc.mem_read(WIN, WIN_SIZE)),
        "spmem": bytes(uc.mem_read(SPWIN, SPWIN_SIZE)),
    }
    return out, None


class _LazyStack(dict):
    """Concrete stack window materialised on first access (keeps samples cheap)."""

    def __init__(self, base, data):
        super().__init__()
        self.base, self.data, self.initial = base, data, {}

    def get(self, a, default=None):
        if a in self:
            return self[a]
        if self.base <= a < self.base + len(self.data):
            v = z3.BitVecVal(self.data[a - self.base], 8)
            self.initial[a] = v
            self[a] = v
            return v
        return default


def run_lifter(w, xs, vs, nzcv, mem, spmem, codebytes, exclusive=False):
    prog = symex.Program("validate", {CODE: w}, [(WIN, mem), (CODE, codebytes)], 0, 0, 32, CODE)
    ex = symex.Executor(prog, "val")
    st = symex.State([z3.BitVecVal(v, 64) for v in xs], [z3.BitVecVal(v, 128) for v in vs], symex.SP0,
                     z3.BoolVal(bool(nzcv >> 31 & 1)), z3.BoolVal(bool(nzcv >> 30 & 1)),
                     z3.BoolVal(bool(nzcv >> 29 & 1)), z3.BoolVal(bool(nzcv >> 28 & 1)),
                     z3.Array("val_heap", z3.BitVecSort(64), z3.BitVecSort(8)),
                     _LazyStack(SPWIN, spmem), CODE)
    if exclusive:
        st.excl = (ex.gx(st, (w >> 5) & 31, 64, sp=True), 1 << (w >> 30))
    symex.exec_insn(ex, st, w)

    def val(e):
        e = z3.simplify(e)
        if z3.is_bv_value(e):
            return e.as_long()
        if z3.is_true(e):
            return True
        if z3.is_false(e):
            return False
        raise AssertionError(f"non-concrete lifter result: {e}")
    flags = (val(st.n) << 31) | (val(st.z) << 30) | (val(st.c) << 29) | (val(st.vf) << 28)
    newmem = bytearray(mem)
    written = []
    # Collect heap writes from the store chain.
    h = st.heap
    while z3.is_store(h):
        a, b = val(h.arg(1)), val(h.arg(2))
        written.append((a, b))
        h = h.arg(0)
    for a, b in reversed(written):
        if not (WIN <= a < WIN + WIN_SIZE):
            raise AssertionError(f"store outside window {a:#x}")
        newmem[a - WIN] = b
    newsp = bytearray(spmem)
    for a, b in st.stack.items():
        if SPWIN <= a < SPWIN + SPWIN_SIZE and b is not getattr(st.stack, "initial", {}).get(a):
            newsp[a - SPWIN] = val(b)
    return {
        "x": [val(st.x[i]) for i in range(31)], "sp": st.sp, "nzcv": flags,
        "v": [val(st.v[i]) for i in range(32)], "pc": st.pc, "mem": bytes(newmem), "spmem": bytes(newsp), "classes": sorted(st.classes),
    }


def validate_class(name, samples=200, seed=1, min_valid=40):
    rng = random.Random(seed * 7919 + zlib.crc32(name.encode('utf-8')))
    stats = {"class": name, "valid": 0, "mismatch": 0, "unicornRejected": 0, "lifterUnsupported": 0,
             "lifterAcceptsInvalid": 0, "lifterFailures": 0, "lifterLimitations": 0, "examples": []}
    pats = CLASSES[name]
    covered = set()
    attempts = 0
    monitor_states = set()
    required_monitor = {False, True} if name == 'STXR' else set()
    while (stats["valid"] + stats["mismatch"] < samples or covered != set(pats) or
           monitor_states != required_monitor) and attempts < samples * 12:
        attempts += 1
        pending = [pat for pat in pats if pat not in covered]
        mask, value = rng.choice(pending or pats)
        w = value | (rng.getrandbits(32) & ~mask & 0xFFFFFFFF)
        w = _local_branch(w, rng)
        if name == "LDR_LIT":
            # Place all 4/8/16-byte literal operands inside the mapped page.
            w = (w & ~(0x7FFFF << 5)) | (rng.randrange(4, 0x3FD) << 5)
        xs, vs, nzcv = _rand_state(rng, w)
        mem = rng.randbytes(WIN_SIZE)
        spmem = rng.randbytes(SPWIN_SIZE)
        codebytes = w.to_bytes(4, "little") + rng.randbytes(0x1000 - 4)
        exclusive = name == 'STXR' and (True not in monitor_states or
                                            (False in monitor_states and rng.random() < 0.5))
        u, err = run_unicorn(w, xs, vs, nzcv, mem, spmem, codebytes, exclusive=exclusive)
        try:
            lf = run_lifter(w, xs, vs, nzcv, mem, spmem, codebytes, exclusive=exclusive)
        except Unsupported:
            stats["lifterUnsupported"] += 1
            continue
        except z3.Z3Exception as e:
            stats["lifterFailures"] += 1
            stats["examples"].append({"word": f"{w:#010x}", "lifterCrash": str(e)[:200]})
            continue
        except AssertionError as e:
            if u is None:
                stats["unicornRejected"] += 1
                stats["lifterRejectedLimitations"] = stats.get("lifterRejectedLimitations", 0) + 1
                continue
            stats["lifterLimitations"] += 1
            stats["examples"].append({"word": f"{w:#010x}", "lifterError": str(e)[:200]})
            continue
        if name not in lf["classes"]:
            # A sampling stencil can overlap another supported decoder group.
            # Its agreement is not validation of the requested group.
            stats["otherClass"] = stats.get("otherClass", 0) + 1
            continue
        if u is None:
            if "UNMAPPED" not in (err or "") and "PROT" not in (err or ""):
                stats["lifterAcceptsInvalid"] += 1
                if len(stats["examples"]) < 3:
                    stats["examples"].append({"word": f"{w:#010x}", "acceptsInvalid": True})
            else:
                stats["unicornRejected"] += 1
            continue
        diffs = []
        for i in range(31):
            if u["x"][i] != lf["x"][i]:
                diffs.append(f"x{i}: uc={u['x'][i]:#x} lf={lf['x'][i]:#x}")
        for i in range(32):
            if u["v"][i] != lf["v"][i]:
                diffs.append(f"v{i}: uc={u['v'][i]:#x} lf={lf['v'][i]:#x}")
        for k in ("sp", "nzcv", "pc"):
            if u[k] != lf[k]:
                diffs.append(f"{k}: uc={u[k]:#x} lf={lf[k]:#x}")
        if u["mem"] != lf["mem"]:
            i = next(i for i in range(WIN_SIZE) if u["mem"][i] != lf["mem"][i])
            diffs.append(f"mem@{WIN + i:#x}: uc={u['mem'][i]:#x} lf={lf['mem'][i]:#x}")
        if u["spmem"] != lf["spmem"]:
            i = next(i for i in range(SPWIN_SIZE) if u["spmem"][i] != lf["spmem"][i])
            diffs.append(f"stack@{SPWIN + i:#x}")
        if diffs:
            stats["mismatch"] += 1
            if len(stats["examples"]) < 4:
                stats["examples"].append({"word": f"{w:#010x}", "diffs": diffs[:4]})
        else:
            stats["valid"] += 1
            covered.add((mask, value))
            if name == 'STXR':
                monitor_states.add(exclusive)
    stats["monitorStates"] = sorted(monitor_states)
    stats["attempts"] = attempts
    stats["coveredPatterns"] = len(covered)
    stats["requiredPatterns"] = len(set(pats))
    stats["validated"] = (stats["mismatch"] == 0 and stats["valid"] >= min_valid
                          and stats["lifterFailures"] == 0 and stats["lifterLimitations"] == 0
                          and covered == set(pats) and monitor_states == required_monitor)
    return stats


def validate_all(samples=200, seed=1):
    return {name: validate_class(name, samples, seed) for name in CLASSES}


if __name__ == "__main__":
    import sys
    names = sys.argv[1:] or list(CLASSES)
    for n in names:
        s = validate_class(n)
        print(json.dumps(s))
