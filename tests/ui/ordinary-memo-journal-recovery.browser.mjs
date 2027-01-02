// Ordinary recovery panel, synthetic memo-only receipts; no app startup or files loaded.
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const server = http.createServer(async (req,res) => {
  const pathname = new URL(req.url,'http://fixture').pathname;
  if (pathname === '/') {
    res.setHeader('Content-Type','text/html');
    return res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/css/app.css"><link rel="stylesheet" href="/css/ux.css"></head><body><main></main><div id="overlays"></div></body></html>');
  }
  try {
    if (!/^\/(?:js\/.*\.js|css\/.*\.css)$/.test(pathname) || pathname.includes('..')) throw Error('not fixture resource');
    // Opaque srcdoc has origin null. Only this isolated local fixture
    // serves module source cross-origin; no application access policy is
    // changed and no protected runtime or file is loaded.
    res.setHeader('Access-Control-Allow-Origin','*');
    res.setHeader('Content-Type',pathname.endsWith('.css')?'text/css':'text/javascript');
    let source=await fs.readFile(path.join(root,pathname),'utf8');
    if (pathname==='/js/app.js') {
      // This fixture exercises the real App prototype's ordinary status
      // methods without constructing the full app or loading a file.
      const boot=source.lastIndexOf("\nif (typeof window !== 'undefined' && typeof document !== 'undefined') {");
      if (boot<0 || !source.slice(boot).includes('const app = new App();')) throw Error('fixture could not locate the app startup boundary');
      source=source.slice(0,boot);
    }
    res.end(source);
  } catch {res.statusCode=404;res.end();}
});
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
const browser = await chromium.launch({headless:true});
const errors=[];
const url='http://127.0.0.1:'+server.address().port+'/';
async function open({records=[],code=null,readError=null,locale='en',legacy=false,dirty=false}={}) {
  const context=await browser.newContext({viewport:{width:375,height:680},permissions:['clipboard-read','clipboard-write'],serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(String(e)));
  await page.goto(url);
  await page.evaluate(async({records,code,readError,locale,legacy,dirty})=>{
    const {setLang}=await import('/js/i18n.js');setLang(locale);
    const {showNotes}=await import('/js/tools-base.js');
    const {closeAllSheets}=await import('/js/ui.js');
    let list=records, warning=code, unreadable=readError, failAck=false;
    const listeners=new Set(), calls=[], canonical=new Map([['1','Current primary memo']]);
    const note={
      id:'ordinary-fixture',memoryOnly:false,dirty,comments:canonical,count:1,structs:[],
      legacyMigrationRecoveryError:legacy?{code:'LEGACY_MIGRATION_RECOVERY'}:null,
      nameEntries:()=>[],commentCount:()=>canonical.size,toJSON:()=>JSON.stringify({comments:Object.fromEntries(canonical)}),
      subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);},
      get ordinaryMemoRecoveryError(){return warning?{code:warning}:null;},
      ordinaryMemoRecoveryRecords(){return {records:structuredClone(list),error:unreadable?{code:unreadable}:null,capacity:{count:list.length,limit:2048,bytes:100,maxBytes:2*1024*1024}};},
      acknowledgeOrdinaryMemoRecovery(id,witness){
        calls.push({id,witness});
        const row=list.find(r=>r.id===id);
        if (failAck==='throw') throw Error('fixture acknowledgment failure');
        if (failAck||unreadable||row?.witness!==witness) return false;
        list=list.filter(r=>r.id!==id);
        if (!list.some(r=>r.phase==='confirmed'&&r.conflict&&!r.superseded)) warning=null;
        return true;
      },
    };
    const app={notes:note,backend:{gen:1},store:{get:k=>k==='sliceIndex'?-1:null}};
    const emit=()=>{for(const fn of listeners)fn();};
    const change=(id,patch,notify=true)=>{
      list=list.map(r=>r.id===id?{...r,...patch}:r);if(notify)emit();
    };
    window.fixture={
      view:()=>({records:structuredClone(list),code:warning,readError:unreadable,calls:structuredClone(calls),canonical:Object.fromEntries(canonical)}),
      change,readError:v=>{unreadable=v;},failAck:v=>{failAck=v;},
      switchScope:()=>{app.backend.gen++;},
      failCopy:()=>{
        const clipboard=navigator.clipboard,oldExec=document.execCommand;
        Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('fixture copy denied');}}});
        document.execCommand=()=>false;
        window.fixture.restoreCopy=()=>{Object.defineProperty(navigator,'clipboard',{configurable:true,value:clipboard});document.execCommand=oldExec;};
      },
      deferCopy:()=>{
        const clipboard=navigator.clipboard;let settle;
        Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:()=>new Promise(resolve=>{settle=resolve;})}});
        window.fixture.resolveCopy=()=>{settle?.();Object.defineProperty(navigator,'clipboard',{configurable:true,value:clipboard});};
      },
      close:()=>closeAllSheets(),
    };
    showNotes(app);
  },{records,code,readError,locale,legacy,dirty});
  return {page,context};
}
// Real NoteStore and real browser localStorage. The two failures are injected
// only in this fresh origin: an external legacy-style base overwrite and a
// quota denial on a new recovery receipt, not a native-race frequency claim.
async function openActual(mode) {
  const context=await browser.newContext({viewport:{width:375,height:680},permissions:['clipboard-read','clipboard-write'],serviceWorkers:'block'});
  const page=await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror',e=>errors.push(String(e)));
  await page.goto(url);
  await page.evaluate(async mode=>{
    const {setLang}=await import('/js/i18n.js');setLang('en');
    const {showNotes}=await import('/js/tools-base.js');
    const {NoteStore}=await import('/js/names.js');
    const {App}=await import('/js/app.js');
    const id='ordinary-native-recovery-'+mode, baseKey='hex.notes.'+id;
    let denyJournal=false,denyPrimary=false,denyRead=false;
    const storage={get length(){return localStorage.length;},key:k=>localStorage.key(k),getItem:k=>{
      if(denyRead&&k.startsWith('hex.ordinary-memo-receipt.v1:'))throw new DOMException('fixture receipt read denied','SecurityError');
      return localStorage.getItem(k);
    },
      setItem(k,v){if((denyJournal&&k.startsWith('hex.ordinary-memo-receipt.v1:'))||(denyPrimary&&k===baseKey+'.delta.comments.2'))throw Object.assign(Error('fixture quota'),{name:'QuotaExceededError'});localStorage.setItem(k,v);},
      removeItem:k=>localStorage.removeItem(k)};
    const make=()=>new NoteStore(id,[],{storage,enableSync:false});
    let notes=make();
    if (!notes.setComment(1n,'Confirmed ordinary memo') || !await notes.confirmPrimarySave({commentAddr:1n})) throw Error('ordinary seed did not commit');
    if (mode==='conflict') {
      const raw=JSON.parse(localStorage.getItem(baseKey));
      raw.comments['1']='Current legacy alternative';
      localStorage.setItem(baseKey,JSON.stringify(raw));
      notes.dispose(); notes=make();
    } else if (mode==='read-refresh') {
      denyRead=true;
      notes.dispose();notes=make();
    } else if (mode==='unrelated-primary') {
      denyPrimary=true;
      if (notes.setComment(2n,'Separate failed primary draft')) throw Error('primary quota fault unexpectedly accepted');
      const raw=JSON.parse(localStorage.getItem(baseKey));
      raw.comments['1']='Current legacy alternative';
      localStorage.setItem(baseKey,JSON.stringify(raw));
      notes.ordinaryMemoRecoveryRecords();
    } else if (mode==='quota') {
      denyJournal=true;
      if (notes.setComment(2n,'Dirty quota draft')) throw Error('quota fault unexpectedly accepted');
    } else if (mode==='healthy') {
      for(let i=0;i<8;i++) {
        if (!notes.setComment(1n,'Healthy edit '+i) || !await notes.confirmPrimarySave({commentAddr:1n})) throw Error('healthy ordinary edit did not commit');
      }
      if (!notes.save() || !await notes.confirmPrimarySave()) throw Error('healthy ordinary compaction did not commit');
    }
    const status=document.createElement('span');status.id='fixture-save-status';document.body.append(status);
    const uiState={sliceIndex:-1};
    const app=Object.assign(Object.create(App.prototype),{notes,backend:{gen:1},dom:{stRight:status},
      _lastSaveErrorToastAt:Date.now(),store:{get:k=>uiState[k]??null,set:patch=>Object.assign(uiState,patch)}});
    // The actual attachment uses these methods. Keep the test fixture to
    // ordinary status callbacks rather than launching or opening a file.
    notes.onSaveError=err=>app._reportSaveError(err);
    notes.onSaveSuccess=()=>app._clearSaveError();
    notes.onChange=event=>{
      if(event?.kind==='ordinary-memo-recovery'||event?.kind==='legacy-memo-recovery')app._syncOrdinaryNoteRecoveryStatus(notes);
    };
    app._syncOrdinaryNoteRecoveryStatus(notes);
    window.actual={
      view:async()=>{
        const fresh=make();
        try {return {records:notes.ordinaryMemoRecoveryRecords().records,warning:notes.ordinaryMemoRecoveryError?.code??null,
          error:notes.lastSaveError?.code??null,dirty:notes.dirty,receipt:await notes.confirmPrimarySave(),
          primary:fresh.comment(1n),second:fresh.comment(2n),localSecond:notes.comment(2n),base:localStorage.getItem(baseKey),
          status:{active:!!app._saveErrorActive,badge:status.classList.contains('status-save-error'),label:status.textContent,title:status.title,
            recoveryOnly:uiState.saveErrorRecoveryOnly===true,saveError:uiState.saveError??null}};}
        finally {fresh.dispose();}
      },
      restoreQuota:()=>{denyJournal=false;},
      restoreRead:()=>{denyRead=false;},
      relabel:locale=>{setLang(locale);app._syncOrdinaryNoteRecoveryStatus(notes);},
    };
    showNotes(app);
  },mode);
  return {page,context};
}
const record=(id,extra={})=>({id,kind:'point',key:'1',generation:'g1',before:'Previous memo',after:'Separate memo '+id,
  phase:'confirmed',conflict:true,superseded:false,witness:'exact witness '+id,...extra});
const copy=(p,n)=>p.getByRole('button',{name:'Copy recovery copy '+n,exact:true});
const ack=(p,n)=>p.getByRole('button',{name:'Acknowledge recovery copy '+n,exact:true});
const waitEnabled=(p,label)=>p.waitForFunction(name=>document.querySelector('[aria-label="'+name+'"]')?.disabled===false,label);
const view=p=>p.evaluate(()=>fixture.view());
const confirm=p=>p.getByRole('button',{name:'Remove copied record',exact:true});
const warning=p=>p.getByText('Recovery copies are separate from the current saved notes', {exact:false});
try {
  {
    const {page:p,context:c}=await open();
    try {
      assert.equal(await warning(p).count(),0);
      assert.equal(await p.getByText('Manage other recovery copies',{exact:false}).count(),0);
      assert.deepEqual((await view(p)).canonical,{'1':'Current primary memo'});
      console.log('healthy empty recovery: PASS');
    } finally {await c.close();}
  }
  {
    const records=[record('active'),record('matched',{conflict:false}),record('superseded',{superseded:true}),record('draft',{phase:'pending'})];
    const {page:p,context:c}=await open({records,code:'ORDINARY_MEMO_JOURNAL_CONFLICT',legacy:true});
    try {
      await warning(p).waitFor();
      assert(await p.getByText('Recovery copy 1: Confirmed copy differs from browser fallback storage',{exact:true}).isVisible());
      assert.equal(await p.getByText('Recovery copy 4: Unconfirmed draft',{exact:true}).isVisible(),false);
      assert(await p.getByText('Copy preserved memo list',{exact:true}).isVisible(),'legacy recovery remains separately available');
      assert(await ack(p,1).isDisabled());
      await copy(p,1).click();
      await waitEnabled(p,'Acknowledge recovery copy 1');assert(await ack(p,1).isEnabled());
      const payload=JSON.parse(await p.evaluate(()=>navigator.clipboard.readText()));
      assert.equal(payload.format,'hex-ordinary-memo-recovery-v1');
      assert.deepEqual(payload.record,{id:'active',kind:'point',key:'1',generation:'g1',before:'Previous memo',after:'Separate memo active',phase:'confirmed',conflict:true,superseded:false});
      await ack(p,1).click();
      assert(await p.getByRole('alertdialog').isVisible());
      await p.getByRole('button',{name:'Cancel',exact:true}).click();
      assert.equal((await view(p)).calls.length,0);
      await ack(p,1).click();await confirm(p).click();
      assert.deepEqual((await view(p)).calls,[{id:'active',witness:'exact witness active'}]);
      assert.deepEqual((await view(p)).canonical,{'1':'Current primary memo'});
      assert.equal(await warning(p).count(),0);
      const summary=p.getByText('Manage other recovery copies (3)',{exact:true});
      await summary.click();
      assert(await p.getByText('Recovery copy 1: Copy matches browser fallback storage',{exact:true}).isVisible());
      assert(await p.getByText('Recovery copy 2: Superseded recovery copy',{exact:true}).isVisible());
      assert(await p.getByText('Recovery copy 3: Unconfirmed draft',{exact:true}).isVisible());
      console.log('active/retained/pending classification, exact copy, cancel and scoped acknowledgment: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await open({records:[record('changing')],code:'ORDINARY_MEMO_JOURNAL_CONFLICT'});
    try {
      await copy(p,1).click();await ack(p,1).click();
      await p.evaluate(()=>fixture.change('changing',{witness:'changed witness',after:'Newer separate memo'}));
      await confirm(p).click();
      assert.equal((await view(p)).calls.length,0,'stale acknowledgment never reaches delete API');
      assert(await ack(p,1).isDisabled());
      await p.getByText('The recovery copy changed or could not be verified.',{exact:false}).waitFor();
      await copy(p,1).click();
      await waitEnabled(p,'Acknowledge recovery copy 1');
      assert.equal(JSON.parse(await p.evaluate(()=>navigator.clipboard.readText())).record.after,'Newer separate memo');
      await p.evaluate(()=>fixture.failAck(true));await ack(p,1).click();await confirm(p).click();
      assert.equal((await view(p)).records.length,1);
      await p.evaluate(()=>fixture.failAck('throw'));await ack(p,1).click();await confirm(p).click();
      assert.equal((await view(p)).records.length,1,'thrown acknowledgment never claims removal');
      assert.deepEqual((await view(p)).canonical,{'1':'Current primary memo'});
      await p.evaluate(()=>fixture.failAck(false));await ack(p,1).click();await confirm(p).click();
      assert.equal((await view(p)).records.length,0);
      assert.deepEqual((await view(p)).canonical,{'1':'Current primary memo'});
      console.log('stale witness, explicit backend failure, retry: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await open({records:[record('older',{superseded:true}),record('newer',{supersedes:['older']})],code:'ORDINARY_MEMO_JOURNAL_CONFLICT'});
    try {
      await copy(p,2).click();
      await waitEnabled(p,'Copy recovery copy 2');
      assert(await ack(p,2).isDisabled(),'do not remove supersession evidence before the predecessor');
      assert(await p.getByText('Copy and acknowledge the older recovery copies this record supersedes first.',{exact:true}).isVisible());
      await p.getByText('Manage other recovery copies (1)',{exact:true}).click();
      await copy(p,1).click();await ack(p,1).click();await confirm(p).click();
      assert(await ack(p,1).isEnabled(),'the already copied successor can now be acknowledged');
      await ack(p,1).click();await confirm(p).click();
      assert.deepEqual((await view(p)).calls.map(x=>x.id),['older','newer']);
      assert.deepEqual((await view(p)).canonical,{'1':'Current primary memo'});
      console.log('predecessor-first explicit acknowledgment preserves supersession order: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await open({records:[record('cap',{conflict:false})],code:'ORDINARY_MEMO_JOURNAL_CAPACITY',dirty:true});
    try {
      await p.getByText('Recovery storage is full or unavailable',{exact:false}).waitFor();
      await p.getByText('Manage other recovery copies (1)',{exact:true}).click();
      await p.evaluate(()=>fixture.failCopy());await copy(p,1).click();
      await p.waitForFunction(()=>!document.querySelector('[aria-label="Copy recovery copy 1"]').disabled);
      assert(await ack(p,1).isDisabled(),'failed clipboard does not enable acknowledge');
      assert.equal((await view(p)).calls.length,0);
      await p.evaluate(()=>fixture.restoreCopy());
      await p.evaluate(()=>fixture.readError('ORDINARY_MEMO_JOURNAL_READ'));
      await p.getByRole('button',{name:'Refresh recovery copies',exact:true}).click();
      assert(await p.getByText('Could not read all recovery copies.',{exact:false}).isVisible());
      // The manager may remain open after a re-render.
      if (!(await copy(p,1).isVisible())) await p.getByText('Manage other recovery copies (1)',{exact:true}).click();
      assert(await copy(p,1).isDisabled());assert(await ack(p,1).isDisabled());
      await p.evaluate(()=>fixture.readError(null));
      await p.getByRole('button',{name:'Refresh recovery copies',exact:true}).click();
      if (!(await copy(p,1).isVisible())) await p.getByText('Manage other recovery copies (1)',{exact:true}).click();
      await copy(p,1).click();await ack(p,1).click();await confirm(p).click();
      assert.equal((await view(p)).records.length,0);
      assert.deepEqual((await view(p)).canonical,{'1':'Current primary memo'});
      console.log('capacity guidance, copy failure, unreadable/retry and explicit removal: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await open({records:[record('scope')],code:'ORDINARY_MEMO_JOURNAL_CONFLICT'});
    try {
      await p.evaluate(()=>fixture.deferCopy());await copy(p,1).click();
      await p.evaluate(()=>fixture.switchScope());await p.evaluate(()=>fixture.resolveCopy());
      assert(await ack(p,1).isDisabled());
      assert.equal((await view(p)).calls.length,0);
      console.log('stale editor scope during asynchronous copy: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await open({records:[record('ja',{after:'あ'.repeat(160)})],code:'ORDINARY_MEMO_JOURNAL_CONFLICT',locale:'ja'});
    try {
      await p.getByRole('button',{name:'回復用コピー 1 をコピー',exact:true}).waitFor();
      assert(await p.getByRole('button',{name:'回復用コピー 1 を確認済みにする',exact:true}).isDisabled());
      const rect=await p.getByRole('button',{name:'回復用コピー 1 をコピー',exact:true}).boundingBox();
      assert(rect.width>0&&rect.x>=0&&rect.x+rect.width<=375,'mobile recovery control is horizontally visible');
      console.log('Japanese accessible labels and narrow viewport: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await open({records:Array.from({length:81},(_,i)=>record('page-'+i)),code:'ORDINARY_MEMO_JOURNAL_CONFLICT'});
    try {
      assert.equal(await p.locator('.ordinary-memo-recovery-record').count(),40);
      await p.getByRole('button',{name:'Next recovery copies',exact:true}).click();
      assert.equal(await p.locator('.ordinary-memo-recovery-record').count(),40);
      assert(await copy(p,41).isVisible());
      await p.getByRole('button',{name:'Next recovery copies',exact:true}).click();
      assert.equal(await p.locator('.ordinary-memo-recovery-record').count(),1);
      assert(await copy(p,81).isVisible());
      await p.getByRole('button',{name:'Previous recovery copies',exact:true}).click();
      assert(await copy(p,41).isVisible());
      console.log('bounded DOM with all recovery records reachable by pagination: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await openActual('healthy');
    try {
      const healthy=await p.evaluate(()=>actual.view());
      assert.equal(healthy.primary,'Healthy edit 7');
      assert.equal(healthy.warning,null);assert.equal(healthy.receipt,true);
      assert.equal(healthy.dirty,false);
      assert.equal(healthy.status.active,false);
      assert.equal(healthy.status.badge,false);
      assert.equal(healthy.status.recoveryOnly,false);assert.equal(healthy.status.label,'');
      assert.equal(await warning(p).count(),0);
      assert(!healthy.records.some(r=>r.phase==='confirmed'&&r.conflict&&!r.superseded));
      console.log('actual NoteStore repeated healthy edits and compaction need no manual acknowledgment: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await openActual('conflict');
    try {
      const before=await p.evaluate(()=>actual.view());
      assert.equal(before.primary,'Current legacy alternative');
      assert.equal(before.warning,'ORDINARY_MEMO_JOURNAL_CONFLICT');
      assert.equal(before.receipt,false);
      assert.equal(before.status.active,true);assert.equal(before.status.badge,true);
      assert.equal(before.status.recoveryOnly,true);
      assert.equal(before.status.label,'Memo recovery');
      assert.match(before.status.title,/Saved names & notes/);
      await p.evaluate(()=>actual.relabel('ja'));
      const localized=await p.evaluate(()=>actual.view());
      assert.equal(localized.status.recoveryOnly,true);
      assert.equal(localized.status.label,'メモの復旧');
      await p.evaluate(()=>actual.relabel('en'));
      const active=before.records.findIndex(r=>r.phase==='confirmed'&&r.conflict&&!r.superseded)+1;
      assert(active>0);
      await copy(p,active).click();
      await waitEnabled(p,'Acknowledge recovery copy '+active);
      const copied=JSON.parse(await p.evaluate(()=>navigator.clipboard.readText()));
      assert.equal(copied.record.after['1'],'Confirmed ordinary memo');
      await ack(p,active).click();await confirm(p).click();
      const after=await p.evaluate(()=>actual.view());
      assert.equal(after.base,before.base,'acknowledge never changes canonical bytes');
      assert.equal(after.primary,'Current legacy alternative');
      assert.equal(after.records.length,0);
      assert.equal(after.status.active,false);assert.equal(after.status.badge,false);
      assert.equal(after.status.recoveryOnly,false);assert.equal(after.status.label,'');
      console.log('actual NoteStore legacy-style overwrite recovery and exact scoped ack: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await openActual('quota');
    try {
      const before=await p.evaluate(()=>actual.view());
      assert.equal(before.primary,'Confirmed ordinary memo');
      assert.equal(before.second,null);assert.equal(before.localSecond,'Dirty quota draft');
      assert.equal(before.receipt,false);assert.equal(before.dirty,true);
      assert.equal(before.status.active,true);assert.equal(before.status.badge,true);
      assert.equal(before.status.recoveryOnly,false);assert.equal(before.status.label,'Autosave failed');
      await p.getByText('Recovery storage is full or unavailable',{exact:false}).waitFor();
      await p.getByText('Manage other recovery copies (1)',{exact:true}).click();
      await copy(p,1).click();await ack(p,1).click();await confirm(p).click();
      const acknowledged=await p.evaluate(()=>actual.view());
      assert.equal(acknowledged.base,before.base);
      assert.equal(acknowledged.receipt,false,'freeing a recovery slot cannot confirm the failed primary draft');
      assert.equal(acknowledged.dirty,true);assert.equal(acknowledged.localSecond,'Dirty quota draft');
      assert.equal(acknowledged.status.active,true);assert.equal(acknowledged.status.badge,true);
      assert.equal(acknowledged.status.recoveryOnly,false);assert.equal(acknowledged.status.label,'Autosave failed');
      await p.evaluate(()=>actual.restoreQuota());
      await p.getByRole('button',{name:'Retry save',exact:true}).click();
      await p.waitForFunction(async()=>!(await actual.view()).dirty);
      const saved=await p.evaluate(()=>actual.view());
      assert.equal(saved.second,'Dirty quota draft');assert.equal(saved.receipt,true);
      assert.equal(saved.status.active,false);assert.equal(saved.status.badge,false);
      assert.equal(saved.status.recoveryOnly,false);assert.equal(saved.status.label,'');
      console.log('actual NoteStore journal quota refusal, explicit copied record removal, primary retry: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await openActual('unrelated-primary');
    try {
      const before=await p.evaluate(()=>actual.view());
      assert.equal(before.primary,'Current legacy alternative');
      assert.equal(before.second,null);assert.equal(before.localSecond,'Separate failed primary draft');
      assert.equal(before.dirty,true);assert.equal(before.status.active,true);assert(before.error);
      assert.equal(before.status.recoveryOnly,false);assert.equal(before.status.label,'Autosave failed');
      const active=before.records.findIndex(r=>r.phase==='confirmed'&&r.conflict&&!r.superseded)+1;
      assert(active>0);
      await copy(p,active).click();await ack(p,active).click();await confirm(p).click();
      const after=await p.evaluate(()=>actual.view());
      assert.equal(after.base,before.base);assert.equal(after.error,before.error);
      assert.equal(after.status.badge,true);assert.equal(after.status.active,true);
      assert.equal(after.status.recoveryOnly,false);assert.equal(after.status.label,'Autosave failed');
      assert.equal(after.status.saveError,before.status.saveError);
      assert.equal(after.receipt,false);assert.equal(after.dirty,true);
      console.log('actual App status keeps independent failed primary draft after recovery acknowledgment: PASS');
    } finally {await c.close();}
  }
  {
    const {page:p,context:c}=await openActual('read-refresh');
    try {
      const before=await p.evaluate(()=>actual.view());
      assert.equal(before.primary,'Confirmed ordinary memo');
      assert.equal(before.warning,'ORDINARY_MEMO_JOURNAL_READ');
      assert.equal(before.status.active,true);assert.equal(before.status.label,'Memo recovery');
      await p.getByText('Could not read all recovery copies.',{exact:false}).waitFor();
      await p.evaluate(()=>actual.restoreRead());
      // Do not use a status helper or reread externally; the actual button
      // must clear the separately reported recovery warning.
      await p.getByRole('button',{name:'Refresh recovery copies',exact:true}).click();
      const after=await p.evaluate(()=>actual.view());
      assert.equal(after.base,before.base);assert.equal(after.primary,'Confirmed ordinary memo');
      assert.equal(after.warning,null);assert.equal(after.receipt,true);
      assert.equal(after.status.active,false);assert.equal(after.status.badge,false);
      assert.equal(after.status.label,'');assert.equal(after.status.saveError,null);
      assert.equal(await p.getByText('Could not read all recovery copies.',{exact:false}).count(),0);
      console.log('actual recovery retry synchronizes App badge without changing primary memo: PASS');
    } finally {await c.close();}
  }
  {
    // EP-021 / ordinary recovery refresh: exercise the same opaque
    // about:srcdoc sandbox flags and actual storage facade used for
    // userscript isolation. This is a local memo-only fixture, not the
    // protected userscript entry point. Frame storage is volatile.
    const c=await browser.newContext({viewport:{width:375,height:680},serviceWorkers:'block'});
    const p=await c.newPage();p.setDefaultTimeout(5000);
    p.on('pageerror',e=>errors.push(String(e)));
    const id='ordinary-opaque-recovery',baseKey='hex.notes.'+id;
    try {
      await p.goto(url);
      await p.evaluate(key=>localStorage.setItem(key,'parent fixture sentinel'),baseKey);
      const mount=async()=>{
        await p.evaluate(origin=>{
          document.querySelector('#opaque-recovery')?.remove();
          const frame=document.createElement('iframe');frame.id='opaque-recovery';
          frame.setAttribute('sandbox','allow-scripts allow-downloads');
          frame.srcdoc='<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="'+origin+'css/app.css"><link rel="stylesheet" href="'+origin+'css/ux.css"></head><body><main></main><div id="overlays"></div></body></html>';
          frame.style.width='100%';frame.style.height='640px';document.body.append(frame);
        },url);
        const frame=await (await p.locator('#opaque-recovery').elementHandle()).contentFrame();
        await frame.waitForURL('about:srcdoc');return frame;
      };
      let f=await mount();
      const setup=await f.evaluate(async({origin,id,baseKey})=>{
        let nativeDenied=false;
        try{void window.localStorage.length;}catch(error){nativeDenied=error.name==='SecurityError';}
        const {installOpaqueSandboxStorage}=await import(origin+'js/userscript/sandbox-storage.js');
        const installed=installOpaqueSandboxStorage(),stored=installed.localStorage;
        const {NoteStore}=await import(origin+'js/names.js');
        const {showNotes}=await import(origin+'js/tools-base.js');
        const {setLang}=await import(origin+'js/i18n.js');setLang('en');
        const {App}=await import(origin+'js/app.js');
        const beforeFrame=stored.getItem(baseKey);
        const notes=new NoteStore(id,[],{enableSync:false});
        const accepted=notes.setComment(1n,'Confirmed opaque-frame memo'),receipt=await notes.confirmPrimarySave({commentAddr:1n});
        const status=document.createElement('span');document.body.append(status);
        const uiState={sliceIndex:-1};
        const app=Object.assign(Object.create(App.prototype),{notes,backend:{gen:1},dom:{stRight:status},
          _lastSaveErrorToastAt:Date.now(),store:{get:k=>uiState[k]??null,set:patch=>Object.assign(uiState,patch)}});
        notes.onSaveError=error=>app._reportSaveError(error);
        notes.onSaveSuccess=()=>app._clearSaveError();
        notes.onChange=event=>{if(event?.kind==='ordinary-memo-recovery'||event?.kind==='legacy-memo-recovery')app._syncOrdinaryNoteRecoveryStatus(notes);};
        const baseBefore=stored.getItem(baseKey),descriptor=Object.getOwnPropertyDescriptor(window,'localStorage');
        Object.defineProperty(window,'localStorage',{configurable:true,get(){throw new DOMException('ordinary frame storage denied','SecurityError');}});
        notes.ordinaryMemoRecoveryRecords({notify:true});
        app._syncOrdinaryNoteRecoveryStatus(notes);
        window.opaqueRecovery={
          // Deliberately no recovery reread/status repair in view().
          view:()=>({warning:notes.ordinaryMemoRecoveryError?.code??null,local:notes.comment(1n),dirty:notes.dirty,
            base:stored.getItem(baseKey),status:{active:!!app._saveErrorActive,label:status.textContent,recoveryOnly:uiState.saveErrorRecoveryOnly===true,saveError:uiState.saveError??null}}),
          restore:()=>Object.defineProperty(window,'localStorage',descriptor),
          fresh:async()=>{const reader=new NoteStore(id,[],{enableSync:false});try{return {value:reader.comment(1n),receipt:await reader.confirmPrimarySave()};}finally{reader.dispose();}},
        };
        showNotes(app);
        return {opaque:self.origin==='null',srcdoc:location.href.startsWith('about:srcdoc'),nativeDenied,
          facadeInstalled:!!descriptor&&descriptor.value===stored,beforeFrame,accepted,receipt,baseBefore};
      },{origin:url,id,baseKey});
      assert.deepEqual([setup.opaque,setup.srcdoc,setup.nativeDenied,setup.facadeInstalled],[true,true,true,true]);
      assert.equal(setup.beforeFrame,null);assert.equal(setup.accepted,true);assert.equal(setup.receipt,true);
      const before=await f.evaluate(()=>opaqueRecovery.view());
      assert.equal(before.warning,'ORDINARY_MEMO_JOURNAL_READ');assert.equal(before.local,'Confirmed opaque-frame memo');
      assert.equal(before.base,setup.baseBefore);assert.equal(before.dirty,false);
      assert.deepEqual([before.status.active,before.status.label,before.status.recoveryOnly],[true,'Memo recovery',true]);
      await f.getByText('Could not read all recovery copies.',{exact:false}).waitFor();
      await f.evaluate(()=>opaqueRecovery.restore());
      // Actual ordinary UI refresh, rather than direct API reread, must
      // clear only the recovery warning and keep the frame memo untouched.
      await f.getByRole('button',{name:'Refresh recovery copies',exact:true}).click();
      const after=await f.evaluate(()=>opaqueRecovery.view());
      assert.equal(after.warning,null);assert.equal(after.base,before.base);assert.equal(after.local,before.local);assert.equal(after.dirty,false);
      assert.deepEqual([after.status.active,after.status.label,after.status.recoveryOnly,after.status.saveError],[false,'',false,null]);
      assert.equal(await f.getByText('Could not read all recovery copies.',{exact:false}).count(),0);
      assert.deepEqual(await f.evaluate(()=>opaqueRecovery.fresh()),{value:'Confirmed opaque-frame memo',receipt:true});
      assert.equal(await p.evaluate(key=>localStorage.getItem(key),baseKey),'parent fixture sentinel');
      f=await mount();
      const remounted=await f.evaluate(async({origin,baseKey})=>{
        const {installOpaqueSandboxStorage}=await import(origin+'js/userscript/sandbox-storage.js');
        const stored=installOpaqueSandboxStorage().localStorage;
        return {opaque:self.origin==='null',srcdoc:location.href.startsWith('about:srcdoc'),base:stored.getItem(baseKey)};
      },{origin:url,baseKey});
      assert.deepEqual(remounted,{opaque:true,srcdoc:true,base:null});
      assert.equal(await p.evaluate(key=>localStorage.getItem(key),baseKey),'parent fixture sentinel');
      console.log('actual opaque srcdoc storage facade recovery retry, isolated frame memo and App badge: PASS');
    } finally {await c.close();}
  }
  assert.deepEqual(errors,[]);
} finally { await browser.close(); await new Promise(resolve=>server.close(resolve)); }
