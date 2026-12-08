"""Minimal ELF64 little-endian reader (sections + symbols).

Only what the verifier needs: allocated sections with their addresses and
bytes, and defined/undefined symbols. Kept dependency-free on purpose so the
verifier runs wherever Python 3.10+ does.
"""
from __future__ import annotations

import struct
from dataclasses import dataclass


@dataclass
class Section:
    name: str
    addr: int
    size: int
    flags: int
    type: int
    data: bytes

    @property
    def alloc(self) -> bool:
        return bool(self.flags & 0x2)

    @property
    def writable(self) -> bool:
        return bool(self.flags & 0x1)

    @property
    def executable(self) -> bool:
        return bool(self.flags & 0x4)

    @property
    def nobits(self) -> bool:
        return self.type == 8


@dataclass
class Symbol:
    name: str
    value: int
    size: int
    kind: int  # STT_*
    bind: int
    shndx: int

    @property
    def defined(self) -> bool:
        return self.shndx != 0


class Elf:
    def __init__(self, blob: bytes):
        if blob[:4] != b"\x7fELF" or blob[4] != 2 or blob[5] != 1:
            raise ValueError("not an ELF64 little-endian file")
        self.blob = blob
        (self.e_type, self.e_machine, _v, self.entry, _phoff, shoff, _flags, _ehsize,
         _phentsize, _phnum, shentsize, shnum, shstrndx) = struct.unpack_from(
            "<HHIQQQIHHHHHH", blob, 16)
        raw = []
        for i in range(shnum):
            raw.append(struct.unpack_from("<IIQQQQIIQQ", blob, shoff + i * shentsize))
        strtab = raw[shstrndx]
        names = blob[strtab[4]:strtab[4] + strtab[5]]

        def cstr(tab: bytes, off: int) -> str:
            end = tab.index(b"\0", off)
            return tab[off:end].decode("utf-8", "replace")

        self.sections: list[Section] = []
        for (name, typ, flags, addr, off, size, link, info, align, entsize) in raw:
            data = b"" if typ == 8 else blob[off:off + size]
            self.sections.append(Section(cstr(names, name), addr, size, flags, typ, data))
        self.symbols: list[Symbol] = []
        for idx, (name, typ, flags, addr, off, size, link, info, align, entsize) in enumerate(raw):
            if typ != 2:  # SHT_SYMTAB
                continue
            strs = blob[raw[link][4]:raw[link][4] + raw[link][5]]
            for k in range(size // 24):
                st_name, st_info, _other, st_shndx, st_value, st_size = struct.unpack_from(
                    "<IBBHQQ", blob, off + k * 24)
                self.symbols.append(Symbol(cstr(strs, st_name), st_value, st_size,
                                           st_info & 0xF, st_info >> 4, st_shndx))

    def symbol(self, name: str) -> Symbol | None:
        for s in self.symbols:
            if s.name == name and s.defined:
                return s
        return None

    def undefined(self) -> list[str]:
        return sorted({s.name for s in self.symbols if s.name and not s.defined})

    def read(self, addr: int, size: int) -> bytes:
        for s in self.sections:
            if s.alloc and not s.nobits and s.addr <= addr and addr + size <= s.addr + s.size:
                o = addr - s.addr
                return s.data[o:o + size]
        raise KeyError(f"address {addr:#x}+{size} not in a loaded section")


def read_elf(path) -> Elf:
    with open(path, "rb") as fh:
        return Elf(fh.read())
