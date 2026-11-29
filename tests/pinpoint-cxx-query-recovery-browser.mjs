// Actual WebKit/production-DOM regression: the explicit local recovery action
// must publish real binary evidence and must not reopen a no-progress result.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath} from 'node:url';
import {webkit} from 'playwright';
import {openCxxFixture} from './phase7/cxx/fixtures/open.mjs';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const fixture=openCxxFixture('game-rtti-o0');
assert.ok(fixture.available,fixture.reason);
const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost'),relative=decodeURIComponent(url.pathname).replace(/^\/+/, '')||'index.html';
  const file=path.resolve(root,relative);
  if(!file.startsWith(root+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile()){res.writeHead(404);res.end();return;}
  const mime={'.html':'text/html','.js':'text/javascript','.css':'text/css','.wasm':'application/wasm'}[path.extname(file)]||'application/octet-stream';
  res.writeHead(200,{'content-type':mime});fs.createReadStream(file).pipe(res);
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await webkit.launch();
try {
  const page=await browser.newPage({locale:'en-US',viewport:{width:1024,height:768}});
  const errors=[];let remoteCalls=0,allowAdvisory=false,remoteChoice=null;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('https://api.openjev.sh/**',route=>{
    if(route.request().method()==='OPTIONS')return route.fulfill({status:204,headers:{'access-control-allow-origin':'*','access-control-allow-headers':'authorization,content-type'}});
    remoteCalls++;if(!allowAdvisory)return route.abort();
    const body=route.request().postDataJSON();assert.equal(body.model,'openjev');
    assert.ok(Object.keys(body.questions.pick.criteria).length<=255);
    assert.equal(JSON.stringify(body).includes('test-key'),false);
    assert.ok(remoteChoice&&Object.hasOwn(body.questions.pick.criteria,remoteChoice));
    return route.fulfill({status:200,contentType:'application/json',headers:{'access-control-allow-origin':'*'},body:JSON.stringify({model:'openjev',answers:{pick:{type:'choice',choice:remoteChoice,confidence:.8,probabilities:{[remoteChoice]:.8}},unique:{type:'noul',noul:.5}}})});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/index.html`);
  await page.waitForFunction(()=>Boolean(window.__app),null,{timeout:30000});
  await page.evaluate(async bytes=>{
    await window.__app.openFile(new File([new Uint8Array(bytes)],'cxx-ui-fixture.elf'));
    await window.__app.ensureFunctions(window.__app.codeRegion());
    await window.__app.ensureProgram();
  },Array.from(fixture.bytes));
  const action=page.getByText(/^(Find member candidates in related routines|関連する処理から値の候補を探す)$/);
  const open=async query=>page.evaluate(async query=>{
    const {showCandidates}=await import('/js/panels-base.js');
    const {parseGoal}=await import('/js/goals.js');
    showCandidates(window.__app,parseGoal(query));
  },query);
  await open('unrelated musical tune');
  await action.waitFor({state:'visible',timeout:30000});
  await page.evaluate(()=>{window.__recoverySheet=document.querySelector('#overlays .sheet:last-child');});
  await action.click();
  await page.getByText(/^(No related C\+\+ routines could be identified\.|関連するC\+\+処理を特定できませんでした。)$/).waitFor({timeout:15000});
  assert.equal(await page.evaluate(()=>window.__recoverySheet.isConnected),true,'no-progress must retain the original sheet');
  await page.evaluate(async()=>{const {closeAllSheets}=await import('/js/ui.js');closeAllSheets();});
  await open('player health');
  await action.waitFor({state:'visible',timeout:30000});
  await page.evaluate(()=>{window.__recoverySheet=document.querySelector('#overlays .sheet:last-child');});
  await action.click();
  await page.waitForFunction(async()=>{
    const {cxxMemberIndexForApp}=await import('/js/analysis/query/app-adapter.js');
    return (cxxMemberIndexForApp(window.__app)?.fieldCount??0)>0;
  },null,{timeout:30000});
  // A first publication can arrive while the query still runs. Closing at
  // that point cancels the rest and can leave only one candidate, making the
  // two-candidate advisory ineligible. Wait for the production completion.
  // Sheet.close() parks the old sheet as history when the next result opens;
  // it deliberately remains connected. Observe the actual visible-sheet
  // transition instead of waiting for its history node to be destroyed.
  await page.waitForFunction(()=>window.__recoverySheet.classList.contains('parked')
    && document.querySelector('#overlays .sheet:not(.parked)')!==window.__recoverySheet,null,{timeout:30000});
  // One query may legitimately recover just one proven field. Exercise a
  // second real local query to obtain the comparison lattice through the UI.
  await page.evaluate(async()=>{const {closeAllSheets}=await import('/js/ui.js');closeAllSheets();});
  await open('actor speed');
  await action.waitFor({state:'visible',timeout:30000});
  await page.evaluate(()=>{window.__recoverySheet=document.querySelector('#overlays .sheet:not(.parked)');});
  await action.click();
  await page.waitForFunction(()=>window.__recoverySheet.classList.contains('parked')
    && document.querySelector('#overlays .sheet:not(.parked)')!==window.__recoverySheet,null,{timeout:30000});
  const fields=await page.evaluate(async()=>{
    const {cxxMemberIndexForApp}=await import('/js/analysis/query/app-adapter.js');
    return [...cxxMemberIndexForApp(window.__app).classes.values()].flatMap(c=>c.ivars.map(f=>({anonymous:f.anonymous,offset:f.offset,size:f.size})));
  });
  assert.ok(fields.length>=2,'completed fixture recovery must support candidate comparison');assert.ok(fields.every(f=>f.anonymous&&f.offset>=0&&f.size>0));
  assert.equal(remoteCalls,0,'explicit recovery must remain local with Jev disabled');
  await page.evaluate(async()=>{const {closeAllSheets}=await import('/js/ui.js');closeAllSheets();});
  await open('unrelated musical tune');
  const advisory=page.getByText(/^(Re-rank candidates with Jev \(optional\)|Jevで候補を再判定（任意）)$/);
  await advisory.waitFor({state:'visible',timeout:30000});
  await page.evaluate(()=>{window.__originalResultSheet=document.querySelector('#overlays .sheet:not(.parked)');});
  const originalText=await page.locator('#overlays .sheet:not(.parked) .sheet-body').innerText();
  const originalTitle=await page.locator('#overlays .sheet:not(.parked) .sheet-title').innerText();
  assert.equal(remoteCalls,0,'rendering an optional action must not call Jev');
  remoteChoice=await page.evaluate(async()=>{
    const {pinpointField,jevShortlist}=await import('/js/pinpoint.js');
    const {parseGoal}=await import('/js/goals.js');
    const {cxxMemberIndexForApp}=await import('/js/analysis/query/app-adapter.js');
    const local=await pinpointField({goal:parseGoal('unrelated musical tune'),cxxFields:cxxMemberIndexForApp(window.__app),
      symbols:window.__app.symbols,binaryContextPreference:true,limit:400});
    const index=jevShortlist(local.candidates,{max:255}).findIndex(candidate=>!candidate.field.conflict);
    return index<0?null:`c${index}`;
  });
  assert.ok(remoteChoice,'the real fixture lattice must contain an eligible existing field');
  await advisory.click();await page.getByLabel('OpenJev API key').fill('test-key');
  allowAdvisory=true;
  await page.getByRole('button',{name:/^(Compare candidates|候補を比較する)$/}).click();
  // The status also contains the appended candidate-inspection row.
  await page.getByText(/^(Jev suggestion(?: \(\d+%\))?\. Local result is unchanged\.|Jevの参考候補(?: \(\d+%\))?です。ローカル結果は保持されています。)/).waitFor({timeout:15000});
  assert.equal(remoteCalls,1,'only an explicit comparison calls Jev');
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes('test-key')||JSON.stringify(sessionStorage).includes('test-key')),false,'API key must never be persisted to storage');
  await page.getByRole('button',{name:/^(Back|戻る)$/}).last().click();
  // History navigation legitimately adds back/forward controls to the header.
  // Assert the same result node, title and full result body remain unchanged.
  assert.equal(await page.evaluate(()=>document.querySelector('#overlays .sheet:not(.parked)')===window.__originalResultSheet),true);
  assert.equal(await page.locator('#overlays .sheet:not(.parked) .sheet-title').innerText(),originalTitle);
  assert.equal(await page.locator('#overlays .sheet:not(.parked) .sheet-body').innerText(),originalText,'advisory must not replace or mutate the main result');
  assert.deepEqual(errors,[]);
  console.log(`C++ query/advisory production DOM: PASS (WebKit, ${fields.length} anonymous fields; local recovery; explicit advisory; main result preserved)`);
} finally {
  await browser.close();await new Promise(resolve=>server.close(resolve));
}
