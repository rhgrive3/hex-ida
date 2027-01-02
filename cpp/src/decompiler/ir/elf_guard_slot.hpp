#pragma once

#include <stdint.h>
#include "elf_relocation_spans.hpp"

namespace hex::decompiler::ir {

// REG-ELF-GOT-LOADER (ir-v2-elf-relocation.test.mjs). For he-022 the
// SHT_RELA record for 0x1ffe8 can be copied aside and the real DT_RELA
// changed to RELATIVE. A section-only check would still print &__stack_chk_guard.
// Require the loader to consume the very same record, symbol and name.
class ElfGuardSlot {
  using U = uint32_t;
  using V = uint64_t;
  const uint8_t* file;
  U size;
  V ph = 0, count = 0, strings = 0, string_size = 0;

  V get(V p, U n = 8) const {
    if (p > size || n > size - p) return UINT64_MAX;
    V value = 0;
    for (U i = 0; i < n; ++i) value |= V(file[p+i]) << (8*i);
    return value;
  }

  // Zero means no valid non-header mapping, including shorter aliases.
  V mapped(V addr, V n) const {
    if (!addr || !n || n > UINT64_MAX - addr) return 0;
    V result = 0;
    for (V i = 0; i < count; ++i) {
      const V p = ph + i*56;
      if (get(p,4) != 1) continue;
      const V start = get(p+16), mem = get(p+40), off = get(p+8), bytes = get(p+32);
      const V align = get(p+48);
      if (align > 1 && ((align & (align-1)) || start%align != off%align)) return 0;
      if (mem > UINT64_MAX - start || bytes > mem || off > size || bytes > size - off) return 0;
      if (!mem || start >= addr+n || start+mem <= addr) continue;
      if (result || addr < start || addr+n > start+bytes) return 0;
      result = off + (addr-start);
      if (result < 64) return 0;
    }
    return result;
  }

  template<unsigned N>
  bool name(V index, const char (&expected)[N]) const {
    if (!index || index > string_size || N > string_size-index) return false;
    for (U i = 0; i < N; ++i) if (file[strings+index+i] != expected[i]) return false;
    return true;
  }

  bool version(V need, V n, V index, V provider) const {
    if (!n || n > 64 || index < 2 || index >= 0x8000) return false;
    bool found = false;
    for (V i = 0; i < n; ++i) {
      const V p = mapped(need,16);
      if (!p || get(p,2) != 1 || get(p+8,4) != 16) return false;
      const V entries = get(p+2,2), span = 16*(1+entries);
      if (!entries || entries > 64 || !mapped(need,span) ||
          get(p+12,4) != (i+1 == n ? 0 : span)) return false;
      for (V j = 1; j <= entries; ++j) {
        const V aux = p+16*j;
        if (get(aux+12,4) != (j == entries ? 0 : 16)) return false;
        const V other = get(aux+6,2);
        if ((other & 0x7fff) != index) continue;
        if (found || other != index || get(p+4,4) != provider || get(aux,4) != 0x06969197 ||
            get(aux+4,2) || !name(get(aux+8,4),"GLIBC_2.17")) return false;
        found = true;
      }
      need += span;
    }
    return found;
  }

 public:
  ElfGuardSlot(const uint8_t* bytes, U length) : file(bytes), size(length) {}

  bool verify(V slot, U relocation, U symbol, U spelling, bool require_loader) {
    if (size < 64 || get(0,6) != 0x0102464c457fULL || get(18,2) != 183 ||
        (get(16,2) != 2 && get(16,2) != 3) || get(54,2) != 56 ||
        !slot || slot%8 || slot > UINT64_MAX-8) return false;
    ph = get(32);
    count = get(56,2);
    if (ph < 64 || ph > size || !count || count > 256 || count*56 > size-ph) return false;
    V dynamic = 0, length = 0;
    for (V i = 0; i < count; ++i) {
      const V p = ph + 56*i, kind = get(p,4);
      if (kind == 3) require_loader = true;
      if (kind != 2) continue;
      length = get(p+32);
      if (dynamic || !length || length%16 || length > 65536 || length > get(p+40)) return false;
      dynamic = mapped(get(p+16),length);
      if (!dynamic || get(p+8) != dynamic) return false;
    }
    // REG-ELF-GOT-LOADER: a static executable cannot import the guard
    // through a stray section relocation. Only the manual ET_DYN section
    // view permits a missing loader, never a linked-image request.
    if (!dynamic) return !require_loader && get(16,2) == 3;
    V tags[24]{}, versions = 0, need = 0, needs = 0, relative = 0;
    V deps[64]{};
    U ndeps = 0;
    bool ended = false;
    for (V p = dynamic; p < dynamic+length; p += 16) {
      const V tag = get(p), value = get(p+8);
      if (!tag) { ended = true; break; }
      if (tag == 1) {
        if (ndeps == 64) return false;
        deps[ndeps++] = value;
        continue;
      }
      // Reject REL, RELR, Android packed tables and version definitions.
      if ((tag >= 17 && tag <= 19) || (tag >= 35 && tag <= 37) ||
          (tag >= 0x6000000f && tag <= 0x60000012) || tag == 0x6fffe000 ||
          tag == 0x6ffffffc || tag == 0x6ffffffd) return false;
      V* target = nullptr;
      if (tag == 2 || (tag >= 5 && tag <= 11) || tag == 20 || tag == 23) target = &tags[tag];
      if (tag == 0x6ffffff0) target = &versions;
      if (tag == 0x6ffffffe) target = &need;
      if (tag == 0x6fffffff) target = &needs;
      if (tag == 0x6ffffff9) target = &relative;
      if (target) {
        if (*target || !value) return false;
        *target = value;
      }
    }
    if (!ended || tags[9] != 24 || tags[11] != 24 || relative > tags[8]/24 ||
        !mapped(slot,8) || !versions || !need || !needs) return false;
    bool found = false;
    V index = 0;
    for (U table = 0; table < 2; ++table) {
      if (table && !tags[2] && !tags[20] && !tags[23]) break;
      const V n = tags[table ? 2 : 8], start = mapped(tags[table ? 23 : 7],n);
      if (!start || n%24 || n/24 > 65536 || (table && tags[20] != 7)) return false;
      for (V p = start; p < start+n; p += 24) {
        const V addr = get(p), kind = get(p+8,4);
        if (elf_relocations::is_copy(183,U(kind)) && addr < slot+8) return false; // COPY
        if (addr >= slot+8 || (addr < slot && slot-addr >= elf_relocations::fixed_width(183,U(kind)))) continue;
        if (table || found || p != relocation || p < start+24*relative ||
            addr != slot || kind != 1025 || get(p+16)) return false;
        found = true;
        index = get(p+12,4);
      }
    }
    if (!found || !index || !tags[6] || tags[6] > UINT64_MAX-index*24 ||
        mapped(tags[6]+index*24,24) != symbol || !symbol || versions > UINT64_MAX-index*2) return false;
    strings = mapped(tags[5],tags[10]);
    string_size = tags[10];
    const V s = get(symbol,4), ver = mapped(versions+index*2,2);
    if (!strings || !ver || strings+s != spelling || !name(s,"__stack_chk_guard")) return false;
    V provider = 0;
    for (U i = 0; i < ndeps; ++i) {
      if (!name(deps[i],"ld-linux-aarch64.so.1")) continue;
      if (provider) return false;
      provider = deps[i];
    }
    return provider && version(need,needs,get(ver,2),provider);
  }
};

} // namespace hex::decompiler::ir
