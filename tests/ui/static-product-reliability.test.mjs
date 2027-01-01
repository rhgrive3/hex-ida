import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';
import { buildWebBundle } from '../../scripts/build-web.mjs';
import { ProductRouter } from '../../js/ui/router.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = name => fs.readFile(path.join(root, name), 'utf8');

test('REG-STATIC-STARTUP-NOTICE: standalone HTML explains browser reload without depending on its first module', async () => {
  const source = await read('scripts/build-userscript.mjs');
  const standalone = vm.runInNewContext('(' + source.slice(source.indexOf('function standaloneIndex('), source.indexOf('\nfunction scopeCss(')) + ')');
  const input = await read('index.html');
  const output = standalone(input, '/assets/sample-loader.js', '/assets/sample.css');
  const section = /<aside\b[^>]*id="hex-standalone-startup"[^>]*>[\s\S]*?<\/aside>/.exec(output);
  assert.ok(section, 'static startup notice survives even if the only module fetch fails');
  assert.match(section[0], /role="status"/);
  assert.match(section[0], /browser.{0,40}reload/i);
  assert.match(section[0], /再読み込み/);
  assert.ok(output.indexOf(section[0]) < output.indexOf('<script type="module" src="/assets/sample-loader.js"'));
  assert.doesNotMatch(section[0], /\bonclick\s*=/i);
});

async function loaderUi(standalone, minify = false) {
  const src = await read('js/userscript/loader.js');
  const nodes = new Map();
  const actions = [];
  const notice = { id:'hex-standalone-startup', remove() { actions.push('notice-removed'); nodes.delete(this.id); } };
  nodes.set(notice.id, notice);
  const document = {
    getElementById: id => nodes.get(id) || null,
    createElement: () => ({ style:{}, dataset:{}, remove() { nodes.delete(this.id); } }),
    documentElement: { append(node) { nodes.set(node.id, node); } },
  };
  const scope = {
    document, LOADER_LABEL:'test (build)', LOADER_VERSION:'test',
    RAW_HEX_ORIGIN:standalone?'__HEX_RUNTIME_ORIGIN__':'https://example.test',
    location:{ reload() { actions.push('reload'); } },
    boot: async () => { actions.push('retry'); },
  };
  const ui = src.slice(src.indexOf('function launcher('), src.indexOf('\nfunction randomToken('));
  const exported = ';globalThis.render = launcher;globalThis.fail = showFailure;';
  if (minify) {
    // The release generator substitutes the origin token after bundling.
    // Check that minified ordinary UI mode selection survives that order.
    delete scope.RAW_HEX_ORIGIN;
    const {code} = await transform('const RAW_HEX_ORIGIN="__HEX_ORIGIN__";' + ui + exported,
      {format:'iife',target:['safari17.4'],minify:true});
    vm.runInNewContext(code.replaceAll('__HEX_ORIGIN__', standalone?'__HEX_RUNTIME_ORIGIN__':'https://example.test'), scope);
  } else vm.runInNewContext(ui+exported, scope);
  return { scope, actions, nodes };
}

test('REG-STATIC-STARTUP-NOTICE: the live standalone launcher replaces the static notice only in standalone mode', async () => {
  const page = await loaderUi(true);
  page.scope.render('Loading', true);
  assert.equal(page.nodes.has('hex-standalone-startup'), false);
  assert.equal(page.nodes.get('hex-secure-loader').disabled, true);
  assert.deepEqual(page.actions, ['notice-removed']);
  const installed = await loaderUi(false);
  installed.scope.render('Loading', true);
  assert.equal(installed.nodes.has('hex-standalone-startup'), true, 'installed launcher must not remove a host element');
  assert.deepEqual(installed.actions, []);
});

test('REG-INSTALLED-UPDATE-GUIDANCE: manager update precedes reload; standalone and transient retry keep their own action', async () => {
  const installed = await loaderUi(false);
  installed.scope.fail({status:409, message:'outdated build'});
  let button = installed.nodes.get('hex-secure-loader');
  assert.match(button.textContent, /userscript manager/i);
  assert.match(button.textContent, /reload after updating/i);
  assert.match(button.title, /userscript manager/i);
  assert.equal(button.disabled, false);
  button.onclick();
  assert.deepEqual(installed.actions, ['reload']);
  const standalone = await loaderUi(true);
  standalone.scope.fail({code:'wrong-build',message:'outdated build'});
  button = standalone.nodes.get('hex-secure-loader');
  assert.match(button.textContent, /reload/i);
  assert.doesNotMatch(button.textContent, /userscript manager/i);
  button.onclick();
  assert.deepEqual(standalone.actions, ['notice-removed','reload']);
  installed.scope.fail({message:'Temporary network error'});
  button = installed.nodes.get('hex-secure-loader');
  assert.match(button.textContent,/retry/i);
  button.onclick();
  await Promise.resolve();
  assert.deepEqual(installed.actions,['reload','retry']);
});

test('REG-INSTALLED-UPDATE-GUIDANCE: minified launcher keeps the source generator origin-mode distinction', async () => {
  for(const standalone of [true,false]) {
    const page=await loaderUi(standalone,true);
    page.scope.fail({status:409,message:'stale'});
    const button=page.nodes.get('hex-secure-loader');
    assert.equal(page.nodes.has('hex-standalone-startup'), !standalone);
    if(standalone)assert.doesNotMatch(button.textContent,/userscript manager/i);
    else assert.match(button.textContent,/userscript manager/i);
    button.onclick();
    assert.deepEqual(page.actions,standalone?['notice-removed','reload']:['reload']);
  }
});

async function cssFixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'hex-static-css-'));
  t.after(() => fs.rm(base, {recursive:true,force:true}));
  const input = path.join(base,'source');
  await fs.mkdir(path.join(input,'js'),{recursive:true});
  await fs.mkdir(path.join(input,'css','fonts'),{recursive:true});
  await fs.mkdir(path.join(input,'css','screens'),{recursive:true});
  await fs.writeFile(path.join(input,'index.html'), '<!doctype html><link href="./css/ux.css" rel="stylesheet"><script type="module" src="./js/app.js"></script><script type="module" src="./js/ux.js"></script>');
  await fs.writeFile(path.join(input,'js','app.js'),'document.documentElement.dataset.app="ready";');
  await fs.writeFile(path.join(input,'js','ux.js'),'document.documentElement.dataset.ux="ready";');
  await fs.writeFile(path.join(input,'css','ux.css'),'@import "./screens/shell.css";\n');
  await fs.writeFile(path.join(input,'css','screens','shell.css'),'@font-face{font-family:fixture;src:url("../fonts/fixture.woff2")}\nbody{color:red}');
  await fs.writeFile(path.join(input,'css','fonts','fixture.woff2'),Buffer.from([0,1,2,3]));
  return {base,input};
}

test('REG-WEB-CSS-PUBLISH: both alternate build modes serve the referenced styles and relative assets from output alone', async t => {
  const {base,input}=await cssFixture(t);
  for(const minify of [false,true]) {
    const built = await buildWebBundle({rootDir:input,outDir:path.join(base,minify?'minified':'plain'),minify});
    const server = http.createServer(async (req,res) => {
      try { res.end(await fs.readFile(path.join(built.outDir, new URL(req.url,'http://localhost').pathname))); }
      catch { res.writeHead(404).end(); }
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try {
      for(const asset of ['css/ux.css','css/screens/shell.css','css/fonts/fixture.woff2']) {
        const response=await fetch('http://127.0.0.1:'+server.address().port+'/'+asset);
        assert.equal(response.status,200,asset);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()),await fs.readFile(path.join(input,asset)));
        assert.ok(built.manifest.files.some(item=>item.path===asset && item.kind==='asset'),asset);
      }
    } finally { server.closeAllConnections(); await new Promise(resolve=>server.close(resolve)); }
  }
});

test('REG-WEB-CSS-PUBLISH: a missing advertised local stylesheet aborts without replacing a known good output', async t => {
  const {base,input}=await cssFixture(t);
  const outDir=path.join(base,'previous');
  const built=await buildWebBundle({rootDir:input,outDir});
  const manifest=await fs.readFile(built.manifestPath);
  await fs.unlink(path.join(input,'css','ux.css'));
  await assert.rejects(buildWebBundle({rootDir:input,outDir}),/stylesheet|css\/ux\.css/i);
  assert.deepEqual(await fs.readFile(built.manifestPath),manifest);
  assert.equal(await fs.readFile(path.join(outDir,'css','ux.css'),'utf8'),'@import "./screens/shell.css";\n');
});

test('REG-WEB-CSS-PUBLISH: reject a symlink in the referenced stylesheet tree without publishing it', async t => {
  const {base,input}=await cssFixture(t);
  const outDir=path.join(base,'previous');
  const first=await buildWebBundle({rootDir:input,outDir});
  const manifest=await fs.readFile(first.manifestPath);
  const other=path.join(base,'outside.txt');
  await fs.writeFile(other,'not a stylesheet asset');
  await fs.symlink(other,path.join(input,'css','alias.css'));
  await assert.rejects(buildWebBundle({rootDir:input,outDir}),/Refusing symlink in stylesheet tree/);
  assert.deepEqual(await fs.readFile(first.manifestPath),manifest);
  await assert.rejects(fs.access(path.join(outDir,'css','alias.css')));
});

test('REG-BROWSER-HISTORY-EXHAUSTED: retained browser entries constrain app depth when Navigation API is known', () => {
  const old=globalThis.window;
  const oldHistory=globalThis.history;
  const router=new ProductRouter([{pattern:'/help'},{pattern:'/settings'}]);
  let backCalls=0,forwardCalls=0;
  globalThis.history={back(){backCalls++},forward(){forwardCalls++}};
  globalThis.window={navigation:{currentEntry:{},canGoBack:false,canGoForward:true}};
  try {
    router.depth=6;router.maxDepth=55;
    assert.equal(router.canBack(),false);
    assert.equal(router.back(),false);
    assert.equal(backCalls,0);
    assert.equal(router.canForward(),true);
    assert.equal(router.forward(),true);
    assert.equal(forwardCalls,1);
    window.navigation={currentEntry:{},canGoBack:true,canGoForward:false};
    assert.equal(router.canForward(),false);
    assert.equal(router.forward(),false);
    assert.equal(router.canBack(),true);
    assert.equal(router.back(),true);
    assert.equal(backCalls,1);
    router.depth=0;router.maxDepth=0;
    assert.equal(router.canBack(),false,'browser history outside app does not authorize Back');
    delete window.navigation;
    router.depth=2;router.maxDepth=3;
    assert.equal(router.canBack(),true,'unsupported Navigation API preserves existing routing');
    assert.equal(router.canForward(),true);
  } finally {
    if(old===undefined)delete globalThis.window;else globalThis.window=old;
    if(oldHistory===undefined)delete globalThis.history;else globalThis.history=oldHistory;
  }
});

test('REG-OPAQUE-ROUTER-HISTORY: disabled Navigation API preserves owned same-document history', () => {
  const old=globalThis.window;
  const oldHistory=globalThis.history;
  const router=new ProductRouter([{pattern:'/help'},{pattern:'/settings'}]);
  const calls=[];
  globalThis.history={back(){calls.push('back')},forward(){calls.push('forward')}};
  // Chromium exposes navigation in an opaque sandbox, but its entries and
  // events are disabled: both capability flags are false even after pushState.
  globalThis.window={navigation:{currentEntry:null,entries:()=>[],canGoBack:false,canGoForward:false}};
  try {
    router.depth=0;router.maxDepth=0;
    assert.equal(router.back(),false,'no owned Back at the app boundary');
    assert.equal(router.forward(),false,'no owned Forward at the app boundary');
    router.depth=1;router.maxDepth=1;
    assert.equal(router.canBack(),true);
    assert.equal(router.back(),true);
    assert.equal(router.forward(),false);
    router.depth=0;
    assert.equal(router.canForward(),true);
    assert.equal(router.forward(),true);
    assert.equal(router.back(),false);
    assert.deepEqual(calls,['back','forward']);
  } finally {
    if(old===undefined)delete globalThis.window;else globalThis.window=old;
    if(oldHistory===undefined)delete globalThis.history;else globalThis.history=oldHistory;
  }
});

test('REG-ROUTER-COMMITTED-AFFORDANCE: notify once after the successful native history commit', () => {
  const oldWindow=globalThis.window,oldHistory=globalThis.history;
  const entries=[],notifications=[],errors=[];
  const location={hash:'#/settings',href:'http://localhost/#/settings'};
  const navigation={currentEntry:{},canGoBack:false,canGoForward:false};
  const update=(state,url,push)=>{
    if(push||!entries.length)entries.push(state);else entries[entries.length-1]=state;
    location.href=url;location.hash=url.slice(url.indexOf('#'));
    navigation.canGoBack=entries.length>1;
  };
  globalThis.window={location,navigation,addEventListener(){},removeEventListener(){}};
  globalThis.history={get state(){return entries.at(-1)},replaceState(s,_,u){update(s,u,false)},pushState(s,_,u){update(s,u,true)}};
  let router;
  try{
    router=new ProductRouter(['/settings','/help','/redirect','/fail'].map(pattern=>({pattern})),{
      defaultPath:'/settings',
      onRoute(current){
        if(current.fullPath==='/redirect')router.navigate('/help');
        if(current.fullPath==='/fail')throw Error('ordinary render failure');
        return null;
      },
      onState(state){notifications.push({path:state.current.fullPath,url:location.hash,
        canBack:state.canBack,canForward:state.canForward,depth:history.state.depth});},
      onError(error){errors.push(error.message);}
    });
    router.start();
    assert.deepEqual(notifications,[{path:'/settings',url:'#/settings',canBack:false,canForward:false,depth:0}]);
    assert.equal(router.navigate('/help'),true);
    assert.deepEqual(notifications.at(-1),{path:'/help',url:'#/help',canBack:true,canForward:false,depth:1});
    assert.equal(notifications.length,2);
    assert.equal(router.navigate('/settings',{replace:true}),true);
    assert.deepEqual(notifications.at(-1),{path:'/settings',url:'#/settings',canBack:true,canForward:false,depth:1});
    assert.equal(notifications.length,3);
    assert.equal(router.navigate('/fail'),false);
    assert.equal(notifications.length,3);
    assert.deepEqual(errors,['ordinary render failure']);
    assert.equal(router.navigate('/redirect'),true);
    assert.deepEqual(notifications.at(-1),{path:'/help',url:'#/help',canBack:true,canForward:false,depth:2});
    assert.equal(notifications.length,4,'only the final synchronous redirect destination is announced');
    assert.equal(entries.length,3);
  }finally{
    router?.stop();
    if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;
    if(oldHistory===undefined)delete globalThis.history;else globalThis.history=oldHistory;
  }
});
