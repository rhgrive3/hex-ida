import test from 'node:test';
import assert from 'node:assert/strict';
import { selectHexSigPacksForBinary as select } from '../js/analysis/signature/hexsig-hub-loader.js';
import { createHexSigAutoScanner } from '../js/analysis/signature/hexsig-auto-scanner.js';
import { HEXSIG_VERDICT } from '../js/analysis/signature/hex-sig-index.js';
import { App } from '../js/app.js';

// Authored metadata and stub loads only: no signature databases or binaries.
const packs = [
  { packId:'legacy-android', arch:'arm64', sourceSig:'elf_arm_64_android-ndk.sig' },
  { packId:'pretends-to-be-apple', arch:'arm64', format:'elf', platforms:['android'] },
  { packId:'apple', arch:'arm64', format:'macho', platforms:['ios', 'macos', 'ios-simulator'] },
  { packId:'mac', arch:'arm64', format:'macho', platforms:['macos'] },
  { packId:'freebsd', arch:'arm64', format:'elf', platforms:['freebsd'] },
  { packId:'elf-generic', arch:'arm64', format:'elf' },
  { packId:'untyped', arch:'arm64' },
  { packId:'x64', arch:'x64', format:'macho', platforms:['ios'] },
];
function ids(format, platform) {
  return select({packs}, {arch:'arm64e', format, platform}).map(p => p.packId);
}
test('format and OS compatibility, before ranking and pack limit', () => {
  for (const fmt of ['macho','Mach-O', 'Mach-O 64-bit', 'mach_o']) assert.deepEqual(ids(fmt,'iOS'), ['apple']);
  // js/macho.js PLATFORMS[7] is "iOS Simulator"; devices and simulators stay distinct.
  assert.deepEqual(ids('macho','iOS Simulator'), ['apple']);
  assert.deepEqual(ids('macho','tvOS Simulator'), []);
  assert.deepEqual(select({packs:[{packId:'ios-arm64-macho', arch:'arm64'}, {packId:'device', arch:'arm64', format:'macho', platforms:['ios']}]},
    {arch:'arm64', format:'macho', platform:'iOS Simulator'}).map(p => p.packId), ['ios-arm64-macho']);
  assert.deepEqual(ids('macho','apple'), ['apple','mac']);
  assert.deepEqual(ids('elf','android'), ['legacy-android','pretends-to-be-apple']);
  assert.deepEqual(ids('elf','FreeBSD'), ['freebsd']);
  assert.deepEqual(ids('pe','windows'), []);
  assert.deepEqual(ids('',''), [], 'architecture alone does not establish a file format');
  assert.ok(ids('elf','sysv').includes('elf-generic'), 'a generic target requires only the format');
});
test('real provider/scanner never loads the incompatible pack when the active slice only supplies OS', async () => {
  const file = {formatId:'macho',format:'Mach-O 64-bit'};
  const app = { backend:{gen:42}, store:{get:k => ({fileInfo:file,sliceIndex:0,architecture:'arm64e'})[k]}, currentSlice:() => ({info:{platform:'iOS'}}) };
  const meta = App.prototype._buildV6AutoProviders.call(app,42,0).getBinaryMeta();
  assert.equal(meta.format,'macho');
  const calls=[];
  const scanner = createHexSigAutoScanner({
    hexSigIndex:{libs:[],match:() => null}, hubLoader:{manifest:{packs},loadPack:async id=>{calls.push(id);return {meta:packs.find(p=>p.packId===id),decoded:{entries:[]}}}},
    maxPacks:5,
  });
  await scanner.run({binaryMeta:meta, functions:[]});
  assert.deepEqual(calls,['apple']);
});

test('historical mounted incompatible matches cannot publish names in either engine or refinement; deliberate legacy imports still work', async () => {
  for (const engine of ['js','wasm']) {
    for (const [source, expected] of [
      [{format:'macho',platforms:['ios']},1], [{sourceSig:'elf_arm_64_android-ndk.sig'},0],
      [{packId:'android-ndk-arm64', vendor:'Android NDK'},0],
      [{packId:'ubuntu-openssl-x64'},0], [{packId:'ios-arm64-macho'},1],
      [{packId:'android-ndk-arm64-my-apple-fixture'},1],
      [{format:'macho',platforms:['macos']},0], [{},1],
    ]) {
      const lib = {libId:0, libName:'authored fixture', ...source};
      const index = {entries:[{}], libs:[lib], match:() => ({engine, matched:true, verdict:HEXSIG_VERDICT.AUTO_NAME, symbolName:'my_fixture', libId:0, score1:950, margin:100})};
      const scanner = createHexSigAutoScanner({hexSigIndex:index, maxPacks:0});
      const res = await scanner.run({binaryMeta:{arch:'arm64',format:'macho',platform:'ios'}, functions:[{vaHex:'0x1000',name:'sub_1000',size:32}],readFunctionBytes:async () => new Uint8Array(32).fill(128)});
      assert.equal(res.scanned, 1);
      assert.equal(res.named, expected, engine + JSON.stringify(source));
    }
  }
});

test('hub applicability is still enforced on a fresh scanner sharing the mounted index', async () => {
  const meta = {packId:'test-catalog', libId:0, arch:'arm64', format:'macho', platforms:[]};
  const libs = [], loads = [];
  const index = { entries:[{}], libs, match:() => ({engine:'js', matched:true,
    verdict:HEXSIG_VERDICT.AUTO_NAME, symbolName:'fixture_label', libId:0, score1:950, margin:100}) };
  const options = (format,platform) => ({ binaryMeta:{arch:'arm64',format,platform},
    functions:[{vaHex:'0x1000',name:'sub_1000',size:32}], readFunctionBytes:async () => new Uint8Array(32).fill(128) });
  const scanner = createHexSigAutoScanner({hexSigIndex:index, hubLoader:{manifest:{packs:[meta]},
    loadPack:async id => { loads.push(id);return {meta,decoded:{entries:[]}}; }}});
  // No binary format means even an otherwise matching catalog must not be loaded.
  await scanner.run({...options('', 'apple'),functions:[]});
  assert.deepEqual(loads, []);
  assert.equal((await scanner.run(options('macho', 'apple'))).named, 1);
  assert.deepEqual(loads, [meta.packId]);
  const refine = createHexSigAutoScanner({hexSigIndex:index,maxPacks:0});
  assert.equal((await refine.run(options('macho', 'ios'))).named, 0);
  assert.equal((await refine.run(options('', 'apple'))).named, 0);
  assert.equal((await refine.run(options('macho', 'apple'))).named, 1);
});

test('incompatible loaded metadata and unidentifiable catalog entries never reach the mount callback', async () => {
  const pack = {packId:'test-catalog', libId:1, arch:'arm64', format:'macho', platforms:['ios']};
  for (const [loadedMeta, entry, expected] of [
    [{...pack,platforms:[]}, {libId:1}, 0], [{...pack,format:undefined}, {libId:1}, 0],
    [{...pack,libId:undefined}, {libId:1}, 0], [pack, {libId:2}, 0], [pack, {libId:1}, 1],
  ]) {
    let mounts = 0;
    const scanner = createHexSigAutoScanner({hexSigIndex:{entries:[],libs:[],match:() => null},
      hubLoader:{manifest:{packs:[pack]},loadPack:async () => ({meta:loadedMeta, decoded:{entries:[entry]}})},
      mountPack:async () => { mounts++; return {ok:true}; }});
    const res = await scanner.run({binaryMeta:{arch:'arm64',format:'macho',platform:'ios'},functions:[]});
    assert.equal(mounts,expected);
    assert.equal(res.errors.some(e => e.reason === 'incompatible_catalog_metadata'), !expected);
  }
});
