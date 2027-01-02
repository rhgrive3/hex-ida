import assert from 'node:assert/strict';
import test from 'node:test';
import { findings, notableFunctions } from '../js/auto.js';
import { groupByFeature, detectEngine } from '../js/features.js';
import { apiInfo, apiDictionarySnapshot } from '../js/blocks-base.js';
import { extraApiDictionarySnapshot } from '../js/api-cross-binary-families.js';
import { buildAppMap, buildStringMap } from '../js/appmap.js';
import { autoApiBatch } from '../js/analysis/auto-api-wasm.js';
import { autoMap } from '../js/analysis/auto-map-wasm.js';
import { autoStringSummary, autoNotable, summaryBatch } from '../js/analysis/auto-summary-wasm.js';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

const levels = { high: 0, medium: 1, normal: 1, low: 2 };
function expected(strings, program) {
  return findings(strings, program).sort((a, b) =>
    Number(b.actionable) - Number(a.actionable) || levels[a.level] - levels[b.level]);
}

test('REG-ENGINE-MONO: Mono APIs and audio labels do not identify a Unity binary', () => {
  const rows = ['mono_audio', 'mono_thread_attach', 'libmono_runtime', 'UnityAds'].map((text,i) => ({text,addr:BigInt(i+1)}));
  assert.equal(detectEngine(rows), null);
  assert.equal(autoStringSummary(rows).engine, null);
  rows.push({text:'UnityEngine.CoreModule',addr:55n});
  assert.equal(autoStringSummary(rows).engine.addr, 55n);
  assert.deepEqual(autoStringSummary(rows).engine, detectEngine(rows));
});

test('REG-SUMMARY-LITERAL: engine priority, retained ties, UTF-16, boundaries and local exclusions', () => {
  const terms = [
    'React-Native', 'UE4Game', 'UE4', 'Flutter', 'Authorship', 'OAuth', 'drawing', 'drawer DRAW',
    'Login_Bonus', 'in-progress', 'progress/indicator', 'progress', 'Progress\\View', 'gear.db',
    'hp', ' hp ', 'hp!', '敵!', '石', '購入', 'buffer', 'Debuffer', 'level_up', 'Unity',
    'unitTest', 'itemid', 'Area_ID', 'permission', 'submission mission', 'third_party',
    'PARTY', 'score', '/v3/', '/v34/', 'https://abc', 'https://🧊あx', '/Users/test',
    '/users/abcde', 'FridaY', 'フレンド', '不正改造', 'root_detect', 'jailbr',
    'Adjust\xa0SDK', 'rewarded', 'rewarded_video', 'rewarded  ad', 'firebaseAnalytics',
    'Debug', 'TODO', 'todo', 'AES!', 'sha512', 'sha3', 'private_key', 'storekit',
    'in_appPurchase', 'dialog', 'SE_a', 'オンボーディング', 'guide_step', '通知設定',
    'notification'.repeat(15), 'ⓚeychain', '\ud800コイン', '\ufeff設定　', '✈️購入　保存',
  ];
  const strings = Array.from({ length: 9000 }, (_, i) => ({ addr: BigInt(i), text: terms[i % terms.length] }));
  strings.push(null, { text: { toString: () => 'UnityEngine' } }, { text: 'UnityEngine', addr: 81239n },
    { text: 'ログイン アカウント', addr: 123n }, { text: 'mono_last', addr: 89531n });
  const program = { functionsReferencing: addr => addr % 7n ? [] : [{ addr, site: addr }] };
  const result = autoStringSummary(strings, program);
  assert.deepEqual(result.engine, detectEngine(strings));
  assert.deepEqual(result.features, groupByFeature(strings));
  assert.deepEqual(result.findings, expected(strings, program));
  assert.equal(result.engine.addr, 81239n);
});

test('REG-SUMMARY-PROMOTE / REG-SUMMARY-SHIFT: preserve probe order, promote late xrefs, close buckets independently', () => {
  const strings = Array.from({ length: 7000 }, (_, i) => ({
    addr: BigInt(i),
    text: (i % 2 ? 'https://test.org/' : 'debug ') + (i % 3 ? 'receipt' : 'cheat') + '/' + (i % 121),
  }));
  function run(fn) {
    const requests = [];
    const program = { functionsReferencing(addr, span, n) {
      requests.push([addr, span, n]);
      const callers = addr < 200n || addr % 5n ? [] : [{ addr: 11n, site: addr }, { addr: 12n, site: addr }];
      callers.complete = addr % 3n === 0n;
      return callers;
    } };
    return { result: fn(strings, program), requests };
  }
  assert.deepEqual(run((s, p) => autoStringSummary(s, p).findings), run(expected));
  const dead = strings.map(({ addr }) => ({ addr, text: 'https://example.net/' + addr }));
  const bounded = runProbeLimit(dead);
  assert.equal(bounded, 6144);
  function runProbeLimit(rows) {
    let probes = 0;
    autoStringSummary(rows, { functionsReferencing() { ++probes; return []; } });
    return probes;
  }
});

test('#5698: raw spans, malformed authorities, caps and reentrant xref callbacks', () => {
  const strings = [
    { addr: '0x100', text: 'https://😀あ\\n', byteLength: 16 },
    { addr: '257', text: 'https://😀あ\\t', byteLength: 17 },
    { addr: 258n, text: 'https://😀あ\\r', byteLength: 15 },
    { addr: 259n, text: 'https://😀あ\\t', byteLength: '16' },
    { addr: 260n, text: 'https://' + 'a'.repeat(600) },
    { addr: -1n, text: 'https://not-an-address' },
  ];
  const reads = [];
  const program = { functionsReferencing(addr, span) {
    reads.push([addr, span]);
    assert.equal(autoStringSummary([{ text: 'UnrealEngine' }]).engine.id, 'unreal');
    return [{ addr: 300n, site: addr }];
  } };
  const output = autoStringSummary(strings, program, null, {
    cryptoConstants: [{ name: 'AES', id: 'table', address: 500n, length: 8 }],
    highEntropyWindows: [
      { kind: 'encrypted-or-packed', address: 200n, entropy: 7.1 },
      { kind: 'other', entropy: 8 },
      { kind: 'encrypted-or-packed', address: 300n, entropy: 7.8 },
    ],
  });
  assert.deepEqual(reads, [[256n, 16n], [257n, 17n], [260n, 256n], [500n, 16n]]);
  assert.ok(output.findings.some(r => r.text === 'High-entropy region (7.80 bits/byte, 2 windows)' && r.addr === 300n));
  reads.length = 0;
  assert.deepEqual(autoMap({ strings, program }), buildStringMap({ strings, program }));
  assert.deepEqual(reads.slice(0, 3), [[256n, 16n], [257n, 17n], [260n, 128n]]);
});

test('REG-SUMMARY-TOP / #4044: sampling, unbounded ends, recognition dedup and exact score ties', () => {
  const base = 1n << 63n;
  const funcs = Array.from({ length: 70001 }, (_, i) => base + 4n * BigInt(i));
  const symbols = { funcs, functionCount: funcs.length, nameAt: String };
  const region = { vmAddr: base + 8n, size: 279984n };
  const program = {
    functionRange: start => ({ start, end: null }),
    statsOf: start => ({ total: Number(start % 2000n), numeric: 4, load: 1, store: 5, cmp: 2 }),
    callCountOf: () => 6,
  };
  const ref = notableFunctions(program, symbols, region);
  const result = autoNotable(program, symbols, region, null);
  assert.deepEqual(result, ref);
  assert.equal(result.sampled, true);
  assert.equal(result.complete, false);
  assert.equal(result[0].score, 50);
  const app = (address, score) => ({ address, score, classification: 'APPLICATION' });
  const top = autoNotable(program, symbols, region, { complete: true, records: [
    app(String(ref[0].addr), 0.5), app(ref[0].addr, 0.4), app(base, 1), app(base + 100000n, 0.875),
    app([123], 1), { ...app(base + 200n, 1), classification: 'SDK' },
  ] });
  assert.equal(top.length, 13);
  assert.equal(top[0].score, 88);
  assert.equal(top[1].reasons[0].code, 'recognition');
  assert.equal(top[1].addr, ref[0].addr);
  assert.equal(top.complete, false);
  const missingRegion = autoNotable(program, { ...symbols, functionList: () => [] });
  assert.equal(missingRegion.sampled, true);
});

test('REG-AUTO-TOP-COLUMNS: recognition keeps source identity, scores and ties across compact windows', () => {
  const base = 0xf000000000000000n;
  const region = { vmAddr: base, size: 256n };
  const row = (address, score, classification = 'APPLICATION') => ({ address, score, classification });
  const records = Array(32775).fill(row(base, 1, 'SDK'));
  records[0] = row(base - 4n, 1);
  records[32766] = row(base + 4n, 0.78);
  records[32767] = row(base + 8n, 0.78);
  records[32768] = row(base + 8n, 0.78);
  records[32769] = row(String(base + 12n), 0.994);
  records[32770] = row(-1, 1);
  records[32771] = row(base + 16n, NaN);
  records[32772] = row(1n << 64n, 1);
  records[32773] = row(base + 256n, 1);
  const before = getWasmCallCount('auto.summary.18');
  const out = autoNotable(null, null, region, { complete: true, records });
  assert.deepEqual(out.map(r => [r.addr, r.score]), [
    [base + 12n, 99], [base + 4n, 78], [base + 8n, 78], [base + 16n, 0],
  ]);
  assert.equal(out[0].recognition, records[32769]);
  assert.equal(out[2].recognition, records[32767]);
  assert.equal(getWasmCallCount('auto.summary.18') - before, 2);
  assert.throws(() => summaryBatch(18, new Uint32Array(732), 1), { code: 'AUTO_WASM_REQUIRED' });
});

test('REG-AUTO-CLASS-REQUESTS: sparse callbacks preserve class order and original evidence after compaction', () => {
  const classes = new Map();
  for (let i = 0; i < 259; ++i) {
    const name = 'Thing' + i;
    const methods = Array.from({ length: i % 59 ? i % 3 : 64 }, (_, j) =>
      ({ addr: BigInt(i * 64 + j), sel: 'operation' + j }));
    classes.set(name, { name, methods, classMethods: [], ivars: [] });
  }
  const opts = {
    fields: { classes, classCount: classes.size },
    strings: [{ addr: 5n, text: 'VerifyPayment' }, { addr: 6n, text: 'battle' }],
    program: {
      functionRange: start => ({ start, end: start + 4n }),
      callCountOf: addr => Number(addr % 9n),
      refsFrom: start => start % 31n === 0n ? [{ target: 5n + (start % 2n) }] : [],
    },
  };
  assert.deepEqual(autoMap(opts), buildAppMap(opts));
});

test('REG-SUMMARY-CLASS: stable groups, name exclusions, method interleaving, API precedence and #5208 bounded extents', () => {
  const names = ['ItemClass', 'LayoutGuide', 'PlayerPrefs', 'HashMap', 'Party', 'ThirdParty',
    'AdjustSDK', 'BattleManager', 'MapData', 'UnitTest', 'HUD', 'FileManager', 'UNKNOWN', 'SETTINGS'];
  const classes = new Map(names.map((name, i) => [name, {
    name, methods: Array.from({ length: 61 }, (_, j) => ({ addr: BigInt(i * 64 + j), sel: 'start' })),
    classMethods: [{ addr: 9001n, sel: 'shared' }], ivars: [{ name: 'sample' }],
  }]));
  const program = {
    functionRange: start => ({ start, end: start % 5n ? start + 4n : null }),
    callCountOf: addr => Number(addr % 11n),
    refsFrom(start, end) {
      assert.notEqual(end, null);
      return [{ target: start }, { target: 1n }];
    },
    calleesOf(start, end) {
      assert.notEqual(end, null);
      return [{ addr: start }];
    },
  };
  const symbols = { nameAt: a => a === 9001n ? 'NSURLConnection' : '_printf' };
  const strings = [{ addr: '0x1', text: 'login' }, { addr: 9001n, text: 'Hero Bonus' }];
  const opts = { fields: { classes, classCount: classes.size }, program, symbols, strings };
  assert.deepEqual(autoMap(opts), buildAppMap(opts));
  assert.deepEqual(autoMap({ ...opts, program: null }), buildAppMap({ ...opts, program: null }));
  const large = Array.from({ length: 5100 }, (_, i) => ({ text: 'Battle Hero ' + i, addr: BigInt(i) }));
  const p = { functionsReferencing: addr => Array.from({ length: 8 }, (_, j) => ({ addr: addr * 8n + BigInt(j) })) };
  assert.deepEqual(autoMap({ strings: large, program: p }), buildStringMap({ strings: large, program: p }));
});

test('#4625: live ordered API tables, precise matches, detached matchers', () => {
  const entries = [...apiDictionarySnapshot(), ...extraApiDictionarySnapshot()];
  const names = ['_objc_msgSend', '  printf\n', 'NSURLConnection', 'SecCertificateCopyData',
    '_SecItemDelete', 'CFPreferences', null, {}, 'sqlite3_column_text', '_swift_retain',
    ...entries.flatMap(entry => [entry.id, '_' + entry.id])];
  const result = autoApiBatch(names);
  assert.deepEqual(result, names.map(apiInfo));
  result[1].re.compile('wrong');
  assert.deepEqual(autoApiBatch(['printf']), [apiInfo('printf')]);
});

test('invalid scratch, malformed rows and disabled engine fail without a JS retry', () => {
  const ex = getHexEngineExports();
  assert.equal(ex.hex_auto_summary(-8, 64, 1, 1, 0, 0), -1);
  assert.throws(() => summaryBatch(1, new Uint32Array([5, 3, 0, 0, 0, 0, 0, 0]), 1, 0, 1),
    { code: 'AUTO_WASM_REQUIRED' });
  const previous = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    assert.throws(() => autoNotable(), { code: 'AUTO_WASM_REQUIRED' });
    assert.throws(() => autoStringSummary([{ text: 'UnityEngine' }]), { code: 'AUTO_WASM_REQUIRED' });
    assert.throws(() => autoMap({ strings: [] }), { code: 'AUTO_WASM_REQUIRED' });
  } finally {
    if (previous === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = previous;
  }
});

test('#5109: host returning twelve references preserves all initial users in both reports', () => {
  const program = {
    functionsReferencing: () => Array.from({ length: 12 }, (_, i) => ({ addr: BigInt(i), site: BigInt(i) })),
  };
  const strings = [{ text: 'receipt payment', addr: 1n }, { text: 'receipt payment', addr: 2n }];
  assert.deepEqual(autoStringSummary(strings, program).findings, expected(strings, program));
  assert.deepEqual(autoMap({ strings, program }), buildStringMap({ strings, program }));
});

import { autoStringsByFunction, autoMutationSites, autoDeepUpdates } from '../js/analysis/auto-summary-wasm.js';

test('summary projection caps span transfers and filters unresolved owners',()=>{
  const strings=Array.from({length:4105},(_,i)=>({text:'label'+i,addr:BigInt(i)}));
  const p={functionsReferencing:addr=>[{addr:7n},{addr:addr<4090n?null:8n}]};
  const map=autoStringsByFunction(p,strings);
  assert.deepEqual(map.get(7n),strings.slice(0,16).map(s=>s.text));
  assert.deepEqual(map.get(8n),strings.slice(4090).map(s=>s.text));
  const hit={identity:'a',sites:[{addr:10n},{addr:10n}]};
  assert.deepEqual(autoMutationSites([hit,hit]),[{addr:10n,kind:'store'}]);
  assert.deepEqual(autoMutationSites([hit,{...hit,identity:'b'}]),[]);
  assert.deepEqual(autoDeepUpdates([{kind:'compute-store'},{kind:'read'}]),[{kind:'read'}]);
  assert.deepEqual(Array.from(autoNotable(null,{functionCount:1},{vmAddr:1n,size:4n},null)),[]);
});

test('REG-AUTO-SECTION-WINDOWS: const views require exact names and a complete file range',async()=>{
  const {autoStructure}=await import('../js/analysis/auto-structure-wasm.js');
  const bytes=new Uint8Array(96);
  const sections=[
    {segment:'__DATA_CONST',name:'__const',fileOffset:'0x40',fileSize:32n,address:0xffffffffffffffffn},
    {name:'.data.rel.ro',fileOffset:0,size:16},
    {name:'.rodata',fileOffset:80,size:17},
    {name:'.rdata',fileOffset:0x100000000n,size:16},
    {name:'.rdata',fileOffset:-1,size:17},
    {name:'.rodata\0extra',fileOffset:0,size:16},
    {name:'__DATA_CONST.__const-extra',fileOffset:0,size:16},
    {name:'.rdata',fileOffset:16,fileSize:15,size:128},
  ];
  const out=autoStructure.constSections({sections,bytes});
  assert.deepEqual(out.map(x=>[x.name,x.bytes.byteOffset,x.bytes.length,x.va]),
    [['__DATA_CONST.__const',64,32,0xffffffffffffffffn],['.data.rel.ro',0,16,null]]);
  assert.equal(out[0].bytes.buffer,bytes.buffer);
});

test('REG-SUMMARY-NAMES: duplicate high addresses keep the last symbol across pages and user renames win', () => {
  const base = 0xff01000000000001n;
  const funcs = new BigUint64Array([base,base+4n]);
  const addrs = new BigUint64Array(65537);
  addrs[0] = base+4n;
  addrs[65535] = addrs[65536] = base;
  const names = new Array(addrs.length).fill('other');
  names[65535] = 'old';
  names[65536] = 'last';
  const symbols = {funcs,functionCount:2,addrs,names,renames:new Map([[String(base+4n),'rename']])};
  const program = {functionRange:start=>({start,end:start+4n}),statsOf:()=>({total:3,numeric:2}),callCountOf:()=>2};
  const before = getWasmCallCount('auto.summary.19');
  const result = autoNotable(program,symbols,{vmAddr:base,size:8n});
  assert.equal(getWasmCallCount('auto.summary.19')-before,2);
  assert.deepEqual(result.map(row=>row.name),['last','rename']);
});

test('REG-INPUT-SECTIONS: file projections preserve packing priority, prefixes and read-only constraints', async () => {
  const {buildWasmAnalysisInputs} = await import('../js/analysis/wasm-input-builder.js');
  const regions = ['.rodataX','.rodata.a','__DATA,__const','__DATA,__data','.data.rel.ro.lib',
    '__DATA_CONST.__const\0','.rdata','__objc_classlist','__TEXT.__cstring','.rdata.'+'x'.repeat(60)]
    .map((name,i)=>({name,write:i===6,fileOffset:32*i,vmAddr:BigInt(i*32),size:32}));
  regions.push({exec:true,section:'__stubs',size:32,vmAddr:0xfffffffffffffff8n,fileOffset:0},
    {exec:true,section:'__text',size:32,vmAddr:20n,fileOffset:32});
  const app = {store:{get:key=>key==='regions'?regions:null},backend:{file:new Blob([new Uint8Array(320)])}};
  for (const opts of [{fileBackedOnly:true},{rttiOnly:true},{region:regions.at(-2)},{}]) {
    const expected = await buildWasmAnalysisInputs(app,opts);
    const before = getWasmCallCount('auto_structure.24');
    assert.deepEqual(await buildWasmAnalysisInputs(app,{...opts,autoWasm:true}),expected);
    assert.equal(getWasmCallCount('auto_structure.24')-before,1);
  }
});

test('REG-AUTO-VA-ROWS: full-width callers, duplicate labels and cross-page caps', async () => {
  const {addressRows} = await import('../js/analysis/auto-summary-wasm.js');
  const high = 0x8000000000000001n;
  const keys = [high,1n,undefined,high,0n,null,1n,0n];
  const before = getWasmCallCount('auto.summary.20');
  assert.deepEqual([...addressRows(keys)],[1,2,0,1,5,0,2,5]);
  assert.deepEqual([...addressRows(keys,true)],[0,0,0,1,0,0,1,1]);
  assert.deepEqual([...addressRows([0n,1n<<64n,-1n,0n,-1n])],[1,2,3,1,3]);
  const strings = Array.from({length:2060},(_,i)=>({addr:BigInt(i),text:'label '+i}));
  const refs = {functionsReferencing:addr=>[addr>=2040n?high:1n,...Array(15).fill(undefined)]};
  const map = autoStringsByFunction(refs,strings);
  assert.deepEqual([...map.keys()],[1n,high]);
  assert.deepEqual(map.get(high),strings.slice(2040,2056).map(s=>s.text));
  assert.equal(getWasmCallCount('auto.summary.20')-before,5);
  assert.throws(()=>summaryBatch(20,new Uint32Array(4),1),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-SUMMARY-SPANS: stream long ranges, first-owner partial coverage and sparse winners across pages', async () => {
  const { autoIndices } = await import('../js/analysis/auto-structure-wasm.js');
  const { SymbolIndex } = await import('../js/symbols.js');
  const { ProgramIndex } = await import('../js/program.js');
  const base = 0xff00000000000000n, words = 262161;
  const second = base + BigInt(words * 4);
  const funcs = BigUint64Array.from({ length: 8200 }, (_, i) => i ? second + BigInt((i - 1) * 16) : base);
  const region = { vmAddr: base, size: funcs.at(-1) + 16n - base, exec: true };
  const ends = new BigUint64Array(funcs.length);
  ends[0] = second;
  ends[1] = second + 15n;
  const sym = new SymbolIndex({ funcs, funcEnds: ends, regions: [region] });
  const scan = (vmAddr, kinds, kindsCovered = kinds.length) => ({ vmAddr, kinds, words: kinds.length, kindsCovered });
  const callTo = BigUint64Array.from({ length: 24 }, (_, i) => funcs[[0, 1, 2, 8199][i % 4]]);
  const raw = new ProgramIndex({ callTo, callFrom: new BigUint64Array(callTo.length), kindRegions: [
    scan(base, Uint8Array.from({ length: words }, (_, i) => i % 28)),
    scan(second, Uint8Array.of(6, 7, 14, 15), 2),
    scan(second, Uint8Array.of(14, 15, 14, 15)),
    scan(funcs[3], new Uint8Array(4 * (funcs.length - 3)).fill(11)),
  ] }, sym, region);
  const expected = notableFunctions(raw, sym, region);
  const { program, symbols } = autoIndices(raw, sym);
  const before = getWasmCallCount('auto.summary.21'), scalar = getWasmCallCount('auto_structure.33');
  const result = autoNotable(program, symbols, region);
  assert.deepEqual(result, expected);
  assert.ok(result.some(r => r.addr === funcs[8199]));
  assert.equal(result.find(r => r.addr === base).stats.total, words);
  assert.equal(result.find(r => r.addr === second).stats.covered, false);
  assert.equal(result.some(r => r.addr === funcs[2]), false);
  assert.equal(getWasmCallCount('auto.summary.21') - before, 2);
  assert.equal(getWasmCallCount('auto_structure.33'), scalar);
  assert.throws(() => summaryBatch(21, new Uint32Array(778), 1), { code: 'AUTO_WASM_REQUIRED' });

  const seen = [];
  program.callCountOf = addr => { seen.push(addr); return 6; };
  const small = { vmAddr: second, size: 48n };
  const custom = autoNotable(program, symbols, small);
  assert.deepEqual(seen, [second, funcs[3]]);
  assert.equal(custom[0].called, 6);
});

test('REG-REF-BLOCK: native string groups keep unknown slots, duplicate sites, high keys and provider order',async()=>{
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {SymbolIndex}=await import('../js/symbols.js');
  const max=0xffffffffffffffffn,base=0x8000000000000000n;
  const funcs=BigUint64Array.from({length:4100},(_,i)=>base+BigInt(16*i));
  const symbols=new SymbolIndex({funcs});
  const sites=[1n,1n,funcs[0],funcs[0]+1n,...funcs.slice(1,21)];
  const refFrom=BigUint64Array.from([...sites,funcs[2],funcs[0]+2n]);
  const refTo=BigUint64Array.from([...sites.map(()=>max),0n,0n]);
  const source=new ProgramIndex({refFrom,refTo,refKind:new Uint8Array(refFrom.length)},symbols);
  const {program}=autoIndices(source,symbols);
  const strings=[{addr:max,text:'first'},{addr:0n,text:'second'},{addr:max,text:'third'},{addr:2n,text:'missing'}];
  const before=getWasmCallCount('auto_structure.42');
  const actual=autoStringsByFunction(program,strings);
  assert.deepEqual(actual,autoStringsByFunction(source,strings));
  assert.equal(actual.size,15);
  assert.deepEqual(actual.get(base),['first','second','third']);
  assert.equal(getWasmCallCount('auto_structure.42')-before,1);
  // REG-REF-PAGES. Crossing a summary page must not resend the full reference index.
  const pages=[strings[1],...Array(4095).fill(strings[3]),strings[2]];
  const uploads=getWasmCallCount('auto_structure.41');
  assert.deepEqual(autoStringsByFunction(program,pages).get(base),['second','third']);
  assert.equal(getWasmCallCount('auto_structure.41')-uploads,1);
  const dense=Array(4097).fill(strings[0]);
  const groups=getWasmCallCount('auto_structure.42');
  assert.deepEqual(autoStringsByFunction(program,dense).get(base),
    Array(16).fill('first'));
  assert.equal(getWasmCallCount('auto_structure.42')-groups,4);
  const seen=[];
  program.functionsReferencing=(addr)=>{seen.push(addr);return [{addr:0n}];};
  assert.deepEqual(autoStringsByFunction(program,strings).get(0n),strings.map(s=>s.text));
  assert.deepEqual(seen,strings.map(s=>s.addr));
});

test('REG-INPUT-BULK: contiguous automatic file reads use bounded pages and preserve caller ownership',async()=>{
  const {buildWasmAnalysisInputs}=await import('../js/analysis/wasm-input-builder.js');
  const {RangeReader}=await import('../js/bytesource/range-reader.js');
  const lengths=[];
  class FileProbe extends Blob {
    slice(start,end) { lengths.push(end-start);return super.slice(start,end); }
  }
  const bytes=new Uint8Array(3*1024*1024+5);
  bytes[0]=21; bytes[1024*1024]=45; bytes[bytes.length-1]=18;
  const file=new FileProbe([bytes]);
  const regions=[{section:'__text',segment:'__TEXT',exec:true,fileOffset:0,vmAddr:0n,size:bytes.length}];
  const app={backend:{file},store:{get:key=>key==='regions'?regions:null}};
  const projection=await buildWasmAnalysisInputs(app,{autoWasm:true});
  assert.deepEqual(projection.codeBytes,bytes);
  assert.deepEqual(lengths,[1048576,1048576,1048576,5]);
  const reader=RangeReader.fromBlob(file,{pageSize:262144});
  lengths.length=0;
  await buildWasmAnalysisInputs(app,{autoWasm:true,reader});
  assert.equal(lengths.length,13);
  assert.equal((await reader.read(0,1))[0],21);
  assert.equal(lengths.length,13);
  reader.clear();
});

test('REG-MAP-STREAM interleaved method requests keep sparse votes and bounded call totals across pages',async()=>{
  const {SymbolIndex}=await import('../js/symbols.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const funcs=BigUint64Array.of(64n,80n,96n);
  const symbols=new SymbolIndex({funcs,funcEnds:BigUint64Array.of(80n,96n,0n)});
  const program=new ProgramIndex({callFrom:BigUint64Array.of(64n,68n,72n),callTo:BigUint64Array.of(80n,80n,96n),
    refFrom:BigUint64Array.of(80n),refTo:BigUint64Array.of(512n)},symbols,{vmAddr:64n,size:48n});
  const classes=new Map(Array.from({length:257},(_,i)=>{
    const name='BattleUnit'+i;
    return [name,{name,methods:i%2 ? [] : [{addr:80n,sel:'units'}],
      classMethods:[{addr:96n,sel:'shared'}],ivars:[]}];
  }));
  const opts={fields:{classes,classCount:classes.size},strings:[{addr:512n,text:'VerifyPayment'}]};
  const expected=buildAppMap({...opts,program,symbols});
  const before=getWasmCallCount('auto.summary.22');
  const actual=autoMap({...opts,...autoIndices(program,symbols)});
  assert.deepEqual(actual,expected);
  assert.ok(getWasmCallCount('auto.summary.22')>before);
  assert.throws(()=>summaryBatch(22,new Uint32Array(300),1,1,1),{code:'AUTO_WASM_REQUIRED'});
  const continuation=new Uint32Array(300+72+6+9);
  continuation.set([1,0,15,0,1,0],372);
  continuation[continuation.length-1]=1;
  assert.throws(()=>summaryBatch(22,continuation,1,1,1),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-INDEX-COLD a sparse class query leaves the full call histogram unallocated',async()=>{
  const {SymbolIndex}=await import('../js/symbols.js');
  const {ProgramIndex}=await import('../js/program.js');
  const {autoIndices}=await import('../js/analysis/auto-structure-wasm.js');
  const symbols=new SymbolIndex({funcs:BigUint64Array.of(64n),funcEnds:BigUint64Array.of(72n)});
  const addresses=BigUint64Array.from({length:32768},(_,i)=>64n+BigInt(i));
  const source=new ProgramIndex({callFrom:addresses,callTo:addresses},symbols,{vmAddr:64n,size:65536n});
  const classes=new Map([['Unit',{name:'Unit',methods:[{addr:64n,sel:'unit'}],classMethods:[],ivars:[]}]]);
  const opts={fields:{classes,classCount:1},strings:[]};
  const expected=buildAppMap({...opts,program:source,symbols});
  const indexed=autoIndices(source,symbols);
  assert.deepEqual(autoMap({...opts,...indexed}),expected);
  assert.equal(indexed.program._callToOrder()[Symbol.for('hex.autoIndex')].counts,undefined);
  const empty=autoIndices(source,symbols);
  classes.get('Unit').methods=[];
  const order=empty.program._byCallTo;
  autoMap({...opts,...empty});
  assert.equal(empty.program._byCallTo,order);
});

test('REG-FEATURE-SOURCES: metadata is separate and the display cap does not truncate totals', async () => {
  const { classifyFeaturesAndEngineAsync } = await import('../js/features.js');
  const { createFeatureScanner } = await import('../js/analysis/auto-summary-wasm.js');
  const strings = Array.from({ length: 203 }, (_, i) => ({ text: 'gacha_draw', addr: BigInt(i) }));
  strings.push({ text: 'GADRewardedAd', addr: 301n }, { text: 'GADPresentation', addr: 302n },
    { text: 'login_bonus', addr: 303n, region: { section: '__objc_classname' } },
    { text: 'reward', addr: 304n, region: { section: '__objc_methname' } },
    { text: 'ガチャ 報酬', addr: 305n });
  const manual = await classifyFeaturesAndEngineAsync(strings, { chunkSize: 100 });
  const gacha = manual.features.find(f => f.id === 'gacha');
  assert.equal(gacha.matched, 204);
  assert.equal(gacha.items.length, 200);
  assert.equal(gacha.items[0].addr, 305n, 'late strongest hit must survive');
  assert.equal(manual.count, 206);
  assert.equal(manual.count + manual.metadataCount, strings.length);
  assert.equal(manual.classified + manual.overlaps, manual.features.reduce((sum, f) => sum + f.matched, 0));
  assert.ok(manual.classified >= 204 && manual.classified <= 206);
  assert.deepEqual(manual.metadata.map(f => f.items[0].addr), [303n, 304n]);
  assert.equal(manual.features.some(f => f.id === 'login'), false);
  const wasm = await classifyFeaturesAndEngineAsync(strings, { chunkSize: 100, scanner: createFeatureScanner() });
  for (const perFeature of [0, 1]) {
    const capped = await classifyFeaturesAndEngineAsync(strings, { perFeature, scanner: createFeatureScanner() });
    assert.deepEqual(capped, await classifyFeaturesAndEngineAsync(strings, { perFeature }));
  }
  assert.deepEqual(wasm, manual);
});

test('the selector-name category requires a real method name, not section membership or spelling', async () => {
  const {classifyFeaturesAndEngineAsync} = await import('../js/features.js');
  const strings=['demoValue','DEMO_CONSTANT','UpperCase'].map((text,i)=>({text,addr:BigInt(i+8),section:'__objc_methname'}));
  const opts = {methodNames:new Set(['demoValue','UpperCase'])};
  const result = await classifyFeaturesAndEngineAsync(strings,opts);
  assert.deepEqual(result.metadata.find(m=>m.id==='__objc_methname').items.map(s=>s.text),['demoValue','UpperCase']);
  assert.deepEqual(result.metadata.find(m=>m.id==='__objc_methname_unverified').items.map(s=>s.text),['DEMO_CONSTANT']);
  const without = await classifyFeaturesAndEngineAsync(strings);
  assert.equal(without.metadata.some(m=>m.id==='__objc_methname'),false);
  assert.equal(without.metadata.find(m=>m.id==='__objc_methname_unverified').matched,3);
});
