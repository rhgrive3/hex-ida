#pragma once
namespace ida_cleanup {
struct Access { U line,start,end,index; Str dynamic; bool address; };
bool intToken(Cursor& c,U& x) {
  if (!(c.take("0x") || c.take("0X")?hexNumber(c,x):decimal(c,x))) return false;
  while (c.take('u') || c.take('U') || c.take('l') || c.take('L')) {}
  return true;
}
void emitInteger(Arena& a,V x,U size,bool sign) {
  if (sign) {
    const V min=V(1)<<(8*size-1);
    if (size==8 && x==min) {a.put("(-9223372036854775807LL - 1)");return;}
    if (size==4 && x==min) {a.put("(-2147483647 - 1)");return;}
    if (x>=min) {a.put("-");x=min-(x-min);}
    char buf[20]; U n=20;
    do {buf[--n]=char('0'+x%10);x/=10;} while(x);
    a.put({buf+n,20-n}); if (size==8) a.put("LL");
  } else {
    if (x) a.put("0x");
    if (x>>32) hexDigits(a,U(x>>32));
    hexDigits(a,U(x),false,x>>32?8:1);
    a.put(size==8?"ULL":"U");
  }
}

// REG-IDA-BUFFERS: a byte offset of 5 into a 4-byte array cannot be
// rounded to index 1. Require one consistent element type and validate
// all references and the initializer before publishing any edits.
bool uniform(Arena& a,Row* rows,U n) {
  U open=0;
  while (open<n && !eq(rows[open].text,"{")) ++open;
  if (open==n) return true;
  V budget=64000000;
  for (U i=0;i<open;++i) {
    Str t=rows[i].text;
    Cursor c{t};
    if (!c.take("static ")) continue;
    if (c.take("_Alignas(")) { U align; if (!decimal(c,align) || !c.take(") ")) continue; }
    U prefix=c.i;
    bool word=c.take("uint64 ");
    if (!word && !c.take("uint8_t ")) continue;
    Str backing=c.id();
    if (backing.n<=17 || !begins(backing,"__hex_global_") || !eq(sub(backing,backing.n-4,backing.n),"_buf")) continue;
    Str name=sub(backing,6,backing.n-4);
    U count;
    if (!c.take('[') || !decimal(c,count) || !count || count>1048576 || !c.take("] = {")) continue;
    U last=findChar(t,'}',c.i);
    if (last==t.n || !eq(sub(t,last,t.n),"};")) continue;
    Str init=str_trim(sub(t,c.i,last));
    U macro=n,refs=0,uses=0;
    for (U j=0;j<n;++j) {
      Str line=rows[j].text;
      if (budget<line.n+1) return false;
      budget-=line.n+1;
      Cursor d{line};
      if (j<open && d.take("#define ") && eq(d.id(),name) && d.take(" (") &&
          eq(d.id(),backing) && d.take("[0])") && !d.at()) macro=j;
      d.i=0;
      while (d.at()) {
        if (!is_ident_start(d.at())) {++d.i;continue;}
        Str w=d.id();
        if (eq(w,backing)) ++refs;
        if (j>open && eq(w,name)) ++uses;
      }
    }
    if (refs!=2 || macro==n || !uses) continue;
    U mark=a.pos;
    auto* edits=a.alloc<Access>(uses);
    if (!edits) return false;
    Str type{};
    U stride=0,found=0,total=count*(word?8:1);
    bool ok=true;
    for (U j=open+1;j<n && ok;++j) {
      Str line=rows[j].text;
      for (U k=0;k<line.n;) {
        U end=skipLiteral(line,k);
        if (end>k) { k=end;continue; }
        Cursor d{line,k};
        U start=k++;
        if (!d.take("*(")) continue;
        d.space(); Str elem=d.id(); d.space();
        if (!d.take('*')) continue;
        d.space(); if (!d.take(')')) continue;
        d.space();
        U ind=d.i; innerCast(d);
        bool byte=ind!=d.i;
        bool paren=d.take('(');
        if (paren) {d.space();ind=d.i; innerCast(d); byte|=ind!=d.i;}
        if (!d.take('&')) continue;
        d.space(); if (!eq(d.id(),name)) continue;
        if (!any(elem,"int uint8_t int8_t char uint16_t int16_t uint32_t int32_t uint64 int64_t uint64_t")) {ok=false;break;}
        if (eq(elem,"int")) elem=lit("int32_t");
        if (stride && !eq(type,elem)) {ok=false;break;}
        type=elem; stride=typeBytes(elem);
        U index=0;
        if (paren) {
          d.space();
          if (d.take('+')) {
            d.space(); U off;
            if (!intToken(d,off)) {ok=false;break;}
            if (word && !byte && stride!=8) {ok=false;break;}
            U div=word && !byte?1:stride;
            if (off%div || off/div>=total/stride) {ok=false;break;}
            index=off/div;
            d.space();
          }
          if (!d.take(')')) {ok=false;break;}
        }
        if (writeOp(d) || increment(line,start) || found>=uses) {ok=false;break;}
        edits[found++]={j,start,d.i,index,{},false};
        k=d.i;
      }
    }
    if (!ok || !stride || found!=uses || total%stride) { a.pos=mark;continue; }
    U start=a.pos;
    a.put(sub(t,0,prefix)); a.put(type); a.put(" "); a.put(backing); a.put("[");
    number(a,total/stride); a.put("] = {");
    if (eq(init,"0")) a.put("0");
    else if (word && stride==8) {a.put(" ");a.put(init);a.put(" ");}
    else if (!word && total<=65536) {
      U pos=0; V bits=0;
      Cursor d{init};
      while (pos<total) {
        U x=0; d.space();
        if (d.at()) {
          if (!intToken(d,x) || x>255) {ok=false;break;}
          d.space(); if (d.at() && !d.take(',')) {ok=false;break;}
        }
        bits|=V(x)<<(8*(pos%stride));
        if (++pos%stride==0) {
          a.put(pos==stride?" ":", ");
          emitInteger(a,bits,stride,type.p[0]!='u'); bits=0;
        }
      }
      d.space();
      if (!ok || d.at()) {a.pos=mark;continue;}
      a.put(" ");
    } else {a.pos=mark;continue;}
    a.put("};");
    if (a.failed) return false;
    rows[i].text=a.since(start);
    start=a.pos;
    a.put("#define "); a.put(name); a.put(" "); a.put(backing);
    rows[macro].text=a.since(start);
    for (U k=0;k<found;) {
      U row=edits[k].line;
      Edit edit(a,rows[row].text);
      while (k<found && edits[k].line==row) {
        Access access=edits[k++];
        edit.skip(access.start,access.end);
        a.put(name); a.put("["); number(a,access.index); a.put("]");
      }
      rows[row].text=edit.finish();
    }
    if (a.failed) return false;
  }
  return true;
}
} // namespace ida_cleanup
