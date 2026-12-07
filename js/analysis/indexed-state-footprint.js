// @ts-check
/* Small, bounded ARM64 accessor footprints. An argument-relative location is
 * comparable only inside a receiver context; it is not a global field ID. */
import { decodeImmMem, decodeRegUsage, isCondBranch, isUncondBranch } from './arm64-insn-bits.js';

export const reg = (w, shift) => (w >>> shift) & 31;
export const u = (w, mask, value) => ((w & mask) >>> 0) === value;
export const signed = (x,n) => (x << (32-n)) >> (32-n);
export const copyFrom = w => u(w,0xffe0ffe0,0xaa0003e0) ? reg(w,16) : null;
const cap = 64;
function unsignedImm(w) {
  const imm = (w >>> 10) & 4095;
  return ((w >>> 22)&1) ? imm*4096 : imm;
}
function straightCounterSize(words,i,counter,baseWidth) {
  const inc=words[i+1], cmp=words[i+2], back=words[i+3];
  if (back == null || !u(inc,0xffc00000,0x91000000) || reg(inc,0)!==counter || reg(inc,5)!==counter
      || unsignedImm(inc)!==baseWidth || !u(cmp,0xffc0001f,0xf100001f) || reg(cmp,5)!==counter
      || !u(back,0xff00001f,0x54000001)) return 0;
  const local=i+3+signed((back>>>5)&0x7ffff,19);
  if (local<0 || local>i || i-local>12) return 0;
  const total=unsignedImm(cmp);
  if (total<baseWidth || total>16 || total%baseWidth) return 0;
  for (let j=local;j<i;j++) if (decodeRegUsage(words[j]).gpWrite & (1<<counter)) return 0;
  return total;
}
function accessViaRegister(w) {
  if (!u(w,0x3f200c00,0x38200800) || ((w>>>13)&7)!==3 || ((w>>>12)&1)!==0) return null;
  const access=(w>>>22)&3;
  if (access!==0 && access!==1) return null;
  return { isStore:access===0, rn:reg(w,5), rt:reg(w,0), rm:reg(w,16), width:1<<(w>>>30), disp:0 };
}
export function indexedStateFootprint(words) {
  if (!Array.isArray(words)|| !words.length || words.length>cap) return [];
  const state=Array(31).fill(null);
  state[0]={path:'receiver',stride:0,disp:0};
  state[1]={path:'index'};
  const out=[];
  const gp=Array(31).fill(null), fp=Array(32).fill(null), stack=new Map();
  gp[2]='value-argument';
  const union = (a,b) => a==null?b : b==null||a===b?a : null;
  for(let i=0;i<words.length;i++) {
    const w=words[i];
    const usage=decodeRegUsage(w);
    if (usage.isRet) {
      if (gp[0] && gp[0]!=='value-argument') out.push(gp[0]);
      break;
    }
    if (usage.isCall || isUncondBranch(w)) break;
    if (isCondBranch(w)) {
      // Branches never contribute new origins. Retain only observations before
      // the first branch; counted accesses may prove their local span above.
      break;
    }
    const direct=decodeImmMem(w);
    const offset=direct ? null : accessViaRegister(w);
    const stackPair=u(w,0x3a000000,0x28000000)&&reg(w,5)===31;
    const stackChanges=(direct?.rn===31&&direct.writeback)||u(w,0x3f00001f,0x1100001f)
      ||(stackPair&&(((w>>>23)&3)===1||((w>>>23)&3)===3));
    if(stackChanges||stackPair&&((w>>>22)&1)===0||offset?.isStore&&offset.rn===31){
      stack.clear();
      for(let j=0;j<31;j++)if(state[j]?.path==='stack')state[j]=null;
    }
    const m=direct??offset;
    const base=m && (m.rn===31?{path:'stack',disp:0}:state[m.rn]);
    const counter=offset && state[offset.rm];
    const width=m ? (offset ? (counter?.value===0 ? straightCounterSize(words,i,offset.rm,m.width):0) : m.width) : 0;
    const key=base?.path==='receiver'&&m&&!m.writeback&&width>0&&width<=16
      ? {write:m.isStore,slot:base.disp+m.disp,stride:base.stride,width,extension:base.extension??null}:null;
    let origin, fpDst=false;
    if(m&&!m.writeback) {
      const rt=m.rt??reg(w,0);
      if(m.isStore) {
        const value=(m.isFloat?fp:gp)[rt];
        if(key && value==='value-argument') out.push(key);
        if(base?.path==='stack'&&!offset)for(let byte=0;byte<m.width;byte++)stack.set(base.disp+m.disp+byte,value??null);
      } else {
        fpDst=!!m.isFloat;
        if(key?.stride>0) origin=key;
        else if(base?.path==='stack'&&(!offset||counter?.value===0)){
          const n=offset?m.width:width;
          const first=stack.get(base.disp+m.disp);
          if(first!=null&&Array.from({length:n},(_,j)=>stack.get(base.disp+m.disp+j)).every(v=>v===first))origin=first;
        }
      }
    }
    const next=state.slice();
    const dst=reg(w,0),rn=reg(w,5),rm=reg(w,16),copy=copyFrom(w);
    if(!m) {
      if(copy!=null)origin=gp[copy];
      else if(u(w,0x7fe0fc00,0x4a000000) && rn!==rm)origin=union(gp[rn],gp[rm]);
      else if(u(w,0xfffffc00,0x1e260000)||u(w,0xfffffc00,0x9e660000))origin=fp[rn];
      // Common vector move/widen/permute and EOR families. Track possible
      // dependence of the register, not the value of any particular lane.
      else if(u(w,0x9f80fc00,0x0f00a400)) {fpDst=true;origin=fp[rn];}
      else if(u(w,0xbfe0fc00,0x2e201c00)&&rn!==rm){fpDst=true;origin=union(fp[rn],fp[rm]);}
      else if(u(w,0xbf20dc00,0x0e001800)){fpDst=true;origin=union(fp[rn],fp[rm]);}
      else if(((w>>>25)&7)===7){fp.fill(null);}
    }
    for (let j=0;j<31;j++) if (usage.gpWrite&(1<<j)) {next[j]=null;gp[j]=null;}
    for (let j=0;j<32;j++) if (usage.fpWrite&(1<<j)) fp[j]=null;
    if(fpDst)fp[dst]=origin??null;
    else if(dst<31&&origin!==undefined)gp[dst]=origin??null;
    else if(!m&&dst<31&&usage.gpWrite===0&&usage.gpRead===0&&!isCondBranch(w)&&!u(w,0x1f00001f,0x1100001f))gp[dst]=null;
    if(dst<31){
      if(copy!=null) next[dst]=state[copy];
      else if(u(w,0xffc00000,0x91000000)&&(state[rn]?.path==='receiver'||state[rn]?.path==='stack'||rn===31)){
        const base=rn===31?{path:'stack',disp:0}:state[rn];
        next[dst]={...base,disp:base.disp+unsignedImm(w)};
      } else if(u(w,0xff200000,0x8b200000)&&state[rn]?.path==='receiver'&&state[rn].stride===0&&state[rm]?.path==='index'){
        const ext=(w>>>13)&7, shift=(w>>>10)&7;
        if((ext===2||ext===6)&&shift<=4)next[dst]={...state[rn],stride:1<<shift,extension:ext};
      } else if(u(w,0xff800000,0xd2800000)||u(w,0xff800000,0x52800000)){
        next[dst]={value:((w>>>5)&0xffff)*2**(((w>>>21)&3)*16)};
      }
    }
    for(let j=0;j<31;j++) state[j]=next[j];
  }
  return out;
}
