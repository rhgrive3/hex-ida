#include "string_scanner.hpp"

namespace {

static inline bool printable_code_point(uint32_t cp) {
  if (cp == 9u) return true;
  if (cp < 0x20u || (cp >= 0x7fu && cp <= 0x9fu)) return false;
  if (cp >= 0xd800u && cp <= 0xdfffu) return false;
  return cp <= 0x10ffffu;
}

// Returns ((cp << 3) | byte_len) on valid UTF-8 sequence, or 0 on invalid/truncated.
static inline uint32_t utf8_at_packed(const uint8_t* bytes, uint32_t p, uint32_t end) {
  const uint32_t b0 = bytes[p];
  if (b0 < 0x80u) return (b0 << 3u) | 1u;

  uint32_t n = 0u;
  uint32_t min_cp = 0u;
  uint32_t cp = 0u;
  if (b0 >= 0xc2u && b0 <= 0xdfu) {
    n = 2u;
    min_cp = 0x80u;
    cp = b0 & 0x1fu;
  } else if (b0 >= 0xe0u && b0 <= 0xefu) {
    n = 3u;
    min_cp = 0x800u;
    cp = b0 & 0x0fu;
  } else if (b0 >= 0xf0u && b0 <= 0xf4u) {
    n = 4u;
    min_cp = 0x10000u;
    cp = b0 & 0x07u;
  } else {
    return 0u;
  }

  if (n > end - p) return 0u;
  for (uint32_t i = 1u; i < n; ++i) {
    const uint32_t b = bytes[p + i];
    if ((b & 0xc0u) != 0x80u) return 0u;
    cp = (cp << 6u) | (b & 0x3fu);
  }
  if (cp < min_cp || cp > 0x10ffffu || (cp >= 0xd800u && cp <= 0xdfffu)) return 0u;
  return (cp << 3u) | n;
}

// REG-WIDE-POINTER-TEXT (tests/wide-text-plausibility.test.mjs): a table of
// pointers in __const reads as UTF-16 such as U+C792 U+9DCD U+0100. Each code
// unit is printable, but the scripts change with every letter. Returns one bit
// per script, 0 for signs that any text uses, and bit 31 for a code point that
// text rarely holds. worker-legacy.js mirrors this for the manual mode.
static inline uint32_t wide_script(uint32_t c) {
  constexpr uint32_t rare = 1u << 31u;
  if (c < 0xc0u) return 0u;
  if ((c & 0xfffeu) == 0xfffeu) return 3u << 30u;  // never a character: the -1 of a table
  if (c < 0x200u || (c >= 0x218u && c < 0x250u) || (c >= 0x1e00u && c < 0x1f00u)) return 1u;
  if (c < 0x250u) return rare;  // U+0200..0217 mark tones in Slavic studies only
  if (c < 0x370u) return 0u;    // phonetic letters and combining marks
  if (c < 0x400u || (c >= 0x1f00u && c < 0x2000u)) return 2u;
  if (c < 0x530u) return 4u;
  if (c < 0x590u) return 8u;
  if (c < 0x600u) return 16u;
  if (c < 0x700u || (c >= 0x750u && c < 0x780u) || (c >= 0xfb50u && c < 0xfe00u) || (c >= 0xfe70u && c < 0xfeffu)) return 32u;
  if (c >= 0x900u && c < 0xe00u) return 64u;
  if (c >= 0xe00u && c < 0xf00u) return 128u;
  if (c >= 0xf00u && c < 0x1000u) return 4096u;
  if (c >= 0x1000u && c < 0x10a0u) return 8192u;
  if (c >= 0x10a0u && c < 0x1100u) return 256u;
  if (c >= 0x1200u && c < 0x13a0u) return 16384u;
  if (c >= 0x1780u && c < 0x1800u) return 512u;
  if (c >= 0x2000u && c < 0x2c00u) return 0u;
  if ((c >= 0x3000u && c < 0x3040u && c != 0x3005u) || c == 0x30fbu) return 0u;  // brackets of Chinese, Japanese and Korean
  if (c >= 0xff00u && c < 0xff66u) return 0u;                  // full-width letters and signs
  if ((c >= 0x1100u && c < 0x1200u) || (c >= 0x3130u && c < 0x3190u) || (c >= 0xac00u && c < 0xd7a4u) ||
      (c >= 0xffa0u && c < 0xffddu)) return 1024u;
  if ((c >= 0x2e80u && c < 0xa000u) || (c >= 0xf900u && c < 0xfb00u) || (c >= 0xff66u && c < 0xffa0u) ||
      (c >= 0x20000u && c < 0x32000u)) return 2048u;
  if ((c >= 0xfe00u && c < 0xfe70u) || c == 0xfeffu || (c >= 0xffe0u && c < 0xffe7u) || c == 0xfffdu ||
      (c >= 0x1d400u && c < 0x1d800u) || (c >= 0x1f000u && c < 0x1fb00u) || (c >= 0xe0000u && c < 0xe01f0u)) return 0u;
  return rare;
}

struct WideScripts {
  uint32_t last = 0u, changes = 0u, rare = 0u, signs = 0u;
  void add(uint32_t c) {
    const uint32_t script = wide_script(c);
    if (!script) { ++signs; return; }
    rare += (script >> 31u) + 400u * ((script >> 30u) & 1u);
    // Japanese and Chinese text borrows Latin, Greek and Cyrillic letters.
    const uint32_t both = script | last;
    if (last && last != script && !((both & 2048u) && !(both & ~(2048u | 1u | 2u | 4u)))) ++changes;
    last = script;
  }
  // A list of languages changes the script once per word, a pointer table once
  // per letter. An icon of a private font stands beside other text. Words
  // without a sign or an ASCII letter between them must be longer.
  bool plausible(uint32_t chars) const {
    return (signs >= changes ? 5u : 10u) * changes <= chars && 3u * rare <= chars;
  }
};

// Returns ((cp << 3) | byte_len) on valid UTF-16 code point (2 or 4 bytes), or 0 on invalid/truncated.
static inline uint32_t utf16_at_packed(const uint8_t* bytes, uint32_t p, uint32_t end, bool be) {
  if (end - p < 2u) return 0u;
  const uint32_t u = be
      ? ((static_cast<uint32_t>(bytes[p]) << 8u) | static_cast<uint32_t>(bytes[p + 1u]))
      : (static_cast<uint32_t>(bytes[p]) | (static_cast<uint32_t>(bytes[p + 1u]) << 8u));
  if (u >= 0xd800u && u <= 0xdbffu) {
    if (end - p < 4u) return 0u;
    const uint32_t v = be
        ? ((static_cast<uint32_t>(bytes[p + 2u]) << 8u) | static_cast<uint32_t>(bytes[p + 3u]))
        : (static_cast<uint32_t>(bytes[p + 2u]) | (static_cast<uint32_t>(bytes[p + 3u]) << 8u));
    if (v < 0xdc00u || v > 0xdfffu) return 0u;
    const uint32_t cp = 0x10000u + ((u - 0xd800u) << 10u) + (v - 0xdc00u);
    return (cp << 3u) | 4u;
  }
  if (u >= 0xdc00u && u <= 0xdfffu) return 0u;
  return (u << 3u) | 2u;
}

static inline void scan_utf16_encoding(
    const uint8_t* bytes,
    uint32_t start,
    uint32_t end,
    uint32_t range_idx,
    uint32_t min_chars,
    uint32_t max_chars,
    bool be,
    uint32_t encoding_id,
    uint32_t max_results,
    HexStringSpan* out_spans,
    uint32_t* count_io) {
  uint32_t count = *count_io;
  for (uint32_t parity = 0u; parity < 2u && count < max_results; ++parity) {
    const uint32_t delta = (parity - (start & 1u) + 2u) & 1u;
    if (delta > end - start) continue;
    uint32_t p = start + delta;
    while (end - p >= 2u && count < max_results) {
      const uint32_t first = utf16_at_packed(bytes, p, end, be);
      if (first == 0u || !printable_code_point(first >> 3u)) {
        if (end - p <= 2u) break;
        p += 2u;
        continue;
      }
      const uint32_t s = p;
      uint32_t q = p;
      uint32_t chars = 0u;
      while (end - q >= 2u && chars < max_chars) {
        const uint32_t x = utf16_at_packed(bytes, q, end, be);
        if (x == 0u || !printable_code_point(x >> 3u)) break;
        q += (x & 7u);
        ++chars;
      }
      if (chars >= min_chars) {
        out_spans[count].file_offset = s;
        out_spans[count].byte_length = q - s;
        out_spans[count].encoding = encoding_id;
        out_spans[count].range_idx = range_idx;
        ++count;
      }
      const uint64_t adv = (chars >= max_chars)
          ? static_cast<uint64_t>(q)
          : static_cast<uint64_t>(q) + (q < end ? 2ULL : 0ULL);
      const uint64_t min_next = static_cast<uint64_t>(p) + 2ULL;
      const uint64_t next_p = (adv > min_next) ? adv : min_next;
      if (next_p >= static_cast<uint64_t>(end)) break;
      p = static_cast<uint32_t>(next_p);
    }
  }
  *count_io = count;
}

}  // namespace

extern "C" {

HEX_WASM_EXPORT("hex_string_scan_ranges")
HexStatus hex_string_scan_ranges(
    const uint8_t* bytes,
    uint32_t byte_len,
    const HexStringScanRange* ranges,
    uint32_t range_count,
    uint32_t min_chars,
    uint32_t max_chars,
    uint32_t flags,
    uint32_t max_results,
    HexStringSpan* out_spans,
    uint32_t* out_count) {
  if (!out_count) return HEX_ERR_INVALID_ARG;
  *out_count = 0u;

  if ((byte_len > 0u && !bytes) ||
      (range_count > 0u && !ranges) ||
      (max_results > 0u && !out_spans) ||
      min_chars < 2u ||
      max_chars < min_chars) {
    return HEX_ERR_INVALID_ARG;
  }

  if (byte_len == 0u || range_count == 0u || max_results == 0u || (flags & 7u) == 0u) {
    return HEX_OK;
  }

  const bool scan_utf8 = (flags & HEX_STRING_SCAN_UTF8) != 0u;
  const bool scan_utf16le = (flags & HEX_STRING_SCAN_UTF16LE) != 0u;
  const bool scan_utf16be = (flags & HEX_STRING_SCAN_UTF16BE) != 0u;

  uint32_t count = 0u;

  for (uint32_t r = 0u; r < range_count; ++r) {
    if (count >= max_results) break;
    const uint32_t start = ranges[r].start;
    uint32_t end = ranges[r].end;
    if (start >= byte_len || start >= end) continue;
    if (end > byte_len) end = byte_len;
    const uint32_t ridx = ranges[r].range_idx;

    if (scan_utf8) {
      for (uint32_t p = start; p < end && count < max_results;) {
        const uint8_t b0 = bytes[p];
        if (b0 < 0x80u) {
          if (b0 != 9u && (b0 < 0x20u || b0 > 0x7eu)) {
            ++p;
            continue;
          }
        } else {
          const uint32_t first = utf8_at_packed(bytes, p, end);
          if (first == 0u || !printable_code_point(first >> 3u)) {
            ++p;
            continue;
          }
        }
        const uint32_t s = p;
        uint32_t q = p;
        uint32_t chars = 0u;
        while (q < end && chars < max_chars) {
          const uint8_t b = bytes[q];
          if (b < 0x80u) {
            if (b != 9u && (b < 0x20u || b > 0x7eu)) break;
            ++q;
            ++chars;
          } else {
            const uint32_t x = utf8_at_packed(bytes, q, end);
            if (x == 0u || !printable_code_point(x >> 3u)) break;
            q += (x & 7u);
            ++chars;
          }
        }
        if (chars >= min_chars) {
          out_spans[count].file_offset = s;
          out_spans[count].byte_length = q - s;
          out_spans[count].encoding = HEX_STRING_ENC_UTF8;
          out_spans[count].range_idx = ridx;
          ++count;
        }
        const uint64_t adv = (chars >= max_chars)
            ? static_cast<uint64_t>(q)
            : static_cast<uint64_t>(q) + (q < end ? 1ULL : 0ULL);
        const uint64_t min_next = static_cast<uint64_t>(p) + 1ULL;
        const uint64_t next_p = (adv > min_next) ? adv : min_next;
        if (next_p >= static_cast<uint64_t>(end)) break;
        p = static_cast<uint32_t>(next_p);
      }
    }

    if (scan_utf16le && count < max_results) {
      scan_utf16_encoding(bytes, start, end, ridx, min_chars, max_chars,
                          false, HEX_STRING_ENC_UTF16LE, max_results, out_spans, &count);
    }

    if (scan_utf16be && count < max_results) {
      scan_utf16_encoding(bytes, start, end, ridx, min_chars, max_chars,
                          true, HEX_STRING_ENC_UTF16BE, max_results, out_spans, &count);
    }
  }

  *out_count = count;
  return HEX_OK;
}

}  // extern "C"

// Worker block contract (REG-STREAM-STRINGS, tests/wasm-worker-strings.test.mjs).
// Mapped-image scanning has a different character policy. Reuse the RFC 3629
// and surrogate decoders, but keep the two worker length and cap conventions.
#if defined(HEX_UNIFIED_WASM)
namespace hex::runtime { Arena* shared_scratch_arena(); }
#endif
namespace {
struct StreamSpan { uint32_t start, end, display; };
struct Candidate {
  uint32_t start, packed;  // size << 3 | rank << 1 | big-endian
  uint32_t size() const { return packed >> 3; }
  // 2: half ASCII. 1: other text. 0: the units may be in the other byte order.
  uint32_t rank() const { return (packed >> 1) & 3u; }
  bool better(Candidate b) const {
    if (rank() != b.rank()) return rank() > b.rank();
    if (size() != b.size()) return size() > b.size();
    if ((start & 1) != (b.start & 1)) return !(start & 1);
    if (start != b.start) return start < b.start;
    return (packed & 1) < (b.packed & 1);
  }
};

void sift(Candidate* heap, uint32_t i, uint32_t n) {
  const auto item = heap[i];
  while (2*i+1 < n) {
    uint32_t child = 2*i+1;
    if (child+1 < n && heap[child+1].better(heap[child])) ++child;
    if (!heap[child].better(item)) break;
    heap[i] = heap[child];
    i = child;
  }
  heap[i] = item;
}
}

// One scratch allocation. Header, input, byte claims, aligned work array.
// The host copies UTF-8 spans before phase 2 reuses their storage. The open
// UTF-8 prefix is owned by the caller, never by global or borrowed memory.
extern "C" HEX_WASM_EXPORT("hex_worker_strings")
int32_t hex_worker_strings(uint32_t* h, uint32_t bytes, uint32_t phase) {
  constexpr uint32_t header = 64, maxBlock = 1048576 + 2048;
  if (!h || (reinterpret_cast<uintptr_t>(h) & 7) || bytes < header || bytes > 8*1024*1024 || phase > 1) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* arena = hex::runtime::shared_scratch_arena();
  const auto addr = reinterpret_cast<uintptr_t>(h), base = reinterpret_cast<uintptr_t>(arena->base());
  if (addr < base || bytes > arena->used() || addr-base > arena->used()-bytes) return -1;
#endif
  const uint32_t n = h[0], min = h[1], flags = h[2], limit = h[3];
  if (n > maxBlock || min < 2 || (flags & ~32u) > (phase == 1 ? 31u : 15u) || limit > 500001 || h[4] > 1600 || h[5] > 0x7fffffff) return -1;
  const uint32_t offset = (header + 2*n + 7) & ~7u;
  if (offset > bytes) return -1;
  auto* data = reinterpret_cast<uint8_t*>(h) + header;
  auto* claims = data + n;
  auto* work = reinterpret_cast<uint8_t*>(h) + offset;
  const uint32_t available = bytes-offset;
  uint32_t count = 0;
  if (phase == 0) {
    const bool platform = flags & 1, last = flags & 2;
    auto* spans = reinterpret_cast<StreamSpan*>(work);
    for (uint32_t j=0; j<n; ++j) claims[j]=0;
    if (flags & 32u) {
      // REG-USTRING: __ustring holds UTF-16 only. The bytes of some kana are
      // printable ASCII, and claimed the text as "_W0~0W0_0". End the block
      // after a terminator, or in whole units when none is near.
      uint32_t end=n;
      if (!last) {
        // A row holds 400 characters, or 1600 bytes, and a carry is shorter.
        end &= ~1u;
        uint32_t q=end;
        while (q>=2u && end-q<1604u && (data[q-1u] || data[q-2u])) q-=2u;
        if (q>=2u && !data[q-1u] && !data[q-2u]) end=q;
        else if (end>=2u && (data[end-1u]&0xfcu)==0xd8u) end-=2u;
      }
      h[7]=h[8]=end; h[9]=h[10]=h[11]=0;
      return 0;
    }
    uint32_t p=0, start=0, saved=h[4], chars=h[5];
    bool dropped = h[6]!=0;
    auto finish = [&](bool pending) {
      // #5698: exclude by stored bytes in the classic worker, code points
      // in the platform worker. Neither is the escaped JS string length.
      if ((platform ? chars : saved) >= min)
        for (uint32_t j=start; j<p; ++j) claims[j]=1;
      if (!pending && chars >= min && saved) {
        if (count >= available/sizeof(StreamSpan)) return false;
        spans[count++] = {start,p,saved};
      }
      return true;
    };
    while (p<n && count<limit) {
      const uint32_t b=data[p];
      const uint32_t code = b<128
        ? ((b>=32 && b<127) || b==9 || b==10 || (!platform && b==13) ? (b<<3)|1 : 0)
        : utf8_at_packed(data,p,n);
      if (!code) {
        // A legal lead byte at the block boundary belongs to the next
        // invocation even if a continuation already looks malformed (#5376).
        if (!last && b>=194 && b<=244 && n-p < (b<224 ? 2u : b<240 ? 3u : 4u)) break;
        if (!finish(false)) return -2;
        start=++p; saved=chars=0; dropped=false;
        continue;
      }
      const uint32_t width=code&7, cp=code>>3;
      if (platform) ++chars;
      if (!dropped && saved+width<=1600) {
        if (!platform && !(saved==0 && cp==0xfeff))
          chars += cp>65535 || cp==9 || cp==10 || cp==13 ? 2 : 1;
        saved+=width;
      } else dropped=true;
      p+=width;
    }
    if (!finish(true)) return -2;
    h[7]=p; h[8]=start; h[9]=saved; h[10]=chars; h[11]=dropped;
  } else {
    const uint32_t end=h[7];
    if (end>n) return -1;
    auto* heap=reinterpret_cast<Candidate*>(work);
    uint32_t used=0;
    // REG-ELF-LOAD-STRINGS (tests/reg-ui-unmapped-strings.test.mjs):
    // A UTF-8 claim inside PT_INTERP separates adjacent wide literals,
    // but PRE00 and AFTER-PAYLOAD-00 must still compete for one limit.
    auto collect = [&](uint32_t begin, uint32_t stop) {
      for (uint32_t be=0; be<2; ++be) {
        if (!(flags & (4u<<be))) continue;
        // The literals of __ustring are aligned.
        for (uint32_t parity=0; parity<((flags & 32u) ? 1u : 2u); ++parity) {
          for (uint32_t p=begin+((begin^parity)&1); p+1<stop;) {
            if (claims[p] || claims[p+1]) { p+=2; continue; }
            uint32_t q=p, chars=0, ascii=0, wrong=0;
            WideScripts scripts;
            while (q+1<stop && chars<400) {
              const auto x=utf16_at_packed(data,q,stop,be!=0);
              const auto cp=x>>3;
              if (!x || !printable_code_point(cp)) break;
              scripts.add(cp);
              if (cp<256) ++ascii;
              else if (!(cp&255) && (cp>>8)>=32 && (cp>>8)<=126) ++wrong;
              q+=x&7; ++chars;
            }
            const bool term=q+1<stop && !data[q] && !data[q+1];
            // U+4E00 ("one") alone looks like a swapped "N". Swapped text has
            // such units all over (tests/wide-text-plausibility.test.mjs).
            if (chars>=min && ((flags & 32u) ||
                ((wrong<=ascii || (!(flags&1u) && 2*wrong<chars)) && (ascii>=2 || (term && chars>=3)) &&
                 ((flags & 1u) || scripts.plausible(chars))))) {
              uint32_t j=p;
              while (j<q && !claims[j]) ++j;
              if (j==q) {
                if (used>=available/sizeof(Candidate)) return false;
                heap[used++]={p, ((q-p)<<3) | (wrong>ascii ? 0u : 2*ascii>=chars ? 4u : 2u) | be};
              }
            }
            p=q+(chars==400 ? 0 : 2);
          }
        }
      }
      return true;
    };
    uint32_t begin=0;
    if (flags & 16u) {
      // Phase 1 optionally supplies a block-relative [start, stop).
      // Split only on complete narrow runs touching it. The path NUL
      // and other unclaimed bytes can be part of a wide literal.
      const uint32_t start=h[12], stop=h[13];
      if (start>=stop || stop>end) return -1;
      for (uint32_t i=start; i<stop;) {
        if (!claims[i]) { ++i; continue; }
        uint32_t left=i;
        while (left>begin && claims[left-1]) --left;
        if (!collect(begin,left)) return -2;
        while (i<end && claims[i]) ++i;
        begin=i;
      }
    }
    if (!collect(begin,end)) return -2;
    // Best-first arbitration prevents quadratic sorted-array insertions.
    for (uint32_t i=used/2; i; --i) sift(heap,i-1,used);
    while (used && count<limit) {
      const auto c=heap[0];
      heap[0]=heap[--used];
      if (used) sift(heap,0,used);
      const uint32_t endPos=c.start+c.size();
      uint32_t j=c.start;
      while (j<endPos && !claims[j]) ++j;
      if (j!=endPos) continue;
      for (j=c.start; j<endPos; ++j) claims[j]=1;
      claims[c.start]=static_cast<uint8_t>(2+(c.packed&1));
      claims[endPos-1]=4;
      ++count;
    }
    uint32_t index=0;
    for (uint32_t p=0; p<end && index<count; ++p) {
      if (claims[p]!=2 && claims[p]!=3) continue;
      uint32_t q=p+1;
      while (q<end && claims[q]!=4) ++q;
      if (q==end || index>=available/sizeof(Candidate)) return -2;
      heap[index++]={p, ((q+1-p)<<2) | (claims[p]-2u)};
      p=q;
    }
    if (index!=count) return -2;
  }
  return static_cast<int32_t>(count);
}
