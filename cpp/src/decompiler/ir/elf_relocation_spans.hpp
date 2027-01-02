#pragma once
#include <stdint.h>

namespace hex::decompiler::ir::elf_relocations {
using U = uint32_t;
using V = uint64_t;

// #10321 (REG-ELF-AUTH-TLSDESC, test_wasm_batch_native): a guard slot
// at 0x380 overlaps both plain and authenticated descriptors at 0x378.
constexpr U fixed_width(U machine, U kind) {
  return (machine == 183 && (kind == 1031 || kind == 1043)) ||
         (machine == 62 && kind == 36) ? 16 : 8;
}

constexpr bool is_copy(U machine, U kind) {
  return (machine == 183 && kind == 1024) || (machine == 62 && kind == 5);
}

// #10321 (REG-ELF-LOADER-TABLES / REG-ELF-WRITE-SPAN). The host gathers
// current ELF records and referenced symbol sizes. Classify and expand one
// bounded chunk at a time. A zero exclusive end encodes 2^64, including
// unbounded COPYs. See ABI.md and tests/ir-v2-elf-relocation.test.mjs.
inline int32_t scan(U* packet, U bytes, U count, U machine) {
  if (bytes < 24 || !count || count > (bytes-24)/32 || machine > 65535) return -1;
  const U type = packet[0], prefix = packet[1];
  if ((type != 4 && type != 9 && type != 19) || prefix > count ||
      packet[2] > 1 || packet[3] || (type == 19 ? prefix : packet[2])) return -1;
  auto load = [](const U* p) { return V(p[0]) | (V(p[1]) << 32); };
  auto store = [](U* p, V v) { p[0] = U(v); p[1] = U(v >> 32); };
  bool have_cursor = packet[2] != 0;
  V cursor = load(packet+4);
  U* spans = packet+6+8*count;
  const U capacity = (bytes-24-32*count)/16;
  U used = 0;
  auto append = [&](V start, V end) {
    if (used && start && load(spans+4*used-2) == start) {
      store(spans+4*used-2, end);
      return true;
    }
    if (used == capacity) return false;
    store(spans+4*used, start);
    store(spans+4*used+2, end);
    ++used;
    return true;
  };
  for (U i = 0; i < count; ++i) {
    U* row = packet+6+8*i;
    const V start = load(row);
    const U kind = row[2], index = row[3];
    if (row[6] > 1) return -1;
    row[7] = 0;
    if (type == 19) {
      // RELR bitmap bits 1..63 cover 63 subsequent words. Clear bits
      // advance the cursor too. Never let it wrap into the first page.
      if (!(start & 1)) {
        if (start > UINT64_MAX-7) return -2;
        cursor = start+8;
        have_cursor = true;
        if (!append(start,cursor)) return -1;
      } else {
        if (!have_cursor || !cursor || cursor > UINT64_MAX-503) return -2;
        V address = cursor;
        for (V bits = start >> 1; bits; bits >>= 1, address += 8)
          if ((bits & 1) && !append(address,address+8)) return -1;
        cursor += 504;
      }
      continue;
    }
    const bool arm = machine == 183, x86 = machine == 62;
    const bool relative = !index && ((arm && kind == 1027) || (x86 && kind == 8));
    // Even R_NONE in a REL(A)COUNT prefix may be written by the loader.
    if (i < prefix && !relative) return -2;
    if (row[6] || !kind) continue;
    if ((!arm && !x86) || start > UINT64_MAX-7) return -2;
    if (type == 4 && relative) {
      row[7] = 1;
      continue;
    }
    const V width = is_copy(machine,kind) ? (index ? load(row+4) : 0) : fixed_width(machine,kind);
    if (width && width-1 > UINT64_MAX-start) return -2;
    if (!append(start,width ? start+width : 0)) return -1;
    // REL lacks an explicit addend and can supply neither kind of binding.
    if (type == 4 && index && ((arm && (kind == 1025 || kind == 1026 || kind == 257)) ||
        (x86 && (kind == 6 || kind == 7 || kind == 1)))) row[7] = 2;
  }
  packet[2] = have_cursor;
  store(packet+4,cursor);
  return int32_t(used);
}
} // namespace hex::decompiler::ir::elf_relocations
