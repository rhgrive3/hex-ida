// @ts-check
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { evidence } from '../evidence.js';
import { stripHeavyIrRefs } from '../dataflow.js';

const H=52, UPDATE=15, PLACE=28, FN=5, SITE=14;
const shapeCodes=new Set(['loc-damage-source','loc-resource-drain','loc-self-resource']);
function ids() {
  const map=new Map();
  return key=>{
    if (!map.has(key)) map.set(key,map.size);
    return map.get(key);
  };
}
function blank(key,identity,base,offset,size) {
  return {key,kind:'location',identity,base,offset,size,className:null,
    functions:[],updates:[],compares:[],goalStringRefs:0,evidence:[],verifications:[],
    sites:[],siteCount:0,fusion:null};
}
function gather(send, models, shapes) {
  const keys=ids(), functions=ids(), rows=[];
  for (const {model,cand,ownerClass} of models) {
    if (model._precomputedEngine!=='wasm-arm64') autoWasmRequired('auto_location','model');
    for (const u of model._autoVisible) {
      const loc=u.location;
      const identity=loc.identity!=null ? String(loc.identity) : ownerClass || null;
      const key=(identity==null?'':identity+':')+loc.base+'@'+loc.disp;
      rows.push({u,key,identity,ownerClass,cand,compares:model._autoScoped});
    }
  }
  for (const sh of shapes) {
    const identity=sh.identityKnown && sh.identity!=null ? String(sh.identity) : null;
    rows.push({sh,identity,key:'shape@'+(identity==null?'':identity+'@')+sh.offset});
  }
  const d=new Float64Array(H+UPDATE*rows.length);
  for (const [i,{key,u,cand,compares,sh}] of rows.entries()) {
    if (sh) {
      d.set([keys(key)+1,sh.usedAsAmount||0,sh.decreases||0,sh.increases||0,0,1],H+UPDATE*i);
      continue;
    }
    d.set([u && u.location.key==null ? 0 : keys(key)+1, +!!u?.location.stack,
      cand ? functions(cand.addr)+1 : 0, +(u?.kind==='read-modify-write'),compares?.length||0,+!!sh],H+UPDATE*i);
  }
  send(d,9,rows.length);
  const places=[], result=[];
  for (const [i,{key,u,identity,cand,ownerClass,compares,sh}] of rows.entries()) {
    const start=H+UPDATE*i, id=d[start+6]-1;
    if (id<0) continue;
    if (sh) {
      const e=blank(key,identity,null,BigInt(sh.offset),sh.size||4);
      const shapeSites=(sh.sites||[]).map(s=>s.addr);
      result.push({...e,fromShape:true,shape:sh,shapeSites,proof:[],
        siteCount:d[start+7],
        sites:shapeSites.map(first=>({first,addr:null,loads:0,stores:1}))});
      continue;
    }
    if (id===i) {
      const loc=u.location;
      places[i]=blank(key,identity,loc.base,loc.disp,loc.size);
      places[i].className=ownerClass;
      result.push(places[i]);
    }
    const e=places[id];
    if (d[start+7]) e.functions.push({addr:cand.addr,name:cand.name||null,strings:cand.strings?.length||0});
    if (d[start+8]) e.updates.push(stripHeavyIrRefs(u));
    if (d[start+14]) e.compares.push(...compares.slice(0,d[start+14]));
  }
  return result;
}

function merge(send,list,o,goal) {
  const offsets=ids(), owners=ids(), addresses=ids();
  const funcs=list.flatMap((e,i)=>e.functions.map(f=>({i,f})));
  const tail=H+PLACE*list.length;
  const d=new Float64Array(tail+FN*funcs.length);
  d[0]=o.shapes?.size||0;
  d[1]=o.shapes ? o.shapeIndex.byGoal(goal.id,64).length : 0;
  for (const [i,e] of list.entries()) {
    const owner=e.className || (e.identity ?? (e.shape?.identityKnown ? e.shape.identity : null));
    d.set([offsets(e.offset?.toString()??e.key),owner==null?0:owners(String(owner))+1,
      e.size||0,+!!e.sizeVerified,+!!e.base,e.siteCount||0,e.sites?.length||0,
      e.updates.length,0,e.compares.length,e.verifyTried||0],H+i*PLACE);
    // gather emits at most four updates per key.
    d[H+i*PLACE+8]=e.updates[0]?.steps?.length||0;
    for (let j=1;j<e.updates.length;j++) d[H+i*PLACE+24+j]=e.updates[j].steps?.length||0;
  }
  for (const [j,{i,f}] of funcs.entries()) d.set([i,addresses(f.addr),f.strings||0],tail+FN*j);
  send(d,10,list.length,funcs.length);
  const result=[];
  for (const [i,e] of list.entries()) {
    const id=d[H+i*PLACE+11],a=list[id];
    if (i===id) { a.functions=[]; result.push(e); continue; }
    a.className ||= e.className;
    a.identity ??= e.identity;
    a.base ||= e.base;
    if (e.fromShape) {
      a.fromShape=true;
      a.shape ||= e.shape;
      a.shapeSites=(a.shapeSites||[]).concat(e.shapeSites||[]);
      a.proof=(a.proof||[]).concat(e.proof||[]);
    }
    a.updates.push(...e.updates);
    a.compares.push(...e.compares);
  }
  for (const [j,{f}] of funcs.entries()) {
    const at=tail+FN*j;
    if (d[at+4]) list[d[at]].functions.push({...f,strings:d[at+2]});
  }
  for (const [i,e] of list.entries()) {
    const r=d.subarray(H+i*PLACE,H+(i+1)*PLACE);
    if (r[11]!==i) continue;
    e.size=r[2];
    if (r[3]) e.sizeVerified=true;
    e.siteCount=r[5];
    if (r[14]) e.sites=list[r[14]-1].sites;
    if (r[10]) e.verifyTried=r[10];
    e.goalStringRefs=r[16];
    const ev=e.evidence;
    if (r[18]) ev.push(evidence('loc-rmw',1,{n:r[7],address:e.updates[0].store.address,
      op:e.updates[0].steps.at(-1)?.op??null}));
    if (r[19]) ev.push(evidence('loc-arith',1,{n:r[7]}));
    if (r[20]) ev.push(evidence('loc-guard',r[20],{value:e.compares[0].value}));
    if (r[21]) ev.push(evidence('loc-in-goal-fn',r[21],{n:r[16],name:e.functions[0].name,addr:e.functions[0].addr}));
    if (r[22]) ev.push(evidence('loc-shared',r[22],{n:r[17]}));
    if (r[23]) ev.push(evidence('loc-size',r[23],{size:e.size}));
    if (r[24]) ev.push(evidence('loc-not-stack',r[24],{base:e.base}));
    const sh=o.shapes && o.shapeIndex.evidence(Number(e.offset),goal.id);
    if (sh) {
      e.shape=sh.shape;
      for (const c of sh.codes) {
        const lr=shapeCodes.has(c.code) ? d[2] : null;
        if (lr!==0) ev.push(evidence(c.code,c.strength,c.detail,lr));
      }
    }
  }
  return result;
}

// Full-width VAs are two exact words. Foreign keys can also be supplied
// by custom indexes. Only those opaque host values need transport tokens.
function siteKeys(send,sites,functions) {
  const d=new Float64Array(H+SITE*sites.length);
  const foreign=ids();
  const raw=sites.every((site,i)=>typeof site.addr==='bigint' && (functions[i]==null || typeof functions[i]==='bigint'));
  function put(at,addr,tag) {
    if(raw && addr>=0n && addr<=0xffffffffffffffffn) {
      d[at]=tag;
      d[at+1]=Number(addr>>32n);
      d[at+2]=Number(addr&0xffffffffn);
    } else {
      d[at]=tag+2;
      d[at+2]=foreign(addr);
    }
  }
  for(let i=0;i<sites.length;++i) {
    const at=H+i*SITE, fn=functions[i], addr=sites[i].addr;
    put(at,raw ? fn??addr : fn==null?'s'+addr:String(fn),raw && fn==null ? 1 : 0);
    put(at+3,addr,0);
  }
  send(d,17,sites.length);
  if(d[0]!==1) autoWasmRequired('auto_location','site_keys');
  return d;
}

function groupSites(send,sites,program,fields,className) {
  const functions=program?.[Symbol.for('hex.autoIndex')]?.ownersFor(program,sites.map(s=>s.addr))
    ?? sites.map(s=>program?.functionStartOf(s.addr)??null);
  const keys=siteKeys(send,sites,functions);
  const names=new Map(), parents=[], owners=[];
  function name(s) {
    if (!s) return 0;
    if (!names.has(s)) names.set(s,names.size+1);
    return names.get(s);
  }
  function register(s) {
    const id=name(s);
    for (let k=0;k<8 && s && !parents[name(s)-1];++k) {
      const parent=fields?.classInfo?.(s)?.superName;
      parents[name(s)-1]=name(parent);
      s=parent;
    }
    return id;
  }
  const target=register(className);
  for(let i=0;i<sites.length;++i) {
    const at=H+i*SITE, fn=functions[i], key=keys[at+6];
    if(key===i) {
      const list=ownerList(fields,fn);
      owners[i]=list;
      keys[at+3]=register(list[0]?.className);
      keys[at+4]=list.length;
    }
    keys[at]=key;
    keys[at+1]=keys[at+7];
    keys[at+2]=+(sites[i].kind!=='load');
    if(key!==i) keys[at+3]=keys[at+4]=0;
  }
  const d=new Float64Array(keys.length+names.size);
  d.set(keys);
  d[0]=target;
  d.set(parents,keys.length);
  send(d,18,sites.length,names.size);
  const out=[], mapping=[];
  for (let i=0;i<d[0];++i) {
    const idx=d[H+i*SITE+13], at=H+idx*SITE;
    const row={addr:functions[idx],owner:readOwner(owners[idx],d[at+4]),first:sites[idx].addr,addrs:[],
      sameClass:!!d[at+6],subclass:!!d[at+7],stores:d[at+8],loads:d[at+9]};
    mapping[idx]=row;
    out.push(row);
  }
  for (const [i,s] of sites.entries()) {
    const at=H+i*SITE;
    if (d[at+12]) mapping[d[at+10]-1]?.addrs.push(s.addr);
  }
  return out;
}

export function locationOperations(send) {
  return Object.freeze({missingOffsets:missingOffsets.bind(null,send),gather:gather.bind(null,send),merge:merge.bind(null,send),groupSites:groupSites.bind(null,send),
    ownersFor:ownersFor.bind(null,send),ownerOf:ownerOf.bind(null,send), resolveAccesses:resolveAccesses.bind(null,send), accessWidths:accessWidths.bind(null,send)});
}

function accessWidths(send,sites,size) {
  const out=[];
  for (let i=0;i<sites.length;i+=32768) {
    const block=sites.slice(i,i+32768);
    const d=new Float64Array(H+block.length);
    d[0]=size;
    for (const [j,s] of block.entries()) d[H+j]=s?.size??NaN;
    send(d,13,block.length);
    for (let j=0;j<d[0];++j) out.push(block[d[H+j]]);
  }
  return out;
}

function ownerList(fields,addr) {
  if (!fields || addr==null) return [];
  if (typeof fields.ownersOf==='function') return fields.ownersOf(addr);
  const owner=fields.ownerOf?.(addr);
  return owner==null ? [] : [owner];
}
function readOwner(owners,verdict) {
  if (!verdict) return null;
  return verdict===1 ? owners[0] : {className:null,sel:null,kind:null,accessorField:null,ambiguous:true,owners};
}
function ownersFor(send,fields,inputs) {
  const lists=inputs.map(c=>ownerList(fields,c.addr));
  if(!lists.length) return [];
  const d=new Float64Array(H+lists.length);
  for(let i=0;i<lists.length;++i) d[H+i]=lists[i].length;
  send(d,19,lists.length);
  return lists.map((list,i)=>readOwner(list,d[H+i]));
}
function ownerOf(send,fields,addr) {
  const owners=ownerList(fields,addr);
  const d=new Float64Array(H);
  d[0]=owners.length;
  send(d,14);
  return readOwner(owners,d[0]);
}

function resolveAccesses(send,fields,className,updates) {
  const rows=[], seen=new Set();
  let prev=null;
  for (let name=className;name && !seen.has(name) && seen.size<256;) {
    const cls=fields?.classInfo?.(name);
    if (!cls) break;
    seen.add(name);
    rows.push({header:true,first:prev});
    // Preserve the index's duplicate policy and exact-before-containing order.
    for (const [offset,field] of cls.byOffset||[]) rows.push({className:name,field,offset,exact:true});
    for (const field of cls.sizedIvars||[]) rows.push({className:name,field,offset:field.offset});
    name=cls.superName;
    prev=cls.firstOwnOffset;
  }
  // Command 12 handles 1024 independent accesses per request. Stream the
  // same immutable hierarchy into each request, including the zero-field
  // case where variable-address resolution is still possible.
  for (let offset=0;offset<updates.length;offset+=1024) {
    resolvePage(send,fields,rows,updates.slice(offset,offset+1024));
  }
}

function resolvePage(send,fields,rows,updates) {
  const via=updates.map(({location:l})=>l.indexAddr==null ? null : fields?.fieldAtOffsetVar?.(l.indexAddr));
  const tail=H+8*updates.length;
  const state=new Float64Array(tail);
  for (const [i,{location:l}] of updates.entries()) {
    state.set([l.self===false ? -1 : +(l.self===true),l.base==='x0'?1:l.base==='x19'?20:l.base==='x20'?21:0,
      +!!via[i],Number(l.disp??NaN)],H+8*i);
  }
  const pageSize=16384;
  for (let start=0;start===0 || start<rows.length;start+=pageSize) {
    const count=Math.min(pageSize,rows.length-start);
    const page=new Float64Array(tail+6*count);
    page.set(state);
    page[0]=start;
    for (let j=0;j<count;++j) {
      const r=rows[start+j];
      page.set(r.header?[1,r.first]:[0,0,+!!r.exact,Number(r.offset),+!r.exact,r.field.size||r.field.type?.bytes||0],tail+6*j);
    }
    send(page,12,updates.length,count);
    state.set(page.subarray(0,tail));
  }
  const d=state;
  for (const [i,u] of updates.entries()) {
    const at=H+8*i;
    const match=d[at+5]?via[i]:d[at+4]>0?rows[d[at+4]-1]:null;
    if (!match) { u.field=null; continue; }
    const f=match.field;
    u.field={className:match.className,name:f.name,plain:String(f.name||'').replace(/^_+/,''),
      offset:f.offset,size:f.size,type:f.type && f.type.kind!=='unknown'?f.type:f.declaredType||f.type||null,
      exact:!!d[at+6],certain:!!d[at+7],viaRegister:u.location.base,...(d[at+5]?{viaOffsetVar:true}:{})};
  }
}


// Keep the JS scan cache as host state. WASM selects the next batch, including
// duplicate requests and overlaps between shapes, ivars and earlier batches.
function missingOffsets(send,keys,scanned) {
  const result=[], emitted=new Set();
  for (let start=0;start<keys.length;start+=32768) {
    const block=keys.slice(start,start+32768);
    const ids=new Map();
    for (const k of block) if (!ids.has(k)) ids.set(k,ids.size);
    const d=new Float64Array(H+block.length+ids.size);
    for (const [i,k] of block.entries()) d[H+i]=ids.get(k);
    for (const [k,i] of ids) d[H+block.length+i]=Number(scanned.has(k))+Number(emitted.has(k));
    send(d,15,block.length,ids.size);
    for (let i=0;i<d[0];i++) {
      const k=block[d[H+i]];
      result.push({offset:BigInt(k),size:0});
      emitted.add(k);
    }
  }
  return result;
}
