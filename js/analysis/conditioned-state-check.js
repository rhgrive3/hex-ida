// @ts-check
/* Rank hints only. A labeled scalar initialization, an independently matched
 * accessor footprint, and a local conditional use are separate observations.
 * Never infer a type, call target, or field identity from an offset alone. */
import {decodeImmMem,decodeRegUsage,isRet,isCondBranch,isUncondBranch} from './arm64-insn-bits.js';
import {copyFrom,indexedStateFootprint,reg,signed,u} from './indexed-state-footprint.js';

const bl = w => (w>>>26)===0x25;
const blTarget = (w,i) => i+signed(w&0x03ffffff,26);
const imm = w=>((w>>>10)&4095)*(((w>>>22)&1)?4096:1);
const mask = r => 1<<r;
const rd = w => w&31;
const rs = w => reg(w,5);
const movImm = w => u(w,0xff800000,0x52800000)||u(w,0xff800000,0xd2800000)
  ? ((w>>>5)&0xffff)*2**(((w>>>21)&3)*16):null;
const addImm = w=>u(w,0xff800000,0x91000000);
const plainAdd = w=>u(w,0xffe0fc00,0x8b000000);
const isControl = w=>isRet(w)||isUncondBranch(w)||isCondBranch(w);
const equalFootprint=(a,b)=>a.slot===b.slot&&a.stride===b.stride&&a.width===b.width&&a.extension===b.extension;
const isAvailable= w=>u(w,0x7e00001f,0x34000000) || u(w,0x7e00001f,0x36000000);
function branchOffset(w) {
  if((w>>>26)===5)return signed(w&0x03ffffff,26);
  if(u(w,0x7e000000,0x36000000))return signed((w>>>5)&0x3fff,14);
  if(isCondBranch(w))return signed((w>>>5)&0x7ffff,19);
  return null;
}
function hasIncomingBranch(words,lo,hi) {
  return words.some((w,i)=>{
    const delta=branchOffset(w), to=i+(delta??0);
    return delta!=null&&to>=lo&&to<=hi&&(i<lo||i>hi);
  });
}
function reachesWithout(words, goal, avoid) {
  const todo=[0], seen=new Uint8Array(words.length);
  for(let n=0;n<todo.length;n++){
    const i=todo[n];
    if(i<0||i>=words.length||i===avoid||seen[i])continue;
    if(i===goal)return true;
    seen[i]=1;
    const w=words[i],delta=branchOffset(w);
    if(isRet(w))continue;
    if(isUncondBranch(w)&&delta==null)return true; // unknown jump, fail closed
    if(delta!=null)todo.push(i+delta);
    if(!isUncondBranch(w))todo.push(i+1);
  }
  return false;
}

function priorWrite(words,index,r,lo=0) {
  for(let i=index-1;i>=lo;i--){
    if(decodeRegUsage(words[i]).gpWrite&mask(r))return i;
    if(r<19&&decodeRegUsage(words[i]).isCall)return -1;
  }
  return -1;
}
function receiverTag(words,at,r,depth=0){
  if(depth>=3)return null;
  const i=priorWrite(words,at,r,Math.max(0,at-160));
  if(i<0)return null;
  const w=words[i], c=copyFrom(w);
  if(c!=null)return receiverTag(words,i,c,depth+1);
  if(addImm(w)&&rs(w)!==31&&imm(w)>0)return imm(w);
  if(plainAdd(w)){
    for(const source of [rs(w),reg(w,16)]){
      const j=priorWrite(words,i,source,Math.max(0,i-12));
      const value=j>=0?movImm(words[j]):null;
      if(value>0)return value;
    }
  }
  return null;
}
function localArgs(words,site) {
  const x0=priorWrite(words,site,0,Math.max(0,site-5));
  const x1=priorWrite(words,site,1,Math.max(0,site-5));
  if(x0<0||x1<0)return null;
  const recv=copyFrom(words[x0]),index=copyFrom(words[x1]);
  if(recv==null||index==null||recv<19||recv>28||index<19||index>28||recv===index)return null;
  const r=priorWrite(words,x0,recv,Math.max(0,x0-96));
  const load=r>=0?decodeImmMem(words[r]):null;
  if(!load||load.isStore||load.isFloat||load.writeback||load.rn!==31||load.width!==8||load.rt!==recv)return null;
  return {slot:load.disp,index,r,indexCopy:x1};
}
function frameSlotTag(words, a,b){
  if(a.slot!==b.slot||a.index!==b.index)return null;
  const lo=Math.min(a.r,b.r),hi=Math.max(a.r,b.r);
  const indexLo=Math.min(a.indexCopy,b.indexCopy),indexHi=Math.max(a.indexCopy,b.indexCopy);
  let store=-1;
  for(let i=0;i<=Math.max(hi,indexHi);i++){
    const w=words[i], m=decodeImmMem(w);
    const pair=u(w,0x3a000000,0x28000000)&&rs(w)===31;
    if(m?.rn===31&&m.isStore&&m.disp<a.slot+8&&m.disp+m.width>a.slot){
      if(store>=0||i>=lo||m.disp!==a.slot||m.width!==8||m.writeback||m.isFloat)return null;
      store=i;
    }
    if(i>=indexLo&&i<=indexHi&&(decodeRegUsage(w).gpWrite&mask(a.index)))return null;
    if(store>=0&&i>store&&i<=hi){
      if(m?.writeback&&m.rn===31 || u(w,0x3f00001f,0x1100001f))return null;
      if(pair){
        const mode=(w>>>23)&3;
        const bytes=(w&0x04000000)!==0?4<<(w>>>30):4<<(w>>>31);
        const disp=signed((w>>>15)&127,7)*bytes;
        if(mode===1||mode===3||((w&0x00400000)===0&&disp<a.slot+8&&disp+2*bytes>a.slot))return null;
      }
      if(u(w,0x3b200c00,0x38200800)&&rs(w)===31&&(w&0x00400000)===0)return null;
    }
  }
  if(store<0||reachesWithout(words,a.r,store)||reachesWithout(words,b.r,store))return null;
  return receiverTag(words,store,rd(words[store]));
}

function logicalArithmetic(w){
  return u(w,0x1f000000,0x0b000000)||u(w,0x1f000000,0x1b000000)||
    u(w,0x1f800000,0x13000000)||u(w,0x1f800000,0x11000000)||
    u(w,0x1f000000,0x0a000000);
}
// Identify a data argument changed after a keyed lookup. Only local direct
// calls may transfer a literal or a temporary wrapper's stack address.
export function anchoredSetters(words,start) {
  const seeded=words[start];
  if(seeded==null||!addImm(seeded)||rd(seeded)===31)return [];
  const regs=Array(31).fill(null);
  regs[rd(seeded)]='literal';
  let wrapper=null,result=false,resultIndex=-1;
  const out=[];
  for(let i=start+1;i<Math.min(words.length,start+72);i++){
    const w=words[i], use=decodeRegUsage(w);
    if(isRet(w)||isUncondBranch(w))break;
    if(isCondBranch(w)){if(result||wrapper!=null)break;else continue;}
    if(use.isCall){
      if(!bl(w))break;
      let returnValue=null;
      if(regs[2]==='changed' && result && regs[0]!=='literal' && regs[1]!=='literal'){
        const tag=receiverTag(words,i,0);
        if(tag!=null&&!hasIncomingBranch(words,resultIndex+1,i))out.push({callIndex:i,target:blTarget(w,i),tag});
        break;
      }
      if(typeof regs[0]==='number'&&regs[1]==='literal'){wrapper=regs[0];}
      else if(regs[1]==='literal'||(wrapper!=null&&regs[1]===wrapper)){returnValue='lookup';result=true;resultIndex=i;}
      else if(result)break;
      regs.fill(null,0,19);
      regs[0]=returnValue;
      continue;
    }
    const mem=decodeImmMem(w);
    if(wrapper!=null&&mem?.isStore&&mem.rn===31&&mem.disp>=wrapper&&mem.disp<wrapper+24)break;
    const copy=copyFrom(w), r=rd(w);
    const zeroingBinary=rs(w)===reg(w,16)&&(u(w,0x7fe0fc00,0x4a000000)||u(w,0x7fe0fc00,0x4b000000));
    const value = copy!=null ? regs[copy]
      : addImm(w)&&rs(w)===31 ? imm(w)
      : result&&!zeroingBinary&&logicalArithmetic(w)&&regs.some((s,j)=>(s==='lookup'||s==='changed')&&(use.gpRead&mask(j)))
        ? 'changed':null;
    for(let j=0;j<31;j++)if(use.gpWrite&mask(j))regs[j]=null;
    if(r<31&&((use.gpWrite&mask(r))!==0))regs[r]=value;
  }
  return out;
}

// The caller's argument receivers must be tied to one local slot, not just
// matching offsets in the separate accessor bodies.
export function conditionedPair(words,setterIndex,setterFootprint,getAccessor,expectedTag) {
  const writer=localArgs(words,setterIndex);
  if(!writer)return null;
  let links=0;
  for(let i=0;i<words.length-1;i++){
    if(!bl(words[i])||!isAvailable(words[i+1]))continue;
    const cond=words[i+1], tb=u(cond,0x7e000000,0x36000000);
    const target=i+1+signed((cond>>>5)&(tb?0x3fff:0x7ffff),tb?14:19);
    if(target<0||target>=words.length||target===i+2||target===i+1)continue;
    if(links++>=16)return null;
    if(hasIncomingBranch(words,i+1,i+1))continue;
    const to=blTarget(words[i],i);
    const reader=localArgs(words,i);
    if(!reader||frameSlotTag(words,writer,reader)!==expectedTag)continue;
    const reads=getAccessor(to);
    if(reads?.some(a=>!a.write&&a.stride>0&&setterFootprint.some(b=>b.write&&equalFootprint(a,b))))return {readIndex:i,branchIndex:i+1};
  }
  return null;
}

// Enumerate a bounded number of labeled seeds and proven direct callers.
// The byte reader, symbol windows, and direct edges must all describe the
// same immutable analysis snapshot. This never scans across function starts.
export function findConditionedStateChecks({bytes,textVa,program,windowFor,candidates}) {
  if (!(bytes instanceof Uint8Array)||bytes.length>64*1024*1024||typeof textVa!=='bigint'
      ||!program||typeof windowFor!=='function'||!Array.isArray(candidates)) return [];
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const cache=new Map();
  let budget=16384;
  const body=(start,limit)=>{
    if(typeof start!=='bigint'||start<textVa||(start-textVa)%4n!==0n)return null;
    const end=windowFor(start);
    if(typeof end!=='bigint'||end<=start||(end-start)%4n!==0n||end-textVa>BigInt(bytes.length))return null;
    const count=Number((end-start)/4n);
    if(count>limit)return null;
    if(cache.has(start))return cache.get(start);
    if(count>budget)return null;
    budget-=count;
    const words=Array.from({length:count},(_,i)=>view.getUint32(Number(start-textVa)+i*4,true));
    cache.set(start,words);
    return words;
  };
  const address=(start,i)=>start+BigInt(i*4);
  const footprints=new Map();
  const footprint=addr=>{
    if(!footprints.has(addr))footprints.set(addr,indexedStateFootprint(body(addr,64)));
    return footprints.get(addr);
  };
  const addrIndex=(start,site)=>typeof site==='bigint'&&(site-start)%4n===0n?Number((site-start)/4n):-1;
  // Recheck the engine's string reference on the actual file-backed bytes so
  // unrelated nearby loads or stale indexes cannot seed the trace.
  const literalAnchor=(words,start,ref)=>{
    if(typeof ref.addr!=='bigint')return -1;
    const index=addrIndex(start,ref.site);
    if(index<0||index>=words.length)return -1;
    for(const i of [index,index+1]){
      const lo=words[i], hi=words[i-1];
      if(i<=0||i>=words.length||!u(hi,0x9f000000,0x90000000)||!addImm(lo)||rd(hi)!==rs(lo))continue;
      const pages=signed((((hi>>>5)&0x7ffff)<<2)|((hi>>>29)&3),21);
      const page=(address(start,i-1)&~4095n)+BigInt(pages)*4096n;
      if(page+BigInt(imm(lo))===ref.addr)return i;
    }
    return -1;
  };
  const out=[], seen=new Set(), visited=new Set();
  let pairBudget=32;
  for(const seed of candidates.slice(0,12)){
    const refs=(seed.reasons??[]).filter(r=>r.code==='string-ref'&&r.points>=8&&
      /^[A-Za-z][A-Za-z0-9_]{2,100}$/.test(r.detail?.text??'')).slice(0,3);
    if(!refs.length)continue;
    const words=body(seed.addr,8192);
    if(!words)continue;
    for(const {detail} of refs){
      const index=literalAnchor(words,seed.addr,detail);
      if(index<0)continue;
      for(const writer of anchoredSetters(words,index)){
        const target=address(seed.addr,writer.target);
        const written=footprint(target);
        if(!written.some(a=>a.write&&a.stride>0))continue;
        for(const edge of program.callersOf(target,{include:['direct'],limit:32})){
          if(edge.kind!=='direct'||edge.addr===seed.addr||seen.has(edge.addr))continue;
          const owns=body(edge.addr,2048);
          if(!owns)continue;
          const site=addrIndex(edge.addr,edge.site);
          if(site<0||site>=owns.length||!bl(owns[site])||address(edge.addr,blTarget(owns[site],site))!==target)continue;
          const identity=`${edge.addr}:${site}:${writer.tag}`;
          if(visited.has(identity))continue;
          visited.add(identity);
          if(pairBudget--<=0)return out;
          const check=conditionedPair(owns,site,written,i=>footprint(address(edge.addr,i)),writer.tag);
          if(!check)continue;
          seen.add(edge.addr);
          out.push({addr:edge.addr,site:address(edge.addr,check.branchIndex),anchor:seed.addr,
            purposeVerified:false,complete:false});
          if(out.length>=3)return out;
        }
      }
    }
  }
  return out;
}
