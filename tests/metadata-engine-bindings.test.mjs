import test from 'node:test';
import assert from 'node:assert/strict';
import { SymbolIndex } from '../js/symbols.js';
import { UnrealMetadataProvider } from '../js/metadata/unreal.js';
import { bindUnrealMethods } from '../js/metadata/unreal-bindings.js';
import { engineTypes, unityRegistration, unityLayout } from '../js/metadata/engine-layouts.js';
import { parseMetadataAuto, parseMetadataAutoAsync } from '../js/il2cpp.js';
import { gunzipSync } from 'node:zlib';
import { parseTpiStream, PdbDebugInfoProvider } from '../js/analysis/debug/pdb.js';
import { enginePdbLayouts, pdbTypeLayouts, peCodeView } from '../js/metadata/engine-pdb.js';

import { analysisFromBinaryImage, extractDwarfStructTypesAndFunctions } from '../js/platform/analysis-result.js';
import { mergeMachOAnalysisResults } from '../js/macho-analysis-merge.js';

function unreal(names, options = {}) {
  const addrs = BigUint64Array.from(names.map((_, i) => 16n + 16n * BigInt(i)));
  const symbols = new SymbolIndex({ names, addrs, funcs: addrs,
    regions: [{ vmAddr: 16n, size: 128n, exec: true }], ...options });
  const provider = new UnrealMetadataProvider({ symbols: names, symbolAddresses: addrs });
  return { symbols, ...bindUnrealMethods(provider, symbols) };
}

const registration = 'Z_Construct_UFunction_AHero_Jump';
test('UE-NATIVE keeps the source address separate and resolves the body in both views', () => {
  const raw = '_ZN5AHero4JumpEv';
  const { symbols, records, names } = unreal([registration, '_ZN5AHero8execJumpEv', raw]);
  assert.deepEqual([...names], [[48n, 'AHero::Jump']]);
  assert.equal(records[0].descriptor.sourceAddress, '0x10');
  assert.equal(records[0].body, 48n);
  assert.equal(symbols.functionList()[2].name, 'AHero::Jump');
  assert.equal(symbols.nameAt(48n), 'AHero::Jump');
  assert.equal(symbols.nearest(49n).name, 'AHero::Jump');
  assert.equal(symbols.originalExact(48n).name, raw);
  symbols.rename(48n, 'mine');
  assert.equal(symbols.functionList()[2].name, 'mine');
  assert.equal(symbols.nameAt(48n), 'mine');
  symbols.rename(48n, '');
  assert.equal(symbols.nameAt(48n), 'AHero::Jump');
});

test('UE-NATIVE binds UE5 exports with leaf functions, including owners with underscores', () => {
  const { records, symbols } = unreal(['Z_Construct_UClass_U_Serial', '?execRead@U_Serial@@SAXXZ', '?Read@U_Serial@@QEAAHXZ'],
    { funcs: [16n], flags: Uint8Array.of(0, 1, 1) });
  assert.equal(records[1].name, 'U_Serial::Read');
  assert.equal(records[1].body, 48n);
  assert.ok(symbols.isFunctionStart(48n));
  assert.equal(unreal(['Z_Construct_UFunction_U_Serial_Read', 'U_Serial::Read()']).records[0].name, 'U_Serial::Read');
});

test('UE-NATIVE never binds registration, wrapper, ambiguous, stub, data or unverified starts', () => {
  for (const [names, options] of [
    [[registration, 'AHero::execJump()']],
    [[registration, 'AHero::Jump(int)', 'AHero::Jump()']],
    [[registration, 'AHero::Jump()'], { kinds: Uint8Array.of(0, 1) }],
    [[registration, 'AHero::Jump()'], { regions: [] }],
    [[registration, 'AHero::Jump()'], { funcs: [16n] }],
    [[registration, 'AHero::Jump()', 'AHero::Other()'], { addrs: [16n, 32n, 32n] }],
    [[registration, 'AHero::Jump()'], { funcs: [16n], funcEnds: [64n], flags: Uint8Array.of(0, 1) }],
  ]) assert.equal(unreal(names, options).names.size, 0);
});

function unity(version = 24) {
  const bytes = Buffer.alloc(640);
  const word = (at, n) => bytes.writeUInt32LE(n, at);
  const pair = (i, start, size) => { word(8 + 8 * i, start); word(12 + 8 * i, size); };
  word(0, 0xfab11baf);
  word(4, version);
  const stride = version === 24 ? 92 : 88;
  pair(2, 200, 24);
  bytes.write('\0Hero\0Run\0hp\0', 200);
  pair(5, 240, version === 31 ? 36 : 32);
  word(240, 6);
  word(240 + (version === 31 ? 24 : 20), 0x06000001);
  pair(11, 280, 12);
  word(280, 10);
  word(284, 1);
  word(288, 0x04000001);
  pair(19, 320, stride);
  word(320, 1);
  word(328, 1);
  word(320 + stride - 20, 1);
  return bytes;
}

test('IL2CPP-FIELDS v24 92/32, v27, v29 and v31 read the same owner and field token in both parsers', async () => {
  for (const v of [24, 27, 29, 31]) {
    const bytes = unity(v);
    const result = parseMetadataAuto(bytes);
    assert.deepEqual(result.fields, [{ index: 0, classIndex: 0, name: 'hp', typeIndex: 1, token: 0x04000001, type: 'Hero' }]);
    assert.deepEqual((await parseMetadataAutoAsync(bytes)).fields, result.fields);
    assert.equal(result.methods[0].full, 'Hero::Run');
  }
  for (const offset of [356, 288, 280]) {
    const bytes = unity();
    bytes.writeUInt32LE(12345, offset);
    const result = parseMetadataAuto(bytes);
    assert.deepEqual(result.fields, []);
    assert.equal(result.methods[0].name, 'Run');
  }
  assert.throws(() => parseMetadataAuto(unity(), { budget: { maxOutputObjects: 2 } }), { code: 'IL2CPP_METADATA_BUDGET' });
});

test('ENGINE-LAYOUT uses bounded debug fields and rejects ambiguous Unity owners', () => {
  const meta = parseMetadataAuto(unity());
  const def = { name: 'Hero_t' + 'A'.repeat(40), byteSize: 24, fields: [
    { name: '___hp_0', type: 'int', size: 4, offset: 16 }, { name: 'bad', offset: 22, size: 4 }] };
  const debug = new Map([[def.name, def]]);
  const [hero] = engineTypes({ meta }, debug);
  assert.equal(hero.fields[0].name, 'hp');
  assert.deepEqual(hero.layouts[0].fields, [def.fields[0]]);
  meta.classes.push({ name: 'Hero', full: 'Other.Hero', index: 1 });
  assert.ok(engineTypes({ meta }, debug).every(t => !t.layouts.length));
  const { records } = unreal(['Z_Construct_UClass_AHero', 'Z_Construct_UClass_AHero_Statics::NewProp_hp']);
  const [actor] = engineTypes({ records }, new Map([['AHero', { ...def, name: 'AHero' }]]));
  assert.equal(actor.fields[0].name, 'hp');
  assert.equal(actor.layouts[0].byteSize, 24);
});

test('IL2CPP-TABLES reads actual offsets and storage, rejects mismatched counts and out-of-range offsets', async () => {
  const buffer = Buffer.alloc(512);
  const addr = (at, value) => buffer.writeBigUInt64LE(BigInt(value), at);
  const tables = unityRegistration(new SymbolIndex({ names: ['g_MetadataRegistration', '_g_FieldOffsetTable',
    'g_Il2CppTypeDefinitionSizesTable', 'g_Il2CppTypeTable'], addrs: [16n, 160n, 176n, 192n] }));
  for (const [slot, ptr, count] of [[3, 192, 2], [5, 160, 1], [6, 176, 1]]) {
    addr(16 + slot * 16, count);
    addr(24 + slot * 16, ptr);
  }
  addr(160, 224); addr(176, 240); addr(200, 272);
  addr(224, 16); addr(240, 24); addr(248, 4);
  buffer[282] = 8;
  const meta = parseMetadataAuto(unity());
  const read = () => unityLayout(engineTypes({ meta })[0], meta, tables, [{ vmAddr: 0n, size: 512n }],
    async (a, n) => buffer.subarray(Number(a), Number(a) + n));
  assert.deepEqual((await read()).fields[0], { name: 'hp', storage: 'instance', offset: 16, type: 'int' });
  buffer[280] = 16;
  assert.equal(await read(), null);
  addr(224, 0);
  assert.equal((await read()).fields[0].storage, 'static');
  addr(96, 2);
  assert.equal(await read(), null);
});

test('PDB-CLASS skips base and method records without certifying a partial field list', () => {
  const data = Buffer.from('031200140300011000000000f2f111150300021000006600f2f10d150300740000001000687000f3f2f1', 'hex');
  const tpi = Buffer.alloc(58 + data.length);
  [0, 56, 4096, 4097, data.length + 2].forEach((n, i) => tpi.writeUInt32LE(n, i * 4));
  tpi.writeUInt16LE(data.length, 56);
  data.copy(tpi, 58);
  const result = parseTpiStream(tpi);
  assert.equal(result.complete, false);
  assert.deepEqual(result.types.get(4096).members, [{ name: 'hp', offset: 16, typeIndex: 116 }]);
});

test('REG-PDB-LF-INDEX the PDB button and the debug provider show a split structure whole', () => {
  // lld-link 18.1.3 image and an llvm-pdbutil 18.1.3 PDB with the same GUID:
  // struct Split { int first; float ratio; double total; int last; }, split after ratio.
  const unpack = text => new Uint8Array(gunzipSync(Buffer.from(text, 'base64')));
  const binary = unpack('H4sIAAAAAAACA/ONqmBgZGBgYGFABQ4MhEEFEPPJ7+Jj2MJ5VnEHo89ZxZCMzGKFgqL89KLEXIXkxLy8/BKFpFSFotI8hcw8BRf/YIXc/JRUPRUGhgBX'
    + 'BoaUNmYGLXezbJh5HxiUFLiZ+BgYmBggGAYEwGQDI4wNlGODSrEhOxjqCSaGBEaYJhiFyYcw7RQYGJwYSABA9TIM1AN6JakVJUCaF8lv6JEBtDJBrygl'
    + 'sSQRGAhQAbA6Now4c9CDKIO40QC7nUB1BxhGwSgAgm7WX/IMDMysPMA0dfjMKBhpAJQGYGUwqEhRApUdoDIOWLYEBbsEZ12NKBYtLmfy8XFRCHBx0gOV'
    + 'wcUFOZklegUpSSgpKQ2oCyQLwwVAfgkQVyjAdKTk5IDLuCpQ+cWQmldSVDmaAQcYAABU1QZyAAgAAA==');
  const pdb = unpack('H4sIAAAAAAACA+3dwUvbUBzA8V/StJ2KEmUV3al42EGhtSDMw8BqizKoICtDdyyaQjRrRpLhP+JftZOX/R3SnXay+700nZFtV9Hw/cBrfu81+b3w6OWR'
    + '/tpj/zwK43CY1DvNztZW/bh/WH/X2N5enH/T7YtyRWw9LGh7L1MlAQAAAAAAL8kEAAAAAAAUnvxiDQAAAAAAKLp5vgIBAAAAAEDhLXxvWbsmcEUq2m41'
    + 'rMhk4oipDXhc6f8qF29IaWWxVpL9dDwJk0Egpp+kqYJBnMh4MzsnSa8Y+pEOmn5be45Eg8QPxXk9nfutlGs6p225D3OsSf9r4CfS2Nv/lEbttixpTltz'
    + 'VOUg+ObJeCPri3z0LuTn2MSWHEWeN0pzl1xzr1Vzhm3uw9F+JwzCyGQ93UlDTTvmkwAAAAAAKDSXJQAAAAAAoOhMDcD1XMuy0vih5Tm5eFXbujZLetZs'
    + '7P7u/s5Kx2YvueR/Y9EBAAAAAHhi/927AwAAAACAwsjX/89qAcxD+n/V/wMAAAAAgJfpptH68+j/8sdZXIuv7V6vWz/pHjSWdazZ80dXH0bDUJqjwRcv'
    + 'FlumBQHmgkqWxPyJQDWLy6wpAAAAAADPzew3/T+bWPf0sR53c++ZWv+5bMtfycbKue0+AAAAAAB4/n4D/OnUKwCwAAA=');
  assert.deepEqual(enginePdbLayouts(binary, pdb, new Set(['Split'])).get('Split'), {
    name: 'Split', byteSize: 24, source: 'PDB', fields: [
      { name: 'first', offset: 0, type: 'int', size: 4 }, { name: 'ratio', offset: 4, type: 'float', size: 4 },
      { name: 'total', offset: 8, type: 'double', size: 8 }, { name: 'last', offset: 16, type: 'int', size: 4 },
    ],
  });
  const provider = new PdbDebugInfoProvider();
  const image = { pdbBytes: pdb, identity: { codeView: peCodeView(binary) } };
  const result = provider.probe(image);
  assert.equal(result.identity.verdict, 'matched-authoritative');
  assert.equal(result.parsed.tpi.complete, true);
  assert.deepEqual(provider.aggregates(result)[0].members.map(m => m.name), ['first', 'ratio', 'total', 'last']);
  assert.ok(!result.diagnostics.some(line => /LF_FIELDLIST|TPI/.test(line)));

  // A stop that arrives while the lists are linked ends the probe as cancelled.
  let reads = 0;
  provider.probe(image, { signal: { get aborted() { reads += 1; return false; } } });
  for (let stop = 1; stop <= reads; stop += 1) {
    let left = stop;
    const cancelled = provider.probe(image, { signal: { get aborted() { left -= 1; return left <= 0; } } });
    assert.equal(cancelled.status.stopReason, 'cancelled', `read ${stop} of ${reads}`);
    assert.equal(cancelled.parsed, undefined);
  }
  // One broken link: the count of what was not linked is reported.
  const broken = pdb.slice();
  const at = Buffer.from(broken.buffer).indexOf(Buffer.from('0414000000100000', 'hex'));
  broken[at + 4] = 1;
  assert.ok(provider.probe({ ...image, pdbBytes: broken }).diagnostics
    .includes('LF_FIELDLIST evidence incomplete: cycle (1)'));
});

test('REG-PDB-LF-INDEX reading split structures never costs the layouts that were readable before', () => {
  const list = (n, next, behind) => ({ kind: 'field-list', complete: true, enumerators: [], declared: n,
    members: Array.from({ length: n }, (_, i) => ({ name: 'm' + i, offset: 0, typeIndex: 0x74 })),
    ...(next && { continuation: { fieldList: next, declared: behind, enumerators: 0 } }) });
  const struct = (name, fieldList, memberCount) => ({ kind: 'aggregate', name, fieldList, memberCount, sizeBytes: 4 });
  const layouts = records => [...pdbTypeLayouts(new Map(records), new Set(['A', 'B', 'C'])).values()];
  const read = records => layouts(records).map(l => l.fields.length);
  // 99999 continued fields and their one record fit; B then falls back to its first record.
  const tail = n => [[1, list(n)], [2, list(3, 1)], [3, struct('A', 2)], [4, struct('B', 2)], [5, struct('C', 1)]];
  assert.deepEqual(read(tail(10)), [13, 13, 10]);
  assert.deepEqual(read(tail(99990).slice(0, 4)), [99993, 3]);
  assert.deepEqual(read(tail(99999).slice(0, 3)), [100002]);
  assert.deepEqual(read(tail(100000).slice(0, 3)), [3]);
  // REG-PDB-PARTIAL: what was not read whole says so, and only that.
  const split = n => [[1, list(n)], [2, list(3, 1, n)], [3, struct('A', 2, 3 + n)], [4, struct('B', 2, 3 + n)], [5, struct('C', 1, n + 1)]];
  assert.deepEqual(layouts(split(50000)).map(l => [l.fields.length, l.source]), [[50003, 'PDB'], [3, 'PDB (partial)'], [50000, 'PDB (partial)']]);
  assert.deepEqual(layouts(split(10)).map(l => l.source), ['PDB', 'PDB', 'PDB (partial)']);
  // The older limit, on the records the types name themselves, is unchanged.
  assert.deepEqual(read([[1, list(100000)], [2, struct('A', 1)]]), [100000]);
  assert.throws(() => read([[1, list(100001)], [2, struct('A', 1)]]), /PDB field budget exceeded/);
  assert.deepEqual(read([[1, { kind: 'procedure' }], [2, struct('A', 1)], [3, struct('B', 9)]]), [0, 0]);
});

import { inferCocos2d, cocosVirtualTargets } from '../js/metadata/cocos2d.js';

test('COCOS-RTTI corroborates the official version and follows the nearest SDK base through stripped classes', () => {
  const type = (className, ...baseClassNames) => ({ className, baseClassNames });
  const classes = [
    type('GameLayer', 'SharedLayer'), type('SharedLayer', 'cocos2d::CCLayer'),
    type('cocos2d::CCLayer', 'cocos2d::CCNode'), type('cocos2d::CCNode', 'cocos2d::CCObject'),
    type('Scene'), type('A', 'B'), type('B', 'A'), type('Conflict', 'cocos2d::CCLayer', 'cocos2d::CCScene'),
  ];
  const result = inferCocos2d(classes, ['cocos2d-x5.0.2', { text: 'cocos2d-x 2.2.6' }, '/src/cocos2d-x-2.2.6/cocos2dx/CCDirector.cpp']);
  assert.equal(result.version, '2.2.6');
  assert.equal(result.rows.find(row => row.name === 'GameLayer').role, 'Layer');
  assert.ok(!result.rows.some(row => ['A', 'B', 'Scene', 'Conflict'].includes(row.name)));
  assert.equal(inferCocos2d(classes, ['cocos2d-x 2.2.6', 'cocos2d-x 3.17']).version, null);
  assert.equal(inferCocos2d([], ['N7cocos2d5CCNodeE', 'cocos2d-x 2.2.6', 'cocos2d']).detected, false);
  assert.equal(inferCocos2d([], ['N7cocos2d6CCNodeE', 'N7cocos2d7CCLayerE']).detected, true);
  assert.equal(inferCocos2d([], [], ['__ZTVN7cocos2d4NodeE', '_ZTIN7cocos2d5SceneE']).detected, true);
  const { symbols } = unreal(['fn']);
  const methods = [{ fnVa: 16n, slotIndex: 4, vtableVa: 256n }, { fnVa: 17n }, { fnVa: 16n, isPureVirtualBind: true }];
  assert.deepEqual(cocosVirtualTargets({ methods }, symbols), [{ addr: 16n, slot: 4, table: 256n, name: 'fn' }]);
});

test('PR10226 shared method addresses survive canonical naming and Mach-O merging', () => {
  for (const alias of ['AHero::Other()', 'AHero::Jump()']) {
    const result = analysisFromBinaryImage({
      symbols: [{ name: registration, address:16n, defined:true }, { name:'AHero::Jump()', address:32n, defined:true }],
      exports: [{ name:alias, address:32n }, { name:'AHero::Jump()', address:32n }],
    });
    for (const table of [result, mergeMachOAnalysisResults({ addrs:[], names:[] }, result)]) {
      const symbols = new SymbolIndex({ ...table, funcs:[16n,32n], regions:[{ vmAddr:16n, size:64n, exec:true }] });
      const provider = new UnrealMetadataProvider({ symbols:symbols.names, symbolAddresses:symbols.addrs });
      assert.equal(symbols.names[1], 'AHero::Jump()');
      assert.equal(bindUnrealMethods(provider, symbols).names.has(32n), alias === 'AHero::Jump()');
      void symbols.nameProvenance;
      assert.equal(bindUnrealMethods(provider, symbols).names.has(32n), alias === 'AHero::Jump()');
    }
  }
});

test('PR10226 UHT owners use unambiguous class evidence even after the method registration', () => {
  const method = 'Z_Construct_UFunction_U_Serial_Read';
  const cls = 'Z_Construct_UClass_U_Serial';
  assert.equal(unreal([method, cls]).records[0].name, 'U_Serial::Read');
  assert.equal(unreal([method]).records[0].name, 'U_Serial_Read');
  assert.equal(unreal([method, cls, 'Z_Construct_UClass_U']).records[0].name, 'U_Serial_Read');
  assert.equal(unreal(['Z_Construct_UFunction_U_Read_Data', 'Z_Construct_UClass_U']).records[0].name, 'U::Read_Data');
});

test('PR10226 a package or unsplit UHT candidate cannot create a type', () => {
  const { records } = unreal(['Z_Construct_UPackage__Script_Game', 'Z_Construct_UFunction_U_Serial_Read']);
  assert.deepEqual(engineTypes({ records }), []);
});

test('PR10226 Cocos layouts match full DWARF scopes, including colliding short names', () => {
  const dies = new Map();
  function die(offset, tag, parent, name, attrs = []) {
    const attributes = new Map([[3, { value:name }], ...attrs.map(([k, value]) => [k, { value }])]);
    dies.set(offset, { offset, tag, parent, attributes });
  }
  die(0, 0x11, null, 'game.cpp');
  for (const [i, name] of [[1,'other'], [5,'cocos2d']]) {
    die(i, 0x39, 0, name);
    die(i+1, 2, i, 'CCLayer', [[11, 16+i]]);
    die(i+2, 13, i+1, 'field' + i, [[0x38, i]]);
  }
  const symbols = new SymbolIndex(structuredClone(extractDwarfStructTypesAndFunctions({ dies })));
  const layouts = engineTypes({ nativeNames:['cocos2d::CCLayer', 'other::CCLayer', 'CCLayer', 'third::CCLayer'] },
    symbols.engineDwarfTypes ?? symbols.dwarfTypes);
  assert.deepEqual(layouts.map(t => t.layouts.map(v => [v.byteSize, v.fields[0].offset])), [[[21, 5]], [[17, 1]], [], []]);
  assert.equal(symbols.dwarfTypes.get('CCLayer').name, 'CCLayer');
});
