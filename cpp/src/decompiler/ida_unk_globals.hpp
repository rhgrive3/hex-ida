// IR v2 global names. Discover the exact lookup order, then replay on the
// same source after the host has resolved symbols outside shared scratch.
#pragma once
namespace ida_cleanup::unk_globals {
using display::Scan;
constexpr U MaxTokens=32768;

inline bool hexSuffix(Str word,const char* prefix) {
  Cursor c{word};
  if (!c.take(prefix) || c.i==word.n) return false;
  while (is_hex(c.at())) ++c.i;
  return c.i==word.n;
}
inline bool unknown(Str word) { return hexSuffix(word,"unk_"); }

// REG-IR-V2-UNK-BATCH (tests/wasm-pseudoc-batch.test.mjs).
// In '/* unk_A */ puts("unk_A"); use(unk_A)' change only the last
// occurrence. Copy untouched bytes from the source, including BOM and
// multiline literals. Masking preserves byte offsets and physical lines.
struct MaskState {
  char quote=0;
  bool block=false,line=false;
};
inline U mask(char* p,U n,MaskState& state) {
  auto& [quote,block,line]=state;
  U bound=0;
  for (U i=0;i<n;++i) {
    const char c=p[i],next=i+1<n?p[i+1]:0;
    if (c=='\n') { line=false; continue; }
    if (line) {
      // NEW-5 (test_wasm_batch_native.cpp): a spliced // comment hides
      // the next static char unk_1000[1]; too. Keep the physical newline.
      p[i]=' ';
      if (c=='\\' && next=='\n') ++i;
      else if (c=='\\' && next=='\r' && i+2<n && p[i+2]=='\n') {
        p[i+1]=' ';
        i+=2;
      }
      continue;
    }
    if (block) {
      if (c=='*' && next=='/') { block=false; p[i++]=' '; }
    } else if (quote) {
      if (c==quote) quote=0;
      else if (c=='\\' && i+1<n && next!='\n') p[i++]=' ';
    } else if (c=='/' && (next=='*' || next=='/')) {
      block=next=='*'; line=!block; p[i++]=' ';
    } else if (c=='"' || c=='\'') quote=c;
    else {
      if (c=='u' && next=='n' && i+4<n && p[i+2]=='k' && p[i+3]=='_' &&
          is_hex(p[i+4]) && (!i || !is_word(p[i-1]))) ++bound;
      continue;
    }
    p[i]=' ';
  }
  return bound<MaxTokens?bound:MaxTokens;
}

template<class F> inline void words(Str t,F fn) {
  Cursor c{t};
  while (c.i<t.n) {
    const U start=c.i;
    if (!is_word(c.at())) { ++c.i; continue; }
    while (is_word(c.at())) ++c.i;
    if (is_ident_start(t.p[start])) fn(sub(t,start,c.i),start);
  }
}

inline bool definition(Str line) {
  Scan c(line); c.spaces();
  if (c.take("#define")) return c.spaces() && unknown(c.id());
  if (c.take("_Alignas(") && !(c.digits() && c.take(')') && c.spaces())) return false;
  if (!c.one("static extern")) return false;
  while (c.i<line.n && c.at()!=';' && c.at()!='=') {
    if (!is_word(c.at())) { ++c.i; continue; }
    const U start=c.i;
    while (is_word(c.at())) ++c.i;
    if (unknown(sub(line,start,c.i))) {
      c.spaces();
      if (c.at()=='[') return true;
    }
  }
  return false;
}

// REG-IR-V2-UNK-SYMBOL-NAME / A-NEW-8: constructor(101) can occur before
// or after void. A memcpy inside __hex_reloc_* initializes backing bytes,
// not an address use. Accept at most one nested attribute argument list.
inline bool attribute(Scan& c) {
  if (!c.take("__attribute__")) return true;
  c.spaces();
  if (!c.take("((")) return false;
  while (c.i<c.t.n && c.at()!=')') {
    if (!c.take('(')) { ++c.i; continue; }
    while (c.i<c.t.n && c.at()!='(' && c.at()!=')') ++c.i;
    if (!c.take(')')) return false;
  }
  return c.take("))") && c.spaces();
}
inline bool constructor(Str line) {
  Scan c(line); c.spaces();
  if (!c.take("static") || !c.spaces() || !attribute(c) ||
      !c.take("void") || !c.spaces() || !attribute(c) || !c.take("__hex_reloc_")) return false;
  while (is_word(c.at())) ++c.i;
  c.spaces();
  return c.take('(');
}

// The outer cast must be a pointer. Match the emitted type grammar, not
// arbitrary parenthesized expressions. Consume qualifiers and stars in a
// single direction even on a malformed cast with many qualifiers.
inline bool cast(Scan& c,bool pointer) {
  if (!c.take('(')) return false;
  c.spaces();
  const char* quals=pointer?"const volatile restrict":"const volatile restrict unsigned signed";
  while (true) {
    const Str id=c.id();
    if (!id.n) return false;
    const U end=c.i;
    if (any(id,quals) && c.spaces() && is_ident_start(c.at())) continue;
    c.i=end;
    break;
  }
  while (is_word(c.at()) || c.at()==' ') ++c.i;
  if (pointer && c.at()!='*') return false;
  while (c.take('*')) {
    c.spaces();
    if (pointer) while (c.one(quals)) if (!c.spaces()) return false;
  }
  if (!c.take(')')) return false;
  c.spaces();
  return true;
}

// REG-IR-V2-UNK-SYMBOL-NAME / A-R2-7: *(T*)((uintptr_t)unk_a) means
// a scalar. *(T*)((uintptr_t)unk_a + 4) and *(T*)(unk_a)[i] do not.
// Check the grouped operand separately because (unk_a) also parses as a
// cast in a longer chain. No recursive descent or regex backtracking.
inline Str scalar(Scan& c) {
  c.spaces();
  if (!cast(c,true)) return {};
  for (bool grouped=true;;grouped=false) {
    Scan p=c;
    if (!grouped || p.take('(')) {
      p.spaces();
      while (true) {
        Scan end=p;
        const bool wrapped=grouped && end.take('(');
        end.spaces();
        const Str name=end.id();
        end.spaces();
        if (unknown(name) && (!wrapped || end.take(')'))) {
          end.spaces();
          if (!grouped || end.take(')')) {
            end.spaces();
            if (end.at()!='[') { c=end; return name; }
          }
        }
        if (!cast(p,false)) break;
      }
    }
    if (!grouped) return {};
  }
}

inline bool usable(Str name,bool display) {
  Cursor c{name};
  if (!c.id().n || c.i!=name.n || begins(name,"__hex_") ||
      hexSuffix(name,"unk_") || hexSuffix(name,"sub_") || hexSuffix(name,"loc_")) return false;
  if (display) return !begins(name,"__builtin_");
  return !begins(name,"__") && !(name.n>=2 && name.p[0]=='_' && name.p[1]>='A' && name.p[1]<='Z');
}

// Distinct spellings trigger distinct resolver calls. Counts, however,
// belong to the full address. Normalize hex digits instead of truncating
// an address to a JS Number or silently accepting a uint64_t overflow.
inline Str key(Arena& a,Str token) {
  U i=4;
  while (i+1<token.n && token.p[i]=='0') ++i;
  auto* digits=a.alloc<char>(token.n-i);
  if (!digits) return {};
  for (U j=i;j<token.n;++j) digits[j-i]=upper(token.p[j]);
  return {digits,token.n-i};
}

struct Link {
  Symbol* address; // bits = all uses, width = scalar uses
  Symbol* name;    // value = first address key, bits = collision
};

// Every use must have an exact entry in the discovery table. Reject a
// mismatch before indexing, including on a malformed replay packet.
inline Link* lookup(Table& tokens,Link* links,Str word) {
  const U id=tokens.get(word);
  if (!id) { tokens.arena.failed=true; return nullptr; }
  return &links[id-1];
}

inline void classify(Str code,Table& tokens,Link* links,Table& names) {
  bool inCtor=false;
  int depth=0;
  for (U pos=0;pos<code.n;) {
    const U end=findChar(code,'\n',pos);
    const Str line=sub(code,pos,end);
    pos=end+1;
    if (!inCtor && constructor(line)) { inCtor=true; depth=0; }
    const bool count=!inCtor && !definition(line);
    if (inCtor) {
      bool close=false;
      for (U j=0;j<line.n;++j) {
        if (line.p[j]=='{') ++depth;
        if (line.p[j]=='}') { --depth; close=true; }
      }
      if (close && depth<=0) inCtor=false;
    }
    words(line,[&](Str w,U) {
      // Even a declaration, helper or scalar blocks a name collision.
      if (auto* name=names.find(w)) name->bits=1;
      if (count && unknown(w)) {
        if (auto* link=lookup(tokens,links,w)) ++link->address->bits;
      }
    });
    if (!count) continue;
    Scan c(line);
    while (c.i<line.n) {
      if (!c.take('*')) { ++c.i; continue; }
      Scan candidate=c;
      const Str w=scalar(candidate);
      if (!w.n) continue;
      if (auto* link=lookup(tokens,links,w)) ++link->address->width;
      c=candidate;
    }
  }
}

// op 25: n=1 collects, n=2 names exportable C, n=3 names display C.
// Input: number of names, one byte length per name, UTF-8 source, names.
// Output: offset and size of the resolver list or the complete edited text.
// All tables, including their backing strings, are local to this invocation.
inline int32_t run(U* buffer,U bytes,U n,U length) {
  if (bytes<8 || n>3 || buffer[0]>MaxTokens) return -1;
  const U count=buffer[0],prefix=4+4*count;
  if ((n==1)!=(count==0) || prefix>bytes || length>bytes-prefix) return -1;
  U end=prefix+length;
  for (U i=0;i<count;++i) {
    if (buffer[i+1]>bytes-end) return -1;
    end+=buffer[i+1];
  }
  Arena a{reinterpret_cast<char*>(buffer),end,bytes};
  const Str source{a.data+prefix,length};
  char* masked=a.data+prefix;
  if (count) {
    masked=a.alloc<char>(length);
    if (!masked) return -1;
    __builtin_memcpy(masked,source.p,length);
  }
  MaskState state;
  const U bound=mask(masked,length,state);
  const Str code{masked,length};
  Table tokens(a,count?count:bound),addresses(a,count),names(a,count);
  auto* links=a.alloc<Link>(count);
  if (a.failed) return -1;
  U seen=0,input=prefix+length,start=a.pos;
  words(code,[&](Str w,U) {
    if (a.failed || !unknown(w)) return;
    auto* token=tokens.find(w,true);
    if (!token || token->bits) return;
    if (seen==bound || (count && seen==count)) { a.failed=true; return; }
    token->bits=++seen;
    if (!count) {
      if (seen>1) a.put("\n");
      a.put("0x"); a.put(sub(w,4,w.n));
      return;
    }
    const Str addr=key(a,w);
    auto& link=links[seen-1];
    link.address=addresses.find(addr,true);
    const Str candidate{a.data+input,buffer[seen]};
    input+=candidate.n;
    if (!usable(candidate,n==3)) return;
    link.name=names.find(candidate,true);
    if (!link.name) return;
    if (!link.name->value.n) link.name->value=addr;
    else if (!eq(link.name->value,addr)) link.name->bits=1;
  });
  if (a.failed || (count && seen!=count)) return -1;
  if (count) {
    classify(code,tokens,links,names);
    start=a.pos;
    U last=0;
    words(code,[&](Str w,U offset) {
      if (a.failed || !unknown(w)) return;
      const auto* link=lookup(tokens,links,w);
      if (!link || !link->name || link->name->bits || !link->address->bits ||
          (n==2 && link->address->width>=link->address->bits)) return;
      a.put(sub(source,last,offset));
      a.put(link->name->name);
      last=offset+w.n;
    });
    if (last) a.put(sub(source,last,length));
    if (a.failed) return -1;
  }
  buffer[0]=start;
  buffer[1]=a.pos-start;
  return int32_t(seen);
}
} // namespace ida_cleanup::unk_globals
