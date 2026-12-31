import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ProductWorkspace, sameProjectIdentity, snapshotWorkspace, applyWorkspaceProject } from '../js/workspace.js';
import { serializeHexProject, parseHexProject, normalizeHexProjectV1, HEX_PROJECT_VERSION } from '../js/project/index.js';
import { formatProjectError } from '../js/project/errors.js';

// Known format errors need specific recovery instructions in both languages.
for (const section of ['user', 'findings', 'analysis']) {
  assert.throws(() => normalizeHexProjectV1({
    format: 'hexproj', version: HEX_PROJECT_VERSION, binary: {}, [section]: [],
  }), error => {
    assert.equal(error.code, 'HEX_PROJECT_INVALID_SECTION');
    assert.match(formatProjectError(error, 'ja'), /項目の形式が不正/);
    assert.match(formatProjectError(error, 'en'), /section of the project file is malformed/);
    return true;
  });
}
assert.match(formatProjectError(new Error('open-file-first'), 'ja'), /先にバイナリを開いて/);
assert.match(formatProjectError(new Error('open-file-first'), 'en'), /Open a binary file first/);
assert.match(formatProjectError({ code: 'unknown-error' }, 'ja'), /保存容量/);
assert.match(formatProjectError({ code: 'unknown-error' }, 'en'), /storage availability/);
assert.match(formatProjectError({ code: 'QUOTA_EXCEEDED' }, 'ja'), /保存容量が上限/);
assert.match(formatProjectError({ code: 'QUOTA_EXCEEDED' }, 'en'), /quota is full/);

class Storage { constructor(){this.m=new Map();} getItem(k){return this.m.get(k)||null;} setItem(k,v){this.m.set(k,String(v));} }
class Notes {
  constructor(){this.id='notes';this.names=new Map();this.comments=new Map();this.types=new Map();this.vars=new Map();this.structs=[];this.lastSaveError=null;}
  nameEntries(){return [...this.names].map(([k,name])=>({addr:BigInt(k),name}));}
  save(){return true;}
}
class Patches { constructor(){this.x=[];} clear(){this.x=[];} list(){return this.x.slice();} add(offset,before,after,meta={}){this.x.push({offset:BigInt(offset),before:Uint8Array.from(before),after:Uint8Array.from(after),...meta});} }
const region={id:'text',name:'__text',section:'__text',exec:true,vmAddr:0x1000n,size:0x1000n,fileOffset:0n};
function store(values){return {get:(k)=>values[k]};}
function fakeApp(){
  const values={fileInfo:{name:'A.bin',size:4096,format:'macho',slices:[{offset:0n,size:4096n,info:{uuid:'U',architecture:'arm64'},capability:{architecture:'arm64'},regions:[region]}]},file:{name:'A.bin',size:4096},sliceIndex:0,architecture:'arm64',currentAddress:0x1000n};
  const app={
    store:store(values),prefs:{lang:'ja',explain:true,textSize:'m'},notes:new Notes(),patches:new Patches(),
    navigation:{entries:[{key:'text:4096:asm',regionId:'text',addr:0x1000n,mode:'asm'}],index:0,limit:40,snapshot(){return {current:this.entries[this.index]};},onChange(){}},
    backend:{contentHash:'hash-a',ensureContentHash:async()=> 'hash-a'},
    symbols:{gen:1,funcs:BigUint64Array.from([0x1000n,0x1100n]),functionStartsComplete:true,nameAt:(a)=>a===0x1000n?'foo':'bar',rename(){}},
    viewer:{setSymbols(){}},autoReport:{report:{confirmed:[{id:'finding'}],deep:[{id:'evidence'}]}},lastGoal:{text:'coins'},
    codeRegion:()=>region,ensureRecognition:async()=>null,
  };
  return app;
}

const app=fakeApp();app.notes.names.set('4096','renamed');app.notes.comments.set('4096','comment');app.notes.types.set('4096:x0','int');app.notes.structs=[{name:'S'}];app.patches.add(12n,[1,2],[3,4],{addr:0x1000n,label:'p'});
const identity={hash:'hash-a',metadata:{name:'A.bin',size:4096,format:'macho',sliceIndex:0,sliceOffset:0n,sliceSize:4096n,uuid:'U',architecture:'arm64'}};
const project=snapshotWorkspace(app,identity);const round=parseHexProject(serializeHexProject(project));
assert.equal(round.binary.hash,'hash-a');assert.equal(round.user.names[0].value,'renamed');assert.equal(round.user.patches.length,1);assert.equal(round.findings.confirmed.length,1);assert.equal(round.navigation.history.length,1);
assert.equal(sameProjectIdentity(round,identity).ok,true);
assert.equal(sameProjectIdentity(round,{...identity,hash:'hash-b'}).reason,'binary-hash-mismatch');
assert.equal(sameProjectIdentity(round,{...identity,metadata:{...identity.metadata,sliceIndex:1}}).reason,'slice-identity-mismatch');

const restored=fakeApp();applyWorkspaceProject(restored,round);assert.equal(restored.notes.names.get('4096'),'renamed');assert.equal(restored.notes.comments.get('4096'),'comment');assert.equal(restored.patches.list().length,1);assert.equal(restored.autoReport.restored,true);

const storage=new Storage();const ws=new ProductWorkspace(app,{storage,backendFactory:()=>({})});app.workspace=ws;await ws.bind();assert.equal(ws.identity.hash,'hash-a');assert.equal(ws.autosave(),true);
const appReload=fakeApp();const wsReload=new ProductWorkspace(appReload,{storage,backendFactory:()=>({})});appReload.workspace=wsReload;await wsReload.bind();assert.equal(appReload.notes.names.get('4096'),'renamed','autosave must restore only the same binary/slice');

let mismatch=false;try{await wsReload.importProject(new Blob([serializeHexProject({...round,binary:{...round.binary,hash:'other'}})]));}catch(e){mismatch=e.code==='HEX_PROJECT_BINARY_MISMATCH';}assert.equal(mismatch,true,'portable import must reject another binary');


for(const [reader,projectLang] of [['ja','en'],['en','ja']]){
  const readerApp=fakeApp(); readerApp.prefs.lang=reader;
  const readerWs=new ProductWorkspace(readerApp,{storage:new Storage()}); await readerWs.bind();
  const imported=readerWs.snapshot();
  imported.analysis.settings={language:projectLang,explain:false,textSize:'xl'};
  const languageChanges=[];
  readerApp.setLanguage=(value)=>{languageChanges.push(value);readerApp.prefs.lang=value;};
  await readerWs.importProject(new Blob([serializeHexProject(imported)]));
  assert.equal(readerApp.prefs.lang,reader);
  assert.deepEqual(languageChanges,[],'import must not briefly switch the live interface');
  assert.equal(readerApp.prefs.explain,false);
  assert.equal(readerApp.prefs.textSize,'xl');
  assert.equal(JSON.parse(await (await readerWs.exportProject()).text()).analysis.settings.language,reader);
  applyWorkspaceProject(readerApp,imported);
  assert.equal(readerApp.prefs.lang,projectLang,'local session restore keeps its existing language contract');
}

const baselineBackend={
  async open(){return {name:'old.bin',slices:[{offset:0n,size:4096n,info:{uuid:'OLD',architecture:'arm64'},capability:{architecture:'arm64'},regions:[region]}]};},
  async ensureContentHash(){return 'hash-old';},
  async analyze(){return {addrs:BigUint64Array.from([0x1000n,0x1100n]),kinds:Uint8Array.from([0,0]),flags:Uint8Array.from([0,0]),names:['foo','bar'],funcs:BigUint64Array.from([0x1000n,0x1100n]),functionStartsComplete:true,allSeedsExact:true};},
};
// #547/#548: Node lacks the browser Worker API. Run the actual diff worker
// in a separate thread with only its message transport adapted.
const { Worker: Thread } = await import('node:worker_threads');
const previousWorker = globalThis.Worker;
class DiffWorker {
  constructor(url) {
    assert.equal(url.href, new URL('../js/diff/worker.js', import.meta.url).href);
    this.thread = new Thread("const { parentPort, workerData } = require('node:worker_threads');" +
      "globalThis.self = {postMessage:data=>parentPort.postMessage(data)};" +
      "import(workerData).then(()=>parentPort.on('message',data=>self.onmessage({data})));",
      {eval:true, workerData:url.href});
    this.thread.on('message',data=>this.onmessage({data}));
    this.thread.on('error',error=>this.onerror({error}));
  }
  postMessage(data) { this.thread.postMessage(data); }
  terminate() { return this.thread.terminate(); }
}
globalThis.Worker = DiffWorker;
try {
  const diffApp = fakeApp();
  const dws = new ProductWorkspace(diffApp,{storage:new Storage(),backendFactory:()=>baselineBackend});
  diffApp.workspace = dws;
  await dws.bind();
  await dws.loadBaseline(new Blob([new Uint8Array(32)]));
  const diff = await dws.diff({matchBudget:{maxCandidateEvaluations:10000,maxEdges:10000}});
  assert.equal(diff.provenance.baselineHash,'hash-old');
  assert.equal(diff.provenance.currentHash,'hash-a');
  // #2706: exhaustive input lists cannot establish full semantic coverage
  // for a symmetric symbol-only comparison.
  assert.equal(diff.provenance.functionSetsComplete,true);
  for (const input of [diff.completeness.baseline,diff.completeness.current]) {
    assert.equal(input.complete,true);
    assert.equal(input.total,2);
    assert.equal(input.scanned,2);
  }
  assert.equal(diff.completeness.complete,false);
  assert.deepEqual(diff.completeness.reasons,['low-information-symmetric-profile']);
  assert.ok(diff.changes.length>=2);
} finally {
  if (previousWorker === undefined) delete globalThis.Worker;
  else globalThis.Worker = previousWorker;
}

const mismatchBackend={...baselineBackend,async open(){return {name:'x86.bin',slices:[{info:{architecture:'x86_64'},capability:{architecture:'x86_64'},regions:[region]}]};}};
const mismatchWs=new ProductWorkspace(fakeApp(),{storage:new Storage(),backendFactory:()=>mismatchBackend});await mismatchWs.bind();let archMismatch=false;try{await mismatchWs.loadBaseline(new Blob([1]));}catch(e){archMismatch=e.code==='DIFF_ARCH_MISMATCH';}assert.equal(archMismatch,true);

const appSrc=fs.readFileSync(new URL('../js/app.js',import.meta.url),'utf8');
const uiSrc=fs.readFileSync(new URL('../js/ui/product-base.js',import.meta.url),'utf8');
const registrySrc=fs.readFileSync(new URL('../js/ui/registry.js',import.meta.url),'utf8');
const aiSrc=fs.readFileSync(new URL('../js/ai/ui/hex-context-legacy.js',import.meta.url),'utf8');
assert.match(appSrc,/new ProductWorkspace\(this\)/);assert.match(appSrc,/workspace\?\.autosave\(\)/);assert.match(appSrc,/exportProjectFile/);assert.match(appSrc,/loadDiffBaseline/);
assert.match(registrySrc,/id: 'diff', pattern: '\/diff'/);assert.match(uiSrc,/function renderDiff/);
// REG-ENTRY-POINTS (tests/ui/entry-points.test.mjs): the words stand once, with the command, and the menu takes them from there.
assert.match(fs.readFileSync(new URL('../js/ai/interaction/omnibox.js',import.meta.url),'utf8'),/id: 'export'[^\n]*プロジェクトを書き出す/);assert.match(uiSrc,/case 'export':[^\n]*exportProjectFromProduct/);assert.match(uiSrc,/commandItem\('export'\)/);
assert.match(uiSrc,/importProjectFromProduct/);
assert.match(aiSrc,/getBinaryDiff/);assert.match(aiSrc,/app\.workspace\?\.project/);
console.log('issues #547/#548 workspace product regressions: PASS');
