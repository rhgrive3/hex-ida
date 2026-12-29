import assert from 'node:assert/strict';
import test from 'node:test';
import { foldAutoShapes, autoShapeIndex } from '../js/analysis/auto-shapes-wasm.js';
import { foldShapes, byGoal, evidenceFor } from '../js/shapes.js';

test('object identity, transfers, clamps, duplicate sites, opposite roles and truncated scans', () => {
  let seed = 4567;
  const random = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
  for (const count of [0,1,9,250,1200,8500]) {
    const rows = f => Array.from({length:count}, f);
    const scan = {
      count, capped:count>1000,
      addr:rows(() => (1n << 63n) + BigInt(random(343))), disp:rows(() => random(61)*4),
      size:rows(() => [2,4,8][random(3)]), flags:rows(() => random(31)), amtKind:rows(() => random(4)),
      amtDisp:rows(() => random(45)*4), span:rows(() => random(330)), amtSpan:rows(() => random(230)),
      amtSize:rows(() => [2,4,8][random(3)]),
      baseIdentity:rows(() => [undefined, 'Foo', 'Bar', 0xffffffffn][random(4)]),
      amtBaseIdentity:rows(() => [null, 'Foo', 'Bar'][random(3)]),
    };
    const expected = foldShapes(scan), actual = foldAutoShapes(scan);
    assert.deepEqual(Array.from(actual),Array.from(expected));
    const index = autoShapeIndex(actual);
    for (const id of ['attack','damage','hp','stamina','money','score','cooldown','item','level','other']) {
      assert.deepEqual(index.byGoal(id,64),byGoal(expected,id,64),id+' seeds for '+count);
      for (let offset = 0; offset < 260; offset+=4) {
        assert.deepEqual(index.evidence(offset,id),evidenceFor(expected,offset,id),id+' at '+offset+' for '+count);
      }
    }
  }
});

test('automatic shape cache retries cancelled and partial worker scans without using manual shapes', async () => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { App } = await import('../js/app.js');
  const scans = [{cancelled:true}, {count:0, capped:true}, {count:0, completeness:{complete:false}}, {count:0}];
  let calls = 0;
  const app = {
    backend: { gen:1, async valueShapes(id, progress, automatic) {
      assert.equal(automatic, true);
      return scans[calls++];
    } },
    store: { get: () => null }, codeRegion: () => ({id:1}), programRegions: () => [{id:1}],
    shapes:new Map(), ensureAutoShapes:App.prototype.ensureAutoShapes,
    ensureShapes() { assert.fail('unexpected manual scan'); },
  };
  const service = new InvestigationService(app);
  const read = () => service.collectShapes({autoWasm:true});
  assert.equal(await read(), null);
  const capped = await read();
  assert.equal(capped.complete, false);
  assert.equal(capped.incompleteReason, 'capped');
  assert.equal((await read()).complete, false);
  const [a,b] = await Promise.all([read(),read()]);
  assert.equal(a.complete, true);
  assert.equal(a,b);
  assert.equal(await read(),a);
  assert.equal(calls,4);
});

test('REG-SHAPE-TRANSPORT: capture shared identities and addresses once for both reducers', () => {
  const count = 8300;
  const rows = f => Array.from({length:count},(_,i)=>f(i));
  const scan = {
    count, addr:rows(i=>BigInt(i%7)), disp:rows(i=>4*(i%4100)), amtDisp:rows(i=>i%3),
    flags:rows(i=>i%5 ? 1 : 2), amtKind:rows(i=>i%4), size:rows(()=>4),
    baseIdentity:rows(i=>i%3 ? 1n : 'a'), amtBaseIdentity:rows(i=>i%2 ? 'b' : null),
  };
  const expected = foldShapes(scan);
  let reads = 0;
  for (const key of ['baseIdentity','amtBaseIdentity']) {
    scan[key] = new Proxy(scan[key],{get(array,k){ if (k!=='length') ++reads; return array[k]; }});
  }
  const actual = foldAutoShapes(scan);
  assert.deepEqual(Array.from(actual),Array.from(expected));
  assert.equal(reads,count*2);
  assert.throws(()=>foldAutoShapes({count:200001}),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-SHAPE-GROUPS: interleaved roles, signed offsets and full-width site identity', async () => {
  const {getWasmCallCount} = await import('../js/core/wasm-telemetry.js');
  const scan = {
    count:6, addr:[1n,2n,3n,0x100000001n,1n,4n], disp:[-4,-4,4,-4,-4,4],
    baseIdentity:['A','B','B','A','A','B'], amtBaseIdentity:['X','X','Y','X','X','Y'],
    amtDisp:[0,0,4,0,0,4], flags:[2,1,1,2,2,1], amtKind:[1,1,1,1,1,1], size:[4,4,4,4,4,4],
  };
  const before = getWasmCallCount('auto_shapes');
  const actual = foldAutoShapes(scan);
  assert.equal(getWasmCallCount('auto_shapes')-before,5);
  assert.deepEqual(Array.from(actual),Array.from(foldShapes(scan)));
  assert.deepEqual(actual.get('target:A:-4').increaseSites,[{addr:1n},{addr:0x100000001n}]);
  assert.throws(()=>foldAutoShapes({...scan,disp:[2**32]}),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-SHAPE-GROUPS: largest native grouping page fits scratch and malformed spans are rejected', async () => {
  const {getHexEngineExports} = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports({_engine:'wasm'});
  const n = 200000, size = (9*n+1)*4;
  try {
    const ptr = ex.hex_engine_scratch_alloc(size);
    assert.ok(ptr);
    const data = new Uint32Array(ex.memory.buffer,ptr,9*n+1);
    data.fill(0);
    data[n+4] = 0xffffffff;
    assert.notEqual(ex.hex_auto_shapes(ptr,size-4,4,n,0),0);
    assert.notEqual(ex.hex_auto_shapes(ptr,size,4,n,2),0);
    assert.equal(ex.hex_auto_shapes(ptr,size,4,n,0),0);
    assert.equal(data[9*n],2);
    assert.equal(data[8*n+1],n);
  } finally {
    ex.hex_engine_scratch_reset();
  }
});

test('REG-SHAPE-JOINS: same offsets across objects preserve peer and goal order', () => {
  const scan = {
    count:6, addr:[1n,2n,3n,4n,5n,6n], disp:[60,60,60,60,64,64],
    baseIdentity:['A','B','A','B','B','A'], amtBaseIdentity:['B','A','B','A','A','B'],
    amtDisp:[60,60,60,60,64,64], flags:[1,1,5,1,1,2], amtKind:[1,1,1,1,1,1],
    size:Array(6).fill(4), amtSize:Array(6).fill(4),
  };
  const expected = foldShapes(scan);
  const index = autoShapeIndex(foldAutoShapes(scan));
  for (const goal of ['hp','cooldown','money','item','attack']) {
    assert.deepEqual(index.byGoal(goal,24),byGoal(expected,goal,24));
    for (const offset of [60,64]) assert.deepEqual(index.evidence(offset,goal),evidenceFor(expected,offset,goal));
  }
});

test('REG-SHAPE-FUSED: resolve peers, repeated edges and evidence buckets in a single batch', async () => {
  const {getWasmCallCount} = await import('../js/core/wasm-telemetry.js');
  // More edges than rows exercises the overlapping move into the rating table.
  const count = 400;
  const rows = f => Array.from({length:count},(_,i)=>f(i));
  const scan = {
    count, addr:rows(i=>BigInt(i)), disp:rows(i=>32+i%20), amtDisp:rows(i=>32+Math.floor(i/20)),
    flags:rows(()=>9), amtKind:rows(()=>1), size:rows(()=>4), amtSize:rows(()=>4),
    baseIdentity:rows(()=>'A'), amtBaseIdentity:rows(()=>'B'),
  };
  const map = foldAutoShapes(scan);
  const before = getWasmCallCount('auto_shapes');
  const index = autoShapeIndex(map);
  assert.equal(getWasmCallCount('auto_shapes')-before,1);
  const expected = foldShapes(scan);
  for (const goal of ['hp','cooldown','money','item','damage']) {
    assert.deepEqual(index.byGoal(goal,24),byGoal(expected,goal,24));
    for (let i=32;i<52;++i) assert.deepEqual(index.evidence(i,goal),evidenceFor(expected,i,goal));
  }
});
