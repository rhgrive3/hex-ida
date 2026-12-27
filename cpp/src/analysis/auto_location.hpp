// Included in auto_fusion.cpp. Indices refer to rows of a single synchronous
// call. No VA or signed displacement is rounded through a floating point value.
namespace location {
constexpr unsigned Update=15, Place=28, Fn=5, Site=14;
bool gather(double* p,unsigned n) {
  // One slot per interned (owner, base, displacement) or shape key.
  auto row=[&](unsigned i){ return p+H+Update*i; };
  for (unsigned i=0;i<n;++i) {
    double* r=row(i);
    // Shape rows share the same key slot but carry amount, decrement and
    // increment counts in place of the stack/function/update fields.
    if ((!r[5] && r[1]) || !r[0]) continue;
    if (!index_ok(r[0]-1,n) || (!r[5] && !index_ok(r[2],9))) return false;
    double* slot=row(unsigned(r[0])-1);
    if (slot[9]==0) slot[9]=i+1;
    else if (r[5]) continue;
    r[6]=slot[9];
    if (r[5]) { r[7]=r[1] ? r[1] : r[2]+r[3]; continue; }
    const unsigned bit=1u<<unsigned(r[2]);
    if (!(unsigned(slot[10]) & bit)) { slot[10]+=bit; r[7]=1; }
    if (!r[3]) continue;
    if (slot[11]<4) { ++slot[11]; r[8]=1; }
    if (!(unsigned(slot[12]) & bit)) {
      slot[12]+=bit;
      // C9-007 (tests/wasm-auto-fusion.test.mjs). NaN contributes zero
      // so the next function cannot claim 100 compares from a four-slot cap.
      r[14]=min(4-slot[13],count(r[4],0));
      slot[13]+=r[14];
    }
  }
  return true;
}
bool merge(double* p,unsigned n,unsigned m) {
  // Each offset owns a linked list of different known owners and at most
  // one unknown owner. Ambiguous observations must not join two classes.
  auto row=[&](unsigned i){return p+H+Place*i;};
  auto fn=[&](unsigned j){return p+H+Place*n+Fn*j;};
  for (unsigned i=0;i<n;++i) {
    double* r=row(i);
    if (!index_ok(r[0],n)) return false;
    for (unsigned k=25;k<28;++k) r[8]+=r[k];
    double& head=row(unsigned(r[0]))[12];
    unsigned hit=n,unknown=n;
    for (unsigned j=unsigned(head);j;j=unsigned(row(j-1)[13])) {
      double* a=row(j-1);
      if (r[1] && a[1]==r[1]) { hit=j-1; break; }
      if (!a[1]) unknown=j-1;
    }
    if (hit==n) hit=!r[1] && head && !row(unsigned(head)-1)[13] ? unsigned(head)-1 : unknown;
    if (hit==n) {
      hit=i; r[13]=head; head=i+1;
    } else {
      double* a=row(hit);
      if (!a[1]) a[1]=r[1];
      if (!a[2] || (r[3] && !a[3])) { a[2]=r[2]; a[3]=r[3]; }
      if (!a[4]) a[4]=r[4];
      if (r[5]>a[5]) { a[5]=r[5]; if (r[6]) a[14]=i+1; }
      for (unsigned k=7;k<=10;++k) a[k]+=r[k];
    }
    r[11]=hit;
  }
  for (unsigned i=0;i<m;++i) {
    double* f=fn(i);
    if (!index_ok(f[0],n)) return false;
    const unsigned hit=unsigned(row(unsigned(f[0]))[11]);
    double* a=row(hit);
    f[0]=hit;
    bool found=false;
    for (unsigned j=unsigned(a[15]);j;j=unsigned(fn(j-1)[3])) {
      double* prev=fn(j-1);
      if (prev[1]!=f[1]) continue;
      if (!prev[2] && f[2]) ++a[16];
      prev[2]=max(prev[2],f[2]);
      found=true; break;
    }
    if (!found) {
      f[3]=a[15]; a[15]=i+1; f[4]=1; ++a[17];
      if (f[2]) ++a[16];
    }
  }
  const double total=max(2,p[0]), matches=p[1];
  p[2]=matches>0 && matches<total ? min(10000,max(1,total/matches*0.3)) : 0;
  for (unsigned i=0;i<n;++i) {
    double* r=row(i);
    r[18]=r[7]>0; r[19]=r[8]>0; r[20]=unit(r[9]/2);
    r[21]=unit(r[16]/2); r[22]=r[17]>=2 ? unit(r[17]/3) : 0;
    r[23]=r[2]==4 || r[2]==8 ? 0.8 : 0;
    r[24]=r[4]!=0;
  }
  return true;
}
// REG-AUTO-SITE-KEYS (tests/wasm-auto-fusion.test.mjs). A site outside
// any function must not merge with a function at the same VA. Keep
// full-width identities and return the first row for each key. The spare
// columns form two index arrays, so there is no extra allocation per VA.
bool site_keys(double* p,unsigned n) {
  auto row=[&](unsigned i){return p+H+Site*i;};
  for(unsigned i=0;i<n;++i) {
    for(unsigned j=0;j<6;++j) if(!index_ok(row(i)[j],4294967296.)) return false;
  }
  for(unsigned key=0;key<2;++key) {
    const unsigned first=3*key;
    auto less=[&](unsigned a,unsigned b){
      for(unsigned j=first;j<first+3;++j) {
        if(row(a)[j]!=row(b)[j]) return row(a)[j]<row(b)[j];
      }
      return false;
    };
    bool sorted=true;
    for(unsigned i=0;i<n;++i) {
      row(i)[8]=i;
      if (sorted && i && less(i,i-1)) sorted=false;
    }
    for(unsigned width=1;!sorted && width<n;width*=2) {
      for(unsigned start=0;start<n;start+=2*width) {
        const unsigned mid=start+width<n?start+width:n;
        const unsigned end=mid+width<n?mid+width:n;
        unsigned l=start,r=mid;
        for(unsigned i=start;i<end;++i) {
          const bool right=l==mid || (r<end && less(unsigned(row(r)[8]),unsigned(row(l)[8])));
          row(i)[9]=row(right?r++:l++)[8];
        }
      }
      for(unsigned i=0;i<n;++i) row(i)[8]=row(i)[9];
    }
    unsigned id=0;
    for(unsigned i=0;i<n;++i) {
      const unsigned at=unsigned(row(i)[8]);
      if(!i || less(id,at)) id=at;
      row(at)[6+key]=id;
    }
  }
  p[0]=1;
  return true;
}
bool sites(double* p,unsigned n,unsigned m,bool resolve=false) {
  auto row=[&](unsigned i){return p+H+Site*i;};
  // Rows encode alternating parent-chain IDs. Check at most eight levels
  // in either direction, even when the metadata has a cycle.
  const double* parents=p+H+Site*n;
  auto related=[&](double a,double b){
    for (unsigned k=0;k<8 && a && b && index_ok(a,m+1);++k) {
      // REG-SITE-OWNER-FUSION (wasm-auto-fusion.test.mjs). An owner named
      // Box without a class record has a name match but no type proof.
      const double parent=parents[unsigned(a)-1];
      if (parent==-1) return false;
      if (a==b) return true;
      a=parent;
    }
    return false;
  };
  unsigned count=0;
  for (unsigned i=0;i<n;++i) {
    auto* r=row(i);
    if (!index_ok(r[0],n) || !index_ok(r[1],n)) return false;
    if(resolve) {
      if(!index_ok(r[4],4294967296.) || !index_ok(r[3],m+1)) return false;
      r[4]=r[4]>1?2:r[4];
      if(r[4]!=1) r[3]=0;
    }
    double& id=row(unsigned(r[0]))[5];
    if (!id) {
      id=i+1; r[6]=p[0] && r[3]==p[0];
      r[7]=related(r[3],p[0]) || related(p[0],r[3]);
    }
    auto* a=row(unsigned(id)-1);
    ++a[r[2] ? 8 : 9];
    r[10]=id;
    double& first=row(unsigned(r[1]))[11];
    if (!first) { first=1; r[12]=1; }
  }
  for (unsigned i=0;i<n;++i) {
    const double* r=row(i);
    if (r[10]!=i+1) continue;
    unsigned j=count;
    while (j) {
      const auto* prev=row(unsigned(row(j-1)[13]));
      unsigned k=6;
      while (k<10 && r[k]==prev[k]) ++k;
      if (k==10 || r[k]<prev[k]) break;
      if (j<40) row(j)[13]=row(j-1)[13];
      --j;
    }
    if (j<40) row(j)[13]=i;
    if (count<40) ++count;
  }
  p[0]=count;
  return true;
}
// REG-VERIFY-SITES (tests/wasm-auto-fusion.test.mjs). Only the first
// occurrence of a function needs an owner lookup. Keep address identity
// and load/store counts distinct: a repeated address still counts as a hit.
bool pack_queries(double* p, unsigned n, bool compact=false) {
  double* packed=p+H;
  for (unsigned i=0; i<n; ++i) {
    const double* r=p+H+Site*i;
    if (compact) {
      // Two 16-bit first-occurrence IDs and one store flag. Leave two
      // empty slots for the host's class ID and owner count.
      packed[3*i]=r[6]+65536.*r[7]+4294967296.*r[12];
      packed[3*i+1]=packed[3*i+2]=0;
    } else {
      packed[3*i]=r[6]; packed[3*i+1]=r[7]; packed[3*i+2]=r[12];
    }
  }
  unsigned count=0;
  for (unsigned i=0; i<n; ++i) if (uint16_t(uint64_t(packed[3*i]))==i) packed[3*n+count++]=i;
  p[0]=count;
  return true;
}

bool rank_groups(double* p,unsigned n,unsigned m) {
  if (!sites(p,n,m,true)) return false;
  // Use the two obsolete key columns to link each first-seen address into
  // its group. Reverse insertion preserves encounter order without a JS scan.
  for (unsigned i=0; i<n; ++i) p[H+Site*i]=0;
  for (unsigned i=n; i; --i) {
    double* r=p+H+Site*(i-1);
    if (!r[12]) continue;
    double& head=p[H+Site*(unsigned(r[10])-1)];
    r[1]=head;
    head=i;
  }
  return true;
}

bool site_queries(double* p, unsigned n) {
  const double* input = p + H + (Site-7)*n;
  for (unsigned i=0; i<n; ++i) {
    double* r=p+H+Site*i;
    for (unsigned j=0; j<6; ++j) r[j]=*input++;
    r[12]=*input++;
    if (!index_ok(r[12],2)) return false;
  }
  if (!site_keys(p,n)) return false;
  return pack_queries(p,n);
}

// REG-SITE-SHORTLIST (tests/wasm-auto-fusion.test.mjs). A classless
// query cannot prefer any owner, so only the retained 40 need owner
// metadata. E.g. a shared IMP with two stores still ranks above a
// single-owner IMP with one. Keep the same key and group algorithms.
bool packed_sites(double* p,unsigned n,bool shortlist) {
  const double* in=p+H+(Site-3)*n;
  for (unsigned i=0;i<n;++i,in+=3) {
    uint64_t va[2];
    __builtin_memcpy(va,in,sizeof(va));
    if (!index_ok(in[2],32) || (unsigned(in[2])&4)) return false;
    const unsigned flags=unsigned(in[2]);
    double* r=p+H+Site*i;
    r[0]=flags&3; r[1]=va[0]>>32; r[2]=uint32_t(va[0]);
    r[3]=(flags>>2)&3; r[4]=va[1]>>32; r[5]=uint32_t(va[1]);
    r[12]=flags>>4;
  }
  if (!site_keys(p,n)) return false;
  if (!shortlist) return pack_queries(p,n,true);
  p[0]=0;
  for (unsigned i=0;i<n;++i) {
    double* r=p+H+Site*i;
    r[0]=r[6]; r[1]=r[7]; r[2]=r[12];
    for (unsigned j=3;j<Site;++j) r[j]=0;
  }
  return rank_groups(p,n,0);
}

bool site_groups(double* p, unsigned n, unsigned m, bool compact=false) {
  const double* input=p+H+(Site-(compact?3:5))*n-1;
  p[0]=*input++;
  if (!index_ok(p[0],m+1)) return false;
  for (unsigned i=0; i<n; ++i) {
    double* r=p+H+Site*i;
    if (compact) {
      if (!index_ok(*input,8589934592.)) return false;
      const uint64_t key=uint64_t(*input++);
      r[0]=uint16_t(key); r[1]=uint16_t(key>>16); r[2]=key>>32;
      r[3]=*input++; r[4]=*input++;
    } else {
      for (unsigned j=0; j<5; ++j) r[j]=*input++;
    }
    if (!index_ok(r[0],i+1) || !index_ok(r[1],i+1) || !index_ok(r[2],2)) return false;
    for (unsigned j=5; j<Site; ++j) r[j]=0;
  }
  return rank_groups(p,n,m);
}

// Class ranges and fields are stored once per batch. An explicit non-self
// access is never promoted, even when it uses a known offset variable.
bool lookup(double* p,unsigned n,unsigned m) {
  constexpr unsigned A=8,F=6;
  // Each page continues the same derived-to-base traversal. A negative
  // result marks a superclass cutoff, distinct from a match still pending.
  if (!index_ok(p[0],4294967296.) || !index_ok(p[1],257.)) return false;
  const unsigned depth_before=unsigned(p[1]);
  for (unsigned j=0;j<m;++j) if (p[H+n*A+j*F] && ++p[1]>256) return false;
  for (unsigned i=0;i<n;++i) {
    auto* r=p+H+i*A;
    if (p[0] && (r[4] || r[5])) continue;
    const bool by_var=r[2]!=0;
    r[4]=r[5]=r[6]=r[7]=0;
    if (r[0]<0) continue;
    if (by_var) {
      r[5]=1; r[6]=1; r[7]=r[0]>0;
      continue;
    }
    if ((!r[0] && r[1]!=1 && r[1]!=20 && r[1]!=21) ||
        !(r[3]>=-9007199254740991. && r[3]<=9007199254740991.) ||
        __builtin_floor(r[3])!=r[3]) continue;
    unsigned depth=depth_before;
    for (unsigned j=0;j<m;++j) {
      const auto* f=p+H+n*A+j*F;
      if (f[0]) {
        if (++depth>1 && !(r[3]<f[1])) { r[4]=-1; break; }
        continue;
      }
      const bool exact=f[2] && f[3]==r[3];
      if (!exact && !(f[4] && r[3]>f[3] && r[3]<f[3]+f[5])) continue;
      r[4]=p[0]+j+1; r[6]=exact; r[7]=r[0]>0;
      break;
    }
  }
  return true;
}
bool dispatch(double* p,unsigned bytes,unsigned cmd,unsigned n,unsigned m) {
  if (n>65536 || m>262144) return false;
  if(cmd==19 && !m && bytes==8*(H+n)) {
    for(unsigned i=0;i<n;++i) {
      double& count=p[H+i];
      if(!index_ok(count,4294967296.)) return false;
      count=count>1?2:count;
    }
    return true;
  }
  if (cmd==28 && m<=1 && bytes==8*(H+n*Site)) return packed_sites(p,n,m!=0);
  if (cmd==22 && !m && bytes==8*(H+n*Site)) return site_queries(p,n);
  if ((cmd==23 || cmd==29) && bytes==8*(H+n*Site+m)) return site_groups(p,n,m,cmd==29);
  if(cmd==17 && !m && bytes==8*(H+n*Site)) return site_keys(p,n);
  if (cmd==12 && n<=1024 && m<=65536 && bytes==8*(H+8*n+6*m)) return lookup(p,n,m);
  if (cmd==13 && bytes==8*(H+n)) {
    unsigned kept=0;
    for (unsigned i=0;i<n;++i) {
      const double width=p[H+i];
      if (p[0]<=0 || !__builtin_isfinite(width) || width==p[0] || (p[0]>8 && width==8)) p[H+kept++]=i;
    }
    p[0]=kept;
    return true;
  }
  if (cmd==14 && bytes==8*H) {
    p[0]=p[0]==0 ? 0 : p[0]==1 ? 1 : 2;
    return true;
  }
  // Wire IDs identify exact bigint displacements, including negative ones.
  // The second array carries the cache membership for each ID. Return the
  // first unseen input index for each displacement, preserving request order.
  if (cmd==15 && m<=n && bytes==8*(H+n+m)) {
    unsigned kept=0;
    for (unsigned i=0;i<n;++i) {
      if (!index_ok(p[H+i],m)) return false;
      double& scanned=p[H+n+unsigned(p[H+i])];
      if (scanned) continue;
      scanned=1;
      p[H+kept++]=i;
    }
    p[0]=kept;
    return true;
  }
  // Never trust scratch columns from a caller. In particular all linked-list
  // heads, parent links and bit masks start empty before their first read.
  const unsigned width=cmd==9 ? Update : cmd==10 ? Place : Site;
  const unsigned first=cmd==9 ? 6 : cmd==10 ? 11 : 5;
  if (bytes<8*(H+n*width)) return false;
  const unsigned end=cmd==10 ? 25 : width; // columns 25..27 carry input step counts
  for (unsigned i=0;i<n;++i) __builtin_memset(p+H+i*width+first,0,8*(end-first));
  if (cmd==10 && bytes==8*(H+n*Place+m*Fn)) {
    for (unsigned i=0;i<m;++i) __builtin_memset(p+H+n*Place+i*Fn+3,0,16);
  }
  if (cmd==9 && bytes==8*(H+n*Update)) return gather(p,n);
  if (cmd==10 && n<=8192 && m<=16384 && bytes==8*(H+n*Place+m*Fn)) return merge(p,n,m);
  if ((cmd==11 || cmd==18) && bytes==8*(H+n*Site+m)) return sites(p,n,m,cmd==18);
  return false;
}
}  // namespace location
