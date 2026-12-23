#pragma once
// Final, post-format layout pass. Unlike the earlier pointer promotion
// stage, this pass must leave the function's ABI and all original bindings
// intact. It introduces a view only for proven, disjoint accesses.
namespace ida_cleanup {
struct Field { U offset,size,kind,excluded; };
struct Hit { U line,begin,end,offset; };
struct Candidate { Str name; U decl,param; bool array,constant,initialized; };
struct Layout {
  U next,before,after,param,name,nameLen,alias,aliasLen,definition,defLen,hash,count,fields,calls,callCount;
};
struct Layouts {
  Arena& a;
  U* head;
  U tail=0;
  U offset(const void* p) { return U(reinterpret_cast<const char*>(p)-a.data); }
  Layout* append() {
    auto* out=a.alloc<Layout>(1);
    if (!out) return nullptr;
    if (!tail) *head=offset(out);
    else reinterpret_cast<Layout*>(a.data+tail)->next=offset(out);
    tail=offset(out);
    return out;
  }
};
void hexDigits(Arena& a,U x,bool upperCase=false,U min=1) {
  char buf[8]; U n=8;
  do {
    buf[--n]=(upperCase?"0123456789ABCDEF":"0123456789abcdef")[x&15];
    x>>=4;
  } while (x || 8-n<min);
  a.put({buf+n,8-n});
}
U typeBytes(Str t) {
  U w=stackWidth(t);
  if (w) return w;
  if (any(t,"_BYTE __int8 int8 uint8") || eq(t,"unsigned __int8")) return 1;
  if (any(t,"_WORD __int16 int16 uint16") || eq(t,"unsigned __int16")) return 2;
  if (any(t,"_DWORD __int32") || eq(t,"unsigned __int32")) return 4;
  if (any(t,"_QWORD __int64 uintptr_t size_t") || eq(t,"unsigned __int64") ||
      eq(t,"unsigned long long") || eq(t,"unsigned long") || eq(t,"long long")) return 8;
  if (any(t,"_OWORD __int128 __int128_t __uint128_t int128 int128_t uint128_t")) return 16;
  return 0;
}
const char* fieldType(Field f) {
  if (f.kind=='f') return f.size==4?"float":"double";
  if (f.kind=='p') return "void *";
  if (f.kind=='i') return f.size==1?"signed char":f.size==2?"short":f.size==4?"int":f.size==8?"long long":"__int128";
  return f.size==1?"unsigned char":f.size==2?"unsigned short":f.size==4?"unsigned int":f.size==8?"unsigned long long":"unsigned __int128";
}
void structName(Arena& a,U h) { a.put("hex_s_"); hexDigits(a,h,false,8); }
Str emitLayout(Arena& a,Field* fields,U count,U& hash) {
  U start=a.pos;
  bool packed=false;
  for (U i=0;i<count;++i) {
    Field f=fields[i]; char k=char(f.kind);
    number(a,f.offset); a.put(":"); number(a,f.size); a.put(":"); a.put({&k,1}); a.put(";");
    packed|=(f.offset%f.size)!=0;
  }
  hash=2166136261u;
  for (U i=start;i<a.pos;++i) hash=(hash^U(a.data[i]))*16777619;
  a.pos=start;
  a.put("#ifndef HEX_S_"); hexDigits(a,hash,true,8); a.put("_DEFINED\n#define HEX_S_");
  hexDigits(a,hash,true,8); a.put("_DEFINED\ntypedef struct ");
  if (packed) a.put("__attribute__((packed)) ");
  structName(a,hash); a.put(" { ");
  U end=0;
  for (U i=0;i<count;++i) {
    Field f=fields[i];
    if (f.offset>end) {
      a.put("unsigned char __pad_"); hexDigits(a,end); a.put("["); number(a,f.offset-end); a.put("]; ");
    }
    a.put(fieldType(f)); a.put(f.kind=='p'?"f":" f"); hexDigits(a,f.offset); a.put("; ");
    end=f.offset+f.size;
  }
  a.put("} "); structName(a,hash); a.put(";\n#endif");
  return a.since(start);
}
// REG-IDA-REGISTRY: both facts originate from previously verified
// layouts. A conflict retains the old fact in full, never a partial union.
bool mergeLayouts(Layouts& dst,Row* rows,U n) {
  if (n>512) return true;
  Field sorted[256];
  U count=0;
  for (U i=0;i<n;++i) {
    Cursor c{rows[i].text};
    Field f{};
    if (!decimal(c,f.offset) || f.offset>65536 || !c.space() ||
        !decimal(c,f.size) || !f.size || f.size>16 || (f.size&(f.size-1)) ||
        !c.space() || c.i+1!=c.t.n) return false;
    f.kind=c.at();
    if (f.kind=='f' ? (f.size!=4 && f.size!=8) :
        f.kind=='p' ? f.size!=8 : (f.kind!='i' && f.kind!='u')) return false;
    U k=0;
    while (k<count && sorted[k].offset<f.offset) ++k;
    if (k<count && sorted[k].offset==f.offset) {
      if (sorted[k].kind!=f.kind || sorted[k].size!=f.size) return true;
      continue;
    }
    if (count==256 || (k && sorted[k-1].offset+sorted[k-1].size>f.offset) ||
        (k<count && f.offset+f.size>sorted[k].offset)) return true;
    for (U x=count;x>k;--x) sorted[x]=sorted[x-1];
    sorted[k]=f; ++count;
  }
  if (count<2) return true;
  auto* record=dst.append();
  auto* saved=dst.a.alloc<Field>(count);
  if (!record || !saved) return false;
  __builtin_memcpy(saved,sorted,count*sizeof(Field));
  record->fields=dst.offset(saved); record->count=count;
  record->alias=record->name=dst.offset(rows[0].text.p);
  Str def=emitLayout(dst.a,saved,count,record->hash);
  record->definition=dst.offset(def.p); record->defLen=def.n;
  return !dst.a.failed;
}
void innerCast(Cursor& c) {
  Cursor t=c;
  if (!t.take('(')) return;
  t.space();
  if (t.one("const")) t.space();
  bool uns=t.one("unsigned");
  if (uns) t.space();
  Str id=t.id(); t.space();
  if (any(id,"uint8_t char")) {
    if (!t.take('*')) return;
    t.space();
  } else if (!any(id,"uint64 uint64_t uintptr_t") && !(uns && eq(id,"__int64"))) return;
  if (t.take(')')) { t.space(); c=t; }
}
bool dereference(Cursor& c,Str name,Field& f) {
  if (!c.take("*(")) return false;
  c.space();
  if (c.one("const")) c.space();
  U typeStart=c.i;
  for (U j=0;j<3 && c.id().n;++j) c.space();
  Str type=str_trim(sub(c.t,typeStart,c.i));
  if (!c.take('*')) return false;
  c.space(); if (!c.take(')')) return false;
  c.space(); innerCast(c);
  const bool wrapped=c.take('(');
  if (wrapped) { c.space(); innerCast(c); }
  if (!eq(c.id(),name)) return false;
  U off=0;
  if (wrapped) {
    c.space();
    if (c.take('+')) {
      c.space();
      if (!(c.take("0x") || c.take("0X")?hexNumber(c,off):decimal(c,off))) return false;
      while (c.take('u') || c.take('U') || c.take('l') || c.take('L')) {}
      c.space();
    }
    if (!c.take(')')) return false;
  } else {
    Cursor t=c; t.space();
    if (t.at()=='.' || t.at()=='[' || t.take("->")) return false;
  }
  U size=typeBytes(type);
  if (!size) return false;
  // REG-IDA-CONST-SIGN: a load through const int32_t* can still be
  // negative. Derive signedness from the unqualified scalar spelling.
  U kind=any(type,"float double")?'f':
      (begins(type,"int") || begins(type,"__int") || begins(type,"signed") || any(type,"char short long") || eq(type,"long long"))?'i':'u';
  f={off,size,kind,0};
  return true;
}
bool label(Str t) {
  Cursor c{t};
  if (c.one("case default")) return true;
  if (!c.id().n) return false;
  c.space(); return c.take(':') && c.at()!=':';
}
bool control(Str t) { return Cursor{t}.one("if else for while switch case default return do goto"); }
bool writeOp(Cursor c) {
  c.space();
  if (c.take("++") || c.take("--")) return true;
  if (!c.take("<<") && !c.take(">>")) {
    if (c.at()=='+' || c.at()=='-' || c.at()=='*' || c.at()=='/' || c.at()=='%' ||
        c.at()=='&' || c.at()=='|' || c.at()=='^') ++c.i;
  }
  return c.take('=') && c.at()!='=';
}
bool increment(Str t,U at) {
  while (at && is_ws(t.p[at-1])) --at;
  return at>=2 && (eq(sub(t,at-2,at),"++") || eq(sub(t,at-2,at),"--"));
}
U skipLiteral(Str,U);
bool collectCalls(Layouts&,Layout&,Row*,U,U,Str,Str);
bool segment(Layouts& dst,Row* rows,U signature,U from,U to,Candidate cand,
             U* depths,Table& aliases,V& budget) {
  Arena& a=dst.a;
  Field fields[256]; U count=0;
  const U mark=a.pos;
  U num=0;
  bool bad=false,write=false,escape=false;
  for (U i=from+1;i<to;++i) {
    Str t=rows[i].text;
    if (budget<t.n+1) return false;
    budget-=t.n+1;
    if (depths[i]<depths[from] || (cand.param==~0u && !cand.array && label(str_trim(t)))) escape=true;
    if (findChar(t,'*')==t.n) continue;
    // REG-IDA-LAYOUTS: after a scope exit even a potentially shadowed
    // prefix (t2 vs t22) in a dereference invalidates PR 10170's segment.
    if (escape) {
      bool deref=false,prefix=false;
      for (U j=0;j<t.n;++j) {
        if (t.p[j]=='*' && j+1<t.n && t.p[j+1]=='(') deref=true;
        if (cand.name.n<=t.n-j && eq(sub(t,j,j+cand.name.n),cand.name)) prefix=true;
      }
      if (deref && prefix) {bad=true;break;}
    }
    if (!contains(t,cand.name)) continue;
    for (U j=0;j+1<t.n;++j) {
      U next=skipLiteral(t,j);
      if (next!=j) {j=next-1;continue;}
      if (t.p[j]!='*' || t.p[j+1]!='(') continue;
      Cursor c{t,j}; Field f{};
      if (!dereference(c,cand.name,f)) continue;
      if (escape || f.offset>65536 || count==256) { bad=true; break; }
      write|=writeOp(c) || increment(t,j);
      U k=0;
      while (k<count && fields[k].offset<f.offset) ++k;
      if (k<count && fields[k].offset==f.offset) {
        auto& prev=fields[k];
        if (prev.size!=f.size || prev.kind!=f.kind) prev.excluded=1;
        if (prev.size<f.size) prev.size=f.size;
      } else {
        for (U x=count;x>k;--x) fields[x]=fields[x-1];
        fields[k]=f; ++count;
      }
      auto* h=a.alloc<Hit>(1);
      if (!h) return false;
      *h={i,j,c.i,f.offset};
      ++num; j=c.i-1;
    }
    if (bad) break;
  }
  // REG-IDA-LAYOUTS (wasm-pseudoc-batch): conflicting widths at offset
  // zero also invalidate any field intersecting the wider spelling.
  U valid=0;
  for (U i=0;i<count;) {
    U j=i+1,end=fields[i].offset+fields[i].size;
    while (j<count && fields[j].offset<end) {
      if (end<fields[j].offset+fields[j].size) end=fields[j].offset+fields[j].size;
      ++j;
    }
    if (j==i+1 && !fields[i].excluded) fields[valid++]=fields[i];
    i=j;
  }
  if (bad || valid<2) { a.pos=mark; return true; }
  auto* hits=reinterpret_cast<Hit*>(a.data+((mark+7)&~7u));
  auto* record=dst.append();
  auto* saved=a.alloc<Field>(valid);
  if (!record || !saved) return false;
  __builtin_memcpy(saved,fields,valid*sizeof(Field));
  record->before=signature; record->after=from; record->param=cand.param;
  record->name=dst.offset(cand.name.p); record->nameLen=cand.name.n;
  record->count=valid; record->fields=dst.offset(saved);
  Str definition=emitLayout(a,fields,valid,record->hash);
  record->definition=dst.offset(definition.p); record->defLen=definition.n;
  U k=a.pos;
  a.put("s_"); a.put(cand.name);
  U suffix=a.pos;
  for (U j=1;aliases.get(a.since(k));++j) {
    if (a.failed || j>65536) return false;
    a.pos=suffix; a.put("_"); number(a,j);
  }
  Str alias=a.since(k);
  aliases.add(alias,1);
  const char* qual=cand.constant && !write?"const ":"";
  k=a.pos;
  a.put(qual); structName(a,record->hash); a.put(" *"); a.put(alias); a.put(" = (");
  a.put(qual); structName(a,record->hash); a.put(" *)"); a.put(cand.name); a.put(";");
  record->alias=k; record->aliasLen=a.pos-k;
  if (a.failed) return false;
  for (U i=0;i<num;) {
    U row=hits[i].line, start=a.pos, copy=0;
    Str t=rows[row].text;
    while (i<num && hits[i].line==row) {
      auto h=hits[i++];
      U j=0; while (j<valid && fields[j].offset!=h.offset) ++j;
      if (j==valid) continue;
      a.put(sub(t,copy,h.begin)); a.put(alias); a.put("->f"); hexDigits(a,h.offset); copy=h.end;
    }
    if (copy) { a.put(sub(t,copy,t.n)); rows[row].text=a.since(start); }
    if (a.failed) return false;
  }
  return collectCalls(dst,*record,rows,from+1,to,cand.name,alias);
}

bool infer(Layouts& dst,Row* rows,U n) {
  Arena& a=dst.a;
  U sig=n,open=n,close=n;
  for (U i=0;i<n;++i) {
    Str t=str_trim(rows[i].text);
    if (!t.n || begins(t,"#") || begins(t,"/") || control(t) || Cursor{t}.one("extern typedef")) continue;
    if (findChar(t,'(')==t.n) continue;
    if (ends(t,'{') && ends(str_trim(sub(t,0,t.n-1)),')')) open=i;
    else if (ends(t,')') && i+1<n && eq(str_trim(rows[i+1].text),"{")) open=i+1;
    if (open!=n) { sig=i; break; }
  }
  if (open==n) return true;
  auto* depth=a.alloc<U>(n);
  if (!depth) return false;
  U d=0;
  bool loop=false,block=false;
  Table aliases(a,n+128);
  for (U i=open;i<n;++i) {
    Str t=rows[i].text;
    char quote=0;
    for (U j=0;j<t.n;++j) {
      char ch=t.p[j];
      if (block) {
        if (ch=='*' && j+1<t.n && t.p[j+1]=='/') { ++j; block=false; }
      } else if (quote) {
        if (ch=='\\') ++j;
        else if (ch==quote) quote=0;
      } else if (ch=='"' || ch=='\'') quote=ch;
      else if (ch=='/' && j+1<t.n && t.p[j+1]=='/') break;
      else if (ch=='/' && j+1<t.n && t.p[j+1]=='*') { block=true; ++j; }
      else if (ch=='{') ++d;
      else if (ch=='}') { if (!d) return true; if (!--d) {close=i;break;} }
      else if (is_ident_start(ch)) {
        Cursor c{t,j};
        Str w=c.id();
        if (begins(w,"s_")) aliases.add(w,1);
        if (any(w,"while for do goto")) loop=true;
        j=c.i-1;
      }
    }
    depth[i]=d;
    if (label(str_trim(t))) loop=true;
    if (close<n) break;
  }
  if (close<=open || close==n) return true;
  V budget=64000000;
  Table seen(a,n+128);
  auto* mods=a.alloc<U>(n);
  if (!mods) return false;
  bool ok=true;
  auto consider=[&](Str part,U decl,U pi) {
    if (!ok) return;
    Cursor c{part}; c.space();
    bool constant=c.one("const"); c.space();
    bool uns=c.one("unsigned"); c.space();
    Str type=c.id(); c.space();
    bool ptr=c.take('*'); c.space();
    Str name=c.id(); c.space();
    if (!name.n || eq(name,"sp") || (pi!=~0u && eq(name,"stack_buf")) ||
        begins(name,"__hex_") || seen.get(name)) return;
    bool array=c.at()=='[' && pi==~0u && !ptr;
    bool byte=any(type,"char uint8_t") || (uns && eq(type,"__int8"));
    if (array?!byte:ptr?(!byte && !eq(type,"void")):!any(type,"uint64 uint64_t int64_t uintptr_t __int64")) return;
    if (!array && c.at() && c.at()!='=' && c.at()!=';') return;
    seen.add(name,1);
    U m=0;
    if (pi!=~0u || array) mods[m++]=decl;
    else if (c.take('=')) {
      c.space();
      if (c.at()!='0' && !c.one("NULL") && !c.take("(void *)0")) mods[m++]=decl;
    }
    Candidate cand{name,decl,pi,array,constant,m!=0};
    if (!array) for (U i=open+1;i<close;++i) {
      Str t=str_trim(rows[i].text);
      if (budget<t.n+1) { ok=false; return; }
      budget-=t.n+1;
      if (i==decl || !contains(t,name)) continue;
      Cursor h{t};
      bool assigned=eq(h.id(),name) && writeOp(h);
      bool escaped=false,comment=false;
      tokens(t,comment,[&](Str word,U at){
        if (!eq(word,name)) return;
        U j=at;
        while (j && (is_ws(t.p[j-1]) || t.p[j-1]=='(')) --j;
        if (j && t.p[j-1]=='&' && (j==1 || t.p[j-2]!='&')) escaped=true;
        Cursor tail{t,at+word.n}; tail.space();
        if (increment(t,at) || tail.take("++") || tail.take("--")) escaped=true;
        if (at && writeOp(tail) && !begins(t,"*")) escaped=true;
      });
      if (escaped || (pi!=~0u && assigned)) return;
      if (assigned) mods[m++]=i;
    }
    if (loop && m>1) return;
    for (U k=0;k<m;++k) {
      U from=mods[k],to=k+1<m?mods[k+1]:close;
      if (from!=open) {
        Str line=str_trim(rows[from].text);
        if (!ends(line,';') || control(line)) continue;
        U prev=from;
        while (prev>open && !str_trim(rows[prev-1].text).n) --prev;
        if (prev>open) {
          Str previous=str_trim(rows[prev-1].text);
          if (ends(previous,')') || eq(previous,"else")) continue;
        }
      }
      if (!segment(dst,rows,sig,from,to,cand,depth,aliases,budget)) {ok=false;return;}
    }
  };
  Str signature=rows[sig].text;
  U left=findChar(signature,'('),right=matching(signature,left);
  if (right==signature.n) return true;
  U index=0;
  split(sub(signature,left+1,right),[&](Str p){consider(p,open,index++);});
  for (U i=open+1;i<close && ok;++i) {
    Str t=str_trim(rows[i].text);
    if (!ends(t,';') || control(t)) continue;
    U b=0; Str prefix{};
    split(sub(t,0,t.n-1),[&](Str part) {
      if (!b++) {
        Cursor c{part};
        if (c.one("const")) c.space();
        if (c.one("unsigned")) c.space();
        c.id(); c.space();
        prefix=sub(part,0,c.i);
        consider(part,i,~0u);
      } else if (prefix.n && (begins(prefix,"uint") || begins(prefix,"void") || begins(prefix,"int"))) {
        U start=a.pos;
        a.put(prefix); a.put(" "); a.put(part);
        if (a.failed) { ok=false;return; }
        consider(a.since(start),i,~0u);
      }
    });
  }
  return ok && !a.failed;
}
} // namespace ida_cleanup

namespace ida_cleanup {
struct CallSite { U name,len,index,reserved=0; };
bool collectCalls(Layouts& dst,Layout& record,Row* rows,U first,U end,Str name,Str alias) {
  auto& a=dst.a;
  U count=0,offset=0;
  for (U i=first;i<end;++i) {
    Str t=rows[i].text;
    Cursor c{t};
    while (c.at()) {
      if (c.at()=='"' || c.at()=='\'' || c.at()=='/') {
        if (c.take("//")) break;
        if (c.take("/*")) {
          while (c.at() && !c.take("*/")) ++c.i;
        } else if (c.at()!='/') {
          char q=c.at(); ++c.i;
          while (c.at() && !c.take(q)) { c.take('\\'); if (c.at()) ++c.i; }
        } else ++c.i;
        continue;
      }
      if (!is_ident_start(c.at())) { ++c.i; continue; }
      Str fn=c.id(); c.space();
      if (c.at()!='(' || control(fn) || integer(fn) ||
          any(fn,"sizeof malloc calloc realloc free printf fprintf sprintf snprintf memcpy memmove memset memcmp open read write strlen strcmp strcpy puts")) continue;
      U right=matching(t,c.i);
      if (right==t.n) break;
      U argIndex=0;
      split(sub(t,c.i+1,right),[&](Str arg) {
        Cursor atom{arg}; innerCast(atom);
        Str id=atom.id(); atom.space();
        if (!atom.at() && (eq(id,alias) || (record.param!=~0u && eq(id,name)))) {
          auto* site=a.alloc<CallSite>(1);
          if (!site) return;
          if (!count) offset=dst.offset(site);
          *site={dst.offset(fn.p),fn.n,argIndex};
          ++count;
        }
        ++argIndex;
      });
      c.i=right+1;
    }
  }
  record.calls=offset;
  record.callCount=count;
  return !a.failed;
}
} // namespace ida_cleanup
