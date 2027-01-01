// Real Chromium, isolated same-origin synthetic memo storage; shell scripts disabled.
import fs from 'node:fs/promises';import path from 'node:path';import http from 'node:http';import assert from 'node:assert/strict';import {pathToFileURL} from 'node:url';
const root=path.resolve(process.argv[2]||process.cwd()),{chromium}=await import(pathToFileURL(path.join(root,'node_modules/playwright/index.mjs')));
const srv=http.createServer(async(req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;if(rel==='/'){res.setHeader('Content-Type','text/html');const doc=(await fs.readFile(path.join(root,'index.html'),'utf8')).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi,'').replace('</body>','<span id="fixture-save-status"></span></body>');return res.end(doc)}try{const f=rel.startsWith('/js/')&&rel.endsWith('.js')?path.join(root,rel):null;if(!f)throw Error();res.setHeader('Content-Type','text/javascript');res.end(await fs.readFile(f))}catch{res.statusCode=404;res.end()}});
await new Promise(r=>srv.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+srv.address().port,browser=await chromium.launch();
console.log(JSON.stringify({chromium:browser.version()}));
const boot=async({idb,sync,denyProperty=false})=>{
 const [{NoteStore},{NotesIdbBackend},{App},{setLang}]=await Promise.all(['/js/names.js','/js/platform/notes-idb.js','/js/app.js','/js/i18n.js'].map(p=>import(p)));setLang('en');
 const id='Sample',db=idb?new NotesIdbBackend({dbName:'ordinary-migration-test'}):null,status={saveError:null},events=[];
 const app={store:{set:o=>Object.assign(status,o)},dom:{stRight:document.querySelector('#fixture-save-status')},_lastSaveErrorToastAt:0,_saveErrorActive:false,_reportSaveError:App.prototype._reportSaveError,_clearSaveError:App.prototype._clearSaveError};
 const actualStorage=window.localStorage,descriptor=Object.getOwnPropertyDescriptor(window,'localStorage');
 if(denyProperty)Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new DOMException('ordinary storage property denied','SecurityError')}});
 const n=app.notes=new NoteStore(id,[],{...(denyProperty?{}:{storage:actualStorage}),idb:db,enableSync:sync,onSaveError:e=>{events.push(['error',e.code]);app._reportSaveError(e)},onSaveSuccess:()=>{events.push(['success']);app._clearSaveError()}});
 const view=()=>({rows:Object.fromEntries([1,2,3,4].map(k=>[k,n.comment(k)])),dirty:n.dirty,error:n.lastSaveError?.code??null,recovery:n.legacyMigrationRecoveryError?.code??null,saved:n.lastMutationSaved,capture:n.canCaptureNotesMirror,restorable:n.canRestoreNotesFromMirror,badge:app.dom.stRight.classList.contains('status-save-error'),status:status.saveError,events:[...events]});
 const primary=async()=>{const loaded=await db.loadStore(id);return{found:loaded.found,rows:Object.fromEntries(loaded.entries.comments),revision:loaded.meta?.revision??null}};
 const put=async(k,v)=>{const accepted=n.setComment(k,v),receipt=await n.confirmPrimarySave({commentAddr:k});await n.flush();return{accepted,receipt,view:view()}};
 window.q={app,n,db,view,put,primary,restoreStorage:()=>Object.defineProperty(window,'localStorage',descriptor),hydrate:()=>n.hydrateFromIdb(),close:async()=>{await n.flush();n.dispose();if(db)await db.close()}};
};
const activeSheet=p=>p.locator('.sheet:not(.parked)').last();
const legacyButton=(p,label)=>activeSheet(p).getByRole('button',{name:label,exact:true});
const ack=p=>legacyButton(p,'Mark recovery handled');
const copy=p=>legacyButton(p,'Copy preserved memo list');
const waitButtonEnabled=(p,label)=>p.waitForFunction(text=>[...document.querySelectorAll('.sheet:not(.parked) button')].some(b=>b.textContent===text&&!b.disabled),label);

try{
 const ctx=await browser.newContext({serviceWorkers:'block',permissions:['clipboard-read','clipboard-write']});
 const a=await ctx.newPage(),b=await ctx.newPage(),errors=[];
 for(const p of [a,b])p.on('pageerror',e=>errors.push(String(e)));
 await a.goto(url);await b.goto(url);
 await a.evaluate(boot,{idb:false,sync:false});
 assert((await a.evaluate(()=>q.put(1,'Confirmed before migration'))).receipt);
 await b.evaluate(boot,{idb:true,sync:false});
 await b.evaluate(()=>{const seed=q.db.seedIfMissing.bind(q.db);q.db.seedIfMissing=async(...a)=>{const r=await seed(...a);q.hit=!!r.seeded;return new Promise(resolve=>q.release=()=>resolve(r))};q.pending=q.hydrate()});
 await b.waitForFunction(()=>q.hit);
 assert((await a.evaluate(()=>q.put(1,'Peer confirmed later'))).receipt);
 assert((await a.evaluate(()=>q.put(2,'Second peer memo'))).receipt);
 const raw=await a.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([k])=>k.startsWith('hex.notes.Sample'))));
 await b.evaluate(()=>q.release());const initial=await b.evaluate(()=>q.pending);
 assert.equal(initial.error?.code,'LEGACY_MIGRATION_RECOVERY');
 // Property-level denial is a distinct unverified marker control.
 const denied=await ctx.newPage();denied.on('pageerror',e=>errors.push(String(e)));await denied.goto(url);
 await denied.evaluate(boot,{idb:true,sync:false,denyProperty:true});await denied.evaluate(()=>q.hydrate());
 assert.equal((await denied.evaluate(()=>q.view())).recovery,'LEGACY_MIGRATION_RECOVERY_READ');
 assert.equal(await denied.evaluate(()=>q.n.confirmPrimarySave()),true);
 await denied.evaluate(async()=>{const {showNotes}=await import('/js/tools-base.js');showNotes(q.app)});
 await denied.getByText('Retry and copy legacy memos',{exact:true}).waitFor();
 await denied.evaluate(()=>q.restoreStorage());
 await denied.getByText('Retry and copy legacy memos',{exact:true}).click();
 await waitButtonEnabled(denied,'Mark recovery handled');
 assert.deepEqual(JSON.parse(await denied.evaluate(()=>navigator.clipboard.readText())).comments,{'1':'Peer confirmed later','2':'Second peer memo'});
 await denied.evaluate(()=>q.close());await denied.close();
 const c=await ctx.newPage();c.on('pageerror',e=>errors.push(String(e)));await c.goto(url);
 await c.evaluate(boot,{idb:true,sync:false});
 await c.evaluate(()=>q.hydrate());
 let reopened=await c.evaluate(async()=>({view:q.view(),receipt:await q.n.confirmPrimarySave()}));
 assert.equal(reopened.view.rows[1],'Confirmed before migration');assert.equal(reopened.view.recovery,'LEGACY_MIGRATION_RECOVERY');assert.equal(reopened.receipt,true);assert(reopened.view.badge);
 assert((await c.evaluate(()=>q.put(4,'Unrelated saved memo'))).receipt);
 assert((await c.evaluate(()=>q.view())).badge);
 await c.evaluate(async()=>{const {showNotes}=await import('/js/tools-base.js');showNotes(q.app)});
 // Merely reading the source is not a successful copy. Clipboard denial
 // plus a false fallback must preserve the reminder and all source bytes.
 assert(await ack(c).isDisabled(),'cannot dismiss a reminder before a verified copy');
 await c.evaluate(()=>{
  q.denyCopy=()=>{
   const original=navigator.clipboard,exec=document.execCommand;
   Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('synthetic clipboard denial')}}});
   document.execCommand=()=>false;
   q.restoreCopy=()=>{Object.defineProperty(navigator,'clipboard',{configurable:true,value:original});document.execCommand=exec;};
  };
  q.denyCopy();
 });
 await copy(c).click();await waitButtonEnabled(c,'Copy preserved memo list');
 assert(await ack(c).isDisabled());assert.equal((await c.evaluate(()=>q.view())).recovery,'LEGACY_MIGRATION_RECOVERY');
 assert(await c.getByText('The legacy memo copy was not confirmed.',{exact:false}).isVisible());
 await c.evaluate(()=>q.restoreCopy());
 // Pending asynchronous clipboard writes lock both actions. Failure does
 // not inherit an earlier witness or permit acknowledgment.
 await c.evaluate(()=>{
  const original=navigator.clipboard,exec=document.execCommand;let reject;
  q.pendingCopyReady=false;
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:()=>new Promise((_ok,fail)=>{reject=fail;q.pendingCopyReady=true;})}});
  document.execCommand=()=>false;
  q.rejectCopy=()=>{reject?.(Error('synthetic pending copy rejection'));};
  q.restoreCopy=()=>{Object.defineProperty(navigator,'clipboard',{configurable:true,value:original});document.execCommand=exec;};
 });
 await copy(c).click();
 await c.waitForFunction(()=>q.pendingCopyReady);
 assert(await legacyButton(c,'Copying…').isDisabled());assert(await ack(c).isDisabled());
 assert.equal(await c.getByRole('alertdialog').count(),0);
 await c.evaluate(()=>q.rejectCopy());await waitButtonEnabled(c,'Copy preserved memo list');
 assert(await ack(c).isDisabled());
 await c.evaluate(()=>q.restoreCopy());
 // A successful copy can authorize only that sheet's exact read witness.
 await copy(c).click();await waitButtonEnabled(c,'Mark recovery handled');
 const copied=JSON.parse(await c.evaluate(()=>navigator.clipboard.readText()));
 assert.deepEqual(copied.comments,{'1':'Peer confirmed later','2':'Second peer memo'});
 await c.evaluate(()=>q.denyCopy());await copy(c).click();await waitButtonEnabled(c,'Copy preserved memo list');
 assert(await ack(c).isDisabled(),'a failed re-copy invalidates the earlier successful witness');
 await c.evaluate(()=>q.restoreCopy());await copy(c).click();await waitButtonEnabled(c,'Mark recovery handled');
 await c.evaluate(async()=>{const {showNotes}=await import('/js/tools-base.js');showNotes(q.app)});
 assert(await ack(c).isDisabled(),'a second sheet cannot inherit another sheet’s clipboard receipt');
 await copy(c).click();await waitButtonEnabled(c,'Mark recovery handled');
 await c.evaluate(async()=>{const {closeTopSheet}=await import('/js/ui.js');closeTopSheet()});
 await waitButtonEnabled(c,'Mark recovery handled');
 await ack(c).click();await c.getByText('OK',{exact:true}).last().click();
 assert(await ack(c).isDisabled(),'another sheet read invalidates the old opaque source witness');
 assert.equal((await c.evaluate(()=>q.view())).recovery,'LEGACY_MIGRATION_RECOVERY');
 assert.deepEqual(await c.evaluate(()=>Object.fromEntries(Object.entries(localStorage).filter(([k])=>k.startsWith('hex.notes.Sample')))),raw);
 // Re-copy after the stale witness, then cancel and acknowledge normally.
 await copy(c).click();await waitButtonEnabled(c,'Mark recovery handled');
 await ack(c).click();
 await c.getByText('Cancel',{exact:true}).last().click();
 assert(await ack(c).isEnabled());
 await ack(c).click();
 await c.getByText('OK',{exact:true}).last().click();
 assert.equal(await ack(c).count(),0);
 const after=await c.evaluate(()=>({view:q.view(),raw:Object.fromEntries(Object.entries(localStorage).filter(([k])=>k.startsWith('hex.notes.Sample')))}));
 assert.equal(after.view.recovery,null);assert.equal(after.view.badge,false);assert.deepEqual(after.raw,raw);
 const d=await ctx.newPage();d.on('pageerror',e=>errors.push(String(e)));await d.goto(url);
 await d.evaluate(boot,{idb:true,sync:false});await d.evaluate(()=>q.hydrate());
 const final=await d.evaluate(()=>q.view());
 assert.equal(final.recovery,null);assert.equal(final.badge,false);assert.equal(final.rows[4],'Unrelated saved memo');
 assert.equal(errors.length,0);console.log(JSON.stringify({initial,reopened,copied,after,final,errors}));
 for(const p of [a,b,c,d])await p.evaluate(()=>q.close());
 await ctx.close();

 // A healthy migration keeps a legacy overlay readable by older tabs.
 // Actual same-origin storage events surface later divergence; no source
 // bytes are removed by migration or by recovery acknowledgment.
 const retainedContext=await browser.newContext({serviceWorkers:'block',permissions:['clipboard-read','clipboard-write']});
 try {
  const oldPage=await retainedContext.newPage(),primaryPage=await retainedContext.newPage();
  for(const p of [oldPage,primaryPage])p.on('pageerror',e=>errors.push(String(e)));
  await oldPage.goto(url);await primaryPage.goto(url);
  await oldPage.evaluate(boot,{idb:false,sync:false});
  assert((await oldPage.evaluate(()=>q.put(1,'Legacy base'))).receipt);
  assert((await oldPage.evaluate(()=>q.put(1,'Confirmed overlay'))).receipt);
  const key='hex.notes.Sample.delta.comments.1';
  const before=await oldPage.evaluate(k=>localStorage.getItem(k),key);assert(before);
  await primaryPage.evaluate(boot,{idb:true,sync:true});await primaryPage.evaluate(()=>q.hydrate());
  assert.equal((await primaryPage.evaluate(()=>q.view())).recovery,null);
  assert.equal(await oldPage.evaluate(k=>localStorage.getItem(k),key),before);
  assert((await oldPage.evaluate(()=>q.put(1,'Later confirmed legacy memo'))).receipt);
  await primaryPage.waitForFunction(()=>q.n.legacyMigrationRecoveryError?.code==='LEGACY_MIGRATION_RECOVERY');
  assert.equal(await primaryPage.evaluate(()=>q.n.confirmPrimarySave()),true);
  assert.equal((await primaryPage.evaluate(()=>q.view())).rows[1],'Confirmed overlay');
  await primaryPage.evaluate(async()=>{const {showNotes}=await import('/js/tools-base.js');showNotes(q.app)});
  await copy(primaryPage).click();await waitButtonEnabled(primaryPage,'Mark recovery handled');
  assert.deepEqual(JSON.parse(await primaryPage.evaluate(()=>navigator.clipboard.readText())).comments,{'1':'Later confirmed legacy memo'});
  // The source can change between copy and confirmation even with a valid
  // clipboard receipt. Do not retire the warning for the stale copy.
  assert((await oldPage.evaluate(()=>q.put(3,'Peer changed after copy'))).receipt);
  await ack(primaryPage).click();await primaryPage.getByText('OK',{exact:true}).last().click();
  assert(await ack(primaryPage).isDisabled());
  assert.equal((await primaryPage.evaluate(()=>q.view())).recovery,'LEGACY_MIGRATION_RECOVERY');
  await copy(primaryPage).click();await waitButtonEnabled(primaryPage,'Mark recovery handled');
  assert.deepEqual(JSON.parse(await primaryPage.evaluate(()=>navigator.clipboard.readText())).comments,{'1':'Later confirmed legacy memo','3':'Peer changed after copy'});
  const legacyBytes=await oldPage.evaluate(k=>localStorage.getItem(k),key);
  await primaryPage.getByText('Mark recovery handled',{exact:true}).click();await primaryPage.getByText('OK',{exact:true}).last().click();
  // The later peer edit must raise a *new* warning, not merely leave the
  // original one visible. Confirm the recovery-only reminder was retired.
  await primaryPage.waitForFunction(()=>q.n.legacyMigrationRecoveryError===null);
  assert.equal(await ack(primaryPage).count(),0);
  assert.equal(await oldPage.evaluate(k=>localStorage.getItem(k),key),legacyBytes);
  assert((await oldPage.evaluate(()=>q.put(2,'Another later legacy memo'))).receipt);
  await primaryPage.waitForFunction(()=>q.n.legacyMigrationRecoveryError?.code==='LEGACY_MIGRATION_RECOVERY');
  assert.equal(errors.length,0);
  console.log(JSON.stringify({retained:'PASS',laterWarning:await primaryPage.evaluate(()=>q.view()),errors}));
  for(const p of [oldPage,primaryPage])await p.evaluate(()=>q.close());
 } finally { await retainedContext.close(); }
}finally{await browser.close();await new Promise(r=>srv.close(r))}
