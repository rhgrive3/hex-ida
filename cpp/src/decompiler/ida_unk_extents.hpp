// IR v2 materialization counts occurrences in the printer's text, including
// comments and literals. Only the exact extern lines have been blanked.
#pragma once
#include "ir/elf_guard_slot.hpp"
namespace ida_cleanup::unk_extents {
enum Flag : U { Defined=1, Scaled=2, Dynamic=4, Escapes=8, ForwardIndex=1u<<21 };
enum Kind : U { Index, Cast, Raw };
struct Entry {
  U start,length,flags,uses,accesses,exact,padded;
  U end[3]; // initially reverse list heads, finally exclusive offset ends
};
struct Ref { U offset,prev; };
static_assert(sizeof(Entry)==40 && sizeof(Ref)==8);

// PR #10300 (ir-v2-unk-table-extent.test.mjs): &((_OWORD*)unk_2000)[32]
// points into the next section at 0x2200. Use the same width for addresses
// and loads. Only the legacy offset scan guesses 8 for unknown types.
inline U element(Str type,U unknown=8) {
  Str first{},second{};
  Cursor c{type};
  for (;;) {
    c.space();
    if (c.i==type.n) break;
    const Str id=c.id();
    if (!id.n) return unknown;
    if (any(id,"const volatile")) continue;
    if (!first.n) first=id;
    else if (!second.n) second=id;
    else return unknown;
  }
  if (second.n) {
    if (!any(first,"signed unsigned") || !any(second,"char short int long __int128")) return unknown;
    first=second;
  }
  if (any(first,"int8_t uint8_t int8 uint8 char bool _Bool _BYTE")) return 1;
  if (any(first,"int16_t uint16_t int16 uint16 short _WORD")) return 2;
  if (any(first,"int32_t uint32_t int32 uint32 int float _DWORD")) return 4;
  if (any(first,"int64_t uint64_t int64 uint64 long double uintptr_t size_t _QWORD")) return 8;
  if (any(first,"int128_t uint128_t int128 uint128 __int128 _OWORD")) return 16;
  return unknown;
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
  // REG-ELF-BSS-SEPARATE-SLOT (ir-v2-elf-relocation.test.mjs).
  // A bare a1 and a cast (int32_t)a1 can both be shifted after a
  // constant offset. Neither is bounded by that constant prefix.
  if (c.take("((uint64_t)")) e.flags|=Scaled;
  else if (c.take("8ULL")) { c.space(); if (c.take('*')) e.flags|=Scaled; }
}

// REG-ELF-BSS-COMMON (ir-v2-elf-relocation.test.mjs). In he-022 the
// indexed write and the return are the only references to a local output
// array. A read of its prior contents, an escape to a callee, or a second
// global still requires the live image. Match complete printer statements
// only. The host must also obtain the exact ELF extent from the engine.
inline U outputWidth(Str text,const Entry& e) {
  if (e.uses!=2 || e.flags!=Dynamic || e.accesses!=1 || e.length>20) return 0;
  const Str name=sub(text,e.start,e.start+e.length);
  U width=0;
  bool returned=false;
  for (U pos=0;pos<text.n;) {
    const U start=pos;
    while (pos<text.n && text.p[pos]!='\n') {
      const char c=text.p[pos++];
      if (c=='"' || c=='\'' || c=='\\' || (c=='/' && pos<text.n &&
          (text.p[pos]=='*' || text.p[pos]=='/'))) return 0;
    }
    Cursor line{str_trim(sub(text,start,pos))};
    if (pos<text.n) ++pos;
    if (line.take('#') && !line.take("include <stdint.h>")) return 0;
    if (line.take("return (void*)(uint64_t)") && eq(line.id(),name) &&
        line.take(';') && line.i==line.t.n) returned=true;
    if (!line.take("*(")) continue;
    const Str type=line.id();
    if (!any(type,"uint16_t int16_t uint32_t int32_t uint64_t int64_t") ||
        !line.take("*)((uint64_t)") || !eq(line.id(),name) || !line.take(" + ((uint64_t)")) continue;
    if (line.take('(') && (!line.one("int32_t uint32_t") || !line.take(')'))) return 0;
    const U size=element(type);
    if (!line.id().n || !line.take(" << ") || !line.take(size==2?'1':size==4?'2':'3') ||
        !line.take(")) = ") || !line.id().n) return 0;
    if (line.take('.') && !line.id().n) return 0;
    if (!line.take(';') || line.i!=line.t.n) return 0;
    width=size;
  }
  return returned?width:0;
}

// PR #10300: mode 3 adds the exact read end and address-escape decision
// to the single materialization plan. Mode 1 preserves the old wire format.
// The first scan retains all occurrences for legacy reference accounting.
// This second scan sees code only, so comments cannot force a section copy.
constexpr U ReadShift=4;
inline bool addressTaken(Str t,U i) {
  while (before(t,i,'(')) {}
  if (!before(t,i,'&')) return false;
  while (i && is_ws(t.p[i-1])) --i;
  if (!i) return true;
  const char prev=t.p[i-1];
  if (prev==']' || prev=='&') return false;
  if (is_word(prev)) {
    const U end=i;
    while (i && is_word(t.p[i-1])) --i;
    return eq(sub(t,i,end),"return");
  }
  // A parenthesized identifier before '&' might be a cast.
  if (prev!=')') return true;
  const U end=--i;
  while (i && (is_word(t.p[i-1]) || is_ws(t.p[i-1]) || t.p[i-1]=='*')) --i;
  Cursor c{sub(t,i,end)};
  c.space();
  if (!i || t.p[i-1]!='(' || !c.id().n) return false;
  c.space();
  while (c.take('*')) c.space();
  return c.i==c.t.n;
}

inline U readCast(Str t,U& i) {
  if (!before(t,i,')') || !before(t,i,'*')) return 0;
  U end=i;
  bool pointer=false;
  while (i && t.p[i-1]!='(' && t.p[i-1]!=')') {
    if (t.p[--i]=='*') pointer=true;
  }
  if (!i || t.p[i-1]!='(') return 0;
  const Str type=sub(t,i,end);
  --i;
  return pointer ? 8 : element(type,0);
}

inline bool constant(Cursor& c,U& value) {
  c.space();
  if (!is_digit(c.at())) return false;
  // The printer uses decimal or hex. Treat an octal C literal as
  // unproven rather than bounding its read with a decimal offset.
  if (c.at()=='0' && c.i+1<c.t.n && is_digit(c.t.p[c.i+1])) return false;
  value=number(c);
  if (value==Nonfinite) return false;
  while (c.take('U') || c.take('u') || c.take('L') || c.take('l')) {}
  c.space();
  return true;
}

// PR #10300: a direct unsigned parameter in a typed subscript or pointer
// addition cannot reach a preceding section in defined C. Match the entire
// function so no local binding, expression, or second use inherits this proof.
// This proves only the lower bound. Keep Dynamic for the full section copy.
inline bool forwardIndex(Str text,Str name) {
  Cursor c{text};
  auto token=[&](char ch) { c.space(); return c.take(ch); };
  c.space();
  if (!c.id().n || !c.space() || !c.id().n || !token('(')) return false;
  c.space();
  if (c.one("unsigned")) {
    if (!c.space()) return false;
    if (c.one("char short int long") && !c.space()) return false;
  } else if (!c.one("uint8_t uint16_t uint32_t uint64_t size_t uintptr_t") || !c.space()) return false;
  const Str arg=c.id();
  if (!arg.n || !token(')') || !token('{')) return false;
  c.space();
  if (!c.one("return")) return false;
  const bool add=token('*');
  if (!token('(') || !token('(')) return false;
  c.space();
  if (!c.id().n || !token('*') || !token(')')) return false;
  c.space();
  if (!eq(c.id(),name)) return false;
  if (add ? !token('+') : (!token(')') || !token('['))) return false;
  c.space();
  if (!eq(c.id(),arg) || !token(add?')':']') || !token(';') || !token('}')) return false;
  c.space();
  return c.i==text.n;
}

// REG-UNK-Q-EXTENT (ir-v2-unk-table-extent.test.mjs). In a 100 KB
// section, a Q load at page+384 needs bytes through 399, not the whole
// section. Only the printer's own helper proves the 16-byte memcpy.
// Reject later preprocessing or a shadow declaration of the helper.
inline bool printerQCopy(Str text) {
  Cursor c{text};
  c.take("#include <stdint.h>\n");
  c.take("#include <stdbool.h>\n");
  c.take("#include <math.h>\n");
  if (!c.take("#ifndef HEX_A64_Q_COPY\n#define HEX_A64_Q_COPY\n"
              "static inline unsigned __int128 __hex_a64_load_q(const void* p) {\n"
              "    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;\n}\n"
              "static inline void __hex_a64_store_q(void* p, unsigned __int128 v) {\n"
              "    __builtin_memcpy(p, &v, 16);\n}\n#endif\n")) return false;
  while (c.i<text.n) {
    if (c.at()=='#' || c.at()=='\\' || c.take("%:")) return false;
    if (!c.take("__hex_a64_load_q")) { ++c.i; continue; }
    if (!c.take("((void*)")) return false;
  }
  return true;
}

inline U qReadEnd(Str text,U line,U start,U length) {
  Cursor c{text,line};
  c.space();
  if (!c.take("return ") && (!c.id().n || !c.take(" = "))) return 0;
  if (!c.take("__hex_a64_load_q((void*)((uint64_t)") || c.i!=start) return 0;
  c.i+=length;
  if (!c.take(" + ") || c.at()<'1' || c.at()>'9') return 0;
  const U off=number(c);
  if (off==Nonfinite || !c.take("));")) return 0;
  return off>65520 ? 65537 : off+16;
}

// REG-EXTENT-MODES: in *((T**)base + 512)[-479] the subscript
// binds before '*'. A prefix alone cannot establish the slot read.
inline bool hasPostfix(Cursor c) {
  c.space();
  return c.at()=='[' || c.take("<:") || c.at()=='\\';
}

// Match the printer's four load forms. Unrecognized uses can pass an address
// elsewhere, in which case a constant prefix cannot bound the object's size.
inline U readEnd(Str text,U line,U start,U length,U& first) {
  const Str left=sub(text,line,start);
  U i=left.n;
  Cursor c{text,start+length};
  c.space();
  U width=0,off=0;
  if (const U typed=readCast(left,i)) {
    width=typed;
    if (before(left,i,'(')) {
      if (c.take(')')) {
        c.space();
        if (c.take('[')) {
          if (!constant(c,off) || !c.take(']')) return 0;
        } else if (!before(left,i,'*')) return 0;
      } else {
        if (!before(left,i,'*') || !c.take('+') || !constant(c,off) || !c.take(')')) return 0;
      }
      off*=width;
    } else {
      if (!before(left,i,'*')) return 0;
      const char ch=c.at();
      if (ch && ch!=';' && ch!=',' && ch!=')' && ch!='-' && ch!='+' && ch!='*' &&
          ch!='/' && ch!='%' && ch!='<' && ch!='>' && ch!='=' && ch!='!' &&
          ch!='&' && ch!='|' && ch!='^' && ch!='?' && ch!=':') return 0;
    }
  } else {
    i=left.n;
    if (before(left,i,')')) {
      const U end=i;
      while (i && left.p[i-1]!='(') --i;
      Cursor cast{sub(left,i,end)};
      cast.space();
      if (!i || !cast.take("uint64_t") || !cast.end()) return 0;
      --i;
    }
    if (!before(left,i,'(') || !(width=readCast(left,i)) || !before(left,i,'*') ||
        !c.take('+') || !constant(c,off)) return 0;
    if (c.take('+')) {
      U extra=0;
      if (!constant(c,extra)) return 0;
      off+=extra;
    }
    if (!c.take(')')) return 0;
  }
  if (addressTaken(text,line+i) || hasPostfix(c)) return 0;
  first=off;
  return off+width>65536 ? 65537 : off+width;
}

// REG-RELRO-READ-RANGE: byte-pointer arithmetic is not evidence for
// sizing a copied object. It can separate a live read from a table on
// the same page when the full load, including the last addend, is known.
inline U byteReadEnd(Str text,U line,U start,U length,U& first) {
  const Str left=sub(text,line,start);
  U i=left.n;
  if (readCast(left,i)!=1 || !before(left,i,'(')) return 0;
  const U width=readCast(left,i);
  if (!width || !before(left,i,'*') || addressTaken(text,line+i)) return 0;
  Cursor c{text,start+length};
  c.space();
  if (!c.take('+') || !constant(c,first)) return 0;
  U extra=0;
  if (c.take('+')) {
    c.space();
    if (c.take("((")) {
      if (!c.id().n || !c.take(" & ") || !constant(c,extra) ||
          !c.take(") << ") || c.at()<'0' || c.at()>'3') return 0;
      extra<<=c.at()-'0';
      ++c.i;
      if (!c.take(')')) return 0;
    } else {
      if (!constant(c,extra)) return 0;
      first+=extra;
      extra=0;
    }
  }
  c.space();
  if (!c.take(')') || hasPostfix(c)) return 0;
  return first+extra+width;
}

inline int32_t run(U* buffer,U bytes,U mode,U length) {
  // REG-EXTENT-MODES (wasm-pseudoc-batch): mode 3 already carries
  // read ends. Keep binary image verification (4) separate from text
  // packets, and use mode 5 for read evidence plus BSS output width.
  // REG-ELF-GOT-LOADER: one borrowed image plus the section identities
  // already collected by the host. No pointers survive the request.
  if (mode==4) {
    if (bytes<24 || length!=bytes-24 || buffer[5]>1) return -1;
    hex::decompiler::ir::ElfGuardSlot image(reinterpret_cast<const uint8_t*>(buffer+6),length);
    const V slot=V(buffer[0]) | (V(buffer[1])<<32);
    return image.verify(slot,buffer[2],buffer[3],buffer[4],buffer[5]!=0)?1:0;
  }
  if ((mode!=1 && mode!=3 && mode!=5 && mode!=6) || bytes<12 || length>bytes-12) return -1;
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
  if (a.failed) return -1;
  // Compute before Escapes is set for a returned address. That bit
  // still applies to every consumer without the exact BSS proof.
  const U width=count==1 && mode!=3 ? outputWidth(text,rows[0]) : 0;
  // The mode 6 range column is contiguous with the reference column.
  // A zero end means that at least one use has no complete read proof.
  auto* offsets=mode==6 ? a.alloc<U>(refs.n+2*count) : nullptr;
  U* ranges=offsets ? offsets+refs.n : nullptr;
  if (a.failed) return -1;
  if (ranges) for (U i=0;i<count;++i) {
    ranges[2*i]=65536;
    ranges[2*i+1]=0;
  }
  if ((mode==3 || mode==5 || mode==6) && count) {
    auto* visible=a.alloc<char>(length);
    if (!visible) return -1;
    __builtin_memcpy(visible,source,length);
    unk_globals::mask(visible,length);
    const Str code{visible,length};
    // Bits 4..20 encode read ends through 65537. Bit 21 is independent.
    if (count==1 && rows[0].uses==1 && (rows[0].flags&Dynamic) &&
        forwardIndex(code,sub(text,rows[0].start,rows[0].start+rows[0].length)))
      rows[0].flags|=ForwardIndex;
    const bool qCopy=printerQCopy(text);
    U line=0,scanned=0;
    unk_globals::words(code,[&](Str word,U start) {
      if (!unk_globals::unknown(word)) return;
      const U id=ids.get(word);
      if (!id) return;
      Entry& e=rows[id-1];
      if ((e.flags&Defined) || (!ranges && (e.flags&Escapes))) return;
      while (scanned<start) if (code.p[scanned++]=='\n') line=scanned;
      U first=0;
      U end=readEnd(code,line,start,word.n,first);
      if (!end && qCopy) {
        end=qReadEnd(text,line,start,word.n);
        if (end) first=end-16;
      }
      if (ranges) {
        U& lo=ranges[2*(id-1)];
        U& hi=ranges[2*(id-1)+1];
        const U last=end ? end : byteReadEnd(code,line,start,word.n,first);
        if (!last || last>65536) { lo=Nonfinite; hi=0; }
        else if (lo!=Nonfinite) {
          if (first<lo) lo=first;
          if (last>hi) hi=last;
        }
      }
      if (e.flags&Escapes) return;
      if (!end) e.flags|=Escapes;
      else if (end>((e.flags&~ForwardIndex)>>ReadShift)) e.flags=(e.flags&(15u|ForwardIndex))|(end<<ReadShift);
    });
  }
  if (!offsets) offsets=a.alloc<U>(refs.n);
  if (a.failed) return -1;
  if (ranges) for (U i=0;i<count;++i) if (!ranges[2*i+1]) ranges[2*i]=0;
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
  if (width) rows[0].flags|=width<<(mode==1?3:22);
  buffer[0]=U(reinterpret_cast<char*>(rows)-a.data);
  buffer[1]=U(reinterpret_cast<char*>(offsets)-a.data);
  buffer[2]=refs.n;
  return int32_t(count);
}
} // namespace ida_cleanup::unk_extents
