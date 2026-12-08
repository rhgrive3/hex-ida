"""Toolchain discovery, fingerprinting and build helpers.

Every verdict is bound to a fingerprint of the exact tools that produced it
(clang/lld/qemu versions, decompiler WASM hash, verifier source hash), so a
cached verdict is never reused across a different environment.
"""
from __future__ import annotations

import atexit
import functools
import hashlib
import os
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOL_ROOT = HERE.parent
REPO_ROOT = TOOL_ROOT.parent.parent.parent
RUNTIME_DIR = TOOL_ROOT / "runtime"
SYSROOT = os.environ.get("IV_SYSROOT", "/usr/aarch64-linux-gnu")
TARGET = "aarch64-linux-gnu"

# Fixed guest address map shared by original and recompiled executions.
TEXT_BASE = 0x10000000
DATA_BASE = 0x10100000
EXT_BASE = 0x10800000
EXT_STRIDE = 32
ARENA_BASE = 0x20000000
ARENA_SIZE = 0x4000
ARENA_PTR = ARENA_BASE + 0x2000

VERIFIER_VERSION = "hex-iv/1"


class ToolError(RuntimeError):
    pass


@dataclass
class Proc:
    rc: int
    out: bytes
    err: str
    timed_out: bool = False


def run(argv, cwd=None, timeout=60, input_bytes=None) -> Proc:
    try:
        p = subprocess.run(argv, cwd=cwd, input=input_bytes, capture_output=True, timeout=timeout)
        return Proc(p.returncode, p.stdout, p.stderr.decode("utf-8", "replace"))
    except subprocess.TimeoutExpired as e:
        return Proc(-9, e.stdout or b"", (e.stderr or b"").decode("utf-8", "replace"), True)


def need(tool: str) -> str:
    path = shutil.which(tool)
    if not path:
        raise ToolError(f"required tool not found: {tool}")
    return path


@functools.lru_cache(maxsize=None)
def tool_versions() -> dict:
    def first_line(argv):
        try:
            p = subprocess.run(argv, capture_output=True, timeout=20)
            return (p.stdout or p.stderr).decode().splitlines()[0].strip()
        except Exception as e:  # noqa: BLE001 - recorded, never silently ignored
            return f"unavailable: {e}"
    versions = {
        "clang": first_line(["clang", "--version"]),
        "ld.lld": first_line(["ld.lld", "--version"]),
        "qemu-aarch64": first_line(["qemu-aarch64", "--version"]),
        "sysroot": SYSROOT if Path(SYSROOT).exists() else "missing",
    }
    try:
        import unicorn  # noqa: F401
        versions["unicorn"] = unicorn.__version__
    except Exception:  # noqa: BLE001
        versions["unicorn"] = "missing"
    try:
        import z3
        versions["z3"] = z3.get_version_string()
    except Exception:  # noqa: BLE001
        versions["z3"] = "missing"
    return versions


@functools.lru_cache(maxsize=None)
def verifier_source_hash() -> str:
    h = hashlib.sha256()
    for p in sorted(list(HERE.rglob("*.py")) + list(RUNTIME_DIR.rglob("*")) + [TOOL_ROOT / "decompile-bridge.mjs"]):
        if p.is_file() and "__pycache__" not in p.parts:
            h.update(p.relative_to(TOOL_ROOT).as_posix().encode())
            h.update(p.read_bytes())
    return h.hexdigest()


def file_sha256(path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def fingerprint(wasm_path) -> dict:
    return {
        "verifier": VERIFIER_VERSION,
        "verifierSource": verifier_source_hash(),
        "tools": tool_versions(),
        "wasmSha256": file_sha256(wasm_path),
    }


def clang_target_args() -> list[str]:
    return [f"--target={TARGET}", f"--sysroot={SYSROOT}"]


def compile_c(src: Path, obj: Path, opt: str, extra=(), timeout=60) -> Proc:
    argv = ["clang", *clang_target_args(), "-c", f"-{opt}", "-ffunction-sections", "-fdata-sections",
            "-fno-asynchronous-unwind-tables", "-fno-stack-protector", "-fno-pic", "-fno-pie",
            "-fno-builtin", "-mno-outline-atomics", *extra, str(src), "-o", str(obj)]
    return run(argv, timeout=timeout)


def _private_temp(prefix):
    path = tempfile.mkdtemp(prefix=prefix)
    owner = os.getpid()
    def cleanup():
        if os.getpid() == owner:
            shutil.rmtree(path, ignore_errors=True)
    atexit.register(cleanup)
    return path


@functools.lru_cache(maxsize=1)
def private_build_dir():
    return _private_temp("hex-iv-build-")


@functools.lru_cache(maxsize=None)
def runtime_objects(build_dir: str) -> tuple[str, str]:
    """Build (once per content hash) the shared AArch64 runtime objects."""
    h = hashlib.sha256()
    for name in ("iv_runtime.c", "iv_trampoline.S"):
        h.update((RUNTIME_DIR / name).read_bytes())
    h.update(repr(tool_versions()).encode())
    # Never trust executable/object files from a previous process or a
    # writable shared output directory. The parent warms this process-local
    # cache before forking workers, so normal batch builds are still shared.
    out = Path(_private_temp(f"hex-iv-runtime-{h.hexdigest()[:16]}-"))
    rt_o, tr_o = out / "iv_runtime.o", out / "iv_trampoline.o"
    if not rt_o.exists():
        p = run(["clang", *clang_target_args(), "-c", "-O2", "-fno-pie", "-fno-pic",
                 str(RUNTIME_DIR / "iv_runtime.c"), "-o", str(rt_o)])
        if p.rc:
            raise ToolError("runtime build failed:\n" + p.err)
    if not tr_o.exists():
        p = run(["clang", *clang_target_args(), "-c", str(RUNTIME_DIR / "iv_trampoline.S"), "-o", str(tr_o)])
        if p.rc:
            raise ToolError("trampoline build failed:\n" + p.err)
    return str(rt_o), str(tr_o)


def link_harness(build_dir: str, out_exe: Path, extra_objs=(), defsyms: dict | None = None) -> Proc:
    rt_o, tr_o = runtime_objects(build_dir)
    argv = ["clang", *clang_target_args(), "-fuse-ld=lld", "-static", "-no-pie", "-o", str(out_exe),
            rt_o, tr_o, *map(str, extra_objs)]
    for k, v in (defsyms or {}).items():
        argv.append(f"-Wl,--defsym,{k}={v}")
    return run(argv, timeout=120)


ORIGINAL_LINKER_SCRIPT = f"""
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


def link_original(obj: Path, out_elf: Path, extern_names: list[str]) -> Proc:
    script = out_elf.with_suffix(".ld")
    script.write_text(ORIGINAL_LINKER_SCRIPT)
    argv = ["ld.lld", "-T", str(script), "-o", str(out_elf), str(obj), "--no-relax"]
    for k, name in enumerate(extern_names):
        argv.append(f"--defsym={name}={EXT_BASE + EXT_STRIDE * k:#x}")
    return run(argv, timeout=60)


def run_qemu(exe: Path, plan: Path, timeout=120) -> Proc:
    return run(["qemu-aarch64", str(exe), str(plan)], timeout=timeout)
