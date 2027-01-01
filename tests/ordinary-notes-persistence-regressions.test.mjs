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
 const migrated=await a.hydrateFromIdb();assert.equal(migrated.error?.code,'LEGACY_MIGRATION_RECOVERY_VOLATILE');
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
