// REG-ORDINARY-GUIDE-REPEAT, REG-ORDINARY-LONG-PRESS-CANCEL,
// REG-ORDINARY-COMMENT-LIMIT / REG-ORDINARY-COMMENT-AX,
// REG-ORDINARY-CONFIRM-REPEAT. Only no-file settings/sidebar and ordinary
// synthetic memo text on a private loopback origin; never open a file.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.env.ORDINARY_UI_BASELINE || resolve(import.meta.dirname, '../..'));
const mime = { '.js':'application/javascript', '.mjs':'application/javascript', '.css':'text/css',
  '.html':'text/html', '.json':'application/json', '.woff2':'font/woff2', '.svg':'image/svg+xml' };
const server = createServer(async (req,res) => {
  try {
    const name=new URL(req.url,'http://localhost').pathname.slice(1)||'index.html';
    if (name==='ordinary-fixture') {
      res.setHeader('content-type','text/html');
      return res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/css/ux.css"></head><body><main id="host"><button id="memo-open">Open ordinary comment</button></main><div id="overlays"></div></body></html>');
    }
    const file=resolve(root,name);
    if (!file.startsWith(root+sep)||name.endsWith('.wasm')) throw new Error('outside ordinary fixture');
    const data=await readFile(file);res.setHeader('content-type',mime[extname(file)]||'application/octet-stream');res.end(data);
  }catch{res.statusCode=404;res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_EXECUTABLE||undefined,args:['--no-sandbox']});
const failures=[];
console.log('Ordinary UI browser:',browser.version());
async function trial(label,fn,opts={}) {
  const ctx=await browser.newContext({viewport:{width:820,height:1180},locale:'en-US',reducedMotion:'reduce',serviceWorkers:'block',...opts});
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin&&!r.request().url().endsWith('.wasm')?r.continue():r.abort());
  const p=await ctx.newPage(),errors=[];p.setDefaultTimeout(5000);p.on('pageerror',e=>errors.push(e.message));
  try { await fn(p,ctx);assert.deepEqual(errors,[]);console.log('PASS',label); }
  catch(e) {failures.push(label);console.error('FAIL',label,e.stack||e);}
  finally {await ctx.close();}
}
async function settings(p) {
  await p.goto(origin+'/');await p.waitForFunction(()=>!!window.__hexUi?.router?.current,{},{timeout:15000});
  await p.locator('.sheet:not(.parked) .sheet-done').last().click({timeout:500}).catch(()=>{});
  await p.evaluate(()=>window.__hexUi.router.navigate('/settings'));
  await p.waitForFunction(()=>window.__hexUi.router.current.fullPath.split('?')[0]==='/settings');
  const selected=p.locator('[data-setting-group=language] [aria-checked=true]');
  if(await selected.innerText()!=='English')await p.locator('[data-setting-group=language] [role=radio]').filter({hasText:'English'}).click();
}
async function memoFixture(p,backend,locale='en') {
  await p.goto(origin+'/ordinary-fixture');
  await p.evaluate(async({backend,locale})=>{
    const [{ProductWorkspace},{NoteStore},{BookmarkStore},{NavigationHistory},{NotesIdbBackend},{showComment},{setLang}]=await Promise.all([
      '/js/workspace.js','/js/names.js','/js/cache/delta-session.js','/js/navigation.js','/js/platform/notes-idb.js','/js/tools-base.js','/js/i18n.js'].map(x=>import(x)));
    setLang(locale);document.documentElement.lang=locale;
    const state={fileInfo:{name:'sample.txt',size:32},sliceIndex:-1},db=backend==='idb'?new NotesIdbBackend({indexedDB,dbName:'ordinary-comment-test'}):null,storage=db?null:localStorage,owner='ordinary-comment-test',history=[];
    const app={notes:new NoteStore(owner,[],{idb:db,storage,enableSync:false}),patches:{list:()=>[],clear(){}},
      bookmarks:new BookmarkStore(),navigation:new NavigationHistory(),prefs:{},store:{get:k=>state[k],set:o=>Object.assign(state,o)},
      backend:{binaryId:'bin_sha256_'+'a'.repeat(64),gen:1},recordUndo:e=>history.push(e),updateChrome(){},scheduleDeltaSave(){}};
    const ws=app.workspace=new ProductWorkspace(app,{idb:db,storage});if(db)await app.notes.hydrateFromIdb();await ws.bind();
    app.notes.setComment(1n,'Prior confirmed memo');
    if(await ws.confirmEditSave({commentAddr:1n})!=='saved')throw Error('fixture seed receipt');
    document.querySelector('#memo-open').onclick=()=>showComment(app,1n);
    window.memoTest={read:async()=>{const fresh=new NoteStore(owner,[],{idb:db,storage,enableSync:false});if(db)await fresh.hydrateFromIdb();
      const result={live:app.notes.comment(1n),fresh:fresh.comment(1n),dirty:app.notes.dirty,history:history.length};fresh.dispose();return result;}};
  },{backend,locale});
}
try {
  await trial('R35: delayed onboarding import coalesces repeated actual clicks and allows a later open',async p=>{
    let release;const gate=new Promise(r=>release=r);
    await p.route('**/panels.js',async r=>{await gate;return r.continue();});
    await p.goto(origin+'/ordinary-fixture');
    await p.evaluate(async()=>{
      const [{renderSecondaryRoute},{setLang}]=await Promise.all([import('/js/ui/secondary.js'),import('/js/i18n.js')]);setLang('en');
      const app={prefs:{lang:'en',theme:'system',textSize:'m',explain:false},store:{get:k=>k==='theme'?'system':null},saveSettings(){return true}};
      const {root}=renderSecondaryRoute(app,{navigate(){}},{route:{id:'settings'}});document.querySelector('#host').replaceChildren(root);
    });
    const opener=p.getByRole('button',{name:/Show onboarding again/});
    const requestSeen=p.waitForRequest('**/panels.js');
    try {await opener.click();await requestSeen;await opener.click();await opener.click();}
    finally {release();}
    await p.locator('.welcome-sheet:not(.parked)').waitFor();
    // Wait for pending same-module promise continuations before counting sheets.
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.equal(await p.locator('.welcome-sheet').count(),1,'one onboarding sheet, not three nested copies');
    await p.locator('.welcome-sheet .sheet-done').click();await p.waitForFunction(()=>!document.querySelector('.welcome-sheet'));
    await opener.click();await p.locator('.welcome-sheet:not(.parked)').waitFor();assert.equal(await p.locator('.welcome-sheet').count(),1);
  });
  for(const end of ['touchEnd','touchCancel']) await trial('R44: native '+end+' followed by first intentional sidebar tap',async(p,ctx)=>{
    await settings(p);const drawer=p.locator('.nt-side-button');if(await drawer.getAttribute('aria-expanded')!=='true')await drawer.tap();
    await p.waitForFunction(()=>document.querySelector('.nt-side-button')?.getAttribute('aria-expanded')==='true');
    const point=await p.evaluate(()=>{const nav=document.querySelector('.nt-source nav'),r=nav.getBoundingClientRect();
      for(let y=r.top+10;y<r.bottom-4;y+=14)for(let x=r.left+8;x<r.right-6;x+=10){const e=document.elementFromPoint(x,y);if(nav.contains(e)&&!e.closest('button,a,input,select,textarea'))return{x,y}}
      return{x:r.left+5,y:r.top+5};});
    const cdp=await ctx.newCDPSession(p);await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
    await p.locator('.menu').waitFor({timeout:2500});
    await cdp.send('Input.dispatchTouchEvent',{type:end,touchPoints:[]});await cdp.detach();
    await p.locator('.menu').getByText('Edit sidebar…',{exact:true}).tap();
    await p.locator('.nt-side-editor:not(.parked)').waitFor({timeout:2000});
    assert.equal(await p.locator('.menu').count(),0);
    await p.locator('.nt-side-editor:not(.parked) .sheet-done').click();
  },{viewport:{width:393,height:852},hasTouch:true,isMobile:true});
  for(const backend of ['idb','local']) await trial('R52: '+backend+' over-limit drafts remain unchanged, correction persists',async p=>{
    await memoFixture(p,backend);await p.locator('#memo-open').click();const field=p.locator('.sheet:not(.parked) textarea'),save=p.getByRole('button',{name:'Save',exact:true});
    for(const [draft,keyboard] of [['A'.repeat(2001),false],['a'.repeat(1999)+'🙂',true]]) {
      await field.fill(draft);if(keyboard)await field.press('Control+Enter');else await save.click();
      await p.waitForFunction(()=>!document.querySelector('.sheet:not(.parked)')||document.querySelector('.sheet:not(.parked) textarea')?.getAttribute('aria-invalid')==='true');
      assert.equal(await field.count(),1,'oversize draft must not close the editor');
      assert.equal(await field.inputValue(),draft);
      assert.equal(await field.getAttribute('aria-invalid'),'true');
      assert.match(await p.locator('.sheet:not(.parked) [role=status]').textContent(),/2000/);
      assert.deepEqual(await p.evaluate(()=>memoTest.read()),{live:'Prior confirmed memo',fresh:'Prior confirmed memo',dirty:false,history:0});
    }
    const corrected='🙂'.repeat(1000);await field.fill(corrected);await save.click();await p.waitForFunction(()=>!document.querySelector('.sheet'));
    assert.deepEqual(await p.evaluate(()=>memoTest.read()),{live:corrected,fresh:corrected,dirty:false,history:1});
    await p.locator('#memo-open').click();assert.equal(await field.inputValue(),corrected);
  });
  for(const locale of ['en','ja'])await trial('R53: ordinary '+locale+' memo textbox accessible name',async(p,ctx)=>{
    await memoFixture(p,'local',locale);await p.locator('#memo-open').click();const field=p.locator('.sheet:not(.parked) textarea');await field.waitFor();
    const cdp=await ctx.newCDPSession(p),{root}=await cdp.send('DOM.getDocument'),{nodeId}=await cdp.send('DOM.querySelector',{nodeId:root.nodeId,selector:'.sheet:not(.parked) textarea'});
    const {node}=await cdp.send('DOM.describeNode',{nodeId}),{nodes}=await cdp.send('Accessibility.getPartialAXTree',{backendNodeId:node.backendNodeId,fetchRelatives:false});await cdp.detach();
    const ax=nodes.find(x=>x.backendDOMNodeId===node.backendNodeId);
    assert.equal(ax.role.value,'textbox');assert.equal(ax.ignored,false);assert.equal(ax.name.value,locale==='ja'?'メモ':'Comment');
  });
  await trial('R56: same held Enter cannot approve ordinary layout deletion, fresh gesture can',async(p,ctx)=>{
    await settings(p);const field=p.locator('.ui-layout-name'),save=p.getByRole('button',{name:'Save current layout'});await field.fill('Ordinary held key');await save.click();
    const trigger=p.getByRole('button',{name:'Delete “Ordinary held key”'}),dialog=p.locator('.dialog[role=alertdialog]');
    const stored=()=>p.evaluate(()=>JSON.parse(localStorage.getItem('hexviewer.layout-profiles.v1')).layouts.map(x=>x.name));
    await trigger.focus();await p.keyboard.down('Enter');await dialog.waitFor();await p.waitForFunction(()=>!!document.activeElement.closest('.dialog'));
    const cdp=await ctx.newCDPSession(p);await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:'\r',unmodifiedText:'\r',autoRepeat:true});
    await p.keyboard.up('Enter');await cdp.detach();
    assert.equal(await dialog.count(),1,'same held key cannot approve the confirmation');assert.deepEqual(await stored(),['Ordinary held key']);
    await p.keyboard.press('Escape');await dialog.waitFor({state:'hidden'});assert.deepEqual(await stored(),['Ordinary held key']);
    await trigger.focus();await p.keyboard.press('Enter');await dialog.waitFor();await p.waitForFunction(()=>!!document.activeElement.closest('.dialog'));
    await p.keyboard.press('Enter');await dialog.waitFor({state:'hidden'});assert.deepEqual(await stored(),[]);
    // Pointer and Space remain normal confirmation openers, with a separate
    // cancel gesture preserving the stored layout.
    await field.fill('Ordinary cancel control');await save.click();
    const control=p.getByRole('button',{name:'Delete “Ordinary cancel control”'});
    await control.click();await dialog.waitFor();
    await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.deepEqual(await stored(),['Ordinary cancel control']);
    await control.focus();await p.keyboard.down('Space');await p.keyboard.down('Space');
    assert.equal(await dialog.count(),0,'held Space opens only on release');
    await p.keyboard.up('Space');await dialog.waitFor();
    await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
    assert.deepEqual(await stored(),['Ordinary cancel control']);
  });
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
if(failures.length){console.error('Failed ordinary UI cases:',failures.join(', '));process.exitCode=1;}
