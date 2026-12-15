import test from 'node:test';
import assert from 'node:assert/strict';
import { demangleSymbolJsFallback as demangle, demangleSymbol } from '../../js/analysis/types/core/symbol-demangler.js';
import { deepClone, TypeTransactionManager } from '../../js/analysis/types/core/type-transaction.js';

test('159 Swift Darwin prefixes and MSVC fallback after nonzero WASM status', () => {
  for (const prefix of ['_T0', '__T0', '$e', '_$e']) assert.equal(demangle(prefix+'4Demo2go'), 'Demo.go');
  const decorated = '?Call@Api@Net@@YAXH@Z';
  assert.match(demangle(decorated), /Net::Api::Call/);
  const status = [];
  const ex = {
    memory: { buffer:new ArrayBuffer(8192) },
    hex_demangle_in_buf_ptr:()=>32, hex_demangle_in_buf_cap:()=>2048,
    hex_demangle_out_buf_ptr:()=>4096, hex_demangle_out_buf_cap:()=>2048,
    hex_demangle_out_len_ptr:()=>16, hex_demangle_symbol:()=>{status.push(7);return 7;},
  };
  assert.equal(demangleSymbol(decorated,{_wasmExports:ex}),demangle(decorated));
  assert.deepEqual(status,[7]);
  assert.equal(demangle('?bad'), null);
  assert.equal(demangle('_T01'), null);
});

test('160 Itanium nested terminator and Swift short repeats inside labels and nominal types', () => {
  assert.equal(demangle('_ZN3Foo3barEv'),'Foo::bar()');
  for (const name of ['_ZN3Foo3bar','_ZN3Foo','_ZNKE','_ZNE']) assert.equal(demangle(name), null, name);
  assert.equal(demangle('_$s4Demo1f3S2i_ySiF'),'Demo.f(S2i: Swift.Int) -> ()');
  assert.equal(demangle('_$s4Demo1fy4Demo3S2iVF'),'Demo.f(Demo.S2i) -> ()');
  assert.equal(demangle('_$s4Demo1fyS2iF'),'Demo.f(Swift.Int) -> Swift.Int');
});

test('174 deepClone preserves prototype and aliasing; failed undo/redo invalidation cannot mutate state', () => {
  class Value { value() { return this.n; } }
  const a = Object.assign(new Value(), {n: 2n}); a.self=a;
  const c = deepClone({a, b:a, empty:Object.create(null)});
  assert.notEqual(c.a,a);
  assert.equal(c.a.value(), 2n);
  assert.equal(c.a.self,c.a);
  assert.equal(c.a,c.b);
  assert.equal(Object.getPrototypeOf(c.empty), null);
  let fail = false, aborted = 0;
  const tx = new TypeTransactionManager({
    initialState:{notesDelta:{note:'old'}}, onAbortInflight(){aborted++;},
    dirtyConeIndex:{computeDirtyCone(){if(fail) throw Error('invalidated'); return {ordered:[1]};}},
  });
  tx.runAtomic({dirtySeeds:[1]},()=>tx.recordDelta('notesDelta',{key:'note', after:'new'}));
  const snapshot=()=>[tx.getState().notesDelta.note, tx.undoStack.length, tx.redoStack.length, tx.totalBytes, tx.revision, aborted];
  for (const [op,expected] of [['undo','old'],['redo','new']]) {
    const before=snapshot();
    fail=true;
    assert.throws(()=>tx[op](),/invalidated/);
    assert.deepEqual(snapshot(),before);
    fail=false;
    assert.deepEqual(tx[op]().invalidated,[1]);
    assert.equal(tx.getState().notesDelta.note,expected);
    assert.equal(aborted,before[5]+1);
  }
});
