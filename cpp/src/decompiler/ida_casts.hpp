#pragma once
namespace ida_cleanup {
enum TypeFlags : U {
  PtrType=1, BytePtr=2, VoidPtr=4, Const=8, U32=16, I32=32, Wide=64,
  Float=128, Array=256, StructPtr=512, Macro=1024, SignedWide=2048, Ambiguous=4096
};
struct Types {
  Table& locals;
  Table& globals;
  Table& prototypes;
  U flags(Str name) {
    auto* s=locals.find(name);
    return s?s->bits:globals.get(name);
  }
};
void declareType(Table& table,Str t,bool nested=false) {
  Cursor c{t};
  c.space();
  if (c.one("for")) {
    c.space();
    if (!c.take('(')) return;
    c.space();
    nested=true;
  }
  if (c.one("static")) c.space();
  if (c.take("_Alignas(")) {
    c.i=findChar(t,')',c.i);
    if (!c.take(')')) return;
    c.space();
  }
  U begin=c.i;
  bool constant=false,observable=false;
  auto qualifiers=[&]() {
    while (true) {
      if (c.one("const")) constant=true;
      else if (c.one("volatile restrict _Atomic __restrict __restrict__")) observable=true;
      else break;
      c.space();
    }
  };
  qualifiers();
  // #10201: type specifiers can be interleaved with qualifiers.
  // Only assign a width to spellings the cleanup pass recognizes.
  Str type{};
  bool uns=false,compound=false;
  while (true) {
    U start=c.i;
    Str word=c.id();
    if (!any(word,"signed unsigned short long int char float double")) {
      if (type.n) c.i=start;
      else type=word;
      break;
    }
    if (eq(word,"unsigned")) uns=true;
    if (type.n && !any(type,"signed unsigned")) compound=true;
    type=word;
    c.space();
    qualifiers();
  }
  if (!type.n || badType(type)) return;
  const bool aggregate=any(type,"struct union");
  if (aggregate) {
    if (!c.space() || !c.id().n) return;
  }
  c.space();
  // #10201 (part3-c6.test.mjs): uint64_t volatile x shadows a uint32_t
  // parameter. Missing that binding can turn use((uint32_t)x) into use(x).
  qualifiers();
  U base=c.i;
  split(sub(t,c.i,t.n),[&](Str segment) {
    Cursor item{segment};
    bool ptr=false,uncertain=compound;
    while (item.take('*')) {
      if (ptr) uncertain=true;
      ptr=true;
      item.space();
      while (true) {
        if (item.one("volatile restrict _Atomic __restrict __restrict__")) uncertain=true;
        else if (!item.one("const")) break;
        item.space();
      }
    }
    Str id=item.id(); item.space();
    bool array=item.at()=='[';
    if (!id.n || (item.at() && !array && item.at()!='=' && item.at()!=';')) return;
    Symbol* s=table.find(id,true);
    if (!s) return;
    // C6-002 (tests/decompiler/part3-c6.test.mjs): a nested uint32_t x
    // cannot justify stripping (uint32_t)x from a uint64_t parameter.
    // This table spans the whole function. Never combine separate bindings.
    if (nested || s->value.n || observable || uncertain) { s->bits=Ambiguous; s->value=type; return; }
    U flags=constant?U(Const):0u;
    if (ptr || array) {
      flags|=PtrType;
      if (array) flags|=Array;
      if (any(type,"uint8_t char")) flags|=BytePtr;
      if (eq(type,"void")) flags|=VoidPtr;
      if (aggregate && ptr) flags|=StructPtr;
    } else if (any(type,"float double")) flags|=Float;
    else if (any(type,"uint64 uint64_t uintptr_t")) flags|=Wide;
    else if (any(type,"int64 int64_t")) flags|=SignedWide;
    else if (any(type,"uint32 uint32_t int32 int32_t int")) flags|=uns || begins(type,"u")?U32:I32;
    s->bits=flags;
    s->width=typeBytes(type);
    s->value=str_trim(sub(t,begin,base));
  });
}

struct Edit {
  Arena& a;
  Str t;
  U start,last;
  Edit(Arena& arena,Str text):a(arena),t(text),start(a.pos),last(0){}
  void skip(U from,U to) {
    if (from<last || to<from || to>t.n) { a.failed=true; return; }
    a.put(sub(t,last,from)); last=to;
  }
  Str finish() {
    if (a.pos==start && !last) return t;
    a.put(sub(t,last,t.n)); return a.since(start);
  }
};

U skipLiteral(Str t,U i) {
  if (t.p[i]=='/' && i+1<t.n) {
    if (t.p[i+1]=='/') return t.n;
    if (t.p[i+1]=='*') {
      i+=2; while (i+1<t.n && !(t.p[i]=='*' && t.p[i+1]=='/')) ++i;
      return i+1<t.n?i+2:t.n;
    }
  }
  if (t.p[i]!='"' && t.p[i]!='\'') return i;
  char q=t.p[i++];
  while (i<t.n) {
    if (t.p[i]=='\\' && i+1<t.n) i+=2;
    else if (t.p[i++]==q) break;
  }
  return i;
}
Str previousWord(Str t,U i) {
  while (i && is_ws(t.p[i-1])) --i;
  U end=i;
  while (i && is_word(t.p[i-1])) --i;
  return sub(t,i,end);
}
bool intLibc(Str fn) {
  return any(fn,"printf __printf_chk fprintf __fprintf_chk sprintf __sprintf_chk snprintf __snprintf_chk puts putchar fork waitpid pthread_create pthread_join pthread_cancel pthread_mutex_lock pthread_mutex_unlock pthread_mutex_init pthread_mutex_destroy pthread_cond_wait pthread_cond_signal pthread_cond_broadcast pthread_cond_init pthread_cond_destroy socket setsockopt getsockopt bind listen accept connect close open fileno fclose fflush fseek ftok shmget shmdt shmctl pipe dup dup2 kill raise sigaction sigemptyset sem_init sem_wait sem_post sem_destroy atoi strcmp strncmp memcmp remove unlink rename access stat lstat fstat chmod mkdir rmdir chdir system pclose atexit rand abs");
}
// REG-PHASE15-SCOPE / c2-c3-c5-c6-regressions: keep uintptr_t on
// floating-point and narrow inputs, and on byte offsets into wide arrays.
Str castLine(Arena& a,Types& types,Str t) {
  Edit edit(a,t);
  U lead=0; while (lead<t.n && is_ws(t.p[lead])) ++lead;
  for (U i=lead;i<t.n;) {
    U end=skipLiteral(t,i);
    if (end!=i) { i=end; continue; }
    if (t.p[i]!='(') {++i;continue;}
    U at=i++;
    Cursor c{t,i}; c.space();
    bool constant=c.one("const"); c.space();
    Str type=c.id(); c.space();
    if (!type.n) continue;
    if (any(type,"struct union enum unsigned signed")) { c.id(); c.space(); }
    bool ptr=c.take('*'); c.space();
    if (!c.take(')')) continue;
    U castEnd=c.i; c.space();
    U prev=at; while (prev && is_ws(t.p[prev-1])) --prev;
    char before=prev?t.p[prev-1]:0;
    if (ptr && constant && eq(type,"char") && c.at()=='"') {
      edit.skip(at,c.i); i=c.i; continue;
    }
    if (ptr && eq(type,"void") && eq(previousWord(t,at),"return") && c.take('0')) {
      while (c.take('U') || c.take('L')) {}
      c.space();
      if (c.at()==';') { edit.skip(at,c.i); a.put("0"); i=c.i; }
      continue;
    }
    if (ptr && before=='*' && c.take('(')) {
      c.space(); U k=c.i;
      if (!c.take("(uintptr_t)")) continue;
      c.space(); U atom=c.i;
      U bits=types.flags(c.id());
      c.space();
      // C6-005 (tests/decompiler/part3-c6.test.mjs): (uintptr_t)p + 4
      // is unsigned even at INT64_MAX. Signed addition could overflow.
      if ((c.at()=='+' || c.at()=='-') && (bits&(Wide|BytePtr)) && !(bits&(Float|I32|U32))) {
        edit.skip(k,atom); i=atom;
      }
      continue;
    }
    if (c.take("(uintptr_t)")) {
      if (!ptr && any(type,"uint64 uint64_t")) {
        i=c.i-11; edit.skip(at,i); continue;
      }
      if (ptr) {
        c.space(); U atom=c.i; bool address=c.at()=='&';
        U flags=types.flags(c.id());
        if (address || (!(flags&(I32|U32|Float)) && (flags&(Wide|SignedWide|PtrType|Macro)))) {
          edit.skip(castEnd,atom); i=atom;
        }
      }
      continue;
    }
    if (ptr) continue;
    if (eq(type,"uint32_t") && before=='=' && c.at()=='(') {
      Cursor lhs{str_trim(sub(t,0,prev-1))};
      Str name=lhs.id();
      if (name.n && lhs.end() && types.locals.get(name)==U32) {
        U r=matching(t,c.i);
        Cursor tail{t,r<t.n?r+1:r};
        tail.space();
        if (tail.take(';') && tail.end()) {
          // Assignment to uint32_t already applies this conversion.
          edit.skip(at,c.i);
          Cursor cmp{t,c.i+1};cmp.space();
          if (cmp.id().n) {
            cmp.space();
            if (cmp.take("==")) {
              cmp.space();U value;
              if ((cmp.take("0x")?hexNumber(cmp,value):decimal(cmp,value)) && cmp.i==r) {
                edit.skip(c.i,c.i+1);edit.skip(r,r+1);i=r+1;continue;
              }
            }
          }
          i=c.i;continue;
        }
      }
    }
    if (eq(type,"void") && at==lead) {
      c.take("(uint64)"); c.take("(int64_t)"); c.space();
      U atom=c.i;
      if (c.one("printf __printf_chk fprintf __fprintf_chk sprintf __sprintf_chk snprintf __snprintf_chk puts putchar")) {
        c.space(); if (c.at()=='(') { edit.skip(at,atom); i=atom; }
      }
      continue;
    }
    U atom=c.i;
    Str id=c.id();
    if (eq(type,"int64_t") && (before=='=' || eq(previousWord(t,at),"return")) && intLibc(id)) {
      c.space(); if (c.at()=='(') { edit.skip(at,atom); i=atom; }
      continue;
    }
    U bits=types.flags(id);
    // REG-IDA-VARARGS: logAny(0, (size_t)n) consumes a full-width
    // size_t even for a 32-bit n. Unknown call sites have no formal type
    // evidence. Keep explicit argument conversions, including printf.
    if (!any(type,"int int32_t uint32_t") || (before=='(' && eq(previousWord(t,prev-1),"sizeof"))) continue;
    bool same=eq(type,"uint32_t")?(bits&U32):(bits&I32);
    c.space();
    if (same && c.at()!='(' && c.at()!='[' && c.at()!='.' && !c.take("->") && !c.take("--") && !c.take("++")) {
      edit.skip(at,atom); i=atom;

    }
  }
  return edit.finish();
}
void prototype(Table& table,Str t) {
  if (!begins(t,"extern ")) return;
  U lp=findChar(t,'('),rp=matching(t,lp);
  if (rp==t.n) return;
  Str fn=previousWord(t,lp);
  U mask=0,i=0;
  split(sub(t,lp+1,rp),[&](Str arg){
    Cursor c{arg};
    if (c.one("void")) { c.space(); if (c.take('*') && i<32) mask|=1u<<i; }
    ++i;
  });
  if (mask) table.add(fn,mask);
}
Str voidArgs(Arena& a,Types& types,Str t) {
  Edit edit(a,t);
  for (U pos=0;pos<t.n;) {
    U end=skipLiteral(t,pos);
    if (end!=pos) {pos=end;continue;}
    if (!is_ident_start(t.p[pos])) {++pos;continue;}
    Cursor c{t,pos}; Str fn=c.id(); c.space(); pos=c.i;
    if (c.at()!='(') continue;
    U mut=types.prototypes.get(fn);
    bool plain=any(fn,"memcpy memmove memset memcmp free realloc pthread_create bzero qsort bsearch read write send recv fread fwrite");
    bool print=any(fn,"printf fprintf sprintf snprintf");
    if (!mut && !plain && !print) continue;
    U rp=matching(t,c.i);
    if (rp==t.n) break;
    U arg=0,mask=0;
    split(sub(t,c.i+1,rp),[&](Str part){
      U index=arg++;
      if (index>=32 || !part.n) return;
      if (print && part.p[0]=='"') {
        U k=index;
        for (U j=1;j+1<part.n && k<31;++j) {
          if (part.p[j]!='%') continue;
          ++j; if (part.p[j]=='%') continue;
          ++k; if (part.p[j]=='p') mask|=1u<<k;
        }
        return;
      }
      Cursor atom{part};
      bool cast=atom.take("(void *)");
      atom.space();
      U offset=U(part.p-t.p),start=atom.i;
      bool addr=atom.take('&'); atom.space();
      Str id=atom.id(); atom.space();
      if (!id.n || atom.at()) return;
      U flags=types.flags(id);
      if (flags&Ambiguous) return;
      if (plain && cast && !(flags&Const) && (addr || (flags&PtrType))) edit.skip(offset,offset+start);
      if (!cast && (((mut>>index)&1 && (flags&Const) && (addr || (flags&PtrType))) ||
                   ((mask>>index)&1 && (addr || ((flags&PtrType) && !(flags&VoidPtr)))))) {
        edit.skip(offset,offset); a.put("(void *)");
      }
    });
    pos=rp+1;
  }
  return edit.finish();
}
// REG-IDA-BOUNDED-LOCAL: a 64-bit slot holding a boolean can be
// narrowed only when every store zero-extends a 32-bit value. Every use
// must explicitly truncate it or copy the value to an ordinary scalar.
// In particular a vararg, &v, sizeof(v), v++ or arithmetic use vetoes
// the entire change. See ida-u32-scale.smt2 and wasm-pseudoc-batch.
bool narrowLocals(Arena& a,Types& types,Row* rows,U begin,U end,const bool* scoped) {
  U candidates=0;
  for (U i=begin;i<end;++i) {
    if (scoped && scoped[i-begin]) continue;
    Cursor c{rows[i].text}; c.space();
    if (!c.one("uint64_t uint64") || !c.space()) continue;
    Str id=c.id(); c.space();
    if (id.n && c.take(';') && c.end()) ++candidates;
  }
  if (!candidates) return true;
  Table uses(a,candidates+1);
  if (!uses.cells) return false;
  enum : U { Invalid=1, Stored=2, Observed=4 };
  for (U i=begin;i<end;++i) {
    if (scoped && scoped[i-begin]) continue;
    Cursor c{rows[i].text}; c.space();
    Str type=c.id();
    if (!any(type,"uint64_t uint64") || !c.space()) continue;
    Str id=c.id(); c.space();
    if (!id.n || !c.take(';') || !c.end() || types.locals.get(id)!=Wide) continue;
    auto* entry=uses.find(id,true);
    if (!entry) return false;
    if (entry->width) entry->bits|=Invalid;
    entry->width=i+1; entry->value=type;
  }
  bool block=false;
  for (U i=begin;i<end;++i) {
    Str line=rows[i].text;
    tokens(line,block,[&](Str name,U pos) {
      auto* entry=uses.find(name);
      if (!entry || entry->width==i+1 || entry->bits&Invalid) return;
      if (scoped && scoped[i-begin]) { entry->bits|=Invalid; return; }
      Cursor rhs{line,pos+name.n}; rhs.space();
      const Str prefix=str_trim(sub(line,0,pos));
      if (!prefix.n && rhs.take('=')) {
        rhs.space();
        U value;
        if (rhs.take("(uint32_t)(")) {
          U r=matching(line,rhs.i-1);
          if (r<line.n) rhs.i=r+1;
          else {entry->bits|=Invalid;return;}
        } else if (!decimal(rhs,value) || value>1) {entry->bits|=Invalid;return;}
        rhs.space();
        if (rhs.take(';') && rhs.end()) {entry->bits|=Stored;return;}
      } else if (prefix.n>=10 && eq(sub(prefix,prefix.n-10,prefix.n),"(uint32_t)") &&
                 rhs.at()!='[' && rhs.at()!='.' && !rhs.take("++") && !rhs.take("--")) {
        entry->bits|=Observed;return;
      } else {
        Cursor copy{prefix};
        U flags=types.locals.get(copy.id());copy.space();
        if ((flags==Wide || flags==SignedWide || flags==I32 || flags==U32) && copy.take('=') && copy.end() &&
            rhs.take(';') && rhs.end()) return;
      }
      entry->bits|=Invalid;
    });
  }
  for (U k=0;k<=uses.mask;++k) {
    auto& e=uses.cells[k];
    if (e.bits!=(Stored|Observed)) continue;
    auto& row=rows[e.width-1];
    Edit change(a,row.text);
    U pos=U(e.value.p-row.text.p);
    change.skip(pos,pos+e.value.n);
    a.put("uint32_t");row.text=change.finish();
    types.locals.find(e.name)->bits=U32;
  }
  return !a.failed;
}
Str scale(Arena&,Types&,Str);
bool casts(Arena& a,Row* rows,U n) {
  Table globals(a,n+16),prototypes(a,n+16);
  for (U i=0;i<n;++i) {
    Str t=str_trim(rows[i].text);
    prototype(prototypes,t);
    if (begins(t,"static ")) declareType(globals,t);
    if (begins(t,"#define global_")) {
      Cursor c{t,8}; Str id=c.id(); c.space();
      if (begins(sub(t,c.i,t.n),"__hex_global_")) globals.add(id,Macro);
    }
  }
  U depth=0,sig=n;
  for (U i=0;i<n;++i) {
    Str t=str_trim(rows[i].text);
    if (!t.n || t.p[0]=='#' || begins(t,"typedef ") || begins(t,"extern ") || control(t)) continue;
    U lp=findChar(t,'('),rp=matching(t,lp);
    if (rp==t.n) continue;
    Cursor tail{t,rp+1}; tail.space();
    U open=i;
    if (!tail.take('{')) {
      if (tail.at() || i+1>=n || !eq(str_trim(rows[i+1].text),"{")) continue;
      open=i+1;
    }
    sig=i; depth=1;
    U end=open+1;
    bool block=false;
    while (end<n && depth) {
      Str text=rows[end].text;
      for (U j=0;j<text.n;) {
        if (block) {
          if (j+1<text.n && text.p[j]=='*' && text.p[j+1]=='/') { block=false; j+=2; } else ++j;
          continue;
        }
        if (j+1<text.n && text.p[j]=='/' && text.p[j+1]=='*') {block=true;j+=2;continue;}
        U next=skipLiteral(text,j);
        if (next!=j) {j=next;continue;}
        if (text.p[j]=='{') ++depth;
        if (text.p[j]=='}' && !--depth) break;
        ++j;
      }
      if (depth) ++end;
    }
    Table locals(a,(end-sig)*2+32);
    Types types{locals,globals,prototypes};
    split(sub(t,lp+1,rp),[&](Str arg){declareType(locals,arg);});
    // A block-local name can also hide a global absent from the table.
    // Treat those declarations as barriers even if there is only one.
    U scope=1,initializer=0,decl=a.pos;
    bool inAssignment=false;
    U parens=0;
    for (U j=open+1;j<end;++j) {
      Str line=rows[j].text;
      U start=0;
      for (U k=0;k<line.n;) {
        U next=skipLiteral(line,k);
        if (next!=k) {
          k=next;
          continue;
        }
        char ch=line.p[k++];
        // PR #10201 (part3-c6.test.mjs). In uint64_t a[] = {0}, x;
        // x hides a uint32_t global. Keep the declarators together, omitting
        // initializer contents so their commas cannot introduce bindings.
        if (initializer) {
          if (ch=='{') ++initializer;
          if (ch=='}' && !--initializer) start=k;
          continue;
        }
        // A brace anywhere in a declarator's initializer can begin a
        // compound literal, including after an arithmetic operator. Only
        // a top-level assignment starts this mode, never an if condition.
        if (ch=='(') ++parens;
        if (ch==')' && parens) --parens;
        if (!parens && ch=='=') inAssignment=true;
        if (ch=='{' && inAssignment) {
          a.put(sub(line,start,k-1));
          initializer=1;
          continue;
        }
        if (ch==';' || ch=='{' || ch=='}') {
          inAssignment=false;
          Str part=sub(line,start,k);
          if (a.pos!=decl) { a.put(part); part=a.since(decl); }
          declareType(locals,part,scope>1);
          decl=a.pos;
          start=k;
          if (ch=='{') ++scope;
          if (ch=='}' && scope) --scope;
        }
      }
      if (!initializer && start<line.n) {
        Str part=sub(line,start,line.n);
        if (a.pos!=decl || inAssignment) { a.put(part); a.put(" "); }
        else declareType(locals,part,scope>1);
      }
    }
    // GNU statement expressions have their own declarations, including
    // nested compound initializers. The function-wide type table cannot
    // justify rewrites there. Preserve just the affected rows and resume
    // normal cleanup after the closing brace, without leaking local types.
    bool* scoped=nullptr;
    U statementDepth=0;
    char previous=0;
    for (U j=open+1;j<end;++j) {
      Str text=rows[j].text;
      bool localScope=statementDepth!=0;
      for (U k=0;k<text.n;) {
        U next=skipLiteral(text,k);
        if (next!=k) {
          if (text.p[k]!='/') previous=0;
          k=next;
          continue;
        }
        char ch=text.p[k++];
        if (ch=='{' && (previous=='(' || statementDepth)) {
          ++statementDepth;
          localScope=true;
        } else if (ch=='}' && statementDepth) --statementDepth;
        if (!is_ws(ch)) previous=ch;
      }
      if (localScope) {
        if (!scoped) scoped=a.alloc<bool>(end-open-1);
        if (!scoped) return false;
        scoped[j-open-1]=true;
      }
    }
    if (!narrowLocals(a,types,rows,open+1,end,scoped)) return false;
    for (U j=open+1;j<end;++j) {
      Str text=rows[j].text;
      if ((scoped && scoped[j-open-1]) || findChar(text,'(')==text.n) continue;
      text=castLine(a,types,text);
      if (a.failed) return false;
      text=voidArgs(a,types,text);
      if (a.failed) return false;
      rows[j].text=scale(a,types,text);
      if (a.failed) return false;
    }
    i=end;
  }
  return !a.failed;
}
} // namespace ida_cleanup

namespace ida_cleanup {
// REG-IDA-U32-SCALE: x + (x << 1) can contract only for an ordinary
// uint32_t or uint64_t scalar, never a volatile read, a pointer or a signed operand.
// The production matcher is exercised by wasm-pseudoc-batch. The
// admitted unsigned identities are checked in ida-u32-scale.smt2.
Str scale(Arena& a, Types& types, Str t) {
  Cursor c{t}; c.space();
  Str dest=c.id(); c.space();
  if (!dest.n || (!eq(dest,"return") && !c.take('='))) return t;
  c.space();
  U begin=c.i;
  bool doubled=c.take('('); c.space();
  Str x=c.id(); c.space();
  Symbol* source=types.locals.find(x);
  if (!source || !c.take('+')) return t;
  bool u64=source->bits==Wide && any(source->value,"uint64_t uint64");
  if (source->bits!=U32 && !u64) return t;
  c.space(); if (!c.take('(')) return t;
  c.space(); if (!eq(c.id(),x)) return t;
  c.space(); if (!c.take("<<")) return t;
  c.space(); U shift;
  if (!decimal(c,shift) || (shift!=1 && shift!=2)) return t;
  c.space(); if (!c.take(')')) return t;
  if (doubled) {
    c.space(); if (shift!=2 || !c.take(')')) return t;
    c.space(); if (!c.take("<<")) return t;
    c.space(); if (!c.take('1')) return t;
  }
  U end=c.i;
  c.space(); if (c.at()!=';') return t;
  U start=a.pos;
  a.put(sub(t,0,begin)); a.put(doubled?"10 * ":shift==1?"3 * ":"5 * "); a.put(x); a.put(sub(t,end,t.n));
  return a.since(start);
}

bool countdown(Arena& a,Row* rows,U n) {
  for (U w=3;w<n;++w) {
    bool allman=eq(rows[w].text,"do");
    if (!allman && !eq(rows[w].text,"do {")) continue;
    U indent=rows[w].flags>>5;
    U first=w+1;
    if (allman) {
      if (first>=n || !eq(rows[first].text,"{")) continue;
      ++first;
    }
    U cl=first;
    while (cl<n && (!rows[cl].text.n || (rows[cl].flags>>5)>indent)) ++cl;
    U cond=cl+U(allman);
    if (cl<=first || cond>=n || (rows[cl].flags>>5)!=indent ||
        (allman && !eq(rows[cl].text,"}"))) continue;
    if ((rows[w-3].flags>>5)!=indent || (rows[w-2].flags>>5)!=indent+1 ||
        !Cursor{rows[w-2].text}.one("return") || (rows[w-1].flags>>5)!=indent) continue;
    Cursor init{rows[w-1].text};
    Str v=init.id(); init.space();
    if (!v.n || !init.take('=')) continue;
    init.space(); U initStart=init.i;
    bool wrap=init.take('('); init.space();
    Str x=init.id(); init.space(); U add=0;
    if (!x.n) continue;
    if (init.take('+')) { init.space(); if (!decimal(init,add) || !add || add>0x7fffffff) continue; init.space(); }
    if (wrap && !init.take(')')) continue;
    init.space();
    if (init.at()!=';') continue;
    Str value=str_trim(sub(init.t,initStart,init.i));
    Cursor guard{rows[w-3].text},tail{rows[cond].text};
    if (!allman && !tail.take('}')) continue;
    tail.space();
    if (!guard.one("if") || !tail.one("while")) continue;
    guard.space(); tail.space();
    if (!guard.take('(') || !tail.take('(')) continue;
    bool spaces=guard.space(); tail.space();
    bool gc=guard.take("(int32_t)") || guard.take("(int)");
    Str cast{};
    if (tail.take("(int32_t)")) cast=lit("(int32_t)");
    else if (tail.take("(int)")) cast=lit("(int)");
    guard.space(); tail.space();
    if (!eq(guard.id(),x) || !eq(tail.id(),v)) continue;
    guard.space(); tail.space();
    if (!guard.take('<') || !tail.take('>')) continue;
    bool ge=guard.take('='),te=tail.take('=');
    guard.space(); tail.space();
    U g,b;
    if (!decimal(guard,g) || !decimal(tail,b) || g>=0x7fffffff || b>=0x7fffffff) continue;
    guard.space(); tail.space();
    if (!guard.take(')') || guard.at() || !tail.take(')') || !tail.take(';') || tail.at()) continue;
    g+=ge; b+=!te;
    if (b>g+add) continue;
    Cursor dec{rows[cl-1].text};
    if (!eq(dec.id(),v)) continue;
    dec.space();
    if (!dec.take("-=")) continue;
    dec.space(); U step;
    if (!decimal(dec,step) || !step || step>0x7fffffff) continue;
    dec.space(); if (!dec.take(';') || dec.at()) continue;
    U start=w;
    while (start && !(eq(rows[start].text,"{") && !(rows[start].flags>>5))) --start;
    if (!start) continue;
    Table vars(a,w-start+64);
    Str sig=rows[start-1].text;
    U lp=findChar(sig,'('),rp=matching(sig,lp);
    if (rp==sig.n) continue;
    split(sub(sig,lp+1,rp),[&](Str arg){declareType(vars,arg);});
    for (U j=start+1;j<w-1;++j) if ((rows[j].flags>>5)==1) declareType(vars,rows[j].text);
    U type=vars.get(x);
    // A loop entered with UINT32_MAX must execute once even if x+1
    // wraps to zero (ida-style-countdown-loop-soundness). Only the
    // same 32-bit comparison domain can prove the first test true.
    if ((type!=U32 && type!=I32) || type!=vars.get(v) ||
        (type==U32 && (add || gc!=bool(cast.n)))) continue;
    bool safe=true;
    for (U j=start+1;j<n && safe;++j) {
      Str line=rows[j].text;
      if (!(rows[j].flags>>5) && eq(line,"}")) break;
      Cursor scan{line};
      while (scan.at()) {
        if (!scan.take('&')) { ++scan.i;continue; }
        scan.space();
        if (eq(scan.id(),v)) safe=false;
      }
      if (j>=first && j<cl-1 && (contains(line,lit("break")) || contains(line,lit("continue")) ||
           contains(line,lit("goto")) || writes_anywhere_impl(line,v))) safe=false;
    }
    if (!safe) continue;
    U pos=a.pos;
    a.put(spaces?"for ( ":"for ("); a.put(v); a.put(" = "); a.put(value); a.put("; ");
    a.put(cast); a.put(v); a.put(" >= "); number(a,b); a.put("; "); a.put(v);
    a.put(" -= "); number(a,step); a.put(spaces?" )":")");
    if (!allman) a.put(" {");
    rows[w].text=a.since(pos);
    rows[w-1].drop=rows[cl-1].drop=true;
    if (allman) rows[cond].drop=true;
    else { pos=a.pos; a.put("}"); rows[cl].text=a.since(pos); }
    if (a.failed) return false;
    w=cond;
  }
  return !a.failed;
}
} // namespace ida_cleanup
