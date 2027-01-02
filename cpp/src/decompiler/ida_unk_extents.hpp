// IR v2 materialization counts occurrences in the printer's text, including
// comments and literals. Printer extern declarations are blanked by the host.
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

// REG-EXTENT-DEFINITION (tests/wasm-pseudoc-batch.test.mjs): neither
// "unk_1000 = 1" nor return unk_1000[1] supplies storage. Recognize only
// the declarator on a masked line, never a name inside its initializer.
inline Str definitionName(Str line,Table& ids) {
  Cursor c{line};
  c.space();
  if (c.take("#define") && c.space()) return c.id();
  // PR #10321 (test_wasm_batch_native.cpp): after typedef int Table;
  // Table unk_1000[4]; also supplies storage. Remember simple file-scope
  // aliases in source order. Without this evidence n * unk_1000[1] can
  // be multiplication. Alias slots have no row id and cannot mark a use.
  if (c.one("typedef") && c.space()) {
    const Binding alias=binding(sub(line,c.i,line.n));
    if (alias.declared && !unk_globals::unknown(alias.name)) {
      Cursor tail{line,U(alias.name.p-line.p)+alias.name.n};
      tail.space();
      if (tail.take(';')) ids.find(alias.name,true);
    }
    return {};
  }
  if (c.take("_Alignas(")) {
    if (!is_digit(c.at())) return {};
    while (is_digit(c.at())) ++c.i;
    if (!c.take(')') || !c.space()) return {};
  }
  const bool storage=c.one("static extern");
  if (storage && !c.space()) return {};
  bool typed=false;
  while (c.i<line.n) {
    const Str word=c.id();
    if (!word.n) return {};
    c.space();
    if (unk_globals::unknown(word)) {
      if (typed && (c.at()=='[' || c.at()==';' || (c.take('=') && c.at()!='='))) return word;
      return {};
    }
    if (!any(word,"const volatile restrict")) {
      if (!storage && !integer(word) && !any(word,"signed unsigned float double _Bool bool __int128")
          && !ids.find(word)) return {};
      typed=true;
    }
    while (c.take('*')) c.space();
  }
  return {};
}

inline void classify(Str text,U start,U lastBracket,Entry& e,Refs& refs) {
  Cursor c{text,start+e.length}; c.space();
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
// REG-EXTENT-ADDRESS (tests/wasm-pseudoc-batch.test.mjs and
// tests/wasm-ir-v2-unk-globals.test.mjs): (unsigned char *)&p[512]
// - 3832 can reach byte 264, as can & followed by a spliced newline.
// A closing ')' may end a cast or control condition. Neither proves a
// left operand for binary '&'. Walk only adjacent grouping and tokens.
struct LvalueContext {
  bool selector=false,statement=false;
};
inline bool addressTaken(Str t,U i,LvalueContext context) {
  // R3-1 (test_wasm_batch_native.cpp): &(__extension__ p[512]) - 479
  // reaches byte 264. Peel only whole GNU unary keywords, never calls
  // like __builtin_bswap64(p[512]). Bound even pathological prefix chains
  // and treat a truncated operand as unproven.
  constexpr U window=4096;
  const bool clipped=i>window;
  if (clipped) { t=sub(t,i-window,i); i=window; }
  for (;;) {
    if (before(t,i,'(')) continue;
    if (!i) return clipped;
    if (!is_word(t.p[i-1])) break;
    const U end=i;
    while (i && is_word(t.p[i-1])) --i;
    if (!i && clipped) return true;
    // R4-1 (tests/wasm-pseudoc-batch.test.mjs): GCC/Clang accept
    // non-suffixed __real and __imag as unary lvalue operators too.
    if (any(sub(t,i,end),"__extension__ __real__ __imag__ __real __imag")) continue;
    while (i && is_ws(t.p[i-1])) --i;
    return i ? t.p[i-1]=='\\' : clipped;
  }
  // R2-1 (tests/wasm-pseudoc-batch.test.mjs): &_Generic(0, int: p[512])
  // and &__builtin_choose_expr(1, p[512], x) can move back to byte 264.
  // Reject possible selector arms without walking out through nested calls.
  if (context.selector && i && (t.p[i-1]==':' || t.p[i-1]==',')) return true;
  // R3-1 (wasm-ir-v2-unk-globals.test.mjs): &({ 0; p[512]; })
  // retains the last lvalue. A compound literal (T){...} has no '({'.
  if (context.statement && i && (t.p[i-1]=='{' || t.p[i-1]==';')) return true;
  if (!before(t,i,'&')) return i && t.p[i-1]=='\\';
  const U amp=i;
  while (i && is_ws(t.p[i-1])) --i;
  if (!i || (clipped && i<=64)) return true;
  const char prev=t.p[i-1];
  // NEW-2 (tests/wasm-pseudoc-batch.test.mjs): [0] &p[512] in a
  // GNU initializer and [[]] &p[512] both take an address. Only accept
  // binary AND after a simple subscript such as tab[i] within 64 bytes.
  if (prev==']') {
    const U limit=i>64?i-64:0;
    --i;
    while (i>limit && t.p[i-1]!='[') {
      const char ch=t.p[--i];
      if (ch==']' || ch=='{' || ch==',' || ch==';') return true;
    }
    if (i==limit) return true;
    --i;
    while (i>limit && is_ws(t.p[i-1])) --i;
    if (i==limit) return true;
    if (t.p[i-1]==')') return false;
    const U end=i;
    while (i>limit && is_word(t.p[i-1])) --i;
    if (i==end || (limit && i==limit) || !is_ident_start(t.p[i])) return true;
    const Str base=sub(t,i,end);
    return begins(base,"__") || any(base,"auto break case char const continue default do double else enum "
      "extern float for goto if inline int long register restrict return short signed sizeof static struct "
      "switch typedef union unsigned void volatile while _Alignas _Alignof _Atomic _Bool _Complex _Generic "
      "_Imaginary _Noreturn _Static_assert _Thread_local alignas alignof bool constexpr false nullptr "
      "static_assert thread_local true typeof typeof_unqual _BitInt");
  }
  // Only contiguous && is logical AND. In n & &p[512] the last & is unary.
  if (prev=='&') return i!=amp || (i>1 && t.p[i-2]=='&');
  if (!is_word(prev)) return true;
  const U end=i;
  while (i && is_word(t.p[i-1])) --i;
  // NEW-2 (tests/wasm-ir-v2-unk-globals.test.mjs): __extension__ &p[512]
  // can be moved back to byte 264. Reserved prefixes do not prove a lhs.
  if (!i && clipped) return true;
  const Str word=sub(t,i,end);
  if (begins(word,"__") || any(word,"return sizeof _Alignof alignof case else do")) return true;
  while (i && is_ws(t.p[i-1])) --i;
  return i ? t.p[i-1]=='\\' : clipped;
}

inline U readCast(Str t,U& i) {
  if (!before(t,i,')') || !before(t,i,'*')) return 0;
  // NEW-1 (tests/wasm-pseudoc-batch.test.mjs): (struct { int *p;
  // uint64_t v[64]; } *) has unknown stride. Only a star in the trailing
  // pointer chain proves an 8-byte element, never a member declarator.
  const U end=i;
  while (i && t.p[i-1]!='(' && t.p[i-1]!=')') --i;
  if (!i || t.p[i-1]!='(') return 0;
  const Str type=sub(t,i,end);
  --i;
  Cursor c{type};
  c.space();
  bool base=false,pointer=false;
  while (c.i<type.n) {
    if (c.take('*')) {
      if (!base) return 0;
      pointer=true;
    } else {
      const Str word=c.id();
      if (!word.n) return 0;
      if (!any(word,"const volatile restrict")) {
        if (pointer) return 0;
        base=true;
      }
    }
    c.space();
  }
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

inline U qReadEnd(Str text,U line,U start,U length,U& lastQLine) {
  // NEW-4 (tests/wasm-pseudoc-batch.test.mjs): 8000 candidates after
  // 30000 spaces must not rescan the indentation. Only one helper can
  // follow the line's return or assignment, even with repeated prefixes.
  constexpr char prefix[]="__hex_a64_load_q((void*)((uint64_t)";
  constexpr U n=sizeof(prefix)-1;
  if (line==lastQLine || start-line<n || !eq(sub(text,start-n,start),prefix)) return 0;
  lastQLine=line;
  Cursor c{text,line};
  c.space();
  if (!c.take("return ") && (!c.id().n || !c.take(" = "))) return 0;
  // REG-RELRO-READ-RANGE (tests/wasm-ir-v2-unk-globals.test.mjs):
  // (unsigned __int128)__hex_a64_load_q(... + 248) still reads through
  // byte 263. This result cast leaves the verified helper and input intact.
  if (c.take("(unsigned __int128)")) c.space();
  if (c.i!=start-n) return 0;
  c.i=start+length;
  if (!c.take(" + ") || c.at()<'1' || c.at()>'9') return 0;
  const U off=number(c);
  if (off==Nonfinite || !c.take("));")) return 0;
  return off>65520 ? 65537 : off+16;
}

// REG-EXTENT-MODES: in *((T**)base + 512)[-479] the subscript
// binds before '*'. A prefix alone cannot establish the slot read.
inline bool hasPostfix(Cursor c) {
  c.space();
  // NEW-1 (test_wasm_batch_native.cpp): p[2]->v or p[2].v can
  // select a different location. The prefix cannot bound that read.
  return c.at()=='.' || c.take("->") || c.at()=='[' || c.take("<:") || c.at()=='\\';
}

// Match the printer's four load forms. Unrecognized uses can pass an address
// elsewhere, in which case a constant prefix cannot bound the object's size.
inline U readEnd(Str text,U line,U start,U length,U& first,LvalueContext context) {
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
      // REG-EXTENT-CAST (tests/wasm-pseudoc-batch.test.mjs): repeated
      // ")unk_1" must not rescan the line. Check only a fixed spelling
      // and adjacent whitespace. Both are 64-bit addresses on AArch64.
      while (i && is_ws(left.p[i-1])) --i;
      if (i>=8 && eq(sub(left,i-8,i),"uint64_t")) i-=8;
      else if (i>=9 && eq(sub(left,i-9,i),"uintptr_t")) i-=9;
      else return 0;
      if (!before(left,i,'(')) return 0;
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
  if (addressTaken(text,line+i,context) || hasPostfix(c)) return 0;
  first=off;
  return off+width>65536 ? 65537 : off+width;
}

// REG-RELRO-READ-RANGE: byte-pointer arithmetic is not evidence for
// sizing a copied object. It can separate a live read from a table on
// the same page when the full load, including the last addend, is known.
inline U byteReadEnd(Str text,U line,U start,U length,U& first,LvalueContext context) {
  const Str left=sub(text,line,start);
  U i=left.n;
  if (readCast(left,i)!=1 || !before(left,i,'(')) return 0;
  const U width=readCast(left,i);
  if (!width || !before(left,i,'*') || addressTaken(text,line+i,context)) return 0;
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

// R2-3 (tests/wasm-ir-v2-unk-globals.test.mjs): /* c */ extern ...;
// can be removed, but extern ...; /* followed by a newline must retain
// its declaration. Match the host's complete same-line comments on both
// sides so an earlier block's closing delimiter cannot be dropped either.
inline bool completeComments(Str span,bool trailing) {
  Cursor c{span};
  c.space();
  while (c.take("/*")) {
    while (!c.take("*/")) {
      if (c.i==span.n) return false;
      ++c.i;
    }
    c.space();
  }
  return c.i==span.n || (trailing && c.take("//"));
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
  U lastBracket=0,occurrences=0,aliases=0;
  bool needsMask=mode!=1;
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
    if (source[i]=='t' && (!i || !is_word(source[i-1])) && Cursor{text,i}.take("typedef")) ++aliases;
    // NEW-5 (tests/wasm-pseudoc-batch.test.mjs): unk_1 / 2 fits the
    // same mode 1 lease as unk_1 + 2. Only comments need slash masking.
    if ((source[i]=='/' && i+1<length && (source[i+1]=='/' || source[i+1]=='*')) ||
        source[i]=='"' || source[i]=='\'') needsMask=true;
    if (source[i]=='u' && i+4<length && source[i+1]=='n' && source[i+2]=='k' &&
        source[i+3]=='_' && is_hex(source[i+4]) && (!i || !is_word(source[i-1]))) ++occurrences;
  }
  const U bound=occurrences<unk_globals::MaxTokens?occurrences:unk_globals::MaxTokens;
  // A typedef token also consumes at least six source bytes. Preserve
  // the packet's existing upper bound on the combined symbol table.
  const U symbols=occurrences ? bound+aliases : 0;
  Table ids(a,symbols<unk_globals::MaxTokens?symbols:unk_globals::MaxTokens);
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
  Str code=text;
  if (count) {
    // REG-EXTENT-DEFINITION: keep the raw occurrence counts and names,
    // including a first use in /* unk_1000[0] */. Mode 1 needs no copy
    // for plain code and can reuse masking scratch for its offset list.
    const U mark=a.pos;
    auto* visible=needsMask ? a.alloc<char>(length) : source;
    if (!visible) return -1;
    if (needsMask) __builtin_memcpy(visible,source,length);
    code={visible,length};
    unk_globals::MaskState mask;
    auto startsExtern=[](Cursor c) { return c.take("extern") && is_ws(c.at()); };
    auto markDefined=[&](Str declaration) {
      if (const U id=ids.get(definitionName(declaration,ids))) rows[id-1].flags|=Defined;
    };
    U depth=0;
    bool inDirective=false;
    for (U pos=0;pos<length;) {
      const U end=findChar(code,'\n',pos);
      // R3-2 (test_wasm_batch_native.cpp): in /* open followed by
      // "/* inner */ extern unsigned char unk_1000[];", the closing */
      // belongs to the earlier line. Retain the entire declaration.
      const bool startedInBlock=mask.block;
      if (needsMask) unk_globals::mask(visible+pos,end-pos+(end<length),mask);
      const Str line=sub(code,pos,end);
      // NEW-3 (tests/wasm-ir-v2-unk-globals.test.mjs): a CR or masked
      // /* c */ after extern unsigned char unk_1000[]; supplies no storage.
      Cursor c{line};
      c.space();
      const Str raw=sub(text,pos,end);
      const bool directive=inDirective || c.at()=='#';
      const U start=c.i;
      const bool externArray=!directive && c.take("extern unsigned char ") &&
          unk_globals::unknown(c.id()) && c.take("[];");
      const U after=c.i;
      c.space();
      if (!startedInBlock && !depth && externArray && c.i==line.n && completeComments(sub(raw,0,start),false) &&
          completeComments(sub(raw,after,raw.n),true)) {
        if (mode!=1) __builtin_memset(visible+pos,' ',line.n);
      } else if (!inDirective && (!depth || directive || startsExtern({line,start}))) {
        // R2-2 / R3-4 (tests/wasm-ir-v2-unk-globals.test.mjs): even
        // block-scope extern uint8_t unk_1000[]; has external linkage
        // and precludes a conflicting static const array above it.
        markDefined(line);
      }
      // R2-4 (cpp/tests/test_wasm_batch_native.cpp): a continued #define
      // LBRACE containing '{' must not hide a following static char unk_1000[1].
      // Splicing precedes comment masking, including on CRLF input.
      const U last=raw.n && raw.p[raw.n-1]=='\r' ? raw.n-1 : raw.n;
      inDirective=directive && last && raw.p[last-1]=='\\';
      // NEW-5 (test_wasm_batch_native.cpp): struct S { uint64_t unk_1000; }
      // and locals do not define globals. Macros ignore C scope and their
      // replacement tokens must not affect the surrounding brace depth.
      if (!directive) for (U j=0;j<line.n;++j) {
        if (line.p[j]=='{') ++depth;
        else if (line.p[j]=='}' && depth) --depth;
        // PR #10321 (test_wasm_batch_native.cpp): int x; static char unk_1[4];
        // or void f() {} static char unk_1[4]; already supplies storage.
        // At block scope only extern declarations supply linkage (R3-4).
        // definitionName stops at the first delimiter, keeping this linear.
        if (line.p[j]=='{' || line.p[j]=='}' || line.p[j]==';') {
          Cursor next{line,j+1};
          next.space();
          if (!depth || startsExtern(next)) markDefined(sub(line,next.i,line.n));
        }
      }
      pos=end+1;
    }
    if (mode==1) a.pos=mark;
  }
  if (mode!=1 && count) {
    // Bits 4..20 encode read ends through 65537. Bit 21 is independent.
    if (count==1 && rows[0].uses==1 && (rows[0].flags&Dynamic) &&
        forwardIndex(code,sub(text,rows[0].start,rows[0].start+rows[0].length)))
      rows[0].flags|=ForwardIndex;
    LvalueContext context;
    for (Cursor c{code};c.i<length;) {
      if (c.take('(')) {
        c.space();
        if (c.at()=='{') context.statement=true;
      } else if (is_word(c.at())) {
        const U start=c.i;
        while (is_word(c.at())) ++c.i;
        const Str word=sub(code,start,c.i);
        if (eq(word,"_Generic") || eq(word,"__builtin_choose_expr")) context.selector=true;
      } else ++c.i;
    }
    const bool qCopy=printerQCopy(text);
    U line=0,scanned=0,lastQLine=Nonfinite;
    unk_globals::words(code,[&](Str word,U start) {
      if (!unk_globals::unknown(word)) return;
      const U id=ids.get(word);
      if (!id) return;
      Entry& e=rows[id-1];
      // NEW-4 (tests/wasm-pseudoc-batch.test.mjs): after an unbounded
      // escape in repeated )unk_1 no later read can restore the range.
      // A byte-pointer escape can still have a finite mode 6 range.
      if ((e.flags&Defined) || ((e.flags&Escapes) && (!ranges || ranges[2*(id-1)]==Nonfinite))) return;
      while (scanned<start) if (code.p[scanned++]=='\n') line=scanned;
      U first=0;
      U end=readEnd(code,line,start,word.n,first,context);
      if (!end && qCopy) {
        end=qReadEnd(text,line,start,word.n,lastQLine);
        if (end) first=end-16;
      }
      if (ranges) {
        U& lo=ranges[2*(id-1)];
        U& hi=ranges[2*(id-1)+1];
        const U last=end ? end : byteReadEnd(code,line,start,word.n,first,context);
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
