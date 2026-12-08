"""Symbolic executor for AArch64 functions (path-complete or explicitly bounded).

Memory model
  - stack: a separate byte map at concrete addresses around a concrete SP
    (callee frames are unobservable; reading never-written stack bytes yields
    a per-program fresh value, i.e. unspecified),
  - heap: one Z3 array shared by name between the programs being compared,
    read-only images are concrete, and every symbolic heap address carries
    the ABI assumption that it does not point into the callee's own frame,
  - external calls: uninterpreted. A call records (target, argument
    registers, heap) and returns values named by (call index, register), so
    two programs with the same call trace see the same callee results.

Every path ends in exactly one of: returned, unsupported instruction,
bound exceeded, invalid control flow. Only an exploration where every path
returned is complete; anything else can never yield `equivalent`.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import time

import z3

from . import a64, neon
from .a64 import Unsupported, bits, bv, sext

SP0 = 0x7FFF00000000
STACK_LO = SP0 - 0x100000
STACK_HI = SP0 + 0x10000
LR_SENTINEL = 0x00000000DEAD0000


@dataclass
class Program:
    """Code + concrete read-only memory of one side of the comparison."""
    name: str
    code: dict           # addr -> word (only executable ranges)
    ro: list             # [(addr, bytes)] concrete read-only images
    ext_base: int
    ext_count: int
    ext_stride: int
    entry: int
    # Known pointer argument registers for each external. None means the
    # callee ABI cannot be established (including stack-passed arguments).
    extern_ptr_regs: dict = field(default_factory=dict)
    # Common immutable image intervals, shared across the proof sides.
    protected_ro: tuple = ()
    strict_memory: bool = True  # default proof mode; non-strict diagnostics must opt in explicitly

    def word(self, pc):
        return self.code.get(pc)

    def ro_byte(self, addr):
        for a, data in self.ro:
            if a <= addr < a + len(data):
                return data[addr - a]
        return None


@dataclass
class Call:
    target: int
    args_x: list
    args_v: list
    heap: object


@dataclass
class State:
    x: list
    v: list
    sp: int
    n: object
    z: object
    c: object
    vf: object
    heap: object
    stack: dict
    pc: int
    cond: list = field(default_factory=list)
    calls: list = field(default_factory=list)
    visits: dict = field(default_factory=dict)
    steps: int = 0
    excl: object = None  # exclusive monitor (address expression, byte width) or None
    classes: set = field(default_factory=set)
    assumptions: list = field(default_factory=list)
    ret_stack: list = field(default_factory=list)
    fresh: int = 0

    def clone(self):
        s = State(list(self.x), list(self.v), self.sp, self.n, self.z, self.c, self.vf, self.heap,
                  dict(self.stack), self.pc, list(self.cond), list(self.calls), dict(self.visits), self.steps,
                  self.excl, set(self.classes), list(self.assumptions), list(self.ret_stack), self.fresh)
        return s

    @property
    def v_(self):
        return self.vf


@dataclass
class PathEnd:
    kind: str  # returned | unsupported | bound | invalid
    state: State
    detail: str = ""


class Executor:
    def __init__(self, prog: Program, tag: str, max_steps=4000, max_visits=48, solver_timeout_ms=2000,
                 deadline=None, max_paths=256):
        self.p = prog
        self.deadline = deadline
        self.max_paths = max_paths
        self.tag = tag
        self.max_steps = max_steps
        self.max_visits = max_visits
        self.solver = z3.Solver()
        self.solver.set("timeout", solver_timeout_ms)
        self.unknown_branches = 0

    # ------------------------------------------------------------ registers
    def gx(self, st, r, w=64, sp=False):
        if r == 31:
            if sp:
                return bv(st.sp, 64) if w == 64 else bv(st.sp, 32)
            return bv(0, w)
        val = st.x[r]
        return val if w == 64 else z3.Extract(w - 1, 0, val)

    def sx(self, st, r, val, sp=False):
        w = val.size()
        if w < 64:
            val = z3.ZeroExt(64 - w, val)
        val = z3.simplify(val)
        if r == 31:
            if sp:
                if not z3.is_bv_value(val):
                    raise Unsupported(0, "symbolic SP")
                st.sp = val.as_long()
            return
        st.x[r] = val

    def gv(self, st, r, w):
        return z3.Extract(w - 1, 0, st.v[r]) if w < 128 else st.v[r]

    def sv(self, st, r, val):
        w = val.size()
        st.v[r] = z3.simplify(z3.ZeroExt(128 - w, val) if w < 128 else val)

    # --------------------------------------------------------------- memory
    def _region(self, st, addr, nbytes):
        a = z3.simplify(addr)
        if z3.is_bv_value(a):
            v = a.as_long()
            end = v + nbytes
            if end > 1 << 64:
                raise Unsupported(0, "memory access wraps address space")
            if STACK_LO <= v and end <= STACK_HI:
                return "stack", v
            if v < STACK_HI and end > STACK_LO:
                raise Unsupported(0, "memory access crosses stack boundary")
            return "heap", a
        last = a + nbytes - 1
        outside = z3.And(z3.ULE(a, last),
                         z3.Or(z3.ULT(last, bv(STACK_LO, 64)), z3.UGE(a, bv(STACK_HI, 64))))
        if self.p.strict_memory:
            if self.feasible(st.cond + st.assumptions + [z3.Not(outside)]):
                raise Unsupported(0, "symbolic access may overlap private stack or wrap")
        else:
            st.assumptions.append(outside)
        return "heap", a

    def _check_immutable(self, st, a, nbytes, writing):
        if z3.is_bv_value(a):
            lo, hi = a.as_long(), a.as_long() + nbytes
            if writing and any(lo < end and start < hi for start, end in self.p.protected_ro):
                raise Unsupported(0, "write to immutable image")
            return
        last = a + nbytes - 1
        constraints = [z3.Or(z3.ULT(last, bv(start, 64)), z3.UGE(a, bv(end, 64)))
                       for start, end in self.p.protected_ro]
        # PR #10025: a symbolic readonly-table index must never disappear
        # from both proof domains. Even non-strict executor clients cannot
        # model such a read/write as ordinary heap or assume it away.
        if constraints and self.feasible(st.cond + st.assumptions + [z3.Not(z3.And(*constraints))]):
            raise Unsupported(0, "symbolic access may alias an immutable image")

    def load(self, st, addr, nbytes):
        kind, a = self._region(st, addr, nbytes)
        if kind == "heap":
            self._check_immutable(st, a, nbytes, writing=False)
        out = []
        for k in range(nbytes):
            if kind == "stack":
                b = st.stack.get(a + k)
                if b is None:
                    st.fresh += 1
                    # A private initial byte is stable across reads and sibling
                    # paths, independent of their first-read order. Keep the
                    # executor tag so separate proof sides do not share it.
                    b = z3.BitVec(f"{self.tag}_ustack_{a + k:x}", 8)
                    st.stack[a + k] = b
                out.append(b)
            else:
                ak = z3.simplify(a + k)
                if z3.is_bv_value(ak):
                    rb = self.p.ro_byte(ak.as_long())
                    if rb is not None:
                        out.append(bv(rb, 8))
                        continue
                out.append(z3.Select(st.heap, ak))
        if nbytes == 1:
            return out[0]
        joined = _rejoin(out)
        if joined is not None:
            return joined
        return z3.simplify(z3.Concat(*reversed(out)))

    def store(self, st, addr, val):
        nbytes = val.size() // 8
        kind, a = self._region(st, addr, nbytes)
        if kind == "heap":
            self._check_immutable(st, a, nbytes, writing=True)
        for k in range(nbytes):
            # Unsimplified byte extracts: a reload of the same bytes is then
            # rejoined into the original term (see _rejoin), which keeps
            # register spills at -O0 from obscuring address identities.
            b = z3.Extract(8 * k + 7, 8 * k, val) if nbytes > 1 else val
            if kind == "stack":
                st.stack[a + k] = b
            else:
                st.heap = z3.Store(st.heap, z3.simplify(a + k), b)

    # ---------------------------------------------------------------- run
    def run(self, init: State):
        ends = []
        work = [init]
        while work:
            st = work.pop()
            while True:
                try:
                    res = self.step(st)
                except Unsupported as e:
                    ends.append(PathEnd("unsupported", st, str(e)))
                    break
                if isinstance(res, PathEnd):
                    ends.append(res)
                    break
                if isinstance(res, list):
                    work.extend(res[1:])
                    st = res[0]
                    if len(work) + len(ends) > self.max_paths:
                        ends.append(PathEnd("bound", st, "path budget"))
                        ends.extend(PathEnd("bound", w, "path budget") for w in work)
                        return ends
                    continue
        return ends

    def feasible(self, conds):
        self.solver.push()
        self.solver.add(*conds)
        r = self.solver.check()
        self.solver.pop()
        if r == z3.unknown:
            self.unknown_branches += 1
            return True  # keep the path: dropping it would be unsound
        return r == z3.sat

    def branch(self, st, cond, target, fallthrough):
        cond = z3.simplify(cond)
        if z3.is_true(cond):
            st.pc = target
            return None
        if z3.is_false(cond):
            st.pc = fallthrough
            return None
        t_ok = self.feasible(st.cond + st.assumptions + [cond])
        f_ok = self.feasible(st.cond + st.assumptions + [z3.Not(cond)])
        if t_ok and f_ok:
            other = st.clone()
            st.cond.append(cond)
            st.pc = target
            other.cond.append(z3.Not(cond))
            other.pc = fallthrough
            return [st, other]
        st.pc = target if t_ok else fallthrough
        st.cond.append(cond if t_ok else z3.Not(cond))
        return None

    def step(self, st):
        st.steps += 1
        if self.deadline is not None and (st.steps & 63) == 0 and time.time() > self.deadline:
            return PathEnd("bound", st, "time budget")
        if st.steps > self.max_steps:
            return PathEnd("bound", st, "step budget")
        st.visits[st.pc] = st.visits.get(st.pc, 0) + 1
        if st.visits[st.pc] > self.max_visits:
            return PathEnd("bound", st, f"loop bound at {st.pc:#x}")
        if st.pc == LR_SENTINEL:
            return PathEnd("returned", st)
        if self.p.ext_count and self.p.ext_base <= st.pc < self.p.ext_base + self.p.ext_count * self.p.ext_stride:
            return self.ext_call(st, (st.pc - self.p.ext_base) // self.p.ext_stride)
        w = self.p.word(st.pc)
        if w is None:
            return PathEnd("invalid", st, f"no code at {st.pc:#x}")
        r = exec_insn(self, st, w)
        return r

    def ext_call(self, st, idx):
        regs = self.p.extern_ptr_regs.get(idx)
        if regs is None:
            raise Unsupported(0, "unknown or stack-passed external ABI")
        # Symbolically derived frame addresses may escape just as concrete
        # frame addresses do. Treat SAT/unknown as unmodelled, rather than
        # assuming the external cannot affect the stack.
        for reg in regs:
            ptr = st.x[reg]
            in_frame = z3.And(z3.UGE(ptr, bv(STACK_LO, 64)), z3.ULT(ptr, bv(STACK_HI, 64)))
            if self.feasible(st.cond + st.assumptions + [in_frame]):
                st.classes.add("STACK_ESCAPE")
        # Caller-written heap bytes may expose a frame pointer to an external
        # callee through an arbitrary chain of loads. The byte-array model
        # cannot establish that such a chain is absent (including split or
        # unaligned pointer stores). Until reachability is modelled, refuse a
        # proof for calls following caller heap writes rather than treating
        # the private stack as immutable. Stack-only stores do not trigger it.
        if z3.is_app_of(st.heap, z3.Z3_OP_STORE):
            st.classes.add("STACK_ESCAPE")
        k = len(st.calls)
        st.calls.append(Call(idx, [st.x[i] for i in range(8)], [st.v[i] for i in range(8)], st.heap))
        # Stack-passed arguments are not modelled. Conservatively refuse
        # proof if a concrete frame pointer is present in a complete stack slot.
        for a in sorted({addr & ~7 for addr in st.stack}):
            if a < st.sp or not all(a + k in st.stack for k in range(8)):
                continue
            value = z3.simplify(z3.Concat(*[st.stack[a + k] for k in reversed(range(8))]))
            if z3.is_bv_value(value) and STACK_LO <= value.as_long() < STACK_HI:
                st.classes.add("STACK_ESCAPE")
        for i in range(8):
            if z3.is_bv_value(z3.simplify(st.x[i])):
                v = z3.simplify(st.x[i]).as_long()
                if STACK_LO <= v < STACK_HI and i < 8:
                    # A pointer into the caller's frame escapes to the callee:
                    # its effects on that frame are not modelled.
                    st.classes.add("STACK_ESCAPE")
        st.x[0] = z3.BitVec(f"call{k}_ret_x0", 64)
        st.x[1] = z3.BitVec(f"call{k}_ret_x1", 64)
        for i in range(2, 18):
            st.x[i] = z3.BitVec(f"call{k}_clob_x{i}", 64)
        st.v[0] = z3.BitVec(f"call{k}_ret_v0", 128)
        for i in range(1, 8):
            st.v[i] = z3.BitVec(f"call{k}_clob_v{i}", 128)
        # AAPCS64 preserves only the low 64 bits of v8-v15 across calls.
        # Model each upper half as an independent callee clobber, shared by
        # call index between otherwise matching external-call traces.
        for i in range(8, 16):
            st.v[i] = z3.Concat(z3.BitVec(f"call{k}_clob_v{i}_hi", 64), z3.Extract(63, 0, st.v[i]))
        for i in range(16, 32):
            st.v[i] = z3.BitVec(f"call{k}_clob_v{i}", 128)
        st.heap = z3.Array(f"call{k}_heap", z3.BitVecSort(64), z3.BitVecSort(8))
        st.n = z3.Bool(f"call{k}_n")
        st.z = z3.Bool(f"call{k}_z")
        st.c = z3.Bool(f"call{k}_c")
        st.vf = z3.Bool(f"call{k}_v")
        st.excl = None
        lr = z3.simplify(st.x[30])
        # return to LR (which the stub never changes)
        st.x[30] = lr
        if not z3.is_bv_value(lr):
            raise Unsupported(0, "symbolic return address")
        st.pc = lr.as_long()
        return None


def _rejoin(byts):
    """Concat of consecutive byte extracts of one term -> that term/extract."""
    base = None
    lo0 = None
    for k, b in enumerate(byts):
        if not (z3.is_app_of(b, z3.Z3_OP_EXTRACT)):
            return None
        hi, lo = b.params()
        if hi - lo != 7:
            return None
        arg = b.arg(0)
        if base is None:
            base, lo0 = arg, lo
        elif not arg.eq(base) or lo != lo0 + 8 * k:
            return None
    hi = lo0 + 8 * len(byts) - 1
    if lo0 == 0 and hi == base.size() - 1:
        return base
    return z3.Extract(hi, lo0, base)


def initial_state(prog: Program, tag: str) -> State:
    x = [z3.BitVec(f"in_x{i}", 64) for i in range(31)]
    x[30] = bv(LR_SENTINEL, 64)
    v = [z3.BitVec(f"in_v{i}", 128) for i in range(32)]
    heap = z3.Array("in_heap", z3.BitVecSort(64), z3.BitVecSort(8))
    return State(x, v, SP0, z3.Bool("in_n"), z3.Bool("in_z"), z3.Bool("in_c"), z3.Bool("in_v"), heap, {},
                 prog.entry)


# =================================================================== decoder

def _shift(val, typ, amt, w):
    if amt == 0:
        return val
    if typ == 0:
        return val << amt
    if typ == 1:
        return z3.LShR(val, amt)
    if typ == 2:
        return val >> amt
    return z3.RotateRight(val, amt)


def _extend(val64, option, shift, w):
    size = [8, 16, 32, 64][option & 3]
    src = z3.Extract(size - 1, 0, val64)
    ext = z3.SignExt(w - size, src) if (option & 4) and size < w else (
        z3.ZeroExt(w - size, src) if size < w else z3.Extract(w - 1, 0, src))
    return ext << shift


def exec_insn(ex: Executor, st: State, w: int):
    pc = st.pc
    nxt = pc + 4
    sf = w >> 31
    W = 64 if sf else 32
    rd, rn, rm = w & 31, (w >> 5) & 31, (w >> 16) & 31

    def done(cls):
        st.classes.add(cls)
        st.pc = nxt
        return None

    # ---------------- system / hints / barriers
    if w == 0xD503201F:
        return done("HINT")
    if (w & 0xFFFFF01F) == 0xD503201F:
        # Other hints can authenticate/modify registers, wait, or enforce
        # branch-target policy depending on architectural features.
        raise Unsupported(w, "architecturally significant hint")
    if (w & 0xFFFFF0FF) in (0xD50330BF, 0xD503309F, 0xD50330DF):
        return done("BARRIER")
    if (w & 0xFFFFF0FF) == 0xD503305F:  # CLREX
        st.excl = None
        return done("CLREX")

    # ---------------- branches
    if (w & 0x7C000000) == 0x14000000:
        off = sext(bits(w, 25, 0), 26) * 4
        if w >> 31:
            st.x[30] = bv(nxt, 64)
            st.classes.add("BL")
        else:
            st.classes.add("B")
        st.pc = (pc + off) & a64.M64
        return None
    if (w & 0xFF000010) == 0x54000000:
        st.classes.add("BCOND")
        off = sext(bits(w, 23, 5), 19) * 4
        return ex.branch(st, a64.cond_holds(_flags(st), w & 15), pc + off, nxt)
    if (w & 0x7E000000) == 0x34000000:
        st.classes.add("CBZ")
        off = sext(bits(w, 23, 5), 19) * 4
        val = ex.gx(st, rd, W)
        c = val == 0
        if (w >> 24) & 1:
            c = z3.Not(c)
        return ex.branch(st, c, pc + off, nxt)
    if (w & 0x7E000000) == 0x36000000:
        st.classes.add("TBZ")
        b = (bits(w, 31, 31) << 5) | bits(w, 23, 19)
        off = sext(bits(w, 18, 5), 14) * 4
        bit = z3.Extract(b, b, ex.gx(st, rd, 64)) == 1
        c = bit if (w >> 24) & 1 else z3.Not(bit)
        return ex.branch(st, c, pc + off, nxt)
    if (w & 0xFFFFFC1F) in (0xD61F0000, 0xD63F0000, 0xD65F0000):
        st.classes.add("BR")
        tgt = z3.simplify(ex.gx(st, rn, 64))
        if (w & 0xFFFFFC1F) == 0xD63F0000:
            st.x[30] = bv(nxt, 64)
        if not z3.is_bv_value(tgt):
            raise Unsupported(w, "indirect branch to symbolic target")
        st.pc = tgt.as_long()
        return None

    # ---------------- PC-relative
    if (w & 0x1F000000) == 0x10000000:
        imm = sext((bits(w, 23, 5) << 2) | bits(w, 30, 29), 21)
        if w >> 31:
            val = ((pc & ~0xFFF) + (imm << 12)) & a64.M64
        else:
            val = (pc + imm) & a64.M64
        ex.sx(st, rd, bv(val, 64))
        return done("ADR")

    # ---------------- add/sub immediate
    if (w & 0x1F800000) == 0x11000000:
        op, s = bits(w, 30, 30), bits(w, 29, 29)
        imm = bits(w, 21, 10) << (12 if bits(w, 22, 22) else 0)
        a = ex.gx(st, rn, W, sp=True)
        b = bv(imm, W)
        return _addsub(ex, st, a, b, op, s, rd, W, sp_dest=not s, cls="ADDSUB_IMM", nxt=nxt)
    # ---------------- logical immediate
    if (w & 0x1F800000) == 0x12000000:
        opc = bits(w, 30, 29)
        if not sf and bits(w, 22, 22):
            raise Unsupported(w, "reserved logical immediate")
        try:
            wmask, _ = a64.decode_bit_masks(bits(w, 22, 22), bits(w, 15, 10), bits(w, 21, 16), True, W)
        except ValueError:
            raise Unsupported(w, "reserved bitmask")
        a = ex.gx(st, rn, W)
        b = bv(wmask, W)
        r = [a & b, a | b, a ^ b, a & b][opc]
        if opc == 3:
            _set_nz(st, r, W)
            st.c, st.vf = z3.BoolVal(False), z3.BoolVal(False)
            ex.sx(st, rd, r)
        else:
            ex.sx(st, rd, r, sp=True)
        return done("LOGIC_IMM")
    # ---------------- move wide
    if (w & 0x1F800000) == 0x12800000:
        opc, hw, imm = bits(w, 30, 29), bits(w, 22, 21), bits(w, 20, 5)
        if not sf and hw >= 2:
            raise Unsupported(w, "reserved move wide")
        sh = hw * 16
        if opc == 0:
            ex.sx(st, rd, bv(~(imm << sh), W))
        elif opc == 2:
            ex.sx(st, rd, bv(imm << sh, W))
        elif opc == 3:
            old = ex.gx(st, rd, W)
            mask = bv(~(0xFFFF << sh), W)
            ex.sx(st, rd, (old & mask) | bv(imm << sh, W))
        else:
            raise Unsupported(w)
        return done("MOVW")
    # ---------------- bitfield
    if (w & 0x1F800000) == 0x13000000:
        opc = bits(w, 30, 29)
        immr, imms = bits(w, 21, 16), bits(w, 15, 10)
        if bits(w, 22, 22) != sf or (not sf and (immr >= 32 or imms >= 32)):
            raise Unsupported(w, "reserved bitfield")
        try:
            wmask, tmask = a64.decode_bit_masks(bits(w, 22, 22), imms, immr, False, W)
        except ValueError:
            raise Unsupported(w, "reserved bitfield")
        src = ex.gx(st, rn, W)
        rot = z3.RotateRight(src, immr) if immr else src
        if opc == 0:  # SBFM
            top = z3.If(z3.Extract(imms, imms, src) == 1, bv(-1, W), bv(0, W))
            r = (top & bv(~tmask, W)) | (rot & bv(wmask & tmask, W))
        elif opc == 1:  # BFM
            dst = ex.gx(st, rd, W)
            bot = (dst & bv(~wmask, W)) | (rot & bv(wmask, W))
            r = (dst & bv(~tmask, W)) | (bot & bv(tmask, W))
        elif opc == 2:  # UBFM
            r = rot & bv(wmask & tmask, W)
        else:
            raise Unsupported(w)
        ex.sx(st, rd, r)
        return done("BITFIELD")
    # ---------------- extract
    if (w & 0x1FA00000) == 0x13800000:
        lsb = bits(w, 15, 10)
        if bits(w, 22, 22) != sf or (not sf and lsb >= 32) or bits(w, 30, 29):
            raise Unsupported(w, "reserved extract")
        hi, lo = ex.gx(st, rn, W), ex.gx(st, rm, W)
        r = z3.Extract(lsb + W - 1, lsb, z3.Concat(hi, lo))
        ex.sx(st, rd, r)
        return done("EXTR")
    # ---------------- logical shifted register
    if (w & 0x1F000000) == 0x0A000000:
        opc, typ, nbit, amt = bits(w, 30, 29), bits(w, 23, 22), bits(w, 21, 21), bits(w, 15, 10)
        if not sf and amt >= 32:
            raise Unsupported(w)
        b = _shift(ex.gx(st, rm, W), typ, amt, W)
        if nbit:
            b = ~b
        a = ex.gx(st, rn, W)
        r = [a & b, a | b, a ^ b, a & b][opc]
        if opc == 3:
            _set_nz(st, r, W)
            st.c, st.vf = z3.BoolVal(False), z3.BoolVal(False)
        ex.sx(st, rd, r)
        return done("LOGIC_REG")
    # ---------------- add/sub shifted register
    if (w & 0x1F200000) == 0x0B000000:
        op, s, typ, amt = bits(w, 30, 30), bits(w, 29, 29), bits(w, 23, 22), bits(w, 15, 10)
        if typ == 3 or (not sf and amt >= 32):
            raise Unsupported(w, "reserved add/sub shift")
        b = _shift(ex.gx(st, rm, W), typ, amt, W)
        return _addsub(ex, st, ex.gx(st, rn, W), b, op, s, rd, W, sp_dest=False, cls="ADDSUB_REG", nxt=nxt)
    # ---------------- add/sub extended register
    if (w & 0x1F200000) == 0x0B200000:
        op, s, opt, sh = bits(w, 30, 30), bits(w, 29, 29), bits(w, 15, 13), bits(w, 12, 10)
        if sh > 4:
            raise Unsupported(w)
        b = _extend(ex.gx(st, rm, 64), opt, sh, W)
        return _addsub(ex, st, ex.gx(st, rn, W, sp=True), b, op, s, rd, W, sp_dest=not s, cls="ADDSUB_EXT", nxt=nxt)
    # ---------------- adc/sbc
    if (w & 0x1FE0FC00) == 0x1A000000:
        op, s = bits(w, 30, 30), bits(w, 29, 29)
        a, b = ex.gx(st, rn, W), ex.gx(st, rm, W)
        if op:
            b = ~b
        cin = z3.If(st.c, bv(1, 1), bv(0, 1))
        r, n, zf, c, v = a64.add_with_carry(a, b, cin, W)
        if s:
            st.n, st.z, st.c, st.vf = n, zf, c, v
        ex.sx(st, rd, r)
        return done("ADC")
    # ---------------- conditional compare
    if (w & 0x1FE00410) == 0x1A400000 and bits(w, 29, 29):
        op, cond, nzcv = bits(w, 30, 30), bits(w, 15, 12), bits(w, 3, 0)
        a = ex.gx(st, rn, W)
        b = bv(rm, W) if bits(w, 11, 11) else ex.gx(st, rm, W)
        if op:
            b2, cin = ~b, bv(1, 1)
        else:
            b2, cin = b, bv(0, 1)
        _r, n, zf, c, v = a64.add_with_carry(a, b2, cin, W)
        ch = a64.cond_holds(_flags(st), cond)
        st.n = z3.If(ch, n, z3.BoolVal(bool(nzcv & 8)))
        st.z = z3.If(ch, zf, z3.BoolVal(bool(nzcv & 4)))
        st.c = z3.If(ch, c, z3.BoolVal(bool(nzcv & 2)))
        st.vf = z3.If(ch, v, z3.BoolVal(bool(nzcv & 1)))
        return done("CCMP")
    # ---------------- conditional select
    if (w & 0x3FE00800) == 0x1A800000:
        op, op2, cond = bits(w, 30, 30), bits(w, 11, 10), bits(w, 15, 12)
        a, b = ex.gx(st, rn, W), ex.gx(st, rm, W)
        if (op, op2) == (0, 0):
            alt = b
        elif (op, op2) == (0, 1):
            alt = b + 1
        elif (op, op2) == (1, 0):
            alt = ~b
        elif (op, op2) == (1, 1):
            alt = -b
        else:
            raise Unsupported(w)
        ex.sx(st, rd, z3.If(a64.cond_holds(_flags(st), cond), a, alt))
        return done("CSEL")
    # ---------------- data processing 2-source
    if (w & 0x5FE00000) == 0x1AC00000:
        if bits(w, 29, 29):
            raise Unsupported(w, "reserved dp2")
        opc = bits(w, 15, 10)
        a, b = ex.gx(st, rn, W), ex.gx(st, rm, W)
        if opc == 2:
            r = z3.If(b == 0, bv(0, W), z3.UDiv(a, b))
        elif opc == 3:
            r = z3.If(b == 0, bv(0, W), z3.If(z3.And(a == bv(1 << (W - 1), W), b == bv(-1, W)), a, a / b))
        elif opc in (8, 9, 10, 11):
            amt = b & bv(W - 1, W)
            r = [a << amt, z3.LShR(a, amt), a >> amt, z3.RotateRight(a, amt)][opc - 8]
        else:
            raise Unsupported(w, "dp2")
        ex.sx(st, rd, r)
        return done("DP2")
    # ---------------- data processing 1-source
    if (w & 0x5FFF0000) == 0x5AC00000:
        if bits(w, 29, 29):
            raise Unsupported(w, "reserved dp1")
        opc = bits(w, 15, 10)
        a = ex.gx(st, rn, W)
        if opc == 0:
            r = z3.Concat(*[z3.Extract(i, i, a) for i in range(W)])
        elif opc == 1:
            r = z3.Concat(*[z3.Concat(z3.Extract(16 * k + 7, 16 * k, a), z3.Extract(16 * k + 15, 16 * k + 8, a))
                            for k in reversed(range(W // 16))])
        elif (opc == 2 and W == 32) or (opc == 3 and W == 64):
            r = z3.Concat(*[z3.Extract(8 * k + 7, 8 * k, a) for k in range(W // 8)])
        elif opc == 2 and W == 64:
            hi = z3.Extract(63, 32, a)
            lo = z3.Extract(31, 0, a)
            # REV32: reverse bytes within each word: word order preserved
            r = z3.Concat(z3.Concat(*[z3.Extract(8 * k + 7, 8 * k, hi) for k in range(4)]),
                          z3.Concat(*[z3.Extract(8 * k + 7, 8 * k, lo) for k in range(4)]))
        elif opc == 4:
            r = bv(W, W)
            for i in range(W):
                r = z3.If(z3.Extract(i, i, a) == 1, bv(W - 1 - i, W), r)
        elif opc == 5:
            # CLS counts consecutive sign bits below the sign bit, up to W-1.
            r = bv(W - 1, W)
            for i in range(W - 1):
                r = z3.If(z3.Extract(i, i, a) != z3.Extract(W - 1, W - 1, a), bv(W - 2 - i, W), r)
        else:
            raise Unsupported(w, "dp1")
        ex.sx(st, rd, r)
        return done("DP1")
    # ---------------- data processing 3-source
    if (w & 0x1F000000) == 0x1B000000:
        op31, o0, ra = bits(w, 23, 21), bits(w, 15, 15), bits(w, 14, 10)
        if bits(w, 30, 29) or (op31 != 0 and not sf) or (op31 in (2, 6) and ra != 31):
            raise Unsupported(w, "reserved dp3")
        if op31 == 0:
            a, b, c = ex.gx(st, rn, W), ex.gx(st, rm, W), ex.gx(st, ra, W)
            r = c - a * b if o0 else c + a * b
        elif op31 in (1, 5):
            a32, b32 = ex.gx(st, rn, 32), ex.gx(st, rm, 32)
            ext = z3.SignExt if op31 == 1 else z3.ZeroExt
            p = ext(32, a32) * ext(32, b32)
            c = ex.gx(st, ra, 64)
            r = c - p if o0 else c + p
        elif op31 in (2, 6) and not o0:
            a, b = ex.gx(st, rn, 64), ex.gx(st, rm, 64)
            ext = z3.SignExt if op31 == 2 else z3.ZeroExt
            r = z3.Extract(127, 64, ext(64, a) * ext(64, b))
        else:
            raise Unsupported(w, "dp3")
        ex.sx(st, rd, r)
        return done("DP3")

    # ---------------- loads and stores
    r = _ldst(ex, st, w, pc, nxt)
    if r is not NotImplemented:
        return r
    r = _fp(ex, st, w, nxt)
    if r is not NotImplemented:
        return r
    r = neon.simd(ex, st, w, nxt)
    if r is not NotImplemented:
        return r
    raise Unsupported(w)


def _flags(st):
    class F:
        pass
    f = F()
    f.n, f.z, f.c, f.v = st.n, st.z, st.c, st.vf
    return f


def _set_nz(st, r, W):
    st.n = z3.Extract(W - 1, W - 1, r) == 1
    st.z = r == 0


def _addsub(ex, st, a, b, op, s, rd, W, sp_dest, cls, nxt):
    if op:
        res, n, zf, c, v = a64.add_with_carry(a, ~b, bv(1, 1), W)
    else:
        res, n, zf, c, v = a64.add_with_carry(a, b, bv(0, 1), W)
    if s:
        st.n, st.z, st.c, st.vf = n, zf, c, v
    ex.sx(st, rd, res, sp=sp_dest)
    st.classes.add(cls)
    st.pc = nxt
    return None


def _ldst(ex, st, w, pc, nxt):
    # exclusive / acquire-release
    if (w & 0x3F000000) == 0x08000000:
        size, o2, L, o1, rs, o0, rt2 = bits(w, 31, 30), bits(w, 23, 23), bits(w, 22, 22), bits(w, 21, 21), \
            bits(w, 20, 16), bits(w, 15, 15), bits(w, 14, 10)
        rn, rt = bits(w, 9, 5), bits(w, 4, 0)
        if o1:
            raise Unsupported(w, "exclusive pair / CAS")
        if rt2 != 31 or ((L or o2) and rs != 31) or (o2 and not o0):
            raise Unsupported(w, "reserved or unmodelled ordered encoding")
        if not L and not o2 and (rs == rt or (rn != 31 and rs == rn)):
            raise Unsupported(w, "constrained-unpredictable STXR register overlap")
        nb = 1 << size
        addr = ex.gx(st, rn, 64, sp=True)
        if L:
            val = ex.load(st, addr, nb)
            ex.sx(st, rt, z3.ZeroExt(64 - 8 * nb, val) if nb < 8 else val)
            if not o2:
                st.excl = (addr, nb)
            st.classes.add("LDAXR" if not o2 else "LDAR")
        else:
            data = ex.gx(st, rt, 8 * nb if nb < 8 else 64)
            if o2:
                ex.store(st, addr, data)
                st.classes.add("STLR")
            else:
                if st.excl is None:
                    ex.sx(st, rs, bv(1, 32))
                else:
                    reserved_addr, reserved_width = st.excl
                    ok = z3.simplify(reserved_addr == addr)
                    if reserved_width != nb or not z3.is_true(ok):
                        raise Unsupported(w, "exclusive store to different or uncertain reservation")
                    ex.store(st, addr, data)
                    ex.sx(st, rs, bv(0, 32))
                st.excl = None
                st.classes.add("STXR")
        st.pc = nxt
        return None
    # load register literal
    if (w & 0x3B000000) == 0x18000000:
        opc, V = bits(w, 31, 30), bits(w, 26, 26)
        addr = bv(pc + sext(bits(w, 23, 5), 19) * 4, 64)
        rt = w & 31
        if V:
            nb = [4, 8, 16][opc] if opc < 3 else None
            if nb is None:
                raise Unsupported(w)
            ex.sv(st, rt, ex.load(st, addr, nb))
        else:
            if opc == 3:
                st.pc = nxt
                st.classes.add("PRFM")
                return None
            nb = 4 if opc in (0, 2) else 8
            val = ex.load(st, addr, nb)
            ex.sx(st, rt, z3.SignExt(32, val) if opc == 2 else val)
        st.classes.add("LDR_LIT")
        st.pc = nxt
        return None
    # load/store pair
    if (w & 0x3A000000) == 0x28000000:
        opc, V, mode, L = bits(w, 31, 30), bits(w, 26, 26), bits(w, 24, 23), bits(w, 22, 22)
        imm7, rt2, rn, rt = sext(bits(w, 21, 15), 7), bits(w, 14, 10), bits(w, 9, 5), bits(w, 4, 0)
        if V:
            nb = [4, 8, 16][opc] if opc < 3 else None
        else:
            nb = 4 if opc in (0, 1) else 8 if opc == 2 else None
        if nb is None:
            raise Unsupported(w)
        signed = (not V) and opc == 1
        if signed and (not L or mode == 0):
            raise Unsupported(w, "reserved signed pair")
        if L and rt == rt2:
            raise Unsupported(w, "constrained-unpredictable LDP Rt==Rt2")
        if mode in (1, 3) and rn != 31 and not V and rn in (rt, rt2):
            raise Unsupported(w, "constrained-unpredictable writeback overlap")
        base = ex.gx(st, rn, 64, sp=True)
        off = imm7 * nb
        addr = base if mode == 1 else base + off
        for k, r in enumerate((rt, rt2)):
            a = addr + k * nb
            if L:
                val = ex.load(st, a, nb)
                if V:
                    ex.sv(st, r, val)
                else:
                    ex.sx(st, r, z3.SignExt(32, val) if signed else val)
            else:
                ex.store(st, a, ex.gv(st, r, 8 * nb) if V else ex.gx(st, r, 8 * nb))
        if mode in (1, 3):
            ex.sx(st, rn, base + off, sp=True)
        st.classes.add("LDSTP" + ("_V" if V else ""))
        st.pc = nxt
        return None
    # load/store register (immediate / register offset)
    if (w & 0x3A000000) == 0x38000000:
        size, V, opc = bits(w, 31, 30), bits(w, 26, 26), bits(w, 23, 22)
        rn, rt = bits(w, 9, 5), bits(w, 4, 0)
        base = ex.gx(st, rn, 64, sp=True)
        writeback = None
        if bits(w, 24, 24):  # unsigned offset
            scale = (4 if opc & 2 else 0) if (V and size == 0) else size
            addr = base + (bits(w, 21, 10) << scale)
            cls = "LDST_UIMM"
        elif bits(w, 21, 21) and bits(w, 11, 10) == 2:  # register offset
            opt, S = bits(w, 15, 13), bits(w, 12, 12)
            if not (opt & 2):
                raise Unsupported(w, "reserved load/store register extension")
            scale = (4 if opc & 2 else 0) if (V and size == 0) else size
            idx = _extend(ex.gx(st, bits(w, 20, 16), 64), opt, scale if S else 0, 64)
            addr = base + idx
            cls = "LDST_REG"
        elif not bits(w, 21, 21):
            imm9 = sext(bits(w, 20, 12), 9)
            mode = bits(w, 11, 10)
            if mode == 1:  # post
                addr = base
                writeback = base + imm9
            elif mode == 3:  # pre
                addr = base + imm9
                writeback = addr
            else:
                addr = base + imm9
            cls = "LDST_IMM9"
        else:
            raise Unsupported(w, "atomic memory op")
        if writeback is not None and not V and rn == rt and rn != 31:
            raise Unsupported(w, "constrained-unpredictable writeback overlap")
        if V:
            if opc & 2 and size != 0:
                raise Unsupported(w, "reserved SIMD memory width")
            if size == 0 and opc & 2:
                nb = 16
            else:
                nb = 1 << size
            if opc & 1:
                ex.sv(st, rt, ex.load(st, addr, nb))
            else:
                ex.store(st, addr, ex.gv(st, rt, 8 * nb))
            cls += "_V"
        else:
            nb = 1 << size
            if opc == 0:
                ex.store(st, addr, ex.gx(st, rt, 8 * nb))
            elif opc == 1:
                val = ex.load(st, addr, nb)
                ex.sx(st, rt, val)
            elif opc == 2:
                if size == 3:
                    if writeback is not None:
                        raise Unsupported(w, "reserved prefetch writeback")
                    st.pc = nxt  # PRFM
                    st.classes.add("PRFM")
                    return None
                val = ex.load(st, addr, nb)
                ex.sx(st, rt, z3.SignExt(64 - 8 * nb, val))
            else:
                if size >= 2:
                    raise Unsupported(w)
                val = ex.load(st, addr, nb)
                ex.sx(st, rt, z3.SignExt(32 - 8 * nb, val))
        if writeback is not None:
            ex.sx(st, rn, writeback, sp=True)
        st.classes.add(cls)
        st.pc = nxt
        return None
    return NotImplemented


def _fp(ex, st, w, nxt):
    ftype = bits(w, 23, 22)
    FW = {0: 32, 1: 64}.get(ftype)
    rd, rn, rm = w & 31, (w >> 5) & 31, (w >> 16) & 31
    # conversions between FP and integer
    if (w & 0x5F20FC00) == 0x1E200000:
        sf, rmode, opc = w >> 31, bits(w, 20, 19), bits(w, 18, 16)
        IW = 64 if sf else 32
        if opc == 6 and rmode == 0 and FW:      # FMOV Xd, Dn / Wd, Sn
            if FW != IW:
                raise Unsupported(w)
            ex.sx(st, rd, ex.gv(st, rn, FW))
            cls = "FMOV_GP"
        elif opc == 7 and rmode == 0 and FW:    # FMOV Dd, Xn
            if FW != IW:
                raise Unsupported(w)
            ex.sv(st, rd, ex.gx(st, rn, IW))
            cls = "FMOV_GP"
        elif opc in (6, 7) and rmode == 1 and ftype == 2 and sf:  # FMOV Xd, Vn.D[1]
            if opc == 6:
                ex.sx(st, rd, z3.Extract(127, 64, st.v[rn]))
            else:
                st.v[rd] = z3.simplify(z3.Concat(ex.gx(st, rn, 64), z3.Extract(63, 0, st.v[rd])))
            cls = "FMOV_GP"
        elif opc in (2, 3) and rmode == 0 and FW:
            ex.sv(st, rd, a64.int_to_fp(ex.gx(st, rn, IW), FW, opc == 2))
            cls = "CVTF"
        elif opc in (0, 1) and FW:
            rm_ = {0: "n", 1: "p", 2: "m", 3: "z"}[rmode]
            ex.sx(st, rd, a64.fp_to_int(ex.gv(st, rn, FW), FW, IW, opc == 0, a64.ROUND[rm_]))
            cls = "FCVT_INT"
        elif opc in (4, 5) and rmode == 0 and FW:
            ex.sx(st, rd, a64.fp_to_int(ex.gv(st, rn, FW), FW, IW, opc == 4, a64.ROUND["a"]))
            cls = "FCVT_INT"
        else:
            raise Unsupported(w, "fp<->int")
        st.classes.add(cls)
        st.pc = nxt
        return None
    if not FW:
        return NotImplemented
    # FP data-processing (2 source)
    if (w & 0xFF200C00) == 0x1E200800:
        opc = bits(w, 15, 12)
        a, b = ex.gv(st, rn, FW), ex.gv(st, rm, FW)
        if opc in (0, 1, 2, 3, 8):
            op = {0: "mul", 1: "div", 2: "add", 3: "sub", 8: "nmul"}[opc]
            ex.sv(st, rd, a64.fp_binop(op, a, b, FW))
        elif opc in (4, 5):
            ex.sv(st, rd, a64.fp_minmax("max" if opc == 4 else "min", a, b, FW))
        else:
            raise Unsupported(w, "fp minnm/maxnm")
        st.classes.add("FP_DP2")
        st.pc = nxt
        return None
    # FP data-processing (1 source)
    if (w & 0xFF207C00) == 0x1E204000:
        opc = bits(w, 20, 15)
        a = ex.gv(st, rn, FW)
        sign = 1 << (FW - 1)
        if opc == 0:
            r = a
        elif opc == 1:
            r = a & bv(sign - 1, FW)
        elif opc == 2:
            r = a ^ bv(sign, FW)
        elif opc in (4, 5) and {4: 32, 5: 64}[opc] != FW:
            r = a64.fp_convert(a, FW, {4: 32, 5: 64}[opc])
        elif opc == 3:
            f = a64.to_fp(a, FW)
            r = a64.nan_propagate([a], FW, z3.If(z3.fpIsNaN(z3.fpSqrt(z3.RNE(), f)), bv(a64.DEFAULT_NAN[FW], FW),
                                                 a64.from_fp(z3.fpSqrt(z3.RNE(), f), FW)))
        else:
            raise Unsupported(w, "fp dp1")
        ex.sv(st, rd, r)
        st.classes.add("FP_DP1")
        st.pc = nxt
        return None
    # FP compare
    if (w & 0xFF20FC07) == 0x1E202000:
        a = ex.gv(st, rn, FW)
        b = bv(0, FW) if bits(w, 3, 3) else ex.gv(st, rm, FW)
        st.n, st.z, st.c, st.vf = a64.fp_cmp_flags(a, b, FW)
        st.classes.add("FCMP")
        st.pc = nxt
        return None
    # FP conditional select
    if (w & 0xFF200C00) == 0x1E200C00:
        cond = bits(w, 15, 12)
        ex.sv(st, rd, z3.If(a64.cond_holds(_flags(st), cond), ex.gv(st, rn, FW), ex.gv(st, rm, FW)))
        st.classes.add("FCSEL")
        st.pc = nxt
        return None
    # FP conditional compare
    if (w & 0xFF200C00) == 0x1E200400:
        cond, nzcv = bits(w, 15, 12), bits(w, 3, 0)
        n, zf, c, v = a64.fp_cmp_flags(ex.gv(st, rn, FW), ex.gv(st, rm, FW), FW)
        ch = a64.cond_holds(_flags(st), cond)
        st.n = z3.If(ch, n, z3.BoolVal(bool(nzcv & 8)))
        st.z = z3.If(ch, zf, z3.BoolVal(bool(nzcv & 4)))
        st.c = z3.If(ch, c, z3.BoolVal(bool(nzcv & 2)))
        st.vf = z3.If(ch, v, z3.BoolVal(bool(nzcv & 1)))
        st.classes.add("FCCMP")
        st.pc = nxt
        return None
    # FMOV immediate
    if (w & 0xFF201FE0) == 0x1E201000:
        imm8 = bits(w, 20, 13)
        sgn, b6, rest = imm8 >> 7, (imm8 >> 6) & 1, imm8 & 0x3F
        if FW == 32:
            exp = ((1 - b6) << 7) | ((0x1F if b6 else 0) << 2) | (rest >> 4)
            val = (sgn << 31) | (exp << 23) | ((rest & 0xF) << 19)
        else:
            exp = ((1 - b6) << 10) | ((0xFF if b6 else 0) << 2) | (rest >> 4)
            val = (sgn << 63) | (exp << 52) | ((rest & 0xF) << 48)
        ex.sv(st, rd, bv(val, FW))
        st.classes.add("FMOV_IMM")
        st.pc = nxt
        return None
    return NotImplemented
