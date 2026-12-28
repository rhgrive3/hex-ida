import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from '../js/app.js';
import { buildObjcRuntimeModel } from '../js/objc.js';
import { createAppAnalysisQueryAdapter } from '../js/analysis/query/app-adapter.js';
import { installDemandDrivenAnalysis } from '../js/analysis/demand-driven-runtime.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { ProgramIndex } from '../js/program.js';
import { BASE, buildObjcImage } from './helpers/objc-macho-image.mjs';

test('REG-ASM-SLOT: the listing resolves only indexed loads and never reuses the previous file’s comments', async () => {
  const { bytes, address } = buildObjcImage();
  const app = Object.create(App.prototype);
  let redraws = 0;
  app.viewer = { invalidate() { redraws++; } };
  app.backend = { file:new Blob([bytes]), gen:1 };
  app.store = { get:k => k === 'sliceIndex' ? 0 : null };
  const refs = [
    { site:BASE, target:address.sel, kind:1 },
    { site:BASE + 4n, target:address.superLocal, kind:1 },
    { site:BASE + 8n, target:address.nsString, kind:1 },
    { site:BASE + 12n, target:address.selBad, kind:1 },
    { site:BASE + 16n, target:address.sel, kind:2 },
    { site:BASE + 20n, target:address.local, kind:0 },
  ];
  let scans = 0;
  app.program = { refsFrom() { scans++; return refs; } };
  const window = () => app._listingSlotComments(BASE, BASE + 24n);
  window();
  app.backend.gen++;
  app.backend.file = new Blob([bytes]);
  window();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(redraws, 1);
  assert.deepEqual([...window()], [
    [String(BASE), 'selector openURL:options:'],
    [String(BASE + 4n), 'class AppDelegate'],
    [String(BASE + 8n), 'class NSString'],
  ]);
  assert.equal(scans, 2);
  app.patches = { size:1 };
  assert.equal(window(), null);
  app.patches = { size:0 };
  app.program = null;
  assert.equal(window(), null);
  app.program = { refsFrom() { throw new Error('index unavailable'); } };
  assert.equal(window(), null);
});

test('REG-OBJC-IMP-XREF: method fields are data references, including relative offsets and shared implementations', async () => {
  const memory = new Uint8Array(65536);
  const view = new DataView(memory.buffer);
  const addr = off => BASE + BigInt(off);
  const imp = addr(0x4800);
  const ptr = (off, to) => view.setBigUint64(off, addr(to), true);
  const word = (off, value) => view.setUint32(off, value, true);
  const str = (off, value) => memory.set(new TextEncoder().encode(value + '\0'), off);
  str(0x400, 'Demo');
  str(0x430, 'viewDidLoad');
  str(0x460, 'v16@0:8');
  str(0x490, 'Additions');
  ptr(0x500, 0x800);
  ptr(0x820, 0x900);
  ptr(0x918, 0x400);
  ptr(0x920, 0x1000);
  word(0x1000, 0xc000000c);
  word(0x1004, 1);
  word(0x1008, 0x430 - 0x1008);
  word(0x100c, 0x460 - 0x100c);
  word(0x1010, 0x4800 - 0x1010);
  ptr(0x508, 0x2000);
  ptr(0x2000, 0x490);
  ptr(0x2008, 0x800);
  ptr(0x2010, 0x2100);
  word(0x2100, 24);
  word(0x2104, 1);
  ptr(0x2108, 0x430);
  ptr(0x2110, 0x460);
  ptr(0x2118, 0x4800);
  const read = async (a,n) => memory.slice(Number(a - BASE),Number(a - BASE) + n);
  const region = { id:'code', vmAddr:addr(0x4000),size:0x2000n,exec:true };
  const model = await buildObjcRuntimeModel(read,{vmAddr:addr(0x500),size:8n},{
    architecture:'arm64',executableRanges:[region],categoryList:{vmAddr:addr(0x508),size:8n},
  },null,BASE,null,{strictSelectorArity:true});
  assert.equal(model.runtimeIndex.methodsByIMP.get(String(imp))?.length, 2);
  const app = {
    backend:{ gen:1, binaryId:'test-objc-xrefs', scanProgram:async () => ({
      regionId:'code', vmAddr:region.vmAddr, complete:true, completeness:{complete:true},
      callFrom:new BigUint64Array(),callTo:new BigUint64Array(),refTo:new BigUint64Array(),
      refFrom:new BigUint64Array(),refKind:new Uint8Array(),
    }) },
    store:{ get:k => ({regions:[region],currentRegion:region})[k] },
    programRegions:() => [region],
    ensureProgram:async () => ({}),
    objcRuntime:model.runtimeIndex,
  };
  const query = createAppAnalysisQueryAdapter(app);
  const first = await query.xrefs(null, imp, {limit:1});
  assert.deepEqual(first.value.map(r=>[r.kind,r.site,r.target]), [['objc-method',addr(0x1010),imp]]);
  assert.equal(first.page.next,1);
  const second = await query.xrefs(null, imp, {limit:1,offset:1});
  assert.deepEqual(second.value.map(r=>[r.kind,r.site]), [['objc-method',addr(0x2118)]]);
  assert.equal(second.page.next,null);
  assert.deepEqual((await query.xrefs(null,imp+4n)).value,[]);
  const api = installDemandDrivenAnalysis(app);
  const result = await api.xrefs(await api.snapshot(),imp);
  assert.deepEqual(result.value.map(r=>r.site),[addr(0x1010),addr(0x2118)]);
  app.backend.dataReferencesTo = async () => ({ sites:[addr(0x2118)], complete:true });
  const both = await query.xrefs(null,imp);
  assert.deepEqual(both.value.map(r=>r.kind), ['objc-method','objc-method']);
  const onlyPointers = await query.xrefs(null,imp,{dataPointersOnly:true});
  assert.deepEqual(onlyPointers.value.map(r=>r.kind), ['data-pointer']);
  delete app.backend.dataReferencesTo;
  app.objcModelSource = {sourceMatches:() => false};
  assert.deepEqual((await query.xrefs(null,imp)).value,[]);
  app.objcModelSource = null;
  app.objcRuntime = {methodsByIMP:new Map([[String(imp),[
    {imp,raw:{implementationProven:false,impField:addr(0x1010)}},
    {imp:imp+4n,raw:{implementationProven:true,impField:addr(0x1010)}},
  ]]])};
  assert.deepEqual((await query.xrefs(null,imp)).value,[]);
});

test('REG-ASM-LIMITS: only routine file limits retire and reading details keeps them visible', () => {
  const app = Object.create(App.prototype);
  const warnings = [
    'code signature structure is partial; validity remains unknown',
    'chained-fixups: segment 2 chained page coverage exceeded the shared metadata budget',
  ];
  const file = {warnings};
  let timer;
  const banner = {
    ownerDocument: {createElement:() => ({append(){}, addEventListener(){}, setAttribute(){}})},
    append(child) { this.child = child; },
    contains(child) { return this.child === child; },
    matches() { return false; },
  };
  app.backend = {};
  app.dom = {integrityBanner:banner};
  const previous = globalThis.setTimeout;
  try {
    globalThis.setTimeout = fn => { timer = fn; };
    app._renderIntegrityBanner(file);
    assert.equal(banner.hidden,false);
    assert.equal(typeof timer,'function');
    banner.child.open = true;
    timer();
    assert.equal(banner.hidden,false);
    app._renderIntegrityBanner(file);
    timer();
    assert.equal(banner.hidden,true);
    app._renderIntegrityBanner(file);
    assert.equal(banner.hidden,true);
    timer = null;
    app._renderIntegrityBanner({warnings,truncated:true});
    assert.equal(banner.hidden,false);
    assert.equal(timer,null);
    app._renderIntegrityBanner({warnings:[...warnings,'unexpected load error']});
    assert.equal(banner.hidden,false);
    assert.equal(timer,null);
  } finally {
    globalThis.setTimeout = previous;
  }
});

test('REG-ASM-XREF-REGIONS: incoming references in another indexed section are visible only for a current complete index', async () => {
  const hot = { id:'text', vmAddr:0x1000n, size:0x100n, exec:true };
  const cold = { id:'cold', vmAddr:0x2000n, size:0x100n, exec:true };
  const regions = [hot,cold];
  const scan = {
    regionId:hot.id, vmAddr:hot.vmAddr, complete:true, completeness:{complete:true},
    callFrom:new BigUint64Array(), callTo:new BigUint64Array(),
    refFrom:new BigUint64Array(), refTo:new BigUint64Array(), refKind:new Uint8Array(),
  };
  let scans = 0;
  const app = {
    backend:{gen:1, binaryId:'xref-sections', scanProgram:async () => { scans++; return scan; }},
    store:new Map([['regions',regions], ['currentRegion',hot]]),
    programRegions:() => regions, symbols:{gen:1},
  };
  const api = installDemandDrivenAnalysis(app);
  installSharedAppArtifacts(app);
  app.programKey = 'text|cold';
  app.program = new ProgramIndex({
    ...scan, regions, callFrom:BigUint64Array.of(0x2010n), callTo:BigUint64Array.of(hot.vmAddr),
  },app.symbols,hot);
  assert.equal(await app.ensureProgram({cachedOnly:true}), app.program);
  const current = await api.xrefs(await api.snapshot(),hot.vmAddr);
  assert.deepEqual(current.value.map(r => r.site),[0x2010n]);
  assert.equal(current.completeness,'complete');
  assert.equal(scans,0);
  app.symbols.gen++;
  const stale = await api.xrefs(await api.snapshot(), hot.vmAddr);
  assert.deepEqual(stale.value,[]);
  assert.equal(stale.completeness,'partial');
  assert.equal(scans,1);
});
