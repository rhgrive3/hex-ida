// @ts-check
// In-memory and demand-paged Mach-O readers for automatic analysis. The parser
// requests file pages and dictionary membership. All list cursors, pointer
// formats, selector decisions, quotas and admission flags live in WASM.
import { requireAutoBatch } from '../core/wasm-auto-batch.js';
import { address, sortObjects } from './auto-structure-wasm.js';

// Ops 6..8 use wide file offsets, 32 logical page IDs and 32 physical
// slot numbers. 448 pages leave 1 MiB of the 8 MiB arena for metadata.
const PAGE=16384, SLOTS=32, HEADER=128+SLOTS, MAX_PAGES=448;
const INIT=6, NEXT=7, ACCEPT=8;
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
  const n=sections.length;
  const words=new Uint32Array(HEADER+10*n), va=new BigUint64Array(words.buffer);
  va[0]=vaOf(o.imageBase ?? image?.imageBase) ?? 0n;
  va[1]=vaOf(o.textLo) ?? 0n;
  va[2]=vaOf(o.textHi) ?? 0n;
  words[62]=Math.floor(length/2**32);
  words.set([length,o.pointerFormat ?? 0xffffffff,+(o.stripPac!==false),o.ptrSize===4?4:8,
    quota(o.maxClasses,50000),quota(o.maxTotalMethods,500000),quota(o.maxTotalIvars,250000),
    quota(o.maxTotalListEntries,1000000)],6);
  for (let i=0;i<n;++i) {
    const s=sections[i], p=HEADER+i*8;
    words.set([Math.floor(s.off/2**32),Math.floor(s.count/2**32)],HEADER+8*n+2*i);
    va[p/2]=s.va;
    va[p/2+1]=BigInt(s.size);
    words.set([s.off,s.count,s.type,0],p+4);
  }

  const classes=new Map(),methodsByIMP=new Map(),classSymbols=new Map(),ivarSymbols=new Map();
  const seen=new Map();
  let owner, categoryName, members, started=false, stats;
  // REG-OBJC-RANGE. A parser slot miss often requests an immutable page
  // just evicted by the native round-robin cache. Keep at most 8 MiB of
  // owned pages for this parse. A cache hit needs no reader callback and
  // can stay in the same scratch lease. Never retain a view into Wasm.
  const recent=reader ? new Map() : null, slots=[];
  const pageLimit=reader ? Math.min(512,Math.floor(reader.maxCachedBytes/PAGE)) : 0;
  // REG-OBJC-RESIDENT (objc-method-resolver.test.mjs). Replaying all
  // 32 slots after every read copied 941 pages for 41 distinct pages.
  // Keep owned bytes across I/O and stage only pages touched this lease.
  while (true) {
    const capacity=Math.min(MAX_PAGES,reader ? recent.size+SLOTS : Math.max(SLOTS,Math.ceil(length/PAGE)));
    const size=words.byteLength+PAGE*capacity;
    const result=requireAutoBatch('auto_objc','hex_auto_objc',size,(parse,buffer,ptr)=>{
      const data=new Uint32Array(buffer,ptr,words.length), values=new BigUint64Array(buffer,ptr,words.length/2);
      const pages=new Uint8Array(buffer,ptr+words.byteLength,PAGE*capacity);
      const aliases=data.subarray(128,HEADER), staged=new Map();
      const string=i=>{
        if (!data[i+1]) return null;
        let offset=data[i]+data[46+(i-40)/2]*2**32, left=data[i+1], value='';
        if (!reader) return String.fromCharCode(...bytes.subarray(offset,offset+left));
        while (left) {
          const slot=staged.get(offset-offset%PAGE);
          if (slot===undefined) throw new Error('missing Objective-C string page');
          const start=slot*PAGE+offset%PAGE, count=Math.min(left,PAGE-offset%PAGE);
          value+=String.fromCharCode(...pages.subarray(start,start+count));
          left-=count;
          offset+=count;
        }
        return value;
      };
      data.set(words);
      aliases.fill(0xffffffff);
      let step=parse(ptr,size,n,started ? NEXT : INIT,0);
      while (step) {
        if (step===1) {
          const offset=PAGE*(data[36]+data[49]*2**32), logical=data[37];
          if (offset>=length || logical>=SLOTS) return null;
          let slot=staged.get(offset);
          if (reader) {
            const hit=slots[logical]?.offset===offset ? slots[logical] : recent.get(offset);
            if (!hit) {
              words.set(data.subarray(0,128));
              return {offset,slot:logical};
            }
            slots[logical]=hit;
          }
          if (slot===undefined) {
            slot=staged.size;
            if (slot===capacity) {
              const victim=staged.keys().next().value;
              slot=staged.get(victim);
              staged.delete(victim);
              const old=aliases.indexOf(slot);
              if (old>=0) aliases[old]=0xffffffff;
            }
            pages.set(reader ? slots[logical].bytes : bytes.subarray(offset,offset+PAGE),slot*PAGE);
            staged.set(offset,slot);
          }
          aliases[logical]=slot;
        } else if (step===2) {
          const kind=data[34], addr=values[13], name=string(40);
          let known;
          if (kind<=3) {
            const rec=classes.get(name);
            known=+classSymbols.has(addr)*SYMBOL | +!!rec*CLASS | +!!rec?.superClass*SUPER;
          } else if (kind===5) known=+ivarSymbols.has(addr)*IVAR;
          else known=+members.has(addr)*METHOD | +methodsByIMP.has(addr)*IMP;
          if (parse(ptr,size,n,ACCEPT,known)!==3) return null;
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
        step=parse(ptr,size,n,NEXT,0);
      }
      return {stats:[data[14]+data[50]*2**32,data[15]+data[51]*2**32,data[16]]};
    });
    if (result.stats) { stats=result.stats; break; }
    started=true;
    const chunk=yield reader.read(result.offset,Math.min(PAGE,length-result.offset),
      {signal:o.signal,budget:o.budget});
    const owned={offset:result.offset,bytes:new Uint8Array(chunk)};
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
