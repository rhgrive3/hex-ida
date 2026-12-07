import assert from 'node:assert/strict';
import test from 'node:test';

import { MiniArm64Emu } from '../js/targets/architecture/arm64/mini-arm64-emu.js';
import { dispatchX86MachineEffects } from '../js/targets/architecture/x86_64/effects/index.js';
import { closeTrustedX86Partial } from '../js/targets/architecture/x86_64/effects/trusted-decoder-terminal.js';
import { createX86DecodedInstruction } from '../js/targets/architecture/x86_64/decoded-instruction.js';
import { createCapstoneX86Session } from './phase5/helpers/capstone-session.mjs';

// ARM ARM FPMulAdd: after FPProcessNaNs3, a quiet-NaN addend with an
// infinity * zero product yields the default NaN (FPCR.AH = 0), matching
// hardware and unicorn, not the addend's payload.
test('FMADD inf*0 + quiet NaN addend returns the default NaN', () => {
  // ldr d1/d2/d3 (literals), fmadd d0, d1, d2, d3, fmov x0, d0, ret
  const words = [0x5c000101, 0x5c000122, 0x5c000143, 0x1f420c20, 0x9e660000, 0xd65f03c0];
  const seg = new Uint8Array(0x38);
  const dv = new DataView(seg.buffer);
  words.forEach((w, i) => dv.setUint32(i * 4, w, true));
  dv.setBigUint64(0x20, 0x7ff0000000000000n, true); // +inf
  dv.setBigUint64(0x28, 0n, true); // +0
  dv.setBigUint64(0x30, 0x7ff8000000001234n, true); // quiet NaN with payload
  const emu = new MiniArm64Emu([{ va: 0x100000000n, bytes: seg }], [], { entryVa: 0x100000000n, maxSteps: 64 });
  emu.run();
  assert.equal(emu.gpr[0], 0x7ff8000000000000n);
});

// A 32-bit register destination is written even when the masked shift count
// is 0: the upper 32 bits are zeroed (observed on hardware for SHLD/SHRD,
// like SHL r32, 0). Flags stay unchanged.
test('SHLD/SHRD r32 with an effective count of 0 still zero-extends the destination', async () => {
  const session = await createCapstoneX86Session();
  try {
    for (const hex of ['0fa4c800', '0facc820']) {
      const bytes = Uint8Array.from(hex.match(/../g).map((h) => parseInt(h, 16)));
      const [row] = session.decode(bytes, 0x401000n);
      const { result } = dispatchX86MachineEffects({ ...row, instructionId: 'i0' });
      assert.equal(result.completeness, 'exact', hex);
      const writes = result.operations.filter((o) => o.kind === 'register-write');
      assert.equal(writes.length, 1, hex);
      assert.equal(writes[0].register.registerId, 'rax', hex);
      assert.equal(writes[0].metadata.writePolicy, 'zero-extend-32', hex);
      assert.equal(result.operations.filter((o) => o.kind === 'flag-write').length, 0, hex);
    }
    // A 16-bit destination keeps bits 63:16, so count 0 writes nothing.
    const bytes = Uint8Array.from([0x66, 0x0f, 0xa4, 0xc8, 0x00]);
    const [row] = session.decode(bytes, 0x401000n);
    const { result } = dispatchX86MachineEffects({ ...row, instructionId: 'i0' });
    assert.equal(result.completeness, 'exact');
    assert.equal(result.operations.filter((o) => o.kind === 'register-write' || o.kind === 'flag-write').length, 0);
  } finally {
    session.close();
  }
});

// The decoder is not the authority for architectural encoding validity.
// Start from real decoder metadata, then deliberately pair it with rejected
// prefix bytes so both the owner and direct terminal projection are tested.
test('EMMS/FEMMS rejected prefixes cannot become exact decoder summaries', async () => {
  const session = await createCapstoneX86Session();
  try {
    for (const [opcode, prefixes] of [[0x77, [0xf0, 0x66, 0xf2, 0xf3]], [0x0e, [0xf0]]]) {
      const [row] = session.decode(Uint8Array.of(0x0f, opcode), 0x401000n);
      const good = createX86DecodedInstruction({ ...row, instructionId: 'valid-emms:' + opcode });
      assert.ok(['exact', 'exact-with-intrinsic'].includes(dispatchX86MachineEffects(good).result.completeness));
      for (const prefix of prefixes) {
        const bad = createX86DecodedInstruction({
          ...row, instructionId: 'invalid-emms:' + opcode + ':' + prefix,
          length: 3, rawBytes: Uint8Array.of(prefix, 0x0f, opcode),
          detail: { ...row.detail, prefixes: { ...row.detail.prefixes, legacy: [prefix] } },
        });
        const { ownerId, result } = dispatchX86MachineEffects(bad);
        assert.equal(result.completeness, 'partial');
        assert.equal(result.metadata.encodingValidated, false);
        assert.strictEqual(closeTrustedX86Partial(bad, ownerId, result), result);
      }
    }
  } finally {
    session.close();
  }
});


test('AAPCS64 complex return uses two FP lanes without redundant HFA flag', async () => {
  const { classifyAAPCS64CallReturn, classifyAAPCS64FunctionReturn } = await import('../js/targets/abi/aapcs64-core.js');
  for (const [type, bits] of [['float',32], ['double',64], ['long double',128]]) {
    const prototype = { returnType:type+' _Complex', returnBits:bits*2, returnAggregate:{ bits:bits*2, bytes:bits/4, members:[{type,bits,bytes:bits/8,byteOffset:0},{type,bits,bytes:bits/8,byteOffset:bits/8}] } };
    for (const result of [classifyAAPCS64CallReturn({callPrototype:prototype}), classifyAAPCS64FunctionReturn({functionPrototype:prototype})]) {
      assert.deepEqual(result.regs, ['v0','v1']);
      assert.equal(result.elementBits, bits);
    }
    assert.equal(classifyAAPCS64CallReturn({callPrototype:{...prototype,hfa:false}}).partial,true);
  }
});


test('FEMMS explicitly invalidates physical x87/MMX data; EMMS preserves it', async () => {
  const session = await createCapstoneX86Session();
  try {
    for (const opcode of [0x0e,0x77]) {
      const [row] = session.decode(Uint8Array.of(0x0f,opcode),0x401000n);
      const {result} = dispatchX86MachineEffects({...row,instructionId:'mmx-state:'+opcode});
      const writes = result.operations.filter(o => o.kind === 'register-write').map(o=>o.register.registerId);
      assert.ok(writes.includes('fptw'));
      assert.equal(writes.includes('x87-stack'),opcode===0x0e);
      if (opcode===0x0e) {
        const op = result.operations.find(o=>o.intrinsicId==='x86.femms.clear_x87_mmx_undefined');
        assert.ok(op.effectSummary.registersWritten.includes('x87-stack'));
        assert.equal(op.effectSummary.outputs.length,1);
        assert.equal(op.undefinedResult.widthBits,640);
        assert.equal(op.undefinedResult.class,'fully');
      }
    }
  } finally { session.close(); }
});

test('precall DCE preserves a braceless body and removes long dead prefixes', async () => {
  const { eliminateDeadPreCallStores } = await import('../js/decompiler/ida-precall-dce.js');
  const rows = Array.from({ length: 4096 }, () => ({ code: 'x = 1;', indent: 0 }));
  rows.push({ code: 'if (ok)', indent: 0 }, { code: '// comment', indent: 1 },
    { code: 'x = 2;', indent: 1 });
  const cur = rows.slice();
  assert.equal(eliminateDeadPreCallStores(rows, cur, new Set(['x'])), true);
  assert.ok(rows.slice(0, 4096).every(row => row.removed));
  assert.ok(!rows.at(-1).removed);
});

test('Explorer resolves exact symbol before synthetic address independently of page', async () => {
  const { queryFunctions } = await import('../js/ui/explorer-index.js');
  let named = false;
  const app = { analysisQueries: {
    snapshot: async () => ({}),
    functions: async (_snapshot, filter, {offset, limit}) => {
      const symbols = [{address:0x6000n,name:'sub_abcde'}, ...(named ? [{address:0x7000n,name:'sub_abcd'}] : [])];
      const source = filter.text
        ? symbols.filter(row => filter.exactName ? row.name === filter.text : row.name.includes(filter.text))
        : filter.address === 0xabcdn ? [{address:0xabcdn}] : [];
      const value = source.slice(offset, offset + limit);
      return { completeness:'complete', value, page:{offset,limit,returned:value.length,total:source.length,next:offset+value.length<source.length?offset+value.length:null} };
    },
  } };
  assert.equal((await queryFunctions(app, 'sub_ABCD', {offset:0,limit:1}))[0].addr, 0xabcdn);
  let page = await queryFunctions(app, 'sub_ABCD', {offset:1,limit:1});
  assert.equal(page.length,0);
  assert.deepEqual(page.queryPage,{offset:1,limit:1,returned:0,total:1,next:null});
  named = true;
  assert.equal((await queryFunctions(app, 'sub_ABCD', {offset:0,limit:1}))[0].addr, 0x7000n);
  page = await queryFunctions(app, 'sub_ABCD', {offset:1,limit:1});
  assert.equal(page.length,0);
  assert.deepEqual(page.queryPage,{offset:1,limit:1,returned:0,total:1,next:null});
});

test('default CFG budget accepts medium linear dominance chains', async () => {
  const {createSemanticCfg, analyzeSemanticDominance}=await import('../js/semantics/cfg/index.js');
  for (const n of [2200,2800]) {
    const cfg=createSemanticCfg({functionId:'linear',entryBlockId:'b0',blocks:Array.from({length:n},(_,k)=>({
      id:'b'+k,successors:k+1<n?[{to:'b'+(k+1),kind:'fallthrough'}]:[]
    }))});
    const d=analyzeSemanticDominance(cfg);
    assert.equal(d.immediateDominators['b'+(n-1)],'b'+(n-2));
    assert.equal(d.dominators['b'+(n-1)].length,n);
  }
});

test('C11 header conditions select only proven branches and disclose unresolved conditions', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const header = [
    '#define FEATURE 1',
    '#if !defined(FEATURE)', 'int discard1(void);', '#else', 'int keep1(void);', '#endif',
    '#if 1 == 2', 'int discard2(void);', '#else', 'int keep2(void);', '#endif',
    '#define VALUE 1+2',
    '#if VALUE*3 == 7 && !MISSING', 'int keep3(void);', '#else', 'int discard3(void);', '#endif',
    '#if unsupported(1)', 'int possible1(void);', '#else', 'int possible2(void);', '#endif',
  ].join('\n');
  const parsed = parseLocalTypesHeader(header);
  assert.deepEqual(parsed.functions.map(fn => fn.name), ['keep1', 'keep2', 'keep3', 'possible1', 'possible2']);
  assert.ok(parsed.diagnostics.some(d => /Unresolved preprocessor condition/.test(d.message)));
});

test('preprocessing retains both branches when suffixless integers require unsigned semantics', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    '#if 0xffffffffffffffff > -1', 'int possible1(void);', '#else', 'int possible2(void);', '#endif',
    '#if 0xffffffffffffffff == -1', 'int possible3(void);', '#else', 'int possible4(void);', '#endif',
    '#if 0x7f > -1', 'int keep(void);', '#else', 'int discard(void);', '#endif',
    '#if (1 << 63) > 0', 'int possible5(void);', '#else', 'int possible6(void);', '#endif',
  ].join('\n'));
  assert.deepEqual(parsed.functions.map(fn => fn.name), ['possible1','possible2','possible3','possible4','keep','possible5','possible6']);
  assert.equal(parsed.diagnostics.filter(d => /Unresolved preprocessor condition/.test(d.message)).length, 3);
});

test('conditional pragma pack joins preserve common layouts and withhold divergent layouts from IR', async () => {
  const {parseLocalTypesHeader, compileParsedHeaderToIr} = await import('../js/analysis/types/core/c11-header-parser.js');
  const run = (left, right) => {
    const parsed = parseLocalTypesHeader('#if unsupported(1)\n'+left+'\n#else\n'+right+'\n#endif\nstruct Wire { char tag; int value; };\nstruct Outer { char tag; struct Wire inner; };\nstruct Ptr { struct Wire *ptr; };\n#pragma pack(1)\nstruct Reset { char tag; int value; };');
    return {parsed, ir:compileParsedHeaderToIr(parsed)};
  };
  const same = run('#pragma pack(1)', '#pragma pack(1)');
  assert.equal(same.parsed.structs.get('Wire').size, 5);
  assert.equal(same.parsed.structs.get('Wire').members[1].offset, 1);
  assert.equal(same.ir.structLayouts.find(l => l.name === 'Wire').totalSize, 5);
  const different = run('#pragma pack(1)', '#pragma pack(4)');
  assert.equal(different.parsed.structs.get('Wire').layoutState, 'partial');
  assert.equal(different.parsed.structs.get('Outer').layoutState, 'partial');
  assert.ok(!different.ir.structLayouts.some(l => ['Wire','Outer','Ptr'].includes(l.name)));
  assert.equal(different.ir.structLayouts.find(l => l.name === 'Reset').totalSize, 5);
});


test('pragma pack(show) preserves labelled packing state and exported layout', async () => {
  const {parseLocalTypesHeader, compileParsedHeaderToIr} = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader(['#pragma pack(push,a,1)', '#pragma pack(show)', 'struct Wire { char tag; int value; };', '#pragma pack(pop,a)', 'struct Reset { char tag; int value; };'].join('\n'));
  const ir = compileParsedHeaderToIr(parsed);
  for (const [name,size,offset] of [['Wire',5,1],['Reset',8,4]]) {
    assert.equal(parsed.structs.get(name).members[1].offset,offset);
    assert.equal(ir.structLayouts.find(l => l.name === name).totalSize,size);
  }
  assert.ok(!parsed.diagnostics.some(d => /Unsupported #pragma pack/.test(d.message)));
});

test('pack(show) preserves the exact active stack and labelled restore in TIL IR', async () => {
  const {parseLocalTypesHeader, compileParsedHeaderToIr} = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader('#pragma pack(push,a,1)\n#pragma pack(show)\nstruct Wire { char tag; int value; };\n#pragma pack(pop,a)\nstruct Reset { char tag; int value; };');
  const ir = compileParsedHeaderToIr(parsed);
  assert.deepEqual(ir.structLayouts.map(l => [l.name,l.totalSize,l.members[1].offset]), [['Wire',5,1],['Reset',8,4]]);
  assert.ok(!parsed.diagnostics.some(d => d.message.includes('Unsupported #pragma pack(show)')));
});

test('C11 ternary inactive branch with unsigned intmax literal fails closed to both branches', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    '#if (1 ? -1 : 0xffffffffffffffff) > 0', 'int t1_true(void);', '#else', 'int t1_false(void);', '#endif',
    '#if (1 ? -1 : 0x8000000000000000) < 0', 'int t2_true(void);', '#else', 'int t2_false(void);', '#endif',
    '#if (0 ? 0xffffffffffffffff : -1) > 0', 'int t3_true(void);', '#else', 'int t3_false(void);', '#endif',
  ].join('\n'));
  assert.deepEqual(
    parsed.functions.map(fn => fn.name),
    ['t1_true', 't1_false', 't2_true', 't2_false', 't3_true', 't3_false'],
  );
  assert.equal(parsed.diagnostics.filter(d => /Unresolved preprocessor condition/.test(d.message)).length, 3);
});

test('C11 pragma pack rejects malformed push/pop arguments and non-identifier labels', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  for (const dir of [
    '#pragma pack(push, 1, 2)',
    '#pragma pack(pop, 1, 2)',
    '#pragma pack(push, 123abc)',
    '#pragma pack(push, my-label, 2)',
    '#pragma pack(push, )',
  ]) {
    const parsed = parseLocalTypesHeader(`${dir}\nstruct BadPack { char a; int b; };\n`);
    assert.equal(parsed.structs.get('BadPack').layoutUnknown, true, `layoutUnknown expected for ${dir}`);
    assert.ok(parsed.diagnostics.some(d => /Unsupported #pragma pack/.test(d.message)), `diagnostic expected for ${dir}`);
  }
});

test('C11 pragma pack(show) is a no-op alongside labeled push/pop', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    '#pragma pack(push, lbl, 1)',
    '#pragma pack(show)',
    'struct PackedShow { char a; int b; };',
    '#pragma pack(pop, lbl)',
    '#pragma pack(show)',
    'struct RestoredShow { char a; int b; };',
  ].join('\n'));
  assert.equal(parsed.diagnostics.length, 0);
  assert.equal(parsed.structs.get('PackedShow').layoutState, 'defined');
  assert.equal(parsed.structs.get('PackedShow').size, 5);
  assert.equal(parsed.structs.get('RestoredShow').layoutState, 'defined');
  assert.equal(parsed.structs.get('RestoredShow').size, 8);
});
