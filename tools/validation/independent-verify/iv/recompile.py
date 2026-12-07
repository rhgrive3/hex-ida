"""Recompile decompiler output for AArch64 under several C compilation regimes.

  O0       -O0 with -fwrapv -fno-strict-aliasing -ffp-contract=off
  O2sem    -O2 with the same semantic flags (the decompiler's intended C)
  O2ub     -O2, strict aliasing and no -fwrapv: exposes UB in the emitted C
If O0/O2sem agree with the original but O2ub does not, the emitted C relies
on undefined behaviour (`ub-sensitive`), which is a separate defect class
from a semantic mismatch.

Calls to functions the output never declares are, by default, given a
neutral non-prototype declaration returning uint64_t (`decl=neutral`) so the
rest of the function is still measurable; `decl=as-is` compiles the text
exactly as emitted (implicit int). Both are recorded per verdict.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from . import toolchain as tc
from .elf import read_elf

CONFIGS = {
    "O0": ["-O0", "-fwrapv", "-fno-strict-aliasing", "-ffp-contract=off"],
    "O2sem": ["-O2", "-fwrapv", "-fno-strict-aliasing", "-ffp-contract=off"],
    "O2ub": ["-O2", "-ffp-contract=off"],
    # Only used to classify a mismatch as FP-contraction dependent (C allows
    # a*b+c to be fused; the semantic regimes forbid it).
    "O0fc": ["-O0", "-fwrapv", "-fno-strict-aliasing", "-ffp-contract=on"],
    "O2fc": ["-O2", "-fwrapv", "-fno-strict-aliasing", "-ffp-contract=on"],
    "O2ubfc": ["-O2", "-ffp-contract=on"],
}
COMMON = ["-std=gnu11", "-w", "-mno-outline-atomics", "-fno-pic", "-fno-pie", "-fno-stack-protector", "-fno-asynchronous-unwind-tables",
          "-Wno-error=implicit-function-declaration", "-Wno-error=implicit-int", "-Wno-error=int-conversion",
          "-Wno-error=incompatible-pointer-types", "-Wno-error=return-type"]
ADDR_SYMBOL = re.compile(r"^(?:sub|unk|byte|word|dword|qword|xmmword|off|loc|stru|flt|dbl|asc|j|nullsub|"
                         r"data|g|func|fn)_([0-9A-Fa-f]{3,16})$")
UNDECLARED = re.compile(r"call to undeclared function '([A-Za-z_]\w*)'")


@dataclass
class Build:
    ok: bool
    stage: str = ""
    detail: str = ""
    exe: Path | None = None
    injected_decls: tuple = ()
    unresolved: tuple = ()
    ordering: dict | None = None


def _compile(src: Path, obj: Path, flags, probe=False) -> tc.Proc:
    common = [f for f in COMMON if not (probe and f == "-w")]
    return tc.run(["clang", *tc.clang_target_args(), "-c", *common, *flags, str(src), "-o", str(obj)])


def build(subject, code: str, func_name: str, cfg: str, workdir: Path, build_dir: str,
          decl_mode: str = "neutral") -> Build:
    workdir.mkdir(parents=True, exist_ok=True)
    src = workdir / f"dec_{cfg}_{decl_mode}.c"
    obj = src.with_suffix(".o")
    text = code
    injected = ()
    src.write_text(text)
    p = _compile(src, obj, CONFIGS[cfg] + ["-Wimplicit-function-declaration"], probe=True)
    if decl_mode == "neutral":
        names = sorted(set(UNDECLARED.findall(p.err)))
        if names:
            injected = tuple(names)
            text = "".join(f"extern unsigned long long {n}();\n" for n in names) + code
            src.write_text(text)
            p = _compile(src, obj, CONFIGS[cfg])
    if p.rc:
        return Build(False, "compile", _first_errors(p.err), injected_decls=injected)
    elf = read_elf(obj)
    if not elf.symbol(func_name):
        return Build(False, "symbol", f"decompiled output does not define {func_name}", injected_decls=injected)
    defsyms, unresolved = {}, []
    for name in elf.undefined():
        idx = subject.ext_index(name)
        m = ADDR_SYMBOL.match(name)
        if idx is not None:
            defsyms[name] = hex(tc.EXT_BASE + tc.EXT_STRIDE * idx)
        elif m:
            defsyms[name] = hex(int(m.group(1), 16))
        else:
            unresolved.append(name)
    if unresolved:
        return Build(False, "link-unresolved", ",".join(unresolved), injected_decls=injected,
                     unresolved=tuple(unresolved))
    exe = workdir / f"dec_{cfg}_{decl_mode}.exe"
    defsyms["iv_dut"] = func_name
    p = tc.link_harness(build_dir, exe, [obj], defsyms)
    if p.rc:
        return Build(False, "link", _first_errors(p.err), injected_decls=injected)
    return Build(True, exe=exe, injected_decls=injected, ordering=ordering_profile(elf, func_name))


def _first_errors(err: str, limit=6) -> str:
    lines = [l for l in err.splitlines() if "error" in l]
    return "\n".join(lines[:limit]) or err[-800:]


# ------------------------------------------------------------ memory ordering

def classify_ordering(words) -> dict:
    """Count memory-ordering-relevant instruction classes in AArch64 code.

    Single-threaded execution cannot observe a weakened memory order, so the
    verifier compares these structural witnesses between the original and
    the recompiled output instead (acquire/release/exclusive/barrier).
    """
    c = {"acquire": 0, "release": 0, "exclusive": 0, "barrier": 0, "lse": 0}
    for w in words:
        if ((w & 0x3FA07C00) == 0x08A07C00
                or (w & 0xBFA07C00) == 0x08207C00):  # CAS / CASP families
            c["lse"] += 1
            c["acquire"] += (w >> 22) & 1
            c["release"] += (w >> 15) & 1
        elif (w & 0x3F000000) == 0x08000000:  # load/store exclusive & ordered
            o2, l, o1, o0 = (w >> 23) & 1, (w >> 22) & 1, (w >> 21) & 1, (w >> 15) & 1
            if o2 == 0:
                c["exclusive"] += 1
            if o0:
                c["acquire" if l else "release"] += 1
        elif (w & 0xFFFFF0FF) in (0xD50330BF, 0xD503309F, 0xD50330DF):  # dmb/dsb/isb
            c["barrier"] += 1
        elif (w & 0x3B200C00) == 0x38200000:  # LSE atomic memory ops
            c["lse"] += 1
            if (w >> 23) & 1:
                c["acquire"] += 1
            if (w >> 22) & 1:
                c["release"] += 1
    return c


def ordering_profile(elf, func_name):
    """Ordering witnesses of `func_name` in a relocatable object."""
    sym = elf.symbol(func_name)
    if sym is None:
        return None
    sec = elf.sections[sym.shndx] if sym.shndx < len(elf.sections) else None
    if sec is None or not sec.executable:
        return None
    data = sec.data[sym.value:sym.value + sym.size]
    return classify_ordering([int.from_bytes(data[i:i + 4], "little") for i in range(0, len(data) - 3, 4)])
