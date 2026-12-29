#pragma once

#include <hex_core/hex_core.hpp>

namespace hex::decompiler::ir {

// REG-MACHO-DELETE-BIND (wasm-first-migration.test.mjs). Stripped images can
// have empty nlist names. Follow the actual ARM64 stub to a chained bind,
// never a nearby name, a caller's register mask or an unchained pointer.
// The host copies only the requested file ranges. Reparse on each pass.
class MachoDisplayImports {
 public:
  struct Range { uint32_t offset, size; };
  struct Row { uint64_t target; uint32_t offset, length; };
  static constexpr uint32_t header_limit = 65536, payload_limit = 1024 * 1024;
  enum Part { Stubs, Pointers, Fixups, Symbols, Indirect, Strings, Parts };

  uint32_t run(const uint8_t* head, uint32_t size, Row* rows, uint32_t count,
               Range* request, const uint8_t* bytes, uint32_t length) {
    *this = {};
    if (!head || !rows || !count || count > 32 || !request || size < 32 ||
        !parse(head, size)) return 0;

    // REG-MACHO-MIXED-CALL (wasm-first-migration, idx 621): BL local;
    // B __ZdlPv. Only the second target is a stub. Validate each import
    // separately, keeping the image and chain checks common to all rows.
    bool has_stub = false;
    for (uint32_t i = 0; i < count; ++i) {
      rows[i].offset = rows[i].length = 0;
      has_stub |= stub(rows[i].target);
    }
    if (!has_stub) return 0;
    uint32_t total = 0;
    for (uint32_t i = 0; i < Parts; ++i) {
      const Range r = ranges_[i];
      if (r.size > payload_limit - total) return 0;
      if (bytes && total + r.size <= length) part_[i] = bytes + total;
      total += r.size;
      request[i] = r;
    }
    if (!bytes) return total;
    if (length != total || !parse_chains()) return 0;
    bool resolved = false;
    for (uint32_t i = 0; i < count; ++i) {
      if (!stub(rows[i].target)) continue;
      resolve(rows[i]);
      resolved |= rows[i].length != 0;
    }
    return resolved ? total : 0;
  }

  StringView symbol(const Row& row) const {
    return {reinterpret_cast<const char*>(part_[Fixups] + (row.offset - ranges_[Fixups].offset)), row.length};
  }

 private:
  enum Library : uint8_t { Other, Cxx, Objc, System, Swift };
  Library libraries_[254]{};
  Range ranges_[Parts]{};
  const uint8_t* part_[Parts]{};
  uint64_t image_ = 0, stubs_ = 0, data_ = 0, got_ = 0, got_end_ = 0;
  uint32_t stub_index_ = 0, got_index_ = 0, data_index_ = 0, segments_ = 0;
  uint32_t page_size_ = 0, pages_ = 0, starts_ = 0, imports_ = 0, names_ = 0, count_ = 0;

  static uint32_t u16(const uint8_t* p) { return p[0] | (uint32_t(p[1]) << 8); }
  static uint32_t u32(const uint8_t* p) { return u16(p) | (u16(p + 2) << 16); }
  static uint64_t u64(const uint8_t* p) { return u32(p) | (uint64_t(u32(p + 4)) << 32); }
  static StringView text(const uint8_t* p, uint32_t n) {
    for (uint32_t i = 0; i < n && i < 96; ++i)
      if (!p[i]) return {reinterpret_cast<const char*>(p), i};
    return {};
  }
  static bool fits(uint64_t off, uint64_t size, uint64_t end) {
    return off <= end && size <= end - off;
  }
  bool stub(uint64_t va) const {
    return va >= stubs_ && va - stubs_ < ranges_[Stubs].size && (va - stubs_) % 12 == 0;
  }

  bool parse(const uint8_t* h, uint32_t size) {
    const uint32_t type = u32(h + 12), commands = u32(h + 16);
    if (u32(h) != 0xfeedfacf || u32(h + 4) != 0x0100000c ||
        (type != 2 && type != 6 && type != 8) || !(u32(h + 24) & 0x80) ||
        u32(h + 20) > header_limit - 32 || u32(h + 20) > size - 32) return false;
    const uint32_t end = 32 + u32(h + 20);
    uint32_t off = 32, ordinal = 0;
    uint64_t link = 0, link_end = 0, prev_va = 0, prev_file = 0;
    bool have_text = false, have_data = false;
    for (uint32_t i = 0; i < commands; ++i) {
      if (end - off < 8) return false;
      const auto* c = h + off;
      const uint32_t cmd = u32(c), len = u32(c + 4);
      if (len < 8 || (len & 7) || len > end - off) return false;
      off += len;
      if (cmd == 0x19) {  // LC_SEGMENT_64, require unique ordered mappings
        if (len < 72 || u32(c + 64) * 80ull != len - 72) return false;
        const uint64_t va = u64(c + 24), mem = u64(c + 32), file = u64(c + 40), bytes = u64(c + 48);
        if (va < prev_va || !fits(va, mem, UINT64_MAX) || bytes > mem ||
            !fits(file, bytes, size) || (bytes && file < prev_file)) return false;
        prev_va = va + mem;
        if (bytes) prev_file = file + bytes;
        const auto seg = text(c + 8, 16);
        if (seg == "__TEXT") {
          if (have_text || file || bytes < end || u32(c + 60) != 5) return false;
          have_text = true;
          image_ = va;
        } else if (seg == "__DATA_CONST") {
          if (have_data || u32(c + 60) != 3 || !(u32(c + 68) & 0x10)) return false;
          have_data = true;
          data_ = va;
          data_index_ = segments_;
        } else if (seg == "__LINKEDIT") {
          if (link || !file || u32(c + 60) != 1) return false;
          link = file;
          link_end = file + bytes;
        }
        ++segments_;
        if (seg != "__TEXT" && seg != "__DATA_CONST") continue;
        uint64_t previous = va;
        for (uint32_t j = 72; j < len; j += 80) {
          const auto* s = c + j;
          const uint64_t addr = u64(s + 32), n = u64(s + 40);
          if (text(s + 16, 16) != seg || addr < previous || !fits(addr, n, va + mem)) return false;
          previous = addr + n;
          const auto name = text(s, 16);
          if (name != "__stubs" && name != "__got") continue;
          if (!n || !fits(addr - va, n, bytes) || file + (addr - va) != u32(s + 48) ||
              u32(s + 56) || u32(s + 60)) return false;
          if (name == "__stubs") {
            if (stubs_ || seg != "__TEXT" || (addr & 3) || n % 12 || u32(s + 72) != 12 ||
                (u32(s + 64) & 0x800000ffu) != 0x80000008u || u32(s + 48) < end) return false;
            stubs_ = addr;
            stub_index_ = u32(s + 68);
            ranges_[Stubs] = {u32(s + 48), uint32_t(n)};
          } else {
            if (got_ || seg != "__DATA_CONST" || ((addr | n) & 7) || u32(s + 64) != 6) return false;
            got_ = addr;
            got_end_ = addr + n;
            got_index_ = u32(s + 68);
            // Include fixups earlier on the page, before the first GOT slot.
            ranges_[Pointers] = {uint32_t(file), uint32_t(got_end_ - va)};
          }
        }
      } else if (cmd == 0x80000034u) {
        if (len != 16 || ranges_[Fixups].size || u32(c + 12) < 28) return false;
        ranges_[Fixups] = {u32(c + 8), u32(c + 12)};
      } else if (cmd == 2) {
        if (len != 24 || ranges_[Symbols].size || !u32(c + 12) || u32(c + 12) > size / 16) return false;
        ranges_[Symbols] = {u32(c + 8), u32(c + 12) * 16};
        ranges_[Strings] = {u32(c + 16), u32(c + 20)};
      } else if (cmd == 11) {
        if (len != 80 || ranges_[Indirect].size || !u32(c + 60) || u32(c + 60) > size / 4) return false;
        ranges_[Indirect] = {u32(c + 56), u32(c + 60) * 4};
      } else if (cmd == 12 || cmd == 0x80000018u || cmd == 0x8000001fu ||
                 cmd == 0x80000023u || cmd == 0x20) {
        if (len < 24 || ++ordinal > 253 || u32(c + 8) < 24 || u32(c + 8) >= len) return false;
        const auto lib = text(c + u32(c + 8), len - u32(c + 8));
        if (lib == "/usr/lib/libc++.1.dylib") libraries_[ordinal] = Cxx;
        if (lib == "/usr/lib/libobjc.A.dylib") libraries_[ordinal] = Objc;
        if (lib == "/usr/lib/libSystem.B.dylib") libraries_[ordinal] = System;
        if (lib == "/usr/lib/swift/libswiftCore.dylib") libraries_[ordinal] = Swift;
      }
    }
    if (off != end || !stubs_ || !got_ || !link || !ranges_[Fixups].size ||
        (!!ranges_[Symbols].size != !!ranges_[Indirect].size) ||
        (!!ranges_[Symbols].size != !!ranges_[Strings].size)) return false;
    for (unsigned i = Fixups; i < Parts; ++i) {
      const auto r = ranges_[i];
      if (!r.size) continue;
      if (r.offset < link || !fits(r.offset, r.size, link_end)) return false;
      for (unsigned j = Fixups; j < i; ++j)
        if (r.offset < ranges_[j].offset + ranges_[j].size &&
            ranges_[j].offset < r.offset + r.size) return false;
    }
    return true;
  }

  bool parse_chains() {
    const auto* f = part_[Fixups];
    const auto n = ranges_[Fixups].size;
    const uint32_t start = u32(f + 4);
    imports_ = u32(f + 8);
    names_ = u32(f + 12);
    count_ = u32(f + 16);
    // Version 0, DYLD_CHAINED_IMPORT, uncompressed symbols. Addends,
    // authenticated pointers and multiple chains per page are not assumed.
    if (u32(f) || u32(f + 20) != 1 || u32(f + 24) || names_ >= n ||
        !fits(imports_, 4ull * count_, names_) || start < 28 ||
        !fits(start, 4ull + 4ull * segments_, imports_) || u32(f + start) != segments_) return false;
    const uint32_t rel = u32(f + start + 4 + 4 * data_index_);
    if (rel < 4 + 4 * segments_ || !fits(start + uint64_t(rel), 22, imports_)) return false;
    const auto* seg = f + start + rel;
    const uint32_t size = u32(seg);
    page_size_ = u16(seg + 4);
    pages_ = u16(seg + 20);
    starts_ = start + rel + 22;
    return (page_size_ == 4096 || page_size_ == 16384) && u16(seg + 6) == 6 &&
           data_ >= image_ && u64(seg + 8) == data_ - image_ && !u32(seg + 16) &&
           size >= 22 + 2 * pages_ && fits(start + rel, size, imports_);
  }

  bool bound(uint32_t offset) const {
    const auto page = offset / page_size_;
    if (page >= pages_) return false;
    uint32_t at = u16(part_[Fixups] + starts_ + 2 * page);
    const auto slot = offset % page_size_;
    const auto* p = part_[Pointers] + page * page_size_;
    // REG-MACHO-DELETE-BIND: identical bind bits in an unvisited GOT word
    // are inert. Walk the actual chain using its four-byte stride.
    while (at <= slot && !(at & 7)) {
      const auto next = uint32_t((u64(p + at) >> 51) & 0xfff) * 4;
      if (next && (next % 8 || at + next > page_size_ - 8)) return false;
      if (at == slot) return true;
      if (!next) break;
      at += next;
    }
    return false;
  }

  static Library provider(StringView name) {
    if (name == "__ZdlPv" || name == "__ZdaPv" || name == "__Znwm" || name == "__Znam") return Cxx;
    // REG-MACHO-RUNTIME-ARGS (test_verified_macho_imports): BL _memcpy
    // needs X0..X2 from libSystem. Neither the same name in another dylib
    // nor an arbitrary objc_ or swift_ prefix establishes a prototype.
    if (name == "_objc_storeStrong" || name == "_objc_loadWeakRetained" ||
        name == "_objc_release" || name == "_objc_retain" || name == "_objc_alloc" ||
        name == "_objc_retainBlock" || name == "_objc_autoreleaseReturnValue" ||
        name == "_objc_retainAutoreleasedReturnValue" || name == "_objc_retainAutorelease" ||
        name == "_objc_autorelease" || name == "_objc_enumerationMutation" ||
        name == "_objc_copyWeak" || name == "_objc_initWeak" || name == "_objc_storeWeak" ||
        name == "_objc_destroyWeak" || name == "_objc_sync_enter" || name == "_objc_sync_exit") return Objc;
    if (name == "_swift_getWitnessTable" || name == "_swift_bridgeObjectRelease" ||
        name == "_swift_bridgeObjectRetain" || name == "_swift_retain" || name == "_swift_release" ||
        name == "_swift_unknownObjectRetain" || name == "_swift_unknownObjectRelease" ||
        name == "_swift_allocObject" || name == "_swift_deallocObject" ||
        name == "_swift_deallocClassInstance" || name == "_swift_beginAccess" ||
        name == "_swift_endAccess") return Swift;
    if (name == "___stack_chk_fail" || name == "__Unwind_Resume" || name == "___assert_rtn" ||
        name == "_dispatch_async" || name == "_malloc" || name == "_calloc" || name == "_free" ||
        name == "_bzero" || name == "_memcpy" || name == "_memmove" || name == "_memset" ||
        name == "_memcmp" || name == "_strcmp" || name == "_strlen") return System;
    return Other;
  }

  bool corroborated(uint32_t index, uint32_t slot, Library lib, StringView name, uint32_t ordinal) const {
    // REG-MACHO-DELETE-BIND: global new/delete may use WEAK_LOOKUP (-3).
    // Require both indirect entries to name the same undefined external
    // with a libc++ ordinal. Never take a special ordinal as a dylib index.
    const bool replaceable = ordinal == 0xfd && lib == Cxx;
    if (!replaceable && (ordinal > 0xf0 || libraries_[ordinal] != lib)) return false;
    if (!ranges_[Symbols].size) return !replaceable;
    const uint64_t a = uint64_t(stub_index_) + index, b = uint64_t(got_index_) + slot;
    if (a == b || a >= ranges_[Indirect].size / 4 || b >= ranges_[Indirect].size / 4) return false;
    const auto symbol = u32(part_[Indirect] + 4 * a);
    if (symbol >= ranges_[Symbols].size / 16 || symbol != u32(part_[Indirect] + 4 * b)) return false;
    const auto* entry = part_[Symbols] + 16 * symbol;
    if (entry[4] != 1 || entry[5] || u64(entry + 8) || entry[7] > 0xf0 ||
        libraries_[entry[7]] != lib || (!replaceable && entry[7] != ordinal)) return false;
    const auto pos = u32(entry);
    if (pos >= ranges_[Strings].size) return false;
    const auto* str = part_[Strings] + pos;
    return !*str || text(str, ranges_[Strings].size - pos) == name;
  }

  void resolve(Row& row) const {
    const auto delta = uint32_t(row.target - stubs_);
    const auto* p = part_[Stubs] + delta;
    const auto adrp = u32(p), ldr = u32(p + 4);
    if ((adrp & 0x9f00001f) != 0x90000010 || (ldr & 0xffc003ff) != 0xf9400210 ||
        u32(p + 8) != 0xd61f0200) return; // ADRP X16; LDR X16,[X16,#off]; BR X16
    const auto imm = ((adrp >> 29) & 3) | ((adrp >> 3) & 0x1ffffc);
    const int64_t displacement = (int64_t(imm ^ 0x100000) - 0x100000) * 4096 +
                                 ((ldr >> 10) & 0xfff) * 8;
    const uint64_t page = row.target & ~4095ull;
    const uint64_t addr = page + displacement;
    if ((displacement < 0 ? addr > page : addr < page) || addr < got_ || addr >= got_end_) return;
    const auto offset = uint32_t(addr - data_);
    if (!bound(offset)) return;
    const auto word = u64(part_[Pointers] + offset);
    const auto index = uint32_t(word & 0xffffff);
    if (!(word >> 63) || (word & 0x0007ffffff000000ull) || index >= count_) return;
    const auto* fixes = part_[Fixups];
    const auto bind = u32(fixes + imports_ + index * 4);
    const auto start = names_ + (bind >> 9);
    if ((bind & 0x100) || start >= ranges_[Fixups].size) return;
    const auto name = text(fixes + start, ranges_[Fixups].size - start);
    const auto lib = provider(name);
    if (lib == Other || !corroborated(delta / 12, uint32_t((addr - got_) / 8), lib, name, bind & 255)) return;
    row.offset = ranges_[Fixups].offset + start;
    row.length = uint32_t(name.size());
  }
};

}  // namespace hex::decompiler::ir
