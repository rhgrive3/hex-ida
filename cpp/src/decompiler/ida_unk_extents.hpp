// IR v2 materialization counts occurrences in the printer's text, including
// comments and literals. Only the exact extern lines have been blanked.
#pragma once
namespace ida_cleanup::unk_extents {
enum Flag : U { Defined=1, Scaled=2, Dynamic=4 };
enum Kind : U { Index, Cast, Raw };
struct Entry {
  U start,length,flags,uses,accesses,exact,padded;
  U end[3]; // initially reverse list heads, finally exclusive offset ends
};
struct Ref { U offset,prev; };
static_assert(sizeof(Entry)==40 && sizeof(Ref)==8);

// cElemByteSizeForUnkCast: remove const and volatile as whole words.
// Unknown types (including malformed casts) use the existing 8-byte default.
inline U element(Str type) {
  Str first{},second{};
  Cursor c{type};
  for (;;) {
    c.space();
    if (c.i==type.n) break;
    const Str id=c.id();
    if (!id.n) return 8;
    if (any(id,"const volatile")) continue;
    if (!first.n) first=id;
    else if (!second.n) second=id;
    else return 8;
  }
  if (second.n) {
    if (eq(first,"unsigned") && eq(second,"__int128")) return 16;
    if (!any(first,"signed unsigned") || !any(second,"char short int")) return 8;
    first=second;
  }
  if (any(first,"int8_t uint8_t int8 uint8 char")) return 1;
  if (any(first,"int16_t uint16_t int16 uint16 short")) return 2;
  if (any(first,"int32_t uint32_t int32 uint32 int float")) return 4;
  if (any(first,"int128_t uint128_t int128 uint128 __int128")) return 16;
  return 8;
}

inline bool before(Str text,U& i,char ch) {
  while (i && is_ws(text.p[i-1])) --i;
  if (!i || text.p[i-1]!=ch) return false;
  --i; return true;
}
inline U castWidth(Str text,U i,bool indexed) {
  if (!before(text,i,')') || !before(text,i,'*')) return 0;
  const U end=i;
  while (i && text.p[i-1]!='(' && text.p[i-1]!=')' && text.p[i-1]!='*') --i;
  const Str type=sub(text,i,end);
  if (!type.n || !i || text.p[--i]!='(' || (indexed && !before(text,i,'('))) return 0;
  return element(type);
}

// REG-IR-V2-UNK-EXTENTS (tests/wasm-pseudoc-batch.test.mjs): parseInt
// ignores a 400-digit non-finite index, but 65536 must still reject (#49).
// Compare only at the binary64 overflow boundary, 2^1024 - 2^970.
inline bool finite(Str significant,bool hex) {
  if (significant.n!=(hex?256u:309u)) return significant.n<(hex?256u:309u);
  const char* limit=hex?"FFFFFFFFFFFFFC":
    "17976931348623158079372897140530341507993413271003782693617377898044496829276475094664901797758720709633"
    "02864166928879109465555478519404026306574886715058206819089020007083836762738548458177115317644757302700"
    "69855571366959622842914819860834936475292719074168444365510704342711559699508093042880177904174497792";
  for (U i=0;limit[i];++i) {
    const char digit=upper(significant.p[i]);
    if (digit!=limit[i]) return digit<limit[i];
  }
  return false;
}

constexpr U Nonfinite=0xffffffffu;
inline U number(Cursor& c) {
  const bool hex=c.i+2<c.t.n && is_hex(c.t.p[c.i+2]) && c.take("0x");
  while (c.take('0')) {}
  const U start=c.i;
  U value=0;
  while (hex?is_hex(c.at()):is_digit(c.at())) {
    const U digit=is_digit(c.at())?c.at()-'0':upper(c.at())-'A'+10;
    if (value<65536) value=value*(hex?16:10)+digit;
    ++c.i;
  }
  if (value<65536) return value;
  return finite(sub(c.t,start,c.i),hex)?65536:Nonfinite;
}

struct Refs {
  Ref* list;
  U n=0;
  void add(Entry& e,Kind kind,U value,U width) {
    if (value==Nonfinite) return;
    const U offset=value*width;
    if (offset>=65536) { e.exact=e.padded=65537; return; }
    list[n]={offset,e.end[kind]};
    e.end[kind]=++n;
    if (kind==Raw) return; // string tail depends on the host byte source
    const U exact=offset+width,padded=exact+(kind==Cast?64:0);
    if (exact>e.exact) e.exact=exact;
    if (padded>e.padded) e.padded=padded;
  }
};

inline bool operand(char ch) {
  return !is_ws(ch) && ch!=';' && ch!=')' && ch!=',' && ch!=']';
}

inline void classify(Str text,U start,U lastBracket,Entry& e,Refs& refs) {
  Cursor c{text,start+e.length}; c.space();
  if (c.at()=='[' || c.at()=='=') e.flags|=Defined;
  if (c.at()=='[' || c.at()=='+') ++e.accesses;
  if (c.take(')')) {
    c.space();
    if (!c.take('[')) return;
    ++e.accesses;
    const U width=castWidth(text,start,true);
    if (!width || c.i>=lastBracket || c.at()==']') return;
    c.space();
    const U i=c.i,value=number(c);
    const bool numeric=c.i!=i;
    c.space();
    if (numeric && c.at()==']') refs.add(e,Index,value,width);
    else e.flags|=Dynamic;
    return;
  }
  if (!c.take('+')) return;
  c.space();
  if (c.i==text.n || !operand(c.at())) return;
  const U pos=c.i,value=number(c);
  if (c.i==pos) { e.flags|=Dynamic; return; }
  // REG-IR-V2-UNK-EXTENTS: (int*)unk_A + 5ULL supplies BOTH 20 and
  // 5 as possible offsets, and a dynamic suffix. The constant-prefix
  // scan is independent of the whole-operand and masked-table guards.
  if (c.i<text.n && operand(c.at())) e.flags|=Dynamic;
  if (const U width=castWidth(text,start,false)) refs.add(e,Cast,value,width);
  refs.add(e,Raw,value,1);
  c.space();
  if (!c.take('+')) return;
  c.space();
  if (c.take("((uint64_t)(")) e.flags|=Scaled;
  else if (c.take("8ULL")) { c.space(); if (c.take('*')) e.flags|=Scaled; }
}

inline int32_t run(U* buffer,U bytes,U mode,U length) {
  if (mode!=1 || bytes<12 || length>bytes-12) return -1;
  Arena a{reinterpret_cast<char*>(buffer),12+length,bytes};
  char* source=a.data+12;
  const Str text{source,length};
  U lastBracket=0,occurrences=0;
  for (U i=0;i<length;++i) {
    // Keep byte offsets stable while supporting ECMAScript whitespace
    // on both sides of the cast, including U+FEFF.
    if (uint8_t(source[i])>=0xc2) {
      const U width=uint8_t(source[i])==0xc2?2:3;
      if (i+width<=length && has_non_ascii_ws(source+i,width)) {
        for (U j=0;j<width;++j) source[i+j]=' ';
      }
    }
    if (source[i]==']') lastBracket=i;
    if (source[i]=='u' && i+4<length && source[i+1]=='n' && source[i+2]=='k' &&
        source[i+3]=='_' && is_hex(source[i+4]) && (!i || !is_word(source[i-1]))) ++occurrences;
  }
  const U bound=occurrences<unk_globals::MaxTokens?occurrences:unk_globals::MaxTokens;
  Table ids(a,bound);
  // Each spelling occurrence can supply at most one typed and one raw offset.
  Refs refs{a.alloc<Ref>(2*occurrences)};
  auto* rows=a.alloc<Entry>(bound);
  if (a.failed) return -1;
  U count=0;
  unk_globals::words(text,[&](Str word,U start) {
    if (a.failed || !unk_globals::unknown(word)) return;
    auto* id=ids.find(word,true);
    if (!id) return;
    if (!id->bits) {
      if (count==bound) { a.failed=true; return; }
      rows[count]={start,word.n,0,0,0,1,64,{}};
      id->bits=++count;
    }
    Entry& e=rows[id->bits-1];
    ++e.uses;
    classify(text,start,lastBracket,e,refs);
  });
  auto* offsets=a.alloc<U>(refs.n);
  if (a.failed) return -1;
  // Unwind each list backwards into the three original JS scan orders.
  U end=refs.n;
  for (U i=count;i;--i) {
    Entry& e=rows[i-1];
    for (U k=3;k;--k) {
      U head=e.end[k-1];
      e.end[k-1]=end;
      while (head) {
        const auto ref=refs.list[head-1];
        offsets[--end]=ref.offset;
        head=ref.prev;
      }
    }
  }
  buffer[0]=U(reinterpret_cast<char*>(rows)-a.data);
  buffer[1]=U(reinterpret_cast<char*>(offsets)-a.data);
  buffer[2]=refs.n;
  return int32_t(count);
}
} // namespace ida_cleanup::unk_extents
