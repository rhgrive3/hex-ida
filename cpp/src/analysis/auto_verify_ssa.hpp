#pragma once
#include "analysis/auto_verify.hpp"

namespace hex::verify {
// Native SSA defines identity for both the address and the contents of a
// location. A textual register match across a clobber is insufficient.
struct Location {
  uint32_t root, base, flags;
  uint64_t offset;
  bool matches(const Location& b) const {
    return root != none && root == b.root && offset == b.offset;
  }
};
struct Proof {
  Scan& s;
  const SsaFunction& f;
  uint32_t fuel = 0;
  uint32_t row(const IrInst& x) const {
    const auto delta = x.pc - s.pc;
    return delta < 4ull * s.n ? static_cast<uint32_t>(delta / 4) : none;
  }
  uint32_t strip(uint32_t v) const {
    for (unsigned d=0; d<64 && v<f.num_insts && f.insts[v].op==OP_COPY; ++d) v=f.insts[v].src0;
    return v;
  }
  bool known(uint32_t v, uint64_t& value, unsigned depth=0) {
    if (depth>32 || !fuel || v>=f.num_insts) return false;
    --fuel;
    const auto& x=f.insts[v];
    uint64_t b=0;
    switch(x.op) {
      case OP_CONST: value=x.imm; break;
      case OP_ZEXT: case OP_COPY:
        if (!known(x.src0,value,depth+1)) return false;
        break;
      case OP_AND: case OP_OR: case OP_XOR: case OP_ADD: case OP_SUB:
        if (!known(x.src0,value,depth+1) || !known(x.src1,b,depth+1)) return false;
        if (x.op==OP_AND) value&=b;
        else if (x.op==OP_OR) value|=b;
        else if (x.op==OP_XOR) value^=b;
        else if (x.op==OP_ADD) value+=b;
        else value-=b;
        break;
      case OP_PHI:
        if (!x.phi_cnt) return false;
        for (uint32_t i=0;i<x.phi_cnt;++i) {
          if (!known(f.phi_args[x.phi_off+i].val,b,depth+1) || (i && b!=value)) return false;
          value=b;
        }
        break;
      default: return false;
    }
    if (x.width && x.width<64) value&=(1ull<<x.width)-1;
    return true;
  }
  Location location(uint32_t v, uint32_t base) const {
    uint64_t off=0;
    for (unsigned d=0; d<64 && v<f.num_insts; ++d) {
      const auto& x=f.insts[v];
      if (x.width!=64) break;
      if (x.op==OP_COPY) { v=x.src0; continue; }
      if ((x.op==OP_ADD || x.op==OP_SUB) && x.src1<f.num_insts && f.insts[x.src1].op==OP_CONST) {
        uint64_t delta=f.insts[x.src1].imm;
        off+=x.op==OP_ADD ? delta : 0ull-delta;
        v=x.src0;
        continue;
      }
      if (x.op==OP_ADDR_GLOBAL) return {none-1,none,Global,off+x.imm};
      if (x.op==OP_PARAM && x.slot<32) {
        uint32_t slot=static_cast<uint32_t>(x.slot);
        return {v,slot,slot==0 ? IsSelf : slot==sp ? IsStack : 0u,off};
      }
      if (x.op==OP_MEM_LOAD || x.op==OP_CALL || x.op==OP_ICALL || x.op==OP_CALLEE_SAVED) return {v,base,0,off};
      break;
    }
    return {none,base,Unkeyed,0};
  }
  static void project(Update& u, const Location& loc) {
    u.root=loc.root;
    u.base=loc.base;
    u.offset=static_cast<int64_t>(loc.offset);
    u.flags|=loc.flags;
  }
  Step origin(uint32_t v, uint32_t i, uint32_t side, uint32_t regno) {
    uint64_t val=0;
    v=strip(v);
    if (known(v,val)) return {val,i,side,none,Immediate};
    if (v<f.num_insts) {
      const auto& x=f.insts[v];
      if (x.op==OP_PARAM && (reg_slot_is_gp(x.slot) || reg_slot_is_vec(x.slot))) {
        const auto key=reg_slot_is_vec(x.slot) ? x.slot-kSlotV0+fp : x.slot;
        return {0,i,side,key,Argument};
      }
      if (x.op==OP_MEM_LOAD && row(x)!=none) {
        auto& r=s.rows[row(x)];
        return {row(x),i,side,regno,r.has(Stack) ? StackValue : Field};
      }
      if (x.op==OP_CALL || x.op==OP_ICALL) return {row(x),i,side,regno,Result};
    }
    return {0,i,side,regno,Computed};
  }
  bool incoming(uint32_t root) const {
    return root<f.num_insts && f.insts[root].op==OP_PARAM && f.insts[root].slot<8;
  }
  // A store to a disjoint range of the *same* proven object cannot
  // invalidate the load. Unknown writes, calls and token merges can.
  bool unchanged(const IrInst& load, const IrInst& store, const Location& loc) const {
    uint32_t token=store.mem_token;
    for (unsigned i=0;i<64 && token<f.num_insts;++i) {
      if (token==load.mem_token) return true;
      const auto& x=f.insts[token];
      if (x.op!=OP_MEM_STORE || !x.mem_bytes) return false;
      const Location other=location(x.src0,none);
      // REG-VERIFY-SHRINK-WRAP (tests/wasm-auto-verify.test.mjs).
      // LDR w8,[x0,#432] / STP x20,x19,[sp,#-32]! / STR w8,[x0,#416]: slots
      // below the entry SP did not exist when the caller formed x0.
      if ((other.flags&IsStack) && static_cast<int64_t>(other.offset)<0 &&
          other.offset+x.mem_bytes-1>=other.offset && incoming(loc.root)) {
        token=x.mem_token;
        continue;
      }
      if (loc.root!=other.root || other.offset-loc.offset<load.mem_bytes ||
          loc.offset-other.offset<x.mem_bytes) return false;
      token=x.mem_token;
    }
    return false;
  }
  struct Path {
    uint32_t load=none, count=0;
    Step steps[48];
  };
  // Depth and node budgets are independent. In particular a PHI with many
  // shared predecessors cannot expand into an unbounded recursive search.
  bool trace(uint32_t v, const IrInst& store, const Location& loc, Path& path, unsigned depth=0) {
    if (!fuel || depth>=64 || v>=f.num_insts) return false;
    --fuel;
    const auto& x=f.insts[v];
    const uint32_t i=row(x);
    if (x.op==OP_MEM_LOAD) {
      if (i==none || !s.rows[i].has(Load) || s.rows[i].has(Indexed|Pair)) return false;
      const auto source=location(x.src0,s.rows[i].base);
      if (source.root==none || (loc.root!=none && (x.mem_bytes!=store.mem_bytes || !source.matches(loc))) ||
          !unchanged(x,store,source) || !f.dominates(x.block,store.block)) return false;
      path.load=v;
      return true;
    }
    if (x.op==OP_PHI) {
      const uint32_t start=path.count;
      uint32_t load=none, best=start;
      // Preserve the longest proven transform when the other edge is a
      // no-op (e.g. a conditional increment).
      Step* saved=nullptr;
      for (uint32_t j=0;j<x.phi_cnt;++j) {
        path.count=best;
        if (!trace(f.phi_args[x.phi_off+j].val,store,loc,path,depth+1) ||
            (load!=none && path.load!=load)) return false;
        load=path.load;
        if (path.count-best>best-start) {
          saved=path.steps+best;
          const auto len=path.count-best;
          for (uint32_t k=0;k<len;++k) path.steps[start+k]=saved[k];
          best=start+len;
        }
      }
      path.count=best;
      return load!=none;
    }
    if (x.op==OP_COPY || x.op==OP_SEXT || x.op==OP_ZEXT)
      return trace(x.src0,store,loc,path,depth+1);
    if (i==none || x.op==OP_CONST || x.op==OP_PARAM || x.op==OP_CALL || x.op==OP_ICALL ||
        x.op==OP_CALL_CLOBBER || x.op==OP_MEM_STORE || x.op==OP_FLAG_SUB || x.op==OP_FLAG_ADD)
      return false;
    const auto& r=s.rows[i];
    if (!r.op || r.has(Unknown|Call|Branch)) return false;
    const uint32_t children[]={x.op==OP_SELECT ? x.src1 : x.src0, x.op==OP_SELECT ? x.src2 : x.src1,
                               x.op==OP_SELECT ? none : x.src2};
    const auto start=path.count;
    const bool record=!is_copy(r.op) && (!start || path.steps[start-1].row!=i);
    if (record && start>=48) return false;
    for (uint32_t side=0;side<3;++side) {
      if (children[side]==none) continue;
      path.count=start;
      if (record) path.steps[path.count++]={0,i,side,none,NoOrigin};
      if (!trace(children[side],store,loc,path,depth+1)) continue;
      if (record) path.steps[start]=origin(children[side==0 ? 1 : 0],i,side,side==0 ? r.b : r.a);
      return true;
    }
    path.count=start;
    return false;
  }
  void store(const IrInst& x, uint32_t i) {
    const auto& r=s.rows[i];
    if (r.has(Pair|Indexed) || !r.has(Store)) return;
    const auto loc=location(x.src0,r.base);
    if (loc.root==none || loc.flags&IsStack || r.has(Stack)) return;
    Path path{};
    fuel=2048;
    if (trace(x.src1,x,loc,path)) {
      const auto& src=f.insts[path.load];
      auto* u=s.add(i,Rmw,path.count ? 100 : 85);
      if (!u) return;
      project(*u,loc);
      u->load=row(src); u->from=loc.base; u->from_offset=u->offset;
      for (uint32_t j=0;j<path.count;++j) s.append(*u,path.steps[j]);
      return;
    }
    // A transfer may also carry a transformation. It must have an
    // independent, still-live load source, never a failed same-slot proof.
    path.count=0; path.load=none; fuel=2048;
    if (trace(x.src1,x,{none,none,0,0},path)) {
      const auto& src=f.insts[path.load];
      const auto j=row(src);
      const auto from=location(src.src0,s.rows[j].base);
      if (from.matches(loc) || (from.flags&IsStack)) return;
      if (auto* u=s.add(i,Transfer,85)) {
        project(*u,loc);
        u->load=j; u->from=from.base; u->from_offset=static_cast<int64_t>(from.offset); u->origin=Field;
        while (path.count) s.append(*u,path.steps[--path.count]);
      }
      return;
    }
    const uint32_t v=strip(x.src1);
    if (v>=f.num_insts) return;
    const auto& y=f.insts[v];
    if (y.op==OP_MEM_LOAD || y.op==OP_CALL_CLOBBER) return;
    fuel=256;
    auto source=origin(v,i,0,r.a);
    if (source.origin==Computed) {
      if (row(y)==none || !s.rows[row(y)].op || row(y)>=i) return;
      // A write fed by a killed memory version must not reappear as a
      // computed update when no valid transfer could be proven.
      if (y.mem_token!=none || (x.mem_token<f.num_insts &&
          (f.insts[x.mem_token].op==OP_CALL || f.insts[x.mem_token].op==OP_ICALL))) return;
    }
    if (auto* u=s.add(i,Write,85)) {
      project(*u,loc);
      u->origin=source.origin;
      u->reg=source.other;
      u->from_offset=static_cast<int64_t>(source.value);
    }
  }
  void compare(const IrInst& x, Row& r) {
    if ((!r.has(Threshold) && r.op!=Subs) || r.has(Shifted|UsesFlags) || x.op!=OP_FLAG_SUB) return;
    uint64_t a=0,b=0;
    fuel=256;
    const bool ka=known(x.src0,a), kb=known(x.src1,b);
    if (ka==kb || !fuel) return;
    const auto regno=ka ? r.b : r.a;
    if (regno>=zr) return;
    r.flags|=HasCompare;
    if (!r.has(Imm)) r.flags|=Propagated;
    r.cmp_reg=regno;
    r.threshold=(ka ? a : b) & (r.bits==32 ? UINT32_MAX : UINT64_MAX);
  }
  void run() {
    for (uint32_t id=0;id<f.num_insts;++id) {
      const auto& x=f.insts[id];
      const auto i=row(x);
      if (i==none) continue;
      if (x.op==OP_MEM_STORE || x.op==OP_ATOMIC_STORE) store(x,i);
      else if (x.op==OP_FLAG_SUB) compare(x,s.rows[i]);
    }
    bool seen[ssa_limit]{};
    for (uint32_t b=0;b<f.num_blocks;++b) {
      auto& term=f.terms[b];
      if (term.op!=TERM_RET) continue;
      const auto v=strip(term.val);
      if (v>=f.num_insts || f.insts[v].op!=OP_MEM_LOAD) continue;
      const auto& x=f.insts[v];
      const auto i=row(x);
      if (i==none || seen[i] || s.rows[i].has(Pair|Stack|Indexed)) continue;
      auto loc=location(x.src0,s.rows[i].base);
      if (loc.root==none || loc.flags&(IsStack|Global)) continue;
      seen[i]=true;
      if (auto* u=s.add(i,Read,60)) { project(*u,loc); u->load=i; }
    }
  }
};
} // namespace hex::verify
