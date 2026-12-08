"""Subjects: an original AArch64 function plus everything needed to run it.

A subject is built from C source with a known prototype (ground truth for
observability) or from raw machine words with an explicitly declared
prototype. The original executes at its real link address so PC-relative
code (ADR/ADRP, BL to externals) behaves exactly as the decompiler saw it.
"""
from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from . import toolchain as tc
from .abi import Proto, parse_proto
from .elf import read_elf
from .plan import Image


@dataclass
class Subject:
    id: str
    name: str
    proto: Proto
    words: list
    entry: int
    images: list
    externs: list = field(default_factory=list)  # [(name, Proto|None)]
    source: str | None = None
    opt: str | None = None
    meta: dict = field(default_factory=dict)

    def ext_kinds(self):
        out = []
        for _name, p in self.externs:
            kind = 0
            if p is not None:
                kind = {"ptr": 1, "f64": 2, "f32": 3}.get(p.ret, 0)
            out.append((kind, tc.ARENA_BASE + 0x400))
        return out

    def ext_index(self, name: str):
        for i, (n, _p) in enumerate(self.externs):
            if n == name:
                return i
        return None

    def digest(self) -> str:
        h = hashlib.sha256()
        h.update(json.dumps({"words": self.words, "entry": self.entry, "proto": self.proto.to_json(),
                             "externs": [(n, p.to_json() if p else None) for n, p in self.externs]},
                            sort_keys=True).encode())
        for im in self.images:
            h.update(im.addr.to_bytes(8, "little") + im.kind.to_bytes(1, "little") + im.data)
        return h.hexdigest()


class BuildError(RuntimeError):
    def __init__(self, stage, detail):
        super().__init__(f"{stage}: {detail}")
        self.stage = stage
        self.detail = detail


EXTERN_DECL_RE = re.compile(r"^\s*extern\s+[^;(]+\b(\w+)\s*\([^;]*\)\s*;", re.M)


def extern_protos_from_source(src: str) -> dict:
    out = {}
    for m in EXTERN_DECL_RE.finditer(src):
        decl = m.group(0)
        try:
            out[m.group(1)] = parse_proto(decl.strip().rstrip(";"))
        except ValueError:
            out[m.group(1)] = None
    return out


def arena_image() -> Image:
    return Image(tc.ARENA_BASE, b"\0" * tc.ARENA_SIZE, 2)


def build_from_source(sid: str, source: str, fname: str, opt: str, workdir: Path,
                      proto: Proto | None = None, extra_cflags=()) -> Subject:
    workdir.mkdir(parents=True, exist_ok=True)
    src = workdir / "orig.c"
    src.write_text(source)
    obj = workdir / "orig.o"
    p = tc.compile_c(src, obj, opt, extra=extra_cflags)
    if p.rc:
        raise BuildError("original-compile", p.err[-2000:])
    undefined = read_elf(obj).undefined()
    protos = extern_protos_from_source(source)
    externs = [(n, protos.get(n)) for n in undefined]
    elf_path = workdir / "orig.elf"
    p = tc.link_original(obj, elf_path, [n for n, _ in externs])
    if p.rc:
        raise BuildError("original-link", p.err[-2000:])
    elf = read_elf(elf_path)
    sym = elf.symbol(fname)
    if sym is None or sym.size == 0:
        raise BuildError("original-symbol", f"{fname} not found")
    code = elf.read(sym.value, sym.size)
    words = [int.from_bytes(code[i:i + 4], "little") for i in range(0, len(code), 4)]
    images = []
    for s in elf.sections:
        if not s.alloc or s.size == 0:
            continue
        data = b"\0" * s.size if s.nobits else s.data
        images.append(Image(s.addr, data, 0 if s.executable else 1))
    images = _merge_images(images)
    images.append(arena_image())
    if proto is None:
        proto = proto_from_source(source, fname)
    return Subject(sid, fname, proto, words, sym.value, images, externs, source, opt,
                   {"size": sym.size})


def _merge_images(images):
    """Merge adjacent data sections into one image (bss/data share pages)."""
    images = sorted(images, key=lambda i: i.addr)
    out = []
    for im in images:
        if out and out[-1].kind == im.kind == 1 and im.addr <= out[-1].addr + len(out[-1].data) + 4096:
            prev = out[-1]
            gap = im.addr - (prev.addr + len(prev.data))
            if gap >= 0:
                prev.data = prev.data + b"\0" * gap + im.data
                continue
        out.append(Image(im.addr, bytes(im.data), im.kind))
    return out


def proto_from_source(source: str, fname: str) -> Proto:
    m = re.search(r"(^|\n)\s*(?:static\s+|inline\s+)*([\w\s\*]+?\b" + re.escape(fname) + r"\s*\([^)]*\))\s*\{",
                  source)
    if not m:
        raise BuildError("prototype", f"cannot find definition of {fname}")
    return parse_proto(m.group(2))


def build_from_words(sid: str, words: list, proto: Proto, name: str, entry: int = tc.TEXT_BASE,
                     externs=None) -> Subject:
    code = b"".join(w.to_bytes(4, "little") for w in words)
    images = [Image(entry, code, 0), arena_image()]
    return Subject(sid, name, proto, list(words), entry, images, list(externs or []))


def build_from_asm(sid: str, asm: str, proto: Proto, workdir: Path, externs=()) -> Subject:
    """Assemble a raw AArch64 instruction sequence as the original."""
    workdir.mkdir(parents=True, exist_ok=True)
    s = workdir / "orig.s"
    s.write_text(".text\n.globl dut\n.type dut,%function\ndut:\n  " + "\n  ".join(asm.splitlines())
                 + "\n.size dut, .-dut\n")
    obj = workdir / "orig.o"
    p = tc.run(["clang", *tc.clang_target_args(), "-c", str(s), "-o", str(obj)])
    if p.rc:
        raise BuildError("asm", p.err[-2000:])
    undefined = read_elf(obj).undefined()
    ext = [(n, dict(externs).get(n)) for n in undefined]
    elf_path = workdir / "orig.elf"
    p = tc.link_original(obj, elf_path, [n for n, _ in ext])
    if p.rc:
        raise BuildError("original-link", p.err[-2000:])
    elf = read_elf(elf_path)
    sym = elf.symbol("dut")
    code = elf.read(sym.value, sym.size)
    words = [int.from_bytes(code[i:i + 4], "little") for i in range(0, len(code), 4)]
    images = [Image(sec.addr, sec.data if not sec.nobits else b"\0" * sec.size, 0 if sec.executable else 1)
              for sec in elf.sections if sec.alloc and sec.size]
    images = _merge_images(images) + [arena_image()]
    return Subject(sid, "dut", proto, words, sym.value, images, ext, asm, None, {"size": sym.size})
