#pragma once
#include "ida_style_common.hpp"

namespace ida_cleanup {
// REG-IDA-UNIT: classify masked records once, before any chunk is
// rewritten. Line indices always address the caller's original source map.
enum UnitFlags : U {
  Signature=1, Guard=2, Stack=4, Statement=8, Control=16, Global=32, Repair=64
};
struct Chunk { U sig,open,close; Str name; };
struct PlanRow { U flags,first,second; };
static_assert(sizeof(PlanRow)==3*sizeof(U));

bool unitDecl(Str code) {
  if (!code.n || control(code) || begins(code,"#")) return false;
  auto d=hex_style::parse_decl({code.p,code.n});
  if (d.valid) return true;
  Cursor c{code};
  while (c.one("static extern register volatile const inline unsigned signed long short struct enum union")) {
    if (!c.space()) return false;
  }
  Str type=c.id();
  if (!type.n || badType(type) || any(type,"break continue asm __asm__")) return false;
  bool spaced=c.space();
  // `sub_10(*a1);` is a call: a declarator has a space before it and
  // parameters behind it (tests/style-engine-only.test.mjs).
  if (spaced && c.take("(*")) return c.id().n && c.take(')') && (c.space(), c.at()=='(');
  if (!spaced && c.at()!='*') return false;
  while (c.take('*')) c.space();
  if (!c.id().n) return false;
  c.space();
  return !c.at() || c.at()==';' || c.at()==',' || c.at()=='=' || c.at()=='[';
}
template<class F> void declarationNames(Str code,F visit) {
  split(code,[&](Str part) {
    U stop=part.n;
    for (U k=0;k<part.n;++k) {
      if (part.p[k]=='=' || part.p[k]==';' || part.p[k]=='[') {stop=k;break;}
      if (part.p[k]=='(') {
        Cursor c{part,k+1};c.space();
        if (c.take('*')) {
          c.space(); Str id=c.id();c.space();
          if (id.n && c.take(')')) {visit(id);return;}
        }
      }
    }
    Str id=previousWord(part,stop);
    if (id.n && is_ident_start(*id.p)) visit(id);
  });
}
void planGlobal(Arena& a,Str text,PlanRow& out) {
  Cursor c{text};
  Str type{};
  if (c.one("static extern") && c.space()) {
    type=c.id();
    if (!any(type,"uint64 uint32_t uint8_t uint16_t int32_t int64_t") || !c.space()) return;
  } else if (!c.take("#define") || !c.space()) return;
  Str id=c.id();
  if (!begins(id,"global_") || id.n<=7) return;
  for (U i=7;i<id.n;++i) if (!is_hex(id.p[i])) return;
  c.space();
  if (type.n) {
    if (!ends(text,';') || (c.at()!=';' && c.at()!='=')) return;
  } else if (c.take("(__hex_global_")) {
    if (id.n>text.n-c.i || !eq(sub(text,c.i,c.i+id.n),id)) return;
    c.i+=id.n;
    if (!c.take("_buf[0])") || !c.end()) return;
    type=lit("unsigned __int8");
  } else {
    if (!c.take("((uint64)(uintptr_t)&") || !c.id().n || !c.take(')') || !c.end()) return;
    type=lit("uint64");
  }
  U start=a.pos;a.put(id);a.put(" ");a.put(type);
  out={Global,start,a.pos-start};
}

// The statement with each `union { ... }` or `struct tag { ... }` cut to its keyword.
Str withoutMemberLists(Arena& a,Str t) {
  if (!contains(t,lit("union")) && !contains(t,lit("struct"))) return t;
  const U mark=a.pos;
  U from=0;
  bool block=false;
  tokens(t,block,[&](Str word,U k) {
    if (k<from || (!eq(word,"union") && !eq(word,"struct"))) return;
    Cursor c{t,k+word.n};
    c.space(); c.id(); c.space();
    if (c.at()!='{') return;
    U end=c.i+1;
    while (end<t.n && t.p[end]!='{' && t.p[end]!='}') ++end;
    if (end>=t.n || t.p[end]!='}') return;
    a.put(sub(t,from,k+word.n)); a.put("_t");
    from=end+1;
  });
  a.put(sub(t,from,t.n));
  return a.since(mark);
}

bool inspectBody(Arena& a,Row* rows,Chunk chunk,PlanRow* plan) {
  U n=chunk.close-chunk.sig+1;
  const U mark=a.pos;
  Table symbols(a,n*2+32);
  if (!symbols.cells) return false;
  U depth=1;
  bool guard=false,machine=false,allman=false,frame=false,slot=false;
  Str sig=rows[chunk.sig].text;
  U lp=findChar(sig,'('),rp=matching(sig,lp);
  if (lp<rp && rp<sig.n) declarationNames(sub(sig,lp+1,rp),[&](Str name){symbols.add(name,1);});
  U prev=chunk.open;
  U members=0;  // the depth inside a `struct name {` that spans lines
  for (U i=chunk.open+1;i<chunk.close;++i) {
    Str t=rows[i].text;
    if (!t.n || *t.p=='#') continue;
    machine|=contains(t,lit("__hex_state"));
    allman|=eq(t,"{") && (rows[i].flags&32);
    frame|=contains(t,lit("__hex_stack_frame"));
    bool block=false;
    tokens(t,block,[&](Str name,U) {
      if (begins(name,"local_sp_") && name.n>9) slot=true;
    });
    U open=0,close=0,leading=0;
    bool prefix=true;
    for (U k=0;k<t.n;) {
      U next=skipLiteral(t,k);
      if (next!=k) {prefix=false;k=next;continue;}
      char ch=t.p[k++];
      if (ch=='{') ++open;
      if (ch=='}') {++close;if (prefix) ++leading;}
      else if (!is_ws(ch)) prefix=false;
    }
    U level=depth>leading?depth-leading:0;
    // `union { ... } v1 = x;` declares v1. The stand-in text stays in the arena
    // until the end, since the table keeps names out of it.
    Str plain=open?withoutMemberLists(a,t):t;
    if (members && depth<members) members=0;
    const bool member=members && level>=members;
    if (!members && open>close && ends(t,'{') && Cursor{t}.one("struct union typedef") &&
        findChar(t,'(')==t.n && findChar(t,'=')==t.n) members=depth+1;
    bool decl=!member && level && ends(t,';') && (unitDecl(t) || (plain.n!=t.n && unitDecl(plain)));
    if (decl) {
      declarationNames(plain,[&](Str id) {
        auto* entry=symbols.find(id,true);
        if (!entry) return;
        if (entry->bits && (level>=2 || (entry->bits&2))) guard=true;
        entry->bits|=level>=2?2:1;
      });
      if (level>=2 && ends(rows[prev].text,'{')) {
        U j=i+1;
        while (j<chunk.close && !rows[j].text.n) ++j;
        if (begins(rows[j].text,"}")) guard=true;
      }
    }
    if (open && depth+open>=2 && findChar(t,';')<t.n) {
      // REG-STYLE-INLINE-UNION (tests/style-engine-only.test.mjs):
      // `((union { uint32_t from; float to; }){ .from = v }).to` names members.
      U start=findChar(plain,'{')+1;
      for (U j=start;j<plain.n;++j) if (plain.p[j]==';') {
        if (unitDecl(str_trim(sub(plain,start,j+1)))) guard=true;
        start=j+1;
      }
    }
    if ((rows[i].flags&4) && !(decl && level==1 && open==close &&
          (!open || (!leading && findChar(t,'=')<t.n)))) {
      bool ctrl=eq(t,"{") || eq(t,"}") || begins(t,"} else") ||
        Cursor{t}.one("if else for while do switch case default break continue goto");
      plan[i].flags=ctrl?Control:Statement;
    }
    depth=depth+open>=close?depth+open-close:0;
    prev=i;
  }
  auto& head=plan[chunk.sig];
  head.flags|=(guard || (machine && allman))?Guard:0;
  if (frame && slot) head.flags|=Stack;
  a.pos=mark;
  return !a.failed;
}

// A helper spuriously named like the entry is eligible for repair only
// when there is an unclaimed static prototype referenced by that entry.
bool repairSignatures(Arena& a,Row* rows,Chunk* chunks,U count,PlanRow* plan) {
  if (count<2) return true;
  auto target=chunks[count-1];
  if (!target.name.n) return true;
  Table defined(a,count+1);
  bool duplicate=false;
  for (U i=0;i<count;++i) {
    defined.add(chunks[i].name,1);
    if (i+1<count && eq(chunks[i].name,target.name)) duplicate=true;
  }
  if (!duplicate) return !a.failed;
  U scan=0;
  V budget=32000000;
  for (U j=0;j+1<count;++j) {
    auto chunk=chunks[j];
    if (!eq(chunk.name,target.name)) continue;
    while (scan<target.sig) {
      Str decl=rows[scan++].text;
      if (!begins(decl,"static ") || !ends(decl,';')) continue;
      U lp=findChar(decl,'('),rp=matching(decl,lp);
      if (rp>=decl.n || !eq(str_trim(sub(decl,rp+1,decl.n)),";")) continue;
      Str fn=previousWord(decl,lp);
      if (!fn.n || defined.get(fn)) continue;
      bool called=false;
      for (U i=target.open+1;i<target.close && !called;++i) {
        Str t=rows[i].text;
        if (budget<t.n+1) return false;
        budget-=t.n+1;
        bool block=false;
        tokens(t,block,[&](Str id,U k) {
          Cursor c{t,k+id.n}; c.space();
          if (eq(id,fn) && c.at()=='(') called=true;
        });
      }
      if (!called) continue;
      Str signature=rows[chunk.sig].text;
      U left=findChar(signature,'('),right=matching(signature,left);
      if (right>=signature.n || findChar(sub(decl,lp+1,rp),'(')<rp-lp-1) break;
      Str names[128]; U num=0;
      declarationNames(sub(signature,left+1,right),[&](Str id){if (num<128) names[num++]=id;});
      U begin=a.pos,index=0;
      a.put(sub(decl,0,lp+1));
      split(sub(decl,lp+1,rp),[&](Str arg){
        if (index) a.put(", ");
        Str original=previousWord(arg,arg.n);
        bool used=false;
        if (index<num && original.n && original.n<arg.n) {
          for (U k=chunk.open+1;k<chunk.close && !used;++k) {
            Str t=rows[k].text;
            if (budget<t.n+1) {a.failed=true;return;}
            budget-=t.n+1;
            used=contains(t,names[index]);
          }
        }
        if (used) {a.put(sub(arg,0,arg.n-original.n));a.put(names[index]);}
        else a.put(arg);
        ++index;
      });
      a.put(ends(signature,'{')?") {":")");
      if (a.failed) return false;
      rows[chunk.sig].text=a.since(begin);
      plan[chunk.sig].flags|=Repair;
      defined.add(fn,1);
      break;
    }
  }
  return !a.failed;
}

int32_t unitPlan(Arena& a,Row* rows,U n) {
  auto* recs=a.alloc<hex_style::StyleRec>(n);
  auto* chunks=a.alloc<Chunk>(n);
  auto* plan=a.alloc<PlanRow>(n);
  if (!recs || !chunks || !plan) return -1;
  for (U i=0;i<n;++i) {
    auto& rec=recs[i];
    rec.code={rows[i].text.p,rows[i].text.n};
    rec.indent=int32_t(rows[i].flags>>8);
    rec.kind=rows[i].flags&1?HEX_STYLE_KIND_SIG:0;
    rec.set_blank(rows[i].flags&2);
    planGlobal(a,rows[i].text,plan[i]);
  }
  U start=0,count=0;
  while (start<n) {
    int32_t found=hex_style::find_signature({recs,n,n},start,n);
    if (found<0) break;
    U sig=U(found),open=sig;
    if (!ends(rows[sig].text,'{')) {
      do {++open;} while (open<n && recs[open].blank());
    }
    U close=open+1;
    while (close<n && (recs[close].blank() || !eq(rows[close].text,"}") ||
                       recs[close].indent!=recs[sig].indent)) ++close;
    if (close>=n) break;
    auto& chunk=chunks[count++];
    chunk={sig,open,close,previousWord(rows[sig].text,findChar(rows[sig].text,'('))};
    plan[sig]={Signature,open,close};
    if (!inspectBody(a,rows,chunk,plan)) return -1;
    start=close+1;
  }
  if (!repairSignatures(a,rows,chunks,count,plan) || a.failed) return -1;
  auto* out=reinterpret_cast<U*>(a.data);
  for (U i=0;i<n;++i) {
    auto row=plan[i];
    out[3*i]=row.flags;out[3*i+1]=row.first;out[3*i+2]=row.second;
    if (row.flags&Repair) {
      // The closing brace has no other payload and always follows
      // the signature, including K&R signatures with an inline brace.
      plan[row.second]={Repair,U(rows[i].text.p-a.data),rows[i].text.n};
    }
  }
  return 0;
}

// REG-IDA-UNIT-MASK (tests/wasm-pseudoc-batch.test.mjs). Op 23 accepts
// unmasked source. A brace inside puts("}") cannot end a function. Keep
// mask_impl's placeholder numbering but discard each row's literal spans.
int32_t maskedUnitPlan(Arena& a,Row* rows,U n) {
  constexpr U Object=32,ExplicitIndent=64;
  U minIndent=~0u;
  bool objects=false;
  HexIdaSpan spans[256];
  for (U i=0;i<n;++i) {
    auto& row=rows[i];
    objects|=(row.flags&Object)!=0;
    Str t=row.text;
    U start=0,end=t.n,columns=0;
    bool tab=false,allman=true;
    // REG-IDA-UNIT: trim the same whitespace as String.trim before
    // rejecting embedded NBSP. Each non-ASCII space is one UTF-16 unit.
    while (start<end) {
      char c=t.p[start];
      if (is_ws(c)) ++start;
      else if (uint8_t(c)==0xc2 && end-start>=2 && has_non_ascii_ws(t.p+start,2)) start+=2;
      else if (uint8_t(c)>=0xe0 && end-start>=3 && has_non_ascii_ws(t.p+start,3)) start+=3;
      else break;
      columns+=c=='\t'?4u:1u;
      tab|=c=='\t';
      allman&=c==' ' || c=='\t';
    }
    while (start<end) {
      if (is_ws(t.p[end-1])) --end;
      else if (uint8_t(t.p[end-1])<128) break;
      else if (end-start>=2 && has_non_ascii_ws(t.p+end-2,2)) end-=2;
      else if (end-start>=3 && uint8_t(t.p[end-3])>=0xe0 && has_non_ascii_ws(t.p+end-3,3)) end-=3;
      else break;
    }
    t=sub(t,start,end);
    if (columns && !tab && t.n && columns<minIndent) minIndent=columns;
    row.flags&=~Object;
    if (start && allman && eq(t,"{")) row.flags|=32;
    if (!(row.flags&ExplicitIndent)) row.flags|=columns<<7;
    if (!t.n) row.flags|=2;
    HexIdaMaskOut meta{};
    int32_t status=hex_ida_mask(t.p,t.n,a.data+a.pos,a.cap-a.pos,spans,256,&meta);
    if (status<0) return -1;
    if (status) {
      if (has_non_ascii_ws(t.p,t.n)) return -1;
      t={a.data+a.pos,meta.code_len};
      a.pos+=meta.code_len;
    }
    row.text=t;
  }
  const U unit=!objects && minIndent==2?2:4;
  for (U i=0;i<n;++i) {
    U& flags=rows[i].flags;
    if (!(flags&ExplicitIndent)) flags=(flags&63)|(((flags>>7)/unit)<<8);
  }
  return unitPlan(a,rows,n);
}
} // namespace ida_cleanup
