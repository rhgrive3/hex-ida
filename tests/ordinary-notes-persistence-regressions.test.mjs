// Ordinary user memo regressions for confirmed storage failures and recovery.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NoteStore } from '../js/names.js';
class Storage {
  data = new Map();
  fault = null;
  getItem(k) { if (this.fault?.('get', k)) throw Error('read denied'); return this.data.get(k) ?? null; }
  setItem(k,v) { if (this.fault?.('put', k)) throw new DOMException('write denied','QuotaExceededError'); this.data.set(k,String(v)); }
  removeItem(k) { this.data.delete(k); }
  get length() { if (this.fault?.('length','')) throw Error('enumeration denied'); return this.data.size; }
  key(i) { return [...this.data.keys()][i] ?? null; }
}
const id = 'ordinary-memos', base = 'hex.notes.' + id, delta = k => base + '.delta.comments.' + k;
function notes(storage, options={}) { return new NoteStore(id,[], {storage,enableSync:false,...options}); }

// A failed callback is not an instruction to persist its partial ordinary
// memo edits. Keep the drafts in memory, like transactionAsync, for retry.
for(const mode of ['sync','nested','async'])test('REG-ORDINARY-TRANSACTION-THROW: '+mode+' callback failure retains unconfirmed drafts',async()=>{
  const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'confirmed memo'));
  const prior=new Map(storage.data),failure=new Error('ordinary callback interrupted');
  const edit=()=>{assert(a.setComment(1,'unfinished memo'));};
  if(mode==='async')await assert.rejects(a.transactionAsync(async()=>{edit();throw failure;}),e=>e===failure);
  else assert.throws(()=>a.transaction(()=>{
    edit();
    if(mode==='nested')a.transaction(()=>{assert(a.setComment(2,'inner unfinished memo'));throw failure;});
    throw failure;
  }),e=>e===failure);
  assert.equal(a._transactionDepth,0);assert.equal(a.dirty,true);
  assert.deepEqual(storage.data,prior);assert.equal(a.comment(1),'unfinished memo');
  assert.equal(a.comment(2),mode==='nested'?'inner unfinished memo':null);
  assert.equal(await a.confirmPrimarySave(),false);
  const fresh=notes(storage);assert.equal(fresh.comment(1),'confirmed memo');assert.equal(fresh.comment(2),null);
  assert(a.save());assert.equal(await a.confirmPrimarySave(),true);
  const retried=notes(storage);assert.equal(retried.comment(1),'unfinished memo');
  assert.equal(retried.comment(2),mode==='nested'?'inner unfinished memo':null);
  [a,fresh,retried].forEach(n=>n.dispose());
});
for(const caught of [false,true])test('REG-ORDINARY-TRANSACTION-THROW: successful outer callback commits once'+(caught?' after catching inner exception':''),async()=>{
  const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'confirmed memo'));
  const prior=new Map(storage.data),failure=new Error('handled inner exception'),save=a.save.bind(a);let saves=0;
  a.save=(...args)=>{saves++;return save(...args);};
  const result=a.transaction(()=>{
    assert(a.setComment(1,'outer memo'));
    try{a.transaction(()=>{assert(a.setComment(2,'inner memo'));if(caught)throw failure;});}
    catch(e){assert.equal(e,failure);assert.equal(caught,true);}
    assert.deepEqual(storage.data,prior);return 'explicit outer success';
  });
  assert.equal(result,'explicit outer success');assert.equal(saves,1);assert.equal(a._transactionDepth,0);
  assert.equal(await a.confirmPrimarySave(),true);
  const fresh=notes(storage);assert.equal(fresh.comment(1),'outer memo');assert.equal(fresh.comment(2),'inner memo');
  [a,fresh].forEach(n=>n.dispose());
});

for (const fault of ['base','delta','enumeration']) test('REG-ORDINARY-COMPACTION: preserves confirmed peer on '+fault+' read failure', () => {
  const storage=new Storage(), a=notes(storage);
  assert(a.setComment(1,'confirmed'));
  const b=notes(storage); assert(b.setComment(2,'peer confirmed'));
  a.setComment(3,'draft',{save:false}); const before=new Map(storage.data);
  storage.fault=(op,k)=>fault==='base'?op==='get'&&k===base:fault==='delta'?op==='get'&&k===delta(2):op==='length';
  assert.equal(a.save(),false,'unreadable durable source must not be compacted');
  assert.deepEqual(storage.data,before); assert.equal(a.comment(3),'draft');
  storage.fault=null; assert(a.save());
  const c=notes(storage); assert.equal(c.comment(2),'peer confirmed'); assert.equal(c.comment(3),'draft');
  [a,b,c].forEach(n=>n.dispose());
});
test('REG-ORDINARY-CLEAR: stale local point edit is not falsely confirmed', async () => {
  const storage=new Storage(), a=notes(storage); assert(a.setComment(1,'old'));
  const b=notes(storage); assert(b.clear({durable:true}));
  assert.equal(a.setComment(2,'new draft'),false); assert.equal(await a.confirmPrimarySave({commentAddr:2}),false);
  const c=notes(storage); assert.equal(c.comment(1),null); assert.equal(c.comment(2),null);
  assert.equal(a.comment(2),'new draft');
  assert(a.save()); const d=notes(storage); assert.equal(d.comment(1),null); assert.equal(d.comment(2),'new draft');
  [a,b,c,d].forEach(n=>n.dispose());
});
for(const route of ['storage','broadcast']) test('REG-ORDINARY-NOTICE: delayed '+route+' delta cannot replace newer confirmed memo', () => {
  const storage=new Storage(), a=notes(storage); assert(a.setComment(1,'initial'));
  let message; const b=notes(storage,{enableSync:true,broadcastChannel:{addEventListener(){},removeEventListener(){},postMessage:m=>{message=m}}});
  assert(b.setComment(1,'older')); const old=storage.getItem(delta(1)), oldMessage=message;
  // A intentionally replaces the observed older value. The later replay is
  // the delayed duplicate, not an unobserved competing edit (tested below).
  if(route==='storage')a._handleStorageEvent({key:delta(1),newValue:old});
  else a._handleBroadcastMessage(oldMessage);
  assert.equal(a.comment(1),'older');
  assert(a.setComment(1,'newer confirmed'));
  if(route==='storage')a._handleStorageEvent({key:delta(1),newValue:old});
  else a._handleBroadcastMessage(oldMessage);
  assert.equal(a.comment(1),'newer confirmed'); const c=notes(storage);assert.equal(c.comment(1),'newer confirmed');
  [a,b,c].forEach(n=>n.dispose());
});
test('REG-ORDINARY-NOTICE: delayed clear cannot replace newer saved generation', () => {
  const storage=new Storage(), a=notes(storage); assert(a.setComment(1,'old'));
  let message;const b=notes(storage,{enableSync:true,broadcastChannel:{addEventListener(){},removeEventListener(){},postMessage:m=>{message=m}}});
  assert(b.clear({durable:true}));const old=storage.getItem(base),oldMessage=message;
  a._handleStorageEvent({key:base,newValue:old});assert(a.setComment(2,'new confirmed'));
  a._handleBroadcastMessage(oldMessage); a._handleStorageEvent({key:base,newValue:old});
  assert.equal(a.comment(2),'new confirmed');const c=notes(storage);assert.equal(c.comment(2),'new confirmed');
  [a,b,c].forEach(n=>n.dispose());
});
test('REG-ORDINARY-RECEIPT: unrelated successful memo retains earlier failed draft and error', async()=>{
  const storage=new Storage(), a=notes(storage);a.setComment(1,'old');a.setComment(2,'old B');
  storage.fault=(op,k)=>op==='put'&&k===delta(1);
  assert.equal(a.setComment(1,'draft'),false);storage.fault=null;
  assert(a.setComment(2,'new B'));assert.equal(await a.confirmPrimarySave({commentAddr:2}),true);
  assert.equal(a.dirty,true);assert(a.lastSaveError);assert.equal(await a.confirmPrimarySave({commentAddr:1}),false);assert.equal(await a.confirmPrimarySave(),false);
  const c=notes(storage);assert.equal(c.comment(1),'old');assert.equal(c.comment(2),'new B');
  assert(a.setComment(1,'draft'));assert.equal(await a.confirmPrimarySave(),true);assert.equal(a.lastSaveError,null);
  [a,c].forEach(n=>n.dispose());
});
test('REG-ORDINARY-IMPORT: first ordinary memo batch checks initial recovery state once', async()=>{
  const idb={loadStore:async()=>({found:false,meta:null,entries:{comments:new Map()}}),seedIfMissing:async()=>({seeded:false,primaryPresent:false,revision:0}),replaceStore:async()=>({revision:1})};
  const n=notes(new Storage(),{idb});
  await n.hydrateFromIdb({migrate:false});
  let visits=0;const old=n._localDirty.values.bind(n._localDirty); n._localDirty.values=function*(){for(const item of old()){visits++;yield item}};
  const count=1000, comments=Object.fromEntries(Array.from({length:count},(_,i)=>[i+1,'ordinary memo '+i]));
  assert.equal(n.fromJSON(JSON.stringify({id,v:2,comments})),count);
  assert(visits<=count*3,'expected linear processing, visited '+visits+' preceding rows');
  n.dispose();
});
test('REG-ORDINARY-EMPTY-RETRY: confirmed empty recovery clears only a completed read failure', async()=>{
  let reads=0, errors=0, successes=0;
  const idb={loadStore:async()=>{if(reads++===0)throw {code:'IDB_ERROR',message:'read failed'};return{found:false,meta:null,entries:{comments:new Map()}}}};
  const n=notes(new Storage(),{idb,onSaveError:()=>errors++,onSaveSuccess:()=>successes++});
  assert((await n.hydrateFromIdb()).error);
  assert.equal(await n.confirmPrimarySave(),false);
  const retry=await n.hydrateFromIdb();assert.equal(retry.found,false);
  assert(n.canCaptureNotesMirror);assert.equal(n.lastSaveError,null);assert.equal(await n.confirmPrimarySave(),true);
  assert.equal(errors,1);assert.equal(successes,1);n.dispose();
});
test('REG-ORDINARY-FALLBACK-PRIMARY: only a confirmed missing local primary may adopt an automatic project mirror', ()=>{
  const storage=new Storage(), a=notes(storage);
  assert(a.canRestoreNotesFromMirror);assert(a.canCaptureNotesMirror);
  assert(a.setComment(1,'primary'));
  assert(a.hasAuthoritativeNoteSnapshot);assert.equal(a.canRestoreNotesFromMirror,false);assert(a.canCaptureNotesMirror);
  const b=notes(storage);assert(b.hasAuthoritativeNoteSnapshot);assert.equal(b.canRestoreNotesFromMirror,false);
  assert(b.clear({durable:true}));
  const tomb=notes(storage);assert(tomb.hasAuthoritativeNoteSnapshot);assert.equal(tomb.canRestoreNotesFromMirror,false);
  storage.setItem(base,'{broken');
  const damaged=notes(storage);assert.equal(damaged.canRestoreNotesFromMirror,false);assert.equal(damaged.canCaptureNotesMirror,false);
  [a,b,tomb,damaged].forEach(n=>n.dispose());
});
test('REG-ORDINARY-COMPACTION: confirmed clear can recover from stale malformed overlay cleanup failure',()=>{
 const storage=new Storage(), a=notes(storage);assert(a.setComment(1,'old'));
 storage.setItem(delta(9),'{malformed stale row');
 const remove=storage.removeItem.bind(storage);storage.removeItem=k=>{if(k===delta(9))throw Error('cleanup denied');return remove(k)};
 assert(a.clear({durable:true}));storage.removeItem=remove;
 assert(a.setComment(2,'new memo'));
 const b=notes(storage);assert.equal(b.comment(1),null);assert.equal(b.comment(2),'new memo');
 assert.equal(storage.getItem(delta(9)),null);[a,b].forEach(n=>n.dispose());
});
test('REG-ORDINARY-LEGACY-RECOVERY: unresolved migration conflict survives reopen and exports preserved memo copy',async()=>{
 const storage=new Storage(), legacy=notes(storage);assert(legacy.setComment(1,'old primary'));
 let saved=null,rev=0;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:rev},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
    assert(guard()); saved=new Map(Object.entries(snapshot.comments));rev++;
    assert(legacy.setComment(1,'new legacy source'));assert(legacy.setComment(2,'new legacy memo'));
    return {seeded:true,primaryPresent:true,revision:rev};
  },
 };
 const events=[];const a=notes(storage,{idb,onSaveError:e=>events.push(e)});
 const migrated=await a.hydrateFromIdb();assert(migrated.error?.recoveryRequired);assert(a.legacyMigrationRecoveryError);
 assert.equal(a.comment(1),'old primary');assert.equal(a.comment(2),null);
 const freshEvents=[], b=notes(storage,{idb,onSaveError:e=>freshEvents.push(e)});
 await b.hydrateFromIdb();assert(b.legacyMigrationRecoveryError);assert.equal(freshEvents.at(-1)?.code,'LEGACY_MIGRATION_RECOVERY');
 assert.equal(await b.confirmPrimarySave(),true,'primary receipt remains independent of legacy reminder');
 const recovery=JSON.parse(b.legacyMemoRecoveryBackup());assert.deepEqual(recovery.comments,{'1':'new legacy source','2':'new legacy memo'});
 const original=new Map(storage.data);
 assert(b.acknowledgeLegacyMigrationRecovery());assert.equal(b.legacyMigrationRecoveryError,null);
 for(const [k,v] of original)if(k.startsWith(base))assert.equal(storage.getItem(k),v,'acknowledgement cannot remove legacy data');
 const c=notes(storage,{idb});await c.hydrateFromIdb();assert.equal(c.legacyMigrationRecoveryError,null);
 [legacy,a,b,c].forEach(n=>n.dispose());
});
test('REG-ORDINARY-LEGACY-RECOVERY: marker write failure remains visible in session and leaves copies intact',async()=>{
 const storage=new Storage(), legacy=notes(storage);assert(legacy.setComment(1,'old primary'));
 let saved;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
    assert(guard());saved=new Map(Object.entries(snapshot.comments));
    assert(legacy.setComment(1,'new legacy source'));
    return {seeded:true,primaryPresent:true,revision:1};
  },
 };
 const marker='hex.notes-migration-recovery.v1:'+id;
 storage.fault=(op,key)=>op==='put'&&key===marker;
 const events=[];const a=notes(storage,{idb,onSaveError:e=>events.push(e)});
 const result=await a.hydrateFromIdb();
 assert.equal(result.error.code,'LEGACY_MIGRATION_RECOVERY_VOLATILE');
 assert.equal(events.at(-1).code,result.error.code);assert.equal(storage.getItem(marker),null);
 assert.equal(saved.get('1'),'old primary');
 assert.equal(JSON.parse(a.legacyMemoRecoveryBackup()).comments['1'],'new legacy source');
 storage.fault=null;const b=notes(storage,{idb});await b.hydrateFromIdb();
 assert.equal(b.legacyMigrationRecoveryError,null,'cannot claim the marker persisted');
 assert.equal(b.comment(1),'old primary');
 assert.equal(legacy.comment(1),'new legacy source');
 [legacy,a,b].forEach(n=>n.dispose());
});
test('REG-ORDINARY-LEGACY-RECOVERY: successful unrelated save does not clear recovery reminder',async()=>{
 const {App}=await import('../js/app.js');
 const {formatProjectError}=await import('../js/project/errors.js');
 const error={code:'LEGACY_MIGRATION_RECOVERY',recoveryRequired:true};
 const app=Object.create(App.prototype);
 app.notes={lastSaveError:null,legacyMigrationRecoveryError:error};
 app._saveErrorActive=true;app._lastSaveError=error;
 app._clearSaveError();
 assert.equal(app._saveErrorActive,true);assert.equal(app._lastSaveError,error);
 app.notes.legacyMigrationRecoveryError=null;app._clearSaveError();
 assert.equal(app._saveErrorActive,false);
 for(const lang of ['en','ja']) {
  const persistent=formatProjectError(error,lang);
  const volatile=formatProjectError({code:'LEGACY_MIGRATION_RECOVERY_VOLATILE'},lang);
  assert.notEqual(persistent,volatile);
  assert.doesNotMatch(persistent,/LEGACY_MIGRATION_RECOVERY/);
  assert.doesNotMatch(volatile,/LEGACY_MIGRATION_RECOVERY/);
 }
});
async function migrationConflictFixture() {
 const storage=new Storage(),legacy=notes(storage);assert(legacy.setComment(1,'original'));
 let saved;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
   assert(guard());saved=new Map(Object.entries(snapshot.comments));assert(legacy.setComment(1,'peer confirmed'));
   return {seeded:true,primaryPresent:true,revision:1};
  },
 };
 const a=notes(storage,{idb});assert.equal((await a.hydrateFromIdb()).error.code,'LEGACY_MIGRATION_RECOVERY');
 return {storage,legacy,a,idb};
}
test('REG-ORDINARY-LEGACY-RECOVERY: denied marker read remains unverified and retries without changing primary receipt',async()=>{
 const {storage,legacy,a,idb}=await migrationConflictFixture();
 const marker='hex.notes-migration-recovery.v1:'+id;
 const events=[];storage.fault=(op,k)=>op==='get'&&k===marker;
 const b=notes(storage,{idb,onSaveError:e=>events.push(e.code)});
 await b.hydrateFromIdb();
 assert.equal(b.legacyMigrationRecoveryError.code,'LEGACY_MIGRATION_RECOVERY_READ');
 assert.equal(events.at(-1),'LEGACY_MIGRATION_RECOVERY_READ');assert.equal(await b.confirmPrimarySave(),true);
 assert.equal(b.legacyMemoRecoveryBackup(),null);assert.equal(b.acknowledgeLegacyMigrationRecovery(),false);
 storage.fault=null;
 const backup=JSON.parse(b.legacyMemoRecoveryBackup());
 assert.deepEqual(backup.comments,{'1':'peer confirmed'});
 assert.equal(b.legacyMigrationRecoveryError.code,'LEGACY_MIGRATION_RECOVERY');
 assert(b.acknowledgeLegacyMigrationRecovery());assert.equal(storage.getItem(marker),null);
 [legacy,a,b].forEach(n=>n.dispose());
});
test('REG-ORDINARY-LEGACY-RECOVERY: copy changing during read or before acknowledgment requires a new verified snapshot',async()=>{
 const {storage,legacy,a,idb}=await migrationConflictFixture();
 const marker='hex.notes-migration-recovery.v1:'+id;
 const b=notes(storage,{idb});await b.hydrateFromIdb();
 const originalGet=storage.getItem.bind(storage);let hit=false;
 storage.getItem=k=>{
  const value=originalGet(k);
  if(!hit&&k===base){hit=true;assert(legacy.save());assert(legacy.setComment(2,'new peer confirmed'));}
  return value;
 };
 assert.equal(b.legacyMemoRecoveryBackup(),null);
 storage.getItem=originalGet;
 assert.equal(b.acknowledgeLegacyMigrationRecovery(),false);assert.equal(storage.getItem(marker),'pending');
 assert.deepEqual(JSON.parse(b.legacyMemoRecoveryBackup()).comments,{'1':'peer confirmed','2':'new peer confirmed'});
 assert(legacy.setComment(3,'latest peer confirmed'));
 assert.equal(b.acknowledgeLegacyMigrationRecovery(),false);assert.equal(storage.getItem(marker),'pending');
 const backup=JSON.parse(b.legacyMemoRecoveryBackup());assert.equal(backup.comments[3],'latest peer confirmed');
 assert(b.acknowledgeLegacyMigrationRecovery());assert.equal(storage.getItem(marker),null);
 const fresh=notes(storage);assert.deepEqual(Object.fromEntries(fresh.comments),backup.comments);
 [legacy,a,b,fresh].forEach(n=>n.dispose());
});

test('REG-ORDINARY-LEGACY-RECOVERY: denied localStorage property is not a confirmed absent marker',async()=>{
 const {storage,legacy,a,idb}=await migrationConflictFixture();
 const original=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 let b;
 try {
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw new DOMException('ordinary property denied','SecurityError')}});
  const events=[];
  b=new NoteStore(id,[],{idb,enableSync:false,onSaveError:e=>events.push(e.code)});
  await b.hydrateFromIdb();
  assert.equal(b.legacyMigrationRecoveryError?.code,'LEGACY_MIGRATION_RECOVERY_READ');
  assert.equal(events.at(-1),'LEGACY_MIGRATION_RECOVERY_READ');
  assert.equal(await b.confirmPrimarySave(),true);
  assert.equal(b.legacyMemoRecoveryBackup(),null);
  assert.equal(b.acknowledgeLegacyMigrationRecovery(),false);
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  assert.deepEqual(JSON.parse(b.legacyMemoRecoveryBackup()).comments,{'1':'peer confirmed'});
  assert.equal(b.legacyMigrationRecoveryError?.code,'LEGACY_MIGRATION_RECOVERY');
  assert.equal(await b.confirmPrimarySave(),true);
 } finally {
  if(original)Object.defineProperty(globalThis,'localStorage',original);else delete globalThis.localStorage;
  [legacy,a,b].forEach(n=>n?.dispose());
 }
});

test('REG-ORDINARY-LEGACY-RETAINED: migration never deletes ordinary overlay and later legacy divergence is recoverable',async()=>{
 const storage=new Storage(), legacy=notes(storage);
 assert(legacy.setComment(1,'base'));assert(legacy.setComment(1,'confirmed overlay'));
 const raw=storage.getItem(delta(1));
 let attemptedRemoval=0;
 const remove=storage.removeItem.bind(storage);
 storage.removeItem=k=>{
  if(k===delta(1)){
   attemptedRemoval++;
   // This would reproduce the old check→delete window, overwriting
   // the key after its witness read but before the actual removal.
   assert(legacy.setComment(1,'peer at cleanup'));
  }
  remove(k);
 };
 let saved;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1,migratedFromLocalStorage:true},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
   assert(guard());saved=new Map(Object.entries(snapshot.comments));
   return {seeded:true,primaryPresent:true,revision:1};
  },
 };
 const a=notes(storage,{idb});
 assert.equal((await a.hydrateFromIdb()).migrated,true);
 assert.equal(a.legacyMigrationRecoveryError,null,'migration owner must not warn before writing its unchanged witness');
 assert.equal(attemptedRemoval,0,'ordinary legacy overlay must not enter destructive cleanup');
 assert.equal(storage.getItem(delta(1)),raw);
 assert.equal(saved.get('1'),'confirmed overlay');
 storage.removeItem=remove;
 const b=notes(storage,{idb});
 await b.hydrateFromIdb();
 assert.equal(b.legacyMigrationRecoveryError,null,'unchanged retained memo requires no warning');
 assert.equal(await b.confirmPrimarySave(),true);
 assert(legacy.setComment(1,'later peer confirmed'));
 b._handleStorageEvent({key:delta(1),newValue:storage.getItem(delta(1))});
 assert.equal(b.legacyMigrationRecoveryError?.code,'LEGACY_MIGRATION_RECOVERY');
 assert.equal(b.comment(1),'confirmed overlay');
 assert.equal(await b.confirmPrimarySave(),true);
 assert.deepEqual(JSON.parse(b.legacyMemoRecoveryBackup()).comments,{'1':'later peer confirmed'});
 const before=storage.getItem(delta(1));assert(b.acknowledgeLegacyMigrationRecovery());
 assert.equal(storage.getItem(delta(1)),before);
 const unchanged=notes(storage,{idb});await unchanged.hydrateFromIdb();
 assert.equal(unchanged.legacyMigrationRecoveryError,null);
 assert(legacy.setComment(2,'second later peer'));
 const reopened=notes(storage,{idb});await reopened.hydrateFromIdb();
 assert.equal(reopened.legacyMigrationRecoveryError?.code,'LEGACY_MIGRATION_RECOVERY');
 assert.deepEqual(JSON.parse(reopened.legacyMemoRecoveryBackup()).comments,{'1':'later peer confirmed','2':'second later peer'});
 [legacy,a,b,unchanged,reopened].forEach(n=>n.dispose());
});

test('REG-ORDINARY-LEGACY-RETAINED: durable migration flag exposes untracked source after witness and marker failure',async()=>{
 const storage=new Storage(), legacy=notes(storage);assert(legacy.setComment(1,'old memo'));
 let saved;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1,migratedFromLocalStorage:true},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
   assert(guard());saved=new Map(Object.entries(snapshot.comments));
   return{seeded:true,primaryPresent:true,revision:1};
  },
 };
 // Native storage may deny both metadata records after the primary seed.
 storage.fault=(op,k)=>op==='put'&&(k.startsWith('hex.notes-migration-retained.v1:')||k.startsWith('hex.notes-migration-recovery.v1:'));
 const a=notes(storage,{idb});
 const migrated=await a.hydrateFromIdb();assert.equal(migrated.migrated,true);
 assert.equal(migrated.error,undefined);assert.equal(a.legacyMigrationRecoveryError?.code,'LEGACY_MIGRATION_RECOVERY_VOLATILE');
 assert.equal(await a.confirmPrimarySave(),true);assert.equal(a.lastSaveError,null);
 assert.equal(storage.getItem('hex.notes-migration-retained.v1:'+id),null);
 assert.equal(storage.getItem('hex.notes-migration-recovery.v1:'+id),null);
 assert.equal(saved.get('1'),'old memo');
 assert(legacy.setComment(1,'new legacy memo'));
 storage.fault=null;
 const b=notes(storage,{idb});await b.hydrateFromIdb();
 assert.equal(b.legacyMigrationRecoveryError?.code,'LEGACY_MIGRATION_RECOVERY');
 assert.equal(await b.confirmPrimarySave(),true);
 assert.deepEqual(JSON.parse(b.legacyMemoRecoveryBackup()).comments,{'1':'new legacy memo'});
 assert(b.acknowledgeLegacyMigrationRecovery());
 const c=notes(storage,{idb});await c.hydrateFromIdb();assert.equal(c.legacyMigrationRecoveryError,null);
 [a,b,c,legacy].forEach(n=>n.dispose());
});

const journalPrefix='hex.ordinary-memo-receipt.v1:';
const recoveryRecords=n=>n.ordinaryMemoRecoveryRecords().records;
test('REG-ORDINARY-MEMO-JOURNAL: current peer confirmed between stale point preflight and write is recoverable',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'original'));
 const b=notes(storage),put=storage.setItem.bind(storage);
 let peerReceipt,peerRead;
 storage.setItem=(k,v)=>{
  if(k===delta(1)){
   storage.setItem=put;
   assert(b.save());assert(b.setComment(1,'peer confirmed'));
   peerReceipt=b.confirmPrimarySave({commentAddr:1});
   const peer=notes(storage);peerRead=peer.comment(1);peer.dispose();
  }
  return put(k,v);
 };
 assert.equal(a.setComment(1,'stale draft'),false);
 assert.equal(await peerReceipt,true);assert.equal(peerRead,'peer confirmed');
 const fresh=notes(storage);
 assert.equal(fresh.comment(1),'original','no automatic winner');
 assert.equal(fresh.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 assert.equal(await fresh.confirmPrimarySave(),false);
 assert.equal(fresh.canCaptureNotesMirror,false);
 const records=recoveryRecords(fresh);
 assert(records.some(r=>r.kind==='point'&&r.phase==='confirmed'&&r.after==='peer confirmed'&&r.conflict));
 assert(records.some(r=>r.kind==='point'&&r.phase==='pending'&&r.after==='stale draft'));
 [a,b,fresh].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: peer confirmed during compaction remains recoverable without guessed replay',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'base memo'));
 const b=notes(storage),put=storage.setItem.bind(storage);
 a.setComment(2,'local draft',{save:false});
 let peerReceipt;
 storage.setItem=(k,v)=>{
  if(k===base){
   storage.setItem=put;
   assert(b.setComment(3,'peer while compacting'));
   peerReceipt=b.confirmPrimarySave({commentAddr:3});
  }
  return put(k,v);
 };
 assert.equal(a.save(),false);assert.equal(await peerReceipt,true);
 const fresh=notes(storage);
 assert.equal(fresh.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 assert(recoveryRecords(fresh).some(r=>r.kind==='point'&&r.phase==='confirmed'&&r.after==='peer while compacting'));
 assert.equal(await fresh.confirmPrimarySave(),false);
 [a,b,fresh].forEach(n=>n.dispose());
});

for(const first of [true,false])test('REG-ORDINARY-MEMO-JOURNAL: unseen same-row peer is not retired by '+(first?'initial snapshot':'point edit'),async()=>{
 const storage=new Storage();
 const a=notes(storage);if(!first)assert(a.setComment(1,'original'));
 const b=notes(storage);assert(a.setComment(1,'peer confirmed'));
 assert.equal(b.setComment(1,'unobserved draft'),false);
 assert.equal(b.comment(1),'unobserved draft');assert(b.dirty);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'peer confirmed');
 const records=recoveryRecords(fresh);
 assert(records.some(r=>r.phase==='confirmed'&&(r.kind==='point'?r.after:r.after['1'])==='peer confirmed'));
 assert(records.some(r=>r.phase==='pending'&&(r.kind==='point'?r.after:r.after['1'])==='unobserved draft'));
 assert.equal(fresh.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 [a,b,fresh].forEach(n=>n.dispose());
});

for(const fault of ['admission','confirmation'])test('REG-ORDINARY-MEMO-JOURNAL: '+fault+' quota never provides a false primary receipt',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'old'));
 storage.fault=(op,k)=>op==='put'&&k.startsWith(journalPrefix)&&(fault==='admission'||k.endsWith(':confirmed'));
 assert.equal(a.setComment(1,'draft'),false);assert.equal(a.comment(1),'draft');
 assert.equal(await a.confirmPrimarySave(),false);
 const fresh=notes(storage);assert.equal(fresh.comment(1),fault==='admission'?'old':'draft');
 if(fault==='confirmation')assert(recoveryRecords(fresh).some(r=>r.phase==='pending'&&r.after==='draft'));
 storage.fault=null;fresh.dispose();a.dispose();
});

for(const fault of ['admission','canonical'])test('REG-ORDINARY-MEMO-JOURNAL: rejected clear preserves live ordinary memo draft under '+fault+' quota',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'confirmed'));
 a.setComment(1,'local unsaved draft',{save:false});
 storage.fault=(op,k)=>op==='put'&&(fault==='admission'?k.startsWith(journalPrefix):k===base);
 assert.equal(a.clear({durable:true}),false);assert.equal(a.comment(1),'local unsaved draft');assert(a.dirty);
 assert.equal(await a.confirmPrimarySave(),false);
 storage.fault=null;const fresh=notes(storage);assert.equal(fresh.comment(1),'confirmed');
 [a,fresh].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: legacy writer mismatch and explicit legacy clear do not auto replay old memo',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'base'));assert(a.setComment(1,'current confirmed'));
 const previous=JSON.parse(storage.getItem(delta(1)));
 storage.setItem(delta(1),JSON.stringify({...previous,value:'legacy confirmed'}));
 const b=notes(storage);assert.equal(b.comment(1),'legacy confirmed');
 assert.equal(b.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 assert(recoveryRecords(b).some(r=>r.after==='current confirmed'&&r.conflict));
 storage.setItem(base,JSON.stringify({v:2,cleared:true,generation:'legacy-explicit-clear'}));storage.removeItem(delta(1));
 const c=notes(storage);assert.equal(c.comment(1),null);assert.equal(c.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 assert(recoveryRecords(c).some(r=>r.after==='current confirmed'));
 [a,b,c].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: observed supersession keeps healthy repeated edits bounded and large memo batch supported',async()=>{
 const storage=new Storage(),n=notes(storage);assert(n.setComment(1,'initial'));
 for(let i=0;i<128;i++)assert(n.setComment(1,'memo '+i));
 assert(recoveryRecords(n).length<=2);assert.equal(n.ordinaryMemoRecoveryError,null);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'memo 127');assert.equal(await fresh.confirmPrimarySave(),true);
 [n,fresh].forEach(n=>n.dispose());
 for(const [count,width] of [[1000,400],[200,2000]]){
  const batch=notes(new Storage());
  for(let i=1;i<=count;i++)batch.setComment(i,'記'.repeat(width),{save:false});
  assert(batch.save(),'supported initial memo batch');
  assert(batch.save(),'unchanged ordinary compaction of same batch');
  batch.setComment(1,'別のメモ',{save:false});
  assert(batch.save(),'follow-up ordinary memo edit of same batch');
  assert.equal(await batch.confirmPrimarySave(),true);assert(recoveryRecords(batch).length<=1);
  batch.dispose();
 }
});

test('REG-ORDINARY-MEMO-JOURNAL: a retained predecessor prevents stale acknowledgment and supersession resurrection',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'base'));assert(a.setComment(1,'older'));
 const predecessor=recoveryRecords(a).find(r=>r.after==='older');
 const remove=storage.removeItem.bind(storage);
 storage.removeItem=k=>{if(k.includes(predecessor.id))throw Error('temporary receipt retirement denied');remove(k)};
 assert(a.setComment(1,'newer'));
 const successor=recoveryRecords(a).find(r=>r.after==='newer');
 assert.equal(a.acknowledgeOrdinaryMemoRecovery(successor.id,successor.witness),false);
 storage.removeItem=remove;
 assert(a.acknowledgeOrdinaryMemoRecovery(predecessor.id,predecessor.witness));
 assert(a.acknowledgeOrdinaryMemoRecovery(successor.id,successor.witness));
 const fresh=notes(storage);assert.equal(fresh.comment(1),'newer');assert.equal(fresh.ordinaryMemoRecoveryError,null);
 [a,fresh].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: unobserved peer same target does not invent a conflict',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'old'));
 const b=notes(storage);assert(a.setComment(1,'same target'));
 assert(b.setComment(1,'same target'));assert.equal(await b.confirmPrimarySave(),true);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'same target');assert.equal(fresh.ordinaryMemoRecoveryError,null);
 [a,b,fresh].forEach(n=>n.dispose());
});

for(const pending of [false,true])test('REG-ORDINARY-MEMO-JOURNAL: exact record cap '+(pending?'preserves unresolved receipt':'permits verified healthy consolidation'),async()=>{
 const storage=new Storage(),generation='ordinary-cap-fixture',count=2048;
 const comments=Object.fromEntries(Array.from({length:count},(_,i)=>[i+1,'memo '+(i+1)]));
 storage.setItem(base,JSON.stringify({v:2,generation,comments}));
 for(let i=1;i<=count;i++){
  const token='fixture-'+i,phase=pending&&i===1?'pending':'confirmed';
  const receipt={v:1,id:token,writer:'fixture-writer',kind:'point',phase,generation,key:String(i),before:null,after:comments[i],supersedes:[]};
  storage.setItem(journalPrefix+encodeURIComponent(id)+':'+token+(phase==='confirmed'?':confirmed':''),JSON.stringify(receipt));
 }
 const a=notes(storage);assert.equal(recoveryRecords(a).length,count);
 assert.equal(a.setComment(count+1,'new distinct memo'),!pending);
 const fresh=notes(storage);
 if(pending){
  assert.equal(fresh.comment(count+1),null);assert.equal(a.comment(count+1),'new distinct memo');
  assert(recoveryRecords(fresh).some(r=>r.phase==='pending'&&r.id==='fixture-1'));
  assert.equal(recoveryRecords(fresh).length,count);
 }else{
  assert.equal(fresh.comment(count+1),'new distinct memo');assert.equal(fresh.commentCount(),count+1);
  assert.equal(await fresh.confirmPrimarySave(),true);assert.equal(recoveryRecords(fresh).length,1);
 }
 [a,fresh].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: current attachment status reports fresh recovery and retains a separate primary error',async()=>{
 const {App}=await import('../js/app.js');
 const recovery={code:'ORDINARY_MEMO_JOURNAL_CONFLICT',recoveryRequired:true};
 const primary={code:'QUOTA_EXCEEDED'};
 const notes={ordinaryMemoRecoveryError:recovery,lastSaveError:null};
 const app=Object.create(App.prototype),reports=[];
 app.notes=notes;app._reportSaveError=e=>{reports.push(e);app._lastSaveError=e;app._saveErrorActive=true};
 app._syncOrdinaryNoteRecoveryStatus({ordinaryMemoRecoveryError:recovery});
 assert.equal(reports.length,0,'detached note store cannot change current status');
 app._syncOrdinaryNoteRecoveryStatus(notes);assert.equal(reports.at(-1),recovery);
 app._clearSaveError();assert.equal(app._saveErrorActive,true);
 notes.lastSaveError=primary;notes.ordinaryMemoRecoveryError=null;
 app._syncOrdinaryNoteRecoveryStatus(notes);assert.equal(reports.at(-1),primary);assert.equal(app._saveErrorActive,true);
 notes.lastSaveError=null;app._syncOrdinaryNoteRecoveryStatus(notes);assert.equal(app._saveErrorActive,false);
});

test('REG-ORDINARY-MEMO-JOURNAL: localized recovery status provides the separate memo recovery action',async()=>{
 const {formatProjectError}=await import('../js/project/errors.js');
 for(const code of ['CONFLICT','PENDING','READ','CAPACITY']){
  const error={code:'ORDINARY_MEMO_JOURNAL_'+code};
  assert.match(formatProjectError(error,'en'),/Saved names & notes/);
  assert.match(formatProjectError(error,'ja'),/保存した名前とメモ/);
 }
});

for(const divergent of [false,true])test('REG-ORDINARY-MEMO-JOURNAL: denied first receipt read cannot seed missing IDB primary'+(divergent?' with older fallback':''),async()=>{
 const storage=new Storage(),legacy=notes(storage);assert(legacy.setComment(1,'confirmed ordinary memo'));
 if(divergent){
  const raw=JSON.parse(storage.getItem(base));raw.comments['1']='older fallback memo';
  storage.setItem(base,JSON.stringify(raw));
 }
 storage.fault=(op,k)=>op==='get'&&k.startsWith(journalPrefix);
 let saved=null,seeds=0;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1,migratedFromLocalStorage:true},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
   assert(guard());seeds++;saved=new Map(Object.entries(snapshot.comments));
   return {seeded:true,primaryPresent:true,revision:1};
  },
 };
 const current=notes(storage,{idb});
 assert.equal(current.ordinaryMemoRecoveryRecords().records.length,0);
 assert.equal((await current.hydrateFromIdb()).error?.code,'ORDINARY_MEMO_JOURNAL_READ');
 assert.equal(seeds,0);assert.equal(await current.confirmPrimarySave(),false);
 storage.fault=null;
 const retry=await current.hydrateFromIdb();
 if(divergent){
  assert.equal(retry.error?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
  assert.equal(seeds,0);assert(recoveryRecords(current).some(r=>r.after['1']==='confirmed ordinary memo'&&r.conflict));
 }else{
  assert.equal(retry.migrated,true);assert.equal(seeds,1);assert.equal(saved.get('1'),'confirmed ordinary memo');
  assert.equal(await current.confirmPrimarySave(),true);assert.equal(current.lastSaveError,null);
 }
 // A previously existing primary is independently readable despite denial.
 saved=new Map([['1','authoritative ordinary memo']]);storage.fault=(op,k)=>op==='get'&&k.startsWith(journalPrefix);
 const authoritative=notes(storage,{idb});assert.equal((await authoritative.hydrateFromIdb()).found,true);
 assert.equal(authoritative.comment(1),'authoritative ordinary memo');assert.equal(await authoritative.confirmPrimarySave(),true);
 [legacy,current,authoritative].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: denied storage property cannot authorize older project seed, healthy retry loads actual legacy source',async()=>{
 const storage=new Storage(),legacy=notes(storage);assert(legacy.setComment(1,'last confirmed ordinary memo'));
 const original=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 let saved=null,seeds=0,current,authoritative;
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1,migratedFromLocalStorage:true},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
   if(!guard())return{seeded:false,primaryPresent:false,revision:0};
   seeds++;saved=new Map(Object.entries(snapshot.comments));return{seeded:true,primaryPresent:true,revision:1};
  },
 };
 try{
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw new DOMException('ordinary property denied','SecurityError')}});
  current=new NoteStore(id,[],{idb,enableSync:false});
  assert.equal((await current.hydrateFromIdb()).error?.code,'ORDINARY_MEMO_JOURNAL_READ');
  assert.equal(current.canRestoreNotesFromMirror,false);assert.equal(current.canCaptureNotesMirror,false);
  assert.equal((await current.restoreNotesFromMirror({comments:{'1':'older project copy'}},{project:true})).seeded,false);
  assert.equal(seeds,0);
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  assert.equal((await current.hydrateFromIdb()).migrated,true);
  assert.equal(seeds,1);assert.equal(saved.get('1'),'last confirmed ordinary memo');
  assert.equal(await current.confirmPrimarySave(),true);

  // Existing IDB remains independent of an inaccessible recovery source.
  Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw new DOMException('ordinary property denied','SecurityError')}});
  authoritative=new NoteStore(id,[],{idb,enableSync:false});
  assert.equal((await authoritative.hydrateFromIdb()).found,true);
  assert.equal(authoritative.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_READ');
  assert.equal(await authoritative.confirmPrimarySave(),true);
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  await authoritative.hydrateFromIdb();assert.equal(authoritative.ordinaryMemoRecoveryError,null);
 }finally{
  if(original)Object.defineProperty(globalThis,'localStorage',original);else delete globalThis.localStorage;
  [legacy,current,authoritative].forEach(n=>n?.dispose());
 }
});

test('REG-ORDINARY-MEMO-JOURNAL: property denial after confirmed miss prevents actual mirror seed guard',async()=>{
 const storage=new Storage(),original=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
 let seeds=0,current;
 try{
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:storage});
  const idb={
   loadStore:async()=>({found:false,meta:null,entries:{comments:new Map()}}),
   seedIfMissing:async(_id,_snapshot,{guard})=>{
    // A permission change after entry validation, before the actual seed.
    Object.defineProperty(globalThis,'localStorage',{configurable:true,get(){throw new DOMException('ordinary property denied','SecurityError')}});
    if(!guard())return{seeded:false,primaryPresent:false,revision:0};
    seeds++;return{seeded:true,primaryPresent:true,revision:1};
   },
  };
  current=new NoteStore(id,[],{idb,enableSync:false});
  assert.equal((await current.hydrateFromIdb()).found,false);assert(current.canRestoreNotesFromMirror);
  const restored=await current.restoreNotesFromMirror({comments:{'1':'older project copy'}},{project:true});
  assert.equal(restored.seeded,false);assert.equal(seeds,0);
  assert.equal(restored.error?.code,'ORDINARY_MEMO_JOURNAL_READ');assert.equal(current.canRestoreNotesFromMirror,false);
 }finally{
  if(original)Object.defineProperty(globalThis,'localStorage',original);else delete globalThis.localStorage;
  current?.dispose();
 }
});

for (const memo of [true,false])test('REG-ORDINARY-LEGACY-RETAINED: unchanged read-only legacy '+(memo?'memo source':'empty memo projection')+' does not invalidate committed primary',async()=>{
 const raw=JSON.stringify({v:2,comments:memo?{'1':'read-only confirmed memo'}:{}});
 const storage={length:0,getItem:k=>k===base?raw:null};
 let saved=null;const events=[];
 const idb={
  loadStore:async()=>saved?{found:true,meta:{revision:1,migratedFromLocalStorage:true},entries:{comments:new Map(saved)}}:{found:false,meta:null,entries:{comments:new Map()}},
  seedIfMissing:async(_id,snapshot,{guard})=>{
   assert(guard());saved=new Map(Object.entries(snapshot.comments));return{seeded:true,primaryPresent:true,revision:1};
  },
 };
 const n=notes(storage,{idb,onSaveError:e=>events.push(e.code)});
 const migrated=await n.hydrateFromIdb();assert.equal(migrated.migrated,true);
 assert.equal(migrated.error,undefined);assert.equal(n.lastSaveError,null);
 assert.equal(await n.confirmPrimarySave(),true);
 assert.equal(n.legacyMigrationRecoveryError?.code??null,memo?'LEGACY_MIGRATION_RECOVERY_VOLATILE':null);
 assert.equal(events.includes('LEGACY_MIGRATION_RECOVERY_VOLATILE'),memo);
 assert.equal(saved.get('1')??null,memo?'read-only confirmed memo':null);
 assert.equal(storage.getItem(base),raw);n.dispose();
});

test('REG-ORDINARY-MEMO-RECOVERY-BADGE: independent recovery is not a primary autosave failure',async()=>{
 const [{App},{setLang,t,lang}]=await Promise.all([import('../js/app.js'),import('../js/i18n.js')]);
 const originalLang=lang();
 const recovery={code:'LEGACY_MIGRATION_RECOVERY_VOLATILE',recoveryRequired:true};
 const primary={code:'QUOTA_EXCEEDED'};
 const notes={legacyMigrationRecoveryError:recovery,lastSaveError:null};
 const values={},classes=new Set(),app=Object.create(App.prototype);
 app.notes=notes;app.store={set:v=>Object.assign(values,v),get:k=>values[k]};
 app.dom={stRight:{textContent:'Ready',title:'',classList:{add:c=>classes.add(c),remove:c=>classes.delete(c)}}};
 app._lastSaveErrorToastAt=Date.now();
 try{
  setLang('en');
  app._syncOrdinaryNoteRecoveryStatus(notes);
  assert.equal(app.dom.stRight.textContent,'Ready · Memo recovery');
  assert.equal(values.saveErrorRecoveryOnly,true);
  assert.match(app.dom.stRight.title,/legacy/i);
  notes.lastSaveError=primary;app._syncOrdinaryNoteRecoveryStatus(notes);
  assert.equal(app.dom.stRight.textContent,'Ready · Autosave failed');assert.equal(values.saveErrorRecoveryOnly,false);
  notes.lastSaveError=null;app._clearSaveError();
  assert.equal(app.dom.stRight.textContent,'Ready · Memo recovery');
  app.workspace={lastAutosaveError:primary};app._reportSaveError(recovery);
  assert.equal(app.dom.stRight.textContent,'Ready · Autosave failed');assert.equal(app._lastSaveError,primary);
  app.workspace.lastAutosaveError=null;app._clearSaveError();
  assert.equal(app.dom.stRight.textContent,'Ready · Memo recovery');
  // Same object can cease being a primary error while the recovery remains.
  notes.lastSaveError=recovery;app._syncOrdinaryNoteRecoveryStatus(notes);
  assert.equal(app.dom.stRight.textContent,'Ready · Autosave failed');
  notes.lastSaveError=null;app._clearSaveError();
  assert.equal(app.dom.stRight.textContent,'Ready · Memo recovery');
  setLang('ja');app._syncOrdinaryNoteRecoveryStatus(notes);
  assert.equal(app.dom.stRight.textContent,'Ready · '+t('status.memoRecovery'));assert.equal(values.saveErrorRecoveryOnly,true);
  notes.legacyMigrationRecoveryError=null;app._clearSaveError();
  assert.equal(app.dom.stRight.textContent,'Ready');assert.equal(values.saveErrorRecoveryOnly,false);assert.equal(app.dom.stRight.title,'');
  assert(!classes.has('status-save-error'));
 }finally{setLang(originalLang);}
});

test('REG-ORDINARY-MEMO-RECOVERY-BADGE: recovery category survives refreshed warning identity and relabel',async()=>{
 const [{App},{setLang,t,lang}]=await Promise.all([import('../js/app.js'),import('../js/i18n.js')]);
 const oldLang=lang(),oldDoc=globalThis.document;
 const warning={code:'ORDINARY_MEMO_JOURNAL_CONFLICT',recoveryRequired:true},values={};
 const stRight={textContent:'',title:'',classList:{add(){},remove(){}}};
 const app=Object.create(App.prototype);
 app.notes={ordinaryMemoRecoveryError:{...warning},lastSaveError:null};
 app._lastSaveError=warning;app._saveErrorActive=true;app._saveErrorBadgeText='Memo recovery';
 app._lastSaveErrorMessage='';app._saveErrorRecoveryOnly=true;
 app.store={get:k=>values[k],set:p=>Object.assign(values,p)};
 app.prefs={explain:true};app.dom={stRight,explain:{setAttribute(){}}};
 app.updateChrome=()=>{stRight.textContent='';};app._renderAutoAnalysisStatus=()=>{};
 globalThis.document={querySelectorAll:()=>[],title:''};
 try{
   setLang('ja');app.applyLabels();
   assert.equal(stRight.textContent,t('status.memoRecovery'));assert.equal(values.saveErrorRecoveryOnly,true);
   assert.match(stRight.title,/保存した名前とメモ/);
   app.viewer={totalRows:100};app.dom.addrCur={};app.onTopChange(0,null);
   assert.match(stRight.textContent,/メモの復旧/);assert.doesNotMatch(stRight.textContent,/自動保存に失敗/);
 }finally{globalThis.document=oldDoc;setLang(oldLang);}
});

test('REG-ORDINARY-MEMO-RECOVERY-REFRESH: explicit healthy reread clears only recovery status without save callbacks',async()=>{
 const {App}=await import('../js/app.js');
 const storage=new Storage(),original=notes(storage);assert(original.setComment(1,'confirmed'));
 storage.fault=(op,k)=>op==='get'&&k.startsWith(journalPrefix);
 const app=Object.create(App.prototype),values={},events=[];
 app.store={set:p=>Object.assign(values,p),get:k=>values[k]};
 app.dom={stRight:{textContent:'',title:'',classList:{add(){},remove(){}}}};
 app._lastSaveErrorToastAt=Date.now();
 let primarySuccess=0;
 const n=notes(storage,{onSaveError:e=>app._reportSaveError(e),onSaveSuccess:()=>{primarySuccess++;app._clearSaveError();}});
 app.notes=n;
 n.onChange=event=>{events.push(event.kind);if(event.kind==='ordinary-memo-recovery')app._syncOrdinaryNoteRecoveryStatus(n);};
 app._syncOrdinaryNoteRecoveryStatus(n);
 assert.equal(n.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_READ');assert.equal(app._saveErrorActive,true);
 storage.fault=null;
 // A passive render must not silently erase the unresolved status before
 // the explicit user retry, which is responsible for notifying the App.
 assert.equal(n.ordinaryMemoRecoveryRecords({readOnly:true}).error,null);
 assert.equal(n.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_READ');
 assert.equal(n.ordinaryMemoRecoveryRecords({notify:true}).error,null);
 assert.equal(n.ordinaryMemoRecoveryError,null);assert.equal(app._saveErrorActive,false);
 assert.equal(values.saveError,null);assert.equal(values.saveErrorRecoveryOnly,false);
 assert.deepEqual(events,['ordinary-memo-recovery']);assert.equal(primarySuccess,0);
 n.ordinaryMemoRecoveryRecords({notify:true});assert.deepEqual(events,['ordinary-memo-recovery']);
 assert.equal(await n.confirmPrimarySave(),true);assert.equal(n.comment(1),'confirmed');
 [n,original].forEach(x=>x.dispose());
});

test('REG-ORDINARY-MEMO-RECOVERY-REFRESH: rereading recovery copies cannot acknowledge a separate failed primary draft',async()=>{
 const {App}=await import('../js/app.js');
 const storage=new Storage(),app=Object.create(App.prototype),values={},events=[];
 app.store={set:p=>Object.assign(values,p),get:k=>values[k]};
 app.dom={stRight:{textContent:'',title:'',classList:{add(){},remove(){}}}};
 app._lastSaveErrorToastAt=Date.now();
 let primarySuccess=0;
 const n=notes(storage,{onSaveError:e=>app._reportSaveError(e),onSaveSuccess:()=>{primarySuccess++;app._clearSaveError();}});
 app.notes=n;
 n.onChange=event=>{if(event.kind==='ordinary-memo-recovery'){events.push(event.kind);app._syncOrdinaryNoteRecoveryStatus(n);}};
 assert(n.setComment(1,'confirmed'));
 const priorSuccess=primarySuccess;
 storage.fault=(op,k)=>op==='put'&&k===delta(1);
 assert.equal(n.setComment(1,'unsaved draft'),false);
 const primaryError=n.lastSaveError;
 assert(primaryError);assert.equal(values.saveErrorRecoveryOnly,false);assert(n.dirty);
 storage.fault=(op,k)=>(op==='get'&&k.startsWith(journalPrefix))||(op==='put'&&k===delta(1));
 assert.equal(n.ordinaryMemoRecoveryRecords({notify:true}).error?.code,'ORDINARY_MEMO_JOURNAL_READ');
 assert.equal(app._lastSaveError,primaryError);assert.equal(values.saveErrorRecoveryOnly,false);
 storage.fault=(op,k)=>op==='put'&&k===delta(1);
 const reread=n.ordinaryMemoRecoveryRecords({notify:true});
 assert.equal(reread.error?.code,'ORDINARY_MEMO_JOURNAL_PENDING');
 assert.equal(app._lastSaveError,primaryError);assert.equal(n.lastSaveError,primaryError);
 assert.equal(values.saveErrorRecoveryOnly,false);assert.equal(n.comment(1),'unsaved draft');assert(n.dirty);
 assert.equal(primarySuccess,priorSuccess);assert.equal(events.length,2);
 n.ordinaryMemoRecoveryRecords({notify:true});assert.equal(events.length,2);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'confirmed');
 assert.equal(await n.confirmPrimarySave(),false);
 [n,fresh].forEach(x=>x.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL-FINAL-SCAN: overlapping current point completion after first verification cannot clear local draft',async()=>{
 const {beginOrdinaryMemoReceipt,confirmOrdinaryMemoReceipt,readOrdinaryMemoJournal}=await import('../js/names.js');
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'base'));assert(a.setComment(1,'older memo'));
 const before=readOrdinaryMemoJournal(storage,id),prior=before.records.find(r=>r.kind==='point'&&r.after==='older memo');
 assert(prior);const generation=JSON.parse(storage.getItem(base)).generation;
 // Model a cooperating peer admitted before A's point write, suspended
 // between the actual production journal admission and mutable row write.
 const peer=beginOrdinaryMemoReceipt(storage,id,before,{id:'overlapping-peer',writer:'peer',kind:'point',
   generation,key:'1',before:'older memo',after:'peer after first scan',supersedes:[prior.id]});
 assert(!peer.error);
 const remove=storage.removeItem.bind(storage);let interleaved=false;
 storage.removeItem=k=>{
  if(!interleaved&&k.includes(prior.id)){
   interleaved=true;
   // A has observed its own canonical commit in the first scan and begins
   // retirement; peer's independent immutable confirmation arrives now.
   storage.setItem(delta(1),JSON.stringify({kind:'comments',key:'1',generation,deleted:false,value:'peer after first scan'}));
   assert(confirmOrdinaryMemoReceipt(storage,peer));
  }
  remove(k);
 };
 assert.equal(a.setComment(1,'local draft after older memo'),false);
 assert(interleaved);assert(a.dirty);assert.equal(a.comment(1),'local draft after older memo');
 assert.equal(a.lastMutationSaved,false);assert.equal(await a.confirmPrimarySave(),false);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'peer after first scan');
 assert.equal(fresh.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 const rows=recoveryRecords(fresh);
 assert(rows.some(r=>r.phase==='confirmed'&&r.after==='local draft after older memo'&&r.conflict));
 assert(rows.some(r=>r.phase==='confirmed'&&r.after==='peer after first scan'));
 [a,fresh].forEach(n=>n.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL-FINAL-SCAN: read denial after first verification never confirms primary',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'base'));assert(a.setComment(1,'older memo'));
 const prior=recoveryRecords(a).find(r=>r.kind==='point'&&r.after==='older memo');assert(prior);
 const remove=storage.removeItem.bind(storage);let denied=false;
 storage.removeItem=k=>{
  remove(k);
  if(!denied&&k.includes(prior.id)){
   denied=true;storage.fault=(op,key)=>op==='get'&&key.startsWith(journalPrefix);
  }
 };
 assert.equal(a.setComment(1,'new ordinary draft'),false);
 assert(denied);assert(a.dirty);assert.equal(a.comment(1),'new ordinary draft');
 assert.equal(a.lastSaveError?.code,'ORDINARY_MEMO_JOURNAL_READ');assert.equal(await a.confirmPrimarySave(),false);
 storage.fault=null;
 const fresh=notes(storage);assert.equal(fresh.comment(1),'new ordinary draft');
 assert(recoveryRecords(fresh).some(r=>r.phase==='confirmed'&&r.after==='new ordinary draft'));
 [a,fresh].forEach(n=>n.dispose());
});

for(const change of ['same-row','new-orphan','base-generation'])test('REG-ORDINARY-ORPHAN-RECOVERY: explicit adoption cannot authorize later '+change+' overwrite',async()=>{
 const storage=new Storage();
 const orphan=JSON.stringify({kind:'comments',key:'1',generation:'orphan-generation',deleted:false,value:'explicitly adopted memo'});
 storage.setItem(delta(1),orphan);
 const unverified=notes(storage);assert.equal(unverified.save(),false,'unverified orphan is not automatically adopted');unverified.dispose();
 const n=notes(storage);assert(n.recoverUnreadableDeltas());assert.equal(n.comment(1),'explicitly adopted memo');
 if(change==='same-row')storage.setItem(delta(1),JSON.stringify({kind:'comments',key:'1',generation:'orphan-generation',deleted:false,value:'later peer memo'}));
 else if(change==='new-orphan')storage.setItem(delta(2),JSON.stringify({kind:'comments',key:'2',generation:'other-generation',deleted:false,value:'unrelated orphan memo'}));
 else storage.setItem(base,JSON.stringify({v:2,generation:'peer-generation',comments:{'2':'peer confirmed base'}}));
 const before=new Map(storage.data);
 assert.equal(n.save(),false);assert.deepEqual(storage.data,before,'changed ordinary source remains untouched');
 assert.equal(n.comment(1),'explicitly adopted memo');assert.equal(await n.confirmPrimarySave(),false);
 n.dispose();
});

test('REG-ORDINARY-ORPHAN-RECOVERY: repeated exact explicit recovery commits adopted memo through journal',async()=>{
 const storage=new Storage();
 const orphan=JSON.stringify({kind:'comments',key:'1',generation:'orphan-generation',deleted:false,value:'explicitly adopted memo'});
 storage.setItem(delta(1),orphan);
 const unverified=notes(storage);assert.equal(unverified.save(),false);unverified.dispose();
 const n=notes(storage);assert(n.recoverUnreadableDeltas());assert(n.recoverUnreadableDeltas());
 assert(n.save());assert.equal(storage.getItem(delta(1)),null);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'explicitly adopted memo');
 assert.equal(await fresh.confirmPrimarySave(),true);
 assert(recoveryRecords(fresh).some(r=>r.phase==='confirmed'&&r.after['1']==='explicitly adopted memo'));
 [n,fresh].forEach(x=>x.dispose());
});

test('REG-ORDINARY-MEMO-JOURNAL: stale dirty point cannot overwrite unseen peer snapshot memo',async()=>{
 const storage=new Storage(),a=notes(storage);assert(a.setComment(1,'initial memo'));
 const b=notes(storage);b.setComment(1,'local stale draft',{save:false});
 a.setComment(1,'confirmed peer snapshot',{save:false});assert(a.save());
 const peerBase=storage.getItem(base);
 b._handleStorageEvent({key:base,newValue:peerBase});
 assert.equal(b.comment(1),'local stale draft');
 assert.equal(b.setComment(1,'local stale draft'),false);
 assert.equal(b.comment(1),'local stale draft');assert(b.dirty);assert.equal(await b.confirmPrimarySave(),false);
 const fresh=notes(storage);assert.equal(fresh.comment(1),'confirmed peer snapshot');
 assert(recoveryRecords(fresh).some(r=>r.kind==='snapshot'&&r.phase==='confirmed'&&r.after['1']==='confirmed peer snapshot'));
 assert(recoveryRecords(fresh).some(r=>r.kind==='point'&&r.phase==='pending'&&r.after==='local stale draft'));
 assert.equal(fresh.ordinaryMemoRecoveryError?.code,'ORDINARY_MEMO_JOURNAL_CONFLICT');
 [a,b,fresh].forEach(n=>n.dispose());
});

for(const changed of ['none','legacy-source','current-peer','deferred-current-peer'])test('REG-ORDINARY-LEGACY-IMPORT: explicit memo import '+changed+' source witness',async()=>{
 const storage=new Storage(),legacyId='ordinary-weak-legacy',legacyKey='hex.notes.'+legacyId;
 const raw=JSON.stringify({v:1,comments:{'1':'ordinary legacy memo'}});
 storage.setItem(legacyKey,raw);
 const n=new NoteStore(id,[legacyId],{storage,enableSync:false});
 assert.equal(n.comment(1),null);assert.equal(storage.getItem(base),null);
 if(changed==='legacy-source')storage.setItem(legacyKey,JSON.stringify({v:1,comments:{'1':'newer ordinary legacy memo'}}));
 if(changed==='deferred-current-peer')assert(n.importLegacyCandidate({save:false}));
 let peer;
 if(changed==='current-peer'||changed==='deferred-current-peer'){peer=notes(storage);assert(peer.setComment(1,'peer current memo'));}
 const before=new Map(storage.data);
 if(changed==='none'){
  assert(n.importLegacyCandidate());assert.equal(await n.confirmPrimarySave(),true);
  const fresh=notes(storage);assert.equal(fresh.comment(1),'ordinary legacy memo');
  assert(recoveryRecords(fresh).some(r=>r.phase==='confirmed'&&r.after['1']==='ordinary legacy memo'));
  assert(n.clear({durable:true}));assert.equal(storage.getItem(legacyKey),raw);
  fresh.dispose();
 }else{
  assert.equal(changed==='deferred-current-peer'?n.save():n.importLegacyCandidate(),false);
  assert.deepEqual(storage.data,before,'changed legacy/current storage remains untouched');
  if(changed==='deferred-current-peer')assert.equal(n.comment(1),'ordinary legacy memo');
 }
 [n,peer].forEach(x=>x?.dispose());
});

for(const change of ['already-present','empty-base','after-preview','after-deferred-import','deleted','unreadable'])test('REG-ORDINARY-LEGACY-IMPORT: complete ordinary overlay witness '+change,async()=>{
 const storage=new Storage(),oldId='ordinary-weak-overlay',oldBase='hex.notes.'+oldId;
 const old=new NoteStore(oldId,[],{storage,enableSync:false});
 if(change==='empty-base'){
   storage.setItem(oldBase,JSON.stringify({v:2,generation:'ordinary-empty-legacy',comments:{}}));
   old.load();assert(old.setComment(1,'Newer confirmed overlay'));
 }else assert(old.setComment(1,'Old base memo'));
 if(change==='already-present'||change==='unreadable')assert(old.setComment(1,'Newer confirmed overlay'));
 if(change==='deleted'){assert(old.setComment(1,'Newer confirmed overlay'));assert(old.setComment(1,null));}
 if(change==='unreadable')storage.fault=(op,k)=>op==='get'&&k===oldBase+'.delta.comments.1';
 const dest=new NoteStore(id,[oldId],{storage,enableSync:false});
 storage.fault=null;
 if(change==='after-preview')assert(old.setComment(1,'Newer confirmed overlay'));
 if(change==='after-deferred-import'){
   assert(dest.importLegacyCandidate({save:false}));
   assert(old.setComment(1,'Newer confirmed overlay'));
 }
 const original=new Map(storage.data);
 if(change==='already-present'||change==='empty-base'||change==='deleted'){
   assert(dest.importLegacyCandidate());
   assert.equal(await dest.confirmPrimarySave(),true);
   const fresh=notes(storage);
   assert.equal(fresh.comment(1),change==='deleted'?null:'Newer confirmed overlay');
   for(const [k,v] of original)assert.equal(storage.getItem(k),v,'legacy source bytes retained');
   fresh.dispose();
 }else{
   assert.equal(change==='after-deferred-import'?dest.save():dest.importLegacyCandidate(),false);
   assert.deepEqual(storage.data,original,'legacy and destination bytes unchanged');
   assert.equal(storage.getItem(base),null);
 }
 [old,dest].forEach(n=>n.dispose());
});

// #10298 REG-DELTA-RECOVERY-STATUS: recovery alone cannot settle a failed delta write.
test('REG-DELTA-RECOVERY-STATUS: oversized delta survives recovery until a successful retry', async()=>{
  const {App}=await import('../js/app.js');
  const app=Object.create(App.prototype), info={}, error={code:'ENTRY_TOO_LARGE'};
  const values={fileInfo:info}, notes={};
  let saved=false;
  Object.assign(app,{notes,backend:{gen:1},store:{get:k=>values[k],set:v=>Object.assign(values,v)},
    dom:{stRight:{textContent:'Ready',title:'',classList:{add(){},remove(){}}}},
    _lastSaveErrorToastAt:Date.now(),_currentDeltaKey:()=>'first',_isDeltaReady:()=>true,
    _isEphemeralMode:()=>false,_resetBlocksDeltaSave:()=>false,_captureDeltaRecord:()=>({}),
    deltaSession:{lastError:error,save:async()=>saved}});
  assert.equal(await app.flushDeltaSave(),false);
  assert.equal(app._lastSaveError,error);
  notes.ordinaryMemoRecoveryError={code:'ORDINARY_MEMO_JOURNAL_READ'};
  app._syncOrdinaryNoteRecoveryStatus();
  assert.equal(app._lastSaveError,error);
  notes.ordinaryMemoRecoveryError=null;
  app._syncOrdinaryNoteRecoveryStatus();
  assert.equal(app._lastSaveError,error);
  saved=true;app.deltaSession.lastError=null;
  assert.equal(await app.flushDeltaSave(),true);
  assert.equal(app._saveErrorActive,false);
});

test('REG-JOURNAL-POST-CLEANUP (#10298): final read failure cannot confirm a snapshot',()=>{
  const storage=new Storage(),a=notes(storage);
  try{
    a.setComment(1,'verified only after scanning',{save:false});
    const cleanup=a._clearDeltas.bind(a);
    let successes=0;
    a.onSaveSuccess=()=>{successes++;};
    a._clearDeltas=(...args)=>{
      const result=cleanup(...args);
      storage.fault=op=>op==='length';
      return result;
    };
    assert.equal(a.save(),false);
    assert.equal(a.lastSaveError?.code,'ORDINARY_MEMO_JOURNAL_READ');
    assert.equal(a.lastMutationSaved,false);
    assert.equal(successes,0);
  }finally{storage.fault=null;a.dispose();}
});
