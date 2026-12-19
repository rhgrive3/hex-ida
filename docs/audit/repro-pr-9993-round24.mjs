// Manual exact-snapshot replay; synthetic localStorage, not canonical CI.
// This uses native Node TextEncoder; the V8 audit injected an equivalent encoder for ASCII fixtures.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {TextEncoder} from 'node:util';
const bytes=readFileSync(new URL('../../js/cache/delta-session.js',import.meta.url));
if(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')!=='7b4362b8ef621e15f172935bddb9e84a217725d0')throw Error('source blob mismatch');

function verify(source, Encoder) {
  const api=Function("recordFallback","TextEncoder",source.replace(/^import .*;\s*$/gm,"").replace(/\bexport /g,"")+"\nreturn {sanitizeJsonValue,normalizeBookmarkForStorage,hydrateBookmark,normalizeDeltaForStorage,BookmarkStore,DeltaSessionStore};")(()=>{},Encoder);
  let n=0;
  const eq=(a,b,label)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error(label+": "+JSON.stringify(a)+" != "+JSON.stringify(b));n++};
  const cycle=new Set();cycle.add(cycle);const cm=new Map();cm.set("self",cm);
  for(const [input,out] of [[new Set([1,"x",2n]),[1,"x","2"]],[new Map([["a",1],["b",3n]]),{a:1,b:"3"}],[new Set([new Map([["x",1]])]),[{x:1}]],[cycle,[null]],[cm,{self:null}]])eq(api.sanitizeJsonValue(input),out,"collection");
  for(const t of [null,undefined,"",0,42,"123",NaN,Infinity]){
    const before=Date.now(),want=t!=null&&t!==""&&Number.isFinite(Number(t))?Number(t):null;
    const b=api.normalizeBookmarkForStorage({addr:1,createdAt:t}),d=api.hydrateBookmark({addr:"1",createdAt:t}),record=api.normalizeDeltaForStorage({updatedAt:t}),book=new api.BookmarkStore();
    book.toggle(1,{createdAt:t});
    const after=Date.now();
    for(const value of [b.createdAt,d.createdAt,record.updatedAt,book.get(1).createdAt])eq(want===null?value>=before&&value<=after:value===want,true,"timestamp");
  }
  for(const length of [0,3,200,250])for(const idx of [null,undefined,"",0,2,100,249,999]){
    const raw=Array.from({length},(_,i)=>({addr:i+1}));
    const out=api.normalizeDeltaForStorage({resume:{history:raw,historyIndex:idx}}).resume;
    const size=Math.min(length,200),drop=length-size;
    const expected=size===0?-1:idx==null||idx===""?size-1:Math.max(0,Math.min(size-1,Number(idx)-drop));
    eq(out.history.length,size,"history size");eq(out.historyIndex,expected,"history index");
    if(size)eq(out.history[0].addr,String(drop+1),"history prefix");
  }
  const key="hex.delta.v1.recents";
  for(const mode of ["oversize","normal","retry","single","fail"]){
    const data=new Map([["hex.delta.v1.old","old"],[key,JSON.stringify([{deltaKey:"old",lastOpenedAt:1}])]]);
    const writes=[];let attempts=0;
    const ls={get length(){return data.size},key(i){return [...data.keys()][i]},getItem(k){return data.get(k)??null},removeItem(k){data.delete(k)},setItem(k,v){writes.push(k);if(k===key){attempts++;if(mode==="retry"&&attempts===1||mode==="single"&&attempts<3||mode==="fail")throw Error("fixture quota")}data.set(k,v)}};
    const store=new api.DeltaSessionStore({indexedDB:null,localStorage:ls,maxTotalBytes:100});
    eq(store._measureLsUsage("hex.delta.v1.new"),{totalBytes:3,entries:[{storageKey:"hex.delta.v1.old",deltaKey:"old",bytes:3}]},"fixture usage");
    const result=store._saveLocalStorage("new",{},"new",mode==="oversize"?101:3,{deltaKey:"new",lastOpenedAt:2});
    eq(result,!["oversize","fail"].includes(mode),"save result "+mode);
    if(mode==="oversize"){eq(data.get("hex.delta.v1.old"),"old","oversize retained");eq(writes.length,0,"no write");eq(store.lastError.code,"TOTAL_QUOTA_EXCEEDED","quota code")}
    else if(mode==="fail"){eq(store.lastError.code,"RECENTS_QUOTA_EXCEEDED","recents code");eq(attempts,3,"bounded retry")}
    else{eq(store.lastError,null,"success error");eq(JSON.parse(data.get(key)).map(x=>x.deltaKey),mode==="normal"?["new","old"]:["new"],"recents");eq(data.has("hex.delta.v1.old"),mode==="normal","eviction");eq(attempts,mode==="normal"?1:mode==="retry"?2:3,"retry count")}
  }
  return n;
}

const n=verify(bytes.toString('utf8'),TextEncoder);if(n!==152)throw Error('unexpected count');console.log(n+' assertions passed');
