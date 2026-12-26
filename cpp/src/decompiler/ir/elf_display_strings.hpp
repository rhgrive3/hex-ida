#pragma once

#include <hex_core/hex_core.hpp>

namespace hex::decompiler::ir {

// REG-ELF-DISPLAY-STRINGS (tests/decompiler/global-data-display.test.mjs).
// A linked image merges anonymous C strings and binary constants in .rodata.
// Borrow the file only for this display request. Do not use a virtual address
// as a file offset, or trust a string search hit as evidence of storage.
class ElfDisplayStrings {
 public:
  explicit ElfDisplayStrings(hex::Span<const uint8_t> file) : file_(file) {
    if (!file.data() || file.size() < 64u || file.size() > 1024u * 1024u ||
        get(0, 4) != 0x464c457fu || get(4, 3) != 0x010102u || get(18, 2) != 183u || get(20, 4) != 1u ||
        (get(16, 2) != 2u && get(16, 2) != 3u) || get(52, 2) != 64u ||
        get(54, 2) != 56u || get(58, 2) != 64u) return;
    ph_ = get(32);
    sh_ = get(40);
    pc_ = get(56, 2);
    sc_ = get(60, 2);
    const uint64_t names = get(62, 2);
    if (!pc_ || pc_ > 256u || sc_ > 1024u || !names || names >= sc_ ||
        ph_ < 64u || sh_ < 64u || !fits(ph_, 56u * pc_) || !fits(sh_, 64u * sc_)) return;
    const uint64_t table = sh_ + names * 64u;
    if (get(table + 4u, 4) != 3u) return;
    names_ = get(table + 24u);
    size_ = get(table + 32u);
    valid_ = fits(names_, size_);
  }

  bool valid() const { return valid_; }

  hex::StringView at(uint64_t addr) {
    if (!valid_ || !addr || ++checks_ > 64u) return {};
    for (uint64_t i = 1; i < sc_; ++i) {
      const uint64_t s = sh_ + 64u * i;
      const uint64_t base = get(s + 16u), size = get(s + 32u), off = get(s + 24u);
      const uint64_t flags = get(s + 8u);
      if (addr < base || addr - base >= size || !(flags & 2u)) continue;
      // SHT_PROGBITS, SHF_ALLOC, optionally SHF_MERGE/STRINGS. Never
      // executable, writable, compressed, TLS, zero-fill or debug storage.
      if (get(s + 4u, 4) != 1u || (flags & ~0x32ULL) || !fits(off, size) ||
          size > UINT64_MAX - base || !rodata(get(s, 4))) return {};
      const uint64_t start = off + (addr - base);
      // The second overlapping load of "attack at dawn" starts seven
      // bytes in. Do not invent a second literal from that interior suffix.
      if (start != off && file_[start - 1u]) return {};
      bool word = false;
      for (uint64_t j = 0; j < 256u && start + j < off + size; ++j) {
        const uint8_t c = file_[start + j];
        if (!c) {
          // Player{100, 3, ...} starts with 'd',0,0,0. Require the same
          // minimum run as the string index, plus a real terminator.
          if (j < 4u || !word || !immutable(s, addr, addr + j + 1u, start)) return {};
          return {reinterpret_cast<const char*>(file_.data() + start), static_cast<size_t>(j)};
        }
        if ((c < 32u && c != '\r' && c != '\n' && c != '\t') || c > 126u) return {};
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '%') word = true;
      }
      return {};
    }
    return {};
  }

 private:
  bool fits(uint64_t off, uint64_t len) const { return off <= file_.size() && len <= file_.size() - off; }
  // Each record and its containing table have already passed fits().
  uint64_t get(uint64_t off, unsigned bytes = 8u) const {
    uint64_t v = 0;
    for (unsigned i = 0; i < bytes; ++i) v |= uint64_t{file_[off + i]} << (8u * i);
    return v;
  }
  bool rodata(uint64_t idx) const {
    if (idx >= size_) return false;
    const char* name = reinterpret_cast<const char*>(file_.data() + names_ + idx);
    const hex::StringView rest(name, static_cast<size_t>(size_ - idx));
    return rest.starts_with({".rodata\0", 8}) || rest.starts_with({".rodata.str1.", 13});
  }
  static bool overlaps(uint64_t base, uint64_t len, uint64_t lo, uint64_t hi) {
    return len && base < hi && (base >= lo || lo - base < len);
  }

  bool immutable(uint64_t section, uint64_t lo, uint64_t hi, uint64_t start) {
    bool mapped = false, dynamic = false;
    for (uint64_t i = 0; i < pc_; ++i) {
      const uint64_t p = ph_ + i * 56u;
      const uint64_t type = get(p, 4), off = get(p + 8u), va = get(p + 16u);
      const uint64_t filesz = get(p + 32u), memsz = get(p + 40u);
      if (type == 2u) {  // PT_DYNAMIC: reject text relocations and packed relocation formats.
        if (dynamic || !fits(off, filesz) || filesz % 16u || filesz > 65536u) return false;
        dynamic = true;
        bool ended = false;
        for (uint64_t at = off; at < off + filesz; at += 16u) {
          const uint64_t tag = get(at);
          if (!tag) { ended = true; break; }
          if (tag == 22u || (tag == 30u && (get(at + 8u) & 4u)) || tag == 36u ||
              tag == 0x6000000fu || tag == 0x60000011u) return false;
        }
        if (!ended) return false;
      }
      if (type != 1u || !overlaps(va, memsz, lo, hi)) continue;
      // AArch64 linkers can share an RX LOAD between .text and .rodata.
      // The section must be non-executable and the unique LOAD read-only.
      const uint64_t align = get(p + 48u);
      if (align > 1u && ((align & (align - 1u)) || (va % align) != (off % align))) return false;
      if (mapped || (get(p + 4u, 4) & 6u) != 4u || !fits(off, filesz) || filesz > memsz ||
          memsz > UINT64_MAX - va || lo < va || hi - va > filesz || off + (lo - va) != start) return false;
      mapped = true;
    }
    if (!mapped) return false;
    for (uint64_t i = 1; i < sc_; ++i) {
      const uint64_t s = sh_ + 64u * i, kind = get(s + 4u, 4);
      const uint64_t off = get(s + 24u), size = get(s + 32u);
      if (s != section && (get(s + 8u) & 2u) && overlaps(get(s + 16u), size, lo, hi)) return false;
      if (kind == 19u) return false; // SHT_RELR
      const bool sym = kind == 2u || kind == 11u;
      if (!sym && kind != 4u && kind != 9u) continue;
      const uint64_t stride = kind == 9u ? 16u : 24u;
      if (!fits(off, size) || get(s + 56u) != stride || size % stride || size / stride > remaining_) return false;
      remaining_ -= size / stride;
      for (uint64_t at = off; at < off + size; at += stride) {
        if (sym) {
          // Even a printable prefix of a named object is still data.
          if (!get(at + 6u, 2) || (file_[at + 4u] & 15u) != 1u) continue;
          const uint64_t len = get(at + 16u);
          if (overlaps(get(at + 8u), len ? len : 1u, lo, hi)) return false;
        } else {
          // Include TLSDESC's second word and unbounded COPY destinations.
          const uint64_t dest = get(at);
          if (overlaps(dest, 16u, lo, hi) || (get(at + 8u, 4) == 1024u && dest < hi)) return false;
        }
      }
    }
    return true;
  }

  hex::Span<const uint8_t> file_;
  uint64_t ph_ = 0, sh_ = 0, pc_ = 0, sc_ = 0, names_ = 0, size_ = 0;
  uint64_t remaining_ = 262144u;
  uint32_t checks_ = 0;
  bool valid_ = false;
};

}  // namespace hex::decompiler::ir
