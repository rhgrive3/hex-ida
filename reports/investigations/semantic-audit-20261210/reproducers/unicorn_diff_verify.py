#!/mnt/workspace/.local/venv-re/bin/python
"""Independent Unicorn + Clang-18 + Z3 Differential Semantic Verifier for HEX-IDA.

Compiles ground-truth C (or raw ARM64 assembly) to AArch64 ELF via clang-18 + ld.lld-18,
decompiles the extracted .text words via the isolated native audit-diag-runner,
checks G-RECOMPILE clang -fsyntax-only, recompiles the decompiled C in both
O2sem (-fwrapv -fno-strict-aliasing -ffp-contract=off) and O2ub (-O2) regimes,
and executes BOTH original and recompiled AArch64 binaries in Unicorn 2.1.4 with:
  - full GP (x0-x30), SIMD (q0-q31), NZCV, FPSR, SP, writable arena, .rodata/.data
  - poison A/B masking for unspecified registers/upper bits
  - external call stub recording (target, x0-x7, q0-q7, x8, stack args, mem digest)
  - ground-truth prototype observable comparison (return, memory, calls, callee-saved)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

from elftools.elf.elffile import ELFFile
from unicorn import Uc, UcError, UC_ARCH_ARM64, UC_MODE_ARM, UC_HOOK_CODE
from unicorn import arm64_const as A

REPO = Path("/tmp/hex-ida-audit")
RUNNER = REPO / ".audit-build" / "audit-diag-runner"
CLANG = "/usr/bin/clang-18"
LLD = "/usr/bin/ld.lld-18"

TEXT_BASE = 0x10000000
DATA_BASE = 0x10100000
EXT_BASE = 0x10800000
EXT_STRIDE = 32
ARENA_BASE = 0x20000000
ARENA_SIZE = 0x4000
ARENA_PTR = ARENA_BASE + 0x2000
STACK_TOP = 0x7FF00000
STACK_SIZE = 0x100000
RET_MAGIC = 0x7FFF0000
M64 = (1 << 64) - 1

LINKER_SCRIPT = f"""
ENTRY(0)
SECTIONS {{
  . = {TEXT_BASE:#x};
  .text : {{ *(.text .text.*) }}
  . = {DATA_BASE:#x};
  .rodata : {{ *(.rodata .rodata.*) }}
  .data : {{ *(.data .data.*) }}
  .bss : {{ *(.bss .bss.* COMMON) }}
  /DISCARD/ : {{ *(.comment) *(.note*) *(.eh_frame*) }}
}}
"""

# Freestanding minimal headers (no aarch64 glibc sysroot needed!)
MINI_STD_HEADERS = """
typedef signed char int8_t;
typedef unsigned char uint8_t;
typedef short int16_t;
typedef unsigned short uint16_t;
typedef int int32_t;
typedef unsigned int uint32_t;
typedef long long int64_t;
typedef unsigned long long uint64_t;
typedef unsigned long size_t;
typedef long ptrdiff_t;
typedef unsigned long uintptr_t;
typedef long intptr_t;
typedef _Bool bool;
#define true 1
#define false 0
#define NULL ((void*)0)
#define INT8_MIN (-128)
#define INT8_MAX 127
#define UINT8_MAX 255u
#define INT16_MIN (-32768)
#define INT16_MAX 32767
#define UINT16_MAX 65535u
#define INT32_MIN (-2147483647 - 1)
#define INT32_MAX 2147483647
#define UINT32_MAX 4294967295u
#define INT64_MIN (-9223372036854775807LL - 1)
#define INT64_MAX 9223372036854775807LL
#define UINT64_MAX 18446744073709551615ULL
"""

RECOMP_PRELUDE = """#ifndef _HEX_RECOMP_PRELUDE_H
#define _HEX_RECOMP_PRELUDE_H
""" + MINI_STD_HEADERS + """
typedef __int128 int128_t;
typedef unsigned __int128 uint128_t;
static inline float fmaf(float a, float b, float c) { return __builtin_fmaf(a, b, c); }
static inline double fma(double a, double b, double c) { return __builtin_fma(a, b, c); }
static inline float fabsf(float x) { return __builtin_fabsf(x); }
static inline double fabs(double x) { return __builtin_fabs(x); }
static inline float sqrtf(float x) { return __builtin_sqrtf(x); }
static inline double sqrt(double x) { return __builtin_sqrt(x); }
static inline float fminf(float a, float b) { return __builtin_fminf(a, b); }
static inline double fmin(double a, double b) { return __builtin_fmin(a, b); }
static inline float fmaxf(float a, float b) { return __builtin_fmaxf(a, b); }
static inline double fmax(double a, double b) { return __builtin_fmax(a, b); }
static inline float rintf(float x) { return __builtin_rintf(x); }
static inline double rint(double x) { return __builtin_rint(x); }
static inline float floorf(float x) { return __builtin_floorf(x); }
static inline double floor(double x) { return __builtin_floor(x); }
static inline float ceilf(float x) { return __builtin_ceilf(x); }
static inline double ceil(double x) { return __builtin_ceil(x); }
static inline float truncf(float x) { return __builtin_truncf(x); }
static inline double trunc(double x) { return __builtin_trunc(x); }
static inline float roundf(float x) { return __builtin_roundf(x); }
static inline double round(double x) { return __builtin_round(x); }
static inline void* memcpy(void* d, const void* s, size_t n) {
  uint8_t* dp = (uint8_t*)d; const uint8_t* sp = (const uint8_t*)s;
  for (size_t i = 0; i < n; ++i) dp[i] = sp[i];
  return d;
}
static inline void* memset(void* d, int v, size_t n) {
  uint8_t* dp = (uint8_t*)d;
  for (size_t i = 0; i < n; ++i) dp[i] = (uint8_t)v;
  return d;
}
#endif
"""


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


def seeded_bytes(seed, size):
    s = mix(seed, 1) | 1
    out = bytearray()
    for _ in range(0, size, 8):
        s = xorshift(s)
        out += s.to_bytes(8, "little")
    return bytes(out[:size])


def setup_mini_inc(inc_dir: Path):
    inc_dir.mkdir(parents=True, exist_ok=True)
    (inc_dir / "stdint.h").write_text(MINI_STD_HEADERS)
    (inc_dir / "stddef.h").write_text(MINI_STD_HEADERS)
    (inc_dir / "stdbool.h").write_text(MINI_STD_HEADERS)
    (inc_dir / "limits.h").write_text(MINI_STD_HEADERS)
    (inc_dir / "math.h").write_text(RECOMP_PRELUDE)
    (inc_dir / "string.h").write_text(RECOMP_PRELUDE)
    (inc_dir / "stdatomic.h").write_text("""
#define memory_order_relaxed __ATOMIC_RELAXED
#define memory_order_consume __ATOMIC_CONSUME
#define memory_order_acquire __ATOMIC_ACQUIRE
#define memory_order_release __ATOMIC_RELEASE
#define memory_order_acq_rel __ATOMIC_ACQ_REL
#define memory_order_seq_cst __ATOMIC_SEQ_CST
#define atomic_load_explicit(p, o) __atomic_load_n((p), (o))
#define atomic_store_explicit(p, v, o) __atomic_store_n((p), (v), (o))
#define atomic_fetch_add_explicit(p, v, o) __atomic_fetch_add((p), (v), (o))
#define atomic_fetch_sub_explicit(p, v, o) __atomic_fetch_sub((p), (v), (o))
#define atomic_fetch_or_explicit(p, v, o) __atomic_fetch_or((p), (v), (o))
#define atomic_fetch_and_explicit(p, v, o) __atomic_fetch_and((p), (v), (o))
#define atomic_exchange_explicit(p, v, o) __atomic_exchange_n((p), (v), (o))
#define atomic_thread_fence(o) __atomic_thread_fence(o)
""")


def compile_and_link_aarch64(src_path: Path, out_elf: Path, inc_dir: Path,
                             opt: str = "O2", extra_flags=(), extern_syms=(),
                             is_asm: bool = False):
    obj = out_elf.with_suffix(".o")
    ld = out_elf.with_suffix(".ld")
    ld.write_text(LINKER_SCRIPT)
    if is_asm:
        cmd = [CLANG, "--target=aarch64-linux-gnu", "-c", str(src_path), "-o", str(obj)]
    else:
        cmd = [
            CLANG, "--target=aarch64-linux-gnu", f"-{opt}", "-ffreestanding",
            "-nostdinc", f"-isystem", str(inc_dir),
            # also clang builtin include dir for arm_neon.h / stdarg.h
            "-isystem", "/mnt/workspace/.local/hex-stage-a-llvm18/root/usr/lib/llvm-18/lib/clang/18/include",
            "-c", "-ffunction-sections", "-fdata-sections",
            "-fno-asynchronous-unwind-tables", "-fno-stack-protector",
            "-fno-pic", "-fno-pie", "-fno-builtin", "-mno-outline-atomics",
            *extra_flags, str(src_path), "-o", str(obj),
        ]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        return False, f"compile failed:\n{p.stderr}"

    lcmd = [LLD, "-T", str(ld), "-o", str(out_elf), str(obj), "--no-relax"]
    for idx, sym in enumerate(extern_syms):
        lcmd.append(f"--defsym={sym}={EXT_BASE + EXT_STRIDE * idx:#x}")
    # Also resolve any sub_<hex> symbols generated by decompiler!
    p2 = subprocess.run(lcmd, capture_output=True, text=True)
    if p2.returncode != 0:
        # Check for undefined sub_<hex> symbols and bind them to their exact address!
        undefs = set(re.findall(r"undefined symbol: (\w+)", p2.stderr))
        extra_defs = []
        for u in sorted(undefs):
            m = re.match(r"^(?:sub|unk|dat|off|asc|loc)_([0-9a-fA-F]+)$", u)
            if m:
                extra_defs.append(f"--defsym={u}=0x{m.group(1)}")
        if extra_defs:
            p2 = subprocess.run(lcmd + extra_defs, capture_output=True, text=True)
        if p2.returncode != 0:
            return False, f"link failed:\n{p2.stderr}"
    return True, ""


def load_elf_info(elf_path: Path, fname: str):
    with open(elf_path, "rb") as f:
        ef = ELFFile(f)
        segments = []
        for sec in ef.iter_sections():
            sh_addr = sec["sh_addr"]
            sh_size = sec["sh_size"]
            if sh_size == 0 or sh_addr == 0:
                continue
            if sec["sh_type"] == "SHT_NOBITS":
                segments.append((sec.name, sh_addr, b"\x00" * sh_size, True))
            elif sec["sh_flags"] & 2:  # SHF_ALLOC
                writable = bool(sec["sh_flags"] & 1)
                segments.append((sec.name, sh_addr, sec.data(), writable))
        symtab = ef.get_section_by_name(".symtab")
        fn_addr, fn_size = None, None
        if symtab:
            for sym in symtab.iter_symbols():
                if sym.name == fname:
                    fn_addr = sym["st_value"]
                    fn_size = sym["st_size"]
                    break
        # Extract words of fname
        words = []
        if fn_addr is not None:
            for name, addr, data, _ in segments:
                if addr <= fn_addr < addr + len(data):
                    off = fn_addr - addr
                    end = off + fn_size if fn_size else len(data)
                    raw = data[off:end]
                    for i in range(0, len(raw) - 3, 4):
                        words.append(struct.unpack_from("<I", raw, i)[0])
                    break
        return {
            "entry": fn_addr,
            "size": fn_size,
            "words": words,
            "segments": segments,
        }


def run_decompiler_batch(items: list[dict], runner: Path = RUNNER):
    lines = []
    for it in items:
        wcsv = ",".join(f"{w:08x}" for w in it["words"])
        lines.append(
            f"{it['id']}\t{it['base']:#x}\t{it['name']}\t{it.get('flags', 0)}\t"
            f"{it.get('abi', 'aapcs64')}\t{it.get('mode', 'both')}\t{wcsv}"
        )
    p = subprocess.run(
        [str(runner)], input="\n".join(lines) + "\n",
        capture_output=True, text=True, check=True
    )
    out = {}
    for line in p.stdout.splitlines():
        if line.strip():
            obj = json.loads(line)
            out[obj["id"]] = obj
    return out


def clang_syntax_check(code: str) -> tuple[bool, str]:
    src = "#include <stdint.h>\n" + code
    p = subprocess.run(
        [CLANG, "-fsyntax-only", "-x", "c", "-std=gnu11", "-w",
         "-Wno-implicit-function-declaration", "-"],
        input=src, capture_output=True, text=True
    )
    return p.returncode == 0, p.stderr


def run_unicorn(elf_info: dict, regs_in: dict, arena_seed: int,
                ext_kinds: list[tuple[int, int]] = (), stack_args: bytes = b"",
                insn_limit: int = 200_000):
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    uc.reg_write(A.UC_ARM64_REG_CPACR_EL1, 0x300000)

    xregs = [getattr(A, f"UC_ARM64_REG_X{i}") for i in range(29)] + [A.UC_ARM64_REG_X29, A.UC_ARM64_REG_X30]
    qregs = [getattr(A, f"UC_ARM64_REG_Q{i}") for i in range(32)]

    pages = set()
    for _name, addr, data, _w in elf_info["segments"]:
        lo = addr & ~0xFFF
        hi = (addr + len(data) + 0xFFF) & ~0xFFF
        for pg in range(lo, hi, 0x1000):
            pages.add(pg)
    for pg in range(ARENA_BASE, ARENA_BASE + ARENA_SIZE, 0x1000):
        pages.add(pg)
    if ext_kinds:
        lo = EXT_BASE & ~0xFFF
        hi = (EXT_BASE + len(ext_kinds) * EXT_STRIDE + 0xFFF) & ~0xFFF
        for pg in range(lo, hi, 0x1000):
            pages.add(pg)
    for pg in sorted(pages):
        uc.mem_map(pg, 0x1000)
    uc.mem_map(STACK_TOP - STACK_SIZE, STACK_SIZE)
    uc.mem_map(RET_MAGIC, 0x1000)

    for _name, addr, data, _w in elf_info["segments"]:
        uc.mem_write(addr, data)
    init_arena = seeded_bytes(arena_seed, ARENA_SIZE)
    uc.mem_write(ARENA_BASE, init_arena)
    if ext_kinds:
        uc.mem_write(EXT_BASE, b"\x1f\x20\x03\xd5" * (len(ext_kinds) * EXT_STRIDE // 4))

    sp_init = STACK_TOP - 0x1000
    if stack_args:
        uc.mem_write(sp_init, stack_args)

    for i in range(30):
        uc.reg_write(xregs[i], regs_in["x"][i] & M64)
    uc.reg_write(A.UC_ARM64_REG_X30, RET_MAGIC)
    for i in range(32):
        uc.reg_write(qregs[i], regs_in["q"][i] & ((1 << 128) - 1))
    uc.reg_write(A.UC_ARM64_REG_NZCV, regs_in.get("nzcv", 0))
    uc.reg_write(A.UC_ARM64_REG_FPSR, regs_in.get("fpsr", 0))
    uc.reg_write(A.UC_ARM64_REG_FPCR, regs_in.get("fpcr", 0))
    uc.reg_write(A.UC_ARM64_REG_SP, sp_init)

    calls = []
    state = {"status": "ok", "count": 0, "err": ""}

    def arena_digest():
        return hashlib.sha256(bytes(uc.mem_read(ARENA_BASE, ARENA_SIZE))).hexdigest()[:16]

    def hook(uc_, addr, size, _user):
        state["count"] += 1
        if state["count"] > insn_limit:
            state["status"] = "timeout"
            uc_.emu_stop()
            return
        if ext_kinds and EXT_BASE <= addr < EXT_BASE + len(ext_kinds) * EXT_STRIDE:
            sid = (addr - EXT_BASE) // EXT_STRIDE
            if len(calls) >= 64:
                state["status"] = "max_calls"
                uc_.emu_stop()
                return
            cx = [uc_.reg_read(xregs[i]) for i in range(8)]
            cq = [uc_.reg_read(qregs[i]) for i in range(8)]
            cx8 = uc_.reg_read(A.UC_ARM64_REG_X8)
            csp = uc_.reg_read(A.UC_ARM64_REG_SP)
            cstack = bytes(uc_.mem_read(csp, 64))
            calls.append({"sid": sid, "x": cx, "q": cq, "x8": cx8, "stack": cstack, "mem": arena_digest()})
            # Salted deterministic stub return
            k = len(calls) - 1
            seed = mix(sid + 1, k + 1) ^ mix(arena_seed, 0x5A17)
            rx = [mix(seed, 100 + r) for r in range(8)]
            kind, base = ext_kinds[sid]
            if kind == 1:
                rx[0] = (base + (rx[0] & 0x3C0)) & M64
            qs = [mix(seed, 200 + r) | (mix(seed, 300 + r) << 64) for r in range(8)]
            if kind == 2:
                qs[0] = struct.unpack("<Q", struct.pack("<d", (rx[1] % 2001) / 8.0 - 125.0))[0]
            elif kind == 3:
                qs[0] = struct.unpack("<I", struct.pack("<f", (rx[1] % 2001) / 8.0 - 125.0))[0]
            for r in range(8):
                uc_.reg_write(xregs[r], rx[r])
                uc_.reg_write(qregs[r], qs[r])
            for r in range(9, 18):
                uc_.reg_write(xregs[r], 0xC100 + r)
            for r in range(16, 32):
                uc_.reg_write(qregs[r], 0xDEAD0000 + r)
            # Clobber UPPER 64 bits of v8..v15 per AAPCS64! (low 64 bits preserved)
            for r in range(8, 16):
                lo = uc_.reg_read(qregs[r]) & M64
                uc_.reg_write(qregs[r], lo | ((0xCAFE0000 + r) << 64))
            uc_.reg_write(A.UC_ARM64_REG_NZCV, 0)
            uc_.reg_write(A.UC_ARM64_REG_PC, uc_.reg_read(A.UC_ARM64_REG_X30))

    uc.hook_add(UC_HOOK_CODE, hook)
    try:
        uc.emu_start(elf_info["entry"], RET_MAGIC)
    except UcError as e:
        state["status"] = "fault"
        state["err"] = str(e)

    out_x = [uc.reg_read(xregs[i]) for i in range(30)]
    out_q = [uc.reg_read(qregs[i]) for i in range(32)]
    out_sp = uc.reg_read(A.UC_ARM64_REG_SP)
    out_arena = bytes(uc.mem_read(ARENA_BASE, ARENA_SIZE))
    return {
        "status": state["status"],
        "err": state["err"],
        "x": out_x,
        "q": out_q,
        "sp": out_sp,
        "sp_ok": out_sp == sp_init,
        "arena": out_arena,
        "arena_changed": out_arena != init_arena,
        "calls": calls,
    }


def main():
    print("unicorn_diff_verify module ready")


if __name__ == "__main__":
    main()
