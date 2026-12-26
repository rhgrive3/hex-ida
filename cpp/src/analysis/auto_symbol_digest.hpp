#pragma once
#include "core/identity_engine.hpp"

namespace hex::analysis {
// Fingerprint schema v4 uses sorted JSON object keys. Stream the fixed
// sparse schema directly instead of building and sorting empty JS objects.
struct SparseDigest {
  uint64_t value = HEX_FNV64_OFFSET_BASIS;
  void bytes(const uint8_t* data, unsigned size) {
    value = hex_identity_fnv64_bytes(data,size,value);
  }
  template<unsigned N> void text(const char (&s)[N]) {
    bytes(reinterpret_cast<const uint8_t*>(s),N-1);
  }
  void component(bool present, uint64_t v) {
    if (!present) { text("null"); return; }
    uint8_t digits[18];
    digits[0]=digits[17]='"';
    for (unsigned i=16;i;--i,v>>=4) digits[i]="0123456789abcdef"[v&15];
    bytes(digits,18);
  }

  unsigned scalar(const uint8_t* data, unsigned length) {
    bytes(data,length);
    return 0; // JSON text whose input budget was already checked by the caller.
  }

  void byte(uint32_t c) {
    value = (value ^ c) * HEX_FNV64_PRIME;
  }

  // REG-SYMBOL-DIGEST (wasm-auto-recognition.test.mjs). The sparse schema
  // consumes UTF-8 JSON, not UTF-16 identity units. A lone surrogate must
  // contribute six ASCII characters, whereas a pair encodes one scalar.
  unsigned scalar(const uint16_t* data, unsigned length) {
    unsigned units = length + 2;
    byte('"');
    for (unsigned i = 0; i < length; ++i) {
      uint32_t c = data[i];
      if (c >= 0xd800 && c < 0xdc00 && i+1 < length &&
          data[i+1] >= 0xdc00 && data[i+1] < 0xe000) {
        c = 0x10000 + ((c-0xd800)<<10) + (data[++i]-0xdc00);
      }
      if (c == '"' || c == '\\') {
        byte('\\'); byte(c); ++units;
      } else if (c == 8 || c == 9 || c == 10 || c == 12 || c == 13) {
        byte('\\'); byte("btn fr"[c-8]); ++units;
      } else if (c < 32 || (c >= 0xd800 && c < 0xe000)) {
        byte('\\'); byte('u');
        for (int shift=12; shift>=0; shift-=4) byte("0123456789abcdef"[(c>>shift)&15]);
        units+=5;
      } else if (c < 128) {
        byte(c);
      } else {
        if (c >= 0x10000) {
          byte(0xf0 | (c>>18)); byte(0x80 | ((c>>12)&63));
        } else if (c >= 0x800) {
          byte(0xe0 | (c>>12));
        }
        byte((c < 0x800 ? 0xc0 : 0x80) | ((c>>6)&63));
        byte(0x80 | (c&63));
      }
    }
    byte('"');
    return units;
  }
};

template<class T>
inline uint64_t symbol_digest(const T* owner, unsigned cls, const T* prefix, unsigned desc,
                              const uint8_t* decimal, unsigned size, unsigned& units) {
  units = size;
  SparseDigest objc,swift,hash;
  if (cls) {
    objc.text(R"({"categories":[],"class":)");
    units += objc.scalar(owner,cls);
    objc.text(R"(,"ivars":[],"messageSendProfile":[],"methodKind":null,"protocols":[],"selector":null,"selectors":[]})");
  }
  if (desc) {
    swift.text(R"({"conformances":[],"metadata":[],"metadataAccessors":[],"runtimeCalls":[],"typeDescriptor":)");
    units += swift.scalar(prefix,desc);
    swift.text(R"(,"vtableUsage":[],"witnessUsage":[]})");
  }
  if (cls || desc) {
    hash.text(R"({"architecture":"unknown","components":{"calls":null,"cfgHash":null,"constants":null,"imports":null,"instructionBagHash":null,"instructionSequenceHash":null)");
    hash.text(R"(,"normalizedBytesHash":null,"normalizedOperandBagHash":null,"normalizedOperandsHash":null,"objc":)");
    hash.component(cls!=0,objc.value);
    hash.text(R"(,"semanticHash":null,"strings":null,"swift":)");
    hash.component(desc!=0,swift.value);
    hash.text(R"(},"size":)");
    hash.bytes(decimal,size);
    hash.text("}");
  }
  return hash.value;
}
} // namespace hex::analysis
