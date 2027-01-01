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
  for(const method of ['undoEdit','redoEdit','_applyUndoEntry','_restoreUndoEntry','nextEditSeq','exportProjectFile','importProjectFile','clearUndoHistory','canEditBookmarks','resetDeltaSession','_resetBoundDeltaSession'])app[method]=App.prototype[method];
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
 await visit('REG-BOOKMARK-ALTERNATE-EDITOR',async({page,sheet,button})=>{
   await page.evaluate(async()=>{
     const {editInstructionBookmarkNote}=await import('/js/panels-base.js');
     q.editBookmark=()=>editInstructionBookmarkNote(q.app,9n);
     await q.seed('ordinary memo');
   });
   for(const note of ['alpha\nbeta','alpha\r\nbeta','alpha\rbeta']){
     await page.evaluate(async note=>{
       q.app.bookmarks.setNote(9n,{note});await q.sync();q.editBookmark();
     },note);
     const field=sheet().locator('.field :is(input,textarea)');
     const displayed=await field.inputValue(),tag=await field.evaluate(node=>node.tagName);
     await button('Save').click();
     const actual=await page.evaluate(async()=>{await q.sync();return q.fresh();});
     console.log(JSON.stringify({test:'REG-BOOKMARK-ALTERNATE-EDITOR',note,tag,displayed,stored:actual.bookmark}));
     assert.equal(actual.bookmark,note,'unchanged ordinary bookmark text keeps native line endings');
     assert.equal(tag,'TEXTAREA');
     assert.equal(displayed,note.replace(/\r\n?/g,'\n'));
   }
   // Multiline Enter edits the text instead of silently saving; Ctrl+Enter
   // is the explicit keyboard submit. Single-line Enter remains submit.
   // REG-BOOKMARK-EARLY-INPUT (#10298): type before the deferred initial
   // selection, then wait past that callback before pressing Enter.
   await page.evaluate(async()=>{
     q.editBookmark();
     const input=document.querySelector('.sheet:not(.parked) textarea');
     input.focus();
     input.value='first';
     input.dispatchEvent(new Event('input',{bubbles:true}));
     input.setSelectionRange(5,5);
     await new Promise(resolve=>setTimeout(resolve,80));
   });
   const multi=sheet().locator('textarea');
   assert.deepEqual(await multi.evaluate(input=>[input.selectionStart,input.selectionEnd]),[5,5]);
   await multi.fill('first');
   await multi.press('End');await multi.press('Enter');await multi.press('End');await page.keyboard.insertText('second');
   assert.equal(await multi.inputValue(),'first\nsecond');
   assert.equal(await sheet().count(),1);
   await multi.press('Control+Enter');await sheet().waitFor({state:'detached'});
   assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'first\nsecond');
   await page.evaluate(()=>{q.app.bookmarks.setNote(9n,{note:'single line'});q.editBookmark();});
   const single=sheet().locator('input');await single.fill('IME draft');
   await single.dispatchEvent('keydown',{key:'Enter',isComposing:true,keyCode:229,bubbles:true});
   assert.equal(await sheet().count(),1);assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'single line');
   await single.press('Enter');await sheet().waitFor({state:'detached'});
   assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'IME draft');

   // The file's mirror begins restoration after the ordinary editor opens.
   // Preserve the typed draft and block both another open and a stale save.
   await page.evaluate(async()=>{
     await q.sync();q.editBookmark();
     const read=q.db.loadProject.bind(q.db);q.readStarted=false;
     const gate=new Promise(r=>q.release=r);
     q.db.loadProject=async(...args)=>{const row=await read(...args);q.readStarted=true;await gate;q.db.loadProject=read;return row;};
     q.binding=q.ws.bind();
   });
   await page.waitForFunction(()=>q.readStarted);
   await sheet().locator('input').fill('retained draft');await button('Save').click();
   assert.match(await sheet().locator('[role=alert]').textContent(),/restoration to finish/i);
   assert.equal(await sheet().locator('input').inputValue(),'retained draft');
   assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'IME draft');
   await page.evaluate(()=>q.editBookmark());assert.equal(await page.locator('.sheet:not(.parked)').count(),1);
   assert.match(await page.locator('.toast').textContent(),/still being restored/);
   await page.evaluate(async()=>{q.release();await q.binding;});
   await button('Save').click();await sheet().waitFor({state:'detached'});
   assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'retained draft');
   await page.evaluate(()=>{q.editBookmark();q.previousFile=q.app.store.get('fileInfo');q.app.store.set({fileInfo:{...q.previousFile}});});
   await sheet().locator('input').fill('stale file draft');await button('Save').click();
   assert.match(await sheet().locator('[role=alert]').textContent(),/file changed/i);
   assert.equal(await sheet().locator('input').inputValue(),'stale file draft');
   await page.evaluate(()=>{q.app.store.set({fileInfo:q.previousFile});q.dom.closeAllSheets();});
   assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'retained draft');

   await page.evaluate(()=>{q.editBookmark();q.setNote=q.app.bookmarks.setNote.bind(q.app.bookmarks);q.app.bookmarks.setNote=()=>null;});
   await sheet().locator('input').fill('rejected note');await button('Save').click();
   assert.match(await sheet().locator('[role=alert]').textContent(),/Could not update the bookmark note/i);
   assert.equal(await sheet().locator('input').inputValue(),'rejected note');
   assert.equal(await page.evaluate(()=>q.app.bookmarks.get(9n).note),'retained draft');
   await page.evaluate(()=>{q.app.bookmarks.setNote=q.setNote;});
   await button('Save').click();await sheet().waitFor({state:'detached'});
   const result=await page.evaluate(async()=>{await q.sync();return q.fresh();});
   assert.equal(result.bookmark,'rejected note');
   assert.match(await page.locator('.toast').textContent(),/Automatic save has not yet been confirmed/i);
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
 await visit('REG-ORDINARY-IMPORT-READY actual editor and picker',async({page,sheet,button})=>{
   await page.evaluate(async()=>{
     const {showComment}=await import('/js/tools-base.js');await q.seed('prior ordinary memo');
     q.app.recordUndo=e=>q.app._undoStack.push(e);
     q.importRaw=q.proj.serializeHexProject(q.proj.createHexProject({binary:q.ws.identity,comments:[{address:7n,value:'imported memo'}]}));
     const action=document.createElement('button');action.id='ordinary-import-action';action.textContent='Import ordinary project';
     q.importFinished=0;action.onclick=async()=>{await q.base.importProjectFromProduct(q.app);q.importFinished++;};document.body.append(action);
     q.holdBinding=()=>{const read=q.db.loadProject.bind(q.db),gate=new Promise(r=>q.releaseBind=r);q.readStarted=false;
       q.db.loadProject=async(...a)=>{q.readStarted=true;await gate;q.db.loadProject=read;return read(...a);};q.binding=q.ws.bind();};
     q.ws.invalidate();q.holdBinding();window.openMemo=()=>showComment(q.app,7n);
   });
   await page.waitForFunction(()=>q.readStarted);
   let choosers=0;page.on('filechooser',()=>choosers++);
   const action=page.locator('#ordinary-import-action');await action.click();
   await page.waitForFunction(()=>q.importFinished===1);assert.match(await page.locator('.toast').textContent(),/Wait for project restoration/);assert.equal(choosers,0);
   await page.evaluate(()=>openMemo());await sheet().locator('textarea').fill('new memo while binding');await button('Save').click();
   await page.waitForFunction(async()=>{await q.app.notes.flush();return(await q.db.loadStore(q.app.notes.id)).entries.comments.get('7')==='new memo while binding';});
   await page.evaluate(async()=>{q.releaseBind();await q.binding;q.dom.closeAllSheets();});
   assert.equal(await page.evaluate(async()=> (await q.db.loadStore(q.app.notes.id)).entries.comments.get('7')),'new memo while binding');
   const raw=await page.evaluate(()=>q.importRaw),file={name:'ordinary.hexproj',mimeType:'application/json',buffer:Buffer.from(raw)};
   const pending=page.waitForEvent('filechooser');await action.click();const first=await pending;
   await page.evaluate(()=>q.holdBinding());await page.waitForFunction(()=>q.readStarted);await first.setFiles(file);
   await page.waitForFunction(()=>q.importFinished===2);
   assert.match(await page.locator('.toast').textContent(),/Wait for project restoration/);
   await page.evaluate(async()=>{q.releaseBind();await q.binding;});
   assert.equal(await page.evaluate(async()=> (await q.db.loadStore(q.app.notes.id)).entries.comments.get('7')),'new memo while binding');
   const retry=page.waitForEvent('filechooser');await action.click();await(await retry).setFiles(file);
   await page.waitForFunction(()=>q.importFinished===3);assert.equal(await page.locator('.toast').textContent(),'Project restored.');
   assert.equal(await page.evaluate(async()=> (await q.db.loadStore(q.app.notes.id)).entries.comments.get('7')),'imported memo');
   // REG-IMPORT-RECEIPT-BINDING (#10298): switch after the import applied,
   // while its own confirmation is still in flight.
   await page.evaluate(()=>{
     q.ws.confirmImportedProjectSave=()=>new Promise(resolve=>{q.releaseReceipt=()=>resolve(false);});
   });
   const later=page.waitForEvent('filechooser');await action.click();await(await later).setFiles(file);
   await page.waitForFunction(()=>!!q.releaseReceipt);
   await page.evaluate(()=>{
     q.ws.invalidate();
     document.querySelector('.toast')?.remove();
     q.releaseReceipt();
   });
   await page.waitForFunction(()=>q.importFinished===4);
   assert.equal(await page.locator('.toast').count(),0);

 });
 await visit('REG-ORDINARY-RESET-RECOVERY native primary and mirror',async({page})=>{
   const result=await page.evaluate(async()=>{
     await q.seed('prior ordinary memo');
     const read=q.db.loadProject.bind(q.db),save=q.db.saveProject.bind(q.db);let fail=true;
     q.db.loadProject=async(...args)=>{if(fail){fail=false;throw Error('one transient project read failure');}return read(...args);};
     await q.ws.bind();const before=q.ws.canEditBookmarkMetadata();
     q.app._currentDeltaKey=()=> 'ordinary synthetic reset';
     q.app._captureDeltaEdits=()=>({memo:q.app.notes.comment(7n),bookmark:q.app.bookmarks.get(9n)?.note??null});
     q.app.deltaSession={remove:async(_key,{canRemove})=>canRemove()};
     q.db.saveProject=async()=>{throw Error('mirror quota failure');};
     let failure;try{await q.app.resetDeltaSession();}catch(e){failure=e.code;}
     const failed={failure,editable:q.ws.canEditBookmarkMetadata(),stored:await q.fresh()};
     q.db.saveProject=save;
     const reset=await q.app.resetDeltaSession();const cleared=await q.fresh();
     const editable=q.ws.canEditBookmarkMetadata();
     q.app.notes.setComment(7n,'new ordinary memo');await q.sync();
     const after=await q.fresh();return{before,failed,reset,cleared,editable,after};
   });
   assert.deepEqual(result,{before:false,failed:{failure:'HEX_RESET_PERSISTENCE',editable:false,stored:{memo:null,mirrorMemo:'prior ordinary memo',bookmark:'prior ordinary memo'}},reset:true,cleared:{memo:null,mirrorMemo:null,bookmark:null},editable:true,after:{memo:'new ordinary memo',mirrorMemo:'new ordinary memo',bookmark:null}});
 });
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
