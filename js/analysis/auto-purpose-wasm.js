// @ts-check
import { requireAutoBatch, autoWasmRequired } from '../core/wasm-auto-batch.js';
import { autoApiBatch } from './auto-api-wasm.js';
import { verifyCodes } from './auto-verify-wasm.js';

const H=32, WIDTH=16;
const WORK=['','drain','feed','decrease','increase','scale','shrink','set','clear','read'];
const HEAD=['','work-change','work-accessor','work-too-big','work-format','work-fill','work-dispatch','work-check'];
const DOMAIN='auto_purpose', ENTRY='hex_auto_purpose';
function batch(cmd, n, count, data) {
  const bytes=data.byteLength;
  requireAutoBatch(DOMAIN, ENTRY, bytes, (scan,buffer,ptr)=>{
    const view=new Uint32Array(buffer,ptr,data.length);
    view.set(data);
    if (scan(ptr,bytes,cmd,n,count)) return null;
    data.set(cmd ? view.subarray(0,H) : view);
    return true;
  });
  return data;
}
function put64(data,i,v) {
  const bits=BigInt(v ?? 0);
  data[i]=Number(bits&0xffffffffn);
  data[i+1]=Number((bits>>32n)&0xffffffffn);
}
function interner(ids=new Map()) {
  return key=>{
    if (key==null) return 0;
    if (!ids.has(key)) ids.set(key,ids.size+1);
    return ids.get(key);
  };
}

function referenceTexts(refs, textAt) {
  if (!refs.length) return { texts:[], formatTexts:[], formats:0 };
  const strings=refs.map(s=>({ text:s.text || (s.addr==null ? null : textAt?.(s.addr)?.text) || '', addr:s.addr, row:s.row }));
  const dictionary=new Map(), intern=interner(dictionary), keys=[];
  let limit=H+4*refs.length, size=H+refs.length;
  for (const {text} of strings) {
    const words=(text.length+1)>>>1;
    if (text.length>65535 || (limit+=words)>2*1024*1024) autoWasmRequired(DOMAIN,ENTRY);
    const before=dictionary.size;
    keys.push(intern(text));
    if (dictionary.size!==before) size+=1+words;
  }
  const data=new Uint32Array(size), chars=new Uint16Array(data.buffer);
  data.set(keys,H);
  let p=H+keys.length+dictionary.size;
  for (const [text,id] of dictionary) {
    data[H+keys.length+id-1]=text.length;
    for (let j=0;j<text.length;++j) chars[2*p+j]=text.charCodeAt(j);
    p+=(text.length+1)>>>1;
  }
  batch(4,keys.length,dictionary.size,data);
  const collect=(start,n)=>Array.from(data.subarray(start,start+n),i=>strings[i]);
  return { texts:collect(3,data[1]), formatTexts:collect(9,data[2]), formats:data[0] };
}

function headline(code, p, change) {
  switch (code) {
    case 'work-change': case 'work-accessor': return { code, change };
    case 'work-too-big': return { code, n:p.instructions, calls:p.calls };
    case 'work-format': return { code, n:p.formats, texts:p.formatTexts.slice(0,2) };
    case 'work-fill': return { code, change, loops:p.loops };
    case 'work-dispatch': return { code, calls:p.calls, names:p.callNames.slice(0,3) };
    case 'work-check': return { code, compares:p.compares.slice(0,2), n:p.conditionals };
    default: return null;
  }
}

// Shape verification never supplies an owner class. Labels with uncertain
// ownership are deliberately absent from these instruction-level proofs.
export function autoChangeAt(model, addr, offset, textAt=null) {
  if (model._precomputedEngine!=='wasm-arm64') autoWasmRequired(DOMAIN,ENTRY);
  const updates=model._autoVisible, stats=model.facts || {}, n=updates.length;
  const refs=referenceTexts(stats.stringRefs || [],textAt);
  const compares=model._autoScoped.slice(0,6).map(c=>({value:c.value,float:c.float,row:c.row,address:c.address || null}));
  const steps=H+n*WIDTH;
  let count=0;
  for (const u of updates) count+=u.steps.length;
  const data=new Uint32Array(steps+count+3*n);
  data.set([stats.instructionCount || model.instructions.length,stats.loops,stats.calls,stats.conditionals,compares.length]);
  put64(data,5,offset);
  data[7]=refs.formats;
  const intern=interner();
  let pos=0;
  for (let i=0;i<n;++i) {
    const u=updates[i], loc=u.location, amt=u._autoAmount, a=amt.amount, p=H+WIDTH*i;
    data[p]=verifyCodes.kind(u.kind);
    put64(data,p+1,loc.disp ?? loc.indexAddr);
    data[p+3]=loc.size;
    data[p+4]=intern(loc.base);
    data[p+5]=(loc.stack ? 1 : 0) | (loc.self ? 2 : 0) | (amt.clamped ? 4 : 0) |
      (amt.cappedBy ? 8 : 0) | (amt.scaled ? 16 : 0) | (loc.indexAddr!=null ? 32 : 0);
    data[p+6]=verifyCodes.origin(a?.kind);
    put64(data,p+7,a?.value ?? a?.disp ?? a?.addr ?? a?.index ?? intern(a?.name));
    data[p+9]=intern(a?.base);
    data[p+10]=pos;
    data[p+11]=u.steps.length;
    for (const step of u.steps) data[steps+pos++]=verifyCodes.op(step.op) | (step.sourceOnLeft===false ? 256 : 0);
  }
  batch(0,n,count,data);
  const allChanges=[];
  for (let j=0;j<data[9];++j) {
    const i=data[steps+count+j], p=H+WIDTH*i;
    const u=updates[i], { base,disp,size,self,indexAddr }=u.location, { amount,scaled,ops }=u._autoAmount;
    allChanges.push({ work:WORK[data[p+12]], base,disp,size,self,indexAddr,field:null,amount,scaled,ops,
      clamped:!!(data[p+5]&4), cappedBy:updates[data[p+15]]._autoAmount.cappedBy, kind:u.kind,
      row:u.store.row,address:u.store.address,loadRow:u.from?.row ?? null,loadAddress:u.from?.address ?? null,
      confidence:u.confidence,n:data[p+13],weight:data[p+14]|0 });
  }
  const names=new Map(), selectors=new Map(), apis=new Map();
  for (const c of stats.calledNames || []) if (c?.name && !names.has(c.name)) names.set(c.name,{ name:c.name,row:c.row });
  for (const c of model.calls || []) if (c?.selector && !selectors.has(c.selector)) selectors.set(c.selector,{ selector:c.selector,row:c.row });
  if (names.size) for (const api of autoApiBatch([...names.keys()])) {
    if (api && !apis.has(api.id)) apis.set(api.id,{ id:api.id,cat:api.cat });
  }
  const purpose={ addr, instructions:data[0], loops:data[1], calls:data[2], conditionals:data[3], stores:stats.stores || 0,
    loads:stats.loads || 0, changes:allChanges.slice(0,6), allChanges, locals:data[8], compares,
    callNames:[...names.values(), ...selectors.values()].slice(0,8), apis:[...apis.values()], ...refs, headline:null };
  purpose.headline=headline(HEAD[data[11]],purpose,allChanges[data[12]]);
  return { purpose, change:offset==null ? null : allChanges[data[10]-1] || null };
}

export function autoProofTally(e) {
  const proof=e.proof || [], n=proof.length, data=new Uint32Array(H+4*n);
  data[0]=e.verifyTried || 0;
  for (let i=0;i<n;++i) {
    const c=proof[i].change;
    if (!c) continue;
    data.set([c.size,WORK.indexOf(c.work),(c.clamped ? 4 : 0) | (c.cappedBy ? 8 : 0) |
      (c.amount?.value===1n || c.amount?.value===1 ? 128 : 0),verifyCodes.origin(c.amount?.kind)],H+4*i);
  }
  batch(1,n,0,data);
  const items=[];
  if (data[4]) {
    const d=proof[data[5]];
    items.push(['loc-drain-verified',data[13]/2,{n:data[4],address:d.change.address,fn:d.fn,from:d.change.amount || null,offset:e.offset}]);
  } else if (data[2]) {
    const d=proof[data[3]];
    items.push(['loc-rmw',data[13]/2,{n:data[2],address:d.change.address,op:d.change.ops?.[0] || null}]);
  }
  if (data[6]) items.push(['loc-clamp-verified',data[14]/2,{n:data[6],address:proof[data[7]].change.address}]);
  if (data[8]) {
    const d=proof[data[8]-1];
    items.push(['loc-capped-by-field',1,{ offset:e.offset,cap:d.change.cappedBy.disp,address:d.change.address,fn:d.fn }]);
  }
  if (data[9]) items.push(['loc-counter-verified',1,{ n:data[9],byOne:data[10] }]);
  if (data[11]) items.push(['loc-unverified',1,{ tried:e.verifyTried }]);
  return { size:data[1], items };
}

export function autoShapeTargets(list, limit) {
  const data=new Uint32Array(H+list.length);
  for (let i=0;i<list.length;++i) data[H+i]=list[i].fromShape ? list[i].shapeSites?.length || 0 : 0;
  batch(3,list.length,limit,data);
  return Array.from(data.subarray(1,1+data[0]),i=>list[i]);
}
