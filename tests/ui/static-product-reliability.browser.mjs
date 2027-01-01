/* REG-STATIC-STARTUP-NOTICE / REG-BROWSER-HISTORY-EXHAUSTED: real Chromium,
 * only ordinary no-file pages. The standalone loader fixture is a harmless
 * status launcher, never the protected application runtime. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';

const root = path.resolve(process.env.HEX_STATIC_TEST_ROOT || fileURLToPath(new URL('../../', import.meta.url)));
const source = await readFile(path.join(root,'scripts/build-userscript.mjs'),'utf8');
const standalone = vm.runInNewContext('('+source.slice(source.indexOf('function standaloneIndex('),source.indexOf('\nfunction scopeCss('))+')');
const input=await readFile(path.join(root,'index.html'),'utf8');
const shell=standalone(input,'/assets/fixture-loader.js','/assets/fixture-style.css');
const style=await build({absWorkingDir:root,stdin:{contents:'@import "./css/ux.css";',resolveDir:root,loader:'css'},loader:{'.woff2':'dataurl'},bundle:true,write:false,target:['safari17.4']});
const css=style.outputFiles[0].text;
const loaderSource=await readFile(path.join(root,'js/userscript/loader.js'),'utf8');
const loaderUi=loaderSource.slice(loaderSource.indexOf('function launcher('),loaderSource.indexOf('\nfunction randomToken('));
const fixtureLoader='const RAW_HEX_ORIGIN="__HEX_RUNTIME_ORIGIN__",LOADER_LABEL="fixture",LOADER_VERSION="fixture";'+loaderUi+';launcher("Ready",false);';
const mime={'.html':'text/html','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.svg':'image/svg+xml'};
let missing=true,loaderRequests=0;
const server=http.createServer(async(req,res)=>{
  try {
    const name=new URL(req.url,'http://localhost').pathname;
    res.setHeader('cache-control','no-store');
    if(name==='/shell'){res.setHeader('content-type','text/html');return res.end(shell);}
    if(name==='/assets/fixture-style.css'){res.setHeader('content-type','text/css');return res.end(css);}
    if(name==='/assets/fixture-loader.js'){
      loaderRequests++;
      if(missing){res.writeHead(404,{'content-type':'text/plain'});return res.end('unavailable');}
      res.setHeader('content-type','application/javascript');return res.end(fixtureLoader);
    }
    const target=path.resolve(root,name.replace(/^\/+/, '')||'index.html');
    if(!target.startsWith(root+path.sep)||path.extname(target)==='.wasm')throw Error('not a static shell asset');
    res.setHeader('content-type',mime[path.extname(target)]||'application/octet-stream');
    return res.end(await readFile(target));
  } catch {res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
let browser;
try {
  browser=await chromium.launch(process.env.CHROMIUM_EXECUTABLE?{executablePath:process.env.CHROMIUM_EXECUTABLE}:{});
  const make=async(options={})=>{
    const context=await browser.newContext({viewport:{width:390,height:844},locale:'en-US',serviceWorkers:'block',...options});
    await context.route('**/*',r=>new URL(r.request().url()).origin===origin&&!r.request().url().endsWith('.wasm')?r.continue():r.abort());
    return context;
  };
  const shellCtx=await make();
  try {
    const page=await shellCtx.newPage();
    await page.goto(origin+'/shell',{waitUntil:'load'});
    const status=page.locator('#hex-standalone-startup');
    assert.equal(await status.isVisible(),true,'initial loader 404 must leave visible status');
    assert.match(await status.innerText(),/browser.{0,40}reload/i);
    assert.equal(loaderRequests,1);
    missing=false;
    await page.reload({waitUntil:'load'});
    assert.equal(await status.count(),0,'live launcher must take over static status');
    assert.equal(await page.locator('#hex-secure-loader').innerText(),'Ready');
    assert.equal(loaderRequests,2);
    console.log('PASS REG-STATIC-STARTUP-NOTICE initial module 404 → browser reload → live launcher');
  } finally { await shellCtx.close(); }
  const noScripts=await make({javaScriptEnabled:false});
  try {
    const page=await noScripts.newPage();
    await page.goto(origin+'/shell',{waitUntil:'domcontentloaded'});
    assert.equal(await page.locator('#hex-standalone-startup').isVisible(),true);
    assert.match(await page.locator('#hex-standalone-startup').innerText(),/JavaScript/);
    console.log('PASS REG-STATIC-STARTUP-NOTICE JavaScript disabled');
  } finally { await noScripts.close(); }

  for(const count of [6,55]) {
    const context=await make({viewport:{width:1280,height:900},reducedMotion:'reduce'});
    try {
      await context.addInitScript(()=>{try{localStorage.setItem('hexviewer.prefs.v1',JSON.stringify({guideSeen:true,lang:'en'}))}catch{}});
      const page=await context.newPage(),errors=[];
      page.on('pageerror',e=>errors.push(String(e)));
      await page.goto(origin+'/#/settings',{waitUntil:'domcontentloaded',timeout:15000});
      await page.waitForFunction(()=>window.__hexUi?.router?.current?.fullPath==='/settings',{}, {timeout:15000});
      const nav=()=>page.evaluate(()=>{
        const r=window.__hexUi.router;
        const back=document.querySelector('.ui-chrome-back');
        return {route:r.current.fullPath,depth:r.depth,maxDepth:r.maxDepth,
          canBack:r.canBack(),canForward:r.canForward(),available:window.navigation?.canGoBack,
          hidden:!!back?.hidden,disabled:!!back?.disabled,fileOpen:!!window.__app?.store?.get('fileInfo')};
      });
      // Ordinary actual Settings/Help routes, no input file or analysis action.
      for(let i=0;i<count;i++) {
        if(i%2===0)await page.locator('.ui-action-row').filter({hasText:/^\s*Help\s*$/}).click();
        else {await page.locator('.ui-more-button').click();await page.locator('.menu').getByRole('menuitem',{name:'Settings',exact:true}).click();}
      }
      const pushed=await nav();
      assert.equal(pushed.depth,count);
      let moved=0;
      for(let i=0;i<count+1;i++){
        const before=await nav();
        if(before.available===false||before.hidden||before.disabled)break;
        await page.locator('.ui-chrome-back').click();
        await page.waitForFunction(d=>window.__hexUi.router.depth<d,before.depth,{timeout:1500});
        moved++;
      }
      const done=await nav();
      assert.equal(done.fileOpen,false);
      assert.equal(done.canBack,false);
      assert.ok(done.hidden||done.disabled);
      assert.equal(done.canForward,true);
      if(count===6)assert.equal(moved,6);
      else {
        // Exact numeric retention is a browser choice. Assert the fail-before
        // boundary only where this locked Chromium actually discarded entries.
        assert.equal(done.available,false);
        assert.ok(moved<count&&done.depth>0,'fixture must reach a retained-history boundary');
      }
      await page.locator('.ui-chrome-forward').click();
      await page.waitForFunction(d=>window.__hexUi.router.depth>d,done.depth);
      assert.equal((await nav()).canBack,true,'forward restores back affordance');
      assert.deepEqual(errors,[]);
      console.log(JSON.stringify({test:'REG-BROWSER-HISTORY-EXHAUSTED',count,moved,pushed,done,afterForward:await nav()}));
    } finally { await context.close(); }
  }
} finally {
  if(browser)await browser.close();
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
