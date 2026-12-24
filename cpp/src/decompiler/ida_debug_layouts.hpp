#pragma once
namespace ida_cleanup {
// Serialized DWARF records are data. Never splice unchecked names,
// lengths or arbitrary declarators from the object file into source code.
struct Member { Str name,type; U off,size; };
struct DebugType { Str name; U size,first,count; bool synthetic,valid,used; };
struct DebugBinding { Str name,type; U index; bool constant; };
bool debugId(Str name) {
  return name.n && name.n<=255 && !begins(name,"__pad_") &&
    !any(name,"auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while _Bool _Complex _Imaginary _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local");
}
bool safeMember(Str type,U size) {
  Cursor t{type};
  if (t.one("const")) t.space();
  Str body=sub(type,t.i,type.n);
  return typeBytes(body)==size && !eq(body,"long") && !eq(body,"unsigned long");
}
Str safeFieldType(Str t) {
  if (eq(t,"u1")) return lit("unsigned char");
  if (eq(t,"u2")) return lit("unsigned short");
  if (eq(t,"u4")) return lit("unsigned int");
  if (eq(t,"u8")) return lit("unsigned long long");
  if (eq(t,"i1")) return lit("signed char");
  if (eq(t,"i2")) return lit("short");
  if (eq(t,"i4")) return lit("int");
  if (eq(t,"i8")) return lit("long long");
  if (eq(t,"f4")) return lit("float");
  if (eq(t,"f8")) return lit("double");
  return t;
}
void debugDefinition(Arena& a,DebugType& def,Member* fields) {
  a.put("struct ");a.put(def.name);a.put(";\n#ifndef __HEX_DWARF_TYPE_");a.put(def.name);
  a.put("\n#define __HEX_DWARF_TYPE_");a.put(def.name);a.put("\nstruct ");a.put(def.name);a.put(" {\n");
  U end=0;bool packed=false;
  for (U i=0;i<=def.count;++i) {
    const auto f=i<def.count?fields[def.first+i]:Member{{},{},def.size,0};
    if (end<f.off) {
      a.put("    unsigned char __pad_");hexDigits(a,end);a.put("[");number(a,f.off-end);a.put("];\n");
    }
    if (i==def.count) break;
    if (f.off%f.size || def.size%f.size) packed=true;
    a.put("    ");a.put(f.type);a.put(" ");a.put(f.name);a.put(";\n");
    end=f.off+f.size;
  }
  a.put(packed?"} __attribute__((packed));\n#endif\n":"};\n#endif\n");
}

// REG-IDA-DWARF-ELEMENT: a clean view may already contain p[1] * *p.
// Scale by the declared pointee width. A binary multiplication is not a
// unary dereference, and a dynamic index cannot prove a member offset.
bool element(Cursor& c,Str name,U width,Field& result) {
  if (!width) return false;
  U start=c.i;
  if (c.take('*')) {
    U prev=start;
    while (prev && is_ws(c.t.p[prev-1])) --prev;
    if (prev && (c.t.p[prev-1]==']' || c.t.p[prev-1]==')' ||
        (is_word(c.t.p[prev-1]) && !eq(previousWord(c.t,prev),"return")))) return false;
    c.space();
    if (!eq(c.id(),name)) return false;
    Cursor suffix=c;suffix.space();
    if (suffix.at()=='[' || suffix.at()=='.' || suffix.take("->") ||
        suffix.take("++") || suffix.take("--")) return false;
    result={0,width,'u',0};
    return true;
  }
  if ((start && (is_word(c.t.p[start-1]) || c.t.p[start-1]=='.' || c.t.p[start-1]=='>')) ||
      !eq(c.id(),name)) return false;
  U prev=start;
  while (prev && is_ws(c.t.p[prev-1])) --prev;
  if (prev && ((is_word(c.t.p[prev-1]) && !eq(previousWord(c.t,prev),"return")) ||
               c.t.p[prev-1]=='.' || c.t.p[prev-1]=='>')) return false;
  c.space();
  if (!c.take('[')) return false;
  U index;c.space();
  if (c.at()=='0' && c.i+1<c.t.n && is_digit(c.t.p[c.i+1])) return false;
  if (!decimal(c,index) || index>1048576/width) return false;
  c.space();
  if (!c.take(']')) return false;
  result={index*width,width,'u',0};
  return true;
}

// REG-IDA-NATIVE-STRUCT-ARG (wasm-pseudoc-batch). Accept a source
// spelling only for an exact GP slot with corroborating pointer metadata.
// Do not rename through shadows, comments, literals or member selectors.
bool restoreDebugName(Arena& a,Row* rows,U n,U sig,U open,U close,Cursor c) {
  U index,count,pi,reg,flags;
  if (!decimal(c,index) || !c.space() || !decimal(c,count) || !c.space() ||
      !decimal(c,pi) || !c.space() || !decimal(c,reg) || !c.space() ||
      !decimal(c,flags) || !c.take(' ') || count>8 || index>=count ||
      index!=pi || index!=reg || flags!=1) return true;
  Str fn=c.id(); if (!debugId(fn) || !c.take('\x1f')) return true;
  Str name=c.id();
  // #10178 REG-10178-DWARF-MACROS: stdbool.h can expand a DWARF
  // name such as true to 1 even if the spelling never occurs in the unit.
  if (!debugId(name) || name.p[0]=='_' ||
      any(name,"bool true false NULL nil nullptr class namespace template") ||
      !c.take('\x1f') ||
      !eq(name,c.id()) || !c.take('\x1f')) return true;
  Str type=c.id();
  if (!debugId(type) || !c.take('\x1f')) return true;
  c.take("struct ");
  if (!eq(type,c.id()) || !c.take(" *") || c.at()) return true;
  const Str header=rows[sig].text;
  const U lp=findChar(header,'(');
  if (lp==header.n) return true;
  const U rp=matching(header,lp);
  if (rp==header.n || !eq(previousWord(header,lp),fn)) return true;
  U argc=0; Str target{};
  split(sub(header,lp+1,rp),[&](Str part){
    if (argc++==index) target=previousWord(part,part.n);
  });
  if (argc!=count || target.n!=2 || target.p[0]!='a' || target.p[1]!='1'+index) return true;
  bool block=false,unsafe=false;
  for (U i=0;i<n;++i) {
    Str t=rows[i].text;
    // A selector or declarator can be split by a comment or newline.
    if (i>=open && i<close) {
      const Str line=str_trim(t);
      if (ends(line,'.') || ends(line,'>') || ends(line,'*')) return true;
      for (U j=1;j<t.n;++j) if (t.p[j-1]=='/' && t.p[j]=='*') return true;
    }
    if (i>open && i<close && (findChar(t,'{')<t.n || findChar(t,'}')<t.n ||
        eq(declaration(t),target) || begins(str_trim(t),"#"))) return true;
    tokens(t,block,[&](Str word,U pos) {
      if (eq(word,name) || (eq(word,target) && (i<sig || i>=close ||
          (i==sig && t.p+pos!=target.p)))) unsafe=true;
    });
    if (block || unsafe) return true;
  }
  for (U i=sig;i<close;++i) {
    const Str t=rows[i].text;
    U start=a.pos,from=0;
    tokens(t,block,[&](Str word,U pos) {
      if (!eq(word,target)) return;
      U prev=pos;
      while (prev && is_ws(t.p[prev-1])) --prev;
      if ((prev && t.p[prev-1]=='.') ||
          (prev>=2 && t.p[prev-2]=='-' && t.p[prev-1]=='>')) return;
      a.put(sub(t,from,pos));a.put(name);from=pos+word.n;
    });
    if (a.failed) return false;
    if (from) {a.put(sub(t,from,t.n)); rows[i].text=a.since(start);}
  }
  return !a.failed;
}

bool debugLayouts(Arena& a,Row* rows,U n) {
  Cursor controlRow{rows[0].text};
  U count,reexec;
  if (!decimal(controlRow,count) || !controlRow.space() || !decimal(controlRow,reexec) ||
      count>=n || count>32768 || reexec>1) return false;
  auto* defs=a.alloc<DebugType>(count);
  auto* fields=a.alloc<Member>(count);
  auto* bindings=a.alloc<DebugBinding>(count);
  if (!defs || !fields || !bindings) return false;
  U nd=0,nf=0,nb=0,nr=0;
  Cursor renames[8]{};
  Table names(a,count+1);
  rows[0].drop=true;
  for (U i=1;i<=count;++i) {
    rows[i].drop=true;
    Cursor c{rows[i].text};
    if (c.take("D ")) {
      auto& def=defs[nd++];
      def.name=c.id(); def.first=nf;
      def.valid=debugId(def.name) && c.space() && decimal(c,def.size) && def.size && def.size<=1048576;
      def.synthetic=c.take(" S");
      if (c.at() || nd>1024) def.valid=false;
      if (auto* sym=names.find(def.name,true)) {
        if (sym->width) defs[sym->width-1].valid=def.valid=false;
        sym->width=nd;
      }
    } else if (c.take("F ") && nd) {
      auto& def=defs[nd-1];
      Member f{};
      f.name=c.id();
      if (!debugId(f.name) || def.count>=256 || !c.space() || !decimal(c,f.off) || !c.space() || !decimal(c,f.size) ||
          !c.space() || !f.size || f.size>def.size || f.off>def.size-f.size ||
          (def.count && fields[nf-1].off+fields[nf-1].size>f.off)) {
        def.valid=false; continue;
      }
      if (auto* sym=names.find(f.name,true)) {
        if (sym->bits==nd) def.valid=false;
        sym->bits=nd;
      }
      f.type=safeFieldType(sub(c.t,c.i,c.t.n));
      if (!safeMember(f.type,f.size)) {def.valid=false;continue;}
      fields[nf++]=f; ++def.count;
    } else if (c.take("N ") && nr<8) {
      renames[nr++]=c;
    } else if (c.take("P ")) {
      U index;
      if (!decimal(c,index) || !c.space()) continue;
      Str name=c.id(); c.space(); Str type=c.id();
      bool constant=c.take(" C");
      if (!c.at() && name.n && type.n && nb<128) bindings[nb++]={name,type,index,constant};
    }
  }
  if (!nd && !nr) return true;
  U sig=n,open=n,close=n;
  for (U i=count+1;i<n;++i) {
    Str text=str_trim(rows[i].text);
    if (!text.n || text.p[0]=='#' || begins(text,"extern ") || begins(text,"typedef ") || control(text)) continue;
    if (findChar(text,'(')==text.n) continue;
    if (ends(text,'{')) open=i;
    else if (ends(text,')') && i+1<n && eq(str_trim(rows[i+1].text),"{")) open=i+1;
    if (open!=n) {sig=i;break;}
  }
  if (open==n) return true;
  for (U i=open+1;i<n;++i) if (top(rows[i]) && eq(str_trim(rows[i].text),"}")) {close=i;break;}
  if (close==n) return true;
  for (U i=0;i<nr;++i) if (!restoreDebugName(a,rows+count+1,n-count-1,
        sig-count-1,open-count-1,close-count-1,renames[i])) return false;
  if (!nd) return true;
  Str header=rows[sig].text;
  U lp=findChar(header,'('),rp=matching(header,lp);
  if (rp==header.n) return true;
  auto* args=a.alloc<Str>(128);
  auto* replacements=a.alloc<Str>(128);
  auto* aliases=a.alloc<Str>(128);
  if (!args || !replacements || !aliases) return false;
  U nargs=0;
  split(sub(header,lp+1,rp),[&](Str part){if (nargs<128) args[nargs]=part;++nargs;});
  if (nargs>128 || a.failed) return !a.failed;
  auto* hits=a.alloc<Hit>(1024);
  if (!hits) return false;
  V budget=64000000;
  for (U pi=0;pi<nargs;++pi) {
    Str arg=args[pi],name=previousWord(arg,arg.n);
    if (!name.n || !is_ident_start(name.p[0])) continue;
    Str type{}; bool constant=false;
    for (U j=0;j<nb;++j) {
      if (eq(name,bindings[j].name) || pi==bindings[j].index) {
        type=bindings[j].type; constant=bindings[j].constant; break;
      }
    }
    if (!type.n) {
      Cursor c{arg};
      if (c.one("const")) {constant=true;c.space();}
      if (c.one("struct")) c.space();
      type=c.id(); c.space(); if (!c.take('*')) continue;
    }
    U id=0; while (id<nd && !eq(defs[id].name,type)) ++id;
    if (id==nd || !defs[id].valid || !defs[id].count) continue;
    auto& def=defs[id];
    U star=findChar(arg,'*');
    Str scalar=str_trim(sub(arg,0,star));
    if (begins(scalar,"const ")) {
      constant=true;scalar=str_trim(sub(scalar,6,scalar.n));
    }
    // Display-only sugar uses the DWARF type. For compilable output,
    // retain existing typed-array expressions and arithmetic promotions.
    U width=0;
    if (!reexec && star<arg.n && eq(str_trim(sub(arg,star+1,arg.n)),name) &&
        !any(scalar,"float double")) width=typeBytes(scalar);
    bool view=reexec && def.synthetic;
    U mark=a.pos;
    if (view) a.put("s_");
    a.put(name);
    Str alias=a.since(mark);
    if (a.failed) return false;
    bool unsafe=false;
    U hitCount=0;
    for (U i=open+1;i<close && !unsafe;++i) {
      Str t=rows[i].text;
      if (budget<t.n+1) return false;
      budget-=t.n+1;
      if (view && contains(t,alias)) {unsafe=true;break;}
      // REG-IDA-DWARF-SHADOW: int p[2] inside a nested scope shadows
      // the parameter p. An implicit element view requires a flat body
      // and every pointer occurrence must be accounted for, including
      // array subscript, unary load, or null test. Decline the whole view
      // before publishing any edit when binding or stride is ambiguous.
      if (width && (findChar(t,'{')<t.n || findChar(t,'}')<t.n || begins(str_trim(t),"for ("))) {
        unsafe=true;break;
      }
      if (!contains(t,name)) continue;
      if (view && writes_anywhere_impl(t,name)) {unsafe=true;break;}
      for (U k=0;k<t.n;) {
        U end=skipLiteral(t,k);
        if (end!=k) {k=end;continue;}
        Cursor c{t,k}; Field field{};
        bool indexed=!dereference(c,name,field);
        if (indexed) {
          c.i=k;
          if (!element(c,name,width,field)) {
            Cursor atom{t,k};
            if ((!k || !is_word(t.p[k-1])) && eq(atom.id(),name)) {
              atom.space();
              if (atom.at()=='[' || atom.take("++") || atom.take("--") ||
                  (width && !atom.take("==") && !atom.take("!="))) {unsafe=true;break;}
            }
            if (is_word(t.p[k])) {
              do {++k;} while (k<t.n && is_word(t.p[k]));
            } else ++k;
            continue;
          }
        }
        U j=0;
        for (;j<def.count;++j) {
          Member f=fields[def.first+j];
          bool floating=any(f.type,"float double");
          bool sign=begins(f.type,"int") || begins(f.type,"__int") || begins(f.type,"signed") ||
                    any(f.type,"char short long") || eq(f.type,"long long");
          if (f.off==field.offset && f.size==field.size && floating==(field.kind=='f') &&
              (indexed || floating || sign==(field.kind=='i'))) break;
        }
        if (j==def.count || hitCount>=1024 || (constant && writeOp(c))) {unsafe=true;break;}
        hits[hitCount++]={i,k,c.i,def.first+j};
        k=c.i;
      }
    }
    if (!hitCount || unsafe) {a.pos=mark;continue;}
    def.used=true;
    U start=a.pos;
    if (constant) a.put("const ");
    a.put("struct ");a.put(type);a.put(" *");a.put(alias);
    if (view) {
      a.put(" = (struct ");a.put(type);a.put(" *)");a.put(name);a.put(";");
      aliases[pi]=a.since(start);
    } else replacements[pi]=a.since(start);
    for (U j=0;j<hitCount;) {
      U i=hits[j].line; Edit edit(a,rows[i].text);
      while (j<hitCount && hits[j].line==i) {
        Hit h=hits[j++]; edit.skip(h.begin,h.end);
        a.put(alias);a.put("->");a.put(fields[h.offset].name);
      }
      rows[i].text=edit.finish();
      if (a.failed) return false;
    }
  }
  U start=a.pos;
  if (reexec) for (U i=0;i<nd;++i) if (defs[i].used) debugDefinition(a,defs[i],fields);
  U copy=0;
  for (U j=0;j<nargs;++j) if (replacements[j].n) {
    U index=U(args[j].p-header.p);
    a.put(sub(header,copy,index)); a.put(replacements[j]); copy=index+args[j].n;
  }
  if (copy || a.pos!=start) { a.put(sub(header,copy,header.n));rows[sig].text=a.since(start); }
  start=a.pos;
  for (U i=0;i<nargs;++i) if (aliases[i].n) {
    if (start==a.pos) a.put(rows[open].text);
    a.put("\n    ");a.put(aliases[i]);
  }
  if (start!=a.pos) rows[open].text=a.since(start);
  return !a.failed;
}
} // namespace ida_cleanup
