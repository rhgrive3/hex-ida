import test from 'node:test';
import assert from 'node:assert/strict';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { cleanupReexecutableLines } from '../js/decompiler/ida-reexecutable.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { decompile } from '../js/decompile.js';

test('REG-IDA-MASK-BATCH: local literal tables, comment boundaries and owned results',async()=>{
  const {maskLinesWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const texts=['', 'puts("日本語"); // 注釈', "c = '/';", 'f(__hexlit0__, "x");', '/* comment */ return y;'];
  const result=maskLinesWasm(texts,{});
  assert.deepEqual(result,[
    {code:'',lits:[],cmt:''},
    {code:'puts(__hexlit0__);',lits:['"日本語"'],cmt:'// 注釈'},
    {code:'c = __hexlit0__;',lits:["'/'"],cmt:''},
    {code:'f(__hexlit0__, __hexlit1__);',lits:['__hexlit0__','"x"'],cmt:''},
    {code:'__hexlit0__ return y;',lits:['/* comment */'],cmt:''},
  ]);
  assert.equal(maskLinesWasm(['\ud800'],{}),null);
  assert.equal(maskLinesWasm(['bad\0line'],{}),null);
  assert.equal(maskLinesWasm(texts,{_engine:'js'}),null);
  const before=getWasmCallCount('ida_mask_lines');
  const lines=['int f(int n) {','    puts("あ");','    return n;', '}'].map((text,i)=>({text,addresses:[0x1000+i*4]}));
  // PR 10170's native core tags the signature and brace differently from
  // explicit JS mode. Preserve the complete native source mapping.
  const expected={applied:true,lines:[
    {text:'int f(int n)',addresses:[4096],kind:'sig',indent:0},
    {text:'{',addresses:[4096],kind:'stmt',indent:0},
    {text:'puts("あ");',addresses:[4100],kind:'stmt',indent:1},
    {text:'return n;',addresses:[4104],kind:'stmt',indent:1},
    {text:'}',addresses:[4108],kind:'stmt',indent:0},
  ]};
  assert.deepEqual(idaStyleLines(lines),expected);
  assert.equal(getWasmCallCount('ida_mask_lines'),before+2);
  assert.equal(result[1].lits[0],'"日本語"');
});

test('REG-IDA-REFERENCE-BATCH: cascades, cycles, quoted names, commented uses and nonrecursive defines',()=>{
  const lines=[
    '#define global_A 1','#define global_B global_A','#define global_C 0',
    'static inline int __hex_leaf(void) { return 1; }',
    'static inline int __hex_unused(void) { return __hex_leaf(); }',
    'static inline int __hex_a(void) { return __hex_b(); }',
    'static inline int __hex_b(void) { return __hex_a(); }',
    'static inline int __hex_live(void) { return 9; }',
    'int f(void) {','    puts("__hex_live"); /* __hex_unused', '     __hex_leaf */ return 0;', '}',
  ];
  const before=getWasmCallCount('ida_references');
  const oracle=cleanupReexecutableLines(lines,{_engine:'js'});
  assert.equal(getWasmCallCount('ida_references'),before);
  const actual=cleanupReexecutableLines(lines);
  assert.deepEqual(actual,oracle);
  assert.equal(getWasmCallCount('ida_references'),before+2);
  assert.deepEqual(actual,[lines[0],...lines.slice(5)]);
});

test('automatic ARM64 pseudo-C actually runs the batch and the native style core',()=>{
  const before=getWasmCallCount('ida_mask_lines'), core=getWasmCallCount('ida_style_full');
  const instructions=[0x11000400,0xd65f03c0].map((word,i)=>({word,address:0x1000n+4n*BigInt(i),row:i}));
  const result=decompile({architecture:'arm64',instructions},{name:'increment',addr:0x1000n,autoWasm:true});
  const strict={_engine:'js',autoWasm:true};
  assert.throws(()=>decompile({architecture:'arm64',instructions},strict),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>idaStyleLines(['int f(void) {','return 1;','}'],strict),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>cleanupReexecutableLines(['#define global_A 1'],strict),{code:'AUTO_WASM_REQUIRED'});
  assert.equal(result.engine,'wasm');
  assert.match(result.pseudocode,/return/);
  assert.ok(getWasmCallCount('ida_mask_lines')>before);
  assert.ok(getWasmCallCount('ida_style_full')>core);
  assert.ok(result.sourceMap.length>0);
});

test('REG-WASM-OPTIONAL-STYLE: a guarded vector bitcast keeps native C and its full entry mapping',()=>{
  const words=[
    0xd10103ff,0xa9024ff4,0xa9037bfd,0x9100c3fd,0xaa0003f3,0x3dc007a0,
    0xf94013a8,0xa900fc1f,0xf0019ee9,0x91164129,0xf8018409,0xf9000be8,
    0x3d8003e0,0x9400001b,0xaa1303e0,0xa9437bfd,0xa9424ff4,0x910103ff,
    0xd65f03c0,0xaa0003f4,0xaa1303e0,0x94986ac2,0xaa1403e0,0x9498692e,
  ];
  const addr=0x100007fa8n;
  const model={architecture:'arm64',instructions:words.map((word,row)=>({word,row,address:addr+4n*BigInt(row)}))};
  const opts={name:'sub_100007fa8',addr,autoWasm:true};
  const raw=decompile(model,{...opts,preserveRegisterLevel:true});
  const actual=decompile(model,opts);
  assert.equal(actual.engine,'wasm');
  assert.match(raw.pseudocode,/union \{ unsigned __int128 from;/);
  assert.equal(actual.pseudocode,raw.pseudocode);
  assert.deepEqual(actual.sourceMap,raw.sourceMap);
  assert.deepEqual(actual.lines,raw.lines);
  assert.ok(actual.warnings.includes('wasm-style-skipped:guarded-scope'));
  assert.throws(()=>decompile(model,{...opts,_engine:'js'}),{code:'AUTO_WASM_REQUIRED'});
});
