// @ts-check
// In-memory and demand-paged Mach-O readers for automatic analysis. The parser
// requests file pages and dictionary membership. All list cursors, pointer
// formats, selector decisions, quotas and admission flags live in WASM.
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { address, sortObjects } from './auto-structure-wasm.js';

const PAGE=16384, SLOTS=32, HEADER=96;
const SYMBOL=1, CLASS=2, SUPER=4, METHOD=8, IMP=16, IVAR=32, SELECT=64;
const sectionTypes=['','__objc_classlist','__objc_catlist','__objc_classrefs','__text'];
const vaOf=value=>address(value,true);
const quota=(value,fallback)=>Number.isInteger(value) && value>0 ? Math.min(value,0xffffffff) : fallback;

function wireSections(input,len) {
  const rows=[];
  for (const s of input) {
    if (!s) continue;
    const va=vaOf(s.address ?? s.vaddr ?? s.addr ?? s.vmAddr ?? s.va);
    const off=Number(s.fileOffset ?? s.offset ?? s.fileOff ?? s.foff);
    const size=Number(s.size ?? s.byteLength ?? s.fileSize ?? 0);
    const file=Number(s.fileSize ?? size);
    if (va==null || !Number.isSafeInteger(off) || off<0 || !Number.isSafeInteger(size) || size<=0) continue;
    const count=Math.min(Number.isFinite(file)?file:size,len-off);
    if (count<=0) continue;
    const type=sectionTypes.indexOf(s.name || s.sectname);
    const segment=s.segment || s.segname;
    rows.push({va,off,size,count,type:type===4 && segment!=='__TEXT' && segment!=='__TEXT_EXEC' ? 0 : type});
  }
  return sortObjects(rows);
}

/** @returns {Generator<Promise<Uint8Array>, any, Uint8Array>} */
function* parseObjc(o,reader) {
  const image=o.image;
  const start=performance.now(); // clock-ok: report ObjC parsing duration only
  const raw=o.bytes instanceof Uint8Array ? o.bytes : image?.bytes;
  const bytes=raw instanceof Uint8Array ? new Uint8Array(raw.buffer,raw.byteOffset,raw.byteLength) : new Uint8Array();
  const length=reader ? reader.size : bytes.length;
  const sections=wireSections(image?.sections ?? o.sections ?? [],length);
  const header=reader ? 128 : HEADER, op=reader ? 3 : 0;
  const n=sections.length;
  const words=new Uint32Array(header+(reader?10:8)*n), va=new BigUint64Array(words.buffer);
  va[0]=vaOf(o.imageBase ?? image?.imageBase) ?? 0n;
  va[1]=vaOf(o.textLo) ?? 0n;
  va[2]=vaOf(o.textHi) ?? 0n;
  if (reader) words[62]=Math.floor(length/2**32);
  words.set([length,o.pointerFormat ?? 0xffffffff,+(o.stripPac!==false),o.ptrSize===4?4:8,
    quota(o.maxClasses,50000),quota(o.maxTotalMethods,500000),quota(o.maxTotalIvars,250000),
    quota(o.maxTotalListEntries,1000000)],6);
  for (let i=0;i<n;++i) {
    const s=sections[i], p=header+i*8;
    if (reader) words.set([Math.floor(s.off/2**32),Math.floor(s.count/2**32)],header+8*n+2*i);
    va[p/2]=s.va;
    va[p/2+1]=BigInt(s.size);
    words.set([s.off,s.count,s.type,0],p+4);
  }

  const classes=new Map(),methodsByIMP=new Map(),classSymbols=new Map(),ivarSymbols=new Map();
  const seen=new Map();
  const size=words.byteLength+PAGE*SLOTS;
  let owner, categoryName, members, started=false, stats;
  // REG-OBJC-RANGE. A parser slot miss often requests an immutable page
  // just evicted by the native round-robin cache. Keep at most 8 MiB of
  // owned pages for this parse. A cache hit needs no reader callback and
  // can stay in the same scratch lease. Never retain a view into Wasm.
  const recent=reader ? new Map() : null, slots=[];
  const pageLimit=reader ? Math.min(512,Math.floor(reader.maxCachedBytes/PAGE)) : 0;
  // The arena belongs to a single synchronous step. Snapshot the parser
  // header at a miss and release scratch before consulting the file reader.
  while (true) {
    const result=requireAutoBatch('auto_objc','hex_auto_objc',size,(parse,buffer,ptr)=>{
      const data=new Uint32Array(buffer,ptr,words.length), values=new BigUint64Array(buffer,ptr,words.length/2);
      const pages=new Uint8Array(buffer,ptr+words.byteLength,PAGE*SLOTS);
      const string=i=>{
        if (!data[i+1]) return null;
        if (!reader) return String.fromCharCode(...bytes.subarray(data[i],data[i]+data[i+1]));
        let offset=data[i]+data[46+(i-40)/2]*2**32, left=data[i+1], value='';
        while (left) {
          const id=Math.floor(offset/PAGE);
          let slot=0;
          while (slot<SLOTS && data[64+slot]+data[96+slot]*2**32!==id) ++slot;
          if (slot===SLOTS) throw new Error('missing Objective-C string page');
          const start=slot*PAGE+offset%PAGE, count=Math.min(left,PAGE-offset%PAGE);
          value+=String.fromCharCode(...pages.subarray(start,start+count));
          left-=count;
          offset+=count;
        }
        return value;
      };
      data.set(words);
      for (let i=0; i<slots.length; ++i) if (slots[i]) pages.set(slots[i],i*PAGE);
      let step=parse(ptr,size,n,started ? op+1 : op,0);
      while (step) {
        if (step===1) {
          const offset=PAGE*(data[36]+(reader ? data[49]*2**32 : 0));
          if (offset>=length || data[37]>=SLOTS) return null;
          if (reader) {
            const hit=recent.get(offset);
            if (!hit) {
              words.set(data.subarray(0,header));
              return {offset,slot:data[37]};
            }
            slots[data[37]]=hit;
            pages.set(hit,data[37]*PAGE);
          } else pages.set(bytes.subarray(offset,offset+PAGE),data[37]*PAGE);
        } else if (step===2) {
          const kind=data[34], addr=values[13], name=string(40);
          let known;
          if (kind<=3) {
            const rec=classes.get(name);
            known=+classSymbols.has(addr)*SYMBOL | +!!rec*CLASS | +!!rec?.superClass*SUPER;
          } else if (kind===5) known=+ivarSymbols.has(addr)*IVAR;
          else known=+members.has(addr)*METHOD | +methodsByIMP.has(addr)*IMP;
          if (parse(ptr,size,n,op+2,known)!==3) return null;
          const action=data[35];
          if (action&SYMBOL) classSymbols.set(addr,'_OBJC_CLASS_$_'+name);
          if (action&CLASS) {
            classes.set(name,{className:name,superClass:null,methods:[],classMethods:[]});
            seen.set(name,new Set());
          }
          if (action&SELECT) {
            owner=classes.get(name);
            categoryName=string(44);
            members=seen.get(name);
          }
          if (action&SUPER) owner.superClass=string(42);
          if (action&IVAR) ivarSymbols.set(addr,'_OBJC_IVAR_$_'+owner.className+'.'+name);
          if (action&METHOD) {
            members.add(addr);
            (kind===6 ? owner.classMethods : owner.methods).push({imp:addr,selector:name});
          }
          if (action&IMP) methodsByIMP.set(addr,{imp:addr,className:owner.className,selector:name,
            classMethod:kind===6,...(categoryName ? {categoryName} : {})});
        } else return null;
        step=parse(ptr,size,n,op+1,0);
      }
      return {stats:[data[14]+data[50]*2**32,data[15]+data[51]*2**32,data[16]]};
    });
    if (result.stats) { stats=result.stats; break; }
    started=true;
    const chunk=yield reader.read(result.offset,Math.min(PAGE,length-result.offset),
      {signal:o.signal,budget:o.budget});
    const owned=new Uint8Array(chunk);
    slots[result.slot]=owned;
    if (pageLimit>0) {
      if (recent.size>=pageLimit) recent.delete(recent.keys().next().value);
      recent.set(result.offset,owned);
    }
  }
  return {classes:[...classes.values()],methodsByIMP,classSymbols,ivarSymbols,
    completeness:stats[2]?'partial':'complete',truncated:!!stats[2],
    stats:{classListCount:stats[0],catListCount:stats[1],classesRecovered:classes.size,
      methodsRecovered:methodsByIMP.size,elapsedMs:Number((performance.now()-start).toFixed(2))}}; // clock-ok: telemetry only, after parsing
}


export function autoObjc(o) {
  const step=parseObjc(o,null).next();
  if (!step.done) throw new Error('unexpected asynchronous in-memory ObjC read');
  return step.value;
}

export async function autoObjcReader(o,reader) {
  const parser=parseObjc(o,reader);
  let step=parser.next();
  while (!step.done) step=parser.next(await step.value);
  return step.value;
}
