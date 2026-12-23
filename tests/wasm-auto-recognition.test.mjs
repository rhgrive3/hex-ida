import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprintFunction } from '../js/fingerprint/index.js';
import { rankApplicationFunctions } from '../js/recognition/classifier.js';
import { getFallbackCount, getWasmCallCount } from '../js/core/hex-engine-bridge.js';
import { getHexEngineExports } from '../js/core/hex-engine-wasm.js';

function ranked(mode, functions, contextFor) {
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = mode;
    return rankApplicationFunctions(functions, contextFor);
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
}

test('REG-RECOGNITION-BATCH: all default evidence combinations and exact binary64 scores', () => {
  const symbols = [
    null, 'ordinary', 'j_func', 'J_func', '___CXX_GLOBAL_VAR_INIT.3',
    'outlined', 'OUTLINED function', 'outlined_func', 'myTHUNK', 'a_thunk_', 'a:ThUnK!',
    'witness thunkExample', 'isa BLOCK_INVOKE 3', 'partial Apply', 'metadata accessor for A',
    '___stub_helper', '__stub_helper42', 'memcpy@PLT', 'objc_Foo@plt', 'objc_msgSend',
    '_SWIFT_call', 'dyld_image', '_pthread_self', 'cxa_throw', '_cxa_throw', '__cxa_', '___cxa_', '____cxa_',
    'IL2CPP_CODEGEN_', '_IL2CPP_CODEGEN_', 'il2cpp_obj', '_mono_x', 'ZNSt4', '_zst3', '__ZnSt',
    'std::vector', 'STD::foo', 'System.foo', 'mscorlib.x', 'UnityEngine.Point', 'unityengine.game',
    '$sTo', '_$sMethodTm', '$sFooTW', '$sfooTw', '_$sA\u2028To', '$s\nTa', '\ud800thunk\udc00',
    'ハンドラ', '画面:thunk', 'Kthunk', 'Ǝ:block_invoke', 'abc@plt\n',
  ];
  const inputs = [];
  for (let mask = 0; mask < 64; ++mask) {
    const fp = fingerprintFunction({
      objcClass:mask & 1 ? 'Owner' : null,
      swiftTypeDescriptor:mask & 2 ? 'App.Type' : null,
      semantic:{ writes:mask & 4 ? ['field'] : [] },
      fieldAccessShape:mask & 8 ? ['field'] : [],
      imports:mask & 1 ? ['_swift_allocate'] : [],
    });
    for (const name of symbols) inputs.push({ ...fp, name });
  }
  const contextFor = (_, index) => {
    const mask = Math.floor(index / symbols.length);
    return { calledFromApplication:!!(mask & 16), notKnownVendor:!!(mask & 32) };
  };
  const expected = ranked('js', inputs, contextFor);
  const classified = getWasmCallCount('auto_recognition');
  const sorted = getWasmCallCount('auto_rank_candidates');
  const actual = ranked('auto', inputs, contextFor);
  assert.ok(getWasmCallCount('auto_recognition') > classified);
  assert.ok(getWasmCallCount('auto_rank_candidates') > sorted);
  assert.deepEqual(actual, expected);
  for (const item of actual) assert.equal(item.function, inputs[item.index]);
});

test('REG-RECOGNITION-BATCH: preserve stable ties, custom authority and callback order across batches', () => {
  const fp = fingerprintFunction({ name:'update', objcClass:'Player', strings:['owned'] });
  const inputs = Array(16401).fill(fp);
  const shared = {};
  let calls = 0;
  const contextFor = (_, index) => {
    assert.equal(index, calls++);
    if (index === 10) return { signature:{ classification:'SDK', exact:true, confidence:0.9 } };
    if (index === 21) return { appStrings:new Set(['owned']) };
    if (index === 35) return { vendor:{ kind:'library', confidence:'high' } };
    if (index === 8192) return { owningLibrary:'Foundation' };
    shared.notKnownVendor = index % 3 === 0;
    return shared;
  };
  const expected = ranked('js', inputs, contextFor);
  assert.equal(calls, inputs.length);
  calls = 0;
  const classified = getWasmCallCount('auto_recognition');
  const actual = ranked('auto', inputs, contextFor);
  assert.equal(calls, inputs.length);
  assert.equal(getWasmCallCount('auto_recognition') - classified, 3);
  assert.deepEqual(actual, expected);
  const longName = [{ ...fp, name:'a'.repeat(524288) }];
  const before = getFallbackCount('auto_recognition:name_domain');
  assert.deepEqual(ranked('auto', longName), ranked('js', longName));
  assert.equal(getFallbackCount('auto_recognition:name_domain') - before, 1);
});

test('REG-RECOGNITION-BATCH: reject malformed spans and reserved flags', () => {
  const ex = getHexEngineExports({ _engine:'wasm' });
  try {
    const p = ex.hex_engine_scratch_alloc(24);
    assert.ok(p);
    const data = new DataView(ex.memory.buffer, p, 24);
    data.setUint32(0, 0, true);
    data.setUint32(4, 1, true);
    assert.notEqual(ex.hex_auto_recognition(p, 24, 1), 0);
    data.setUint32(4, 0, true);
    data.setUint32(0, 64, true);
    assert.notEqual(ex.hex_auto_recognition(p, 24, 1), 0);
    assert.notEqual(ex.hex_auto_recognition(p, 24, 8193), 0);
    assert.notEqual(ex.hex_auto_recognition(0, 24, 1), 0);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('automatic symbol windows and fingerprints retain UTF-16 names and reject disabled engines', async () => {
  const { buildRecognitionState } = await import('../js/app.js');
  const names = ['Thing::method_17','日本語::method_4','a::method_', 'Foo::method_9x',
    '::method_1', 'x\ny::method_2','_swift_retain',null];
  const base = 0x20000000000001n;
  const sym = {
    gen:1, functionStartsComplete:true, functionCount:names.length,
    funcs:names.map((_,i) => base+BigInt(i)*16n),
    nameAt:addr => names[Number((addr-base)/16n)],
    functionWindowBound:addr => addr === base ? null : addr+16n,
  };
  const options = { sym, knowledgeLimit:0 };
  assert.deepEqual(await buildRecognitionState({ ...options, autoWasm:true }),await buildRecognitionState(options));
  const old = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    await assert.rejects(buildRecognitionState({ ...options, autoWasm:true }),{ code:'AUTO_WASM_REQUIRED' });
  } finally {
    if (old === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = old;
  }
});

test('automatic recognition keeps a unique IMP owner and does not attribute a shared IMP', async () => {
  const { autoSymbolWindows } = await import('../js/recognition/classifier.js');
  const rows = [0,1,2,256].map((ownerCount,i) => ({
    address:BigInt(i),windowEnd:BigInt(i+8),ownerCount,name:'Wallet::method_2',objc:{class:'Wallet'},
  }));
  autoSymbolWindows(rows);
  assert.deepEqual(rows.map(r => r.objc.class),[undefined,'Wallet',undefined,undefined]);
  for (const r of rows) {
    assert.equal(r.size,8);
    assert.equal(r.swift.typeDescriptor,'Wallet');
    assert.equal('ownerCount' in r,false);
  }
});
