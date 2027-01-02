// Freestanding text passes. Every input and output is an offset into one
// bounded lease. Line metadata (address, kind, row) stays with the caller.
#pragma once
namespace ida_cleanup {
using namespace hex_ida;
using U=uint32_t;
using V=uint64_t;
inline Str sub(Str t,U a,U b) { return {t.p+a,b-a}; }
inline bool eq(Str a,Str b) { return str_eq(a,b.p,b.n); }
inline bool eq(Str a,const char* b) { return str_eq_c(a,b); }
inline U len(const char* s) { U n=0; while(s[n]) ++n; return n; }
inline Str lit(const char* s) { return {s,len(s)}; }
inline bool any(Str word,const char* words) {
  if (!word.n) return false;
  for (const char* s=words;*s;) {
    const char* p=s;
    while (*s && *s!=' ') ++s;
    if (str_eq(word,p,U(s-p))) return true;
    if (*s) ++s;
  }
  return false;
}
struct Cursor {
  Str t;
  U i=0;
  char at() const { return i<t.n?t.p[i]:0; }
  bool space() { U start=i; while (is_ws(at())) ++i; return start!=i; }
  bool take(char c) {
    if (i==t.n || at()!=c) return false;
    ++i; return true;
  }
  bool take(const char* s) {
    U j=i;
    while (*s) if (j>=t.n || t.p[j++]!=*s++) return false;
    i=j; return true;
  }
  Str id() {
    U start=i;
    if (is_ident_start(at())) while (is_word(at())) ++i;
    return sub(t,start,i);
  }
  bool one(const char* words) {
    U start=i;
    if (any(id(),words)) return true;
    i=start; return false;
  }
  bool end() { space(); return i==t.n || take("//"); }
};
struct Row { Str text; U flags; bool drop; };
struct Arena {
  char* data;
  U pos,cap;
  bool failed=false;
  template<class T> T* alloc(U n) {
    const U start=(pos+7)&~7u;
    if (start>cap || n>(cap-start)/sizeof(T)) { failed=true; return nullptr; }
    pos=start+n*sizeof(T);
    auto* p=reinterpret_cast<T*>(data+start);
    __builtin_memset(p,0,n*sizeof(T));
    return p;
  }
  void put(Str t) {
    if (failed || t.n>cap-pos) { failed=true; return; }
    if (t.n) __builtin_memcpy(data+pos,t.p,t.n);
    pos+=t.n;
  }
  void put(const char* t) { put(lit(t)); }
  Str since(U start) const { return {data+start,pos-start}; }
};

template<class Fn>
void tokens(Str line,bool& block,Fn fn) {
  Cursor c{line};
  while (c.i<line.n) {
    if (block) {
      if (c.take("*/")) block=false;
      else ++c.i;
    } else if (c.take("//")) return;
    else if (c.take("/*")) block=true;
    else if (c.at()=='"' || c.at()=='\'') {
      char q=c.at(); ++c.i;
      while (c.i<line.n && !c.take(q)) {
        c.take('\\');
        if (c.i<line.n) ++c.i;
      }
    } else if (is_word(c.at())) {
      U a=c.i;
      while (is_word(c.at())) ++c.i;
      fn(sub(line,a,c.i),a);
    } else ++c.i;
  }
}

Str declaration(Str text) {
  Cursor c{text}; c.space();
  while (c.one("const volatile register static")) if (!c.space()) return {};
  Str type=c.id();
  while (type.n) {
    bool sp=c.space();
    while (c.take('*')) sp=c.space();
    if (!sp) return {};
    Str name=c.id();
    if (!name.n) return {};
    U after=c.i; c.space();
    if (c.take(';') && c.end()) return name;
    if (!any(type,"unsigned signed long short struct union enum")) return {};
    type=name; c.i=after;
  }
  return {};
}

struct Alias {
  Str digits,preferred,fallback;
  bool declared,emitted;
};
inline char upper(char c) { return c>='a' && c<='f'?c-32:c; }

// REG-IDA-ALIASES (wasm-pseudoc-batch): local_p10 denotes a positive
// offset. Only a full high-bit-set 64-bit spelling is a negative offset.
// Skip comment and literal contents in both collection and substitution.
bool aliases(Arena& a,Row* rows,U n) {
  U count=0;
  bool block=false;
  for (U i=0;i<n;++i) tokens(rows[i].text,block,[&](Str w,U){
    Cursor c{w}; if (c.take("var_") || c.take("local_")) ++count;
  });
  if (!count) return true;
  U slots=2;
  while (slots<count*2) slots*=2;
  auto* table=a.alloc<Alias>(slots);
  if (!table) return false;
  auto lookup=[&](Str w,bool collect,bool& negative)->Alias* {
    Cursor c{w};
    const bool var=c.take("var_");
    if (!var && !c.take("local_")) return nullptr;
    negative=!var && c.take('p');
    Str key=sub(w,c.i,w.n);
    if (!key.n) return nullptr;
    for (U j=0;j<key.n;++j) if (!is_hex(key.p[j])) return nullptr;
    char buf[16];
    if (negative) {
      if (key.n!=16 || key.p[0]<'8') return nullptr;
      V x=0;
      for (U j=0;j<16;++j) {
        char h=upper(key.p[j]);
        x=x*16+(h<='9'?h-'0':h-'A'+10);
      }
      x=V(0)-x;
      for (U j=16;j--;) { buf[j]="0123456789ABCDEF"[x&15]; x>>=4; }
      key={buf,16};
    }
    while (key.n>1 && *key.p=='0') { ++key.p; --key.n; }
    U h=2166136261u;
    for (U j=0;j<key.n;++j) h=(h^U(upper(key.p[j])))*16777619u;
    for (U probe=0;probe<128;++probe) {
      Alias& e=table[(h+probe)&(slots-1)];
      if (!e.digits.n) {
        if (!collect) return nullptr;
        if (negative) {
          U start=a.pos; a.put("var_"); a.put(key);
          if (a.failed) return nullptr;
          e.fallback=a.since(start);
          e.digits=sub(e.fallback,4,e.fallback.n);
        } else e.digits=key;
      }
      if (key.n!=e.digits.n) continue;
      bool match=true;
      for (U j=0;j<key.n;++j) if (upper(key.p[j])!=upper(e.digits.p[j])) {match=false;break;}
      if (!match) continue;
      if (collect && var && !e.preferred.n) e.preferred=w;
      if (negative && !e.fallback.n && collect) {
        U start=a.pos; a.put("var_"); a.put(key); e.fallback=a.since(start);
      }
      return &e;
    }
    a.failed=true; return nullptr;
  };
  block=false;
  for (U i=0;i<n;++i) {
    Str decl=declaration(rows[i].text);
    tokens(rows[i].text,block,[&](Str w,U){
      bool neg=false;
      auto* entry=lookup(w,true,neg);
      if (entry && eq(w,decl) && eq(entry->preferred,w)) entry->declared=true;
    });
    if (a.failed) return false;
  }
  block=false;
  for (U i=0;i<n;++i) {
    Str t=rows[i].text,decl=declaration(t);
    U pos=0,start=a.pos;
    tokens(t,block,[&](Str w,U index){
      if (w.p[0]!='l') return;
      bool neg=false;
      auto* e=lookup(w,false,neg);
      if (!e) return;
      Str value=e->preferred.n?e->preferred:neg?e->fallback:Str{};
      if (!value.n) return;
      if (eq(w,decl)) {
        rows[i].drop=e->declared || e->emitted;
        e->emitted=true;
      }
      a.put(sub(t,pos,index)); a.put(value); pos=index+w.n;
    });
    if (pos) { a.put(sub(t,pos,t.n)); rows[i].text=a.since(start); }
    if (a.failed) return false;
  }
  return true;
}

bool types(Arena&,Row*,U);
bool finishLines(Arena&,Row*,U);
bool strings(Arena&,Row*,U);
bool stack(Arena&,Row*,U);
} // namespace ida_cleanup

namespace ida_cleanup {
struct Decl {
  U indent;
  Str name,value,type;
  bool cast;
};
Decl assignment(Str t,bool shadow) {
  Cursor c{t}; c.space();
  U ind=c.i;
  if (!shadow && c.one("unsigned signed")) c.space();
  if (!c.one(shadow?"uint64":"int uint32_t int32_t uint64 uint64_t int64_t uint32 int32") || !c.space()) return {};
  Str name=c.id();
  c.space(); if (!name.n || !c.take('=')) return {};
  c.space();
  U pos=c.i;
  if (shadow) { c.take("(uint64)"); c.take("(uintptr_t)"); }
  Str value=c.id();
  if (!value.n || !c.take(';') || (c.at() && !(c.space(),c.take("//")))) return {};
  return {ind,name,value,str_trim(sub(t,ind,U(name.p-t.p))),t.p+pos!=value.p};
}
bool contains(Str t,Str word) {
  Cursor c{t};
  while (c.i<t.n) {
    if (!is_word(c.at())) { ++c.i; continue; }
    U start=c.i;
    while (is_word(c.at())) ++c.i;
    if (eq(sub(t,start,c.i),word)) return true;
  }
  return false;
}
bool foldAliases(Arena& a,Row* rows,U n) {
  // Walk backwards once to index the final use within each function.
  struct Use { Str name; U last,scope; };
  U cap=2;
  while (cap<2*n) cap*=2;
  auto* uses=a.alloc<Use>(cap);
  auto* decls=a.alloc<Decl>(n);
  auto* ends=a.alloc<U>(n);
  if (!uses || !decls || !ends) return false;
  auto find=[&](Str name)->Use* {
    U h=hash_name(name.p,name.n);
    for (U i=0;i<128;++i) {
      auto* u=&uses[(h+i)&(cap-1)];
      if (!u->name.n || eq(u->name,name)) return u;
    }
    return nullptr;
  };
  for (U i=0;i<n;++i) {
    auto& d=decls[i]=assignment(rows[i].text,false);
    if (!d.name.n) continue;
    auto* u=find(d.name);
    if (!u) return false;
    u->name=d.name;
  }
  for (U i=n,scope=1;i--;) {
    Str t=rows[i].text;
    if ((rows[i].flags&1) && t.n && t.p[0]=='}') {
      ++scope;
    }
    if (decls[i].name.n) { auto* u=find(decls[i].name); if (u->scope==scope) ends[i]=u->last; }
    Cursor c{t};
    while (c.i<t.n) {
      if (!is_word(c.at())) { ++c.i; continue; }
      U start=c.i;
      while (is_word(c.at())) ++c.i;
      auto* u=find(sub(t,start,c.i));
      if (u && u->name.n && u->scope!=scope) {u->scope=scope;u->last=i;}
    }
  }
  for (U i=0;i+1<n;++i) {
    const Decl d=decls[i],next=decls[i+1];
    // C6-001 (tests/decompiler/part3-c6.test.mjs): int32_t a=x; uint64_t b=a;
    // must sign-extend 0x80000000. Only identical conversions are idempotent.
    // Also avoid capturing the source in a shadowing declarator (int x=x).
    if (!d.name.n || !next.name.n || d.indent!=next.indent || eq(d.name,d.value) ||
        !eq(d.type,next.type) || eq(d.value,next.name) ||
        !eq(next.value,d.name) || ends[i]>i+1) continue;
    Str t=rows[i+1].text;
    U pos=U(next.value.p-t.p),start=a.pos;
    a.put(sub(t,0,pos)); a.put(d.value); a.put(sub(t,pos+next.value.n,t.n));
    if (a.failed) return false;
    rows[i].drop=true;
    rows[i+1].text=a.since(start);
    decls[i+1]=assignment(rows[i+1].text,false);
  }
  return true;
}
struct Ptr { Str name; U size; bool constant; };
U width(Str type) {
  if (any(type,"int int32_t uint32_t uint32 int32")) return 4;
  if (any(type,"char uint8_t int8_t")) return 1;
  if (any(type,"uint64 uint64_t int64_t int64 long")) return 8;
  if (any(type,"short uint16_t int16_t")) return 2;
  return 0;
}
Ptr param(Str arg) {
  Cursor c{arg}; c.space();
  bool constant=false;
  if (c.one("const")) { constant=true; c.space(); }
  while (c.one("volatile const")) c.space();
  if (c.one("unsigned signed")) c.space();
  Str base=c.id();
  U size=width(base);
  if (!size) {
    if (any(base,"struct union")) { if (!c.space() || !c.id().n) return {}; }
    else if (!eq(base,"void") && !(base.n==14 && Cursor{base}.take("hex_s_"))) return {};
  }
  c.space(); if (!c.take('*')) return {};
  c.space();
  if (!size) while (c.one("const restrict")) c.space();
  Str name=c.id(); c.space();
  return !c.at()?Ptr{name,size,constant}:Ptr{};
}
bool variadic(Str t) {
  Cursor c{t};
  while (c.at()) {
    if (!is_ident_start(c.at())) { ++c.i; continue; }
    Str id=c.id(); c.space();
    if (c.at()=='(' && any(id,"printf fprintf sprintf snprintf vprintf vfprintf vsprintf vsnprintf __printf_chk __fprintf_chk __sprintf_chk __snprintf_chk scanf fscanf sscanf syslog open fcntl ioctl execl execlp execle")) return true;
  }
  return false;
}
bool decimal(Cursor& c,U& num) {
  if (!is_digit(c.at())) return false;
  num=0;
  while (is_digit(c.at())) {
    if (num>429496728) return false;
    num=num*10+U(c.at()-'0'); ++c.i;
  }
  return true;
}
void number(Arena& a,U x) {
  char buf[10]; U n=10;
  do { buf[--n]=char('0'+x%10); x/=10; } while (x);
  a.put({buf+n,10-n});
}

// REG-IDA-TYPES (wasm-pseudoc-batch): only remove a pointer shadow
// after checking every use. In particular a variadic %p argument still
// requires void*, and an unaligned offset cannot become an array index.
bool pointerUses(Arena& a,Row& row,Ptr p,Str name,bool shadow,bool varargs,bool apply) {
  Str t=row.text;
  U start=a.pos,copy=0;
  bool block=false;
  for (U i=0;i<t.n;) {
    Cursor c{t,i};
    if (c.take("//")) { if (shadow && contains(sub(t,i,t.n),name)) return false; break; }
    if (c.take("/*")) block=true;
    if (block || c.at()=='"' || c.at()=='\'') {
      char q=c.at();
      if (!block) ++c.i;
      while (c.at()) {
        if (block && c.take("*/")) { block=false;break; }
        if (!block && c.take(q)) break;
        if (!block) c.take('\\');
        if (c.at()) ++c.i;
      }
      if (shadow && contains(sub(t,i,c.i),name)) return false;
      i=c.i; continue;
    }
    if (shadow && is_word(c.at())) {
      while (is_word(c.at())) ++c.i;
      if (eq(sub(t,i,c.i),name)) {
        c.space();
        U op=c.i;
        if (!c.take("==") && !c.take("!=")) return false;
        c.space(); if (!c.take('0') || is_word(c.at())) return false;
        if (apply) {
          a.put(sub(t,copy,i)); a.put(p.name); a.put(" "); a.put(sub(t,op,op+2)); a.put(" 0");
        }
        copy=i=c.i; continue;
      }
      i=c.i; continue;
    }
    bool deref=c.take('*');
    ++i;
    if (!c.take('(')) continue;
    c.space(); U typeStart=c.i;
    bool constant=c.one("const");
    c.space(); Str type=c.id(); c.space();
    if (!c.take('*')) continue;
    U typeEnd=c.i;
    c.space(); if (!c.take(')')) continue;
    c.space();
    const bool isVoid=eq(type,"void");
    bool cast=false;
    if (isVoid) {
      if (shadow || deref || varargs || (p.constant && !constant)) continue;
      if (c.take("(uintptr_t)")) c.space();
    } else {
      if (!p.size || width(type)!=p.size || eq(type,"long")) continue;
      if (!shadow && c.take("(uint64)(uintptr_t)")) { cast=true; c.space(); }
      if ((!deref || (!shadow && p.size==1)) && !cast) continue;
    }
    bool indexed=!isVoid && deref && c.take('(');
    if (indexed) c.space();
    if (!eq(c.id(),name)) continue;
    U off=0; Str idx{};
    if (indexed) {
      c.space(); if (!c.take('+')) continue;
      c.space();
      if (is_digit(c.at())) {
        if (!decimal(c,off) || off%p.size) continue;
      } else {
        if (shadow) continue;
        bool shift=c.take('(');
        if (shift) c.space();
        if (c.take('(')) {
          if (!c.one("int32_t int64_t uint32_t uint64_t") || !c.take(')')) continue;
          c.space();
        }
        idx=c.id(); c.space();
        if (!idx.n || !(shift?c.take("<<"):c.take('*'))) continue;
        c.space(); U scale;
        if (!decimal(c,scale) || scale!=(shift?(p.size==2?1u:p.size==4?2u:3u):p.size)) continue;
        c.space(); if (shift && !c.take(')')) continue;
      }
      c.space(); if (!c.take(')')) continue;
    }
    if (apply) {
      a.put(sub(t,copy,i-1));
      if (indexed) {
        a.put(p.name); a.put("["); if (idx.n) a.put(idx); else number(a,off/p.size); a.put("]");
      } else {
        if (deref) a.put("*");
        if (!isVoid && (!deref || (!shadow && p.size==1))) {
          a.put("("); a.put(sub(t,typeStart,typeEnd)); a.put(")");
        }
        a.put(p.name);
      }
    }
    copy=i=c.i;
  }
  if (copy && apply) {
    a.put(sub(t,copy,t.n)); row.text=a.since(start);
  }
  return !a.failed;
}
// REG-COMPOUND-PRECEDENCE (tests/decompiler/compound-assign-precedence.test.mjs):
// `*a1 = *a1 * 3 + 1;` at *a1 == 4 is 13, while `*a1 *= 3 + 1;` is 16.
// C reads `L OP= T` as `L = L OP (T)`, so the fold keeps the value only when
// `L OP T` already parses as `L OP (T)`: every operator of T outside
// parentheses must bind tighter than OP. Equal precedence is refused too:
// `*p + a + b` may add a and b in a narrower type first. A call in T is refused
// because C sequences it differently around `=` and `OP=`. Same rule as
// foldableCompoundTail() in js/decompiler/ida-reexecutable.js.
U binaryRank(char k,char next,U& width) {
  width=1;
  if (k=='*' || k=='/' || k=='%') return 3;
  if (k=='+' || k=='-') return 4;
  if (k=='<' || k=='>') {
    if (next==k) {width=2; return 5;}
    if (next=='=') width=2;
    return 6;
  }
  if ((k=='=' || k=='!') && next=='=') {width=2; return 7;}
  if (k=='&') {if (next=='&') {width=2; return 11;} return 8;}
  if (k=='^') return 9;
  if (k=='|') {if (next=='|') {width=2; return 12;} return 10;}
  return 0;
}
// The text between the parentheses of `(x)(y)`: a cast if it spells a type.
bool castType(Str t) {
  Cursor c{t}; c.space();
  Str id=c.id();
  while (any(id,"const volatile")) {c.space(); id=c.id();}
  if (any(id,"unsigned signed")) {c.space(); id=c.id();}
  if (!any(id,"char short int long float double void size_t intptr_t uintptr_t")) {
    U i=0;
    if (i<id.n && id.p[i]=='u') ++i;
    if (id.n<i+4 || !eq(sub(id,i,i+3),"int")) return false;
    i+=3; const U digits=i;
    while (i<id.n && is_digit(id.p[i])) ++i;
    if (i==digits || (i!=id.n && !eq(sub(id,i,id.n),"_t"))) return false;
  }
  while (c.at()==' ' || c.at()=='\t' || c.at()=='*') ++c.i;
  return !c.at();
}
bool compoundTail(Str op,Str t) {
  U width=0;
  const U rank=binaryRank(op.p[0],op.n>1?op.p[1]:0,width);
  if (!rank || !t.n) return false;
  U open[64],depth=0; bool operand=false,name=false;
  for (U i=0;i<t.n;) {
    const char k=t.p[i],next=i+1<t.n?t.p[i+1]:0;
    if (k==' ' || k=='\t') {++i; continue;}
    if (k==',') {
      if (!depth) return false;
      ++i; operand=name=false; continue;
    }
    if (k=='/' && (next=='*' || next=='/')) return false; // a comment
    if (is_word(k)) {
      const bool digit=k>='0' && k<='9',hex=digit && k=='0' && (next=='x' || next=='X');
      for (++i;i<t.n;++i) {
        const char c=t.p[i],before=t.p[i-1];
        const bool exponent=digit && (hex?(before=='p' || before=='P'):(before=='e' || before=='E'));
        if (!is_word(c) && !(digit && c=='.') && !(exponent && (c=='+' || c=='-'))) break;
      }
      operand=true; name=!digit; continue;
    }
    if (k=='(' || k=='[') {
      if ((k=='(' && name) || depth==64) return false;
      open[depth++]=++i; operand=name=false; continue;
    }
    if (k==')' || k==']') {
      if (!depth) return false;
      // `(x)(y)` is a call unless the first pair spells a type.
      U j=i+1; while (j<t.n && (t.p[j]==' ' || t.p[j]=='\t')) ++j;
      if (k==')' && j<t.n && t.p[j]=='(' && !castType(sub(t,open[depth-1],i))) return false;
      --depth; ++i; operand=true; name=k==']'; continue;
    }
    if (k=='-' && next=='>') {i+=2; operand=name=false; continue;}
    if (k=='.') {++i; operand=name=false; continue;}
    if ((k=='+' || k=='-') && next==k) return false;
    if (!operand && (k=='-' || k=='+' || k=='*' || k=='&' || k=='~' || k=='!')) {++i; name=false; continue;}
    const U other=binaryRank(k,next,width);
    if (!other || (i+width<t.n && t.p[i+width]=='=' )) return false;
    if (!depth && other>=rank) return false;
    i+=width; operand=name=false;
  }
  return !depth && operand;
}
void compound(Arena& a,Row& row) {
  Str t=row.text;
  Cursor c{t}; c.space(); U indent=c.i;
  if (!c.take('*')) return;
  Str lhs=c.id(); c.space();
  if (!lhs.n || !c.take('=')) return;
  c.space(); if (!c.take('*') || !eq(lhs,c.id())) return;
  c.space(); U op=c.i;
  if (!(c.take('+')||c.take('-')||c.take('*')||c.take("<<")||c.take(">>")||c.take('&')||c.take('|')||c.take('^'))) return;
  U end=c.i;
  if (end==op+1 && c.at()==t.p[op] && (c.at()=='&' || c.at()=='|')) return; // && and ||
  c.space(); U rhs=c.i;
  while (c.at() && c.at()!=';') ++c.i;
  if (!compoundTail(sub(t,op,end),sub(t,rhs,c.i)) || !c.take(';') || c.at()) return;
  U start=a.pos;
  a.put(sub(t,0,indent+lhs.n+1)); a.put(" "); a.put(sub(t,op,end)); a.put("= "); a.put(sub(t,rhs,t.n));
  row.text=a.since(start);
}

bool types(Arena& a,Row* rows,U n) {
  // PR #10300 (compound-assign-precedence.test.mjs): *p = *p + x
  // reads a volatile pointer twice. Without qualifier resolution, leave
  // this batch alone if a volatile or atomic lvalue might be involved.
  bool observable=false;
  for (U i=0;i<n && !observable;++i) {
    observable=contains(rows[i].text,lit("volatile")) || contains(rows[i].text,lit("_Atomic"));
  }
  if (!foldAliases(a,rows,n)) return false;
  U begin=n,limit=n;
  Ptr params[128]; U count=0;
  for (U i=n;i-->1;) {
    if (!eq(rows[i].text,"{")) continue;
    Str sig=str_trim(rows[i-1].text);
    if (!sig.n || sig.p[sig.n-1]!=')') continue;
    begin=i+1;
    Cursor c{sig};
    while (c.at() && c.at()!='(') ++c.i;
    if (!c.take('(')) break;
    while (c.i<sig.n-1) {
      U k=c.i;
      while (c.i<sig.n-1 && c.at()!=',') ++c.i;
      Ptr p=param(sub(sig,k,c.i));
      if (p.name.n) {
        if (count==128) return false;
        params[count++]=p;
      }
      ++c.i;
    }
    break;
  }
  for (U i=begin;i<n;++i) if (rows[i].text.n && rows[i].text.p[0]=='}') {limit=i;break;}
  V budget=64000000;
  for (U i=begin;i<limit && count;++i) {
    if (rows[i].drop) continue;
    Decl d=assignment(rows[i].text,true);
    if (!d.name.n || eq(d.name,d.value)) continue;
    for (U k=0;k<count;++k) {
      Ptr p=params[k];
      if (!p.size || !eq(p.name,d.value)) continue;
      bool safe=true;
      for (U j=i+1;j<limit && safe;++j) {
        if (rows[j].drop) continue;
        if (budget<rows[j].text.n+1) return false;
        budget-=rows[j].text.n+1;
        safe=pointerUses(a,rows[j],p,d.name,true,false,false);
      }
      if (!safe) break;
      for (U j=i+1;j<limit;++j)
        if (!rows[j].drop && !pointerUses(a,rows[j],p,d.name,true,false,true)) return false;
      rows[i].drop=true;
      break;
    }
  }
  bool continuation=false;
  for (U i=0;i<n;++i) {
    if (rows[i].drop) continue;
    if (i>=begin && i<limit && count) {
      bool varargs=variadic(rows[i].text);
      for (U j=0;j<count;++j) {
        if (budget<rows[i].text.n+1) return false;
        budget-=rows[i].text.n+1;
        if (contains(rows[i].text,params[j].name) &&
            !pointerUses(a,rows[i],params[j],params[j].name,false,varargs || continuation,true)) return false;
      }
      Str t=str_trim(rows[i].text);
      continuation=varargs && t.n && t.p[t.n-1]!=';';
    }
    if (!observable) compound(a,rows[i]);
    if (a.failed) return false;
  }
  return true;
}
} // namespace ida_cleanup

namespace ida_cleanup {
struct Symbol { Str name,value; U bits,width; };
struct Table {
  Symbol* cells;
  U mask;
  Arena& arena;
  Table(Arena& a,U size):cells(nullptr),mask(1),arena(a) {
    while (mask<size*2) mask*=2;
    cells=a.alloc<Symbol>(mask--);
  }
  Symbol* find(Str name,bool insert=false) {
    if (!name.n || !cells) return nullptr;
    U h=hash_name(name.p,name.n);
    for (U j=0;j<128;++j) {
      Symbol* s=&cells[(h+j)&mask];
      if (!s->name.n) {
        if (!insert) return nullptr;
        s->name=name;
      }
      if (eq(s->name,name)) return s;
    }
    if (insert) arena.failed=true;
    return nullptr;
  }
  U get(Str name) { auto* s=find(name); return s?s->bits:0; }
  void add(Str name,U bits) { if (auto* s=find(name,true)) s->bits|=bits; }
};

bool top(Row r) {
  if (r.flags&2) return !r.text.n || !is_ws(*r.text.p);
  return r.flags&1;
}
bool begins(Str s,const char* prefix) { return Cursor{s}.take(prefix); }
bool ends(Str s,char ch) { return s.n && s.p[s.n-1]==ch; }
U findChar(Str s,char ch,U from=0) {
  while (from<s.n && s.p[from]!=ch) ++from;
  return from;
}
U matching(Str s,U open,char left='(',char right=')') {
  U depth=0;
  char quote=0;
  for (U i=open;i<s.n;++i) {
    char ch=s.p[i];
    if (quote) {
      if (ch=='\\') ++i;
      else if (ch==quote) quote=0;
    } else if (ch=='"' || ch=='\'') quote=ch;
    else if (ch==left) ++depth;
    else if (ch==right && !--depth) return i;
  }
  return s.n;
}
template<class F> void split(Str text,F fn) {
  U start=0;
  for (U i=0;i<text.n;++i) {
    if (text.p[i]=='(') i=matching(text,i);
    else if (text.p[i]=='[') i=matching(text,i,'[',']');
    else if (text.p[i]==',') { fn(str_trim(sub(text,start,i))); start=i+1; }
  }
  if (start<text.n) fn(str_trim(sub(text,start,text.n)));
}
bool integer(Str id) {
  return any(id,"int long short char uint8 uint16 uint32 uint64 int8 int16 int32 int64 uint8_t uint16_t uint32_t uint64_t int8_t int16_t int32_t int64_t intptr_t uintptr_t intmax_t uintmax_t size_t ssize_t ptrdiff_t");
}
bool badType(Str t) { return any(t,"return goto case default else do if while for switch sizeof break continue typedef"); }
void signature(Table& funcs,Str t) {
  Cursor c{t};
  bool known=true,type=false;
  while (c.at()) {
    if (c.take('*')) { known=false; c.space(); continue; }
    Str id=c.id(); c.space();
    if (!id.n || badType(id)) return;
    if (c.at()=='(') {
      if (type && !begins(sub(t,c.i,t.n),"(*") && !begins(sub(t,c.i,t.n),"( *")) funcs.add(id,known?1:2);
      return;
    }
    if (any(id,"extern static inline __inline__ __inline const volatile")) continue;
    type=true;
    if (!integer(id) && !any(id,"unsigned signed")) known=false;
  }
}

struct Binding { Str name; bool declared,ptr; };
Binding binding(Str t,bool following=false) {
  Cursor c{t};
  U ids=0;
  bool star=false;
  Str name{};
  c.space();
  while (c.at() && c.at()!='=' && c.at()!=';') {
    if (c.take('*')) { star=true; c.space(); continue; }
    name=c.id();
    if (!name.n || badType(name)) return {};
    ++ids; c.space();
    if (c.at() && c.at()!='=' && c.at()!=';' && !eq(name,"const")) star=false;
  }
  return {name,following || ids>1,star};
}

bool finishLines(Arena& a,Row* rows,U n) {
  bool uintptr=false,header=false;
  U insert=0,used=0,declared=0;
  Table funcs(a,n);
  for (U i=0;i<n;++i) {
    Str t=str_trim(rows[i].text);
    if (top(rows[i])) signature(funcs,t);
    Cursor c{t};
    if (c.take('#')) {
      c.space();
      if (c.one("include")) {
        insert=i+1; c.space();
        if (c.take("<string.h>")) header=true;
        else if (c.take("<stdint.h>")) uintptr=true;
      }
    }
    Cursor prefix{t};
    bool ext=prefix.one("extern"),v=prefix.one("void");
    prefix.space(); bool proto=v && prefix.take('*'); prefix.space();
    proto=proto && prefix.one("memset memcpy memmove");
    while (c.at()) {
      if (!is_ident_start(c.at())) { ++c.i; continue; }
      Str id=c.id(); c.space();
      if (eq(id,"uintptr_t")) uintptr=true;
      if (c.at()!='(') continue;
      U bit=eq(id,"memset")?1:eq(id,"memcpy")?2:eq(id,"memmove")?4:0;
      if (!bit) continue;
      if (!ext && !proto) used|=bit;
      if (ext || v) {
        Cursor tail{t,findChar(t,')',c.i)};
        if (tail.take(')')) { tail.space(); if (tail.at()==';') declared|=bit; }
      }
    }
  }
  if (!header && (used&~declared)) rows[insert<n?insert:n-1].flags|=insert<n?8:16;
  for (U i=0;i<n;++i) {
    Str t=str_trim(rows[i].text);
    if (!top(rows[i]) || !ends(t,'{') || begins(t,"#") || Cursor{t}.one("typedef struct union enum")) continue;
    Str sig=eq(t,"{")?(i?str_trim(rows[i-1].text):Str{}):str_trim(sub(t,0,t.n-1));
    if (!ends(sig,')')) continue;
    U end=i+1;
    while (end<n && !(top(rows[end]) && begins(str_trim(rows[end].text),"}"))) ++end;
    if (end==n) break;
    Table vars(a,end-i+32);
    auto note=[&](Binding b) { if (b.declared) vars.add(b.name,b.ptr?1:2); };
    U open=findChar(sig,'(');
    if (open<sig.n-1) split(sub(sig,open+1,sig.n-1),[&](Str arg){note(binding(arg));});
    for (U j=i+1;j<end;++j) {
      Str line=rows[j].text;
      U semi=findChar(line,';');
      if (semi==line.n) continue;
      bool first=true,decl=false;
      split(sub(line,0,semi),[&](Str part){
        if (!first && !decl) return;
        auto b=binding(part,!first);
        if (first) decl=b.declared;
        note(b); first=false;
      });
    }
    for (U j=i+1;j<end;++j) {
      Str line=rows[j].text;
      U semi=findChar(line,';'),assign=findChar(line,'=');
      if (semi==line.n || assign>=semi) continue;
      auto b=binding(sub(line,0,assign));
      if (!b.name.n || vars.get(b.name)!=1 || (!b.declared && b.ptr)) continue;
      Str rhs=str_trim(sub(line,assign+1,semi));
      Cursor c{rhs};
      if (funcs.get(c.id())!=1) continue;
      c.space();
      if (c.at()!='(' || matching(rhs,c.i)+1!=rhs.n) continue;
      U start=a.pos;
      a.put(sub(line,0,b.declared?assign+1:U(rhs.p-line.p)));
      if (b.declared) a.put(" ");
      a.put(uintptr?"(void *)(uintptr_t)":"(void *)");
      a.put(rhs); a.put(sub(line,semi,line.n));
      if (a.failed) return false;
      rows[j].text=a.since(start);
    }
    i=end;
  }
  return !a.failed;
}
} // namespace ida_cleanup

namespace ida_cleanup {
Str stringDefine(Str t,Str& value) {
  Cursor c{t};
  if (!c.take("#define") || !c.space()) return {};
  Str name=c.id();
  if (name.n<=7 || !begins(name,"global_")) return {};
  for (U j=7;j<name.n;++j) if (!is_hex(name.p[j])) return {};
  if (!c.space() || !c.take('(') || c.at()!='"') return {};
  U start=c.i++;
  while (c.at() && c.at()!='"') {
    c.take('\\'); if (c.at()) ++c.i;
  }
  if (!c.take('"')) return {};
  value=sub(t,start,c.i);
  return c.take("[0])") && !c.at()?name:Str{};
}
Str firstCall(Str t) {
  Cursor c{t};
  while (c.at()) {
    if (!is_ident_start(c.at())) { ++c.i; continue; }
    Str id=c.id(); c.space();
    if (c.at()=='(') return id;
  }
  return {};
}
bool strings(Arena& a,Row* rows,U n) {
  U count=0;
  for (U i=0;i<n;++i) if (begins(rows[i].text,"#define")) ++count;
  if (!count) return true;
  Table defs(a,count);
  auto* names=a.alloc<Str>(n);
  if (!names) return false;
  bool found=false;
  for (U i=0;i<n;++i) {
    Str value;
    names[i]=stringDefine(rows[i].text,value);
    if (names[i].n) {
      auto* def=defs.find(names[i],true);
      if (!def) return false;
      def->value=value; found=true;
    }
  }
  if (!found) return true;
  Table functions(a,n);
  for (U i=0;i<n;++i) {
    Str t=rows[i].text;
    if (!begins(t,"extern ")) continue;
    Cursor c{t,findChar(t,'(')};
    if (!c.take('(')) continue;
    c.space(); if (!c.one("__HEX_ANY_ARGS")) continue;
    c.space(); if (!c.take(')')) continue;
    c.space(); if (c.take(';')) functions.add(firstCall(t),1);
  }
  bool block=false;
  for (U i=0;i<n;++i) {
    if (names[i].n) continue;
    Str t=rows[i].text;
    Str call=firstCall(t);
    const bool anyArgs=functions.get(call) || any(call,"open creat stat lstat unlink remove rename access chmod mkdir rmdir chdir ftok execl execlp execv execvp system popen dlopen getenv putenv setenv");
    U copy=0,start=a.pos;
    tokens(t,block,[&](Str word,U at) {
      if (!begins(word,"global_")) return;
      auto* def=defs.find(word);
      if (!def) return;
      U j=at;
      while (j>copy && is_ws(t.p[j-1])) --j;
      if (j==copy || t.p[--j]!='&') return;
      while (j>copy && is_ws(t.p[j-1])) --j;
      if (j==copy || t.p[j-1]!=')') return;
      while (j>copy && t.p[j-1]!='(') --j;
      if (j==copy) return;
      --j;
      Cursor c{t,j};
      bool uintptr=c.take("(uintptr_t)");
      if (!uintptr) {
        c.take('('); c.space();
        if (c.one("const")) c.space();
        if (!c.one("char void")) return;
        c.space(); if (!c.take('*')) return;
        c.space(); if (!c.take(')')) return;
      }
      c.space(); if (!c.take('&')) return;
      c.space(); if (c.i!=at) return;
      if (uintptr && !anyArgs) {
        Cursor tail{t,at+word.n};
        tail.space(); if (tail.at()=='+' || tail.at()=='-') return;
      }
      a.put(sub(t,copy,j));
      if (uintptr && !anyArgs) a.put("(uintptr_t)");
      a.put(def->value); copy=at+word.n;
    });
    if (copy) { a.put(sub(t,copy,t.n)); rows[i].text=t=a.since(start); }
    if (a.failed) return false;
    Cursor c{t};
    while (c.at()) {
      if (!is_word(c.at())) {++c.i;continue;}
      U k=c.i; while (is_word(c.at())) ++c.i;
      if (auto* def=defs.find(sub(t,k,c.i))) def->bits=1;
    }
  }
  for (U i=0;i<n;++i) if (names[i].n && !defs.get(names[i])) rows[i].drop=true;
  return true;
}

U stackWidth(Str type) {
  if (any(type,"uint128") || eq(type,"unsigned __int128")) return 16;
  if (eq(type,"float") || eq(type,"unsigned int")) return 4;
  if (eq(type,"double")) return 8;
  if (eq(type,"unsigned short")) return 2;
  if (eq(type,"unsigned char") || eq(type,"signed char")) return 1;
  return width(type);
}
bool hexNumber(Cursor& c,U& value) {
  U index=c.i;
  value=0;
  while (is_hex(c.at())) {
    char ch=upper(c.at());
    if (value>0xfffffff) return false;
    value=value*16+(ch<='9'?ch-'0':ch-'A'+10);
    ++c.i;
  }
  return index!=c.i;
}
struct Slot { Str type,name; U index,off,size; };
// REG-IDA-STACK (wasm-pseudoc-batch): a wide store followed by a
// scalar load must read the overlapping bytes. A changed SP or a later
// assignment invalidates this substitution even when the names match.
bool stack(Arena& a,Row* rows,U n) {
  auto* stores=a.alloc<Slot>(n);
  auto* slots=a.alloc<Slot>(n);
  auto* changes=a.alloc<U>(n);
  if (!stores || !slots || !changes) return false;
  U ns=0,nl=0,last=0;
  bool frame=false,sp=false;
  for (U i=0;i<n;++i) {
    Str t=rows[i].text;
    Cursor c{t};
    frame|=contains(t,lit("__hex_stack_frame"));
    if (c.one("sp")) {
      c.space(); if (c.take('=') || c.take("+=") || c.take("-=")) last=i+1;
      changes[i]=last;
      continue;
    }
    changes[i]=last;
    bool store=c.take("*(");
    if (store) c.space();
    U k=c.i;
    if (c.one("unsigned signed")) c.space();
    if (!c.id().n) continue;
    Str type=sub(t,k,c.i);
    U size=stackWidth(type);
    if (!size) continue;
    c.space();
    if (store) {
      if (!c.take('*')) continue;
      c.space(); if (!c.take(')')) continue;
      c.space();
      if (!begins(sub(t,c.i,t.n),"(uintptr_t)") && c.take('(')) c.space();
      if (c.take("(uintptr_t)")) c.space();
      if (c.take('(')) c.space();
      if (!c.one("sp")) continue;
      c.space(); if (c.take(')')) c.space();
      U off=0;
      if (c.take('+')) {
        c.space();
        if (!(c.take("0x") || c.take("0X")?hexNumber(c,off):decimal(c,off))) continue;
        c.space();
      }
      if (c.take(')')) c.space();
      if (c.take('=') && c.at()!='=') stores[ns++]={type,{},i,off,size};
    } else {
      Str name=c.id();
      c.space(); if (!c.take('=')) continue;
      if (eq(type,"uint64") && eq(name,"sp")) sp=true;
      Cursor id{name}; U off;
      if (!(rows[i].flags&4) || !id.take("local_sp_") || !hexNumber(id,off) || id.at()) continue;
      c.space(); if (!c.take('0')) continue;
      c.space(); if (c.take(';') && !c.at()) slots[nl++]={type,name,i,off,size};
    }
  }
  if (!frame || !sp || !ns || !nl) return true;
  V budget=64000000;
  for (U k=0;k<nl;++k) {
    const auto slot=slots[k];
    U firstStore=n,firstUse=n,lastUse=0;
    for (U j=0;j<ns;++j) {
      auto st=stores[j];
      if (st.off<V(slot.off)+slot.size && slot.off<V(st.off)+st.size) { firstStore=st.index; break; }
    }
    if (firstStore==n) continue;
    bool written=false;
    for (U j=0;j<n;++j) {
      if (j==slot.index || rows[j].drop) continue;
      Str line=rows[j].text;
      if (budget<line.n+1) return false;
      budget-=line.n+1;
      if (!contains(line,slot.name)) continue;
      if (writes_anywhere_impl(line,slot.name)) { written=true; break; }
      if (firstUse==n) firstUse=j;
      lastUse=j;
    }
    if (written || firstUse==n || firstUse<=firstStore || changes[lastUse-1]>firstStore+1) continue;
    rows[slot.index].drop=true;
    for (U j=firstUse;j<=lastUse;++j) {
      Str t=rows[j].text;
      U start=a.pos,copy=0;
      bool block=false;
      tokens(t,block,[&](Str name,U at) {
        if (!eq(name,slot.name) || (at && (t.p[at-1]=='.' || t.p[at-1]=='>'))) return;
        a.put(sub(t,copy,at)); a.put("*("); a.put(slot.type);
        if (slot.off) { a.put(" *)((uintptr_t)sp + "); number(a,slot.off); a.put(")"); }
        else a.put(" *)(uintptr_t)sp");
        copy=at+name.n;
      });
      if (copy) { a.put(sub(t,copy,t.n)); rows[j].text=a.since(start); }
      if (a.failed) return false;
    }
  }
  return true;
}
} // namespace ida_cleanup

#include "ida_inferred_layouts.hpp"
#include "ida_casts.hpp"
#include "ida_uniform_buffers.hpp"
#include "ida_debug_layouts.hpp"
#include "ida_unit_plan.hpp"
namespace ida_cleanup {
// REG-IDA-NATIVE-DEFINITIONS (tests/wasm-pseudoc-batch.test.mjs).
// Discover compiler-emitted definitions before building their reference graph.
// A prototype, a quoted brace or a second statement on the closing line
// must never turn an unrelated row into part of a removable definition.
struct Span { U first, last; Str name; };

Str helperName(Str t) {
  Cursor c{t}; c.space();
  if (!c.take("static") || !c.space() || !c.take("inline") || is_word(c.at())) return {};
  while (c.i<t.n && c.at()!=';' && c.at()!='{') {
    if (c.at()=='/' || c.at()=='"' || c.at()=='\'') return {};
    // REG-IDA-ONE-LEASE: ordinary(int __hex_callback(void)) is not a helper.
    if (c.at()=='(' || c.at()=='=') return {};
    if (!is_word(c.at())) { ++c.i; continue; }
    U from=c.i;
    while (is_word(c.at())) ++c.i;
    Str name=sub(t,from,c.i);
    c.space();
    if (c.at()=='(' && name.n>6 && str_eq(sub(name,0,6),"__hex_",6)) return name;
  }
  return {};
}

Str globalName(Str t) {
  Cursor c{t}; c.space();
  if (!c.take("#define") || !c.space()) return {};
  U from=c.i;
  if (!c.take("global_") || !is_hex(c.at())) return {};
  while (is_hex(c.at())) ++c.i;
  return is_word(c.at()) ? Str{} : sub(t,from,c.i);
}

Str guardName(Str t, const char* directive) {
  Cursor c{t}; c.space();
  if (!c.take('#')) return {};
  c.space();
  if (!c.take(directive) || !c.space()) return {};
  U from=c.i;
  if (!c.take("__HEX_")) return {};
  while ((c.at()>='A' && c.at()<='Z') || is_digit(c.at()) || c.at()=='_') ++c.i;
  Str name=sub(t,from,c.i);
  c.space();
  return name.n>6 && c.i==t.n ? name : Str{};
}

void emptyGuards(Row* rows, U n) {
  for (U i=0;i+2<n;++i) {
    if (rows[i].drop || rows[i+1].drop) continue;
    Str guard=guardName(rows[i].text,"ifndef");
    if (!guard.n || !eq(guard,guardName(rows[i+1].text,"define"))) continue;
    bool removed=false;
    for (U j=i+2;j<n;++j) {
      if (rows[j].drop) { removed=true; continue; }
      Cursor c{rows[j].text}; c.space();
      if (c.i==c.t.n) continue;
      if (removed && c.take('#')) {
        c.space();
        if (c.take("endif") && !is_word(c.at()) && c.end())
          rows[i].drop=rows[i+1].drop=rows[j].drop=true;
      }
      break;
    }
  }
}

bool pruneDefinitions(Arena& a,Row* rows,U n,bool helpers) {
  Span* spans=a.alloc<Span>(n);
  if (!spans) return false;
  U count=0,names=0,length=0,depth=0,first=0;
  bool block=false;
  Str name{};
  for (U i=0;i<n;++i) {
    const Str t=rows[i].text;
    length+=t.n+1;
    // Backslash splices can turn a directive or definition into literal
    // text. Preserve the entire input if row boundaries are ambiguous.
    if (ends(t,'\\')) return true;
    if (!block && !name.n) {
      name=helpers ? helperName(t) : globalName(t);
      first=i;
    }
    bool complete=!helpers && name.n;
    Cursor c{t};
    while (c.i<t.n) {
      if (block) {
        if (c.take("*/")) block=false;
        else ++c.i;
      } else if (c.take("//")) break;
      else if (c.take("/*")) block=true;
      else if (c.at()=='"' || c.at()=='\'') {
        const char quote=c.at(); ++c.i;
        while (c.i<t.n && c.at()!=quote) {
          c.take('\\');
          if (c.i<t.n) ++c.i;
        }
        if (!c.take(quote)) return true;
      } else if (helpers && name.n && c.take('{')) ++depth;
      else if (helpers && name.n && c.take('}')) {
        if (!depth) return true;
        if (!--depth) {
          if (!c.end()) return true;
          complete=true;
          break;
        }
      } else {
        if (!depth && helpers && c.at()==';') name={};
        ++c.i;
      }
    }
    if (complete) {
      if (block || count>=32768) return true;
      spans[count++]={first,i,name};
      names+=name.n;
      name={};
    }
  }
  if (block || name.n || !count) return true;
  U slots=2;
  while (slots<count*2) slots*=2;
  const U offset=32*count+4*slots;
  const U start=(a.pos+7)&~7u;
  if (start>a.cap || offset+names+length>a.cap-start) return false;
  auto* wire=reinterpret_cast<U*>(a.data+start);
  char* dst=a.data+start+offset;
  U pos=0;
  for (U i=0;i<count;++i) {
    const auto& s=spans[i];
    wire[8*i]=s.first; wire[8*i+1]=s.last;
    wire[8*i+2]=pos; wire[8*i+3]=s.name.n;
    __builtin_memcpy(dst+pos,s.name.p,s.name.n);
    pos+=s.name.n;
  }
  for (U i=0;i<n;++i) {
    const auto& t=rows[i].text;
    if (t.n) __builtin_memcpy(dst+pos,t.p,t.n);
    pos+=t.n;
    dst[pos++]=0;
  }
  // Graph scratch lives only through this call. No outputs alias it.
  const int status=hex_ida_references(wire,a.cap-start,count,names,length,helpers);
  if (status<0) return false;
  for (U i=0;i<count;++i) if (wire[8*i+7])
    for (U j=spans[i].first;j<=spans[i].last;++j) rows[j].drop=true;
  if (helpers) emptyGuards(rows,n);
  return true;
}

// REG-IDA-LIFT-DECISION: scan the original spelling, including comments,
// just as the historical lift admission test did. Never interpret a match
// as evidence of a type or mutate the input here.
bool liftHint(Str text,bool stackOnly) {
  Cursor c{text};
  while (c.i<text.n) {
    if (!is_word(c.at())) { ++c.i; continue; }
    U start=c.i;
    while (is_word(c.at())) ++c.i;
    Str id=sub(text,start,c.i);
    if (stackOnly) {
      if (eq(id,"__hex_stack_frame")) return true;
      continue;
    }
    if (eq(id,"stack_buf") || eq(id,"local_sp_")) return true;
    if (eq(id,"goto") && c.space() && is_word(c.at())) return true;
    if (id.n>4) {
      Str prefix=sub(id,0,4);
      if (eq(prefix,"var_")) return true;
      if (eq(prefix,"tmp_") || eq(prefix,"phi_")) {
        U j=4;
        while (j<id.n && is_digit(id.p[j])) ++j;
        if (j==id.n) return true;
      }
    }
  }
  if (stackOnly) return false;
  for (U start=0;start<text.n;) {
    U end=start;
    while (end<text.n && text.p[end]!='\n' && text.p[end]!='\r') ++end;
    Cursor row{sub(text,start,end)};
    start=end+1;
    row.space();
    if (row.take("uint64 x") || row.take("double d") || row.take("uint128 q")) {
      U pos=row.i;
      while (is_digit(row.at())) ++row.i;
      if (row.i>pos && row.take(" = ")) return true;
    }
  }
  // A signature may span lines, including Allman braces. A first closing
  // parenthesis settles every pending candidate, so scan the text once.
  bool prefix=false,afterSpace=false,function=false,inArgs=false;
  for (U i=0;i<text.n;++i) {
    const char ch=text.p[i];
    if (inArgs && ch==')') {
      Cursor tail{text,i+1};
      tail.space();
      if (tail.take('{')) {
        if (!tail.at() || tail.at()=='\n' || tail.at()=='\r') return true;
        tail.space();
        if (tail.take("//")) return true;
      }
      inArgs=false;
    }
    if (!prefix && (!i || text.p[i-1]=='\n' || text.p[i-1]=='\r') && is_ident_start(ch)) {
      prefix=true;
      function=afterSpace=false;
    }
    if (!prefix) continue;
    if (is_ws(ch)) { afterSpace=true; function=false; continue; }
    if (afterSpace) function=is_ident_start(ch);
    afterSpace=false;
    if (is_word(ch)) continue;
    if (ch=='*') { function=false; continue; }
    if (ch=='(' && function) inArgs=true;
    prefix=false;
  }
  return false;
}

// REG-IDA-COUNTDOWN-HINT: test the final layout, before records are
// rematerialized. Avoid copying an entire function just to look for "do".
inline bool loopHeader(Str t) {
  Cursor c{t};
  c.space();
  if (!c.take("do")) return false;
  c.space();
  if (c.take('{')) c.space();
  return c.i==t.n;
}

// Preserve original row indices between passes without another JS copy.
template<class Pass>
bool retained(Arena& a,Row* rows,U n,Pass pass) {
  U kept=0;
  for (U i=0;i<n;++i) kept+=!rows[i].drop;
  if (!kept) return true;
  if (kept==n) return pass(a,rows,n);
  Row* batch=a.alloc<Row>(kept);
  if (!batch) return false;
  for (U i=0,j=0;i<n;++i) if (!rows[i].drop) batch[j++]=rows[i];
  if (!pass(a,batch,kept)) return false;
  for (U i=0,j=0;i<n;++i) if (!rows[i].drop) rows[i]=batch[j++];
  return !a.failed;
}
} // namespace ida_cleanup
#include "ida_display_plan.hpp"
#include "ida_unk_globals.hpp"
#include "ida_unk_extents.hpp"
#include "ir/elf_relocation_spans.hpp"
extern "C" HEX_WASM_EXPORT("hex_ida_cleanup")
int32_t hex_ida_cleanup(uint32_t* buffer,uint32_t bytes,uint32_t n,uint32_t length,uint32_t op) {
  using namespace ida_cleanup;
  if (!buffer || (reinterpret_cast<uintptr_t>(buffer)&7) || !n || bytes>8388608) return -1;
#if defined(HEX_UNIFIED_WASM)
  const auto* scratch=hex::runtime::shared_scratch_arena();
  const auto addr=reinterpret_cast<uintptr_t>(buffer), base=reinterpret_cast<uintptr_t>(scratch->base());
  if (addr<base || bytes>scratch->used() || addr-base>scratch->used()-bytes) return -1;
#endif
  if (op==24) return display::plan(buffer,bytes,n,length);
  if (op==25) return unk_globals::run(buffer,bytes,n,length);
  if (op==26) return unk_extents::run(buffer,bytes,n,length);
  if (op==27) return hex::decompiler::ir::elf_relocations::scan(buffer,bytes,n,length);
  if (n>65536 || length>bytes || 12*n+length>bytes) return -1;
  U pos=12*n,end=pos+length;
  Arena a{reinterpret_cast<char*>(buffer),end,bytes};
  auto* rows=a.alloc<Row>(n);
  if (!rows) return -1;
  for (U i=0;i<n;++i) {
    U from=pos;
    while (pos<end && a.data[pos]) ++pos;
    if (pos==end) return -1;
    rows[i]={{a.data+from,pos-from},buffer[3*i]&~24u,false};
    ++pos;
  }
  if (pos!=end) return -1;
  if (op==14) return unitPlan(a,rows,n);
  if (op==23) return maskedUnitPlan(a,rows,n);
  if (op==22) {
    // REG-IDA-NATIVE-STRUCT-ARG: typedefs follow the prelude but must
    // precede the outer Allman signature. Never insert at a control block.
    for (U i=1;i<n;++i) {
      Str cur=rows[i].text,prev=rows[i-1].text;
      if (!cur.n || !prev.n || is_ws(cur.p[0]) || is_ws(prev.p[0])) continue;
      if (!eq(str_trim(cur),"{") || !ends(str_trim(prev),')')) continue;
      Cursor p{prev};
      if (p.one("else")) p.space();
      if (p.one("if while for switch")) {p.space();if (p.at()=='(') continue;}
      return int32_t(i-1);
    }
    return 0;
  }
  if (op==19) {
    for (U i=0;i<n;++i) if (loopHeader(rows[i].text)) return 1;
    return 0;
  }
  if (op==17 || op==18) {
    // REG-LIGHTNINGCSS-STYLE (test_wasm_batch_native, wasm-pseudoc-batch):
    // 0x1c2670 emits 1949 rows in 63464 bytes. The optional lift repeatedly
    // scans the body and packs the type table per statement. Bound that
    // product before any rewrite, retaining the entire native unit and map.
    if (op==17) {
      uint64_t lines=n;
      for (U i=0;i<n;++i) {
        const Str t=rows[i].text;
        for (U j=0;j<t.n;++j) lines+=t.p[j]=='\n';
      }
      if (lines*(length-n)>64ULL*1024*1024) return 2;
    }
    for (U i=0;i<n;++i) if (liftHint(rows[i].text,op==18)) return 1;
    return 0;
  }
  U head=0;
  Layouts layouts{a,&head};
  bool ok=false;
  // REG-IDA-LEXICAL-SCOPE: a comment spanning rows can contain complete
  // C statements. Only the alias lexer carries block state across lines.
  bool block=false,opaque=false;
  if (op!=11 && op!=15 && op!=16) {
    U start=0;
    if (op==10) {
      Cursor header{rows[0].text};
      if (!decimal(header,start) || start>=n) return -1;
      ++start;
    }
    for (U i=start;i<n;++i) {
      Str t=rows[i].text;
      if (op!=1 && findChar(t,'/')<t.n) tokens(t,block,[](Str,U){});
      if (block || ends(t,'\\')) {opaque=true;break;}
    }
    if (opaque && op==10) for (U i=0;i<start;++i) rows[i].drop=true;
  }
  if (opaque && op>=1 && op<=13) ok=true;
  else switch (op) {
    case 1: ok=aliases(a,rows,n); break;
    case 2: ok=types(a,rows,n); break;
    case 3: ok=finishLines(a,rows,n); break;
    case 4: ok=strings(a,rows,n); break;
    case 5: ok=casts(a,rows,n); break;
    case 6: ok=stack(a,rows,n); break;
    case 7: ok=infer(layouts,rows,n); break;
    case 8: ok=countdown(a,rows,n); break;
    case 9: ok=uniform(a,rows,n); break;
    case 10: ok=debugLayouts(a,rows,n); break;
    case 11: ok=mergeLayouts(layouts,rows,n); break;
    case 12: ok=strings(a,rows,n) && retained(a,rows,n,types) && retained(a,rows,n,casts); break;
    case 15: case 16: ok=pruneDefinitions(a,rows,n,op==15); break;
    // REG-IDA-ONE-LEASE: an automatic unit keeps its row IDs through
    // all passes. Only omission bits survive the temporary graph arenas.
    case 20: case 21: {
      ok=opaque || (strings(a,rows,n) && retained(a,rows,n,types) && retained(a,rows,n,casts));
      for (U pass=0;ok && pass<2;++pass) {
        Arena graph=a;
        ok=retained(graph,rows,n,[&](Arena& tmp,Row* r,U count) {
          return pruneDefinitions(tmp,r,count,pass==0);
        }) && !graph.failed;
      }
      if (ok && !opaque) ok=retained(a,rows,n,finishLines) &&
        (op==20 || retained(a,rows,n,uniform));
      break;
    }
    case 13: ok=finishLines(a,rows,n) && retained(a,rows,n,uniform); break;
  }
  if (!ok || a.failed) return -1;
  for (U i=0;i<n;++i) {
    buffer[i*3]=U(rows[i].text.p-a.data);
    buffer[i*3+1]=rows[i].text.n;
    buffer[i*3+2]=rows[i].drop | ((rows[i].flags&24)>>2);
    if (op==7 && !rows[i].drop && loopHeader(rows[i].text)) buffer[i*3+2]|=8;
  }
  return int32_t(head);
}
