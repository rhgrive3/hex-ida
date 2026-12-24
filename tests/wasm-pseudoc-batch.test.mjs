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

test('REG-IDA-ALIASES: native slot spellings, object metadata and declaration order',async()=>{
  const {normalizeStackSlotAliases}=await import('../js/decompile.js');
  const rows=['long local_0a;', 'long var_00A;', 'long local_pFFFFFFFFFFFFFFF0;', 'puts("local_A"); /* local_A',
    'local_A */ local_0a += local_pFFFFFFFFFFFFFFF0; // local_A', 'return local_p10;'].map((text,row)=>({text,row}));
  const expected=normalizeStackSlotAliases(rows,{_engine:'js'});
  const before=getWasmCallCount('ida_aliases');
  assert.deepEqual(normalizeStackSlotAliases(rows,{autoWasm:true}),expected);
  assert.equal(getWasmCallCount('ida_aliases'),before+1);
  assert.throws(()=>normalizeStackSlotAliases(rows,{autoWasm:true,_engine:'js'}),{code:'AUTO_WASM_REQUIRED'});
  assert.equal(expected[3].text,'local_A */ var_00A += var_10; // local_A');
});

test('REG-IDA-TYPES: typed pointer aliases, mutable locals and quoted casts',()=>{
  const rows=['int f(int *p, const int *q)','{','    int x = a;', '    int y = x;', '    uint64 v = (uint64)(uintptr_t)p;',
    '    printf("%p", (void *)p);', '    return *(int *)(v + 8) + y;', '}'];
  const expected=cleanupReexecutableLines(rows,{_engine:'js'});
  const before=getWasmCallCount('ida_types');
  assert.deepEqual(cleanupReexecutableLines(rows,{autoWasm:true}),expected);
  assert.ok(getWasmCallCount('ida_types')>before);
});

test('REG-IDA-LAYOUTS: field conflicts, ABI preservation, scope exit and provenance',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const {inferParamStructsOnLines}=await import('../js/decompiler/ida-pointers.js');
  const lines=['void f(void *p)','{','    *(uint64_t *)p = 1;', '    *(uint64_t *)((uint8_t *)p + 8) = 2;', '}'];
  const options={_nativeLayouts:[],_outInferredTypedefs:[]};
  const before=getWasmCallCount('ida_layouts');
  const native=cleanupBatchWasm(lines,7,options);
  assert.deepEqual(native,inferParamStructsOnLines(lines,{_engine:'js'}));
  assert.equal(getWasmCallCount('ida_layouts'),before+1);
  assert.equal(options._nativeLayouts[0].paramIdx,0);
  assert.equal(options._nativeLayouts[0].hash8,'f2e2c3fd');
  assert.equal(options._nativeLayouts[0].byteSize,16);
  for (const extra of ['    p = q;', '    *(uint32_t *)p = 0;', '    *(uint32_t *)((uint8_t *)p + 6) = 0;']) {
    const bad=[...lines.slice(0,4),extra,'}'];
    assert.deepEqual(cleanupBatchWasm(bad,7,{}),bad);
  }
  const scope=['void f(void *p)','{','    void *t2, *t22;', '    if (p) {','        t2 = p;',
    '        *(uint64_t *)t2 = 1;', '        *(uint64_t *)((uint8_t *)t2 + 8) = 2;',
    '    }','    *(uint64_t *)t22 = 3;', '}'];
  assert.deepEqual(cleanupBatchWasm(scope,7,{}),scope);
});

test('REG-IDA-STACK: wide overlapping writes, SP movement and address-taken locals',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const body=['uint8_t __hex_stack_frame[128];','uint64 sp = (uintptr_t)__hex_stack_frame;',
    'uint64 local_sp_8 = 0;', '*(uint128 *)(uintptr_t)sp = q0;', 'return local_sp_8;'].map(text=>({text,stackSlot:true}));
  const out=cleanupBatchWasm(body,6,{});
  assert.equal(out.length,4);
  assert.equal(out.at(-1).text,'return *(uint64 *)((uintptr_t)sp + 8);');
  for (const text of ['sp += 16;','local_sp_8 = 1;', 'takes(&local_sp_8);']) {
    const blocked=[...body.slice(0,4),{text,stackSlot:true},body[4]];
    assert.deepEqual(cleanupBatchWasm(blocked,6,{}),blocked);
  }
});

test('REG-IDA-U32-SCALE: only matching unsigned reads within the SMT domain',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const code=(type,expr)=>['uint32_t f(void)','{',type+' x;','return '+expr+';','}'];
  for (const shift of [1,2]) {
    const rows=code('uint32_t','x + (x << '+shift+')');
    const actual=cleanupBatchWasm(rows,5,{});
    // The exact polynomial coefficients agree in Z, hence modulo 2^32.
    const coefficient=BigInt(/^return (\d+) \* x;$/.exec(actual[3])[1]);
    assert.equal(coefficient,1n+(1n<<BigInt(shift)));
  }
  for (const [type,expr] of [['int','x + (x << 1)'],['volatile uint32_t','x + (x << 1)'],
    ['uint32_t','x + (y << 1)'],['uint32_t','x + (x << 3)'],['uint32_t','x + (x << 1) * 2']]) {
    const rows=code(type,expr);
    assert.deepEqual(cleanupBatchWasm(rows,5,{}),rows);
  }
});

test('REG-IDA-DWARF: matching member widths, malformed names and local view provenance',async()=>{
  const {debugLayoutsWasm,cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const input=['int sum(void *p)','{','    return *(int32_t *)p + *(int32_t *)((uint8_t *)p + 4);','}'];
  const pt={name:'Point',kind:'struct',byteSize:8,fields:[
    {name:'x',type:'int32_t',offset:0,size:4},{name:'y',type:'int32_t',offset:4,size:4}]};
  const options={autoWasm:true,dwarfTypes:{Point:pt},functionDwarfTypes:{params:{p:{structName:'Point',paramIndex:0}}}};
  const rows=debugLayoutsWasm(input,options);
  assert.equal(rows[0],'int sum(struct Point *p)');
  assert.equal(rows[2],'    return p->x + p->y;');
  for (const invalid of [{name:'x;bad()'},{size:8},{offset:2},{type:'float'}]) {
    const field={...pt.fields[0],...invalid};
    assert.deepEqual(debugLayoutsWasm(input,{...options,dwarfTypes:{Point:{...pt,fields:[field,pt.fields[1]]}}}),input);
  }
  const facts=[];
  cleanupBatchWasm([...input.slice(0,2),'    sub_ABC(p);',...input.slice(2)],7,{_nativeLayouts:facts});
  assert.equal(facts.calleeArgs[0].calleeAddrHex,'abc');
  assert.equal(facts.calleeArgs[0].argIdx,0);
  assert.equal(facts.calleeArgs[0].hash8,facts[0].hash8);
});

test('REG-IDA-REGISTRY: combine cross-function facts and retain prior layout on conflict',async()=>{
  const {mergeLayoutsWasm,cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const {buildCanonicalInferredStruct}=await import('../js/decompiler/ida-pointers.js');
  const {decompileJsFallback}=await import('../js/decompile.js');
  const make=(offset,size=4)=>({offset,size,kind:'u'});
  const a=buildCanonicalInferredStruct([make(0),make(8)]);
  const options={autoWasm:true};
  const merged=mergeLayoutsWasm(a,{fields:[make(8),make(4)]},options);
  const expected=buildCanonicalInferredStruct([make(0),make(4),make(8)]);
  assert.equal(merged.typedefText,expected.typedefText);
  assert.equal(merged.hash8,expected.hash8);
  for (const f of [make(0,8),make(2),{...make(8),kind:'i'}]) {
    assert.equal(mergeLayoutsWasm(a,{fields:[make(4),f]},options),a);
  }
  const quoted=['int f(void *p)','{','    puts("*(int *)p");','    return *(int *)((uint8_t *)p + 4);','}'];
  assert.deepEqual(cleanupBatchWasm(quoted,7,options),quoted);
  assert.throws(()=>decompileJsFallback({},options),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-IDA-VARARGS and REG-IDA-LEXICAL-SCOPE: retain argument ABI and block comments',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const rows=['extern void logAny(int, ...);','void f(int32_t n, uint32_t v)','{',
    '    logAny(0, (size_t)n);','    printf("%d", (int)v);','}'];
  for (const op of [5,12]) {
    assert.deepEqual(cleanupBatchWasm(rows,op,{}),rows);
    const block=[...rows.slice(0,3),'    /*','    v = (uint32_t)v;','    */','}'];
    assert.deepEqual(cleanupBatchWasm(block,op,{}),block);
  }
});

test('REG-IDA-BOUNDED-LOCAL: unsigned widths, copy uses, escapes and mixed stores',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const run=lines=>cleanupBatchWasm(['int f(void)','{',...lines,'}'],5,{});
  const body=['uint64_t x;','x = 1;','return (uint32_t)x;'];
  assert.equal(run(body)[2],'uint32_t x;');
  for (const extra of ['x = 0x100000000ULL;', 'x++;', 'takes(&x);', 'logAny(0, x);', 'print(sizeof(x));']) {
    assert.equal(run([...body.slice(0,2),extra,body[2]])[2],'uint64_t x;');
  }
  for (const type of ['uint64_t','uint32_t','int64_t','int32_t','volatile uint64_t']) {
    const expression='return (x + (x << 2)) << 1;';
    assert.equal(run([type+' x;',expression])[3],type.startsWith('u')?'return 10 * x;':expression);
  }
});

test('REG-IDA-LEXICAL-SCOPE: a splice can continue a quoted alias onto another row',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const input=['int var_A;', 'char *s = "prefix\\', 'local_A";', 'return local_A;'];
  assert.deepEqual(cleanupBatchWasm(input,1,{}),input);
});

test('REG-IDA-CONST-SIGN: const int32_t retains signed comparisons in inferred views',async()=>{
  const {cleanupBatchWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const facts=[];
  const input=['int f(const void *p)','{',
    '    return *(const int32_t *)p < 0 && *(const uint32_t *)((uint8_t *)p + 4);','}'];
  const lines=cleanupBatchWasm(input,7,{_nativeLayouts:facts});
  assert.deepEqual(facts[0].fields.map(f=>f.kind),['i','u']);
  assert.ok(lines.includes('    return s_p->f0 < 0 && s_p->f4;'));
});

test('REG-IDA-UNIT: function boundaries, signed nested shadows, global types and helper recovery',async()=>{
  const {unitPlanWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const lines=['static int live(int arg);','extern uint32_t global_AB;',
    'static int main(int x)','{','    return x;','}',
    'int main(int x) {','    if (x) {','        int x = 2;','        live(x);','    }','    return live(x);','}'];
  const recs=lines.map((text,i)=>({code:text.trim(),indent:text.search(/\S/)/4,kind:i===8?'decl':'stmt'}));
  const input=lines.map((text,i)=>({text,kind:recs[i].kind,row:i}));
  const plan=unitPlanWasm(recs,input,{autoWasm:true});
  assert.deepEqual(plan.chunks,[[0,6],[6,13]]);
  assert.equal(plan.globalTypes.get('global_AB'),'uint32_t');
  assert.equal(plan.lines[2].text,'static int live(int x)');
  assert.equal(plan.lines[2].row,2);
  assert.equal(plan.lines[8].kind,'stmt');
  assert.equal(input[8].kind,'decl');
  assert.equal(plan.plans[0].guard,false);
  assert.equal(plan.plans[1].guard,true);
  assert.equal(unitPlanWasm(recs,input,{_engine:'js'}),null);
});

test('REG-IDA-DWARF-ELEMENT: SmallStruct display uses pointee width without changing executable arithmetic',async()=>{
  const {debugLayoutsWasm,unitPlanWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const input=['int f(unsigned int*p)','{','    return p == 0 ? 0xFFFFFFFF : p[1] * *p;','}'];
  const options={autoWasm:true,dwarfTypes:{SmallStruct:{byteSize:8,fields:[
    {name:'x',type:'int32_t',offset:0,size:4},{name:'y',type:'int32_t',offset:4,size:4}]}},
    functionDwarfTypes:{params:{p:{structName:'SmallStruct',paramIndex:0}}}};
  assert.equal(debugLayoutsWasm(input,options)[2],'    return p == 0 ? 0xFFFFFFFF : p->y * p->x;');
  assert.deepEqual(debugLayoutsWasm(input,{...options,reexecutable:true}),input);
  const dynamic=input.map(x=>x.replace('p[1]','p[i]'));
  assert.deepEqual(debugLayoutsWasm(dynamic,options),dynamic);
  // REG-IDA-DWARF-SHADOW: the array's second element is not p->y.
  for (const body of [['    if (c) {','        int p[2];','        return p[1];','    }'],
    ['    if (c) { int p[2]; return p[1]; }'],['    p += 2;'],['    return p[010];']]) {
    const shadow=[...input.slice(0,2),...body,...input.slice(2)];
    assert.deepEqual(debugLayoutsWasm(shadow,options),shadow);
  }
  const code='int\u00a0f(void)';
  assert.equal(unitPlanWasm([{code,indent:0}],[code],{}),null);
});
