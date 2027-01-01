// Ordinary product reliability regressions. Synthetic user metadata only;
// this fixture never selects or opens a binary and does not exercise analysis.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
const root=resolve(fileURLToPath(new URL('../../',import.meta.url)));
const server=createServer(async(req,res)=>{
  try{
    const name=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html';
    const path=resolve(root,name);if(!path.startsWith(root+sep))throw new Error('path');
    let data=await readFile(path);
    if(name==='index.html')data=data.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link\b[^>]*rel=["']modulepreload["'][^>]*>/gi,'');
    res.setHeader('content-type',({'.js':'application/javascript','.mjs':'application/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.woff2':'font/woff2'})[extname(path)]||'application/octet-stream');
    res.end(data);
  }catch{res.writeHead(404).end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({args:['--no-sandbox']});
const setup=async()=>{
  const [{ProductWorkspace},{App},{NoteStore},{BookmarkStore},{NavigationHistory},{NotesIdbBackend},proj,ver,ui,dom,base,{setLang}]=await Promise.all([
    '/js/workspace.js','/js/app.js','/js/names.js','/js/cache/delta-session.js','/js/navigation.js','/js/platform/notes-idb.js','/js/project/index.js','/js/project/named-versions.js','/js/ui/project-history.js','/js/ui.js','/js/ui/product-base.js','/js/i18n.js'].map(p=>import(p)));
  setLang('en');dom.closeAllSheets();
  const state={fileInfo:{name:'sample.txt',size:32},sliceIndex:-1,fileLoading:false},db=new NotesIdbBackend({dbName:'ordinary-reliability-test'}),owner='ordinary-test';
  const app={notes:new NoteStore(owner,[],{idb:db,storage:null,enableSync:false}),patches:{list:()=>[],clear(){}},bookmarks:new BookmarkStore(),navigation:new NavigationHistory(),prefs:{},store:{get:k=>state[k],set:o=>Object.assign(state,o)},backend:{binaryId:'bin_sha256_'+'a'.repeat(64),gen:1},_undoLimit:20,_editHistorySeq:2,_undoStack:[],_redoStack:[],_notifyUndoStateChanged(){},updateChrome(){},scheduleDeltaSave(){},_shouldUseTypeUndo:()=>false,_shouldUseTypeRedo:()=>false,_isDeltaReady:()=>true};
  for(const method of ['undoEdit','redoEdit','_applyUndoEntry','_restoreUndoEntry','nextEditSeq','exportProjectFile','importProjectFile','clearUndoHistory','canEditBookmarks'])app[method]=App.prototype[method];
  const ws=app.workspace=new ProductWorkspace(app,{idb:db,storage:null});await app.notes.hydrateFromIdb();await ws.bind();
  const sync=async()=>{await app.notes.flush();if(!ws.autosave({immediate:true})||!await ws.flushAutosave())throw new Error('test fixture save failed');};
  const seed=async mark=>{app.notes.setComment(7n,mark);app.bookmarks.setNote(9n,{name:'Ordinary bookmark',note:mark,folder:'Ordinary'});await sync();};
  const versions=async()=>ver.listVersions(await db.open(),ws.historyBinding().owner,()=>{});
  const named=async name=>{const ctx=ws.historyBinding();return ver.saveVersion(await db.open(),ctx.owner,name,await ver.packVersion(ver.serializeVersionProject(ws.snapshot())),ctx.guard);};
  const fresh=async()=>{const raw=await db.loadProject(ws._localKey(ws.identity));const p=proj.parseHexProject(raw.payload??raw);const primary=await db.loadStore(owner);return {memo:primary.entries.comments.get('7')??null,mirrorMemo:p.user.comments[0]?.value??null,bookmark:p.user.bookmarks[0]?.note??null};};
  const show=()=>{window.q.sheet=ui.openProjectHistory(app,(_j,e)=>e);};
  window.q={app,ws,db,proj,ver,base,dom,seed,sync,named,versions,fresh,show};
};
async function visit(name,test){
 const context=await browser.newContext({viewport:{width:393,height:852},locale:'en-US',hasTouch:true,reducedMotion:'reduce',serviceWorkers:'block'});
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(String(e)));
 page.setDefaultTimeout(5000);
 try{
   await context.route('**/*',r=>new URL(r.request().url()).origin===url&&!r.request().url().endsWith('.wasm')?r.continue():r.abort());
   await page.goto(url,{waitUntil:'domcontentloaded',timeout:15000});await page.evaluate(setup);
   const sheet=()=>page.locator('.sheet:not(.parked)').last();
   const button=label=>sheet().getByRole('button',{name:label,exact:true});
   const idle=()=>page.waitForFunction(()=>!q.sheet.body.hasAttribute('aria-busy'));
   const show=async()=>{await page.evaluate(()=>q.show());await idle();};
   const confirm=()=>page.getByRole('alertdialog').getByRole('button').last().click();
   await test({page,sheet,button,idle,show,confirm});
   assert.deepEqual(errors,[]);
   console.log('PASS',name);
 }finally{await context.close();}
}
try{
 await visit('REG-BOOKMARK-MULTILINE/RESTORING',async({page,sheet,button})=>{
   await page.evaluate(async()=>q.seed('old memo'));
   for(const note of ['alpha\nbeta','alpha\r\nbeta','alpha\rbeta']){
     await page.evaluate(async note=>{q.app.bookmarks.setNote(9n,{note});await q.sync();q.base.editBookmarkNote(q.app,9n,'Ordinary bookmark');},note);
     assert.equal(await sheet().locator('textarea').inputValue(),note.replace(/\r\n?/g,'\n'));
     await button('Save').click();await page.waitForFunction(()=>!document.querySelector('.sheet:not(.parked)'));
     const result=await page.evaluate(async()=>{await q.sync();return q.fresh();});assert.equal(result.bookmark,note);
   }
   await page.evaluate(()=>{const original=q.db.loadProject.bind(q.db);q.readStarted=false;const gate=new Promise(r=>q.release=r);q.db.loadProject=async(...args)=>{const record=await original(...args);q.readStarted=true;await gate;return record;};q.binding=q.ws.bind();});
   await page.waitForFunction(()=>q.readStarted);
   await page.evaluate(()=>q.base.editBookmarkNote(q.app,9n,'Ordinary bookmark'));
   assert.equal(await page.locator('.sheet:not(.parked)').count(),0);
   assert.match(await page.locator('.toast').textContent(),/still being restored/);
   await page.evaluate(async()=>{q.release();await q.binding;q.base.editBookmarkNote(q.app,9n,'Ordinary bookmark');});await sheet().locator('textarea').fill('new note');await button('Save').click();
   const result=await page.evaluate(async()=>{await q.sync();return q.fresh();});assert.equal(result.bookmark,'new note');
 });
 await visit('REG-IMPORT-SAVE-RECEIPT',async({page,button,idle,show,confirm})=>{
   await page.evaluate(async()=>{await q.seed('archived');await q.named('Archived');await q.seed('current');q.origConfirm=q.app.notes.confirmPrimarySave.bind(q.app.notes);q.app.notes.confirmPrimarySave=async()=>false;});
   await show();await button('Restore').click();await confirm();await idle();
   assert.match(await page.locator('.sheet [role=status]').textContent(),/autosave was not confirmed/);
   const old=await page.evaluate(()=>q.fresh());assert.equal(old.bookmark,'current');
   await page.evaluate(()=>{q.app.notes.confirmPrimarySave=q.origConfirm;});
   await button('Restore').click();await confirm();await idle();assert.match(await page.locator('.sheet [role=status]').textContent(),/Restored and saved/);
   const result=await page.evaluate(()=>q.fresh());assert.deepEqual(result,{memo:'archived',mirrorMemo:'archived',bookmark:'archived'});
 });
 await visit('REG-BULK-HISTORY-VISIBILITY',async({page,sheet,button,idle,show})=>{
   await page.evaluate(async()=>{await q.seed('third');q.app._undoStack.push({type:'comment',addr:7n,before:'first',after:'second',_seq:1},{type:'comment',addr:7n,before:'second',after:'third',_seq:2});
     const original=q.app.notes.confirmPrimarySave.bind(q.app.notes);let n=0;q.hit=false;q.app.notes.confirmPrimarySave=async opts=>{const ok=await original(opts);if(++n!==1)return ok;return new Promise(r=>{q.hit=true;q.release=()=>r(ok);});};});
   await show();await sheet().getByRole('combobox',{name:'Undo destination'}).selectOption('2');await button('Undo to selected point').click();await page.waitForFunction(()=>q.hit);
   await sheet().locator('.sheet-done').click();await page.waitForFunction(()=>!q.sheet.root.isConnected);await page.evaluate(()=>q.release());await idle();
   const result=await page.evaluate(async()=>{await q.app.notes.flush();return {memo:(await q.db.loadStore(q.app.notes.id)).entries.comments.get('7'),undo:q.app._undoStack.length,redo:q.app._redoStack.length};});
   assert.deepEqual(result,{memo:'first',undo:0,redo:2});assert.match(await page.locator('.toast').textContent(),/Undid 2 edits/);
 });
 await visit('REG-NAMED-DB-REOPEN and REG-SNAPSHOT-VISIBLE-FEEDBACK',async({page,sheet,button,idle,show,confirm})=>{
   await page.evaluate(async()=>{await q.seed('prior');await q.named('Old');});
   await show();await sheet().locator('input').fill('new copy');
   await page.evaluate(()=>q.db.close());
   await button('Save current state').click();await idle();assert.equal(await page.locator('.sheet [role=status]').textContent(),'Saved.');
   assert.equal((await page.evaluate(()=>q.versions())).length,2);
   await sheet().locator('.sheet-done').click();await page.waitForFunction(()=>!q.sheet.root.isConnected);
   await page.evaluate(async()=>{for(let i=2;i<32;i++)await q.named('Sample '+i);});
   await show();await sheet().locator('input').fill('overflow draft');await button('Save current state').click();await idle();
   assert.match(await page.locator('.sheet [role=status]').textContent(),/Snapshot limit reached/);
   const box=await page.evaluate(()=>{const b=document.querySelector('.sheet .sheet-body').getBoundingClientRect(),s=document.querySelector('.sheet [role=status]').getBoundingClientRect();return {b:b.bottom,s:s.bottom,t:s.top};});
   assert.ok(box.s<=Math.min(box.b,852) && box.t>=0,'status must remain visually reachable');
   assert.equal(await sheet().locator('input').inputValue(),'overflow draft');
   assert.equal((await page.evaluate(()=>q.versions())).length,32);
   await button('Delete').first().click();await confirm();await idle();await button('Save current state').click();await idle();
   assert.equal(await page.locator('.sheet [role=status]').textContent(),'Saved.');
   assert.equal((await page.evaluate(()=>q.versions())).length,32);
 });
 await visit('REG-ORDINARY-BACKUP-READ and R23 second-store abort',async({page,show,sheet,button,idle})=>{
   await page.evaluate(async()=>{await q.seed('prior');const original=q.db.loadProject.bind(q.db);let fail=true;q.db.loadProject=async (...a)=>{if(fail){fail=false;throw Error('ordinary project read failed');}return original(...a);};await q.ws.bind();});
   await show();await sheet().locator('input').fill('incomplete');await button('Save current state').click();await idle();
   assert.match(await page.locator('.sheet [role=status]').textContent(),/restoration is incomplete/);
   assert.equal((await page.evaluate(()=>q.versions())).length,0);
   const result=await page.evaluate(async()=>{try{q.ws.exportProject();return {rejected:false};}catch(e){return {rejected:true,code:e.code};}});
   assert.deepEqual(result,{rejected:true,code:'HEX_PROJECT_BACKUP_INCOMPLETE'});
   // Real native transaction: throwing synchronously when issuing the second
   // delete must abort the already-issued session delete.
   const removed=await page.evaluate(async()=>{
      const {DeltaSessionStore,DELTA_SESSION_FORMAT,DELTA_SESSION_VERSION}=await import('/js/cache/delta-session.js');
      const store=new DeltaSessionStore({indexedDB,localStorage:null}),key='ordinary-test-backup';
      const payload={format:DELTA_SESSION_FORMAT,version:DELTA_SESSION_VERSION,fingerprint:{fileName:'sample',fileSize:1,sliceIndex:-1,architecture:'arm64',binaryId:'bin_sha256_'+'a'.repeat(64)},updatedAt:1000,delta:{comments:{7:'old'},bookmarks:[{addr:'9',note:'old'}]},resume:{}};
      if(!await store.save(key,payload))return {setup:false};
      const db=await store._openDb(),orig=db.transaction.bind(db);
      db.transaction=(stores,mode,...args)=>{const tx=orig(stores,mode,...args);if(mode==='readwrite'){const os=tx.objectStore.bind(tx);tx.objectStore=name=>{const table=os(name);if(name==='recents')table.delete=()=>{throw Error('second delete failed');};return table;};}return tx;};
      const receipt=await store.remove(key);db.transaction=orig;const durable=await store.load(key);return {setup:true,receipt,memo:durable?.delta?.comments?.['7']??null};
   });
   assert.deepEqual(removed,{setup:true,receipt:false,memo:'old'});
 });
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
