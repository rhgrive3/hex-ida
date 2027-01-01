// Ordinary no-file UI regressions: REG-JAN01-R07/R08/R09/R12/R15/R16/R27/R28/R39/R43/R45.
// Uses real product Settings/sidebar/Help and isolated synthetic browser storage.
// No opened file, sample, or analysis operation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const mime = { '.js':'application/javascript', '.mjs':'application/javascript', '.html':'text/html', '.css':'text/css', '.json':'application/json', '.woff2':'font/woff2' };
const server = http.createServer((req,res) => {
  const name = new URL(req.url,'http://localhost').pathname;
  res.setHeader('access-control-allow-origin','*');
  if (name === '/fixture') return res.writeHead(200, {'content-type':'text/html'}).end('<!doctype html><html lang="en"><body><div id="overlays"></div></body></html>');
  const p = path.resolve(root, '.' + (name === '/' ? '/index.html' : name));
  if (!p.startsWith(root + path.sep) || !fs.existsSync(p) || !fs.statSync(p).isFile() || path.extname(p) === '.wasm') return res.writeHead(404).end();
  res.writeHead(200, {'content-type':mime[path.extname(p)]||'application/octet-stream','cache-control':'no-store'});
  fs.createReadStream(p).pipe(res);
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = await chromium.launch(process.env.CHROMIUM_EXECUTABLE ? {executablePath:process.env.CHROMIUM_EXECUTABLE} : {});
let failures=0;
const check=async(id,name,fn)=>{
  try { const actual=await fn(); console.log(JSON.stringify({id,name,result:'PASS',actual})); }
  catch(e){failures++;console.log(JSON.stringify({id,name,result:'FAIL',error:String(e.message).slice(0,500)}));}
};
const SOURCE='hexviewer.source-list.v1', LAYOUT='hexviewer.layout-profiles.v1', PREFS='hexviewer.prefs.v1';
async function open(width=820,height=1180) {
  const ctx=await browser.newContext({viewport:{width,height},locale:'en-US',colorScheme:'light',reducedMotion:'reduce',serviceWorkers:'block'});
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  const p=await ctx.newPage(),errors=[];p.setDefaultTimeout(4000);p.on('pageerror',e=>errors.push(String(e)));
  await p.goto(origin+'/#/settings',{waitUntil:'domcontentloaded',timeout:20000});
  await p.waitForFunction(()=>!!window.__hexUi?.router?.current,{}, {timeout:20000});
  await p.locator('.sheet:not(.parked) .sheet-done').last().click({timeout:500}).catch(()=>{});
  await nav(p,'/settings');
  if(await p.locator('[data-setting-group=language] [aria-checked=true]').innerText()!=='English')await p.locator('[data-setting-group=language]').getByRole('radio',{name:'English'}).click();
  return {ctx,p,errors};
}
const nav=async(p,r)=>{await p.evaluate(r=>window.__hexUi.router.navigate(r),r);await p.waitForFunction(r=>window.__hexUi.router.current.fullPath===r,r)};
const choice=(p,k,v)=>p.locator('[data-setting-group='+k+']').getByRole('radio',{name:v,exact:true});
const selected=(p,k)=>p.locator('[data-setting-group='+k+'] [aria-checked=true]').innerText();
const draft=p=>p.locator('.ui-layout-name');
const saveLayout=async(p,name)=>{await draft(p).fill(name);await p.locator('.ui-layout-form button').click();await p.locator('.ui-layout-row').filter({hasText:name}).waitFor()};
const editor=p=>p.locator('.nt-side-editor');
const openEditor=async p=>{await p.locator('.ui-edit-sidebar').click();await editor(p).waitFor()};
const mapSwitch=p=>editor(p).locator('.nt-edit-label').filter({hasText:'File map'}).locator('input');
const mapState=async p=>({checked:await mapSwitch(p).isChecked(),shellOff:await p.locator('.nt-map-off').count(),stored:await p.evaluate(k=>JSON.parse(localStorage.getItem(k))?.list?.map??null,SOURCE),status:await editor(p).locator('.nt-edit-said').innerText()});
async function peerWrite(p,key,change) {
  await p.evaluate(async ({key,change})=>{
    const f=document.createElement('iframe');f.hidden=true;const loaded=new Promise(r=>f.onload=r);document.body.append(f);await loaded;
    const peer=f.contentWindow.localStorage, old=JSON.parse(peer.getItem(key));if(change==='source-map-on')old.list.map=true;else if(change==='source-map-off')old.list.map=false;else if(change==='source-peer-settings')old.list.places.find(x=>x.id==='settings').on=true;else if(change==='layout-replace'){old.layouts[0].layout.theme='dark';old.layouts[0].layout.textSize='xl'}else if(change==='layout-replace-light'){old.layouts[0].layout.theme='light';old.layouts[0].layout.textSize='m'}
    const notified=new Promise(r=>window.addEventListener('storage',function handler(e){if(e.key===key){window.removeEventListener('storage',handler);r()} }));peer.setItem(key,JSON.stringify(old));await notified;f.remove();
  },{key,change});
}
try {
  {
    const {ctx,p}=await open();
    try {
      await check('R07','preserve unsaved layout name across appearance redraw and language change',async()=>{
        await draft(p).fill('Draft ordinary layout');await choice(p,'theme','Dark').click();const themeDraft=await draft(p).inputValue();await choice(p,'text-size','L').click();const sizeDraft=await draft(p).inputValue();await choice(p,'language','日本語').click();const languageDraft=await draft(p).inputValue();await choice(p,'language','English').click();assert.equal(themeDraft,'Draft ordinary layout');assert.equal(sizeDraft,themeDraft);assert.equal(languageDraft,themeDraft);return {themeDraft,sizeDraft,languageDraft};
      });
      await choice(p,'language','English').click();
      await check('R27','keyboard radio route replacement retains focus for next key',async()=>{
        await choice(p,'language','English').focus();await p.keyboard.press('Home');await p.waitForTimeout(80);const first=await p.evaluate(()=>({text:document.activeElement?.textContent,group:document.activeElement?.closest('[data-setting-group]')?.dataset.settingGroup}));await p.keyboard.press('End');await p.waitForTimeout(80);const second=await selected(p,'language');assert.equal(first.group,'language');assert.equal(second,'English');return{first,second};
      });
      await choice(p,'language','English').click();
      await check('R28','confirmed deletion restores focus inside remaining Settings control',async()=>{
        await saveLayout(p,'Focus Sample');const del=p.getByRole('button',{name:'Delete “Focus Sample”'});await del.focus();await p.keyboard.press('Enter');await p.locator('.dialog').waitFor();await p.locator('.dialog').getByRole('button',{name:'Delete'}).click();await del.waitFor({state:'hidden'});const focused=await p.evaluate(()=>({tag:document.activeElement?.tagName,within:!!document.activeElement?.closest('.ui-layout-profiles')}));assert(focused.within);return focused;
      });
      await check('R45','stale preset selection refreshes real row and permits intentional retry',async()=>{
        await choice(p,'theme','Light').click();await choice(p,'text-size','M').click();await saveLayout(p,'Peer Sample');await peerWrite(p,LAYOUT,'layout-replace');
        const apply=p.getByRole('button',{name:'Apply “Peer Sample”'});await apply.click();const status=await p.locator('.ui-layout-profiles [role=status]').innerText(),staleTheme=await selected(p,'theme');await apply.click();const updatedTheme=await selected(p,'theme'),updatedSize=await selected(p,'text-size');assert.match(status,/changed/i);assert.equal(staleTheme,'Light');assert.equal(updatedTheme,'Dark');assert.equal(updatedSize,'XL');
        await peerWrite(p,LAYOUT,'layout-replace-light');
        const remove=p.getByRole('button',{name:'Delete “Peer Sample”'});await remove.click();await p.locator('.dialog').getByRole('button',{name:'Delete'}).click();
        const deleteStatus=await p.locator('.ui-layout-profiles [role=status]').innerText();
        const preserved=await p.evaluate(k=>JSON.parse(localStorage.getItem(k)).layouts[0].layout,LAYOUT);
        assert.match(deleteStatus,/changed/i);assert.equal(preserved.theme,'light');
        await remove.click();await p.locator('.dialog').getByRole('button',{name:'Delete'}).click();await remove.waitFor({state:'hidden'});
        return {status,staleTheme,updatedTheme,updatedSize,deleteStatus,preserved};
      });
      await check('R39','pending ordinary shortcut save refreshes mounted Help table',async()=>{
        await p.locator('.ui-navigation-key-settings').getByRole('button',{name:'Restore default keys'}).click();await p.waitForTimeout(40);
        await p.evaluate(async()=>{let start;const ready=new Promise(r=>start=r);navigator.locks.request('hexviewer.navigation-keys.v1',()=>{start();return new Promise(r=>window.releaseSettingsTest=r)});await ready;});
        try{await p.locator('select[data-nav-key=help]').selectOption('h');await p.locator('.ui-action-row').filter({hasText:/^Help$/}).click();await p.waitForFunction(()=>window.__hexUi.router.current.fullPath==='/help');const row=p.locator('.ui-shortcuts-card .ui-shortcut').filter({hasText:'Help / Shortcuts'});const before=await row.locator('kbd').allTextContents();await p.evaluate(()=>window.releaseSettingsTest());await p.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'{}').navigationKeys?.help==='h',PREFS);await p.waitForTimeout(80);const after=await row.locator('kbd').allTextContents();assert.deepEqual(after,['H']);
          await nav(p,'/settings');await p.locator('select[data-nav-key=help]').selectOption('j');
          await p.waitForFunction(k=>JSON.parse(localStorage.getItem(k)||'{}').navigationKeys?.help==='j',PREFS);
          await p.locator('.ui-action-row').filter({hasText:/^Help$/}).click();await p.waitForFunction(()=>window.__hexUi.router.current.fullPath==='/help');
          const immediate=await row.locator('kbd').allTextContents();assert.deepEqual(immediate,['J']);return {before,after,immediate};} finally{await p.evaluate(()=>window.releaseSettingsTest?.());}
      });
    } finally {await ctx.close();}
  }
  {
    const {ctx,p,errors}=await open(1280,900);
    try {
      await openEditor(p);
      await check('R08','failed sidebar save visible and next valid save retains pending edit',async()=>{
        await p.evaluate(k=>{const old=Storage.prototype.setItem;let first=true;Storage.prototype.setItem=function(key,v){if(first&&key===k){first=false;throw new DOMException('synthetic quota','QuotaExceededError')}return old.call(this,key,v)};},SOURCE);
        await mapSwitch(p).click();const failed=await mapState(p);await editor(p).locator('.nt-edit-label').filter({hasText:/^Help$/}).locator('input').click();const retried=await mapState(p);assert.equal(failed.checked,false);assert.equal(failed.shellOff,1);assert.match(failed.status,/could not|not saved|this visit/i);assert.equal(retried.checked,false);assert.equal(retried.shellOff,1);assert.equal(retried.stored,false);
        await p.reload({waitUntil:'domcontentloaded'});await p.waitForFunction(()=>!!window.__hexUi?.router?.current);await nav(p,'/settings');await openEditor(p);const reopened=await mapState(p);assert.equal(reopened.checked,false);assert.equal(reopened.shellOff,1);assert.equal(reopened.stored,false);return {failed,retried,reopened};
      });
      // Ensure peer changes from a known persisted value independently of R08 assertion.
      if(await mapSwitch(p).isChecked())await mapSwitch(p).click();
      await p.evaluate(k=>{const data=JSON.parse(localStorage.getItem(k));if(data.list.map!==false){data.list.map=false;localStorage.setItem(k,JSON.stringify(data));}},SOURCE);
      await check('R15','peer storage event synchronizes open editor controls',async()=>{
        await peerWrite(p,SOURCE,'source-map-on');const state=await mapState(p);assert.equal(state.checked,true);assert.equal(state.shellOff,0);assert.equal(state.stored,true);return state;
      });
      await check('R08-peer-conflict','retry pending collection cannot erase a peer-confirmed item',async()=>{
        const help=editor(p).locator('.nt-edit-label').filter({hasText:/^Help$/}).locator('input');
        assert.equal(await help.isChecked(),true);
        await p.evaluate(k=>{const old=Storage.prototype.setItem;let first=true;Storage.prototype.setItem=function(key,v){if(first&&key===k){first=false;throw new DOMException('synthetic quota','QuotaExceededError')}return old.call(this,key,v)};},SOURCE);
        await help.click();assert.equal(await help.isChecked(),false);
        await peerWrite(p,SOURCE,'source-peer-settings');
        await mapSwitch(p).click();
        const saved=await p.evaluate(k=>JSON.parse(localStorage.getItem(k)).list,SOURCE);
        const warning=await editor(p).locator('.nt-edit-said').innerText();
        assert.equal(saved.places.find(x=>x.id==='settings').on,true,'peer-confirmed item retained');
        assert.equal(saved.places.find(x=>x.id==='help').on,true,'conflicted local collection not committed silently');
        assert.equal(saved.map,false,'independent map save succeeds');
        assert.equal(await help.isChecked(),false,'local pending draft still displayed');
        assert.match(warning,/Conflicting edits were not saved/i);return {savedHelp:true,savedSettings:true,savedMap:false,warning};
      });
      await check('R16','reset failures do not announce success, successful reset keeps focus',async()=>{
        await p.evaluate(k=>{const old=Storage.prototype.removeItem;let first=true;Storage.prototype.removeItem=function(key){if(first&&key===k){first=false;throw new DOMException('synthetic reset failure','SecurityError')}return old.call(this,key)};},SOURCE);
        const reset=editor(p).getByRole('button',{name:'Restore defaults'});await reset.focus();await p.keyboard.press('Enter');const first=await editor(p).locator('.nt-edit-said').innerText();
        await reset.focus();await p.keyboard.press('Enter');const second=await editor(p).locator('.nt-edit-said').innerText();const focus=await p.evaluate(()=>document.activeElement?.classList.contains('nt-edit-reset'));assert.match(first,/could not|not saved|unavailable/i);assert.match(second,/Defaults restored/i);assert.equal(focus,true);assert.equal(errors.length,0);return {first,second,focus};
      });
      await editor(p).locator('.sheet-done').click();
      // Sheet destruction may restore its opener asynchronously. Exercise
      // width keyboard input only after that transition has completed.
      await editor(p).waitFor({state:'detached'});
      await check('R43','wide sidebar desire survives constrained viewport and no-motion clicks',async()=>{
        const edge=p.locator('.nt-source-edge');const read=()=>p.evaluate(k=>({width:document.querySelector('.nt-source').offsetWidth,aria:Number(document.querySelector('.nt-source-edge').getAttribute('aria-valuenow')),stored:JSON.parse(localStorage.getItem(k)||'{}').list?.width??null}),SOURCE);
        await edge.focus();for(let i=0;i<15;i++)await p.keyboard.press('ArrowRight');const wide=await read();
        await p.setViewportSize({width:744,height:700});await p.waitForTimeout(80);const narrow=await read();await edge.focus();await p.keyboard.press('ArrowRight');const afterArrow=await read();await edge.click();const afterClick=await read();await p.setViewportSize({width:1280,height:900});await p.waitForTimeout(80);const restored=await read();
        await edge.dblclick();const auto=await read();await edge.click();const autoClick=await read();
        console.log(JSON.stringify({id:'R43-readings',wide,narrow,afterArrow,afterClick,restored,auto,autoClick}));assert.equal(wide.stored,380);assert.equal(narrow.width,narrow.aria);assert(afterArrow.width>=narrow.width);assert.equal(afterArrow.stored,380);assert.equal(afterClick.stored,380);assert.equal(restored.width,380);assert.equal(auto.stored,null);assert.equal(autoClick.stored,null);return {wide,narrow,afterArrow,afterClick,restored,auto,autoClick};
      });
    } finally {await ctx.close();}
  }
  {
    const {ctx,p,errors}=await open(1280,900);
    try{
      await check('REV-03-undo','withdrawing the only failed collection edit shows the current peer preferences',async()=>{
        await openEditor(p);
        const item=name=>editor(p).locator('.nt-edit-label').filter({hasText:new RegExp('^'+name+'$')}).locator('input');
        if(!await item('Help').isChecked())await item('Help').click();
        assert.equal(await item('Settings').isChecked(),false);
        await p.evaluate(k=>{const old=Storage.prototype.setItem;let first=true;Storage.prototype.setItem=function(key,v){if(first&&key===k){first=false;throw new DOMException('synthetic quota','QuotaExceededError')}return old.call(this,key,v)};},SOURCE);
        await item('Help').click();assert.equal(await item('Help').isChecked(),false);
        await peerWrite(p,SOURCE,'source-peer-settings');
        const before=await p.evaluate(k=>JSON.parse(localStorage.getItem(k)).list,SOURCE);
        assert.equal(before.places.find(x=>x.id==='settings').on,true);
        await item('Help').click();await mapSwitch(p).click();
        const shown={help:await item('Help').isChecked(),settings:await item('Settings').isChecked(),warning:await editor(p).locator('.nt-edit-warning').allTextContents(),status:await editor(p).locator('.nt-edit-said').innerText(),
          visibleSettings:await p.locator('.nt-source .ui-nav-item:visible').filter({hasText:/^Settings$/}).count()};
        const saved=await p.evaluate(k=>JSON.parse(localStorage.getItem(k)).list,SOURCE);
        assert.equal(saved.places.find(x=>x.id==='help').on,true);assert.equal(saved.places.find(x=>x.id==='settings').on,true);
        assert.equal(shown.help,true);assert.equal(shown.settings,true);assert.equal(shown.visibleSettings,1);
        assert.deepEqual(shown.warning,[]);assert.equal(shown.status,'');assert.equal(errors.length,0);return {shown,saved};
      });
    }finally{await ctx.close();}
  }
  {
    const {ctx,p,errors}=await open(1280,900);
    try{
      await check('REV-03-peer','matching peer-confirmed value retires pending warning without another write',async()=>{
        await openEditor(p);
        const help=editor(p).locator('.nt-edit-label').filter({hasText:/^Help$/}).locator('input');if(!await help.isChecked())await help.click();
        await p.evaluate(k=>{const old=Storage.prototype.setItem;let first=true;Storage.prototype.setItem=function(key,v){if(first&&key===k){first=false;throw new DOMException('synthetic quota','QuotaExceededError')}return old.call(this,key,v)};},SOURCE);
        await mapSwitch(p).click();const failed=await mapState(p);assert.equal(failed.checked,false);assert.match(failed.status,/Could not save/i);
        await peerWrite(p,SOURCE,'source-map-off');
        const converged={...await mapState(p),warning:await editor(p).locator('.nt-edit-warning').allTextContents()};
        assert.equal(converged.checked,false);assert.equal(converged.stored,false);assert.equal(converged.shellOff,1);
        assert.equal(converged.status,'');assert.deepEqual(converged.warning,[]);assert.equal(errors.length,0);return {failed,converged};
      });
    }finally{await ctx.close();}
  }
  {
    const {ctx,p,errors}=await open();
    try{
      await check('R09-delayed','late sidebar editor import cannot cover another route',async()=>{
        let release,started;const gate=new Promise(r=>release=r),hit=new Promise(r=>started=r);
        await p.route('**/source-list-editor.js',async r=>{started();await gate;await r.continue()});
        await p.locator('.ui-edit-sidebar').click();await hit;await p.locator('.ui-action-row').filter({hasText:/^Help$/}).click();release();await p.waitForTimeout(160);const stale=await editor(p).count();
        if(stale)await editor(p).locator('.sheet-done').click();await nav(p,'/settings');await openEditor(p);const retry=await editor(p).count();assert.equal(stale,0);assert.equal(retry,1);assert.equal(errors.length,0);return {stale,retry};
      });
    }finally{await ctx.close();}
  }
  {
    const {ctx,p,errors}=await open();
    try{
      await check('R09-fault','sidebar editor fetch failure visible and retry succeeds',async()=>{
        let first=true;await p.route('**/source-list-editor.js',r=>{if(first){first=false;return r.abort('internetdisconnected')}return r.continue()});
        await p.locator('.ui-edit-sidebar').click();await p.waitForTimeout(140);const warning=await p.locator('.toast').allTextContents();const failed=await editor(p).count();await openEditor(p);const retry=await editor(p).count();assert.equal(failed,0);assert.match(warning.join(' '),/could not|try again/i);assert.equal(retry,1);assert.equal(errors.length,0);return {warning,retry};
      });
    }finally{await ctx.close()}
  }
  {
    const ctx=await browser.newContext({locale:'en-US',serviceWorkers:'block'});const p=await ctx.newPage();await p.goto(origin+'/fixture');
    try{
      for(const opaque of [true,false])await check('R12','layout save honestly labels '+(opaque?'volatile isolated frame':'normal browser storage'),async()=>{
        async function mount(){await p.evaluate(({origin,opaque})=>{document.querySelector('iframe')?.remove();const f=document.createElement('iframe');if(opaque)f.sandbox='allow-scripts';f.src=origin+'/fixture';document.body.append(f)}, {origin,opaque});const handle=await p.locator('iframe').elementHandle();const frame=await handle.contentFrame();await frame.waitForURL(origin+'/fixture');return frame}
        const boot=f=>f.evaluate(async origin=>{const {installOpaqueSandboxStorage}=await import(origin+'/js/userscript/sandbox-storage.js');const {layoutProfileGroups}=await import(origin+'/js/ui/layout-profile-card.js');const {setLang}=await import(origin+'/js/i18n.js');setLang('en');installOpaqueSandboxStorage();document.body.append(...layoutProfileGroups({prefs:{theme:'dark',textSize:'xl'}},()=>{}));},origin);
        let f=await mount();await boot(f);await f.locator('.ui-layout-name').fill(opaque?'Volatile layout':'Durable layout');await f.locator('.ui-layout-form button').click();const status=await f.locator('.ui-layout-profiles [role=status]').innerText();f=await mount();await boot(f);const count=await f.locator('.ui-layout-row').count();assert.equal(count,opaque?0:1);if(opaque)assert.match(status,/frame only|this frame|this tab only/i);else assert.match(status,/Layout saved/i);return {status,count};
      });
      await check('R12-scope-fault','temporary storage receipt uses actual object after a denied property read',async()=>{
        await p.evaluate(origin=>{document.querySelector('iframe')?.remove();const f=document.createElement('iframe');f.sandbox='allow-scripts';f.src=origin+'/fixture';document.body.append(f)},origin);
        const f=await (await p.locator('iframe').elementHandle()).contentFrame();await f.waitForURL(origin+'/fixture');
        await f.evaluate(async origin=>{const {installOpaqueSandboxStorage}=await import(origin+'/js/userscript/sandbox-storage.js');const {layoutProfileGroups}=await import(origin+'/js/ui/layout-profile-card.js');const {setLang}=await import(origin+'/js/i18n.js');setLang('en');
          installOpaqueSandboxStorage();const stored=window.localStorage;let first=true;
          Object.defineProperty(window,'localStorage',{configurable:true,get(){if(first){first=false;throw new DOMException('synthetic property denial','SecurityError')}return stored}});
          document.body.append(...layoutProfileGroups({prefs:{theme:'dark',textSize:'xl'}},()=>{}));
        },origin);
        const before=await f.locator('.ui-layout-profiles').innerText();
        await f.locator('.ui-layout-name').fill('Recovered temporary layout');await f.locator('.ui-layout-form button').click();
        const status=await f.locator('.ui-layout-profiles [role=status]').innerText(),after=await f.locator('.ui-layout-profiles').innerText();
        assert.match(status,/frame only|this frame|this tab only/i);assert.equal(await f.locator('.ui-layout-row').count(),1);assert.match(after,/in this frame only/i);return{before,status};
      });
    }finally{await ctx.close()}
  }
} finally {await browser.close();server.closeAllConnections();server.close();}
if(failures)process.exitCode=1;
