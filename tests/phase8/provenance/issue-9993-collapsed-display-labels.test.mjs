import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
// Use invented display captions. The final test also checks the bundled formatter.
const url = new URL('../../../js/decompiler/clean-view-wasm-bridge.js?labels-only', import.meta.url);
const hooks = registerHooks({resolve(spec, ctx, next) {
  if(ctx.parentURL !== url.href) return next(spec,ctx);
  // #9993: run the production cleanup against the fixture's scratch buffer.
  if (spec === '../core/wasm-scratch.js') return next(spec, ctx);
  const stub = {
    '../core/hex-engine-bridge.js':'export const getEngineMode=()=>"wasm", recordWasmCall=()=>{}, recordFallback=()=>{};',
    '../core/hex-engine-wasm.js':'export const getHexEngineExports=o=>o.fixture, isWasmBulkMemorySupported=()=>true;',
    './ida-stages-wasm-bridge.js':'export const getWasmExports=(_, __, o)=>o.fixture;',
  }[spec];
  if(!stub) throw Error('Unexpected dependency: '+spec);
  return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(stub)};
}});
const api = await import(url).finally(()=>hooks.deregister());
function show(lines, replies, enabled=true) {
  const buffer = new ArrayBuffer(65536);
  const dv = new DataView(buffer);
  let offset=8;
  const fixture={
    memory:{buffer},
    hex_engine_scratch_reset(){ offset=8; },
    hex_engine_scratch_alloc(n){const p=offset;offset+=n;return p;},
    hex_clean_view_run(io){
      const rows = dv.getUint32(io+28,true);
      let cursor=dv.getUint32(io+16,true);
      const first=cursor;
      dv.setUint32(io+36,replies.length,true);
      replies.forEach(([id, text, mode = text == null ? 0 : 1],i)=>{
        const at=rows+16*i;
        const bytes=new TextEncoder().encode(text??'');
        dv.setInt32(at,id,true);
        dv.setUint32(at+4,cursor-first,true);
        dv.setUint32(at+8,bytes.length,true);
        dv.setUint8(at+15,mode);
        new Uint8Array(buffer,cursor,bytes.length).set(bytes); cursor+=bytes.length;
      });
      return 0;
    },
  };
  const preserved=structuredClone(lines);
  const flags=api.HEX_CV_FLAG_USES_LINE_OBJECTS | (enabled ? api.HEX_CV_FLAG_COLLAPSE_DUP_ASM : 0);
  const result = api.runCleanViewWasm(lines,flags,null,{fixture});
  assert.ok(result);
  assert.equal(offset, 8, 'clean-view releases its scratch allocations');
  assert.deepEqual(lines,preserved);
  assert.equal(result.lines.length, replies.length);
  return result.lines;
}

const apple = '__asm("semantic-v2 りんご");';
const pear = '__asm("semantic-v2 pear");';
const twice = ' /* ×2 */';
const item = (row, text=apple, indent=0) => ({
  text, indent, row, addr:'r'+row, source:{ category:'fruit', rows:[row], addresses:['r'+row] },
});

test('#9993 B238: a multiplication caption, a disabled fold or a different title does not merge origins', () => {
  for (const [before,after,enabled] of [
    ['Pear', 'Pear'+twice, true],
    ['りんご ×2', 'りんご ×2'+twice, true],
    [apple, apple+twice, false],
    [apple, pear+twice, true],
    [apple, '  '+apple+twice, true],
    [apple, apple+' /* ×1 */', true],
  ]) {
    const a=item(1,before);
    const [shown]=show([a,item(2,before),item(3,pear)], [[0,after]], enabled);
    assert.deepEqual(shown, {...a,text:after});
  }
});

test('#9993 B238: only matching labels before the next actual output may contribute', () => {
  const a=item(1);
  for (const following of [[], [[0]], [[3]]]) {
    const lines=[a,item(2,pear),item(3,'note'),item(4,apple)];
    const [shown]=show(lines, [[0,apple+twice], ...following]);
    if (!following.length) {
      assert.deepEqual(shown.source.rows,[1,4]);
      assert.deepEqual(shown.source.addresses,['r1','r4']);
    } else assert.deepEqual(shown,{...a,text:apple+twice});
  }
  const [noMatch]=show([a,item(2,pear)],[[0,apple+twice]]);
  assert.deepEqual(noMatch,{...a,text:apple+twice});
  const [sameOrigin]=show([a,item(2)],[[0,apple+twice],[0]]);
  assert.deepEqual(sameOrigin,{...a,text:apple+twice});
});

test('#9993 B238: generated headings are not boundaries; equal displayed rows keep distinct source positions', () => {
  const lines=[item(7),item(8,''),item(7,' '+apple+' ',4),item(9,apple),item(10,'Heading')];
  lines[2].addr='second';
  const [shown,heading,end]=show(lines,[[0,apple+twice],[1,'Title',2],[4]]);
  assert.equal(heading.text,'Title');
  assert.equal(end,lines[4]);
  assert.deepEqual(shown.source,{category:'fruit',rows:[7],addresses:['r7','second']});
});

test('#9993 B238: mixed indentation in a genuine group does not lose the second row or borrow from a later group', () => {
  const lines=[item(1,apple,1),item(2,apple,3),item(3,'Heading'),item(4),item(5)];
  const [first,heading,last]=show(lines,[[0,apple+twice],[2],[3,apple+twice]]);
  assert.equal(heading,lines[2]);
  assert.deepEqual(first.source.rows,[1,2]);
  assert.deepEqual(last.source.rows,[4,5]);
  assert.deepEqual(last.source.addresses,['r4','r5']);
});

test('#9993: retain the current original-position lists alongside the matched display labels', () => {
  const lines=[item(7),item(8,''),item(7,' '+apple+' ',4),item(9),item(10,'Heading'),item(11),item(12)];
  const [first,,last]=show(lines,[[0,apple+twice],[4],[5,apple+twice]]);
  assert.deepEqual(first._origIdxs,[0,2]);
  assert.deepEqual(last._origIdxs,[5,6]);
});

test('#9993: an indexed display group needs no fabricated labels to retain its original positions', () => {
  const lines=[{text:apple,_origIdx:0},{text:apple,_origIdx:1}];
  assert.deepEqual(show(lines,[[0,apple+twice]])[0],{...lines[0],text:apple+twice,_origIdxs:[0,1]});
  const nested=[{text:apple,_origIdx:5,_origIdxs:[4,5]},{text:apple,_origIdx:7,_origIdxs:[5,-1,null,6]}];
  assert.deepEqual(show(nested,[[0,apple+twice]])[0],{...nested[0],text:apple+twice,_origIdxs:[4,5,6,7]});
  assert.deepEqual(show([{text:apple},{text:apple}],[[0,apple+twice]])[0],{text:apple+twice});
});

test('#9993 B239: grouped source labels retain their original positions, not local array offsets', () => {
  const lines = [
    { ...item(11, apple, 1), _origIdx: 4, _origIdxs: [3, 4] },
    { ...item(12, ' ' + apple, 3), _origIdx: 7, _origIdxs: [4, 6] },
    { ...item(13, 'Title'), _origIdx: 11 },
    { ...item(14, apple, 1), _origIdx: 12 },
  ];
  const [shown] = show(lines, [[0, apple + twice], [2], [3]]);
  assert.deepEqual(shown._origIdxs, [3, 4, 6, 7]);
  assert.deepEqual(shown.source.rows, [11, 12]);
  assert.deepEqual(shown.source.addresses, ['r11', 'r12']);
});

test('#9993 B237/B239: bundled formatter preserves large UTF-8 captions and joins across indentation', () => {
  const bytes = readFileSync(new URL('../../../wasm/hex_engine.wasm', import.meta.url));
  const fixture = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  fixture.hex_engine_init();
  const flags = api.HEX_CV_FLAG_USES_LINE_OBJECTS | api.HEX_CV_FLAG_COLLAPSE_DUP_ASM;
  // Both results exceed the old 384 KiB ceiling. With 360k characters, a
  // blind 3x output reservation plus the input would exceed 8 MiB of scratch.
  for (const n of [140000, 360000]) {
    const title = '__asm("semantic-v2 ' + '葉'.repeat(n) + '");';
    const lines = [item(11, title, 1), item(12, title, 4), item(13, 'Title'), item(14, title, 1)];
    const result = api.runCleanViewWasm(lines, flags, null, { fixture });
    assert.ok(result);
    assert.equal(result.stats.duplicateAsmCollapsed, 1);
    assert.equal(result.lines.length, 3);
    assert.equal(result.lines[0].text, title + twice);
    assert.deepEqual(result.lines[0].source.rows, [11, 12]);
    assert.deepEqual(result.lines[0]._origIdxs, [0, 1]);
    assert.equal(result.lines[1], lines[2]);
    assert.equal(result.lines[2], lines[3]);
  }
});
