import test from 'node:test';
import assert from 'node:assert/strict';
import {DeltaSessionStore} from '../js/cache/delta-session.js';

class LocalStorage {
  rows = new Map();
  get length(){return this.rows.size}
  key(i){return [...this.rows.keys()][i]??null}
  getItem(k){return this.rows.get(k)??null}
  setItem(k,v){this.rows.set(k,String(v))}
  removeItem(k){this.rows.delete(k)}
}
// Minimal in-memory IDB with shared committed records, independent handles,
// and a controllable completion notification (no pretend rollback semantics).
function mockIndexedDB() {
  const stores=new Map();
  const state={failOpen:0, failWrite:0, opens:0,hold:null};
  const req=fn=>{const r={result:undefined,onsuccess:null,onerror:null};queueMicrotask(()=>{r.result=fn();r.onsuccess?.()});return r};
  const db=()=>({
    closed:false, onclose:null, onversionchange:null,
    objectStoreNames:{contains:n=>stores.has(n)},
    createObjectStore(n,{keyPath}){stores.set(n,{keyPath,records:new Map()});return{createIndex(){}}},
    close(){this.closed=true},
    transaction(names,mode){
      if(this.closed)throw new DOMException('closed fixture','InvalidStateError');
      if(mode==='readwrite'&&state.failWrite){state.failWrite--;throw new DOMException('write fixture','QuotaExceededError')}
      const hold=mode==='readwrite'?state.hold:null;if(hold)state.hold=null;
      const tx={oncomplete:null,onabort:null,onerror:null};
      tx.objectStore=n=>{
        const {records,keyPath}=stores.get(n);
        return {
          get:k=>req(()=>structuredClone(records.get(k))),
          getAll:()=>req(()=>Array.from(records.values(),x=>structuredClone(x))),
          put:v=>req(()=>records.set(v[keyPath],structuredClone(v))),
          delete:k=>req(()=>records.delete(k)),
        };
      };
      setTimeout(()=>{if(hold){hold.ready(()=>tx.oncomplete?.())}else tx.oncomplete?.()},0);return tx;
    },
  });
  const api={open(){state.opens++;if(state.failOpen){state.failOpen--;throw Error('open fixture')}const r={result:db()};queueMicrotask(()=>{if(!stores.size)r.onupgradeneeded?.();r.onsuccess?.()});return r}};
  return {api,state};
}
const pack=(memo,updatedAt)=>({fingerprint:{name:'Sample.txt',size:1,sha256:'a'.repeat(64)},updatedAt,delta:{comments:{'1':memo},bookmarks:[{addr:'2',note:memo}]}});
const memo=async(store,key='sample')=>(await store.load(key))?.delta.comments['1']??null;

for(const offset of [-1,0,1]) test('REG-SESSION-OPEN-RECEIPT: reopen and verify previous primary when first open fails, offset '+offset,async()=>{
 const {api,state}=mockIndexedDB(),ls=new LocalStorage(), seed=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 assert(await seed.save('sample',pack('old',1000)));state.failOpen=1;
 const next=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 const saved=await next.save('sample',pack('new',1000+offset));
 const reader=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 assert.equal(await memo(reader),offset>0?'new':'old');
 assert.equal(saved,offset>0);
 if(offset<=0){assert(next.getPendingUnsaved('sample'));assert.equal(next.lastError.code,'DELTA_FALLBACK_CONFLICT')}
});
test('REG-SESSION-OPEN-RECEIPT: unavailable existing primary keeps unverified fallback as pending',async()=>{
 const {api,state}=mockIndexedDB(),ls=new LocalStorage(), seed=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 assert(await seed.save('sample',pack('old',1000)));state.failOpen=2;
 const next=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 assert.equal(await next.save('sample',pack('new',999)),false);assert.equal(next.lastError.code,'DELTA_FALLBACK_UNVERIFIED');
 assert(next.getPendingUnsaved('sample'));assert(ls.getItem(next._lsKey('sample')));
});
for(const offset of [-1,0,1]) test('REG-SESSION-CLEANUP-RECEIPT: failed fallback removal obeys read priority, offset '+offset,async()=>{
 const {api}=mockIndexedDB(),ls=new LocalStorage(),local=new DeltaSessionStore({indexedDB:null,localStorage:ls});
 assert(await local.save('sample',pack('old local',1000)));
 const remove=ls.removeItem.bind(ls);ls.removeItem=k=>{if(k===local._lsKey('sample'))throw Error('cleanup denied');remove(k)};
 const next=new DeltaSessionStore({indexedDB:api,localStorage:ls}); const saved=await next.save('sample',pack('new primary',1000+offset));
 assert.equal(await memo(new DeltaSessionStore({indexedDB:api,localStorage:ls})),offset<0?'old local':'new primary');
 assert.equal(saved,offset>=0);
 if(offset<0){assert.equal(next.lastError.code,'DELTA_FALLBACK_CONFLICT');assert(next.getPendingUnsaved('sample'))}
});
for(const pruned of [false,true]) test('REG-SESSION-CLEANUP-WITNESS: delayed IDB completion preserves confirmed fallback '+(pruned?'pruned key':'same key'),async()=>{
 const {api,state}=mockIndexedDB(),ls=new LocalStorage(),opts={indexedDB:api,localStorage:ls,maxRecents:pruned?1:10};
 const a=new DeltaSessionStore(opts), b=new DeltaSessionStore(opts), key=pruned?'other':'sample';
 assert(await a.save(key,pack('initial',500)));await b._openDb();
 let gate;const committed=new Promise(resolve=>gate=resolve);state.hold={ready:gate};
 const saving=a.save('sample',pack('older primary',1000));const release=await committed;
 state.failWrite=1;assert(await b.save(key,pack('newer fallback',1001)));
 assert.equal(await memo(new DeltaSessionStore(opts),key),'newer fallback');
 const raw=ls.getItem(b._lsKey(key));assert(raw);release();await saving;
 assert.equal(ls.getItem(b._lsKey(key)),raw);assert.equal(await memo(new DeltaSessionStore(opts),key),'newer fallback');
});
test('REG-SESSION-CLOSE: abnormal close retires only its cached handle',async()=>{
 const {api,state}=mockIndexedDB(),ls=new LocalStorage(),s=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 assert(await s.save('sample',pack('old',1000)));const old=await s._openDb();old.close();old.onclose?.();
 assert(await s.save('sample',pack('new',1001)));assert(state.opens>=2);assert.equal(await memo(s),'new');
});
