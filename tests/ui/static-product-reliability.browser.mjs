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
// An ordinary router-only fixture uses the production implementation inside
// the same opaque srcdoc sandbox flags as the app. No installed host/runtime.
const routerFixture=await build({absWorkingDir:root,stdin:{resolveDir:root,loader:'js',contents:`
  import {ProductRouter} from './js/ui/router.js';
  const errors=[];
  const router=new ProductRouter([{pattern:'/settings'},{pattern:'/help'}], {
    defaultPath:'/settings',onError:error=>errors.push(String(error)),
    onState:()=>requestAnimationFrame(sync),
  });
  const back=document.querySelector('#back'),forward=document.querySelector('#forward');
  function sync() {
    back.disabled=!router.canBack();
    forward.disabled=!router.canForward();
    document.querySelector('#where').textContent=router.current?.fullPath||'';
  }
  back.onclick=()=>{router.back();sync()};
  forward.onclick=()=>{router.forward();sync()};
  document.querySelector('#help').onclick=()=>{router.navigate('/help');sync()};
  router.start();sync();
  window.routerFixtureState=()=>({
    opaque:self.origin==='null',srcdoc:location.href.startsWith('about:srcdoc'),
    navigation:!!window.navigation,entry:window.navigation?.currentEntry?.url??null,
    entries:window.navigation?.entries().length??null,
    navBack:window.navigation?.canGoBack,navForward:window.navigation?.canGoForward,
    route:router.current?.fullPath,depth:router.depth,maxDepth:router.maxDepth,
    canBack:router.canBack(),canForward:router.canForward(),errors:[...errors],
  });
`},bundle:true,write:false,format:'iife'});
const routerScript=routerFixture.outputFiles[0].text;
const mime={'.html':'text/html','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.woff2':'font/woff2','.svg':'image/svg+xml'};
let missing=true,loaderRequests=0;
const server=http.createServer(async(req,res)=>{
  try {
    const name=new URL(req.url,'http://localhost').pathname;
    res.setHeader('cache-control','no-store');
    if(name==='/router-host'){res.setHeader('content-type','text/html');return res.end('<!doctype html><main id=mount></main>');}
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

  const opaqueContext=await make();
  try {
    const page=await opaqueContext.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(String(e)));
    await page.goto(origin+'/router-host');
    await page.evaluate(script=>{
      const frame=document.createElement('iframe');
      frame.setAttribute('sandbox','allow-scripts allow-downloads');
      frame.srcdoc='<!doctype html><button id=help>Help</button><button id=back>Back</button><button id=forward>Forward</button><output id=where></output>';
      // Execute only the router fixture via a normal srcdoc inline script.
      frame.srcdoc+='<script>'+script.replace(/<\/script/gi,'<\\/script')+'</script>';
      document.querySelector('#mount').append(frame);
    },routerScript);
    const handle=await page.locator('iframe').elementHandle();
    const frame=await handle.contentFrame();
    await frame.waitForFunction(()=>!!window.routerFixtureState);
    const state=()=>frame.evaluate(()=>window.routerFixtureState());
    const initial=await state();
    assert.equal(initial.opaque,true);
    assert.equal(initial.srcdoc,true);
    assert.equal(initial.route,'/settings');
    assert.equal(initial.canBack,false);
    assert.equal(initial.canForward,false);
    assert.equal(await frame.locator('#back').isDisabled(),true);
    assert.equal(await frame.locator('#forward').isDisabled(),true);
    await frame.locator('#help').click();
    await frame.waitForFunction(()=>window.routerFixtureState().route==='/help');
    const pushed=await state();
    assert.equal(pushed.navigation,true,'locked Chromium exposes the Navigation API');
    assert.equal(pushed.entry,null);
    assert.equal(pushed.entries,0);
    assert.equal(pushed.navBack,false);
    assert.equal(pushed.navForward,false);
    assert.equal(pushed.depth,1);
    assert.equal(pushed.canBack,true,'opaque Navigation API flags do not describe owned history');
    assert.equal(await frame.locator('#back').isEnabled(),true);
    await frame.locator('#back').click();
    await frame.waitForFunction(()=>document.querySelector('#where').textContent==='/settings');
    const returned=await state();
    assert.equal(returned.route,'/settings');
    assert.equal(returned.depth,0);
    assert.equal(returned.canBack,false);
    assert.equal(returned.canForward,true);
    assert.equal(await frame.locator('#forward').isEnabled(),true);
    await frame.locator('#forward').click();
    await frame.waitForFunction(()=>document.querySelector('#where').textContent==='/help');
    const forwarded=await state();
    assert.equal(forwarded.route,'/help');
    assert.equal(forwarded.depth,1);
    assert.equal(forwarded.canBack,true);
    assert.equal(forwarded.canForward,false);
    assert.deepEqual(forwarded.errors,[]);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({test:'REG-OPAQUE-ROUTER-HISTORY',initial,pushed,returned,forwarded}));
  } finally { await opaqueContext.close(); }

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
        // REG-ROUTER-COMMITTED-AFFORDANCE: the first owned push must update
        // the actual chrome immediately, not just ProductRouter.canBack().
        if(i===0){
          const first=await nav();
          console.log(JSON.stringify({test:'REG-ROUTER-COMMITTED-AFFORDANCE',first}));
          assert.equal(first.depth,1);assert.equal(first.available,true);
          assert.equal(first.canBack,true);assert.equal(first.hidden,false);assert.equal(first.disabled,false);
        }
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
