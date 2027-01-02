#pragma once

#include <hex_core/hex_core.hpp>

namespace hex::decompiler::ir {

// Large images stay in the host. The resolver requests only the ELF
// metadata and candidate windows that it needs. Each retry revalidates
// all offsets from scratch and borrows no pointers across asynchronous I/O.
struct ElfDisplayRanges {
  struct Piece { uint64_t offset; uint32_t size, packed; };
  static constexpr uint32_t capacity = 1024;
  uint32_t have, want;
  Piece pieces[capacity];
};
static_assert(sizeof(ElfDisplayRanges) == 8u + 16u * ElfDisplayRanges::capacity);

// REG-ELF-DISPLAY-STRINGS (tests/decompiler/global-data-display.test.mjs).
// A linked image merges anonymous C strings and binary constants in .rodata.
// Borrow the file only for this display request. Do not use a virtual address
// as a file offset, or trust a string search hit as evidence of storage.
class ElfDisplayStrings {
 public:
  explicit ElfDisplayStrings(hex::Span<const uint8_t> file, uint64_t size = 0,
                             ElfDisplayRanges* ranges = nullptr)
      : file_(file), file_size_(ranges ? size : file.size()), ranges_(ranges) {
    if (!file.data() || file.size() < 64u || file.size() > 1024u * 1024u || !window(0, 64) ||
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
    const auto* ph = window(ph_, 56u * pc_);
    const auto* sh = window(sh_, 64u * sc_);
    if (!ph || !sh) return;
    const uint64_t table = sh_ + names * 64u;
    if (get(table + 4u, 4) != 3u) return;
    names_ = get(table + 24u);
    size_ = get(table + 32u);
    if (!size_ || !window(names_, size_)) return;
    // PT_DYNAMIC is small. Symbol and relocation tables can dwarf the
    // image metadata and are streamed separately once candidates exist.
    bool ready = true;
    for (uint64_t i = 0; i < pc_; ++i) {
      const uint64_t p = ph_ + i * 56u;
      if (get(p, 4) == 2u && !window(get(p + 8u), get(p + 32u))) ready = false;
    }
    valid_ = ready;
  }

  bool valid() const { return valid_; }

  // Contiguous linked images only. Return the exact local zero-fill size or 0.
  uint32_t nobits_object(uint64_t addr, uint32_t width);

  static constexpr uint32_t max_notes = 512;

  // The raw AST requires an independent literal start. A referenced
  // address in a line note may also name a linker-merged suffix.
  hex::StringView at(uint64_t addr, bool for_notes = false, hex::StringView use = {},
                     bool printf_operand = false) {
    if (!valid_ || !addr || ++checks_ > (for_notes ? max_notes : 64u)) return {};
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
      const uint64_t prefix = !for_notes && start != off ? 1u : 0u;
      const uint64_t left = off + size - start;
      const auto* bytes = window(start - prefix, prefix + (left < 256u ? left : 256u));
      if (!bytes || (prefix && bytes[0])) return {};
      bytes += prefix;
      bool word = false;
      const uint64_t limit = left < 256u ? left : 256u;
      for (uint64_t j = 0; j < limit; ++j) {
        const uint8_t c = bytes[j];
        if (!c) {
          if (!word || (!for_notes && j < (printf_operand ? 2u : 4u))) return {};
          if (j == 1u && (!single_char_argument(use) || !single_char_storage(s, bytes, limit))) return {};
          if (!immutable(s, addr, addr + j + 1u, start)) return {};
          // AST operands are resolved independently. Note candidates
          // are provisional until checked together in the runtime.
          uint64_t span[] = {addr, j + 1u};
          if (!for_notes && (!check_tables(span, 1u) || !span[1])) return {};
          return {reinterpret_cast<const char*>(bytes), static_cast<size_t>(j)};
        }
        if (c >= 0x80u) {
          // A suffix must itself start at a UTF-8 character boundary.
          // Reject overlong, truncated, surrogate and out-of-range forms
          // and characters that can change source line or text direction.
          if (!for_notes || c < 0xc2u || c > 0xf4u) return {};
          const unsigned n = c < 0xe0u ? 1u : c < 0xf0u ? 2u : 3u;
          if (j + n >= limit) return {};
          uint32_t cp = c & (0x3fu >> n);
          for (unsigned k = 0; k < n; ++k) {
            const uint8_t next = bytes[++j];
            if ((next & 0xc0u) != 0x80u) return {};
            cp = (cp << 6u) | (next & 0x3fu);
          }
          if (cp < (n == 1u ? 0xa0u : n == 2u ? 0x800u : 0x10000u) ||
              (cp >= 0xd800u && cp <= 0xdfffu) || cp > 0x10ffffu ||
              (cp >= 0x2028u && cp <= 0x202eu) || (cp >= 0x2066u && cp <= 0x2069u)) return {};
          word = true;
          continue;
        }
        if ((c < 32u && c != '\r' && c != '\n' && c != '\t') || c == 127u) return {};
        if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '%' ||
            (for_notes && c >= '0' && c <= '9')) word = true;
      }
      return {};
    }
    return {};
  }

  // Charge the record budget once per table for the entire note batch.
  // A contiguous image is filtered here. For a sparse image the same
  // filter runs in chunks after the host has read all requested spans.
  bool check_tables(uint64_t* spans, uint32_t count) {
    if (ranges_ && ranges_->want != ranges_->have) return true;
    for (uint64_t i = 1; i < sc_; ++i) {
      const uint64_t s = sh_ + 64u * i;
      const uint32_t kind = static_cast<uint32_t>(get(s + 4u, 4));
      const uint64_t stride = record_size(kind);
      if (!stride) continue;
      const uint64_t off = get(s + 24u), size = get(s + 32u);
      if (!size) continue;
      if (!fits(off, size) || get(s + 56u) != stride || size % stride ||
          size / stride > remaining_) return false;
      remaining_ -= size / stride;
      if (ranges_) {
        if (ranges_->want >= ElfDisplayRanges::capacity) return false;
        ranges_->pieces[ranges_->want++] = {off, static_cast<uint32_t>(size), kind};
      } else if (!filter_table(kind, file_.data() + off, static_cast<uint32_t>(size), spans, count)) {
        return false;
      }
    }
    return true;
  }

  // A chunk contains whole ELF64 records. Visit each record once for
  // every candidate in the view, removing hits even in the final chunk.
  static bool filter_table(uint32_t kind, const uint8_t* bytes, uint32_t size,
                           uint64_t* spans, uint32_t count) {
    const uint32_t stride = record_size(kind);
    if (!stride || size % stride) return false;
    for (uint32_t at = 0; at < size; at += stride) {
      const uint8_t* p = bytes + at;
      uint64_t dest, len;
      bool copy = false;
      if (kind == 2u || kind == 11u) {
        if (!(p[6] | p[7]) || (p[4] & 15u) != 1u) continue;
        dest = little(p + 8u, 8);
        len = little(p + 16u, 8);
        if (!len) len = 1;
      } else {
        // Include TLSDESC's second word and unbounded COPY destinations.
        dest = little(p, 8);
        len = 16u;
        copy = little(p + 8u, 4) == 1024u;
      }
      for (uint32_t i = 0; i < count; ++i) {
        const uint64_t lo = spans[i * 2u];
        uint64_t& n = spans[i * 2u + 1u];
        if (n && (n > UINT64_MAX - lo || overlaps(dest, len, lo, lo + n) || (copy && dest < lo + n))) n = 0;
      }
    }
    return true;
  }

 private:
  bool checked_dynamic_relas(uint64_t off, uint64_t size);
  // REG-ELF-DISPLAY-STRINGS: a location can occur in a declaration,
  // several different calls and an integer load. Only actual uses vote.
  // Every use must be a complete string operand. This permits a note,
  // never substitution of the pointer.
  enum class Use { ignored, text, other };

  // Recognize only simple statements emitted by the renderer. Never
  // search for a familiar function name within an arbitrary expression.
  // Unknown punctuation (including quotes and comments) fails closed.
  struct UseTokens {
    hex::StringView rest;

    static bool word_char(char c) {
      return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
             (c >= '0' && c <= '9') || c == '_' || c == '$';
    }

    hex::StringView peek() {
      while (rest.starts_with(" ") || rest.starts_with("\t")) rest = rest.substr(1);
      if (rest.empty()) return {};
      size_t n = 0;
      while (n < rest.size() && word_char(rest[n])) ++n;
      return rest.substr(0, n ? n : 1);
    }

    bool take(hex::StringView token) {
      if (peek() != token) return false;
      rest = rest.substr(token.size());
      return true;
    }

    hex::StringView word() {
      const auto token = peek();
      if (token.empty() || !word_char(token[0])) return {};
      rest = rest.substr(token.size());
      return token;
    }

    bool scalar() {
      return take("int") || take("int32_t") || take("uint32_t") ||
             take("int64_t") || take("uint64_t") || take("size_t");
    }

    bool operand(bool& marked) {
      unsigned groups = 0;
      while (take("(")) {
        if (take("char")) {
          take("const");
        } else if (take("const")) {
          if (!take("char")) return false;
        } else if (!take("void")) {
          ++groups;
          continue;
        }
        if (!take("*") || !take(")")) return false;
      }
      take("&");
      marked = take("\x01");
      if (!marked && word().empty()) return false;
      for (; groups; --groups) if (!take(")")) return false;
      return true;
    }
  };

  static Use classify_use(hex::StringView line) {
    if (line.size() > 256u) return Use::other;
    UseTokens t{line};
    // The legacy renderer also repeats the address in a trailing
    // comment. Ignore only a complete, uninitialized declaration.
    if (t.take("extern")) {
      t.take("unsigned");
      if (t.word().empty() || (!t.take("\x01") && t.word().empty())) return Use::other;
      if (t.take("[") && !t.take("]")) return Use::other;
      if (!t.take(";")) return Use::other;
      if (t.peek().empty()) return Use::ignored;
      if (t.rest.starts_with("/* hex: named global address ") &&
          t.rest.find("*/") == t.rest.size() - 2u) return Use::ignored;
      return Use::other;
    }

    // Optional return or assignment, followed by scalar result casts
    // and grouping. A member, qualified or indirect callee cannot match.
    if (!t.take("return")) {
      UseTokens lhs = t;
      lhs.scalar();
      if (!lhs.word().empty() && lhs.take("=")) t = lhs;
    }
    unsigned groups = 0;
    while (t.take("(")) {
      if (!t.scalar()) ++groups;
      else if (!t.take(")")) return Use::other;
    }
    const auto name = t.word();
    unsigned slots = 0;
    if (name == "puts" || name == "fputs" || name == "strlen" || name == "printf") slots = 1u;
    else if (name == "strcmp" || name == "strncmp") slots = 3u;
    else if (name == "fprintf" || name == "sprintf") slots = 2u;
    else if (name == "snprintf") slots = 4u;
    if (!slots || !t.take("(")) return Use::other;

    // Consume each operand completely before advancing a slot. Reject
    // subscripts, initializers, nested calls and other complex operands.
    bool text = false;
    do {
      bool marked = false;
      if (!t.operand(marked)) return Use::other;
      if (marked) text = (slots & 1u) != 0;
      slots >>= 1u;
    } while (t.take(","));
    if (!text || !t.take(")")) return Use::other;
    for (; groups; --groups) if (!t.take(")")) return Use::other;
    if (t.take("=") && (!t.take("=") || !t.take("0"))) return Use::other;
    t.take(";");
    return t.peek().empty() ? Use::text : Use::other;
  }

  static bool single_char_argument(hex::StringView uses) {
    bool seen = false;
    while (!uses.empty()) {
      const size_t end = uses.find('\x02');
      const auto kind = classify_use(uses.substr(0, end));
      if (kind == Use::other) return false;
      if (kind == Use::text) seen = true;
      if (end == hex::StringView::npos) break;
      uses = uses.substr(end + 1u);
    }
    return seen;
  }

  bool single_char_storage(uint64_t section, const uint8_t* bytes, uint64_t limit) {
    // Packed integer fields can start at any alignment.
    if (limit >= 4u && !bytes[2] && !bytes[3]) return false;
    if ((get(section + 8u) & 0x20u) && get(section + 56u) == 1u) return true;
    // Some linkers drop the string flags. Require an immediately
    // adjacent, independently terminated text run in that case.
    for (uint64_t i = 2u; i < limit; ++i) {
      const uint8_t c = bytes[i];
      if (!c) return i >= 6u;
      if (c < 32u || c > 126u) break;
    }
    return false;
  }

  static uint32_t record_size(uint32_t kind) {
    // SHT_REL, SHT_RELA, SHT_SYMTAB, SHT_DYNSYM.
    if (kind == 9u) return 16u;
    return kind == 4u || kind == 2u || kind == 11u ? 24u : 0u;
  }

  bool fits(uint64_t off, uint64_t len) const { return off <= file_size_ && len <= file_size_ - off; }

  const uint8_t* window(uint64_t off, uint64_t len) {
    if (!fits(off, len) || len > 1024u * 1024u) return nullptr;
    if (!ranges_) return file_.data() + off;
    const auto covers = [&](const ElfDisplayRanges::Piece& p) {
      return p.offset <= off && len <= p.size && off - p.offset <= p.size - len;
    };
    if (!cached_ || !covers(*cached_)) {
      cached_ = nullptr;
      for (uint32_t i = 0; i < ranges_->want; ++i) {
        const auto& p = ranges_->pieces[i];
        if (!covers(p)) continue;
        if (i >= ranges_->have || p.packed > file_.size() || p.size > file_.size() - p.packed) return nullptr;
        cached_ = &p;
        break;
      }
      if (!cached_) {
        if (ranges_->want < ElfDisplayRanges::capacity)
          ranges_->pieces[ranges_->want++] = {off, static_cast<uint32_t>(len), 0};
        return nullptr;
      }
    }
    return file_.data() + cached_->packed + (off - cached_->offset);
  }
  // Each record and its containing table have already passed fits().
  uint64_t get(uint64_t off, unsigned bytes = 8u) {
    const auto* p = window(off, bytes);
    return p ? little(p, bytes) : 0;
  }
  static uint64_t little(const uint8_t* p, unsigned bytes) {
    uint64_t v = 0;
    for (unsigned i = 0; i < bytes; ++i) v |= uint64_t{p[i]} << (8u * i);
    return v;
  }
  bool rodata(uint64_t idx) {
    if (idx >= size_) return false;
    const auto* table = window(names_, size_);
    if (!table) return false;
    const char* name = reinterpret_cast<const char*>(table + idx);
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
      if (s != section && (get(s + 8u) & 2u) && overlaps(get(s + 16u), get(s + 32u), lo, hi)) return false;
      if (kind == 19u) return false; // SHT_RELR
    }
    return true;
  }

  hex::Span<const uint8_t> file_;
  uint64_t file_size_;
  ElfDisplayRanges* ranges_;
  const ElfDisplayRanges::Piece* cached_ = nullptr;
  uint64_t ph_ = 0, sh_ = 0, pc_ = 0, sc_ = 0, names_ = 0, size_ = 0;
  uint64_t remaining_ = 262144u;
  uint32_t checks_ = 0;
  bool valid_ = false;
};

}  // namespace hex::decompiler::ir
