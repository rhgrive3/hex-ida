import test from 'node:test';
import assert from 'node:assert/strict';
import { materializeIrV2UnkGlobals, nameIrV2UnkGlobals, wasmDecompileArm64Function } from '../js/core/hex-engine-bridge.js';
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
  const display=getWasmCallCount("ida_display");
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
  assert.ok(getWasmCallCount("ida_display")>display);
  assert.ok(result.sourceMap.length>0);
});

test('REG-WASM-OPTIONAL-STYLE: a vector bitcast is styled in the engine and keeps its text and source lines',()=>{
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
  // REG-STYLE-INLINE-UNION: its member list was taken for local variables.
  const bitcast=/\(\(union \{ unsigned __int128 from; hex_vec128_t to; \}\)\{ \.from = \w+ \}\)\.to/;
  assert.match(raw.pseudocode,bitcast);
  assert.match(actual.pseudocode,bitcast);
  assert.notEqual(actual.pseudocode,raw.pseudocode);
  assert.ok(!actual.warnings.some(w=>w.startsWith('wasm-style-skipped:')));
  assert.ok(actual.sourceMap.length>0);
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

test('REG-IDA-NATIVE-DEFINITIONS: span discovery, guard cleanup and adjacent statements',()=>{
  const strict={autoWasm:true};
  const source={kind:'stmt',row:99,text:'int f(void) { return 7; }'};
  const input=['#ifndef __HEX_TEMP','#define __HEX_TEMP',
    'static inline int __hex_dead(void)', '{', '  /* } */ puts("{");', '  return 1;', '}', '#endif',
    'static inline int __hex_prototype(void);','#define global_FA 0',source];
  const before=getWasmCallCount('ida_references');
  const result=cleanupReexecutableLines(input,strict);
  assert.deepEqual(result,[input[8],source]);
  assert.equal(result.at(-1),source);
  assert.equal(getWasmCallCount('ida_references'),before);
  for (const rows of [
    ['static inline int __hex_dead(void) { return 0; } int kept=1;',source],
    ['/*','static inline int __hex_comment() {return 0;}','#define global_1 4','*/',source],
    ['#ifndef __HEX_TEMP','#define __HEX_TEMP','#endif',source],
    ['static inline int __hex_x(void) {', '  return 0;',source],
  ]) assert.deepEqual(cleanupReexecutableLines(rows,strict),rows);
});

test('REG-IDA-LIFT-DECISION: automatic and compatibility admission run in wasm',async()=>{
  const {liftHintWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const before=getWasmCallCount('ida_lift');
  for (const text of ['uint32_t increment(uint64_t a1)\n{\n return 1;\n}', '   uint64 x0 = a;', 'uint64_t f(int a) { // ok','void * get(void) {',
    'int f() {\r\n}', 'goto exit;', 'tmp_42;', 'int var_x;', 'phi_9']) assert.equal(liftHintWasm([text],false,{}),true,text);
  for (const text of ['  return foo();','phi_4a','xvar_x','goto;', 'void *f(void);','__hex_stack_frame'])
    assert.equal(liftHintWasm([text],false,{}),false,text);
  assert.equal(liftHintWasm([{text:'__hex_stack_frame + 2;'}],true,{}),true);
  assert.equal(liftHintWasm(['__hex_stack_frame_x'],true,{}),false);
  assert.equal(getWasmCallCount('ida_lift'),before+17);
});

test('REG-UNSHOWN-LANDING-PAD: preserve full-width addresses, fallthrough, terminal calls and coverage',async()=>{
  const {unshownEntryBlocks}=await import('../js/decompile.js');
  const {blocksWithoutDirectEntry}=await import('../js/expr.js');
  const base=0xfffffff000000000n;
  const basicBlocks=[{startRow:7,rows:[7]},{startRow:20,rows:[20,21,22]}];
  const run=(first,body,addresses=[])=>{
    const model={basicBlocks,instructions:[{row:7,address:base,...first},
      ...body.map((entry,i)=>({row:20+i,address:base+4n*BigInt(i+1),...entry}))]};
    const map=[{source:{addresses}}];
    const count=unshownEntryBlocks(model,map,{autoWasm:true});
    // REG-ARM64-RENDERER-BOUNDARY. Keep the independent JS check
    // alongside the hand-counted answers. For this two-block fixture,
    // only a call before the last hidden instruction counts.
    const hidden = model.instructions.slice(1).filter(i=>!i.data);
    const visible = hidden.findIndex(i=>addresses.includes(i.address));
    const prefix = visible < 0 ? hidden : hidden.slice(0,visible);
    const detached = blocksWithoutDirectEntry(model).includes(20);
    assert.equal(count, Number(detached && prefix.slice(0,-1).some(i=>i.isCall)));
    assert.equal(count,unshownEntryBlocks(model,map,{_engine:'js'}));
    for (const mode of [{autoWasm:true}, {engineOnly:true}]) {
      assert.throws(()=>unshownEntryBlocks(model,map,{...mode,_engine:'js'}),
        {code:'AUTO_WASM_REQUIRED',domain:'unshown_entries',operation:'hex_auto_structure'});
    }
    return count;
  };
  const before=getWasmCallCount('unshown_entries');
  const pad=[{isCall:true},{},{isCall:true}];
  assert.equal(run({isReturn:true},pad),1);
  assert.equal(run({isReturn:true},pad,[base+4n]),0);
  assert.equal(run({isReturn:true},pad,[base+8n]),0);
  assert.equal(run({isReturn:true},[{}, {}, {isCall:true}]),0);
  assert.equal(run({isBranch:true,branchTarget:base+4n},pad),0);
  assert.equal(run({isBranch:true,isConditional:true},pad),0);
  assert.equal(run({isReturn:true},[{isCall:true},{data:true}]),0);
  assert.equal(getWasmCallCount('unshown_entries'),before+7);
  assert.equal(run({isTailCall:true},pad,[base+12n]),1);
  assert.equal(run({isCall:true,isBranch:true},pad),0);
  assert.equal(run({isReturn:true},[{isCall:true},{data:true},{}]),1);
  assert.throws(() => unshownEntryBlocks({basicBlocks,instructions:new Array(210000)},[]),
    {code:'AUTO_WASM_REQUIRED',domain:'unshown_entries'});
  assert.equal(getWasmCallCount('unshown_entries'),before+10);
});

test('REG-IDA-COUNTDOWN-HINT: native layouts also report loop headers without a second pass',async()=>{
  const {cleanupBatchWasm,loopHintWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  for (const text of ['do',' do { ','\tdo{','done','do {}','// do','do { // ...','x.do']) {
    const rows=[{text,indent:1}], hints={};
    const expected=/^\s*do(?:\s*\{)?\s*$/.test(text);
    const calls=getWasmCallCount('ida_loops');
    assert.deepEqual(cleanupBatchWasm(rows,7,{},hints),rows);
    assert.equal(hints.loop,expected,text);
    assert.equal(getWasmCallCount('ida_loops'),calls);
    assert.equal(loopHintWasm(rows,{}),expected,text);
  }
});

test('REG-AUTO-USER-CONTEXT: scoped and serialized types and aliases stay in Wasm',()=>{
  const instructions=[0x11000400,0xd65f03c0].map((word,i)=>({word,address:0x1000n+4n*BigInt(i),row:i}));
  const model={architecture:'arm64',instructions};
  const opts={name:'increment',addr:0x1000n,autoWasm:true};
  for (const notes of [
    {vars:{a1:'other','4096:a1':'count'},types:{ret:'int'}},
    {vars:new Map([['0x1000:a1','count']]),types:new Map([['0x1000:ret','int']])},
  ]) {
    const value=decompile(model,{...opts,notes});
    assert.equal(value.nativeWasmUserContext,true);
    assert.match(value.pseudocode,/int increment\([^)]*count\)/);
    assert.match(value.pseudocode,/return count \+ 1/);
  }
  const value=decompile(model,{...opts,functionPrototype:{name:'increment',returnType:'int'}});
  assert.equal(value.nativeWasmUserContext,true);
  assert.match(value.pseudocode,/int increment\(/);
  const provider={varName:()=> 'custom'};
  assert.throws(()=>decompile(model,{...opts,notes:provider}),{code:'AUTO_WASM_REQUIRED'});
  assert.doesNotMatch(decompile(model,opts).pseudocode,/count|custom/);
});

test('REG-IDA-ONE-LEASE: one automatic cleanup call preserves row provenance and token boundaries',()=>{
  const before=getWasmCallCount('ida_types'),refs=getWasmCallCount('ida_references');
  const live='static inline int __hex_live(void) { return 1; }';
  const fn='static inline int ordinary(int __hex_callback(void)) { return 0; }';
  const use={kind:'stmt',text:'    return/**/__hex_live();',row:9};
  const input=[live,fn,'#define global_DEAD 0','int run(void)','{',use,'}'];
  const result=cleanupReexecutableLines(input,{autoWasm:true});
  assert.deepEqual(result,[live,fn,...input.slice(3)]);
  assert.deepEqual(cleanupReexecutableLines(input,{_engine:'js'}),result);
  assert.equal(result.at(-2),use);
  assert.equal(getWasmCallCount('ida_types'),before+1);
  assert.equal(getWasmCallCount('ida_references'),refs);
});

test('REG-IDA-NATIVE-STRUCT-ARG: verified DWARF aliases exclude captures and member access',async()=>{
  const {debugLayoutsWasm,typedefIndexWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const options=(name,regIdx=0)=>({autoWasm:true,reexecutable:true,
    functionPrototype:{name:'read',returnType:'int',params:[{name,type:'struct Node *'}]},
    functionDwarfTypes:{params:{[name]:{name,paramIndex:0,regIdx,structName:'Node',isPointer:true}}}});
  const input=['#include <stdint.h>','int read(struct Node *a1)','{',
    '    int saved = a1->a1; // keep a1','    return saved + a1->n;','}'];
  const name=options('node');
  assert.deepEqual(debugLayoutsWasm(input,name),[input[0],'int read(struct Node *node)','{',
    '    int saved = node->a1; // keep a1','    return saved + node->n;','}']);
  for (const opt of [options('saved'),options('for'),options('node',1),options('a1'),options('x); f('),
    {...name,functionPrototype:{...name.functionPrototype,name:'other'}}])
    assert.deepEqual(debugLayoutsWasm(input,opt),input);
  assert.equal(typedefIndexWasm(input,name),1);
  assert.equal(typedefIndexWasm(['#define A','if (ok)','{','}',...input],name),5);
  assert.equal(typedefIndexWasm(['#define A',' int f(void)','{'],name),0);
});

test('REG-AUTO-EMPTY-CONTEXT: empty or stale note entries do not require an overlay',()=>{
  const instructions=[0x11000400,0xd65f03c0].map((word,i)=>({word,address:0x1000n+4n*BigInt(i),row:i}));
  const model={architecture:'arm64',instructions}, opts={name:'increment',addr:0x1000n,autoWasm:true};
  const original=decompile(model,opts);
  for (const notes of [
    {comments:new Map([[opts.addr,'']])}, {comments:{4096:'  \0\r\n'}},
    {names:{4096:'bad;name'}}, {names:new Map([[-1n,'negative']])},
    {comments:{'not an address':'stale'}}, {vars:{'8192:a1':'other'}},
  ]) assert.deepEqual(decompile(model,{...opts,notes}),original);
  const changed=decompile(model,{...opts,notes:{names:{4096:'renamed'},comments:{4096:''}}});
  assert.equal(changed.nativeWasmUserContext,true);
  assert.match(changed.pseudocode,/\brenamed\(/);
});

test('REG-AUTO-MIXED-NOTES: only the real NoteStore is represented by its backing maps',async()=>{
  const {EMPTY_NOTES,NoteStore}=await import('../js/names.js');
  const instructions=[0x11000400,0xd65f03c0].map((word,i)=>({word,address:0x1000n+4n*BigInt(i),row:i}));
  const model={architecture:'arm64',instructions},opts={name:'increment',addr:0x1000n,autoWasm:true};
  const original=decompile(model,opts);
  assert.deepEqual(decompile(model,{...opts,notes:EMPTY_NOTES}),original);
  const store=new NoteStore(null);
  store.names.set('4096','knownName');
  assert.match(decompile(model,{...opts,notes:store}).pseudocode,/knownName\(/);
  for (const notes of [
    {names:{},nameOf:()=> 'renamed'},
    {vars:new Map(),varName:()=> 'renamed'},
    {comments:new Map([[0x1000n,'value']]),comment:()=> 'other'},
    Object.assign(new NoteStore(null),{typeOf:()=> 'int'}),
  ]) assert.throws(()=>decompile(model,{...opts,notes}),{code:'AUTO_WASM_REQUIRED'});
});

test('REG-10178-SCOPED-DWARF: unrelated notes cannot mask a proven name',async()=>{
  const {EMPTY_NOTES}=await import('../js/names.js');
  const instructions=[0xb9400000,0xd65f03c0].map((word,i)=>({word,address:0x1000n+4n*BigInt(i),row:i}));
  const read=notes=>decompile({architecture:'arm64',instructions},{name:'read',addr:0x1000n,autoWasm:true,notes,
    functionPrototype:{name:'read',returnType:'int',params:[{name:'node',type:'struct Node *'}]},
    functionDwarfTypes:{params:{node:{name:'node',paramIndex:0,regIdx:0,structName:'Node',isPointer:true}}}}).pseudocode;
  const original=read(undefined);
  assert.match(original,/return \*node;/);
  assert.equal(read(EMPTY_NOTES),original);
  assert.equal(read({vars:{'8192:a1':'elsewhere'}}),original);
  assert.equal(read({vars:{'4096:a2':'otherSlot'}}),original);
  assert.match(read({vars:{'4096:a1':'chosen'}}),/return \*chosen;/);
  assert.match(read({vars:{'4096:a1':'a1'}}),/return \*a1;/);
});

test('REG-10178-DWARF-MACROS: a standard macro cannot replace an argument',async()=>{
  const {debugLayoutsWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const lines=['#include <stdbool.h>','#include <stddef.h>','int read(struct Node *a1)','{','    return a1->value;','}'];
  for (const name of ['bool','true','false','NULL','nil','nullptr','class','namespace','template','_Bool']) {
    const options={autoWasm:true,reexecutable:true,
      functionPrototype:{name:'read',params:[{name,type:'Node *'}]},
      functionDwarfTypes:{params:{[name]:{name,paramIndex:0,regIdx:0,structName:'Node',isPointer:true}}}};
    assert.deepEqual(debugLayoutsWasm(lines,options),lines,name);
  }
});

test('REG-IDA-UNIT-MASK: one planning batch preserves literal braces, source rows and blank lines',()=>{
  const input=['int f(int n)', '', '{','    puts("日本語 }"); // }','    return n;', '}']
    .map((text,row)=>({text,row,addr:4096+4*row}));
  const expected={applied:true,lines:[0,2,3,4,5].map(row=>({
    ...input[row],text:input[row].text.trim(),kind:row===0?'sig':'stmt',indent:row===3||row===4?1:0,
  }))};
  for (const autoWasm of [true,false]) {
    const before=getWasmCallCount('ida_unit'), mask=getWasmCallCount('ida_mask_lines');
    assert.deepEqual(idaStyleLines(input,{autoWasm,reexecutable:true}),expected);
    assert.equal(getWasmCallCount('ida_mask_lines'),mask+1);
    assert.equal(getWasmCallCount('ida_unit'),before);
  }
  const strict={autoWasm:true,reexecutable:true};
  for (const bad of ['x\0y','\ud800','int\u00a0x;', '""'.repeat(257)]) {
    assert.throws(()=>idaStyleLines([...input,bad],strict),{code:'AUTO_WASM_REQUIRED'});
  }
  const before=getWasmCallCount('ida_mask_lines');
  assert.throws(()=>idaStyleLines(input,{...strict,_engine:'js'}),{code:'AUTO_WASM_REQUIRED'});
  assert.match(idaStyleLines(input,{reexecutable:true,_engine:'js'}).lines.map(line=>line.text).join('\n'),/return n;/);
  assert.equal(getWasmCallCount('ida_mask_lines'),before);
});

test('REG-IDA-UNIT-MASK: raw plans match the two-call planner for string and object input',async()=>{
  const {maskLinesWasm,unitPlanWasm}=await import('../js/decompiler/ida-batch-wasm.js');
  const {detectIndentUnit,lineIndent,lineText}=await import('../js/decompiler/ida-style-lines.js');
  const opts={autoWasm:true};
  const source=['static int live(int a);','extern uint32_t global_AB;','static int main(int x) {',
    '  return x;', '}', '\uFEFFint main(int x)\u00a0','\t','{','  if (x) {','    int x = 2;',
    '    puts("}"); // }','  }','\treturn live(x);','}'];
  const objects=source.map((text,row)=>({text,row,indent:row===9?2:undefined,kind:row===9?'decl':'stmt'}));
  for (const lines of [source,objects,['int f() {','  __hex_state = 1;', '\t{','  }','}']]) {
    const texts=lines.map(lineText);
    const masks=maskLinesWasm(texts.map(text=>text.trim()),opts);
    const unit=lines===objects?4:detectIndentUnit(lines);
    const records=masks.map(({code},i)=>({code,kind:lines[i].kind,blank:texts[i].trim()==='',
      indent:lineIndent(lines[i],texts[i],unit)}));
    const expected=unitPlanWasm(records,lines,opts);
    assert.ok(expected.plans.length);
    const actual=unitPlanWasm(null,lines,opts);
    assert.deepEqual(actual,expected);
    assert.equal(actual.lines[0],lines[0]);
  }
  assert.equal(unitPlanWasm(null,Array(65537).fill(''),opts),null);
  const before=getWasmCallCount('ida_mask_lines');
  const stopped=decompile({architecture:'arm64',instructions:[{word:0xd65f03c0,row:0,address:0x1000n}]},
    {...opts,shouldAbort:()=>true});
  assert.equal(stopped.aborted,true);
  assert.equal(getWasmCallCount('ida_mask_lines'),before);
});

test('REG-IDA-DISPLAY: masked braces, typed locals, source origins, legacy and loss flags',async()=>{
  const {getHexEngineExports}=await import('../js/core/hex-engine-wasm.js');
  const ex=getHexEngineExports();
  function plan(lines,delta=0,short=false) {
    const text=new TextEncoder().encode(lines.join('\n'));
    const n=lines.length+delta, prefix=12+n*8, bytes=prefix+text.length;
    const ptr=ex.hex_engine_scratch_alloc(bytes);
    try {
      const out=new Uint32Array(ex.memory.buffer,ptr,prefix/4);
      out.set([0,18,1]);
      new Uint8Array(ex.memory.buffer,ptr+prefix,text.length).set(text);
      if (ex.hex_ida_cleanup(ptr,bytes-Number(short),n,text.length,24)!==n) return null;
      return {legacy:out[0],loss:out[1],flags:lines.map((_,i)=>out[3+2*i]),trim:lines.map((_,i)=>out[4+2*i])};
    } finally {ex.hex_engine_scratch_reset();}
  }
  const source=['#include <stdint.h>','int f(void)','{','    puts("}"); /* {','    } */',
    '\u3000   uint64 x0 = a1;','    unsigned int *local_n;','    *(int *)(ptr) += 1;',
    '    /* BLR unknown */','    return 0;','}'];
  const p=plan(source);
  assert.equal(p.legacy,0);
  assert.equal(p.loss,16);
  assert.deepEqual(p.flags.map(f=>f&7),[1,2,3,5,5,1,1,5,4,5,3]);
  assert.equal(p.trim[5],4);
  assert.deepEqual(p.flags.map(f=>f>>9&3),[1,1,0,2,2,2,2,2,0,2,0]);
  assert.deepEqual(p.flags.slice(5,8).map(f=>f&384),[128,0,384]);
  const legacy=plan(['int f(void)','{','uint64 x1;','x1 = a1;','return;','}']);
  assert.equal(legacy.legacy,1);
  assert.equal(legacy.flags[3]>>11,0);
  assert.equal(legacy.flags[4]&7,3);
  assert.equal(plan(source,1),null);
  assert.equal(plan(source,-1),null);
  assert.equal(plan(source,0,true),null);
});

test('REG-IDA-DISPLAY-SOURCES: resident folded addresses stay ordered and survive a later decompile',async()=>{
  const {wasmDecompileArm64Function}=await import('../js/core/hex-engine-bridge.js');
  const {getHexEngineExports}=await import('../js/core/hex-engine-wasm.js');
  const args={baseAddr:0x100000000n,words:Uint32Array.of(0xb8615800,0xb861d802,0x0b020000,0xd65f03c0),
    funcName:'mixed_ext_idx',autoWasm:true};
  const result=wasmDecompileArm64Function(args);
  assert.equal(result?.emitterId,1);
  const ex=getHexEngineExports(), count=ex.hex_engine_decompile_get_linemap_count();
  const n=result.lines.length, bytes=16+12*n+16*count;
  assert.ok(count>0);
  const expected=Array.from({length:n},()=>new Set());
  const raw=new DataView(ex.memory.buffer,ex.hex_engine_decompile_get_linemap_ptr(),16*count);
  for(let i=0;i<count;++i)
    expected[raw.getUint32(16*i,true)-1].add(raw.getBigUint64(16*i+8,true));
  const ptr=ex.hex_engine_scratch_alloc(bytes);
  try {
    const words=new Uint32Array(ex.memory.buffer,ptr,bytes/4);
    const run=(size,length=0xffffffff)=>{
      words.set([0,0,4]);
      return ex.hex_ida_cleanup(ptr,size,n,length,24);
    };
    assert.equal(run(bytes-1),-1);
    assert.equal(run(bytes,0),-1);
    assert.equal(run(bytes),n);
    const addresses=new BigUint64Array(ex.memory.buffer,ptr+4*((4+3*n)&~1),words[2+3*n]);
    let start=0;
    for(let i=0;i<n;++i){
      const end=words[3+2*n+i], values=[...expected[i]];
      assert.deepEqual(Array.from(addresses.subarray(start,end)),values);
      if (((words[3+2*i]>>>9)&3)===2) assert.deepEqual(result.lines[i].source.addresses,values);
      start=end;
    }
  } finally {ex.hex_engine_scratch_reset();}
  const saved=structuredClone(result.sourceMap);
  assert.ok(wasmDecompileArm64Function({...args,words:Uint32Array.of(0x91000400,0xd65f03c0)}));
  assert.deepEqual(result.sourceMap,saved);
});

test('REG-IDA-DISPLAY-COMPAT: a manual request can use native op 24 without packed source support',async t=>{
  const {getHexEngineExports,resetHexEngineForTest}=await import('../js/core/hex-engine-wasm.js');
  t.after(resetHexEngineForTest);
  const {wasmDecompileArm64Function}=await import('../js/core/hex-engine-bridge.js');
  const args={words:Uint32Array.of(0xb8615800,0xb861d802,0x0b020000,0xd65f03c0),
    baseAddr:0x100000n,funcName:'mixed_ext_idx'};
  const current=wasmDecompileArm64Function(args);
  assert.ok(current?.sourceMap?.length);
  const Native=WebAssembly.Instance;
  let modern=false,retries=0;
  resetHexEngineForTest();
  try {
    WebAssembly.Instance=function(module,imports) {
      const ex=new Native(module,imports).exports;
      return {exports:{...ex,hex_ida_cleanup(...a){
        if(a[4]!==24) return ex.hex_ida_cleanup(...a);
        const words=new Uint32Array(ex.memory.buffer,a[0],3);
        if(words[2]&4) return -1;
        if(a[1]===20 && a[3]===0) {
          if (modern) return ex.hex_ida_cleanup(...a);
          words[2]=0;
          return 1;
        }
        ++retries;
        return ex.hex_ida_cleanup(...a);
      }}};
    };
    assert.ok(getHexEngineExports());
  } finally {WebAssembly.Instance=Native;}
  assert.deepEqual(wasmDecompileArm64Function(args),current);
  assert.equal(retries,1);
  const before=retries;
  assert.equal(wasmDecompileArm64Function({...args,autoWasm:true}),null);
  modern=true;
  assert.equal(wasmDecompileArm64Function(args),null);
  assert.equal(retries,before);
});

test('REG-IR-V2-UNK-BATCH: native naming groups aliases but queries each spelling once outside the lease', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const source = [
    '\uFEFF#define unk_0a (__hex_unk_seg_000a + 8)',
    '/* 😀 arrayA unk_b',
    '   unk_A */ extern unsigned char unk_A[];',
    'static __attribute__((constructor(101))) void __hex_reloc_a(void)',
    '{ if (ok) { copy(unk_b + 1); } // }',
    '  copy(unk_c); }',
    'int f(void) {',
    '  puts("日本語 \\" unk_A"); // unk_b',
    '  char ch = \'\\\'\'; /* never: unk_A */',
    '  int x = *(const unsigned int *)((uintptr_t)unk_0a);',
    '  *(volatile int * restrict *) (void *) unk_b = 1;',
    '  return x + *(int *)(unk_A)[i] + unk_f[i];',
    '}',
  ].join('\n');
  const names = (a) => ({ 10: 'arrayA', 11: 'scalar', 12: 'ctorOnly', 15: 'finalName' })[a];
  const expected = source.replace('#define unk_0a ', '#define arrayA ')
    .replace('char unk_A[]', 'char arrayA[]')
    .replace('(uintptr_t)unk_0a', '(uintptr_t)arrayA')
    .replace('(unk_A)[i] + unk_f[i]', '(arrayA)[i] + finalName[i]');
  const before = getWasmCallCount('ida_unk_globals');
  const seen = [];
  const renamed = nameIrV2UnkGlobals(source, (addr) => {
    seen.push(addr);
    const ptr = ex.hex_engine_scratch_alloc(8388608);
    if (!ptr) return null;
    new Uint8Array(ex.memory.buffer, ptr, 8192).fill(0xff);
    ex.hex_engine_scratch_reset();
    return names(addr);
  }, { autoWasm: true });
  assert.equal(renamed, expected);
  assert.match(renamed, /#define arrayA /);
  assert.match(renamed, /return x \+ \*\(int \*\)\(arrayA\)\[i\] \+ finalName\[i\]/);
  assert.ok(renamed.includes('/* never: unk_A */'));
  assert.ok(renamed.includes('(void *) unk_b = 1;'));
  assert.ok(renamed.includes('copy(unk_c);'));
  assert.deepEqual(seen, [10n, 10n, 11n, 12n, 15n]);
  assert.equal(getWasmCallCount('ida_unk_globals'), before + 2);
  const disabled = addr => { seen.push(addr); return names(addr); };
  seen.length = 0;
  assert.equal(nameIrV2UnkGlobals(source, disabled, { _engine: 'js' }), source);
  assert.throws(() => nameIrV2UnkGlobals(source, disabled, { autoWasm: true, _engine: 'js' }),
    { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
  assert.deepEqual(seen, []);
  assert.equal(getWasmCallCount('ida_unk_globals'), before + 2);
});

test('REG-IR-V2-UNK-BATCH: display uses host reserved names, name collisions include unused and scalar addresses', () => {
  const source = [
    'extern unsigned char unk_12[];',
    'int taken;',
    'return unk_1[i] + unk_2[i] + unk_3[i] + unk_4[i] + unk_5[i] + unk_6[i] + unk_7[i];',
    'return *(long*)unk_8 + unk_9[i] + unk_A[i] + unk_FFFFFFFFFFFFFFFF[i];',
    'return unk_10[i] + unk_11[i] + unk_13[i] + unk_14[i] + longer_unk_1 + unk_1g;',
  ].join('\n');
  const names = (addr) => {
    if (addr === 0x10n) throw new Error('lookup failed');
    if (addr === 0xffffffffffffffffn) return '_$s.a';
    return ({ 1:'taken', 2:'__hex_aux', 3:'size.t', 4:'sub_abc', 5:'name.5', 6:'name$5',
      7:'both', 8:'both', 9:'sub_total', 10:'unused', 17:'__builtin_foo', 18:'unused', 19:'name\0extra', 20:'_Case' })[addr];
  };
  for (const display of [true, false]) {
    const expected = source.replace('unk_9[', 'sub_total[')
      .replace('unk_FFFFFFFFFFFFFFFF[', display ? '__s_a[' : 'unk_FFFFFFFFFFFFFFFF[')
      .replace('unk_14[', display ? '_Case[' : 'unk_14[');
    const before = getWasmCallCount('ida_unk_globals');
    assert.equal(nameIrV2UnkGlobals(source, names, { display, _engine: 'js' }), source);
    assert.equal(getWasmCallCount('ida_unk_globals'), before);
    assert.equal(nameIrV2UnkGlobals(source, names, { display }), expected);
    assert.equal(nameIrV2UnkGlobals(source, names, { display, autoWasm: true }), expected);
    assert.equal(getWasmCallCount('ida_unk_globals'), before + 4);
  }
});

test('REG-IR-V2-UNK-BATCH: malformed packets, surrogate safety and cancellation between callbacks', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const ptr = ex.hex_engine_scratch_alloc(1024);
  assert.ok(ptr);
  try {
    const put = (count, size, mode, bytes = 1024) => {
      const header = new Uint32Array(ex.memory.buffer, ptr, 2);
      header.set([count, size]);
      new Uint8Array(ex.memory.buffer, ptr + 8, 6).set(new TextEncoder().encode('unk_1x'));
      return ex.hex_ida_cleanup(ptr, bytes, mode, 5, 25);
    };
    assert.equal(put(1, 1, 2), 1);
    assert.equal(put(1, 1, 2, 13), -1);
    assert.equal(put(1, 1, 2, 1025), -1);
    assert.equal(put(1, 0xffffffff, 2), -1);
    assert.equal(put(1, 1, 1), -1);
    assert.equal(put(1, 1, 4), -1);
    assert.equal(put(32769, 1, 2), -1);
  } finally { ex.hex_engine_scratch_reset(); }

  const damaged = '/* \ud800 */ return unk_1[i];';
  let calls = 0;
  const lookup = () => { ++calls; return 'mapped'; };
  assert.equal(nameIrV2UnkGlobals(damaged, lookup), damaged);
  assert.throws(() => nameIrV2UnkGlobals(damaged, lookup, { autoWasm: true }),
    { code: 'AUTO_WASM_REQUIRED' });
  assert.equal(calls, 0);
  const controller = new AbortController();
  const resolve = () => { ++calls; controller.abort(); return 'mapped'; };
  assert.throws(() => nameIrV2UnkGlobals('return unk_1[i] + unk_2[i];', resolve,
    { autoWasm: true, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('REG-IR-V2-UNK-BATCH: old engines, rejected rewrites and traps never replay a host lookup', async t => {
  const { getHexEngineExports, resetHexEngineForTest } = await import('../js/core/hex-engine-wasm.js');
  t.after(resetHexEngineForTest);
  resetHexEngineForTest();
  const Native = WebAssembly.Instance;
  const modes = [];
  let failure = 'none', trapped = false, resetAfterTrap = 0;
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports: { ...ex,
        hex_ida_cleanup(...args) {
          if (args[4] !== 25) return ex.hex_ida_cleanup(...args);
          modes.push(args[2]);
          if (failure === 'old') return -1;
          if (failure === 'none') return ex.hex_ida_cleanup(...args);
          if (args[2] === 1) {
            const count = ex.hex_ida_cleanup(...args);
            if (failure === 'duplicate') {
              const header = new Uint32Array(ex.memory.buffer, args[0], 2);
              new Uint8Array(ex.memory.buffer, args[0] + header[0], 7).set(new TextEncoder().encode('0xa\n0xa'));
              header[1] = 7;
            }
            if (failure === 'address') {
              const offset = new Uint32Array(ex.memory.buffer, args[0], 2)[0];
              // "001" parses as BigInt but is not an op 25 address.
              new Uint8Array(ex.memory.buffer, args[0] + offset, 3).set([48, 48, 49]);
            }
            return count;
          }
          if (failure === 'short' || failure === 'truncated') {
            const count = ex.hex_ida_cleanup(...args);
            const header = new Uint32Array(ex.memory.buffer, args[0], 2);
            header[1] = failure === 'short' ? 1 : header[1] - 1;
            return count;
          }
          if (failure === 'reject') return -1;
          trapped = true;
          throw new WebAssembly.RuntimeError('global naming trap');
        },
        hex_engine_scratch_reset() {
          if (trapped) ++resetAfterTrap;
          ex.hex_engine_scratch_reset();
        },
      } };
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance = Native; }
  const src = 'return unk_a[i] + unk_0A[i] + unk_a[i];';
  const expected = 'return sym1[i] + sym2[i] + sym1[i];';
  let calls = 0;
  const resolve = () => 'sym' + (++calls);
  assert.equal(nameIrV2UnkGlobals(src, resolve), expected);
  assert.equal(calls, 2);
  assert.deepEqual(modes, [1, 2]);
  calls = modes.length = 0;
  assert.equal(nameIrV2UnkGlobals(src, resolve, { display: true }), expected);
  assert.equal(calls, 2);
  assert.deepEqual(modes, [1, 3]);
  failure = 'truncated';
  // A rejected lookup can coincide with a shorter *different* address.
  const fragment = 'return unk_1[i] + unk_20';
  const alias = addr => addr === 32n ? 'unk_2' : 'arr1';
  for (const display of [false, true]) {
    failure = 'none';
    assert.equal(nameIrV2UnkGlobals(fragment, alias, { display }), 'return arr1[i] + unk_20');
    assert.equal(nameIrV2UnkGlobals(fragment, addr => addr === 32n ? 'u' : 'arr1', { display }), 'return arr1[i] + u');
    failure = 'truncated';
    assert.equal(nameIrV2UnkGlobals(fragment, alias, { display }), fragment);
    assert.throws(() => nameIrV2UnkGlobals(fragment, alias, { display, autoWasm:true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
  }
  for (const end of ['total', 'unk_b']) {
    const input = 'return unk_a[i] + ' + end;
    assert.equal(nameIrV2UnkGlobals(input, resolve, { display: true }), input);
    assert.throws(() => nameIrV2UnkGlobals(input, resolve, { autoWasm: true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
  }
  for (failure of ['old', 'address', 'duplicate', 'short', 'truncated', 'reject', 'trap']) {
    const discoveryFailed = failure === 'old' || failure === 'address' || failure === 'duplicate';
    if (failure !== 'trap') {
      calls = modes.length = 0;
      assert.equal(nameIrV2UnkGlobals(src, resolve), src);
      assert.equal(calls, discoveryFailed ? 0 : 2);
      assert.deepEqual(modes, discoveryFailed ? [1] : [1, 2]);
    }
    calls = modes.length = 0;
    assert.throws(() => nameIrV2UnkGlobals(src, resolve, { autoWasm: true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
    assert.equal(calls, discoveryFailed ? 0 : 2);
    assert.deepEqual(modes, discoveryFailed ? [1] : [1, 2]);
  }
  assert.equal(trapped, true);
  assert.equal(resetAfterTrap, 0);
});

test('REG-IR-V2-UNK-BATCH: ARM64 display propagates cancellation inside symbol lookup', () => {
  const controller = new AbortController();
  const words = Uint32Array.of(0x12000c08, 0xd503201f, 0x10080e29, 0xb8685928, 0x0b080500, 0xd65f03c0);
  assert.throws(() => wasmDecompileArm64Function({
    autoWasm: true, words, baseAddr: 0x21019cn, funcName: 'get_arr',
    globalDataDisplay: true, signal: controller.signal,
    symbolFor(addr) { if (addr === 0x220368n) controller.abort(); return 'items'; },
  }), { name: 'AbortError' });
});

test('REG-IR-V2-UNK-BATCH: an automatic resolver can reenter ARM64 decompilation without replacing the map', async () => {
  // REG-IR-V2-UNK-SYMBOL-NAME: get_arr on the linked ARM64 ELF.
  const words = Uint32Array.of(0x12000c08, 0xd503201f, 0x10080e29, 0xb8685928, 0x0b080500, 0xd65f03c0);
  const args = { autoWasm: true, words, baseAddr: 0x21019cn, funcName: 'get_arr', globalDataDisplay: true };
  const before = getWasmCallCount('ida_unk_globals');
  const plain = wasmDecompileArm64Function(args);
  assert.ok(plain?.sourceMap?.length);
  let nested;
  const named = wasmDecompileArm64Function({ ...args, symbolFor(addr) {
    if (addr !== 0x220368n) return null;
    if (getWasmCallCount('ida_unk_globals') > before) {
      nested = wasmDecompileArm64Function({ autoWasm: true, words: Uint32Array.of(0x11000400, 0xd65f03c0),
        baseAddr: 0x4000n, funcName: 'increment' });
    }
    return 'garr';
  } });
  assert.match(nested?.pseudocode, /increment\(/);
  assert.match(named.pseudocode, /\bgarr\b/);
  assert.equal(named.pseudocode, plain.pseudocode.replace(/\bunk_220368\b/g, 'garr'));
  assert.deepEqual(named.sourceMap, plain.sourceMap);
  assert.equal(getWasmCallCount('ida_unk_globals'), before + 2);
});

test('REG-IR-V2-UNK-EXTENTS: one lease preserves discovery, typed and byte offsets, dynamic uses and read order', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const source = [
    'extern unsigned char unk_2000[];',
    'extern unsigned char unk_1000[];',
    '/* あ */ ((const unsigned\u2003short volatile *)unk_1000)[0x2f];',
    '(unsigned __int128 *)unk_2000 + 5;',
    '((uint32_t*)unk_3000)[i]; unk_4000 + 4ULL;',
    '((int8_t*)unk_5000)[80]; unk_5000 + 8;',
    'unk_6000 + 7 + 8ULL * i; unk_7000[2]; unk_8000 = x;',
    'junk_9000 + 8; unk_9000z; (uint64_t *)unk_9000 + 8192;',
    '((uint16_t*)unk_A000)[1]; ((uint16_t*)unk_0a000)[i];',
  ].join('\n');
  const sections = Array.from({ length: 10 }, (_, i) => ({ address: 4096 * (i + 1), size: 256 }));
  const run = opts => {
    const calls = [];
    const result = materializeIrV2UnkGlobals(source, { ...opts, sections, readBytes(addr, len) {
      calls.push([addr, len]);
      if (calls.length === 1) {
        const ptr = ex.hex_engine_scratch_alloc(8388608);
        assert.ok(ptr);
        new Uint8Array(ex.memory.buffer, ptr, 8192).fill(0xff);
        ex.hex_engine_scratch_reset();
      }
      return new Uint8Array(len).fill(calls.length);
    } });
    return { calls, result };
  };
  const before = getWasmCallCount('ida_unk_extents');
  const disabled = run({ _engine: 'js' });
  assert.equal(getWasmCallCount('ida_unk_extents'), before);
  assert.deepEqual(disabled.calls, []);
  assert.equal(disabled.result.text, source);
  assert.ok(disabled.result.unresolvedUnkCount > 0);
  const expected = run({ autoWasm: true });
  // REG-UNK-TABLE-EXTENT: unk_2000 and unk_5000 are also used without a read,
  // so their whole section is copied instead of the typed constant prefix.
  // REG-EXTENT-DEFINITION: indexing unk_7000 and assigning unk_8000
  // are also uses. Neither provides a declaration or a typed read bound.
  assert.deepEqual(expected.calls, [
    [0x1000n, 96], [0x2000n, 256], [0x3000n, 256], [0x4000n, 256],
    [0x5000n, 256], [0x7000n, 256], [0x8000n, 256], [0xa000n, 64], [0xa000n, 256],
  ]);
  assert.equal(expected.result.unresolvedUnkCount, 2);
  assert.equal(expected.result.unresolvedRelocations, false);
  assert.equal(getWasmCallCount('ida_unk_extents'), before + 1);
});

test('REG-IR-V2-UNK-EXTENTS: typed and raw executable offsets, escaped addresses and overflowing indices', () => {
  const compare = (source, unresolved, blocked) => {
    const sections = [{ address: 0x1000, size: 512 }];
    if (blocked != null) sections.push({ address: 0x1000 + blocked, size: 1, executable: true });
    const opts = { sections, readBytes: (_, n) => new Uint8Array(n) };
    const result = materializeIrV2UnkGlobals(source, { ...opts, autoWasm: true });
    assert.equal(result.unresolvedUnkCount, unresolved, source);
    assert.equal(result.text === source, !!unresolved, source);
    assert.equal(result.addedLines > 0, !unresolved, source);
    assert.equal(result.unresolvedRelocations, false, source);
  };
  for (const off of [5, 20]) compare('(int*)unk_1000 + 5ULL;', 1, off);
  compare('((int*)unk_1000)[3];', 1, 12);
  compare('((int*)unk_1000)[3];', 0, 0);
  compare('((int*)unk_1000)[3]; /* unk_1000 */', 1, 0);
  compare('unk_1000 + 7 + ((uint64_t)(i & 1) << 3);', 1);
  compare('((uint8_t*)unk_1000)[65536];', 1);
  const limit = (1n << 1024n) - (1n << 970n);
  for (const n of [limit - 1n, limit]) {
    for (const index of [String(n), '0x' + n.toString(16)]) {
      compare('((int*)unk_1000)[' + index + '];', Number(n < limit));
    }
  }
  compare('((int*)unk_1000)[' + '9'.repeat(400) + '];', 0);
});

test('PR #10300: the WASM extent packet distinguishes code reads from address escapes', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const ptr = ex.hex_engine_scratch_alloc(2048);
  assert.ok(ptr);
  try {
    const text = '*(uint32_t *)((uint64_t)unk_1000 + 24 + 8); /* unk_1000 */ &((_OWORD *)unk_2000)[32];';
    const source = new TextEncoder().encode(text);
    new Uint8Array(ex.memory.buffer, ptr + 12, source.length).set(source);
    assert.equal(ex.hex_ida_cleanup(ptr, 2048, 3, source.length, 26), 2);
    const [rows, refs, n] = new Uint32Array(ex.memory.buffer, ptr, 3);
    const entries = new Uint32Array(ex.memory.buffer, ptr + rows, 20);
    assert.equal(entries[2] >>> 4, 36);
    assert.equal(entries[2] & 8, 0);
    assert.equal(entries[12] & 8, 8);
    assert.ok(new Uint32Array(ex.memory.buffer, ptr + refs, n).includes(512));
  } finally { ex.hex_engine_scratch_reset(); }
});

test('REG-IR-V2-UNK-EXTENTS: bounded packet, scratch exhaustion and cancellation before another read', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const ptr = ex.hex_engine_scratch_alloc(1024);
  assert.ok(ptr);
  try {
    const source = new TextEncoder().encode('unk_a + 4; unk_b; unk_a');
    const put = (size, mode = 1, length = source.length) => {
      new Uint32Array(ex.memory.buffer, ptr, 3).fill(0);
      new Uint8Array(ex.memory.buffer, ptr + 12, source.length).set(source);
      return ex.hex_ida_cleanup(ptr, size, mode, length, 26);
    };
    assert.equal(put(1024), 2);
    const [rows, refs, n] = new Uint32Array(ex.memory.buffer, ptr, 3);
    assert.deepEqual([...new Uint32Array(ex.memory.buffer, ptr + rows, 10)], [0, 5, 0, 2, 1, 1, 64, 0, 0, 1]);
    assert.equal(n, 1);
    assert.equal(new Uint32Array(ex.memory.buffer, ptr + refs, n)[0], 4);
    assert.equal(put(refs + 4), 2);
    assert.equal(put(refs + 3), -1);
    assert.equal(put(1025), -1);
    assert.equal(put(1024, 2), -1);
    assert.equal(put(1024, 1, 0xffffffff), -1);
    assert.equal(put(11), -1);
  } finally { ex.hex_engine_scratch_reset(); }
  let calls = 0;
  const controller = new AbortController();
  const opts = { autoWasm: true, sections: [{ address: 0, size: 512 }], signal: controller.signal,
    readBytes(_, n) { ++calls; controller.abort(); return new Uint8Array(n); } };
  const failure = { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_extents' };
  assert.throws(() => materializeIrV2UnkGlobals('unk_a', { ...opts, _engine: 'js' }), failure);
  const tooMany = Array.from({ length: 32769 }, (_, i) => 'unk_' + i.toString(16)).join(' ');
  assert.throws(() => materializeIrV2UnkGlobals(tooMany, opts), failure);
  assert.equal(calls, 0);
  assert.throws(() => materializeIrV2UnkGlobals('unk_a; unk_b;', opts), { name: 'AbortError' });
  assert.throws(() => materializeIrV2UnkGlobals('unk_a;', opts), { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('REG-IR-V2-UNK-EXTENTS: old or malformed exports leave interactive results unresolved, traps retire before reset', async t => {
  const { getHexEngineExports, resetHexEngineForTest } = await import('../js/core/hex-engine-wasm.js');
  t.after(resetHexEngineForTest);
  resetHexEngineForTest();
  const Native = WebAssembly.Instance;
  let failure = 'old', trapped = false, resetAfterTrap = 0, attempts = 0;
  try {
    WebAssembly.Instance = function(module, imports) {
      const ex = new Native(module, imports).exports;
      return { exports: { ...ex,
        hex_ida_cleanup(...args) {
          if (args[4] !== 26) return ex.hex_ida_cleanup(...args);
          ++attempts;
          if (failure === 'old') return -1;
          if (failure === 'bad') return 1;
          trapped = true;
          throw new WebAssembly.RuntimeError('extent scan trap');
        },
        hex_engine_scratch_reset() {
          if (trapped) ++resetAfterTrap;
          ex.hex_engine_scratch_reset();
        },
      } };
    };
    assert.ok(getHexEngineExports());
  } finally { WebAssembly.Instance = Native; }
  const source = '((int*)unk_10)[4];';
  let calls = 0;
  const opts = { sections: [{ address: 0, size: 256 }], readBytes(_, n) { ++calls; return new Uint8Array(n); } };
  const expected = {text:source, addedLines:0, unresolvedUnkCount:1, unresolvedRelocations:false};
  assert.deepEqual(materializeIrV2UnkGlobals(source, { ...opts, _engine:'js' }), expected);
  for (failure of ['old', 'bad', 'trap']) {
    if (failure !== 'trap') assert.deepEqual(materializeIrV2UnkGlobals(source, opts), expected);
    assert.equal(calls, 0);
    calls = 0;
    assert.throws(() => materializeIrV2UnkGlobals(source, { ...opts, autoWasm: true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_extents' });
    assert.equal(calls, 0);
  }
  assert.equal(attempts, 5);
  assert.equal(trapped, true);
  assert.equal(resetAfterTrap, 0);
});

test('REG-IR-V2-UNK-EXTENTS: automatic ARM64 materialization consumes one plan before host reads', () => {
  const words = Uint32Array.of(0x12000c08, 0xd503201f, 0x10080e29, 0xb8685928, 0x0b080500, 0xd65f03c0);
  const before = getWasmCallCount('ida_unk_extents'), calls = [];
  const result = wasmDecompileArm64Function({ autoWasm: true, words, baseAddr: 0x21019cn, funcName: 'get_arr',
    sections: [{ name: '.data', address: 0x220368n, size: 64 }],
    readBytes(addr, n) { calls.push([addr, n, getWasmCallCount('ida_unk_extents') - before]); return new Uint8Array(n); },
  });
  assert.deepEqual(calls, [[0x220368n, 64, 1], [0x220368n, 64, 1]]);
  assert.match(result.pseudocode, /#define unk_220368 \(__hex_unk_seg_220368 \+ 8\)/);
  assert.ok(result.sourceMap.length);
});

test('REG-IR-V2-UNK-BATCH: a UTF-8 name exceeding scratch preserves manual resolution order', () => {
  const source = 'return unk_1[i] + unk_2[i] + unk_3[i];';
  let second = '字';
  const seen = [];
  const resolve = addr => {
    seen.push(addr);
    return addr === 2n ? second : 'array' + seen.length;
  };
  assert.equal(nameIrV2UnkGlobals(source, resolve), 'return array1[i] + unk_2[i] + array3[i];');
  assert.deepEqual(seen, [1n, 2n, 3n]);
  for (second of ['字'.repeat(2800000), '!'.repeat(8400000)]) {
    seen.length = 0;
    const before = getWasmCallCount('ida_unk_globals');
    assert.equal(nameIrV2UnkGlobals(source, resolve), source);
    assert.equal(getWasmCallCount('ida_unk_globals'), before + 1);
    assert.deepEqual(seen, [1n, 2n, 3n]);
    seen.length = 0;
    assert.throws(() => nameIrV2UnkGlobals(source, resolve, { autoWasm: true }),
      { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
    assert.deepEqual(seen, [1n, 2n, 3n]);
    assert.equal(getWasmCallCount('ida_unk_globals'), before + 2);
  }
  const controller = new AbortController();
  assert.throws(() => nameIrV2UnkGlobals(source, addr => {
    if (addr === 3n) controller.abort();
    return addr === 2n ? second : 'ok';
  }, { signal: controller.signal }), { name: 'AbortError' });
});

test('REG-IR-V2-UNK-BATCH: write UTF-8 to bounded leases without a full host copy', t => {
  const small = '/* é 😀 */ return unk_1[i];';
  const tooLarge = '字'.repeat(2800000) + small;
  const encode = TextEncoder.prototype.encode;
  let copies = 0, lookups = 0;
  t.mock.method(TextEncoder.prototype, 'encode', function(input) {
    if (input === small || input === tooLarge) ++copies;
    return encode.call(this, input);
  });
  const resolve = () => { ++lookups; return 'data1'; };
  assert.equal(nameIrV2UnkGlobals(small, resolve, { autoWasm: true }), '/* é 😀 */ return data1[i];');
  assert.throws(() => nameIrV2UnkGlobals(tooLarge, resolve, { autoWasm: true }),
    { code: 'AUTO_WASM_REQUIRED', domain: 'ida_unk_globals' });
  assert.equal(lookups, 1);
  assert.equal(copies, 0);
});

test('REG-LIGHTNINGCSS-STYLE: bound optional lift work before rewrites, retain the original native C', async () => {
  const {liftHintWasm} = await import('../js/decompiler/ida-batch-wasm.js');
  const body = 'goto exit;'.padEnd(63) + '\n';
  assert.equal(liftHintWasm([body.repeat(1023)], false, {}), true);
  assert.equal(liftHintWasm([body.repeat(1024)], false, {}), 'work-budget');
});

// #10211 / #10212: grouping five declarations per row shortens the 450
// diamonds from 2707 to 2347 rows. Keep the original ungrouped stress case
// and exceed 2500 physical rows in grouped display as well.
for (const [diamonds, globalDataDisplay] of [[450, false], [450, true], [500, true]]) {
  test(`REG-LIGHTNINGCSS-STYLE: automatic WASM preserves all statements and addresses on a ${diamonds}-diamond CFG (display=${globalDataDisplay})`, () => {
    const addr = 0x4000n;
    const words = [];
    for (let i = 0; i < diamonds; ++i) words.push(0xb4000040, 0x91000421 + (i << 10));
    words.push(0xaa0103e0, 0xd65f03c0);
    const model = { architecture:'arm64', instructions:words.map((word, row) => ({ word, row, address:addr + BigInt(4 * row) })) };
    const options = { addr, name:'many_diamonds', autoWasm:true, globalDataDisplay };
    const original = decompile(model, { ...options, preserveRegisterLevel:true });
    assert.equal(original.engine, 'wasm');
    const declarations = [...original.pseudocode.matchAll(/^ +uint64_t (v\d+(?:, v\d+)*);$/gm)];
    const locals = declarations.flatMap(match => match[1].split(', '));
    assert.deepEqual(locals, Array.from({ length:diamonds }, (_, i) => 'v' + (i + 1)));
    assert.equal(declarations.length, globalDataDisplay ? diamonds / 5 : diamonds);
    assert.equal(original.pseudocode.match(/\bif *\(/g)?.length, diamonds);
    assert.ok(original.lines.length + locals.length - declarations.length > 2500);
    if (!globalDataDisplay || diamonds === 500) assert.ok(original.lines.length > 2500);
    const result = decompile(model, options);
    assert.equal(result.engine, 'wasm');
    assert.ok(result.warnings.includes('wasm-style-skipped:work-budget'));
    assert.equal(result.pseudocode, original.pseudocode);
    assert.deepEqual(result.lines, original.lines);
    assert.deepEqual(result.sourceMap, original.sourceMap);
  });
}

test('NEW-5: symbol naming preserves a spliced comment and renames only the live use', () => {
  for (const newline of ['\n', '\r\n']) {
    const comment = '// comment \\' + newline + 'static char unk_1000[1];' + newline;
    assert.equal(nameIrV2UnkGlobals(comment + 'return unk_1000[i];', () => 'tableData', {autoWasm:true}),
      comment + 'return tableData[i];');
  }
});

test('REG-EXTENT-MODES: read bounds, BSS widths and ELF guard requests stay distinct', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const ptr = ex.hex_engine_scratch_alloc(2048);
  assert.ok(ptr);
  try {
    const flags = (text, mode) => {
      const bytes = new TextEncoder().encode(text);
      const words = new Uint32Array(ex.memory.buffer, ptr, 512);
      words.fill(0);
      new Uint8Array(ex.memory.buffer, ptr + 12, bytes.length).set(bytes);
      const count = ex.hex_ida_cleanup(ptr, 2048, mode, bytes.length, 26);
      if (mode === 4) return count;
      assert.equal(count, 1);
      return words[words[0] / 4 + 2];
    };
    const body = '*(uint32_t*)((uint64_t)unk_1000 + ((uint64_t)i << 2)) = v;\nreturn (void*)(uint64_t)unk_1000;';
    assert.equal(flags(body, 5), (4 << 22) | 12);
    assert.equal(flags(body, 3), 12);
    assert.equal(flags(body, 1), (4 << 3) | 4);
    assert.equal(flags(body, 4), -1);
    assert.equal(flags(body.replace('<< 2', '<< 1'), 5) >>> 22, 0);
    assert.equal(flags('leak(unk_1000);\n' + body, 5) >>> 22, 0);
    const read = '*(uint32_t *)((uint64_t)unk_1000 + 24 + 8);';
    assert.equal(flags(read, 5), 36 << 4);
    assert.equal(flags(read, 5), flags(read, 3));
    // Mode 6 preserves the existing header and appends complete read
    // bounds even when the offset lists omit a typed pointer access.
    const range = source => {
      flags(source, 6);
      const words = new Uint32Array(ex.memory.buffer, ptr, 512);
      const at = words[1] / 4 + words[2];
      return [...words.slice(at, at + 2)];
    };
    assert.deepEqual(range(read), [32,36]);
    // NEW-1: reject anonymous layouts even without a visible member suffix.
    for (const source of [
      'return ((struct { int *p; uint64_t v[64]; } *)unk_3000)[0].v[32];',
      'return ((union { void *p; uint64_t v[64]; } *)unk_3000)[0].v[33];',
      'return (*(struct { int *p; uint64_t v[64]; } *)((uint64_t)unk_3000 + 248)).v[1];',
      'return (*(struct { int *p; uint64_t v[64]; } *)((uint8_t*)unk_3000 + 248)).v[1];',
      'return ((struct { int *p; uint64_t v[512]; } *)unk_2000)[0].v[500];',
      'return ((struct { int *p; uint64_t v[64]; } *)unk_3000)[1];',
      'return ((struct S **)unk_3000)[1]->v;',
      'return ((uint64_t*)unk_3000)[1].v;',
    ]) {
      assert.deepEqual(range(source), [0,0], source);
      assert.equal(flags(source, 5) & 8, 8, source);
    }
    assert.deepEqual(range('((const struct S * volatile restrict *)unk_3000)[2];'), [16,24]);
    // REG-EXTENT-ADDRESS: an address at 4096 can be moved back to 264.
    const slot = '((uint64_t*)unk_3000)[512]';
    for (const source of [
      ...['unsigned char *', 'const uint8_t *', 'unsigned long', 'uint8_t * const'].map(
        type => '*(uint64_t*)((' + type + ')&' + slot + ' - 3832);'),
      '*(uint64_t*)(&\\\n' + slot + ' - 479);',
      '*(uint64_t*)(&\\\n*(uint64_t*)((uint8_t*)unk_3000 + 4096) - 479);',
      '&\\\r\n (' + slot + ');', 'return\\\n &' + slot + ';',
      'return (struct S *)&' + slot + ';', 'n & &' + slot + ';',
      // NEW-2: GNU prefix keywords, array designators and C23 attributes.
      '*(uint64_t*)(__extension__ &' + slot + ' - 479);',
      '(const void *)(__extension__ &((uint64_t*)unk_2000)[3]);',
      'return *(({ uint64_t *p[] = { [0] &' + slot + ' }; p[0]; }) - 479);',
      'return *(uint64_t*)(({ [[]] &' + slot + '; }) - 479);',
      'tab[' + 'i'.repeat(64) + '] &' + slot + ';',
      'tab[a[i]] &' + slot + ';',
      ...['sizeof','_Alignof','alignof','case','else','do','__alignof','__alignof__'].map(k => k + ' &' + slot + ';'),
    ]) {
      assert.deepEqual(range(source), [0,0], source);
      assert.equal(flags(source, 6) & 8, 8, source);
    }
    for (const type of ['const void *', 'unsigned char *']) {
      const source = 'return (' + type + ')&((uint64_t *)unk_2000)[3];';
      for (const mode of [3,5,6]) assert.equal(flags(source, mode) & 8, 8, source);
    }
    for (const lhs of ['mask & ', 'tab[i] & ', 'ok && '])
      assert.deepEqual(range(lhs + slot + ';'), [4096,4104], lhs);
    // R2-1: selectors preserve lvalues across arbitrary nesting and spacing.
    for (const operand of [slot, '*(uint64_t*)((uint8_t*)unk_3000 + 4096)']) {
      for (const selector of ['_Generic(0, int: ' + operand + ')',
        '__builtin_choose_expr(1, ' + operand + ', *(uint64_t*)0)',
        '_Generic(0, int: _Generic(0, int: ' + ' '.repeat(256) + '((' + operand + '))))']) {
        const source = 'return *(uint64_t*)(&' + selector + ' - 479);';
        assert.deepEqual(range(source), [0,0], source);
        for (const mode of [3,5,6]) assert.equal(flags(source, mode) & 8, 8, source);
      }
    }
    for (const expr of ['c ? ' + slot + ' : 0', 'c ? 0 : ' + slot, 'f(0, ' + slot + ')',
        '/* _Generic */ f("__builtin_choose_expr", ' + slot + ')', 'my_Generic(0, ' + slot + ')']) {
      assert.deepEqual(range(expr), [4096,4104], expr);
      assert.equal(flags(expr, 6) & 8, 0, expr);
    }
    // R3-1: the byte-pointer fallback must lose its range too.
    for (const operand of ['__extension__ ' + slot, '(__extension__ ' + slot + ')',
        '__extension__ *(uint64_t*)((uint8_t*)unk_3000 + 4096)',
        '_Generic(0, int: __extension__ ' + slot + ')',
        '__builtin_choose_expr(1, __extension__ ' + slot + ', *(uint64_t*)0)',
        '__real__ ' + slot, '__imag__ ' + slot,
        // R4-1: non-suffixed __real / __imag preserve lvalues under GCC and Clang.
        '__real ' + slot, '(__real ' + slot + ')',
        '__real *(uint64_t*)((uint8_t*)unk_3000 + 4096)',
        '_Generic(0, int: __real ' + slot + ')', '__imag ' + slot,
        '__re\\\nal ' + slot, '({ ' + slot + '; })', '( /* c */ { 0; ' + slot + '; })']) {
      const source = 'return *(uint64_t*)(&' + operand + ' - 479);';
      assert.deepEqual(range(source), [0,0], source);
      for (const mode of [3,5,6]) assert.equal(flags(source, mode) & 8, 8, source);
    }
    for (const expr of [slot, '__builtin_bswap64(' + slot + ')', 'f(' + slot + ')', 'f_real(' + slot + ')', 'f_imag(' + slot + ')',
        '((uint64_t){' + slot + '})', '/* ({ */ ((uint64_t){' + slot + '})',
        '_Generic(0, int: f__extension__(' + slot + '))']) {
      assert.deepEqual(range('return ' + expr + ';'), [4096,4104], expr);
      assert.equal(flags(expr, 6) & 8, 0, expr);
    }
    // REG-EXTENT-DEFINITION: a printer extern is a placeholder. Neither
    // masked text nor a use in an initializer can claim the target name.
    const decl = 'extern unsigned char unk_1000[];\n';
    // NEW-3 / NEW-5: placeholder formatting and scope must not hide reads.
    for (const prefix of [decl.trimEnd() + '\r\n', decl.trimEnd() + ' \n', '\t ' + decl,
        decl.trimEnd() + ' /* c */\n', decl.trimEnd() + ' // c\n',
        '// comment \\\nstatic char unk_1000[1];\n', '// comment \\\r\nstatic char unk_1000[1];\n']) {
      const source = prefix + 'return ((uint64_t*)unk_1000)[1];';
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 0, source);
      assert.deepEqual(range(source), [8,16], source);
    }
    for (const source of ['struct S {\n  uint64_t unk_1000;\n};', 'void g(void) {\n  uint64_t unk_1000 = 0;\n}'])
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 0, source);
    assert.equal(flags('void g(void) {\n#define unk_1000 x\n}', 6) & 1, 1);
    // R2-3 / R2-4: retain declarations spanning comments and ignore macro braces.
    for (const source of [decl.trimEnd() + ' /*\ncomment */', '/* comment\n*/ ' + decl,
        '#define LBRACE \\\n  {\nstatic char unk_1000[1];',
        '#define LBRACE \\\r\n  {\r\nstatic char unk_1000[1];']) {
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 1, source);
    }
    // R3-2 / R3-4: these externs must remain definitions in every text mode.
    for (const source of ['/* open\n/* inner */ ' + decl, 'void g(void) { ' + decl.trimEnd() + ' }',
        'void g(void) { int x; extern uint8_t unk_1000[]; }', 'void g(void) {\n  extern uint8_t unk_1000[];\n}']) {
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 1, source);
    }
    // PR #10321: preserve definitions following a delimiter or a visible
    // typedef in each ABI mode. A local or a masked alias is not a global.
    for (const source of ['static int x; static unsigned char unk_1000[256];',
        'void f(void) {} static char unk_1000[1];',
        'typedef unsigned char Table; Table unk_1000[4];',
        'typedef uint8_t Item;\ntypedef Item Table;\nconst Table *unk_1000;']) {
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 1, source);
    }
    for (const source of ['void f(void) { int x; static int unk_1000; }',
        'void g(void) { typedef int n; } n * unk_1000[1];',
        '/* typedef int n; */ n * unk_1000[1];', 'n * unk_1000[1]; typedef int n;']) {
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 0, source);
    }
    // A mode 1 packet that fits ordinary code must also fit a division.
    const division = 'return unk_1 / 2;'.padEnd(128);
    flags(division.replace('/', '+'), 1);
    const tight = new Uint32Array(ex.memory.buffer, ptr, 3)[1];
    new Uint8Array(ex.memory.buffer, ptr + 12, division.length).set(new TextEncoder().encode(division));
    assert.equal(ex.hex_ida_cleanup(ptr, tight, 1, division.length, 26), 1);
    for (const prefix of ['/* unk_1000[0] */', 'puts("unk_1000 = 1");',
        '/*\nstatic char unk_1000[1];\n*/', 'puts("a\\\n#define unk_1000 x");']) {
      const source = decl + 'uint64_t f(void) { ' + prefix + ' return ((uint64_t*)unk_1000)[1]; }';
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 0, source);
      assert.deepEqual(range(source), [8,16], source);
    }
    for (const use of ['uint8_t f(void) { return unk_1000[1]; }', 'return unk_1000[1];',
        'unk_1000 = x;', 'static int v = unk_1000[0];', 'static int f(void) { return unk_1000[1]; }']) {
      const source = decl + use;
      assert.equal(flags(source, 6) & 9, 8, use);
      assert.deepEqual(range(source), [0,0], use);
    }
    for (const source of ['static unsigned char unk_1000[16] = {0};',
        '_Alignas(16) static const uint8_t unk_1000[16] = {0};',
        '#define unk_1000 (__hex_unk_seg_1000 + 8)', 'static int unk_1000 = 1;',
        'extern uint64_t unk_1000[16];', 'unsigned char unk_1000[16] = {0};']) {
      for (const mode of [1,3,5,6]) assert.equal(flags(source, mode) & 1, 1, source);
    }
    // REG-EXTENT-CAST: match the whole conversion, including its opening '('.
    assert.deepEqual(range('*(uint64_t*)(( uintptr_t )unk_1000 + 264);'), [264,272]);
    assert.deepEqual(range('*(uint64_t*)((xuint64_t)unk_1000 + 264);'), [0,0]);
    assert.deepEqual(range('*(uint64_t*)((uint64_t + 0)unk_1000 + 264);'), [0,0]);
    // A C octal literal cannot be used as a decimal lower bound.
    assert.deepEqual(range('((uint64_t*)unk_1000)[0100];'), [0,0]);
    assert.deepEqual(range('((uint64_t*)unk_1000)[512] + ((void**)unk_1000)[33U];'), [264,4104]);
    assert.deepEqual(range('*(uint64_t*)((uint8_t*)unk_1000 + 240 + 24);'), [264,272]);
    assert.deepEqual(range('*(uint64_t*)((uint8_t*)unk_1000 + 4096 - 3832);'), [0,0]);
    // Postfix indexing binds before dereference. This reads byte
    // 264, so the prefix at byte 4096 cannot prove separation.
    assert.deepEqual(range('*((uint64_t**)unk_1000 + 512)[-479];'), [0,0]);
    assert.deepEqual(range('*((uint64_t**)unk_1000 + 512) /* offset */ [i];'), [0,0]);
    assert.deepEqual(range('*(uint64_t*)((uint8_t*)unk_1000 + 4096)[-3832];'), [0,0]);
    assert.deepEqual(range('*(uint64_t*)(&\n ((uint64_t*)unk_1000)[512] - 479);'), [0,0]);
    assert.deepEqual(range('*((uint64_t**)unk_1000 + 512);'), [4096,4104]);
    // NEW-4: a finite byte-pointer read sets Escapes but later uses can still widen or invalidate the range.
    const byteRead = '*(uint64_t*)((uint8_t*)unk_1000 + 4096);';
    assert.deepEqual(range(byteRead + read), [32,4104]);
    assert.deepEqual(range(byteRead + ' leak(unk_1000);'), [0,0]);
    assert.deepEqual(range(read + ' leak(unk_1000);'), [0,0]);
    assert.deepEqual(range('leak(unk_1000); ' + read), [0,0]);
  } finally { ex.hex_engine_scratch_reset(); }
});

test('NEW-4: mode 6 scans long lines once even with repeated Q prefixes', async () => {
  const { getHexEngineExports } = await import('../js/core/hex-engine-wasm.js');
  const ex = getHexEngineExports();
  const size = 4 * 1024 * 1024;
  const ptr = ex.hex_engine_scratch_alloc(size);
  assert.ok(ptr);
  const qCopy = '#ifndef HEX_A64_Q_COPY\n#define HEX_A64_Q_COPY\n' +
    'static inline unsigned __int128 __hex_a64_load_q(const void* p) {\n' +
    '    unsigned __int128 v; __builtin_memcpy(&v, p, 16); return v;\n}\n' +
    'static inline void __hex_a64_store_q(void* p, unsigned __int128 v) {\n' +
    '    __builtin_memcpy(p, &v, 16);\n}\n#endif\n';
  const prefix = '__hex_a64_load_q((void*)((uint64_t)';
  try {
    const scan = (source, expectedCount, expectedRange) => {
      const bytes = new TextEncoder().encode(source);
      new Uint8Array(ex.memory.buffer, ptr + 12, bytes.length).set(bytes);
      const start = performance.now();
      const count = ex.hex_ida_cleanup(ptr, size, 6, bytes.length, 26);
      const elapsed = performance.now() - start;
      assert.equal(count, expectedCount);
      const [rows, refs, n] = new Uint32Array(ex.memory.buffer, ptr, 3);
      assert.equal(new Uint32Array(ex.memory.buffer, ptr + rows, 3)[2] & 8, expectedRange[1] ? 0 : 8);
      assert.deepEqual([...new Uint32Array(ex.memory.buffer, ptr + refs + n * 4, 2)], expectedRange);
      return elapsed;
    };
    scan(qCopy + 'return (unsigned __int128) ' + prefix + 'unk_1 + 248));', 1, [248,264]);
    // R3-1: a prefix chain beyond the lookback must not hide an address.
    scan('return &' + '__extension__ ('.repeat(2000) + '((uint64_t*)unk_1)[512]' + ')'.repeat(2000) + ';', 1, [0,0]);
    const long = qCopy + ' '.repeat(30000);
    const distinct = Array.from({length:8000}, (_, i) => prefix + 'unk_' + i.toString(16) + ';').join('');
    for (const [source, count] of [[long + 'unk_1;'.repeat(8000), 1], [')unk_1'.repeat(16000), 1],
        [long + distinct, 8000]]) {
      // Allow ample scheduling headroom over a single linear sweep of the same bytes.
      const plain = source.startsWith(')') ? 'unk_1;'.repeat(16000) : source.replace('HEX_A64_Q_COPY', 'HEX_A64_X_COPY');
      const fastest = input => Math.min(...Array.from({length:3}, () => scan(input, count, [0,0])));
      const control = fastest(plain);
      const elapsed = fastest(source);
      assert.ok(elapsed < 100 + 10 * control, 'mode 6 took ' + elapsed + ' ms vs ' + control + ' ms');
    }
  } finally { ex.hex_engine_scratch_reset(); }
});
