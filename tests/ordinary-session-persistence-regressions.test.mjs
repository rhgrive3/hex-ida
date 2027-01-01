import test from 'node:test';
import assert from 'node:assert/strict';
import {DeltaSessionStore,BookmarkStore} from '../js/cache/delta-session.js';
import {NoteStore} from '../js/names.js';
import {HexDbSessionPersistence,encodeSessionSnapshot,decodeSessionSnapshot,SESSION_SCHEMA_VERSION} from '../js/cache/hexdb/session-persistence.js';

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
// REG-SESSION-CLEANUP-RECEIPT: a local copy observed before primary
// verification can be superseded while that asynchronous read is in flight.
for(const replacement of ['different memo','same memo']) test('REG-SESSION-CLEANUP-RECEIPT: verifies current local copy after primary read / '+replacement,async()=>{
 const {api}=mockIndexedDB(),ls=new LocalStorage(),local=new DeltaSessionStore({indexedDB:null,localStorage:ls});
 const memoPack=(text,time)=>({...pack(text,time),delta:{comments:{'1':text}}});
 assert(await local.save('sample',memoPack('same memo',1001)));
 const remove=ls.removeItem.bind(ls);ls.removeItem=k=>{if(k===local._lsKey('sample'))throw Error('cleanup denied');remove(k)};
 const next=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 let entered,release;const reached=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const read=next._fallbackCopy.bind(next);next._fallbackCopy=async(...args)=>{const result=await read(...args);entered();await gate;return result};
 const receipt=next.save('sample',memoPack('same memo',1000));await reached;
 assert(await local.save('sample',memoPack(replacement,1002)));release();
 const saved=await receipt;assert.equal(await memo(new DeltaSessionStore({indexedDB:api,localStorage:ls})),replacement);
 assert.equal(saved,replacement==='same memo');
 if(replacement==='different memo'){
   assert.equal(next.lastError.code,'DELTA_FALLBACK_CONFLICT');assert(next.getPendingUnsaved('sample'));
 }else assert.equal(next.getPendingUnsaved('sample'),null);
});
test('REG-SESSION-CLOSE: abnormal close retires only its cached handle',async()=>{
 const {api,state}=mockIndexedDB(),ls=new LocalStorage(),s=new DeltaSessionStore({indexedDB:api,localStorage:ls});
 assert(await s.save('sample',pack('old',1000)));const old=await s._openDb();old.close();old.onclose?.();
 assert(await s.save('sample',pack('new',1001)));assert(state.opens>=2);assert.equal(await memo(s),'new');
});

// REG-SESSION-CONFIRMED-SUPPLEMENT: an entire restore and an existing
// confirmed-primary supplement are distinct. The latter must not bring
// back missing or older ordinary memos, including deferred scratch merges.
for(const mode of ['valid','missing','dirty','invalid','unavailable']) test('REG-SESSION-CONFIRMED-SUPPLEMENT: ordinary guard / '+mode,()=>{
 const storage=new LocalStorage();const id='ordinary-supplement';
 if(mode==='invalid')storage.setItem('hex.notes.'+id,'{');
 if(mode==='unavailable')storage.getItem=()=>{throw Error('storage read denied')};
 const notes=new NoteStore(id,[],{storage,enableSync:false});
 if(mode==='valid'){assert(notes.setComment(1,'current memo',{save:false}));assert(notes.save({replace:true}));}
 if(mode==='dirty')assert(notes.setComment(1,'draft memo',{save:false}));
 const sp=new HexDbSessionPersistence({app:{notes},eventTarget:null}),key='sample|0|';sp.attachBinary(key);
 const snapshot={version:SESSION_SCHEMA_VERSION,binaryKey:key,notes:{comments:{'1':'older memo','2':'missing memo'}}};
 const bytes=encodeSessionSnapshot(sp.captureSnapshot({binaryKey:key})).bytes;
 const payload=sp._savePayload(key,bytes);
 assert.equal(payload.confirmedNotesSupplement,mode==='valid');
 assert.equal(payload.canRestoreNotesFromMirror,mode==='missing');
 sp.applySessionSnapshot(snapshot,{binaryKey:key});
 const expected=mode==='valid'?'current memo':mode==='dirty'?'draft memo':mode==='missing'?'older memo':null;
 assert.equal(notes.comment(1),expected);assert.equal(notes.comment(2),mode==='missing'?'missing memo':null);
 const merged=decodeSessionSnapshot(sp.mergePendingSave(payload,snapshot));
 assert.equal(merged.notes.comments['1'],expected??undefined);assert.equal(merged.notes.comments['2'],mode==='missing'?'missing memo':undefined);
 sp.dispose();notes.dispose();
});

// A checked missing primary plus a local draft can still have a separate
// backup, but only when the previous backup is readable and no ordinary
// memo conflict is silently resolved. Never change live/primary receipts.
for(const mode of ['no-prior','disjoint','overlap','denied-read','corrupt','missing-reader','unverified-primary']) test('REG-SESSION-PENDING-MEMO-BACKUP: '+mode,async()=>{
 const storage=new LocalStorage(),id='ordinary-pending-primary',key='ordinary-pending-session';
 if(mode==='unverified-primary')storage.getItem=()=>{throw Error('primary denied')};
 const notes=new NoteStore(id,[],{storage,enableSync:false});
 const prior=mode==='disjoint'?{'2':'previous unrelated memo'}:mode==='overlap'?{'1':'previous different memo'}:null;
 let durable=prior?encodeSessionSnapshot({version:SESSION_SCHEMA_VERSION,binaryKey:key,notes:{comments:prior}}).bytes:mode==='corrupt'?new Uint8Array([0,1,2]):null;
 const previous=durable;
 let puts=0;
 const client={get:async()=>{if(mode==='denied-read')throw Error('backup read denied');return durable;},put:async(shard,key,bytes)=>{puts++;durable=bytes;}};
 if(mode==='missing-reader')delete client.get;
 const sp=new HexDbSessionPersistence({app:{notes},eventTarget:null,getHexdb:()=>client});
 sp.attachBinary(key);
 notes.setComment(1,'unconfirmed draft',{save:false});
 assert.equal(notes.canRestoreNotesFromMirror,false);
 const result=await sp.flush({hexdb:client});
 const allowed=mode==='no-prior'||mode==='disjoint';
 assert.equal(result.ok,allowed);
 assert.equal(puts,allowed?1:0);
 assert.equal(await notes.confirmPrimarySave(),false);
 assert.equal(notes.comment(1),'unconfirmed draft');assert.equal(notes.comment(2),null);
 assert.equal(sp.hasPendingSave(),!allowed);
 if(allowed){
   const saved=decodeSessionSnapshot(durable);
   assert.deepEqual(saved.notes.comments,{'1':'unconfirmed draft',...(prior||{})});
   assert.equal(storage.getItem('hex.notes.'+id),null);
   const fresh=new NoteStore(id,[],{storage,enableSync:false});
   const reopen=new HexDbSessionPersistence({app:{notes:fresh},eventTarget:null,getHexdb:()=>client});
   reopen.attachBinary(key);await reopen.restoreForBinary(key);
   assert.equal(fresh.comment(1),'unconfirmed draft');assert.equal(fresh.comment(2),prior?.['2']??null);
   assert.equal(await fresh.confirmPrimarySave(),false,'secondary restore is not a primary receipt');
   assert.equal(await fresh.confirmPrimarySave({commentAddr:1}),false);
   reopen.dispose();fresh.dispose();
 }else assert.equal(durable,previous,'existing backup is not replaced');
 sp.dispose();notes.dispose();
});

for(const mode of ['stale-local','dirty-local','no-prior']) test('REG-SESSION-PENDING-MEMO-BACKUP: preserves non-memo envelope / '+mode,async()=>{
 const storage=new LocalStorage(),id='ordinary-memo-only-envelope',key='ordinary-memo-only-session';
 const notes=new NoteStore(id,[],{storage,enableSync:false}),bookmarks=new BookmarkStore();
 bookmarks.toggle(5n,{name:'Stale local bookmark',note:'stale'});
 const prior={version:SESSION_SCHEMA_VERSION,binaryKey:key,updatedAt:100,
   notes:{comments:{'2':'previous memo'}},bookmarks:[{addr:'0x5',name:'Confirmed peer bookmark',note:'confirmed'}],
   tombstones:{comments:[],bookmarks:['10']},bookmarksCleared:false,otherOrdinaryField:{label:'preserved opaque field'}};
 let durable=mode==='no-prior'?null:encodeSessionSnapshot(prior).bytes;
 const original=durable;
 let writes=0;const client={get:async()=>durable,put:async(shard,key,bytes)=>{writes++;durable=bytes}};
 const sp=new HexDbSessionPersistence({app:{notes,bookmarks},eventTarget:null,getHexdb:()=>client});
 sp.attachBinary(key);
 if(mode==='dirty-local')bookmarks.toggle(6n,{name:'New local bookmark',note:'pending'});
 assert(notes.setComment(1,'ordinary draft',{save:false}));
 const result=await sp.flush({hexdb:client});
 if(mode==='dirty-local'){
  assert.equal(result.ok,false);assert.equal(writes,0);assert.equal(durable,original);assert(sp.hasPendingSave());
 }else{
  assert(result.ok);assert.equal(writes,1);
  const saved=decodeSessionSnapshot(durable);
  if(mode==='stale-local'){
   assert.deepEqual(saved.notes.comments,{'1':'ordinary draft','2':'previous memo'});
   assert.deepEqual(saved.bookmarks,prior.bookmarks);
   assert.deepEqual(saved.tombstones.bookmarks,prior.tombstones.bookmarks);
   assert.equal(saved.bookmarksCleared,prior.bookmarksCleared);
   assert.deepEqual(saved.otherOrdinaryField,prior.otherOrdinaryField);
  }else{
   assert.deepEqual(saved.notes.comments,{'1':'ordinary draft'});assert.equal(saved.bookmarks,undefined);
  }
 }
 assert.equal(await notes.confirmPrimarySave(),false);assert.equal(notes.comment(1),'ordinary draft');
 assert.equal(bookmarks.items.get('5')?.name??bookmarks.items.get(5n)?.name,'Stale local bookmark');
 sp.dispose();notes.dispose();
});

// Call only the real generic detached backup writer with an injected
// storage adapter; no document, viewer, worker or analysis subsystem.
for(const mode of ['absent','disjoint','overlap','corrupt','read-denied','missing-get','nondeferred-overlap']) test('REG-SESSION-PENDING-MEMO-DETACHED: '+mode,async()=>{
 const {V6Workbench}=await import('../js/ui/v6-workbench-bridge.js');
 const key='ordinary-detached-session',storage=new LocalStorage(),notes=new NoteStore('ordinary-detached',[],{storage,enableSync:false});
 const sp=new HexDbSessionPersistence({app:{notes},eventTarget:null});
 sp.attachBinary(key);assert(notes.setComment(1,'ordinary pending draft',{save:false}));
 const snapshot={version:SESSION_SCHEMA_VERSION,binaryKey:key,notes:{comments:{'1':'ordinary pending draft'}},tombstones:{comments:[]}};
 const payload=sp._savePayload(key,encodeSessionSnapshot(snapshot).bytes,true);
 assert.equal(payload.pendingNotesMirror,true);assert.equal(payload.deferred,true);
 if(mode==='nondeferred-overlap')payload.deferred=false;
 const prior=(mode==='overlap'||mode==='nondeferred-overlap')?{'1':'prior confirmed memo'}:mode==='disjoint'?{'2':'prior other memo'}:null;
 let persisted=prior?encodeSessionSnapshot({version:SESSION_SCHEMA_VERSION,binaryKey:key,notes:{comments:prior},
   bookmarks:[{addr:'0x5',name:'Prior bookmark',note:'untouched'}]}).bytes:mode==='corrupt'?new Uint8Array([0,1,2]):null;
 const before=persisted;let reads=0,writes=0;
 const client={get:async()=>{reads++;if(mode==='read-denied')throw Error('read denied');return persisted;},
   put:async(shard,key,bytes)=>{writes++;persisted=bytes;}};
 if(mode==='missing-get')delete client.get;
 const bridge=Object.create(V6Workbench.prototype);
 Object.assign(bridge,{sessionPersistence:sp,_openSessionClient:async()=>true});
 if(mode==='read-denied')await assert.rejects(bridge._writeDetachedSession(payload,client),/read denied/);
 else await bridge._writeDetachedSession(payload,client);
 const allowed=mode==='absent'||mode==='disjoint';
 assert.equal(reads,mode==='missing-get'?0:1);
 assert.equal(writes,allowed?1:0);
 if(allowed){
  const saved=decodeSessionSnapshot(persisted);
  assert.deepEqual(saved.notes.comments,{'1':'ordinary pending draft',...(prior||{})});
  if(prior)assert.deepEqual(saved.bookmarks,[{addr:'0x5',name:'Prior bookmark',note:'untouched'}]);
 }else assert.equal(persisted,before);
 assert.equal(notes.comment(1),'ordinary pending draft');assert.equal(await notes.confirmPrimarySave(),false);
 sp.dispose();notes.dispose();
});

// A draft can be handed off before its first timer or queued put starts.
// The payload must belong to the attached old store and remain memo-only;
// the real detached writer subsequently verifies the prior backup.
for(const mode of ['absent','disjoint','overlap','replaced-store','unverified-primary','other-pending'])test('REG-SESSION-PENDING-MEMO-HANDOFF: before debounce / '+mode,async()=>{
 const {V6Workbench}=await import('../js/ui/v6-workbench-bridge.js');
 const storage=new LocalStorage(),key='ordinary-before-debounce',id='ordinary-before-debounce-primary';
 if(mode==='unverified-primary')storage.getItem=()=>{throw Error('primary denied')};
 const notes=new NoteStore(id,[],{storage,enableSync:false}),bookmarks=new BookmarkStore();
 const app={notes,bookmarks},sp=new HexDbSessionPersistence({app,eventTarget:null,debounceMs:60000});
 sp.attachBinary(key);notes.setComment(1,'old store pending draft',{save:false});
 assert(sp.hasPendingSave());
 if(mode==='other-pending')bookmarks.toggle(2n,{name:'new pending bookmark'});
 let replacement=null;
 if(mode==='replaced-store'){
   replacement=new NoteStore('replacement-ordinary-store',[],{storage:new LocalStorage(),enableSync:false});
   assert(replacement.setComment(1,'different replacement draft',{save:false}));app.notes=replacement;
 }
 const payload=sp.takePendingSavePayload();
 if(mode==='unverified-primary'||mode==='other-pending'){
  assert.equal(payload,null);assert(sp.hasPendingSave());
 }else{
  assert(payload,'pre-debounce ordinary draft needs a handoff receipt');
  assert.equal(payload.pendingNotesMirror,true);assert.equal(payload.deferred,true);
  assert.deepEqual(decodeSessionSnapshot(payload.bytes).notes.comments,{'1':'old store pending draft'});
  assert.equal(decodeSessionSnapshot(payload.bytes).bookmarks,undefined);
  const prior=mode==='overlap'?{'1':'prior confirmed memo'}:mode==='disjoint'?{'2':'prior unrelated memo'}:null;
  let persisted=prior?encodeSessionSnapshot({version:SESSION_SCHEMA_VERSION,binaryKey:key,notes:{comments:prior},
    bookmarks:[{addr:'0x5',name:'Prior ordinary bookmark',note:'retain'}]}).bytes:null;
  const original=persisted;let reads=0,writes=0;
  const client={get:async()=>{reads++;return persisted},put:async(shard,key,bytes)=>{writes++;persisted=bytes}};
  const bridge=Object.create(V6Workbench.prototype);Object.assign(bridge,{sessionPersistence:sp,_openSessionClient:async()=>true});
  await bridge._writeDetachedSession(payload,client);
  assert.equal(reads,1);assert.equal(writes,mode==='overlap'?0:1);
  if(mode==='overlap')assert.equal(persisted,original);
  else{
   const saved=decodeSessionSnapshot(persisted);
   assert.deepEqual(saved.notes.comments,{'1':'old store pending draft',...(prior||{})});
   if(prior)assert.deepEqual(saved.bookmarks,[{addr:'0x5',name:'Prior ordinary bookmark',note:'retain'}]);
  }
 }
 assert.equal(await notes.confirmPrimarySave(),false);assert.equal(notes.comment(1),'old store pending draft');
 if(replacement){assert.equal(replacement.comment(1),'different replacement draft');replacement.dispose();}
 sp.dispose();notes.dispose();
});

// #10298 REG-SESSION-ONLY-OWNER: the primary seed guard and session ownership
// are separate. The absent adapter has no key to overwrite, but a real
// unreadable/unknown primary must never silently become a session-only owner.
for(const mode of ['explicit-disabled','explicit-disabled-sync','unkeyed','implicit-absent','implicit-denied','read-denied','checked-empty'])test('REG-SESSION-ONLY-OWNER: '+mode,async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 const allowed=mode==='explicit-disabled'||mode==='unkeyed';
 const storage=new LocalStorage();
 if(mode==='read-denied')storage.getItem=()=>{throw Error('primary denied')};
 let notes,sp;
 try{
  Object.defineProperty(globalThis,'localStorage',mode==='implicit-denied'?
   {configurable:true,get(){throw Error('primary getter denied')}}:
   {configurable:true,value:undefined});
  const opts={enableSync:mode==='explicit-disabled-sync'};
  if(mode==='explicit-disabled'||mode==='explicit-disabled-sync')opts.storage=null;
  if(mode==='read-denied'||mode==='checked-empty')opts.storage=storage;
  notes=new NoteStore(mode==='unkeyed'?null:'ordinary-session-only-primary',[],opts);
  assert.equal(notes.hasSessionOnlyNotesMirror,allowed);
  if(allowed)assert.equal(await notes.confirmPrimarySave(),false,'an empty unbacked store has no primary receipt');
  const unknown=mode==='implicit-absent'||mode==='implicit-denied'||mode==='read-denied'||mode==='explicit-disabled-sync';
  assert.equal(notes.canRestoreNotesFromMirror,!unknown);
  assert.equal(notes.canCaptureNotesMirror,!unknown);
  const key='ordinary-session-only-owner';
  sp=new HexDbSessionPersistence({app:{notes},eventTarget:null});
  sp.attachBinary(key);
  notes.setComment(1,'pending sample draft',{save:false});
  assert.equal(notes.canRestoreNotesFromMirror,false);
  // Distinct from the ordinary pending-memo route: a bookmark change must
  // not bypass a real primary's outstanding memo receipt.
  const bookmarks=new BookmarkStore();
  sp._app.bookmarks=bookmarks;
  sp.attachBinary(key);
  bookmarks.toggle(5n,{name:'New sample bookmark'});
  const previous={version:SESSION_SCHEMA_VERSION,binaryKey:key,
   notes:{comments:{'1':'older sample note','2':'unrelated sample note'}}};
  const payload=sp.takePendingSavePayload();
  if(allowed){
   assert(payload);assert.equal(payload.sessionOnlyNotes,true);
   assert.equal(payload.canRestoreNotesFromMirror,false);
   assert.equal(payload.pendingNotesMirror,false);
   const merged=decodeSessionSnapshot(sp.mergePendingSave(payload,previous));
   assert.deepEqual(merged.notes.comments,{'1':'pending sample draft','2':'unrelated sample note'});
   assert.equal(merged.bookmarks.length,1);
  }else{
   assert.equal(payload,null);
   assert(sp.hasPendingSave());
  }
  sp.applySessionSnapshot(previous);
  assert.equal(notes.comment(1),'pending sample draft');
  assert.equal(notes.comment(2),allowed?'unrelated sample note':null);
  assert.equal(notes.dirty,true);
  assert.equal(await notes.confirmPrimarySave(),false);
  assert.equal(await notes.confirmPrimarySave({commentAddr:1}),false);
 }finally{
  sp?.dispose();notes?.dispose();
  if(descriptor)Object.defineProperty(globalThis,'localStorage',descriptor);
  else delete globalThis.localStorage;
 }
});

test('REG-SESSION-ONLY-OWNER: ambient adapter reappearance is not a confirmed primary miss',()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 const id='sample-returned-primary',storage=new LocalStorage();
 let seeded,notes,sp;
 try{
  seeded=new NoteStore(id,[],{storage,enableSync:false});
  seeded.setComment(2,'confirmed sample note',{save:false});
  assert(seeded.save({replace:true}));
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:undefined});
  notes=new NoteStore(id,[],{enableSync:false});
  assert.equal(notes.canRestoreNotesFromMirror,false);
  assert.equal(notes.canCaptureNotesMirror,false);
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  assert.equal(notes.canRestoreNotesFromMirror,false);
  assert.equal(notes.canCaptureNotesMirror,false);
  sp=new HexDbSessionPersistence({app:{notes},eventTarget:null});
  sp.attachBinary('sample-returned-owner');
  sp.applySessionSnapshot({version:SESSION_SCHEMA_VERSION,binaryKey:'sample-returned-owner',
   notes:{comments:{'2':'older backup note'}}});
  assert.equal(notes.comment(2),null);
  notes.load();
  assert.equal(notes.comment(2),'confirmed sample note');
  assert.equal(notes.hasAuthoritativeNoteSnapshot,true);
  assert.equal(notes.canCaptureNotesMirror,true);
  assert.equal(notes.canRestoreNotesFromMirror,false);
 }finally{
  sp?.dispose();notes?.dispose();seeded?.dispose();
  if(descriptor)Object.defineProperty(globalThis,'localStorage',descriptor);
  else delete globalThis.localStorage;
 }
});

// #10298 REG-SESSION-ONLY-BACKUP-READ: this owner has no primary adapter;
// neither an active nor detached backup may overwrite an unreadable record.
for(const detached of [false,true])for(const mode of ['absent','disjoint','missing-get','read-denied','corrupt','foreign','unkeyed'])
test('REG-SESSION-ONLY-BACKUP-READ: '+(detached?'detached':'active')+' / '+mode,async()=>{
 const {V6Workbench}=await import('../js/ui/v6-workbench-bridge.js');
 const key='sample-only-owner',notes=new NoteStore('sample-only-primary',[],{storage:null,enableSync:false});
 const prior={version:SESSION_SCHEMA_VERSION,binaryKey:mode==='foreign'?'other-owner':mode==='unkeyed'?undefined:key,
  notes:{comments:{'2':'prior unrelated sample note'}},bookmarks:[{addr:'0x5',name:'Prior sample bookmark',note:'retain'}]};
 let durable=mode==='absent'?null:mode==='corrupt'?new Uint8Array([1,2,3]):encodeSessionSnapshot(prior).bytes;
 const original=durable;
 let gets=0,puts=0;
 const client={get:async()=>{gets++;if(mode==='read-denied')throw Error('backup read denied');return durable},
  put:async(_shard,_key,bytes)=>{puts++;durable=bytes}};
 if(mode==='missing-get')delete client.get;
 const sp=new HexDbSessionPersistence({app:{notes},eventTarget:null,getHexdb:()=>client});
 try{
  sp.attachBinary(key);
  notes.setComment(1,'pending sample note',{save:false});
  const allowed=mode==='absent'||mode==='disjoint';
  if(detached){
   const payload=sp.takePendingSavePayload();
   assert(payload?.sessionOnlyNotes);assert.equal(payload.deferred,false);
   const bridge=Object.assign(Object.create(V6Workbench.prototype),{
    sessionPersistence:sp,_openSessionClient:async()=>true});
   if(mode==='read-denied')await assert.rejects(bridge._writeDetachedSession(payload,client),/backup read denied/);
   else await bridge._writeDetachedSession(payload,client);
  }else{
   const result=await sp.flush();
   assert.equal(result.ok,allowed);
   if(!allowed){
    assert.equal(result.reason,'notes_mirror_not_ready');assert(sp.hasPendingSave());
    assert.equal(sp.lastSaveError?.reason,'notes_mirror_not_ready');
   }
  }
  assert.equal(gets,mode==='missing-get'?0:1);
  assert.equal(puts,allowed?1:0);
  if(allowed){
   const saved=decodeSessionSnapshot(durable);
   assert.equal(saved.notes.comments['1'],'pending sample note');
   if(mode==='disjoint'){
    assert.equal(saved.notes.comments['2'],'prior unrelated sample note');
    assert.equal(saved.bookmarks[0]?.name,'Prior sample bookmark');
   }
  }else assert.equal(durable,original);
  assert.equal(notes.comment(1),'pending sample note');
  assert.equal(notes.dirty,true);
  assert.equal(await notes.confirmPrimarySave(),false);
 }finally{sp.dispose();notes.dispose();}
});

test('REG-SESSION-ONLY-BACKUP-READ: started backup retains its old owner during a delayed read and detach',async()=>{
 const {V6Workbench}=await import('../js/ui/v6-workbench-bridge.js');
 const notes=new NoteStore('sample-started-owner',[],{storage:null,enableSync:false});
 const app={notes,bookmarks:new BookmarkStore()};
 let current=null,hold=false,enter,release;
 const reached=new Promise(r=>enter=r),gate=new Promise(r=>release=r),ops=[];
 const client={
  async open({binaryKey}){current=binaryKey},
  async get(){if(hold){enter();await gate}return null},
  async put(_shard,_key,bytes){const snapshot=decodeSessionSnapshot(bytes);ops.push(['put',current,snapshot.binaryKey,snapshot.notes.comments['1']])},
  async close(){ops.push(['close',current]);current=null},
 };
 const bridge=new V6Workbench(app,{hexdb:client,sessionEventTarget:null});
 try{
  bridge.onBinaryReady({sha256:'sample-started',sliceIndex:0});
  await new Promise(r=>setTimeout(r,0));await bridge._hexdbLifecycleChain;
  hold=true;
  notes.setComment(1,'old owner sample draft',{save:false});
  const saving=bridge.flushSessionPersistence();
  await reached;
  bridge.detach();
  release();
  assert.equal((await saving).ok,true);
  await bridge._hexdbLifecycleChain;
  assert.deepEqual(ops,[['put','sample-started|0|','sample-started|0|','old owner sample draft'],['close','sample-started|0|']]);
 }finally{release();bridge.dispose();notes.dispose();}
});

test('REG-SESSION-ONLY-BACKUP-READ: unordered direct read cannot overwrite a newer save',async()=>{
 const notes=new NoteStore('sample-direct-generation',[],{storage:null,enableSync:false});
 let enter,release,reads=0,puts=0,durable=null;
 const reached=new Promise(r=>enter=r),gate=new Promise(r=>release=r);
 const client={get:async()=>{if(++reads===1){enter();await gate}return durable},
  put:async(_shard,_key,bytes)=>{puts++;durable=bytes}};
 const sp=new HexDbSessionPersistence({app:{notes},eventTarget:null,getHexdb:()=>client});
 try{
  sp.attachBinary('sample-direct-generation-owner');
  notes.setComment(1,'first sample draft',{save:false});
  const first=sp.flush();
  await reached;
  notes.setComment(1,'newer sample draft',{save:false});
  assert((await sp.flush()).ok);
  release();
  assert.equal((await first).ok,false);
  assert.equal(puts,1);
  assert.equal(decodeSessionSnapshot(durable).notes.comments['1'],'newer sample draft');
  assert.equal(notes.comment(1),'newer sample draft');
  assert.equal(sp.hasPendingSave(),false);
  assert.equal(await notes.confirmPrimarySave(),false);
 }finally{release();sp.dispose();notes.dispose();}
});

// REG-SESSION-PREATTACH-DELETE (#10298): a session-only owner can be edited
// before the persistence listener starts. Merging the old backup must respect
// those deletes without discarding other keys or a subsequently recreated note.
for (const detached of [false, true]) test('REG-SESSION-PREATTACH-DELETE: ' + (detached ? 'detached' : 'active'), async () => {
  const { V6Workbench } = await import('../js/ui/v6-workbench-bridge.js');
  const key = 'ordinary-preattach', draft = { save: false };
  const notes = new NoteStore(key, [], { storage: null, enableSync: false });
  const prior = { version: SESSION_SCHEMA_VERSION, binaryKey: key, notes: {
    comments: { 1: 'remove', 2: 'keep', 3: 'old' }, names: { 1: 'old_name' },
    types: { '1:ret': 'int' }, vars: { '1:v0': 'old_var' },
  } };
  let durable = encodeSessionSnapshot(prior).bytes;
  const client = { get: async () => durable, put: async (_shard, _key, bytes) => { durable = bytes; } };
  const sp = new HexDbSessionPersistence({ app: { notes }, eventTarget: null, getHexdb: () => client });
  try {
    notes.setComment(1, '', draft);
    notes.setComment(3, '', draft);
    notes.setName(1, '', draft);
    notes.setType(1, 'ret', '', draft);
    notes.setVarName(1, 'v0', '', draft);
    sp.attachBinary(key);
    await sp.restoreForBinary(key);
    assert.equal(notes.comment(1), null);
    notes.setComment(3, 'recreated', draft);
    notes.setComment(4, 'new', draft);
    if (detached) {
      const payload = sp.takePendingSavePayload();
      assert.ok(payload.sessionOnlyNotes);
      const bridge = Object.assign(Object.create(V6Workbench.prototype), {
        sessionPersistence: sp, _openSessionClient: async () => true,
      });
      await bridge._writeDetachedSession(payload, client);
    } else assert.equal((await sp.flush()).ok, true);
    const saved = decodeSessionSnapshot(durable);
    assert.deepEqual(saved.notes.comments, { 2: 'keep', 3: 'recreated', 4: 'new' });
    for (const [section, id] of [['comments', '1'], ['names', '1'], ['types', '1:ret'], ['vars', '1:v0']]) {
      assert.deepEqual(saved.tombstones[section], [id]);
      assert.ok(!Object.hasOwn(saved.notes[section], id));
    }
  } finally { sp.dispose(); notes.dispose(); }
});

// #10298: unlike session-only notes, unconfirmed memos must reject a conflicting prior backup.
for(const detached of [false,true]) test('REG-PENDING-PREATTACH-DELETE: '+(detached?'detached':'active'),async()=>{
  const {V6Workbench}=await import('../js/ui/v6-workbench-bridge.js');
  const key='pending-delete',notes=new NoteStore(key,[],{storage:new LocalStorage(),enableSync:false});
  const prior=encodeSessionSnapshot({version:SESSION_SCHEMA_VERSION,binaryKey:key,notes:{comments:{1:'old'}}}).bytes;
  let writes=0;
  const client={get:async()=>prior,put:async()=>{writes++;}};
  const sp=new HexDbSessionPersistence({app:{notes},eventTarget:null,getHexdb:()=>client});
  try{
    notes.setComment(1,'',{save:false});
    sp.attachBinary(key);
    notes.setComment(2,'current',{save:false});
    assert.equal(notes.canCapturePendingNotesMirror,true);
    if(detached){
      const payload=sp.takePendingSavePayload();
      assert.ok(payload.pendingNotesMirror);
      const bridge=Object.assign(Object.create(V6Workbench.prototype),{
        sessionPersistence:sp,_openSessionClient:async()=>true});
      await bridge._writeDetachedSession(payload,client);
    }else{
      assert.equal((await sp.flush()).ok,false);
      assert.ok(sp.hasPendingSave());
    }
    assert.equal(writes,0);
    assert.equal(notes.comment(1),null);
  }finally{sp.dispose();notes.dispose();}
});
