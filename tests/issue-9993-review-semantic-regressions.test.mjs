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

test('AAPCS64/Darwin/Swift return classification fails closed on invalid or contradictory HFA/HVA metadata', async () => {
  const {
    AAPCS64_ABI,
    classifyAAPCS64CallReturn,
    classifyAAPCS64FunctionReturn,
  } = await import('../js/targets/abi/aapcs64-core.js');
  const {
    DARWIN_ARM64_ABI,
    DARWIN_SWIFT_ARM64_ABI,
  } = await import('../js/targets/abi/darwin-arm64.js');

  const dbl = (byteOffset) => ({ type: 'double', bits: 64, bytes: 8, byteOffset, alignment: 8 });
  const conflicting16 = {
    returnType: 'struct Pair',
    returnBits: 128,
    bytes: 16,
    hfa: true,
    returnAggregate: { hfa: false, bytes: 16, bits: 128, members: [dbl(0), dbl(8)] },
  };
  for (const res of [
    AAPCS64_ABI.classifyCallReturn({ callPrototype: conflicting16 }),
    AAPCS64_ABI.classifyFunctionReturn({ functionPrototype: conflicting16 }),
    DARWIN_ARM64_ABI.classifyCallReturn({ callPrototype: conflicting16 }),
    DARWIN_ARM64_ABI.classifyFunctionReturn({ functionPrototype: conflicting16 }),
    DARWIN_SWIFT_ARM64_ABI.classifyCallReturn({ callPrototype: conflicting16 }),
  ]) {
    assert.equal(res.partial, true);
    assert.equal(res.abiClass, 'aggregate-metadata-unproven');
    assert.equal(res.reason, 'aapcs64-return-hfa-hva-metadata-invalid');
    assert.equal(res.reg, null);
    assert.deepEqual(res.regs, []);
  }

  const swift24 = {
    returnType: 'struct Triple',
    returnBits: 192,
    bytes: 24,
    hfa: true,
    swiftThrows: true,
    returnAggregate: { hfa: false, bytes: 24, bits: 192, members: [dbl(0), dbl(8), dbl(16)] },
  };
  const swiftRes = DARWIN_SWIFT_ARM64_ABI.classifyCallReturn({ callPrototype: swift24 });
  assert.equal(swiftRes.partial, true);
  assert.equal(swiftRes.abiClass, 'aggregate-metadata-unproven');
  assert.equal(swiftRes.reason, 'aapcs64-return-hfa-hva-metadata-invalid');
  assert.equal(swiftRes.indirect, undefined);
  assert.equal(swiftRes.swiftThrows, true);
  assert.equal(swiftRes.swiftErrorReg, 'x21');

  const bogusAndPadded = [
    { returnType: 'struct Bogus', returnBits: 128, bytes: 16, hfa: 'bogus', returnAggregate: { bytes: 16, bits: 128, members: [dbl(0), dbl(8)] } },
    {
      returnType: 'struct PaddedBad',
      returnBits: 128,
      hfa: 'bogus',
      returnAggregate: {
        bits: 128, bytes: 24,
        members: [{ type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 8 }, { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 16, alignment: 8 }],
        padding: [{ byteOffset: 8, bytes: 8 }],
      },
    },
  ];
  for (const proto of bogusAndPadded) {
    for (const res of [
      classifyAAPCS64CallReturn({ callPrototype: proto }),
      classifyAAPCS64FunctionReturn({ functionPrototype: proto }),
    ]) {
      assert.equal(res.partial, true);
      assert.equal(res.abiClass, 'aggregate-metadata-unproven');
      assert.equal(res.reason, 'aapcs64-return-hfa-hva-metadata-invalid');
    }
  }
});

test('AAPCS64 and Darwin HFA stack spills inherit member-derived over-alignment and fail closed on Darwin >16B', async () => {
  const { AAPCS64_ABI } = await import('../js/targets/abi/aapcs64-core.js');
  const { DARWIN_ARM64_ABI } = await import('../js/targets/abi/darwin-arm64.js');

  const eightDoubles = Array.from({ length: 8 }, () => ({ type: 'double', bits: 64, bytes: 8 }));
  const eightInts = Array.from({ length: 8 }, () => ({ type: 'uint64_t', bits: 64, bytes: 8 }));
  const leadStack = { type: 'uint64_t', bits: 64, bytes: 8 };

  const hfaAlign16 = {
    type: 'struct AlignedHfa16',
    hfa: true,
    bits: 128,
    bytes: 16,
    members: [
      { type: 'double', bits: 64, bytes: 8, byteOffset: 0, alignment: 16 },
      { type: 'double', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
    ],
  };
  const hfaAlign32 = {
    type: 'struct AlignedHfa32',
    hfa: true,
    bits: 256,
    bytes: 32,
    members: [
      { type: 'double', bits: 64, bytes: 8, byteOffset: 0, alignment: 32 },
      { type: 'double', bits: 64, bytes: 8, byteOffset: 8, alignment: 8 },
      { type: 'double', bits: 64, bytes: 8, byteOffset: 16, alignment: 8 },
      { type: 'double', bits: 64, bytes: 8, byteOffset: 24, alignment: 8 },
    ],
  };

  const aapcs16 = AAPCS64_ABI.classifyArguments({ callPrototype: { args: [...eightDoubles, ...eightInts, leadStack, hfaAlign16] } });
  const aapcsSpilled = aapcs16.arguments[17];
  assert.equal(aapcs16.partial, false);
  assert.equal(aapcsSpilled.location, 'stack');
  assert.equal(aapcsSpilled.offset, 16);
  assert.equal(aapcsSpilled.alignment, 16);

  const darwin16 = DARWIN_ARM64_ABI.classifyArguments({ callPrototype: { args: [...eightDoubles, ...eightInts, leadStack, hfaAlign16] } });
  const darwinSpilled = darwin16.arguments[17];
  assert.equal(darwin16.partial, false);
  assert.equal(darwinSpilled.location, 'stack');
  assert.equal(darwinSpilled.offset, 16);
  assert.equal(darwinSpilled.alignmentBytes, 16);

  const darwin32 = DARWIN_ARM64_ABI.classifyArguments({ callPrototype: { args: [...eightDoubles, ...eightInts, leadStack, hfaAlign32] } });
  assert.equal(darwin32.partial, true);
  assert.equal(darwin32.arguments[17].location, 'unknown');
  assert.equal(darwin32.arguments[17].reason, 'darwin-arm64-stack-overalignment-not-proven');
});

test('recognizeWithKnowledgeDB normalizes empty, NaN, and whitespace entity IDs via fallback', async () => {
  const { recognizeWithKnowledgeDB } = await import('../js/knowledge/phase12-recognition.js');
  const db = {
    findMatches: async () => [{
      record: { identityKey: 'pkg-fn-1' },
      identity: 'exact',
      confidence: 0.99,
      reasons: ['exact-bytes'],
      evidence: [{ id: 'ev-1' }],
    }],
  };
  const emptySource = await recognizeWithKnowledgeDB({
    db,
    input: { sourceEntityId: '', entityId: '0x1000' },
  });
  assert.equal(emptySource.sourceEntityId, '0x1000');

  const nanSource = await recognizeWithKnowledgeDB({
    db,
    input: { sourceEntityId: Number.NaN, address: 0x1000 },
  });
  assert.equal(nanSource.sourceEntityId, '4096');

  const blankSource = await recognizeWithKnowledgeDB({
    db,
    input: { sourceEntityId: '   ', address: 'fn_4096' },
  });
  assert.equal(blankSource.sourceEntityId, 'fn_4096');
});


test('DCE keeps stores visible via the address of a C++ assignment expression', async () => {
  const { eliminateDeadPreCallStores } = await import('../js/decompiler/ida-precall-dce.js');
  const rows = ['p = &(x = 1);','escape(p);','x = 2;','observe();','x = 3;','return x;'].map(code => ({code,indent:0}));
  eliminateDeadPreCallStores(rows, rows.slice(), new Set(['x','p']));
  assert.equal(Boolean(rows[2].removed), false);
});

test('x64 generic return class does not override a known floating type', async () => {
  const { classifySysVAMD64CallReturn, classifySysVAMD64FunctionReturn } = await import('../js/targets/abi/sysv-amd64.js');
  const { classifyMicrosoftX64CallReturn, classifyMicrosoftX64FunctionReturn } = await import('../js/targets/abi/microsoft-x64.js');
  for (const [call, fn] of [[classifySysVAMD64CallReturn,classifySysVAMD64FunctionReturn],[classifyMicrosoftX64CallReturn,classifyMicrosoftX64FunctionReturn]]) {
    const prototype = {returnType:'double',floating:true};
    assert.deepEqual(call({callPrototype:prototype},{returnClass:'scalar'}),{reg:'xmm0',bits:64});
    assert.deepEqual(fn({functionPrototype:prototype,returnClass:'scalar'}),{reg:'xmm0',bits:64});
    assert.deepEqual(call({callPrototype:prototype},{returnType:'int',returnClass:'integer',returnBits:32}),{reg:'rax',bits:32});
  }
});

test('x64 half precision aliases infer 16-bit arguments and returns without width hints', async () => {
  const { classifySysVAMD64Arguments, classifySysVAMD64CallReturn, classifySysVAMD64FunctionReturn } = await import('../js/targets/abi/sysv-amd64.js');
  const { classifyMicrosoftX64Arguments, classifyMicrosoftX64CallReturn, classifyMicrosoftX64FunctionReturn } = await import('../js/targets/abi/microsoft-x64.js');
  for (const [args,call,fn] of [[classifySysVAMD64Arguments,classifySysVAMD64CallReturn,classifySysVAMD64FunctionReturn],[classifyMicrosoftX64Arguments,classifyMicrosoftX64CallReturn,classifyMicrosoftX64FunctionReturn]]) {
    for (const type of ['_Float16','__fp16','const _Float16','f16']) {
      const prototype = {returnType:type,args:[{type}]};
      assert.deepEqual(call({callPrototype:prototype}),{reg:'xmm0',bits:16});
      assert.deepEqual(fn({functionPrototype:prototype}),{reg:'xmm0',bits:16});
      const arg = args({callPrototype:prototype}).arguments[0];
      assert.equal(arg.reg,'xmm0');
      assert.equal(arg.bits,16);
    }
  }
});

test('explicit pack recovers current alignment without inventing lost stack history', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const source = ['#if unsupported(1)','#pragma pack(3)','#else','#pragma pack(4)','#endif','#pragma pack(1)','struct Wire { char tag; int value; };','#pragma pack(push, known, 2)','struct Pair { char tag; int value; };','#pragma pack(pop, known)','struct Restored { char tag; int value; };','#pragma pack(pop)','struct Unknown { char tag; int value; };'].join('\n');
  const parsed = parseLocalTypesHeader(source);
  for (const [name,size,offset] of [['Wire',5,1],['Pair',6,2],['Restored',5,1]]) {
    assert.equal(parsed.structs.get(name).size,size);
    assert.equal(parsed.structs.get(name).members[1].offset,offset);
  }
  assert.equal(parsed.structs.get('Unknown').layoutState,'partial');
  const ir = compileParsedHeaderToIr(parsed);
  assert.ok(!ir.structLayouts.some(x=>x.name==='Unknown'));
  assert.ok(ir.structLayouts.some(x=>x.name==='Wire'&&x.totalSize===5));
});

test('C11 splices physical lines before stripping comments and preserves token adjacency', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const slash = String.fromCharCode(92);
  const cases = [
    ['#if 1 // comment '+slash,' && 0','int yes(void);','#else','int no(void);','#endif'],
    ['#if 1'+slash,'2 == 12','int yes(void);','#else','int no(void);','#endif'],
    ['#if 0 /'+slash,'/ comment','int no(void);','#else','int yes(void);','#endif'],
  ];
  for (const lines of cases) {
    const parsed = parseLocalTypesHeader(lines.join('\n'));
    assert.deepEqual(parsed.functions.map(fn=>fn.name),['yes']);
    assert.equal(parsed.diagnostics.length,0);
  }
});

test('Win64 call clobbers preserve xmm6-xmm15 low 128 bits while invalidating volatile ymm6-ymm15 upper lanes', async () => {
  const { createCapstoneX86Session } = await import('./phase5/helpers/capstone-session.mjs');
  const { dispatchX86MachineEffects } = await import('../js/targets/architecture/x86_64/effects/index.js');
  const { createOriginSet, mergeOriginSets } = await import('../js/core/identity/origin.js');
  const { createSemanticCfg } = await import('../js/semantics/cfg/index.js');
  const {
    createSemanticIrFunction,
    lowerMachineEffectBundleToSemanticIrFragment,
  } = await import('../js/semantics/ir/index.js');
  const { buildSemanticSsa } = await import('../js/semantics/ssa/build.js');
  const { projectSemanticIrV2ToLegacyV1 } = await import('../js/semantics/compat/semantic-ir-v2-to-v1.js');
  const { restoreCanonicalPreservedStateReads } = await import('../js/ir-core.js');
  const { MICROSOFT_X64_ABI } = await import('../js/targets/abi/microsoft-x64.js');
  const { SYSV_AMD64_ABI } = await import('../js/targets/abi/sysv-amd64.js');
  const { semanticAbiAdapter } = await import('../js/analysis/semantic-function-base.js');

  const win64 = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });
  const sysv = semanticAbiAdapter(SYSV_AMD64_ABI, { architecture: 'x86_64', platform: 'linux' });

  assert.equal(win64.partialVectorClobbers().length, 10);
  assert.deepEqual(win64.partialVectorClobbers()[0], {
    architecturalReg: 'xmm6',
    physicalId: 'ymm6',
    preservedLowBits: 128,
    clobberedUpperLsb: 128,
    clobberedUpperBits: 128,
  });
  assert.equal(sysv.partialVectorClobbers().length, 0);

  const session = await createCapstoneX86Session();
  function projectAndRestore(name, steps, abiAdapter) {
    let addr = 0x140000000n;
    const blockId = 'bb_entry';
    const nodes = [];
    const values = [];
    const nodeIds = [];
    const instIds = [];
    const unknowns = [];
    for (let i = 0; i < steps.length; i += 1) {
      const [label, bytes] = steps[i];
      const [row] = session.decode(Uint8Array.from(bytes), addr);
      addr += BigInt(row.length);
      const instructionId = `${name}:i${i}:${label}`;
      const { result: bundle } = dispatchX86MachineEffects({ ...row, instructionId });
      instIds.push(instructionId);
      const frag = lowerMachineEffectBundleToSemanticIrFragment(bundle, {
        functionId: name,
        blockId,
        entryBlockId: blockId,
        addressWidthBits: 64,
      });
      values.push(...frag.values);
      nodes.push(...frag.nodes);
      unknowns.push(...frag.unknowns);
      for (const b of frag.blocks) if (b.id === blockId) nodeIds.push(...b.nodeIds);
    }
    const origin = mergeOriginSets(createOriginSet({ instructionIds: instIds }), ...nodes.map((n) => n.origin));
    const ir = createSemanticIrFunction({
      functionId: name,
      entryBlockId: blockId,
      blocks: [{ id: blockId, origin, nodeIds }],
      values,
      nodes,
      completeness: unknowns.length ? 'partial' : 'complete',
      unknowns,
      origin,
    });
    const cfg = createSemanticCfg({
      functionId: name,
      entryBlockId: blockId,
      blocks: [{ id: blockId, successors: [] }],
    });
    const ssa = buildSemanticSsa(ir, cfg);
    const v1 = projectSemanticIrV2ToLegacyV1(ir, { cfg, ssa, abiAdapter });
    const observer = restoreCanonicalPreservedStateReads(v1, abiAdapter);
    return { v1, observer };
  }

  try {
    // 1. Win64: xmm6 value kept across call -> low 128 bits preserved.
    {
      const { v1, observer } = projectAndRestore('win64_xmm6_preserved', [
        ['movaps xmm6, xmm0', [0x0f, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm6', [0x0f, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      assert.equal(call.partialVectorClobbers.length, 10);
      const preWrite = v1.instructions.find((i) => i.row < call.row && i.extra?.stateWrite?.physicalIdentity?.registerId === 'ymm6');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.id, preWrite.dst.id);
      assert.equal(postRead.extra.abiPreservedState, true);
      // #10045 moved Win64 low-lane restoration into the v2->v1 projection;
      // the facade observer only sees reads that are still UNDEF afterwards.
      // Verify the projection's own evidence and the preserved width instead.
      assert.equal(postRead.extra.abiPreservedStateEvidence, 'canonical-abi-partial-vector-preserved');
      assert.equal(postRead.extra.abiPreservedLowBits, 128);
      assert.equal(observer.records.some((r) => r.registerId === 'ymm6'), false);
    }

    // 2. Win64: full 256-bit ymm6 read across call -> upper lanes volatile, must stay UNDEF.
    {
      const { v1 } = projectAndRestore('win64_ymm6_upper_clobbered', [
        ['vmovaps ymm6, ymm0', [0xc5, 0xfc, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['vmovaps ymm0, ymm6', [0xc5, 0xfc, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.kind, 'undef');
      assert.equal(postRead.args[0].value.def?.row, call.row);
      assert.notEqual(postRead.extra.abiPreservedState, true);
    }

    // 3. Win64: vmovaps ymm6 before call, movaps xmm0, xmm6 after call -> low 128 bits preserved.
    {
      const { v1 } = projectAndRestore('win64_ymm6_to_xmm6_low_preserved', [
        ['vmovaps ymm6, ymm0', [0xc5, 0xfc, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm6', [0x0f, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      const preWrite = v1.instructions.find((i) => i.row < call.row && i.extra?.stateWrite?.physicalIdentity?.registerId === 'ymm6');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.id, preWrite.dst.id);
    }

    // 4. Win64: caller-saved xmm1 must remain clobbered.
    {
      const { v1 } = projectAndRestore('win64_xmm1_clobbered', [
        ['movaps xmm1, xmm0', [0x0f, 0x28, 0xc8]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm1', [0x0f, 0x28, 0xc1]],
        ['ret', [0xc3]],
      ], win64);
      const call = v1.instructions.find((i) => i.op === 'call');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm1');
      assert.equal(postRead.args[0].value.kind, 'undef');
    }

    // 5. SysV AMD64: xmm6 is caller-saved and must remain clobbered.
    {
      const { v1 } = projectAndRestore('sysv_xmm6_clobbered', [
        ['movaps xmm6, xmm0', [0x0f, 0x28, 0xf0]],
        ['call +0x1000', [0xe8, 0x00, 0x10, 0x00, 0x00]],
        ['movaps xmm0, xmm6', [0x0f, 0x28, 0xc6]],
        ['ret', [0xc3]],
      ], sysv);
      const call = v1.instructions.find((i) => i.op === 'call');
      const postRead = v1.instructions.find((i) => i.row > call.row && i.extra?.stateRead?.physicalIdentity?.registerId === 'ymm6');
      assert.equal(postRead.args[0].value.kind, 'undef');
    }
  } finally {
    session.close?.();
  }
});

test('Win64 partialVectorClobbers enforces low-128 vs upper-128 extract boundaries in direct-arg restoration', async () => {
  const { restoreCanonicalPreservedStateReads } = await import('../js/ir-core.js');
  const { MICROSOFT_X64_ABI } = await import('../js/targets/abi/microsoft-x64.js');
  const { semanticAbiAdapter } = await import('../js/analysis/semantic-function-base.js');

  const win64 = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });

  const preVal = { id: 1, reg: 'ymm6', kind: 'def', bits: 256, uses: [], def: null };
  const preWrite = { id: 1, op: 'mov', sub: null, block: 0, row: 0, dst: preVal, args: [], extra: {} };
  preVal.def = preWrite;

  const callInst = { id: 2, op: 'call', sub: null, block: 0, row: 1, dst: null, args: [], clobbers: [...win64.callerSaved()], extra: {} };
  const undefVal = { id: 2, reg: 'ymm6', kind: 'undef', bits: 256, uses: [], def: callInst };

  const lowOut = { id: 3, reg: null, kind: 'def', bits: 128, uses: [], def: null };
  const lowExtract = {
    id: 3, op: 'bfx', sub: 'extract', block: 0, row: 2, dst: lowOut,
    args: [{ value: undefVal, bits: 256 }],
    extra: { lsb: 0, width: 128 },
  };
  lowOut.def = lowExtract;

  const highOut = { id: 4, reg: null, kind: 'def', bits: 128, uses: [], def: null };
  const highExtract = {
    id: 4, op: 'bfx', sub: 'extract', block: 0, row: 3, dst: highOut,
    args: [{ value: undefVal, bits: 256 }],
    extra: { lsb: 128, width: 128 },
  };
  highOut.def = highExtract;
  undefVal.uses.push(lowExtract, highExtract);

  const projected = {
    blocks: [{ index: 0, insts: [preWrite, callInst, lowExtract, highExtract], phis: [] }],
    instructions: [preWrite, callInst, lowExtract, highExtract],
    values: [preVal, undefVal, lowOut, highOut],
    dominators: { 0: new Set([0]) },
  };

  const observer = restoreCanonicalPreservedStateReads(projected, win64);
  assert.equal(lowExtract.args[0].value.id, preVal.id, 'low [0..127] extract must restore pre-call ymm6');
  assert.equal(lowExtract.extra.abiPreservedState, true);
  assert.equal(highExtract.args[0].value.id, undefVal.id, 'upper [128..255] extract must stay call-clobbered undef');
  assert.notEqual(highExtract.extra.abiPreservedState, true);
  assert.equal(observer.count, 1);
});

test('C11 preprocessor derives target/ABI macros and does not hardcode __APPLE__ for non-Apple targets', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');

  // Default 64-bit LP64 ABI defines __LP64__ deterministically.
  const lp64 = parseLocalTypesHeader('#ifdef __LP64__\nint available_on_64bit(void);\n#else\nint only_32bit(void);\n#endif\n');
  assert.deepEqual(lp64.functions.map(fn => fn.name), ['available_on_64bit']);
  assert.equal(lp64.diagnostics.length, 0);

  // 32-bit ABI excludes __LP64__ and selects __ILP32__.
  const ilp32 = parseLocalTypesHeader(
    '#ifdef __LP64__\nint only_64bit(void);\n#elif defined(__ILP32__)\nint available_on_32bit(void);\n#endif\n',
    { pointerSize: 4 },
  );
  assert.deepEqual(ilp32.functions.map(fn => fn.name), ['available_on_32bit']);
  assert.equal(ilp32.diagnostics.length, 0);

  // Non-Apple Linux x86_64 target must not define __APPLE__.
  const linux = parseLocalTypesHeader(
    '#ifdef __APPLE__\nint apple_only(void);\n#else\nint non_apple(void);\n#endif\n' +
    '#ifdef __x86_64__\nint on_x64(void);\n#endif\n' +
    '#ifdef __aarch64__\nint on_arm64(void);\n#endif\n',
    { target: 'x86_64-unknown-linux-gnu' },
  );
  assert.deepEqual(linux.functions.map(fn => fn.name), ['non_apple', 'on_x64']);
  assert.equal(linux.diagnostics.length, 0);

  // Windows 64-bit target defines _WIN64 and excludes __APPLE__ / __LP64__.
  const win64 = parseLocalTypesHeader(
    '#ifdef __APPLE__\nint apple_fn(void);\n#endif\n' +
    '#ifdef __LP64__\nint lp64_fn(void);\n#endif\n' +
    '#ifdef _WIN64\nint win64_fn(void);\n#endif\n',
    { platform: 'win64' },
  );
  assert.deepEqual(win64.functions.map(fn => fn.name), ['win64_fn']);
  assert.equal(win64.diagnostics.length, 0);

  // Unspecified OS treats __APPLE__ as uncertain rather than silently selecting it.
  const unknownOs = parseLocalTypesHeader('#ifdef __APPLE__\nint apple_branch(void);\n#else\nint other_branch(void);\n#endif\n');
  assert.deepEqual(unknownOs.functions.map(fn => fn.name), ['apple_branch', 'other_branch']);
  assert.ok(unknownOs.diagnostics.some(d => /Unresolved preprocessor condition/.test(d.message)));
});

test('C11 preprocessor fails closed on undefined external/target macros while preserving local include guards', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');

  // Unresolved target and external macros in #ifdef / #if retain declarations with diagnostics.
  const unresolved = parseLocalTypesHeader([
    '#include <sdk_config.h>',
    '#ifdef _WIN64', 'int maybe_win64(void);', '#endif',
    '#if _MSC_VER >= 1900', 'int maybe_msvc(void);', '#endif',
    '#ifdef EXTERNAL_SDK_FEATURE', 'int maybe_ext_ifdef(void);', '#endif',
    '#if EXTERNAL_SDK_VERSION >= 2', 'int maybe_ext_if(void);', '#endif',
  ].join('\n'));
  assert.deepEqual(
    unresolved.functions.map(fn => fn.name),
    ['maybe_win64', 'maybe_msvc', 'maybe_ext_ifdef', 'maybe_ext_if'],
  );
  assert.equal(unresolved.diagnostics.filter(d => /Unresolved preprocessor condition/.test(d.message)).length, 4);

  // Local include guards (plain, leading-underscore, and !defined) stay deterministic with 0 diagnostics.
  const guarded = parseLocalTypesHeader([
    '#ifndef MY_LOCAL_HDR_H',
    '#define MY_LOCAL_HDR_H',
    'int once_plain(void);',
    '#endif',
    '#ifndef MY_LOCAL_HDR_H',
    '#define MY_LOCAL_HDR_H',
    'int dup_plain(void);',
    '#endif',
    '#ifndef _UNDERSCORE_GUARD_H_',
    '#define _UNDERSCORE_GUARD_H_',
    'int once_under(void);',
    '#endif',
    '#ifndef _UNDERSCORE_GUARD_H_',
    '#define _UNDERSCORE_GUARD_H_',
    'int dup_under(void);',
    '#endif',
    '#if !defined(ALT_GUARD_H)',
    '#define ALT_GUARD_H 1',
    'int once_alt(void);',
    '#endif',
    '#if !defined(ALT_GUARD_H)',
    '#define ALT_GUARD_H 1',
    'int dup_alt(void);',
    '#endif',
  ].join('\n'));
  assert.deepEqual(guarded.functions.map(fn => fn.name), ['once_plain', 'once_under', 'once_alt']);
  assert.equal(guarded.diagnostics.length, 0);
});

test('C11 target-only preprocessing and layout share one effective ABI', async () => {
  const { preprocessC11Header, parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const source = [
    '#if __SIZEOF_LONG__ == 4 && __SIZEOF_POINTER__ == 8',
    'int long4_ptr8(void);',
    '#elif __SIZEOF_LONG__ == 4 && __SIZEOF_POINTER__ == 4',
    'int long4_ptr4(void);',
    '#elif __SIZEOF_LONG__ == 4 && __SIZEOF_POINTER__ == 2',
    'int long4_ptr2(void);',
    '#elif __SIZEOF_LONG__ == 8 && __SIZEOF_POINTER__ == 8',
    'int long8_ptr8(void);',
    '#else',
    'int unexpected_abi_widths(void);',
    '#endif',
    'struct layout_probe { char tag; unsigned long width; void *ptr; };',
  ].join('\n');
  const cases = [
    [{ target: 'x86_64-pc-windows-msvc' }, 'long4_ptr8', [4, 8], 16],
    [{ target: 'i686-linux-gnu' }, 'long4_ptr4', [4, 4], 12],
    [{ target: 'x86_64-linux-gnu' }, 'long8_ptr8', [8, 8], 24],
    [{ target: 'x86_64-pc-cygwin' }, 'long8_ptr8', [8, 8], 24],
    [{ target: 'x86_64-w64-mingw32' }, 'long4_ptr8', [4, 8], 16],
    [{}, 'long8_ptr8', [8, 8], 24],
    [{ pointerSize: 0x10000 }, 'long8_ptr8', [8, 8], 24],
    [{ target: 'x86_64-linux-gnu', abiAdapter: { ptrSize: 4, ptrAlign: 4, longSize: 4, longAlign: 4 } }, 'long4_ptr4', [4, 4], 12],
    [{ target: 'x86_64-linux-gnu', longSize: 4 }, 'long4_ptr8', [4, 8], 16],
    [{ target: 'x86_64-linux-gnu', ptrSize: 4 }, 'long4_ptr4', [4, 4], 12],
    [{ target: 'x86_64-linux-gnu', pointerSize: 8, longSize: 8,
      abi: { ptrSize: 8, ptrAlign: 8, longSize: 8, longAlign: 8 },
      abiAdapter: { ptrSize: 4, ptrAlign: 4, longSize: 4, longAlign: 4 } },
    'long4_ptr4', [4, 4], 12],
    [{ target: 'x86_64-linux-gnu', abi: { pointerSize: 8 },
      abiAdapter: { ptrSize: 4, ptrAlign: 4, longSize: 4, longAlign: 4 } },
    'long4_ptr4', [4, 4], 12],
    [{ target: 'avr-none-elf', abiAdapter: { ptrSize: 2, ptrAlign: 1, longSize: 4, longAlign: 1 } },
    'long4_ptr2', [4, 2], 7, [0, 1, 5], [1, 1]],
  ];
  for (const [options, expectedFn, sizes, size, offsets, alignments] of cases) {
    const preprocessed = preprocessC11Header(source, options);
    assert.ok(preprocessed.code.includes(`int ${expectedFn}(void);`));
    const parsed = parseLocalTypesHeader(source, options);
    assert.deepEqual(parsed.diagnostics, []);
    assert.deepEqual(parsed.functions.map(fn => fn.name), [expectedFn]);
    assert.deepEqual([parsed.abi.longSize, parsed.abi.ptrSize], sizes);
    const layout = parsed.structs.get('layout_probe');
    assert.equal(layout?.size, size);
    assert.deepEqual(layout.members.map(member => member.offset), offsets ?? (sizes[0] === 8 ? [0, 8, 16] : [0, 4, 8]));
    assert.deepEqual([parsed.abi.longAlign, parsed.abi.ptrAlign], alignments ?? sizes);
  }
});

test('SDK C11 target ABI reaches the serialized type layouts', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const inputs = [
    { path: 'model.h', content: [
      '#if __SIZEOF_POINTER__ == 2 && __SIZEOF_LONG__ == 4',
      'int model_long4_ptr2(void);',
      '#elif __SIZEOF_LONG__ == 4',
      'int model_long4(void);',
      '#else',
      'int model_long8(void);',
      '#endif',
      'struct sdk_layout_probe { char tag; unsigned long width; void *ptr; };',
    ].join('\n') },
    { path: 'other.h', content: 'int extra_sdk_input(void);' },
  ];
  for (const [target, expected, size, offsets, ptrSize, abiAdapter] of [
    ['x86_64-pc-windows-msvc', 'model_long4', 16, [0, 4, 8], 8],
    ['i686-linux-gnu', 'model_long4', 12, [0, 4, 8], 4],
    ['x86_64-linux-gnu', 'model_long8', 24, [0, 8, 16], 8],
    ['avr-none-elf', 'model_long4_ptr2', 7, [0, 1, 5], 2,
      { ptrSize: 2, ptrAlign: 1, longSize: 4, longAlign: 1 }],
  ]) {
    const batch = await compileSdkBatch(inputs, { target, compress: false, abiAdapter });
    assert.equal(batch.packs.length, 1);
    const pack = batch.packs[0];
    const parsed = parseTil1Buffer(pack.tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: pack.typeCount });
    assert.deepEqual(parsed.functions.map(fn => fn.name).sort(), ['extra_sdk_input', expected].sort());
    const layout = parsed.structLayouts.find(entry => entry.name === 'sdk_layout_probe');
    assert.equal(layout?.totalSize, size);
    assert.deepEqual(layout.members.map(member => member.offset), offsets);
    assert.equal(layout.members[2].size, ptrSize);
  }
});

test('C11 uncertain branches invalidate integer defines on non-integer, empty, undef, or function-like redefinition', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  for (const alt of [
    '#define SZ DYNAMIC_SZ',
    '#define SZ',
    '#undef SZ',
    '#define SZ(x) ((x) + 1)',
  ]) {
    const parsed = parseLocalTypesHeader(`
#ifdef __APPLE__
#define SZ 64
#else
${alt}
#endif
struct S { char buf[SZ]; };
`);
    assert.equal(parsed.defines.has('SZ'), false, `SZ should be invalidated for ${alt}`);
    assert.notEqual(parsed.structs.get('S')?.size, 64, `struct S must not inherit 64-byte size for ${alt}`);
  }
  const undefThenDef = parseLocalTypesHeader(`
#ifdef __APPLE__
#undef SZ2
#else
#define SZ2 32
#endif
struct S2 { char buf[SZ2]; };
`);
  assert.equal(undefThenDef.defines.has('SZ2'), false);
  assert.notEqual(undefThenDef.structs.get('S2')?.size, 32);
});

test('C11 conditional macro join uses feasible terminal states, not transient writes', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const cases = [
  [
    "overwritten undef",
    "#undef SZ\n#define SZ 32",
    "#undef SZ\n#define SZ 32",
    32
  ],
  [
    "overwritten function",
    "#define SZ(x) (x)\n#undef SZ\n#define SZ 32",
    "#define SZ 32",
    32
  ],
  [
    "same direct",
    "#define SZ 32",
    "#define SZ 32",
    32
  ],
  [
    "different",
    "#define SZ 32",
    "#define SZ 64",
    null
  ],
  [
    "terminal undef",
    "#define SZ 32",
    "#define SZ 32\n#undef SZ",
    null
  ],
  [
    "terminal function",
    "#define SZ 32",
    "#define SZ(x) (x)",
    null
  ],
  [
    "terminal unknown",
    "#define SZ 32",
    "#define SZ UNKNOWN",
    null
  ],
  [
    "empty arm",
    "#define SZ 32",
    "",
    null
  ],
  [
    "branch-local expression",
    "#define A 16\n#define SZ (A*2)",
    "#define A 8\n#define SZ (A*4)",
    32
  ],
  [
    "nested",
    "#if defined(OTHER)\n#define SZ 32\n#else\n#undef SZ\n#define SZ 32\n#endif",
    "#define SZ 32",
    32
  ],
  [
    "nested conflict",
    "#if defined(OTHER)\n#define SZ 32\n#else\n#define SZ 64\n#endif",
    "#define SZ 32",
    null
  ],
  [
    "sibling entry",
    "#define A 64\n#define SZ 32",
    "#ifdef A\n#define SZ 64\n#else\n#define SZ 32\n#endif",
    null
  ]
];
  for (const [name, first, second, expected] of cases) {
    const parsed = parseLocalTypesHeader(
      ['#ifdef __APPLE__', first, '#else', second, '#endif', 'struct S { char buf[SZ]; };'].join('\n'),
    );
    assert.equal(parsed.defines.get('SZ') ?? null, expected, name);
    if (expected !== null) assert.equal(parsed.structs.get('S')?.size, expected, name);
  }
  const controls = [
  [
    "no else",
    "#ifdef __APPLE__\n#define SZ 32\n#endif",
    null
  ],
  [
    "no else agrees",
    "#define SZ 32\n#ifdef __APPLE__\n#undef SZ\n#define SZ 32\n#endif",
    32
  ],
  [
    "no else differs",
    "#define SZ 16\n#ifdef __APPLE__\n#define SZ 32\n#endif",
    null
  ],
  [
    "known target",
    "#ifdef __LP64__\n#define SZ 32\n#else\n#define SZ 64\n#endif",
    32
  ],
  [
    "deterministic elif",
    "#ifdef __APPLE__\n#define SZ 32\n#elif 1\n#define SZ 32\n#else\n#define SZ 64\n#endif",
    32
  ],
  [
    "post-join overwrite",
    "#ifdef __APPLE__\n#define SZ 32\n#else\n#define SZ 64\n#endif\n#define SZ 16",
    16
  ],
  [
    "terminal undef both",
    "#define SZ 32\n#ifdef __APPLE__\n#undef SZ\n#else\n#undef SZ\n#endif\n#ifdef SZ\n#define SZ 64\n#endif",
    null
  ]
];
  for (const [name, header, expected] of controls) {
    const parsed = parseLocalTypesHeader(header + '\nstruct S { char buf[SZ]; };');
    assert.equal(parsed.defines.get('SZ') ?? null, expected, name);
    if (expected !== null) assert.equal(parsed.structs.get('S')?.size, expected, name);
  }
});


test('C11 joined replacement alternatives are re-evaluated after dependency mutation', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const header = '#ifdef __APPLE__\n#define A 8\n#define SZ (A*2+16)\n#else\n#define A 4\n#define SZ (A*4+16)\n#endif\n';
  for (const [suffix, expected] of [['', 32], ['#undef A\n#define A 0\n', 16]]) {
    const parsed = parseLocalTypesHeader(header + suffix + 'struct S { char buf[SZ]; char sentinel; };');
    const layout = parsed.structs.get('S');
    assert.equal(parsed.defines.get('SZ'), expected);
    assert.equal(layout.layoutState, 'defined');
    assert.equal(layout.members[1].offset, expected);
    assert.equal(layout.size, expected + 1);
  }
  const conflict = parseLocalTypesHeader(header + '#undef A\n#define A 1\nstruct S { char buf[SZ]; char sentinel; };');
  assert.equal(conflict.defines.has('SZ'), false);
  assert.equal(conflict.structs.get('S').layoutState, 'partial');
  assert.equal(conflict.structs.get('S').members.length, 0);
  const literal = parseLocalTypesHeader(header.replaceAll('(A*2+16)', '32').replaceAll('(A*4+16)', '32') + '#undef A\n#define A 0\nstruct S { char buf[SZ]; char sentinel; };');
  assert.equal(literal.structs.get('S').members[1].offset, 32);
});

test('C11 retained declarations use macro facts at their own physical lines', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const header = '#ifdef __APPLE__\n#define SZ 16\nstruct S { char buf[SZ]; int tail; };\n#endif\nstruct Later { char buf[SZ]; int tail; };\n#define SZ 32\nstruct Last { char buf[SZ]; int tail; };';
  const parsed = parseLocalTypesHeader(header);
  const inside = parsed.structs.get('S');
  assert.equal(inside.layoutState, 'defined');
  assert.equal(inside.size, 20);
  assert.equal(inside.members[1].offset, 16);
  assert.equal(parsed.structs.get('Later').layoutState, 'partial');
  assert.equal(parsed.structs.get('Later').members.length, 0);
  assert.equal(parsed.structs.get('Last').members[1].offset, 32);
  assert.equal(parsed.defines.get('SZ'), 32);
  const deterministic = parseLocalTypesHeader('#define N 4\nstruct A { char x[N]; char tail; };\n#undef N\n#define N 8\nstruct B { char x[N]; char tail; };');
  assert.equal(deterministic.structs.get('A').members[1].offset, 4);
  assert.equal(deterministic.structs.get('B').members[1].offset, 8);
});


test('C11 undefined macros leave enum identifiers visible but uncertain replacements do not', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const prefix = 'enum E { N=3 };\n';
  const suffix = 'struct S { char a[N]; int tail; };';
  for (const [directives, size, offset] of [['', 8, 4], ['#define N 8\n#undef N\n', 8, 4], ['#define N 8\n', 12, 8]]) {
    const parsed = parseLocalTypesHeader(prefix + directives + suffix);
    const layout = parsed.structs.get('S');
    assert.equal(layout.layoutState, 'defined');
    assert.equal(layout.size, size);
    assert.equal(layout.members[1].offset, offset);
    assert.ok(compileParsedHeaderToIr(parsed));
  }
  const uncertain = parseLocalTypesHeader(prefix + '#ifdef __APPLE__\n#define N 8\n#endif\n' + suffix);
  assert.equal(uncertain.structs.get('S').layoutState, 'partial');
  assert.equal(uncertain.structs.get('S').members.length, 0);
});

test('C11 bare nonexpanding macros leave prior enum constants available', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const enumDecl = 'enum E { N=3 };\n';
  const declaration = 'struct S { char a[N]; int tail; };';
  const readLayout = (header, expected) => {
    const parsed = parseLocalTypesHeader(header);
    const layout = parsed.structs.get('S');
    const publicLayout = compileParsedHeaderToIr(parsed).structLayouts.find(row => row.name === 'S');
    if (expected === null) {
      assert.equal(layout.layoutState, 'partial');
      assert.equal(publicLayout, undefined);
    } else {
      assert.equal(layout.layoutState, 'defined');
      assert.equal(layout.members[1].offset, expected);
      assert.equal(publicLayout?.totalSize, expected + 4);
    }
  };
  readLayout(enumDecl + '#define N 8\n#undef N\n' + declaration, 4);
  readLayout(enumDecl + '#define N(x) (x)\n' + declaration, 4);
  readLayout(enumDecl + '#ifdef __APPLE__\n#undef N\n#else\n#define N(x) (x)\n#endif\n' + declaration, 4);
  readLayout(enumDecl + '#define N 8\n' + declaration, 8);
  readLayout(enumDecl + '#define N\n' + declaration, null);
  readLayout(enumDecl + '#ifdef __APPLE__\n#undef N\n#else\n#define N 8\n#endif\n' + declaration, null);
  readLayout(enumDecl + '#define N(x) (x)\nstruct S { char a[N\n (3)]; int tail; };', null);
  readLayout('enum E { N=0 };\n#undef N\nstruct S { char a[N+1]; int tail; };', 4);
  readLayout('#undef N\n' + declaration, null);
});

test('Win64 partialVectorClobbers direct-arg rejects upper-lane BFX extract with argBits<=128 and preserves low bit width on non-BFX uses', async () => {
  const { restoreCanonicalPreservedStateReads } = await import('../js/ir-core.js');
  const { MICROSOFT_X64_ABI } = await import('../js/targets/abi/microsoft-x64.js');
  const { semanticAbiAdapter } = await import('../js/analysis/semantic-function-base.js');

  const win64 = semanticAbiAdapter(MICROSOFT_X64_ABI, { architecture: 'x86_64', platform: 'windows' });

  // 1A: Non-BFX direct-arg reading low 128 bits of 256-bit ymm6 must keep argument.bits === 128 (not widen to 256)
  {
    const preVal = { id: 1, reg: 'ymm6', kind: 'def', bits: 256, uses: [], def: null };
    const preWrite = { id: 1, op: 'mov', sub: null, block: 0, row: 0, dst: preVal, args: [], extra: {} };
    preVal.def = preWrite;
    const callInst = { id: 2, op: 'call', sub: null, block: 0, row: 1, dst: null, args: [], clobbers: [...win64.callerSaved()], extra: {} };
    const undefVal = { id: 2, reg: 'ymm6', kind: 'undef', bits: 256, uses: [], def: callInst };
    const addOut = { id: 3, reg: null, kind: 'def', bits: 128, uses: [], def: null };
    const addInst = {
      id: 3, op: 'add', sub: null, block: 0, row: 2, dst: addOut,
      args: [{ value: undefVal, bits: 128 }],
      extra: {},
    };
    addOut.def = addInst;
    undefVal.uses.push(addInst);
    const projected = {
      blocks: [{ index: 0, insts: [preWrite, callInst, addInst], phis: [] }],
      instructions: [preWrite, callInst, addInst],
      values: [preVal, undefVal, addOut],
      dominators: { 0: new Set([0]) },
    };
    const observer = restoreCanonicalPreservedStateReads(projected, win64);
    assert.equal(observer.count, 1);
    assert.equal(addInst.args[0].value.id, preVal.id);
    assert.equal(addInst.args[0].bits, 128, 'non-BFX partial direct-arg must not widen argument.bits to 256');
    assert.equal(observer.records[0].afterBits, 128);
  }

  // 1B: Upper-lane BFX extract (lsb=128, width=128) with argument.bits=128 must NOT fall back to argBits<=128
  {
    const preVal = { id: 1, reg: 'ymm6', kind: 'def', bits: 256, uses: [], def: null };
    const preWrite = { id: 1, op: 'mov', sub: null, block: 0, row: 0, dst: preVal, args: [], extra: {} };
    preVal.def = preWrite;
    const callInst = { id: 2, op: 'call', sub: null, block: 0, row: 1, dst: null, args: [], clobbers: [...win64.callerSaved()], extra: {} };
    const undefVal = { id: 2, reg: 'ymm6', kind: 'undef', bits: 256, uses: [], def: callInst };
    const highOut = { id: 3, reg: null, kind: 'def', bits: 128, uses: [], def: null };
    const highExtract = {
      id: 3, op: 'bfx', sub: 'extract', block: 0, row: 2, dst: highOut,
      args: [{ value: undefVal, bits: 128 }],
      extra: { lsb: 128, width: 128 },
    };
    highOut.def = highExtract;
    undefVal.uses.push(highExtract);
    const projected = {
      blocks: [{ index: 0, insts: [preWrite, callInst, highExtract], phis: [] }],
      instructions: [preWrite, callInst, highExtract],
      values: [preVal, undefVal, highOut],
      dominators: { 0: new Set([0]) },
    };
    const observer = restoreCanonicalPreservedStateReads(projected, win64);
    assert.equal(observer.count, 0, 'upper-lane BFX extract must never be restored via argBits<=128 fallback');
    assert.equal(highExtract.args[0].value.id, undefVal.id);
  }
});

test('Darwin ARM64 _Complex fast path fails closed on conflicting widths, negative widths, competing member metadata, and non-divisible alignment', async () => {
  const { classifyDarwinArm64Arguments } = await import('../js/targets/abi/darwin-arm64.js');

  const invalidCases = [
    ['conflicting bits/sizeBits', { type: 'float _Complex', bits: 64, sizeBits: 128 }],
    ['conflicting bytes/sizeBytes', { type: 'double _Complex', bytes: 16, sizeBytes: 8 }],
    ['negative bits with valid bytes', { type: 'double _Complex', bits: -1, bytes: 16 }],
    ['competing members metadata', { type: 'float _Complex', bits: 64, members: 4 }],
    ['competing count metadata', { type: 'float _Complex', bits: 64, count: 2 }],
    ['non-divisible over-alignment (bytes=8, align=16)', { type: 'float _Complex', bits: 64, alignment: 16 }],
  ];
  for (const [label, param] of invalidCases) {
    const res = classifyDarwinArm64Arguments({ callPrototype: { args: [param] } });
    assert.equal(res.arguments[0].location, 'unknown', `${label} must fail closed`);
    assert.equal(res.arguments[0].partial, true, `${label} must be partial`);
  }

  // Valid control: float _Complex with exact bits=64 and divisible alignment=8
  const valid = classifyDarwinArm64Arguments({
    callPrototype: { args: [{ type: 'float _Complex', bits: 64, bytes: 8, alignment: 8 }] },
  });
  assert.equal(valid.arguments[0].location, 'register');
  assert.equal(valid.arguments[0].abiClass, 'hfa');
  assert.deepEqual(valid.arguments[0].regs, ['v0', 'v1']);
});

test('Win64 and SysV return overrides clear stale prototype.vector when explicit returnType/returnClass is provided', async () => {
  const { classifyMicrosoftX64ReturnDecision } = await import('../js/targets/abi/microsoft-x64.js');
  const { classifySysVAMD64CallReturn } = await import('../js/targets/abi/sysv-amd64.js');

  const winInt = classifyMicrosoftX64ReturnDecision({ returnType: '__m128', vector: true }, { returnType: 'int' });
  assert.equal(winInt.kind, 'direct');
  assert.equal(winInt.reg, 'rax');
  assert.equal(winInt.bits, 32);

  const sysvInt = classifySysVAMD64CallReturn({ callPrototype: { returnType: '__m128', vector: true } }, { returnType: 'int' });
  assert.equal(sysvInt.reg, 'rax');
  assert.equal(sysvInt.bits, 32);

  // Generic class override ('scalar') must still keep prototype.vector
  const winScalar = classifyMicrosoftX64ReturnDecision({ returnType: '__m128', vector: true }, { returnClass: 'scalar' });
  assert.equal(winScalar.reg, 'xmm0');
  assert.equal(winScalar.bits, 128);

  const sysvScalar = classifySysVAMD64CallReturn({ callPrototype: { returnType: '__m128', vector: true } }, { returnClass: 'scalar' });
  assert.equal(sysvScalar.reg, 'xmm0');
  assert.equal(sysvScalar.bits, 128);
});

test('x64 scalar return overrides do not inherit vector widths', async () => {
  const { classifyMicrosoftX64ReturnDecision } = await import('../js/targets/abi/microsoft-x64.js');
  const { classifySysVAMD64FunctionReturn, classifySysVAMD64CallReturn } = await import('../js/targets/abi/sysv-amd64.js');
  const win = classifyMicrosoftX64ReturnDecision;
  const sys = (prototype, options) => classifySysVAMD64FunctionReturn({ ...options, functionPrototype:prototype });
  const sysCall = (prototype, options) => classifySysVAMD64CallReturn({ callPrototype:prototype }, options);
  const narrowOld = { returnType:'__m128', vector:true, returnBits:128 };
  const wideOld = { returnType:'__m256', vector:true, returnBits:256 };
  for (const classify of [win, sys, sysCall]) {
    const expectSingle = (prototype, options, reg, bits) => {
      const result = classify(prototype, options);
      assert.equal(result.partial ?? false, false);
      assert.equal(result.reg, reg);
      assert.equal(result.bits, bits);
      assert.equal(result.pieces?.length ?? 1, 1);
    };
    expectSingle(narrowOld, { returnType:'int' }, 'rax', 32);
    expectSingle(wideOld, { returnType:'uint64_t' }, 'rax', 64);
    expectSingle(wideOld, { returnType:'double' }, 'xmm0', 64);
    expectSingle(wideOld, { returnClass:'integer', returnBits:64 }, 'rax', 64);
    expectSingle(narrowOld, { returnClass:'scalar' }, 'xmm0', 128);
    assert.equal(classify(wideOld, { returnClass:'scalar' }).partial, true);
    for (const options of [
      { returnClass:'integer' }, { returnType:'opaque_scalar' },
      { returnClass:'integer', returnBits:0 }, { returnClass:'integer', returnBits:256 },
    ]) {
      const result = classify(wideOld, options);
      assert.equal(result.partial, true);
      assert.equal(result.reg ?? null, null);
    }
  }
});

test('signed textual magicDivisor rejects 64-bit wrapping multipliers M > 2^32', async () => {
  const { magicDivisor } = await import('../js/decompiler/ida-style.js');
  assert.equal(magicDivisor(3074457345618258603n, 63n, 'signed'), null);
  assert.equal(magicDivisor(0x155555556n, 34n, 'signed'), null);
  assert.equal(magicDivisor(0x55555556n, 32n, 'signed'), 3n);
});

test('C11 unresolved enum initializer marks enum and auto-incremented successors unknown until next explicit value', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    '#ifdef UNKNOWN_FLAG',
    '#define E_VAL 4',
    '#else',
    '#define E_VAL 8',
    '#endif',
    'enum E { A = E_VAL, B, C = 10, D };',
    'struct S { int arr[A]; int tail[B]; };',
    'struct KnownAfter { char buf[C]; char pad[D]; };',
  ].join('\n'));
  const s = parsed.structs.get('S');
  assert.equal(s?.layoutState, 'partial');
  assert.equal(s?.layoutUnknown, true);
  const known = parsed.structs.get('KnownAfter');
  assert.equal(known?.layoutState, 'defined');
  assert.equal(known?.size, 21);
  const ir = compileParsedHeaderToIr(parsed);
  assert.equal(ir.structLayouts.some(x => x.name === 'S'), false);
  assert.equal(ir.structLayouts.find(x => x.name === 'KnownAfter')?.totalSize, 21);
});

test('C11 unresolved or conflicted _Alignas/alignas marks field and struct layouts partial and omits them from IR', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const fieldCase = parseLocalTypesHeader([
    '#ifdef UNKNOWN_FLAG',
    '#define ALIGN_N 16',
    '#else',
    '#define ALIGN_N 32',
    '#endif',
    'struct FieldAlign { _Alignas(ALIGN_N) int x; int y; };',
    'struct StructAlign _Alignas(ALIGN_N) { int x; };',
    'struct _Alignas(ALIGN_N) PrefixStructAlign { int x; };',
    '_Alignas(ALIGN_N) struct TopAlign { int x; };',
    'struct ValidAlign { _Alignas(16) int x; int y; };',
    'struct ValidTypeAlign { _Alignas(double) char c; char d; };',
  ].join('\n'));
  for (const name of ['FieldAlign', 'StructAlign', 'PrefixStructAlign', 'TopAlign']) {
    const def = fieldCase.structs.get(name);
    assert.equal(def?.layoutState, 'partial', `${name} must be partial`);
    assert.equal(def?.layoutUnknown, true, `${name} must be layoutUnknown`);
  }
  assert.equal(fieldCase.structs.get('ValidAlign')?.layoutState, 'defined');
  assert.equal(fieldCase.structs.get('ValidAlign')?.size, 16);
  assert.equal(fieldCase.structs.get('ValidTypeAlign')?.layoutState, 'defined');
  assert.equal(fieldCase.structs.get('ValidTypeAlign')?.size, 8);
  const ir = compileParsedHeaderToIr(fieldCase);
  for (const name of ['FieldAlign', 'StructAlign', 'PrefixStructAlign', 'TopAlign']) {
    assert.equal(ir.structLayouts.some(x => x.name === name), false, `${name} must not be exported`);
  }
  assert.equal(ir.structLayouts.find(x => x.name === 'ValidAlign')?.totalSize, 16);
  assert.equal(ir.structLayouts.find(x => x.name === 'ValidTypeAlign')?.totalSize, 8);
});

test('C11 conflicting enum enumerators across uncertain branches fail closed instead of last-write-wins', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const conflict = parseLocalTypesHeader([
    '#ifdef UNKNOWN_FLAG',
    'enum E { N = 4 };',
    '#else',
    'enum E { N = 8 };',
    '#endif',
    'struct S { char a[N]; int tail; };',
  ].join('\n'));
  assert.equal(conflict.structs.get('S')?.layoutState, 'partial');
  assert.equal(conflict.structs.get('S')?.layoutUnknown, true);
  assert.equal(compileParsedHeaderToIr(conflict).structLayouts.some(x => x.name === 'S'), false);

  const agreed = parseLocalTypesHeader([
    '#ifdef UNKNOWN_FLAG',
    'enum E { M = 4 };',
    '#else',
    'enum E { M = 4 };',
    '#endif',
    'struct S2 { char a[M]; int tail; };',
  ].join('\n'));
  assert.equal(agreed.structs.get('S2')?.layoutState, 'defined');
  assert.equal(agreed.structs.get('S2')?.size, 8);
  assert.equal(compileParsedHeaderToIr(agreed).structLayouts.find(x => x.name === 'S2')?.totalSize, 8);
});

test('aggregate-layout rejects totalBytes not divisible by member maxMemberAlignment even when parent alignment is omitted', async () => {
  const { canonicalAggregateLayout } = await import('../js/targets/abi/aggregate-layout.js');
  const { classifyAAPCS64Arguments } = await import('../js/targets/abi/aapcs64-core.js');
  const { classifyDarwinArm64Arguments } = await import('../js/targets/abi/darwin-arm64.js');

  const impossible = {
    type: 'struct ImpossibleAlign',
    aggregate: true,
    bits: 64,
    bytes: 8,
    members: [{ type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0, alignment: 16 }],
  };
  assert.equal(canonicalAggregateLayout(impossible), null);

  const aapcs = classifyAAPCS64Arguments({ callPrototype: { args: [impossible] } });
  assert.equal(aapcs.arguments[0].location, 'unknown');
  assert.equal(aapcs.arguments[0].partial, true);

  const darwin = classifyDarwinArm64Arguments({ callPrototype: { args: [impossible] } });
  assert.equal(darwin.arguments[0].location, 'unknown');
  assert.equal(darwin.arguments[0].partial, true);
});

test('Win64 and SysV return overrides resolve width from explicit overrideType across vector->vector and scalar->scalar overrides', async () => {
  const { classifyMicrosoftX64ReturnDecision } = await import('../js/targets/abi/microsoft-x64.js');
  const { classifySysVAMD64CallReturn } = await import('../js/targets/abi/sysv-amd64.js');

  const winVec = classifyMicrosoftX64ReturnDecision(
    { returnType: '__m256', returnBits: 256, returnsValue: true },
    { returnType: '__m128' },
  );
  assert.equal(winVec.kind, 'direct');
  assert.equal(winVec.reg, 'xmm0');
  assert.equal(winVec.bits, 128);

  const sysvVec = classifySysVAMD64CallReturn(
    { callPrototype: { returnType: '__m256', returnBits: 256, returnsValue: true } },
    { returnType: '__m128', avx2: true },
  );
  assert.equal(sysvVec.reg, 'xmm0');
  assert.equal(sysvVec.bits, 128);

  const winF32 = classifyMicrosoftX64ReturnDecision(
    { returnType: 'double', returnBits: 64, returnsValue: true },
    { returnType: 'float' },
  );
  assert.equal(winF32.kind, 'direct');
  assert.equal(winF32.reg, 'xmm0');
  assert.equal(winF32.bits, 32);

  const sysvF32 = classifySysVAMD64CallReturn(
    { callPrototype: { returnType: 'double', returnBits: 64, returnsValue: true } },
    { returnType: 'float' },
  );
  assert.equal(sysvF32.reg, 'xmm0');
  assert.equal(sysvF32.bits, 32);
});

test('Win64 and SysV return overrides classify vector pointer types (__m256 *, __m128 *) as 64-bit rax pointers', async () => {
  const { classifyMicrosoftX64ReturnDecision } = await import('../js/targets/abi/microsoft-x64.js');
  const { classifySysVAMD64CallReturn } = await import('../js/targets/abi/sysv-amd64.js');

  const sysvFromVoidPtr = classifySysVAMD64CallReturn(
    { callPrototype: { returnType: 'void *', returnBits: 64, returnsValue: true } },
    { returnType: '__m256 *' },
  );
  assert.equal(sysvFromVoidPtr.reg, 'rax');
  assert.equal(sysvFromVoidPtr.bits, 64);

  const winFromVoidPtr = classifyMicrosoftX64ReturnDecision(
    { returnType: 'void *', returnBits: 64, returnsValue: true },
    { returnType: '__m256 *' },
  );
  assert.equal(winFromVoidPtr.kind, 'direct');
  assert.equal(winFromVoidPtr.reg, 'rax');
  assert.equal(winFromVoidPtr.bits, 64);

  const winFromVec = classifyMicrosoftX64ReturnDecision(
    { returnType: '__m256', returnBits: 256, returnsValue: true },
    { returnType: '__m256 *' },
  );
  assert.equal(winFromVec.kind, 'direct');
  assert.equal(winFromVec.reg, 'rax');
  assert.equal(winFromVec.bits, 64);

  const sysvFromVec = classifySysVAMD64CallReturn(
    { callPrototype: { returnType: '__m256', returnBits: 256, returnsValue: true } },
    { returnType: '__m128 *' },
  );
  assert.equal(sysvFromVec.reg, 'rax');
  assert.equal(sysvFromVec.bits, 64);
});

test('HexSig legacyV1 computes v1 tail CRC for x86_64 tailLen>32 and ARM64 custom tailOffset', async () => {
  const { buildHexSigMatchQuery } = await import('../js/analysis/signature/hexsig-auto-scanner.js');
  const { HexSigIndex } = await import('../js/analysis/signature/hex-sig-index.js');
  const {
    HEXSIG_ARCH_ARM64,
    HEXSIG_ARCH_X86_64,
    HEXSIG_ENTRY_FLAGS,
    computeSignatureWindowCRC,
    extractHexSig,
  } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { encodeHsig1Pack, decodeHsig1Pack } = await import('../js/analysis/signature/hex-sig-pack.js');
  const { x8664HexSigNormalizer } = await import('../js/targets/architecture/x86_64/hexsig-norm.js');
  const { arm64HexSigNormalizer } = await import('../js/targets/architecture/arm64/hexsig-norm.js');

  // 1) x86_64: tailOffset=32, tailLen=41 with movabs crossing the 32-byte chunk boundary
  const x64Code = Uint8Array.from([
    ...Array(32 + 30).fill(0x90),
    0x48, 0xb8, 1, 2, 3, 4, 5, 6, 7, 8,
    0xc3,
  ]);
  const x64CrcV1 = computeSignatureWindowCRC(x64Code, HEXSIG_ARCH_X86_64, 1, 32, 41);
  const x64CrcV2 = computeSignatureWindowCRC(x64Code, HEXSIG_ARCH_X86_64, 2, 32, 41);
  assert.notEqual(x64CrcV1, x64CrcV2);

  const x64SigV1 = extractHexSig(x64Code, x8664HexSigNormalizer, {
    normalizerVersion: 1,
    tailOffset: 32,
    tailLen: 41,
  });
  const x64EntryV1 = decodeHsig1Pack(encodeHsig1Pack({
    entries: [{
      ...x64SigV1,
      symbolName: 'x64_v1_long_tail',
      baseConfidence: 900,
      minFuncLen: x64Code.length,
    }],
    version: 1,
  })).entries[0];
  const x64Query = buildHexSigMatchQuery(x64Code, HEXSIG_ARCH_X86_64, () => ({
    tailOffset: 32,
    tailLen: 41,
    crc16: x64CrcV2,
  }));
  assert.equal(x64Query.legacyV1.crc16, x64CrcV1);
  const x64Match = new HexSigIndex([x64EntryV1]).match(x64Query);
  assert.equal(x64Match.matched, true);
  assert.equal(x64Match.exactPatternMatch, true);
  assert.equal(x64Match.symbolName, 'x64_v1_long_tail');

  // 2) ARM64: tailOffset=64, tailLen=12 (tailOffset !== pattern.length)
  const words = [...Array(16).fill(0xd503201f), 0x90000000, 0xf8408401, 0xf9400802];
  const armCode = new Uint8Array(words.length * 4);
  const dv = new DataView(armCode.buffer);
  words.forEach((w, i) => dv.setUint32(i * 4, w >>> 0, true));

  const armCrcV1Off64 = computeSignatureWindowCRC(armCode, HEXSIG_ARCH_ARM64, 1, 64, 12);
  const armCrcV1Off32 = computeSignatureWindowCRC(armCode, HEXSIG_ARCH_ARM64, 1, 32, 12);
  const armCrcV2Off64 = computeSignatureWindowCRC(armCode, HEXSIG_ARCH_ARM64, 2, 64, 12);
  assert.notEqual(armCrcV1Off64, armCrcV1Off32);
  assert.notEqual(armCrcV1Off64, armCrcV2Off64);

  const armSigV1 = extractHexSig(armCode, arm64HexSigNormalizer, {
    normalizerVersion: 1,
    tailOffset: 64,
    tailLen: 12,
  });
  const armEntryV1 = decodeHsig1Pack(encodeHsig1Pack({
    entries: [{
      ...armSigV1,
      symbolName: 'arm64_v1_off64',
      flags: HEXSIG_ENTRY_FLAGS.HAS_TAIL_CRC,
      baseConfidence: 900,
      minFuncLen: armCode.length,
    }],
    version: 1,
  })).entries[0];
  const armQuery = buildHexSigMatchQuery(armCode, HEXSIG_ARCH_ARM64, () => ({
    tailOffset: 64,
    tailLen: 12,
    crc16: armCrcV2Off64,
  }));
  assert.equal(armQuery.legacyV1.tailOffset, 64);
  assert.equal(armQuery.legacyV1.crc16, armCrcV1Off64);
  const armMatch = new HexSigIndex([armEntryV1]).match(armQuery);
  assert.equal(armMatch.matched, true);
  assert.equal(armMatch.exactPatternMatch, true);
  assert.equal(armMatch.symbolName, 'arm64_v1_off64');
});

test('C11 _Alignas rejects invalid powers of two and negatives, while zero preserves natural alignment', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  for (const val of ['4294967297', '-16', '3']) {
    const parsed = parseLocalTypesHeader(`struct S { _Alignas(${val}) int x; };`);
    assert.equal(parsed.structs.get('S')?.layoutState, 'partial', `_Alignas(${val}) must fail closed`);
    assert.equal(parsed.structs.get('S')?.layoutUnknown, true, `_Alignas(${val}) must set layoutUnknown`);
    assert.equal(compileParsedHeaderToIr(parsed).structLayouts.some(s => s.name === 'S'), false);
  }
  // C11 6.7.5p6: an alignment specifier of zero has no effect.
  // Independently checked with Clang and GCC -std=c11 -pedantic-errors:
  // sizeof(struct S)==sizeof(int) and _Alignof(struct S)==_Alignof(int).
  const zero = parseLocalTypesHeader('struct Zero { _Alignas(0) int x; };');
  assert.equal(zero.structs.get('Zero')?.layoutState, 'defined');
  assert.equal(zero.structs.get('Zero')?.layoutUnknown, false);
  assert.equal(zero.structs.get('Zero')?.align, 4);
  assert.equal(zero.structs.get('Zero')?.size, 4);
  assert.equal(compileParsedHeaderToIr(zero).structLayouts.find(s=>s.name==='Zero')?.totalSize,4);
  const ok = parseLocalTypesHeader('struct Ok { _Alignas(64) int x; };');
  assert.equal(ok.structs.get('Ok')?.layoutState, 'defined');
  assert.equal(ok.structs.get('Ok')?.align, 64);
  assert.equal(ok.structs.get('Ok')?.size, 64);
});

test('C11 __attribute__((aligned/__aligned__)) and __declspec(align) evaluate macros and fail closed on invalid/unresolved alignments', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');

  const macroAttr = parseLocalTypesHeader('#define A 16\nstruct S { int x; } __attribute__((aligned(A)));\nstruct S2 { int x; } __attribute__((__aligned__(A * 2)));');
  assert.equal(macroAttr.structs.get('S')?.layoutState, 'defined');
  assert.equal(macroAttr.structs.get('S')?.align, 16);
  assert.equal(macroAttr.structs.get('S')?.size, 16);
  assert.equal(macroAttr.structs.get('S2')?.layoutState, 'defined');
  assert.equal(macroAttr.structs.get('S2')?.align, 32);
  assert.equal(macroAttr.structs.get('S2')?.size, 32);

  const msvcAlign = parseLocalTypesHeader('__declspec(align(16)) struct M { int x; };', { target: 'x86_64-pc-windows-msvc' });
  assert.equal(msvcAlign.structs.get('M')?.layoutState, 'defined');
  assert.equal(msvcAlign.structs.get('M')?.align, 16);
  assert.equal(msvcAlign.structs.get('M')?.size, 16);

  for (const [label, header] of [
    ['unknown attr macro', 'struct S { int x; } __attribute__((aligned(UNKNOWN_ALIGN)));'],
    ['non-pow2 attr', 'struct S { char c; } __attribute__((aligned(3)));'],
    ['32bit-wrap attr', 'struct S { char c; } __attribute__((aligned(4294967297)));'],
    ['bare aligned attr', 'struct S { char c; } __attribute__((aligned));'],
    ['unknown declspec', '__declspec(align(UNKNOWN_ALIGN)) struct S { int x; };'],
    ['non-pow2 declspec', '__declspec(align(6)) struct S { int x; };'],
  ]) {
    const parsed = parseLocalTypesHeader(header);
    assert.equal(parsed.structs.get('S')?.layoutState, 'partial', `${label} must be partial`);
    assert.equal(compileParsedHeaderToIr(parsed).structLayouts.some(s => s.name === 'S'), false, `${label} must not export`);
  }
});

test('C11 _Alignas(type) resolves alignment using the active target ABI rather than fixed LP64', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');

  const win64 = parseLocalTypesHeader(
    'struct SLong { _Alignas(long) char c; };\nstruct SPtr { _Alignas(void *) char c; };',
    { target: 'x86_64-pc-windows-msvc' },
  );
  assert.equal(win64.structs.get('SLong')?.layoutState, 'defined');
  assert.equal(win64.structs.get('SLong')?.align, 4);
  assert.equal(win64.structs.get('SLong')?.size, 4);
  assert.equal(win64.structs.get('SPtr')?.align, 8);
  assert.equal(win64.structs.get('SPtr')?.size, 8);
  assert.equal(compileParsedHeaderToIr(win64).structLayouts.find(s => s.name === 'SLong')?.totalSize, 4);

  const linux64 = parseLocalTypesHeader(
    'struct SLong { _Alignas(long) char c; };',
    { target: 'x86_64-unknown-linux-gnu' },
  );
  assert.equal(linux64.structs.get('SLong')?.align, 8);
  assert.equal(linux64.structs.get('SLong')?.size, 8);

  const win32 = parseLocalTypesHeader(
    'struct SPtr { _Alignas(void *) char c; };',
    { target: 'i686-pc-windows-msvc' },
  );
  assert.equal(win32.structs.get('SPtr')?.align, 4);
  assert.equal(win32.structs.get('SPtr')?.size, 4);
});

test('C11 resolveTargetAbi derives target long double size, alignment, and __SIZEOF_LONG_DOUBLE__ consistently with DARWIN_ARM64_ABI', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const { DARWIN_ARM64_ABI } = await import('../js/targets/abi/darwin-arm64.js');

  const darwinSrc = [
    '#if __SIZEOF_LONG_DOUBLE__ == 8',
    'int darwin_ld_8(void);',
    '#else',
    'int darwin_ld_wrong(void);',
    '#endif',
    'typedef long double ld_t;',
    'struct S { long double x; };',
    'struct A { _Alignas(long double) int x; };',
  ].join('\n');
  const darwinParsed = parseLocalTypesHeader(darwinSrc, { target: 'arm64-apple-darwin' });
  const darwinIr = compileParsedHeaderToIr(darwinParsed);
  assert.equal(darwinParsed.abi.longDoubleSize, 8);
  assert.equal(darwinParsed.abi.longDoubleAlign, 8);
  assert.equal(darwinParsed.structs.get('S')?.size, 8);
  assert.equal(darwinParsed.structs.get('S')?.align, 8);
  assert.equal(darwinParsed.structs.get('A')?.align, 8);
  assert.deepEqual(darwinParsed.functions.map(f => f.name), ['darwin_ld_8']);

  const darwinLdType = darwinIr.types.find(t => t.name === 'ld_t');
  const darwinSLayout = darwinIr.structLayouts.find(s => s.name === 'S');
  assert.equal(darwinLdType?.bits, 64);
  assert.equal(darwinSLayout?.totalSize, 8);
  assert.equal(darwinSLayout?.members[0]?.size, 8);

  const darwinClass = DARWIN_ARM64_ABI.classifyArguments({
    callPrototype: {
      args: [
        { type: 'long double', bits: darwinLdType.bits },
        {
          type: 'struct S',
          bits: darwinSLayout.totalSize * 8,
          bytes: darwinSLayout.totalSize,
          alignmentBytes: darwinParsed.structs.get('S').align,
          members: darwinSLayout.members.map(m => ({
            type: 'long double',
            bits: m.size * 8,
            bytes: m.size,
            byteOffset: m.offset,
          })),
        },
      ],
    },
  });
  assert.equal(darwinClass.partial, false);
  assert.ok(darwinClass.arguments.every(arg => arg.abiClass !== 'darwin-long-double-width-conflict'));
  assert.equal(darwinClass.arguments[0].abiClass, 'fp');
  assert.equal(darwinClass.arguments[0].reg, 'v0');
  assert.equal(darwinClass.arguments[0].bits, 64);

  const matrix = [
    ['x86_64-pc-windows-msvc', 8, 8],
    ['armv7-linux-gnueabihf', 8, 8],
    ['i386-linux-gnu', 12, 4],
    ['x86_64-linux-gnu', 16, 16],
    ['aarch64-linux-gnu', 16, 16],
    ['x86_64-w64-mingw32', 16, 16],
  ];
  for (const [target, expectedSize, expectedAlign] of matrix) {
    const header = [
      `#if __SIZEOF_LONG_DOUBLE__ == ${expectedSize}`,
      'int ok_macro(void);',
      '#else',
      'int bad_macro(void);',
      '#endif',
      'typedef long double ld_t;',
      'struct S { long double x; };',
      'struct A { _Alignas(long double) int x; };',
    ].join('\n');
    const parsed = parseLocalTypesHeader(header, { target });
    const ir = compileParsedHeaderToIr(parsed);
    assert.equal(parsed.abi.longDoubleSize, expectedSize, `${target}: longDoubleSize`);
    assert.equal(parsed.abi.longDoubleAlign, expectedAlign, `${target}: longDoubleAlign`);
    assert.equal(parsed.structs.get('S')?.size, expectedSize, `${target}: S.size`);
    assert.equal(parsed.structs.get('S')?.align, expectedAlign, `${target}: S.align`);
    assert.equal(parsed.structs.get('A')?.align, expectedAlign, `${target}: A.align`);
    assert.equal(ir.types.find(t => t.name === 'ld_t')?.bits, expectedSize * 8, `${target}: IR bits`);
    assert.deepEqual(parsed.functions.map(f => f.name), ['ok_macro'], `${target}: __SIZEOF_LONG_DOUBLE__`);
  }

  // Explicit abi.longDoubleSize / abi.longDoubleAlign override target defaults.
  const overrideBoth = parseLocalTypesHeader(
    '#if __SIZEOF_LONG_DOUBLE__ == 12\nint ok(void);\n#endif\nstruct S { long double x; };\nstruct A { _Alignas(long double) int x; };',
    { target: 'x86_64-linux-gnu', abi: { longDoubleSize: 12, longDoubleAlign: 4 } },
  );
  assert.equal(overrideBoth.abi.longDoubleSize, 12);
  assert.equal(overrideBoth.abi.longDoubleAlign, 4);
  assert.equal(overrideBoth.structs.get('S')?.size, 12);
  assert.equal(overrideBoth.structs.get('A')?.align, 4);
  assert.deepEqual(overrideBoth.functions.map(f => f.name), ['ok']);

  const overrideSizeOnly = parseLocalTypesHeader(
    '#if __SIZEOF_LONG_DOUBLE__ == 16\nint ok(void);\n#endif\nstruct S { long double x; };\nstruct A { _Alignas(long double) int x; };',
    { target: 'arm64-apple-darwin', abi: { longDoubleSize: 16 } },
  );
  assert.equal(overrideSizeOnly.abi.longDoubleSize, 16);
  assert.equal(overrideSizeOnly.abi.longDoubleAlign, 16);
  assert.equal(overrideSizeOnly.structs.get('S')?.size, 16);
  assert.equal(overrideSizeOnly.structs.get('A')?.align, 16);
  assert.deepEqual(overrideSizeOnly.functions.map(f => f.name), ['ok']);
});

test('C11 resolveTargetAbi sanitizes invalid explicit ABI sizes/alignments and derives power-of-two fallback alignment', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');

  const ldHeader = [
    '#if __SIZEOF_LONG_DOUBLE__ == 16',
    'int ld_default_16(void);',
    '#else',
    'int ld_bad_macro(void);',
    '#endif',
    'struct S { char a; long double x; };',
  ].join('\n');

  // Invalid longDoubleSize values fall back cleanly to target defaults (x86_64-linux-gnu: 16/16)
  for (const badSize of [-8, 0, NaN, 0x10000]) {
    const parsed = parseLocalTypesHeader(ldHeader, { target: 'x86_64-linux-gnu', abi: { longDoubleSize: badSize } });
    const ir = compileParsedHeaderToIr(parsed);
    assert.equal(parsed.abi.longDoubleSize, 16, `badSize=${String(badSize)}: longDoubleSize`);
    assert.equal(parsed.abi.longDoubleAlign, 16, `badSize=${String(badSize)}: longDoubleAlign`);
    assert.deepEqual(parsed.functions.map(f => f.name), ['ld_default_16'], `badSize=${String(badSize)}: macro`);
    const layout = ir.structLayouts.find(s => s.name === 'S');
    assert.equal(layout?.totalSize, 32, `badSize=${String(badSize)}: IR totalSize`);
    assert.equal(layout?.members[1]?.size, 16, `badSize=${String(badSize)}: IR member size`);
  }

  // Invalid longDoubleAlign values (0, negative, NaN, non-power-of-two, non-divisor) fall back to power-of-two default
  for (const badAlign of [0, -4, NaN, 6, 32]) {
    const parsed = parseLocalTypesHeader(ldHeader, { target: 'x86_64-linux-gnu', abi: { longDoubleAlign: badAlign } });
    assert.equal(parsed.abi.longDoubleSize, 16, `badAlign=${String(badAlign)}: longDoubleSize`);
    assert.equal(parsed.abi.longDoubleAlign, 16, `badAlign=${String(badAlign)}: longDoubleAlign`);
    assert.equal(parsed.structs.get('S')?.align, 16, `badAlign=${String(badAlign)}: S.align`);
  }

  // Explicit { longDoubleSize: 12 } without longDoubleAlign derives largest power-of-two divisor (12 & -12 === 4)
  const ld12 = parseLocalTypesHeader('struct S { char a; long double x; };', {
    target: 'x86_64-linux-gnu',
    abi: { longDoubleSize: 12 },
  });
  assert.equal(ld12.abi.longDoubleSize, 12);
  assert.equal(ld12.abi.longDoubleAlign, 4);
  assert.equal(ld12.structs.get('S')?.size, 16);
  assert.equal(ld12.structs.get('S')?.align, 4);
  const ld12Ir = compileParsedHeaderToIr(ld12);
  const ld12Layout = ld12Ir.structLayouts.find(s => s.name === 'S');
  assert.equal(ld12Layout?.totalSize, 16);
  assert.equal(ld12Layout?.members[1]?.offset, 4);
  assert.equal(ld12Layout?.members[1]?.size, 12);

  // Invalid longSize / ptrAlign / longAlign fall back safely to target defaults
  const badOthers = parseLocalTypesHeader('struct M { long l; void *p; };', {
    target: 'x86_64-linux-gnu',
    abi: { longSize: -4, ptrAlign: 6, longAlign: 0 },
  });
  assert.equal(badOthers.abi.ptrSize, 8);
  assert.equal(badOthers.abi.ptrAlign, 8);
  assert.equal(badOthers.abi.longSize, 8);
  assert.equal(badOthers.abi.longAlign, 8);
  assert.equal(badOthers.structs.get('M')?.size, 16);
  assert.equal(badOthers.structs.get('M')?.align, 8);
});

test('ida-style simplifyNegations guards lower-precedence ops, float literals, strings, and -> (C++ parity)', async () => {
  const { idaStyleText } = await import('../js/decompiler/ida-style.js');
  const prevEngine = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try {
    // Lower-precedence operators (|, &, ^, =, comma, compound assign) must NOT invert
    const lowerPrecCases = [
      [
        'int f(double d, int a, int b, int c) {\n  if (d == 0.0 && !(a < b | c)) return 1;\n  return 0;\n}',
        /!\((?:\(a < b\)|a < b) \| c\)/,
        'a >= b',
      ],
      [
        'int f(double d, int a, int b, int c) {\n  if (d == 0.0 && !(a < b & c)) return 1;\n  return 0;\n}',
        /!\((?:\(a < b\)|a < b) & c\)/,
        'a >= b',
      ],
      [
        'int f(double d, int a, int b, int c) {\n  if (d == 0.0 && !(a < b ^ c)) return 1;\n  return 0;\n}',
        /!\((?:\(a < b\)|a < b) \^ c\)/,
        'a >= b',
      ],
      [
        'int f(double d, int a, int b, int x) {\n  if (d == 0.0 && !(x = a < b)) return 1;\n  return 0;\n}',
        /!\(x = (?:\(a < b\)|a < b)\)/,
        'a >= b',
      ],
      [
        'int f(int a, int b) {\n  if (!(a = 1, b < 5)) return 1;\n  return 0;\n}',
        /!\(a = 1, (?:\(b < 5\)|b < 5)\)/,
        'b >= 5',
      ],
    ];
    for (const [code, mustMatch, mustNotContain] of lowerPrecCases) {
      const out = idaStyleText(code).code;
      assert.match(out, mustMatch, `expected negated expression preserved in:\n${out}`);
      assert.ok(!out.includes(mustNotContain), `must not invert into ${mustNotContain} in:\n${out}`);
    }

    // Float literals (1e5, .5, 1., 0x1p4) and float/double casts must NOT invert (NaN non-equivalence)
    for (const expr of ['!(v < 1e5)', '!(v < .5)', '!(v < 1.)', '!(v < 0x1p4)', '!(v < (double)x)']) {
      const code = `int f(int v, int x) {\n  if (${expr}) return 1;\n  return 0;\n}`;
      const out = idaStyleText(code).code;
      assert.ok(out.includes(expr), `expected float guard to preserve ${expr} in:\n${out}`);
    }

    // String literal comparisons and `p->x` member access must NOT be misread as `>` comparison
    const strCode = 'int f(void) {\n  if (!("a < b")) return 1;\n  return 0;\n}';
    const strOut = idaStyleText(strCode).code;
    assert.ok(!strOut.includes('>='), `string literal must not be inverted:\n${strOut}`);

    const arrowCode = 'int f(struct S *p) {\n  if (!(p->x)) return 1;\n  return 0;\n}';
    const arrowOut = idaStyleText(arrowCode).code;
    assert.ok(!arrowOut.includes('<='), `p->x must not be misread as > comparison:\n${arrowOut}`);

    // Valid integer comparison with `p->x` STILL inverts cleanly
    const validArrow = idaStyleText('int f(struct S *p) {\n  if (!(p->x == 0)) return 1;\n  return 0;\n}').code;
    assert.ok(validArrow.includes('p->x != 0'), `expected valid !(p->x == 0) inversion:\n${validArrow}`);
  } finally {
    if (prevEngine === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prevEngine;
  }
});

test('ida-style dropRedundantParens guards token-merging sequences a/(*b), a+(+b), a-(-b) (C++ parity)', async () => {
  const { idaStyleText } = await import('../js/decompiler/ida-style.js');
  const prevEngine = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try {
    const divDeref = idaStyleText('int f(int a, int *b) {\n  int x = a/(*b);\n  return x;\n}').code;
    assert.ok(!divDeref.includes('a/*b'), `must not merge / and * into comment start:\n${divDeref}`);

    const addPos = idaStyleText('int f(int a, int b) {\n  int x = a+(+b);\n  return x;\n}').code;
    assert.ok(!addPos.includes('a++b'), `must not merge + and + into ++:\n${addPos}`);

    const subNeg = idaStyleText('int f(int a, int b) {\n  int x = a-(-b);\n  return x;\n}').code;
    assert.ok(!subNeg.includes('a--b'), `must not merge - and - into --:\n${subNeg}`);
  } finally {
    if (prevEngine === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = prevEngine;
  }
});

test('C11 unresolved conditional members do not certify combined composite layout', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    'struct S {', '#ifdef USE_WIDE', 'long long v;', '#else', 'int v;', '#endif', '};',
    'struct Parent { struct S s; char tag; };',
    'union U {', '#ifdef UNKNOWN_MEMBER', 'long long wide;', '#endif', 'int narrow;', '};',
    '#define KNOWN 1',
    'struct Known {', '#if KNOWN', 'int value;', '#else', 'long long wrong;', '#endif', '};',
    '#ifdef UNKNOWN_OUTER', 'struct Entire { int value; };', '#endif',
  ].join('\n'));
  for (const [map,name] of [[parsed.structs,'S'],[parsed.structs,'Parent'],[parsed.unions,'U']]) {
    assert.equal(map.get(name)?.layoutState, 'partial', name);
  }
  assert.equal(parsed.structs.get('Known')?.size, 4);
  assert.equal(parsed.structs.get('Entire')?.size, 4);
  const ir = compileParsedHeaderToIr(parsed);
  assert.equal(ir.structLayouts.some(x => ['S','Parent','U'].includes(x.name)), false);
  assert.equal(ir.structLayouts.find(x => x.name === 'Known')?.totalSize, 4);
});

test('C11 fallback macro after an unresolved include is not a file guard', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  for (const opening of ['#ifndef PATH_MAX', '#if !defined(PATH_MAX)']) {
    const parsed = parseLocalTypesHeader([
      '#include "config.h"', opening, '#define PATH_MAX 256', '#endif',
      'struct S { char path[PATH_MAX]; };',
    ].join('\n'));
    assert.equal(parsed.structs.get('S')?.layoutState, 'partial');
    assert.equal(compileParsedHeaderToIr(parsed).structLayouts.some(x => x.name === 'S'), false);
  }
  const guard = parseLocalTypesHeader([
    '#ifndef REAL_HEADER_H', '#define REAL_HEADER_H',
    '#include "config.h"', 'struct S { char c; };', '#endif',
  ].join('\n'));
  assert.equal(guard.structs.get('S')?.size, 1);
  assert.equal(guard.structs.get('S')?.layoutState, 'defined');
});

test('C11 conflicting conditional enum definitions publish only branch-invariant enumerators', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    '#ifdef X',
    'enum E { SHARED = 1, N = 4 };',
    '#else',
    'enum E { SHARED = 1, N = 8 };',
    '#endif',
  ].join('\n'));
  const e = parsed.enums.get('E');
  assert.ok(e);
  assert.deepEqual(e.items, [{ name: 'SHARED', value: 1 }]);
  assert.equal(e.isBitmask, false);
  const ir = compileParsedHeaderToIr(parsed);
  const irEnum = ir.enums.find((x) => x.name === 'E');
  assert.ok(irEnum);
  assert.deepEqual(irEnum.items, [{ name: 'SHARED', value: 1 }]);
});

test('C11 enum with omitted conditional enumerator is not certified as bitmask', async () => {
  const { parseLocalTypesHeader } = await import('../js/analysis/types/core/c11-header-parser.js');
  const parsed = parseLocalTypesHeader([
    'enum Flags {',
    '  A = 1,',
    '  B = 2,',
    '#ifdef X',
    '  C = 3,',
    '#endif',
    '};',
    'enum PureFlags { P1 = 1, P2 = 2, P4 = 4 };',
  ].join('\n'));
  assert.equal(parsed.enums.get('Flags')?.isBitmask, false);
  assert.equal(parsed.enums.get('PureFlags')?.isBitmask, true);
});

test('AAPCS64 and Darwin ARM64 reject explicit FP width mismatch on non-Complex HFA', async () => {
  const { classifyAAPCS64Arguments, classifyAAPCS64CallReturn } = await import('../js/targets/abi/aapcs64-core.js');
  const { classifyDarwinArm64Arguments, DARWIN_ARM64_ABI } = await import('../js/targets/abi/darwin-arm64.js');
  const badHfa = {
    type: 'struct Pair',
    hfa: true,
    bits: 128,
    bytes: 16,
    members: [
      { type: 'float', bits: 64, bytes: 8, byteOffset: 0 },
      { type: 'float', bits: 64, bytes: 8, byteOffset: 8 },
    ],
  };
  const goodHfa = {
    type: 'struct Pair',
    hfa: true,
    bits: 128,
    bytes: 16,
    members: [
      { type: 'double', bits: 64, bytes: 8, byteOffset: 0 },
      { type: 'double', bits: 64, bytes: 8, byteOffset: 8 },
    ],
  };
  const aapcsBad = classifyAAPCS64Arguments({ callPrototype: { args: [badHfa] } });
  assert.equal(aapcsBad.arguments[0].location, 'unknown');
  assert.equal(aapcsBad.arguments[0].partial, true);
  const aapcsGood = classifyAAPCS64Arguments({ callPrototype: { args: [goodHfa] } });
  assert.equal(aapcsGood.arguments[0].location, 'register');
  assert.equal(Boolean(aapcsGood.arguments[0].partial), false);
  const darwinBad = classifyDarwinArm64Arguments({ callPrototype: { args: [badHfa] } });
  assert.equal(darwinBad.arguments[0].location, 'unknown');
  assert.equal(darwinBad.arguments[0].partial, true);
  const darwinGood = classifyDarwinArm64Arguments({ callPrototype: { args: [goodHfa] } });
  assert.equal(darwinGood.arguments[0].location, 'register');
  assert.equal(Boolean(darwinGood.arguments[0].partial), false);
  for (const classifyReturn of [classifyAAPCS64CallReturn, DARWIN_ARM64_ABI.classifyCallReturn]) {
    const callReturn = ({ type: returnType, bits: returnBits, bytes, hfa, members }) =>
      classifyReturn({ callPrototype: { returnType, returnBits, bytes, hfa, members } });
    const badReturn = callReturn(badHfa);
    assert.equal(badReturn.partial, true);
    assert.equal(badReturn.reason, 'aapcs64-homogeneous-return-layout-not-proven');
    assert.deepEqual(callReturn(goodHfa).regs, ['v0', 'v1']);
  }
});

test('compileSdkBatch isolates file-scope tag kinds across independent headers while flagging intra-TU collisions', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const independent = await compileSdkBatch([
    { path: 'a.h', content: 'struct T { int a; };\nstruct T f(void);\n' },
    { path: 'b.h', content: 'union T { long long b; };\n' },
  ], { compress: false });
  const indParsed = parseTil1Buffer(independent.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: independent.packs[0].typeCount });
  assert.ok(indParsed.functions.some((fn) => fn.name === 'f'), 'independent headers must not drop f');

  const sameTu = await compileSdkBatch([
    { path: 'a.h', content: 'struct T { int a; };\nstruct T f(void);\n' },
    { path: 'b.h', content: '#include "a.h"\nunion T { long long b; };\n' },
  ], { compress: false });
  const sameParsed = parseTil1Buffer(sameTu.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: sameTu.packs[0].typeCount });
  assert.equal(sameParsed.functions.some((fn) => fn.name === 'f'), false, 'same-TU tag collision must withhold f');
});

test('compileSdkBatch assigns distinct TIDs and layouts to struct T and union T in independent headers', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const res = await compileSdkBatch([
    { path: 'a.h', content: 'struct T { int a; };\nstruct T f(void);\n' },
    { path: 'b.h', content: 'union T { long long b; };\n' },
  ], { compress: false });
  const parsed = parseTil1Buffer(res.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: res.packs[0].typeCount });
  const fn = parsed.functions.find((x) => x.name === 'f');
  assert.ok(fn, 'f must be emitted');
  const retTid = fn.retHexType & 0xFFFF;
  const retLayout = parsed.structLayouts.find((l) => l.tid === retTid);
  assert.ok(retLayout, 'f return layout must exist');
  assert.equal(retLayout.totalSize, 4, 'struct T must keep its 4-byte layout');
  assert.equal(retLayout.members[0]?.name, 'a');
});

test('compileSdkBatch keeps independent headers with a shared #include dependency isolated', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const sharedDep = await compileSdkBatch([
    { path: 'common.h', content: 'typedef int CommonInt;\n' },
    { path: 'a.h', content: '#include "common.h"\nstruct T { int a; };\nstruct T f(void);\n' },
    { path: 'b.h', content: '#include "common.h"\nunion T { long long b; };\n' },
  ], { compress: false });
  const parsed = parseTil1Buffer(sharedDep.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: sharedDep.packs[0].typeCount });
  assert.ok(parsed.functions.some((fn) => fn.name === 'f'), 'shared common.h must not merge independent headers');

  const bothIncluded = await compileSdkBatch([
    { path: 'a.h', content: 'struct T { int a; };\nstruct T f(void);\n' },
    { path: 'b.h', content: 'union T { long long b; };\n' },
    { path: 'c.h', content: '#include "a.h"\n#include "b.h"\n' },
  ], { compress: false });
  const parsedBoth = parseTil1Buffer(bothIncluded.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: bothIncluded.packs[0].typeCount });
  assert.equal(parsedBoth.functions.some((fn) => fn.name === 'f'), false, 'common includer c.h creates a real TU collision');
});

test('compileSdkBatch isolates conditional tag kinds, standalone CR line endings, and independent enums', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');

  const condTag = await compileSdkBatch([
    { path: 'a.h', content: 'struct T { int a; };\nstruct T f(void);\n' },
    { path: 'b.h', content: '#ifdef FEATURE\nunion T { long long b; };\n#endif\n' },
  ], { compress: false });
  const parsedCond = parseTil1Buffer(condTag.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: condTag.packs[0].typeCount });
  assert.ok(parsedCond.functions.some((fn) => fn.name === 'f'), 'conditional union T in independent header must not drop f');

  const crHeader = await compileSdkBatch([
    { path: 'a.h', content: 'int x;\rint y;\rstruct T { int a; };\rstruct T f(void);\r' },
    { path: 'b.h', content: 'union T { long long b; };\n' },
  ], { compress: false });
  const parsedCr = parseTil1Buffer(crHeader.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: crHeader.packs[0].typeCount });
  assert.ok(parsedCr.functions.some((fn) => fn.name === 'f'), 'standalone CR line endings must not shift scope boundaries');

  const indepEnum = await compileSdkBatch([
    { path: 'a.h', content: '#ifdef X\nenum E { A = 4 };\n#endif\n' },
    { path: 'b.h', content: 'enum E { B = 8 };\n' },
  ], { compress: false });
  const parsedEnum = parseTil1Buffer(indepEnum.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: indepEnum.packs[0].typeCount });
  const eDefs = parsedEnum.enums.filter((e) => e.name === 'E');
  assert.ok(eDefs.some((e) => e.items.some((it) => it.name === 'B' && it.value === 8)), 'independent unconditional enum E must retain B = 8');
  assert.ok(eDefs.some((e) => e.items.some((it) => it.name === 'A' && it.value === 4)), 'independent conditional enum E must retain A = 4');
  assert.equal(new Set(eDefs.map((e) => e.tid)).size, eDefs.length, 'independent enum E definitions must keep distinct TIDs');
});

// Regression IDs: PR #9993 threads PRRT_kwDOTzQT387B086j (independent enum
// widths) and PRRT_kwDOTzQT387B8vqP (bare-name ref binding to a foreign
// struct). Both reproduced via the public compileSdkBatch surface; on the
// unmodified HEAD 8e01f4829, f resolved to b.h's 64-bit enum TID and bare
// `T bad(void)` resolved to b.h's struct T.
test('compileSdkBatch preserves independent enum widths with typedef and pointer TID provenance (086j)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs, { compress: false });
    return parseTil1Buffer(res.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: res.packs[0].typeCount });
  };
  const a = '#ifdef X\nenum E : unsigned char { A = 1 };\n#endif\ntypedef enum E EA;\nenum E *fp(void);\nEA ft(void);\nEA *ftp(void);\nstruct WrapA { enum E v; EA t; };\n';
  const b = 'enum E : unsigned long long { B = 8 };\ntypedef enum E EB;\nenum E *gp(void);\nEB gt(void);\nstruct WrapB { enum E v; EB t; };\n';
  const parsed = await parseBatch([{ path: 'a.h', content: a }, { path: 'b.h', content: b }]);
  const retTid = (name) => parsed.functions.find((f) => f.name === name)?.retHexType & 0xffff;
  const aTid = retTid('ft');
  const bTid = retTid('gt');
  assert.ok(aTid && bTid && aTid !== bTid, 'independent enum E definitions must keep distinct return TIDs');
  assert.equal(parsed.types.find((t) => t.tid === aTid)?.bits, 8, 'a-side typedef must resolve to the unsigned char enum');
  assert.equal(parsed.types.find((t) => t.tid === bTid)?.bits, 64, 'b-side typedef must resolve to the unsigned long long enum');
  assert.ok(parsed.enums.find((e) => e.tid === aTid)?.items.some((it) => it.name === 'A'), 'a-side enum TID must carry enumerator A');
  assert.ok(parsed.enums.find((e) => e.tid === bTid)?.items.some((it) => it.name === 'B'), 'b-side enum TID must carry enumerator B');
  assert.equal(retTid('fp'), aTid, 'pointer return in a.h must point at the a-side enum TID');
  assert.equal(((parsed.functions.find((f) => f.name === 'fp').retHexType >>> 16) & 7), 1, 'fp must remain a pointer');
  assert.equal(retTid('ftp'), aTid, 'typedef pointer return in a.h must point at the a-side enum TID');
  assert.equal(retTid('gp'), bTid, 'pointer return in b.h must point at the b-side enum TID');
  const ea = parsed.types.find((t) => t.name === 'EA');
  const eb = parsed.types.find((t) => t.name === 'EB');
  assert.equal(ea?.bits, 8); assert.equal(ea?.pointeeTid, aTid);
  assert.equal(eb?.bits, 64); assert.equal(eb?.pointeeTid, bTid);
  assert.equal(parsed.structLayouts.find((l) => l.name === 'WrapA')?.totalSize, 2, 'WrapA must use the 1-byte a-side enum twice');
  assert.equal(parsed.structLayouts.find((l) => l.name === 'WrapB')?.totalSize, 16, 'WrapB must use the 8-byte b-side enum twice');
  const wrapAMember = parsed.structLayouts.find((l) => l.name === 'WrapA')?.members[0];
  assert.equal(wrapAMember?.hexType & 0xffff, aTid, 'WrapA member must reference the a-side enum TID');
  // F1 (decl-origin review): a common includer makes the two widths
  // collide inside c.h's own translation unit only. References that
  // originate in a.h/b.h each see a single representative and must
  // NOT be poisoned by c.h; only c.h's own enum refs are ambiguous.
  // (Previously this block asserted ft/gt withheld; that encoded the
  // global cross-rep poisoning F1 removes.)
  const { TIL_PRIM } = await import('../js/analysis/types/core/til-lite-data.js');
  const coVisible = await parseBatch([
    { path: 'a.h', content: a }, { path: 'b.h', content: b },
    { path: 'c.h', content: '#include "a.h"\n#include "b.h"\nenum E fc(void);\nenum E *fcp(void);\nE fcBare(void);\ntypedef enum E EC;\nEC fcTd(void);\nstruct WrapC { enum E v; };\nstruct WrapCPtr { enum E *v; };\n' },
  ]);
  const cRet = (name) => coVisible.functions.find((f) => f.name === name)?.retHexType & 0xffff;
  const cATid = cRet('ft');
  const cBTid = cRet('gt');
  assert.ok(cATid && cBTid && cATid !== cBTid, 'co-visible includer must not merge or suppress the independent a/b enum reps');
  assert.equal(coVisible.types.find((t) => t.tid === cATid)?.bits, 8, 'ft must keep the 1-byte a-side enum with c.h present');
  assert.equal(coVisible.types.find((t) => t.tid === cBTid)?.bits, 64, 'gt must keep the 8-byte b-side enum with c.h present');
  assert.ok(coVisible.enums.find((e) => e.tid === cATid)?.items.some((it) => it.name === 'A'), 'a-side enum must keep enumerator A with c.h present');
  assert.ok(coVisible.enums.find((e) => e.tid === cBTid)?.items.some((it) => it.name === 'B'), 'b-side enum must keep enumerator B with c.h present');
  assert.equal(cRet('fp'), cATid, 'a.h pointer return must keep the a-side enum TID with c.h present');
  assert.equal(cRet('gp'), cBTid, 'b.h pointer return must keep the b-side enum TID with c.h present');
  assert.equal(cRet('ftp'), cATid, 'a.h typedef pointer return must keep the a-side enum TID with c.h present');
  assert.equal(coVisible.structLayouts.find((l) => l.name === 'WrapA')?.totalSize, 2, 'WrapA composites in a.h must not be poisoned by c.h');
  assert.equal(coVisible.structLayouts.find((l) => l.name === 'WrapB')?.totalSize, 16, 'WrapB composites in b.h must not be poisoned by c.h');
  assert.equal(coVisible.functions.some((f) => f.name === 'fc'), false, 'c.h by-value enum E sees both widths and must be withheld');
  assert.equal(coVisible.functions.some((f) => f.name === 'fcBare'), false, 'c.h bare E sees both widths and must be withheld');
  assert.equal(coVisible.functions.some((f) => f.name === 'fcTd'), false, 'c.h typedef enum E sees both widths and must be withheld');
  assert.equal(cRet('fcp'), TIL_PRIM.VOID, 'c.h enum E* must degrade to opaque void*, not pick either rep');
  assert.equal(coVisible.structLayouts.some((l) => l.name === 'WrapC'), false, 'c.h composite field of ambiguous enum E must not publish a layout');
  const wrapCPtr = coVisible.structLayouts.find((l) => l.name === 'WrapCPtr');
  assert.equal(wrapCPtr?.totalSize, 8, 'c.h pointer field stays a valid opaque field');
  assert.equal(wrapCPtr?.members[0]?.hexType & 0xffff, TIL_PRIM.VOID, 'c.h pointer field must not point at either enum rep');
});

// Regression IDs: PR #9993 independent-review findings F1 and F3
// (muse-fix1-9993-decl-origin-review; threads
// PRRT_kwDOTzQT387B086j / PRRT_kwDOTzQT387B8vqP). Concrete inputs and
// expected results, all via the public compileSdkBatch surface:
// - F1: a.h `enum E:uchar{A}` + b.h `enum E:ull{BB}` + common includer
//   c.h (includes both). Expected: fa/fb (and ptr/typedef/composite
//   refs originating in a.h/b.h) keep their own reps; only c.h's own
//   refs are ambiguous. S1 (a.h includes b.h): fa sees both reps and
//   is withheld, fb sees only b's rep and is preserved. S2 diamond
//   (e.h -> c.h -> a.h, e.h -> d.h -> b.h): fc2/fd2 preserved, only
//   e.h's own ref withheld. At c824086a every one of these was
//   suppressed by global cross-rep poisoning.
// - F3: same-width reps `E:uchar{A=1}` vs `E:uchar{BB=2}` (and
//   same-names/different-values, and signed vs unsigned char) are
//   distinct enum identities. A co-visible includer ref must be
//   withheld (by-value) / degrade to void* (pointer) instead of
//   silently picking the first rep's enumerators, in either include
//   or input order. Identical reps (same width/signedness/items)
//   remain shareable from an includer. At c824086a fc published as
//   A's enum in both include orders.
// Reason: ambiguity is checked per use against the reps visible in
// the referencing unit (signature + enumerator fingerprint), never
// by poisoning a rep for every other unit (user-9993 steering).
test('compileSdkBatch checks enum ambiguity per use, not by global co-visibility (F1/F3)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS, TIL_PRIM } = await import('../js/analysis/types/core/til-lite-data.js');
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs, { compress: false });
    return parseTil1Buffer(res.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: res.packs[0].typeCount });
  };
  const H = (path, content) => ({ path, content });
  const retTid = (parsed, name) => parsed.functions.find((f) => f.name === name)?.retHexType & 0xffff;
  const hasFn = (parsed, name) => parsed.functions.some((f) => f.name === name);
  const itemsOf = (parsed, tid) => parsed.enums.find((e) => e.tid === tid)?.items;

  // F1 S1: a.h includes b.h, both define E at different widths. fa's
  // TU sees both reps (withheld); fb's TU sees only b's rep (kept).
  const s1 = await parseBatch([
    H('a.h', '#include "b.h"\nenum E : unsigned char { A = 1 };\nenum E fa(void);\nenum E *fap(void);\ntypedef enum E EA;\nEA fat(void);\nstruct WrapA { enum E v; };\n'),
    H('b.h', 'enum E : unsigned long long { BB = 2 };\nenum E fb(void);\nenum E *fbp(void);\ntypedef enum E EB;\nEB fbt(void);\nstruct WrapB { enum E v; EB t; };\n'),
  ]);
  const s1BTid = retTid(s1, 'fb');
  assert.ok(s1BTid, 'S1: fb (b.h sees only its own rep) must be preserved');
  assert.equal(s1.types.find((t) => t.tid === s1BTid)?.bits, 64);
  assert.deepEqual(itemsOf(s1, s1BTid)?.map((it) => it.name), ['BB']);
  assert.equal(retTid(s1, 'fbp'), s1BTid, 'S1: fb pointer must keep the b-side TID');
  assert.equal(retTid(s1, 'fbt'), s1BTid, 'S1: fb typedef must keep the b-side TID');
  assert.equal(s1.structLayouts.find((l) => l.name === 'WrapB')?.totalSize, 16);
  assert.equal(hasFn(s1, 'fa'), false, 'S1: fa sees both reps in a.h TU and must be withheld');
  assert.equal(hasFn(s1, 'fat'), false, 'S1: fa typedef sees both reps and must be withheld');
  assert.equal(retTid(s1, 'fap'), TIL_PRIM.VOID, 'S1: fa pointer must degrade to void*, not pick a rep');
  assert.equal(s1.structLayouts.some((l) => l.name === 'WrapA'), false, 'S1: WrapA field sees both reps and must not publish');

  // F1 S2: diamond includer. fc2/fd2 each see a single rep; only
  // fe (sees both through the diamond) is ambiguous.
  const s2 = await parseBatch([
    H('a.h', 'enum E : unsigned char { A = 1 };\nenum E fa(void);\n'),
    H('b.h', 'enum E : unsigned long long { BB = 2 };\nenum E fb(void);\n'),
    H('c.h', '#include "a.h"\nenum E fc2(void);\n'),
    H('d.h', '#include "b.h"\nenum E fd2(void);\n'),
    H('e.h', '#include "c.h"\n#include "d.h"\nenum E fe(void);\nenum E *fep(void);\n'),
  ]);
  assert.ok(retTid(s2, 'fa') && retTid(s2, 'fa') !== retTid(s2, 'fb'), 'S2: independent fa/fb reps must stay distinct');
  assert.equal(retTid(s2, 'fc2'), retTid(s2, 'fa'), 'S2: fc2 sees only the a-side rep through c.h');
  assert.equal(retTid(s2, 'fd2'), retTid(s2, 'fb'), 'S2: fd2 sees only the b-side rep through d.h');
  assert.equal(hasFn(s2, 'fe'), false, 'S2: fe sees both reps through the diamond and must be withheld');
  assert.equal(retTid(s2, 'fep'), TIL_PRIM.VOID, 'S2: fe pointer must degrade to void*');

  // F3: same width/signedness, different enumerators. Independent
  // refs keep their own identities; co-visible includer refs are
  // withheld in either include order and either input order.
  const f3a = 'enum E : unsigned char { A = 1 };\nenum E fa(void);\ntypedef enum E EA;\nEA fat(void);\n';
  const f3b = 'enum E : unsigned char { BB = 2 };\nenum E fb(void);\ntypedef enum E EB;\nEB fbt(void);\n';
  const f3c = '#include "a.h"\n#include "b.h"\nenum E fc(void);\nenum E *fcp(void);\nE fcbare(void);\ntypedef enum E EC;\nEC fctd(void);\n';
  const f3 = await parseBatch([H('a.h', f3a), H('b.h', f3b), H('c.h', f3c)]);
  const f3ATid = retTid(f3, 'fa');
  const f3BTid = retTid(f3, 'fb');
  assert.ok(f3ATid && f3BTid && f3ATid !== f3BTid, 'F3: same-width different-item enums are distinct identities');
  assert.equal(f3.types.find((t) => t.tid === f3ATid)?.bits, 8);
  assert.equal(f3.types.find((t) => t.tid === f3BTid)?.bits, 8);
  assert.deepEqual(itemsOf(f3, f3ATid)?.map((it) => it.name), ['A']);
  assert.deepEqual(itemsOf(f3, f3BTid)?.map((it) => it.name), ['BB']);
  assert.equal(retTid(f3, 'fat'), f3ATid);
  assert.equal(retTid(f3, 'fbt'), f3BTid);
  assert.equal(hasFn(f3, 'fc'), false, 'F3: co-visible fc must not silently pick the a-side enumerators');
  assert.equal(hasFn(f3, 'fcbare'), false, 'F3: co-visible bare E must be withheld');
  assert.equal(hasFn(f3, 'fctd'), false, 'F3: co-visible typedef E must be withheld');
  assert.equal(retTid(f3, 'fcp'), TIL_PRIM.VOID, 'F3: co-visible enum pointer must degrade to void*');
  const f3RevInc = await parseBatch([
    H('a.h', f3a), H('b.h', f3b),
    H('c.h', '#include "b.h"\n#include "a.h"\nenum E fc(void);\n'),
  ]);
  assert.equal(hasFn(f3RevInc, 'fc'), false, 'F3: include order must not choose the surviving rep');
  assert.deepEqual(itemsOf(f3RevInc, retTid(f3RevInc, 'fa'))?.map((it) => it.name), ['A']);
  assert.deepEqual(itemsOf(f3RevInc, retTid(f3RevInc, 'fb'))?.map((it) => it.name), ['BB']);
  const f3RevIn = await parseBatch([H('c.h', f3c), H('b.h', f3b), H('a.h', f3a)]);
  assert.equal(hasFn(f3RevIn, 'fc'), false, 'F3: input order must not choose the surviving rep');
  assert.deepEqual(itemsOf(f3RevIn, retTid(f3RevIn, 'fa'))?.map((it) => it.name), ['A']);
  assert.deepEqual(itemsOf(f3RevIn, retTid(f3RevIn, 'fb'))?.map((it) => it.name), ['BB']);

  // F3 controls: same item names with different values are still
  // different identities; identical reps are shareable.
  const diffVal = await parseBatch([
    H('a.h', 'enum E : unsigned char { A = 1 };\nenum E fa(void);\n'),
    H('b.h', 'enum E : unsigned char { A = 9 };\nenum E fb(void);\n'),
    H('c.h', '#include "a.h"\n#include "b.h"\nenum E fc(void);\n'),
  ]);
  assert.notEqual(retTid(diffVal, 'fa'), retTid(diffVal, 'fb'));
  assert.equal(itemsOf(diffVal, retTid(diffVal, 'fa'))?.[0]?.value, 1);
  assert.equal(itemsOf(diffVal, retTid(diffVal, 'fb'))?.[0]?.value, 9);
  assert.equal(hasFn(diffVal, 'fc'), false, 'F3: same-names/different-values co-visible ref must be withheld');
  const identical = await parseBatch([
    H('a.h', 'enum E : unsigned char { A = 1 };\nenum E fa(void);\n'),
    H('b.h', 'enum E : unsigned char { A = 1 };\nenum E fb(void);\n'),
    H('c.h', '#include "a.h"\n#include "b.h"\nenum E fc(void);\nenum E *fcp(void);\n'),
  ]);
  assert.equal(identical.enums.filter((e) => e.name === 'E').length, 1, 'identical reps must share one enum type');
  assert.equal(retTid(identical, 'fc'), retTid(identical, 'fa'), 'identical co-visible reps remain usable from the includer');
  assert.equal(retTid(identical, 'fcp'), retTid(identical, 'fa'));
  assert.equal(((identical.functions.find((f) => f.name === 'fcp')?.retHexType ?? 0) >>> 16) & 7, 1, 'identical control pointer keeps pointer depth');

  // Signedness is part of identity at equal width: signed char and
  // unsigned char reps stay distinct for uniquely visible refs, and
  // a co-visible includer ref is withheld.
  const signed = await parseBatch([
    H('a.h', 'enum E : signed char { A = 1 };\nenum E fa(void);\n'),
    H('b.h', 'enum E : unsigned char { BB = 2 };\nenum E fb(void);\n'),
    H('c.h', '#include "a.h"\n#include "b.h"\nenum E fc(void);\n'),
  ]);
  const signedATid = retTid(signed, 'fa');
  const signedBTid = retTid(signed, 'fb');
  assert.ok(signedATid && signedBTid && signedATid !== signedBTid, 'signed vs unsigned reps at equal width must stay distinct');
  assert.equal(signed.types.find((t) => t.tid === signedATid)?.pointeeTid, TIL_PRIM.I8);
  assert.equal(signed.types.find((t) => t.tid === signedBTid)?.pointeeTid, TIL_PRIM.U8);
  assert.equal(hasFn(signed, 'fc'), false, 'signedness collision in the includer must be withheld');
});

test('compileSdkBatch does not bind a bare uncertain enum ref to a foreign struct (8vqP)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS, TIL_PRIM } = await import('../js/analysis/types/core/til-lite-data.js');
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs, { compress: false });
    return parseTil1Buffer(res.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: res.packs[0].typeCount });
  };
  const a = '#ifdef X\ntypedef unsigned char B;\n#else\ntypedef unsigned short B;\n#endif\nenum T : B { A = 1 };\nT bad(void);\nenum T badExp(void);\nT *badPtr(void);\ntypedef enum T TAliasA;\nTAliasA badTd(void);\nTAliasA *badTdPtr(void);\nstruct WrapBad { T v; };\n';
  const b = 'struct T { int a; };\nstruct T good(void);\nT goodBare(void);\nstruct T *goodPtr(void);\nstruct Container { struct T value; };\n';
  const parsed = await parseBatch([{ path: 'a.h', content: a }, { path: 'b.h', content: b }]);
  const fn = (name) => parsed.functions.find((f) => f.name === name);
  assert.equal(fn('bad'), undefined, 'bare T in a.h binds the uncertain enum, not the foreign struct');
  assert.equal(fn('badExp'), undefined, 'explicit enum T in a.h must stay withheld');
  assert.equal(fn('badTd'), undefined, 'typedef to the uncertain enum must stay withheld');
  assert.equal(parsed.structLayouts.some((l) => l.name === 'WrapBad'), false, 'struct field of bare uncertain enum type must not publish a layout');
  const structTid = parsed.structLayouts.find((l) => l.name === 'T')?.tid;
  assert.ok(structTid, 'independent struct T must be allocated');
  assert.equal(fn('badPtr')?.retHexType & 0xffff, TIL_PRIM.VOID, 'bare T* in a.h must not point at the foreign struct TID');
  assert.equal(fn('badTdPtr')?.retHexType & 0xffff, TIL_PRIM.VOID, 'typedef T* in a.h must not point at the foreign struct TID');
  assert.equal(fn('good')?.retHexType & 0xffff, structTid, 'struct T in b.h must keep its TID');
  assert.equal(fn('goodBare')?.retHexType & 0xffff, structTid, 'bare T in b.h must bind the b.h struct');
  assert.equal(fn('goodPtr')?.retHexType & 0xffff, structTid, 'struct T* in b.h must keep its TID');
  assert.equal(parsed.structLayouts.find((l) => l.name === 'Container')?.totalSize, 4);
  // Typedef-name collision: each unit's TAlias must follow its own binding.
  const collision = await parseBatch([
    { path: 'a.h', content: '#ifdef X\ntypedef unsigned char B;\n#else\ntypedef unsigned short B;\n#endif\nenum T : B { A = 1 };\ntypedef enum T TAlias;\nTAlias badTd(void);\n' },
    { path: 'b.h', content: 'struct T { int a; };\ntypedef struct T TAlias;\nTAlias goodTd(void);\n' },
  ]);
  assert.equal(collision.functions.some((f) => f.name === 'badTd'), false, 'a.h TAlias must follow the a.h enum binding');
  assert.ok(collision.functions.some((f) => f.name === 'goodTd'), 'b.h TAlias must follow the b.h struct binding');
  // Known-visible case: a common includer collides the uncertain enum
  // with the struct in one translation unit; both signatures are withheld.
  const coVisible = await parseBatch([
    { path: 'a.h', content: a }, { path: 'b.h', content: b },
    { path: 'c.h', content: '#include "a.h"\n#include "b.h"\n' },
  ]);
  assert.equal(coVisible.functions.some((f) => f.name === 'bad'), false);
  assert.equal(coVisible.functions.some((f) => f.name === 'good'), false, 'co-visible enum/struct tag collision must withhold good');
});

// Regression ID: PR #9993 thread PRRT_kwDOTzQT387B086j residual
// (enum-no-visibility). Concrete input: independent units where a.h
// declares `enum E absent(void)`, `enum E *absent_ptr(void)` and bare
// `E absent_bare(void)` but enum E is defined only in b.h, with no
// inclusion edge. Expected: by-value absent/absent_bare (and the
// typedef/parameter/composite analogues) are withheld, absent_ptr is
// preserved as opaque void*, and b.h's reachable enum E is untouched.
// Reason: a ref with recorded declaring-unit provenance whose only
// candidates are invisible in that unit must not fall back to the
// last-parsed global definition; refs with absent provenance, no
// candidate anywhere (genuinely incomplete), a visible primitive
// typedef shadow, or a reachable definition keep legacy behaviour.
test('C11 withholds refs to an enum defined only in an invisible unit (086j no-visibility)', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const { TIL_PRIM } = await import('../js/analysis/types/core/til-lite-data.js');
  const run = (a, b, includedBy) => {
    const scopes = [
      { startLine: 1, scopeId: 0 },
      { startLine: a.split('\n').length + 2, scopeId: 1 },
    ];
    const parsed = parseLocalTypesHeader(a + '\n\n' + b, {
      sourceUnitScopes: scopes,
      unitIncludedBy: includedBy || [new Set([0]), new Set([1])],
    });
    return compileParsedHeaderToIr(parsed);
  };
  const fn = (ir, name) => ir.functions.find((f) => f.name === name);
  const base = (f) => f?.retHexType & 0xffff;
  const ptrDepth = (h) => (h >>> 16) & 7;

  const ir = run([
    'enum E absent(void);',
    'enum E *absent_ptr(void);',
    'E absent_bare(void);',
    'void absent_param(enum E x);',
    'typedef enum E EAlias;',
    'EAlias absent_td(void);',
    'EAlias *absent_td_ptr(void);',
    'struct WrapAbsent { enum E v; };',
    'struct WrapBare { E v; };',
    'struct WrapPtr { enum E *v; };',
    'struct WrapTd { EAlias v; };',
    'struct NeverDefined *incomp_ptr(void);',
    'enum NeverEnum *incomp_enum_ptr(void);',
  ].join('\n'), [
    'enum E : unsigned long long { B = 1 };',
    'enum E present(void);',
    'E present_bare(void);',
    'struct WrapPresent { enum E v; };',
  ].join('\n'));
  const enumTid = ir.types.find((t) => t.name === 'E')?.tid;
  assert.ok(enumTid, 'b.h enum E must be allocated');
  assert.deepEqual(ir.enums.find((e) => e.tid === enumTid)?.items.map((it) => it.name), ['B']);
  assert.equal(fn(ir, 'absent'), undefined, 'a.h by-value enum E must not publish b.h enum');
  assert.equal(fn(ir, 'absent_bare'), undefined, 'a.h bare E must not publish b.h enum');
  assert.equal(fn(ir, 'absent_param'), undefined, 'a.h by-value enum parameter must withhold the function');
  assert.equal(fn(ir, 'absent_td'), undefined, 'a.h typedef to invisible enum E must not publish b.h enum');
  assert.equal(base(fn(ir, 'absent_ptr')), TIL_PRIM.VOID, 'a.h enum E* must degrade to opaque void*, not b.h enum');
  assert.equal(ptrDepth(fn(ir, 'absent_ptr')?.retHexType), 1, 'absent_ptr must remain a pointer');
  assert.equal(base(fn(ir, 'absent_td_ptr')), TIL_PRIM.VOID, 'a.h typedef enum E* must degrade to opaque void*');
  assert.equal(base(fn(ir, 'present')), enumTid, 'reachable b.h enum E must keep its TID');
  assert.equal(base(fn(ir, 'present_bare')), enumTid, 'reachable bare E in b.h must keep the enum TID');
  assert.equal(ir.structLayouts.some((l) => l.name === 'WrapAbsent'), false, 'composite field of invisible enum must not publish a layout');
  assert.equal(ir.structLayouts.some((l) => l.name === 'WrapBare'), false, 'composite bare field of invisible enum must not publish a layout');
  assert.equal(ir.structLayouts.some((l) => l.name === 'WrapTd'), false, 'composite typedef field of invisible enum must not publish a layout');
  const wrapPtr = ir.structLayouts.find((l) => l.name === 'WrapPtr');
  assert.equal(wrapPtr?.totalSize, 8, 'pointer field to invisible enum stays a valid opaque field');
  assert.equal(wrapPtr?.members[0]?.hexType & 0xffff, TIL_PRIM.VOID, 'pointer field must not point at b.h enum');
  assert.equal(ptrDepth(wrapPtr?.members[0]?.hexType), 1);
  const wrapPresent = ir.structLayouts.find((l) => l.name === 'WrapPresent');
  assert.equal(wrapPresent?.totalSize, 8);
  assert.equal(wrapPresent?.members[0]?.hexType & 0xffff, enumTid, 'reachable composite enum field must keep the enum TID');
  assert.ok(fn(ir, 'incomp_ptr'), 'pointer to a genuinely incomplete struct stays published');
  assert.notEqual(base(fn(ir, 'incomp_ptr')), enumTid);
  assert.ok(fn(ir, 'incomp_enum_ptr'), 'pointer to a genuinely undefined enum stays published');
  assert.equal(ptrDepth(fn(ir, 'incomp_enum_ptr')?.retHexType), 1);

  // Reachable through an inclusion edge: a.h includes b.h, so the same
  // explicit/bare/pointer refs in a.h resolve to b.h enum E.
  const reachable = run('enum E fa(void);\nenum E *fap(void);\nE fab(void);',
    'enum E : unsigned long long { B = 1 };\nenum E fb(void);',
    [new Set([0]), new Set([0, 1])]);
  const reachTid = reachable.types.find((t) => t.name === 'E')?.tid;
  assert.equal(base(fn(reachable, 'fa')), reachTid, 'explicit reachable enum E must be preserved');
  assert.equal(base(fn(reachable, 'fap')), reachTid);
  assert.equal(base(fn(reachable, 'fab')), reachTid, 'bare reachable E must be preserved');

  // Ordinary primitive typedef shadowing: a.h's own primitive typedef
  // named E wins over b.h's enum E for bare refs in a.h.
  const shadow = run('typedef unsigned char E;\nE prim_f(void);\nE *prim_fp(void);',
    'enum E : unsigned long long { B = 1 };\nenum E present(void);');
  assert.equal(base(fn(shadow, 'prim_f')), TIL_PRIM.U8, 'visible primitive typedef E must shadow the foreign enum');
  assert.equal(base(fn(shadow, 'prim_fp')), TIL_PRIM.U8);
  assert.notEqual(base(fn(shadow, 'present')), TIL_PRIM.U8, 'b.h enum E must remain the 64-bit enum');

  // Builtin primitive shadowing: size_t has no visible typedef in a.h,
  // so it keeps primitive fallback despite b.h's enum size_t.
  const builtin = run('size_t sz_f(void);\nsize_t *sz_fp(void);',
    'enum size_t : unsigned long long { B = 1 };\nenum size_t present(void);');
  assert.equal(base(fn(builtin, 'sz_f')), TIL_PRIM.U64, 'builtin primitive size_t must shadow the foreign enum');
  assert.equal(base(fn(builtin, 'sz_fp')), TIL_PRIM.U64);

  // A primitive typedef defined only in the invisible unit is a known
  // no-visible binding for bare refs in a.h.
  const foreignTd = run('MyPrim absent_td(void);\nMyPrim *absent_td_ptr(void);\nstruct WrapTd2 { MyPrim v; };',
    'typedef unsigned long long MyPrim;\nMyPrim present_td(void);');
  assert.equal(fn(foreignTd, 'absent_td'), undefined, 'bare ref to foreign-only typedef must not publish');
  assert.equal(base(fn(foreignTd, 'absent_td_ptr')), TIL_PRIM.VOID, 'foreign-only typedef pointer must degrade to void*');
  assert.equal(foreignTd.structLayouts.some((l) => l.name === 'WrapTd2'), false);
  assert.equal(base(fn(foreignTd, 'present_td')), TIL_PRIM.U64, 'reachable primitive typedef must be preserved');

  // Explicit struct refs follow the same declaring-unit rule.
  const structIr = run('struct OnlyB byval(void);\nstruct OnlyB *ptrv(void);\nstruct WrapS { struct OnlyB v; };',
    'struct OnlyB { int a; };\nstruct OnlyB good(void);');
  const structTid = structIr.structLayouts.find((l) => l.name === 'OnlyB')?.tid;
  assert.equal(fn(structIr, 'byval'), undefined, 'by-value struct from an invisible unit must not publish');
  assert.equal(base(fn(structIr, 'ptrv')), TIL_PRIM.VOID, 'struct pointer to invisible unit must degrade to void*');
  assert.equal(structIr.structLayouts.some((l) => l.name === 'WrapS'), false);
  assert.equal(base(fn(structIr, 'good')), structTid, 'reachable struct must be preserved');

  // Absence of source-unit provenance (single TU): legacy fallback is
  // preserved for refs declared before the definition in the same unit.
  const single = compileParsedHeaderToIr(parseLocalTypesHeader(
    'enum E early(void);\nenum E : unsigned long long { B = 1 };\nenum E late(void);\nstruct Holder { enum E v; };\n'));
  assert.ok(fn(single, 'early') && fn(single, 'late'), 'single-TU refs keep legacy resolution');
  assert.equal(base(fn(single, 'early')), base(fn(single, 'late')));
  assert.equal(single.structLayouts.find((l) => l.name === 'Holder')?.totalSize, 8);
});

test('C11 resolves typedef underlying types per branch and scopes conditional enumerator values in array lengths', async () => {
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');

  const sameUnderlying = parseLocalTypesHeader([
    'typedef unsigned char Byte;',
    '#ifdef X',
    'enum E : Byte { A = 1 };',
    '#else',
    'enum E : unsigned char { A = 1 };',
    '#endif',
    'enum E g(void);',
  ].join('\n'));
  assert.equal(sameUnderlying.uncertainTags.has('E'), false);
  assert.ok(compileParsedHeaderToIr(sameUnderlying).functions.some((f) => f.name === 'g'));

  const diffUnderlying = parseLocalTypesHeader([
    '#ifdef X',
    'typedef unsigned char Base;',
    'enum E : Base { A = 1 };',
    '#else',
    'typedef unsigned short Base;',
    'enum E : Base { A = 1 };',
    '#endif',
  ].join('\n'));
  assert.equal(diffUnderlying.uncertainTags.has('E'), true);

  const singleBranchEnum = parseLocalTypesHeader([
    '#ifdef X',
    'enum E { ONLY = 4, BOTH = 6 };',
    'struct InBranch { char a[ONLY]; };',
    '#else',
    '#include "fallback.h"',
    'enum E { OTHER = 1, BOTH = 6 };',
    '#endif',
    'struct S { char a[ONLY]; };',
    'struct BothS { char a[BOTH]; };',
  ].join('\n'));
  assert.equal(singleBranchEnum.structs.get('S')?.layoutState, 'partial', 'single-branch enumerator must not determine outer array length');
  assert.equal(singleBranchEnum.structs.get('InBranch')?.size, 4, 'same-branch reference remains valid');
  assert.equal(singleBranchEnum.structs.get('BothS')?.size, 6, 'all-branch-invariant enumerator remains valid');
});

test('AAPCS64 and Darwin ARM64 distinguish member field names from types and reject explicit non-FP HFA members', async () => {
  const { classifyAAPCS64Arguments, classifyAAPCS64CallReturn } = await import('../js/targets/abi/aapcs64-core.js');
  const { classifyDarwinArm64Arguments } = await import('../js/targets/abi/darwin-arm64.js');

  const fieldNamedF32 = {
    type: 'struct Pair',
    hfa: true,
    bits: 128,
    bytes: 16,
    members: [
      { name: 'f32', bits: 64, bytes: 8, byteOffset: 0 },
      { name: 'other', bits: 64, bytes: 8, byteOffset: 8 },
    ],
  };
  assert.equal(classifyAAPCS64Arguments({ callPrototype: { args: [fieldNamedF32] } }).arguments[0].location, 'register');
  assert.equal(Boolean(classifyAAPCS64CallReturn({ callPrototype: { returnType: 'struct Pair', returnAggregate: fieldNamedF32 } }).partial), false);
  assert.equal(classifyDarwinArm64Arguments({ callPrototype: { args: [fieldNamedF32] } }).arguments[0].location, 'register');

  const explicitIntHfa = {
    type: 'struct Pair',
    hfa: true,
    bits: 128,
    bytes: 16,
    members: [
      { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 0 },
      { type: 'uint64_t', bits: 64, bytes: 8, byteOffset: 8 },
    ],
  };
  const aapcsInt = classifyAAPCS64Arguments({ callPrototype: { args: [explicitIntHfa] } });
  assert.equal(aapcsInt.arguments[0].location, 'unknown');
  assert.equal(aapcsInt.arguments[0].partial, true);
  assert.equal(classifyAAPCS64CallReturn({ callPrototype: { returnType: 'struct Pair', returnAggregate: explicitIntHfa } }).partial, true);
  const darwinInt = classifyDarwinArm64Arguments({ callPrototype: { args: [explicitIntHfa] } });
  assert.equal(darwinInt.arguments[0].location, 'unknown');
  assert.equal(darwinInt.arguments[0].partial, true);
});

// PR #9993-funcptr-typedef-identity (regression ID #9993-funcptr):
// declaration-origin binding (c824086a, a8ecf738) silently turned named
// FUNC_PTR typedefs into data pointers. Concrete failing inputs on
// a8ecf738: `typedef void (*handler_t)(int); handler_t my_signal(int,
// handler_t)` published param 0x10001 (void*) and `typedef int
// (*cmp_t)(const void*, const void*); void my_qsort(void*, cmp_t)`
// published 0x10007 (int32_t*), where 8e01f482 published 0x610001
// (VOID base, ptrDepth 1, HEX_KIND.FUNC_PTR) for both — the canonical
// encoding signal/qsort/bsearch comparators/handlers rely on.
// Expected now: every direct/named/chained/enum-base/struct-base
// funcptr slot is 0x610001 (0x620001 at depth 2, const bit preserved),
// genuine data-pointer typedefs stay data pointers, conflicting
// same-name typedefs in a co-visible includer stay fail-closed, and
// a genuinely reachable correctly-typed va_list still publishes as
// its struct type. This test FAILS on a8ecf738086a/c824086a (verified
// by temporarily restoring each baseline parser) and passes on the fix.
//
// va_list note (deliberately NOT restored): in the real-POSIX batch
// A/B (9993-fix1-coverage-audit, wchar.h+stdio.h present) the 9 wide
// functions vfwprintf, vwprintf, vswprintf, vfwscanf, vwscanf,
// vswscanf, __isoc99_vfwscanf, __isoc99_vswscanf and __isoc99_vwscanf
// disappeared at c824086a. Their 8e01f482 signatures were each
// malformed: the final va_list by-value parameter was fabricated
// `prim void ptr=0` (hex 0x1) because no va_list definition was
// reachable from wchar.h. Restoring those void signatures (e.g. via
// a degenerate-self-typedef guard on stdio.h's foreign
// `typedef va_list va_list;`) would re-fabricate wrong types, so the
// cross-unit withheld behaviour is kept and documented here; the
// synthetic cross-unit case below pins it. The same-unit legacy
// fallback for an unbound va_list is a separate pre-existing issue,
// untouched by this fix. No general va_list exclusion is added: the
// reachable-definition controls below must publish as struct types.
test('named FUNC_PTR typedefs keep canonical kindTag (#9993-funcptr)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const { TIL_NS, TIL_PRIM, HEX_KIND } = await import('../js/analysis/types/core/til-lite-data.js');
  const FUNC_PTR_1 = 0x610001;
  const FUNC_PTR_2 = 0x620001;
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs.map(([path, content]) => ({ path, content })), { compress: false });
    const merged = { functions: [], structLayouts: [], types: [], enums: [] };
    for (const pack of res.packs) {
      const parsed = parseTil1Buffer(pack.tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: pack.typeCount });
      merged.functions.push(...parsed.functions);
      merged.structLayouts.push(...parsed.structLayouts);
      merged.types.push(...parsed.types);
      merged.enums.push(...parsed.enums);
    }
    return merged;
  };
  const fnOf = (parsed, name) => parsed.functions.find((f) => f.name === name);
  const kindOf = (h) => (h >>> 21) & 7;
  const depthOf = (h) => (h >>> 16) & 7;
  const baseOf = (h) => h & 0xffff;
  const memberOf = (parsed, layout, member) => parsed.structLayouts.find((l) => l.name === layout)?.members.find((m) => m.name === member);

  const single = [
    'typedef void (*handler_t) (int);',
    'typedef int (*cmp_t) (const void *, const void *);',
    'handler_t my_signal(int sig, handler_t h);',
    'void my_qsort(void *base, cmp_t cmp);',
    'void sink_direct(void (*cb)(int));',
    'void sink_named(handler_t cb);',
    'handler_t get_handler(void);',
    'void use_cmp(cmp_t c);',
    'enum E : unsigned char { EA1 };',
    'typedef enum E (*ecb_t)(int);',
    'void sink_ecb(ecb_t cb);',
    'ecb_t get_ecb(void);',
    'void sink_dir_ecb(enum E (*cb)(int));',
    'struct S { int x; };',
    'typedef struct S (*scb_t)(void);',
    'void sink_scb(scb_t cb);',
    'scb_t get_scb(void);',
    'void sink_dir_scb(struct S (*cb)(void));',
    'typedef handler_t h2_t;',
    'typedef h2_t h3_t;',
    'void sink_h3(h3_t cb);',
    'void sink_ptr(handler_t *p);',
    'void sink_const(const handler_t cb);',
    'void sink_arrparam(handler_t hs[4]);',
    'typedef int *intp_t;',
    'void sink_intp(intp_t p);',
    'void sink_intpp(intp_t *p);',
    'typedef enum E *ep_t;',
    'void sink_ep(ep_t p);',
    'typedef struct S *sp_t;',
    'void sink_sp(sp_t p);',
    'struct Ops { handler_t h; int (*direct)(int); enum E (*ecb)(int); int *ip; ecb_t ecb2; };',
    'void sink_ops(struct Ops o);',
    'struct ArrOps { handler_t hs[4]; intp_t ip; };',
    'typedef handler_t handler_arr_t[4];',
    'struct SA { handler_arr_t hs; };',
    'typedef int *intp_arr_t[4];',
    'struct SA2 { intp_arr_t f; intp_arr_t *p; };',
    'typedef int (*intarr_p_t)[4];',
    'struct SA3 { intarr_p_t f; };',
    'void sink_arrp(intarr_p_t p);',
  ].join('\n');
  const parsed = await parseBatch([['a.h', single]]);
  assert.equal(fnOf(parsed, 'my_signal')?.retHexType, FUNC_PTR_1, 'signal return handler_t must keep FUNC_PTR kindTag');
  assert.equal(fnOf(parsed, 'my_signal')?.paramHexTypes[1], FUNC_PTR_1, 'signal handler_t param must keep FUNC_PTR kindTag');
  assert.equal(fnOf(parsed, 'my_qsort')?.paramHexTypes[1], FUNC_PTR_1, 'qsort cmp_t param must not become int32_t*');
  assert.equal(fnOf(parsed, 'sink_direct')?.paramHexTypes[0], FUNC_PTR_1, 'direct funcptr control unchanged');
  assert.equal(fnOf(parsed, 'sink_named')?.paramHexTypes[0], FUNC_PTR_1, 'named handler_t param must keep FUNC_PTR');
  assert.equal(fnOf(parsed, 'get_handler')?.retHexType, FUNC_PTR_1, 'named handler_t return must keep FUNC_PTR');
  assert.equal(fnOf(parsed, 'use_cmp')?.paramHexTypes[0], FUNC_PTR_1, 'named cmp_t param must keep FUNC_PTR');
  assert.equal(fnOf(parsed, 'sink_ecb')?.paramHexTypes[0], FUNC_PTR_1, 'enum-base ecb_t param must keep FUNC_PTR, not enum scalar ptr');
  assert.equal(fnOf(parsed, 'get_ecb')?.retHexType, FUNC_PTR_1, 'enum-base ecb_t return must keep FUNC_PTR');
  assert.equal(fnOf(parsed, 'sink_dir_ecb')?.paramHexTypes[0], FUNC_PTR_1, 'direct enum-base funcptr control');
  assert.equal(fnOf(parsed, 'sink_scb')?.paramHexTypes[0], FUNC_PTR_1, 'struct-base scb_t param must keep FUNC_PTR, not struct ptr');
  assert.equal(fnOf(parsed, 'get_scb')?.retHexType, FUNC_PTR_1, 'struct-base scb_t return must keep FUNC_PTR');
  assert.equal(fnOf(parsed, 'sink_dir_scb')?.paramHexTypes[0], FUNC_PTR_1, 'direct struct-base funcptr control');
  assert.equal(fnOf(parsed, 'sink_h3')?.paramHexTypes[0], FUNC_PTR_1, 'chained typedef h3_t -> h2_t -> handler_t must keep FUNC_PTR');
  assert.equal(fnOf(parsed, 'sink_ptr')?.paramHexTypes[0], FUNC_PTR_2, 'handler_t* must be FUNC_PTR at depth 2');
  assert.equal(fnOf(parsed, 'sink_arrparam')?.paramHexTypes[0], FUNC_PTR_2, 'decayed handler_t[4] param must be FUNC_PTR at depth 2');
  assert.equal(fnOf(parsed, 'sink_const')?.paramHexTypes[0], 0x690001, 'const handler_t must keep FUNC_PTR kindTag and const bit');
  for (const member of ['h', 'direct', 'ecb', 'ecb2']) {
    assert.equal(memberOf(parsed, 'Ops', member)?.hexType, FUNC_PTR_1, `Ops.${member} must keep FUNC_PTR kindTag`);
  }
  assert.equal(memberOf(parsed, 'Ops', 'ip')?.hexType, 0x10007, 'Ops.ip genuine int* field must stay a data pointer');
  assert.equal(memberOf(parsed, 'ArrOps', 'hs')?.hexType, FUNC_PTR_1, 'ArrOps.hs handler_t[4] field must keep FUNC_PTR');
  assert.equal(memberOf(parsed, 'ArrOps', 'hs')?.size, 32, 'ArrOps.hs must keep 4-pointer array size');
  assert.equal(memberOf(parsed, 'SA', 'hs')?.hexType, FUNC_PTR_1, 'handler_arr_t field must keep FUNC_PTR');
  assert.equal(memberOf(parsed, 'SA', 'hs')?.size, 32, 'handler_arr_t array-of-funcptr typedef field must keep size 32');
  assert.equal(memberOf(parsed, 'SA2', 'f')?.size, 32, 'intp_arr_t array-of-data-pointer typedef field must keep size 32');
  assert.equal(kindOf(memberOf(parsed, 'SA2', 'f')?.hexType), HEX_KIND.SCALAR, 'intp_arr_t field must stay a data pointer');
  assert.equal(memberOf(parsed, 'SA3', 'f')?.size, 8, 'pointer-to-array typedef field must stay a single pointer');
  assert.equal(fnOf(parsed, 'sink_arrp')?.paramHexTypes[0], 0x10007, 'pointer-to-array typedef param must stay a data pointer');
  // Genuine data pointers stay data pointers (no FUNC_PTR anywhere).
  assert.equal(fnOf(parsed, 'sink_intp')?.paramHexTypes[0], 0x10007, 'intp_t must stay int*');
  assert.equal(fnOf(parsed, 'sink_intpp')?.paramHexTypes[0], 0x20007, 'intp_t* must stay int**');
  const epParam = fnOf(parsed, 'sink_ep')?.paramHexTypes[0];
  assert.equal(kindOf(epParam), HEX_KIND.SCALAR, 'ep_t enum* typedef must stay a scalar data pointer');
  assert.equal(depthOf(epParam), 1);
  assert.notEqual(baseOf(epParam), TIL_PRIM.VOID, 'ep_t must keep its enum TID base');
  const spParam = fnOf(parsed, 'sink_sp')?.paramHexTypes[0];
  assert.equal(kindOf(spParam), HEX_KIND.STRUCT, 'sp_t struct* typedef must stay a struct data pointer');
  assert.equal(depthOf(spParam), 1);
  assert.equal(baseOf(spParam), parsed.structLayouts.find((l) => l.name === 'S')?.tid, 'sp_t must keep struct S TID');

  // Nested declaration origins: cbA_t/cbB_t are funcptr typedefs whose
  // nested `enum E*` parameter belongs to the typedef's declaring unit.
  // Both units (and a co-visible includer) publish FUNC_PTR slots, and
  // the nested param bindings keep their own declaration-unit reps.
  const aUnit = 'enum E : unsigned char { A = 1 };\ntypedef int (*cbA_t)(enum E *);\nvoid sinkA(cbA_t cb);\ncbA_t getA(void);\n';
  const bUnit = 'enum E : unsigned long long { BB = 8 };\ntypedef int (*cbB_t)(enum E *);\nvoid sinkB(cbB_t cb);\ncbB_t getB(void);\n';
  const twoUnit = await parseBatch([['a.h', aUnit], ['b.h', bUnit]]);
  for (const name of ['sinkA', 'sinkB']) assert.equal(fnOf(twoUnit, name)?.paramHexTypes[0], FUNC_PTR_1, `${name} cb param must keep FUNC_PTR`);
  for (const name of ['getA', 'getB']) assert.equal(fnOf(twoUnit, name)?.retHexType, FUNC_PTR_1, `${name} cb return must keep FUNC_PTR`);
  const withIncluder = await parseBatch([['a.h', aUnit], ['b.h', bUnit], ['c.h', '#include "a.h"\n#include "b.h"\nvoid sinkC(cbA_t cb);\nvoid sinkC2(cbB_t cb);\n']]);
  assert.equal(fnOf(withIncluder, 'sinkC')?.paramHexTypes[0], FUNC_PTR_1, 'includer use of cbA_t must keep FUNC_PTR');
  assert.equal(fnOf(withIncluder, 'sinkC2')?.paramHexTypes[0], FUNC_PTR_1, 'includer use of cbB_t must keep FUNC_PTR');
  assert.equal(fnOf(withIncluder, 'sinkA')?.paramHexTypes[0], FUNC_PTR_1, 'a.h own-unit use must survive co-visible includer');
  const scoped = parseLocalTypesHeader(aUnit + '\n' + bUnit, {
    sourceUnitScopes: [
      { startLine: 1, scopeId: 0 },
      { startLine: aUnit.split('\n').length + 1, scopeId: 1 },
    ],
    unitIncludedBy: [new Set([0]), new Set([1])],
  });
  for (const [tdName, expectedSize, expectedItem] of [['cbA_t', 1, 'A'], ['cbB_t', 8, 'BB']]) {
    const td = scoped.typedefs.get(tdName);
    const tdBinding = scoped.refBindings.get(td);
    assert.equal(tdBinding?.kind, 'funcptr', `${tdName} target binding must be the funcptr binding`);
    assert.equal(tdBinding?.ptrDelta, 1);
    const nested = td?.funcParams?.params?.[0]?.type;
    const nestedBinding = scoped.refBindings.get(nested);
    assert.equal(nestedBinding?.kind, 'enum', `${tdName} nested enum E* param must bind as enum`);
    assert.equal(nestedBinding?.rep?.def?.size, expectedSize, `${tdName} nested param must keep declaration-unit rep width`);
    assert.deepEqual(nestedBinding?.rep?.items?.map((it) => it.name), [expectedItem], `${tdName} nested param must keep declaration-unit enumerators`);
  }
  assert.equal(compileParsedHeaderToIr(scoped).functions.find((f) => f.name === 'sinkA')?.paramHexTypes[0], FUNC_PTR_1);

  // Conflicting same-name typedefs (funcptr vs data) in a co-visible
  // includer stay fail-closed: includer by-value use withheld, pointer
  // degrades to opaque void*; each own-unit use keeps its own type.
  const conflict = await parseBatch([
    ['a.h', 'typedef void (*CB_t)(int);\nvoid sinkA(CB_t cb);\nCB_t getA(void);\n'],
    ['b.h', 'typedef int CB_t;\nvoid sinkB(CB_t x);\nCB_t getB(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nvoid sinkC(CB_t cb);\nCB_t getC(void);\nvoid sinkCp(CB_t *p);\n'],
  ]);
  assert.equal(fnOf(conflict, 'sinkA')?.paramHexTypes[0], FUNC_PTR_1, 'own-unit funcptr CB_t must keep FUNC_PTR');
  assert.equal(fnOf(conflict, 'getA')?.retHexType, FUNC_PTR_1);
  assert.equal(fnOf(conflict, 'sinkB')?.paramHexTypes[0], TIL_PRIM.I32, 'own-unit data CB_t must stay int');
  assert.equal(fnOf(conflict, 'sinkC'), undefined, 'co-visible conflicting CB_t by-value use must be withheld');
  assert.equal(fnOf(conflict, 'getC'), undefined, 'co-visible conflicting CB_t return must be withheld');
  assert.equal(fnOf(conflict, 'sinkCp')?.paramHexTypes[0], 0x10001, 'co-visible conflicting CB_t* must degrade to opaque void*');

  // Genuinely reachable, correctly typed va_list controls publish as
  // the struct type (same-unit and through a valid include) — not
  // dropped, not fabricated void.
  const vaLayout = 'struct __va_list_tag { int gp; int fp; void *ov; };\ntypedef struct __va_list_tag va_list;\n';
  const vaSame = await parseBatch([['v.h', vaLayout + 'int my_vfwprintf(const void *s, va_list ap);\nva_list get_va(void);\n']]);
  const vaTid = vaSame.structLayouts.find((l) => l.name === '__va_list_tag')?.tid;
  assert.ok(vaTid, 'reachable __va_list_tag layout must publish');
  assert.equal(kindOf(fnOf(vaSame, 'my_vfwprintf')?.paramHexTypes[1]), HEX_KIND.STRUCT, 'reachable va_list param must be struct-typed');
  assert.equal(baseOf(fnOf(vaSame, 'my_vfwprintf')?.paramHexTypes[1]), vaTid);
  assert.equal(depthOf(fnOf(vaSame, 'my_vfwprintf')?.paramHexTypes[1]), 0);
  assert.equal(fnOf(vaSame, 'get_va')?.retHexType, vaTid & 0xffff | (HEX_KIND.STRUCT << 21), 'reachable va_list return must be struct-typed');
  const vaInc = await parseBatch([['a.h', vaLayout], ['b.h', '#include "a.h"\nint my_v2(void *s, va_list ap);\n']]);
  assert.equal(baseOf(fnOf(vaInc, 'my_v2')?.paramHexTypes[1]), vaInc.structLayouts.find((l) => l.name === '__va_list_tag')?.tid, 'included reachable va_list must publish as struct');

  // Cross-unit unbound va_list (wchar+stdio analogue): w.h by-value
  // va_list uses have only s.h's degenerate self-typedef candidate,
  // invisible to w.h — withheld, never fabricated void. s.h own-unit
  // use keeps its pre-existing legacy publication (separate issue).
  const vaCross = await parseBatch([
    ['w.h', 'int my_vfwprintf(const void *s, va_list ap);\nint my_vwscanf(const void *s, va_list ap);\n'],
    ['s.h', 'typedef va_list va_list;\nint my_stdio_vprintf(const void *s, va_list ap);\n'],
  ]);
  assert.equal(fnOf(vaCross, 'my_vfwprintf'), undefined, 'cross-unit unbound va_list by-value use must not publish fabricated void');
  assert.equal(fnOf(vaCross, 'my_vwscanf'), undefined, 'cross-unit unbound va_list by-value use must not publish fabricated void');
  assert.ok(fnOf(vaCross, 'my_stdio_vprintf'), 'same-unit legacy va_list path is unchanged (separate pre-existing issue)');
});

// PRRT_kwDOTzQT387CHCvj (#9993-typedef-semantic): two visible typedefs
// with the same spelling `typedef enum E T;` may denote different enum
// types in their own declaration units. Concrete failing input on
// c83f34df/e604eaf69: a.h conditionally defines
// `enum E:unsigned char{A=1}`, b.h defines
// `enum E:unsigned long long{B=2}`, both `typedef enum E T;`, and c.h
// includes both declaring `T fc(void);` — fc published the 8-bit rep
// because only binds[0] was resolved. Expected: each candidate resolves
// at its declaration unit; differing enum width/items, ptrDepth,
// arrayLen, or const makes the shared use uncertain (by-value withheld,
// pointer opaque void*), uniquely visible fa/fb keep their own types,
// and genuinely identical candidates (incl. bare-`E` spelling) publish.
// This test FAILS on c83f34df and passes on the fix.
test('co-visible typedef candidates resolve semantically per declaration scope (#9993-typedef-semantic CHCvj)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS, TIL_PRIM } = await import('../js/analysis/types/core/til-lite-data.js');
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs.map(([path, content]) => ({ path, content })), { compress: false });
    const merged = { functions: [], structLayouts: [], types: [], enums: [] };
    for (const pack of res.packs) {
      const parsed = parseTil1Buffer(pack.tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: pack.typeCount });
      merged.functions.push(...parsed.functions);
      merged.structLayouts.push(...parsed.structLayouts);
      merged.types.push(...parsed.types);
      merged.enums.push(...parsed.enums);
    }
    return merged;
  };
  const fnOf = (parsed, name) => parsed.functions.find((f) => f.name === name);
  const retTid = (parsed, name) => fnOf(parsed, name)?.retHexType & 0xffff;
  const bitsOf = (parsed, name) => parsed.types.find((t) => t.tid === retTid(parsed, name))?.bits;

  const conflict = await parseBatch([
    ['a.h', '#ifdef X\nenum E : unsigned char { A = 1 };\n#endif\ntypedef enum E T;\nT fa(void);\n'],
    ['b.h', 'enum E : unsigned long long { B = 2 };\ntypedef enum E T;\nT fb(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nT fc(void);\nT *fcp(void);\nvoid useT(T x);\n'],
  ]);
  assert.equal(bitsOf(conflict, 'fa'), 8, 'a.h uniquely visible T must keep the unsigned char enum');
  assert.equal(bitsOf(conflict, 'fb'), 64, 'b.h uniquely visible T must keep the unsigned long long enum');
  assert.notEqual(retTid(conflict, 'fa'), retTid(conflict, 'fb'), 'independent enum reps must not merge');
  assert.equal(fnOf(conflict, 'fc'), undefined, 'co-visible conflicting T return must be withheld, not guessed 8-bit');
  assert.equal(fnOf(conflict, 'useT'), undefined, 'co-visible conflicting T by-value param must be withheld');
  assert.equal(fnOf(conflict, 'fcp')?.retHexType, 0x10001, 'co-visible conflicting T* must degrade to opaque void*');

  const identical = await parseBatch([
    ['a.h', 'enum E : unsigned char { A = 1 };\ntypedef enum E T;\nT fa(void);\n'],
    ['b.h', 'enum E : unsigned char { A = 1 };\ntypedef E T;\nT fb(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nT fc(void);\nvoid useT(T x);\n'],
  ]);
  assert.equal(retTid(identical, 'fc'), retTid(identical, 'fa'), 'genuinely identical enum typedef candidates must publish from the includer');
  assert.equal(retTid(identical, 'fc'), retTid(identical, 'fb'));
  assert.equal(bitsOf(identical, 'fc'), 8);
  assert.equal(fnOf(identical, 'useT')?.paramHexTypes[0], fnOf(identical, 'fc')?.retHexType);

  const diffItems = await parseBatch([
    ['a.h', 'enum E : unsigned char { A = 1 };\ntypedef enum E T;\nT fa(void);\n'],
    ['b.h', 'enum E : unsigned char { BB = 2 };\ntypedef enum E T;\nT fb(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nT fc(void);\nT *fcp(void);\n'],
  ]);
  assert.ok(fnOf(diffItems, 'fa') && fnOf(diffItems, 'fb'), 'uniquely visible diff-items typedefs must publish');
  assert.equal(fnOf(diffItems, 'fc'), undefined, 'same-width diff-items enum typedefs must not guess');
  assert.equal(fnOf(diffItems, 'fcp')?.retHexType, 0x10001);

  const ptrConflict = await parseBatch([
    ['a.h', 'typedef int *T;\nT fa(void);\n'],
    ['b.h', 'typedef int T;\nT fb(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nvoid useT(T x);\nT *get(void);\n'],
  ]);
  assert.equal(fnOf(ptrConflict, 'fa')?.retHexType, 0x10007, 'a.h int* T must publish in its own unit');
  assert.equal(fnOf(ptrConflict, 'fb')?.retHexType, TIL_PRIM.I32, 'b.h int T must publish in its own unit');
  assert.equal(fnOf(ptrConflict, 'useT'), undefined, 'ptrDepth-conflicting T by-value use must be withheld');
  assert.equal(fnOf(ptrConflict, 'get')?.retHexType, 0x10001, 'ptrDepth-conflicting T* must degrade to opaque void*');

  const constConflict = await parseBatch([
    ['a.h', 'typedef const int T;\n'],
    ['b.h', 'typedef int T;\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nvoid useT(T x);\n'],
  ]);
  assert.equal(fnOf(constConflict, 'useT'), undefined, 'const-conflicting T by-value use must be withheld');

  const arrayConflict = await parseBatch([
    ['a.h', 'typedef int T[4];\nstruct WA { T v; };\n'],
    ['b.h', 'typedef int T[8];\nstruct WB { T v; };\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nstruct WC { T v; };\n'],
  ]);
  assert.equal(arrayConflict.structLayouts.find((l) => l.name === 'WA')?.totalSize, 16, 'a.h T[4] must publish in its own unit');
  assert.equal(arrayConflict.structLayouts.find((l) => l.name === 'WB')?.totalSize, 32, 'b.h T[8] must publish in its own unit');
  assert.equal(arrayConflict.structLayouts.find((l) => l.name === 'WC'), undefined, 'arrayLen-conflicting T struct use must be withheld');

  const arrayIdentical = await parseBatch([
    ['a.h', 'typedef int T[4];\nstruct WA { T v; };\n'],
    ['b.h', 'typedef int T[4];\nstruct WB { T v; };\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nstruct WC { T v; };\n'],
  ]);
  assert.equal(arrayIdentical.structLayouts.find((l) => l.name === 'WC')?.totalSize, 16, 'genuinely identical array typedef candidates must publish');
});

// PRRT_kwDOTzQT387CHCvp (#9993-direct-funcptr-depth): a direct funcptr
// declarator's external depth must not include its return type's depth.
// Concrete failing input on c83f34df/e604eaf69:
// `typedef int *P; void use(P (*cb)(void));` published 0x620001 because
// resolveRefBinding added P's ptrDelta (1) to cb's own fp depth (1).
// Expected: direct `P (*cb)`, `handler_t (*cb)`, `P (**cb)` and
// pointer-returning funcptr aliases publish at their external depth
// (0x610001 / 0x620001), handler_t* stays 0x620001, cb_t* stays
// 0x620001, and chained aliases keep the distinction at every link.
// This test FAILS on c83f34df and passes on the fix.
test('direct funcptr depth excludes pointer-valued return depth (#9993-direct-funcptr-depth CHCvp)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { parseLocalTypesHeader, compileParsedHeaderToIr } = await import('../js/analysis/types/core/c11-header-parser.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const FUNC_PTR_1 = 0x610001;
  const FUNC_PTR_2 = 0x620001;
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs.map(([path, content]) => ({ path, content })), { compress: false });
    const merged = { functions: [], structLayouts: [], types: [], enums: [] };
    for (const pack of res.packs) {
      const parsed = parseTil1Buffer(pack.tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: pack.typeCount });
      merged.functions.push(...parsed.functions);
      merged.structLayouts.push(...parsed.structLayouts);
      merged.types.push(...parsed.types);
      merged.enums.push(...parsed.enums);
    }
    return merged;
  };
  const fnOf = (parsed, name) => parsed.functions.find((f) => f.name === name);
  const param0 = (parsed, name) => fnOf(parsed, name)?.paramHexTypes[0];
  const memberOf = (parsed, layout, member) => parsed.structLayouts.find((l) => l.name === layout)?.members.find((m) => m.name === member);

  const src = [
    'typedef int *P;',
    'typedef void (*handler_t)(int);',
    'typedef P (*cb_t)(void);',
    'typedef cb_t alias_t;',
    'typedef alias_t alias2_t;',
    'enum E : unsigned char { EA1 };',
    'typedef enum E *EP;',
    'void use(P (*cb)(void));',
    'void use_pp(P (**cb)(void));',
    'void use_handler_ret(handler_t (*cb)(void));',
    'void use_alias_ret(alias_t (*cb)(void));',
    'void use_ep_ret(EP (*cb)(void));',
    'void use_direct_ptr_ret(int * (*cb)(void));',
    'void sink_cb(cb_t cb);',
    'cb_t get_cb(void);',
    'void sink_cb_ptr(cb_t *p);',
    'void sink_alias(alias_t cb);',
    'void sink_alias_ptr(alias_t *p);',
    'void sink_alias2(alias2_t cb);',
    'alias_t get_alias(void);',
    'void sink_named(handler_t cb);',
    'void sink_ptr(handler_t *p);',
    'void sink_pp(handler_t **p);',
    'handler_t *get_handler_ptr(void);',
    'void sink_arr_cb(P (*cbs[2])(void));',
    'void sink_arr_named(cb_t cbs[2]);',
    'struct Ops { P (*cb)(void); cb_t cb2; alias_t cb3; handler_t h; handler_t *hp; P *pp; };',
  ].join('\n');
  const parsed = await parseBatch([['a.h', src]]);
  assert.equal(param0(parsed, 'use'), FUNC_PTR_1, 'P (*cb)(void) must be one external funcptr depth, not P depth + fp depth');
  assert.equal(param0(parsed, 'use_pp'), FUNC_PTR_2, 'P (**cb)(void) must be external depth 2');
  assert.equal(param0(parsed, 'use_handler_ret'), FUNC_PTR_1, 'funcptr returning handler_t must be external depth 1');
  assert.equal(param0(parsed, 'use_alias_ret'), FUNC_PTR_1, 'funcptr returning a funcptr alias must be external depth 1');
  assert.equal(param0(parsed, 'use_ep_ret'), FUNC_PTR_1, 'funcptr returning enum* typedef must be external depth 1');
  assert.equal(param0(parsed, 'use_direct_ptr_ret'), FUNC_PTR_1, 'direct int*(*cb)(void) control stays depth 1');
  assert.equal(param0(parsed, 'sink_cb'), FUNC_PTR_1, 'cb_t (funcptr returning P) must be depth 1');
  assert.equal(fnOf(parsed, 'get_cb')?.retHexType, FUNC_PTR_1);
  assert.equal(param0(parsed, 'sink_cb_ptr'), FUNC_PTR_2, 'cb_t* must stay depth 2');
  assert.equal(param0(parsed, 'sink_alias'), FUNC_PTR_1, 'alias of pointer-returning funcptr must be depth 1');
  assert.equal(param0(parsed, 'sink_alias_ptr'), FUNC_PTR_2, 'alias_t* must stay depth 2');
  assert.equal(param0(parsed, 'sink_alias2'), FUNC_PTR_1, 'chained alias alias2_t must be depth 1');
  assert.equal(fnOf(parsed, 'get_alias')?.retHexType, FUNC_PTR_1);
  assert.equal(param0(parsed, 'sink_named'), FUNC_PTR_1, 'named handler_t stays depth 1');
  assert.equal(param0(parsed, 'sink_ptr'), FUNC_PTR_2, 'handler_t* stays two');
  assert.equal(param0(parsed, 'sink_pp'), 0x630001, 'handler_t** stays three');
  assert.equal(fnOf(parsed, 'get_handler_ptr')?.retHexType, FUNC_PTR_2, 'handler_t* return stays depth 2');
  assert.equal(param0(parsed, 'sink_arr_cb'), FUNC_PTR_2, 'decayed array of P-returning funcptrs is depth 2');
  assert.equal(param0(parsed, 'sink_arr_named'), FUNC_PTR_2, 'decayed cb_t[2] param is depth 2');
  for (const member of ['cb', 'cb2', 'cb3', 'h']) {
    assert.equal(memberOf(parsed, 'Ops', member)?.hexType, FUNC_PTR_1, `Ops.${member} must be a single funcptr`);
  }
  assert.equal(memberOf(parsed, 'Ops', 'hp')?.hexType, FUNC_PTR_2, 'Ops.hp handler_t* field must be depth 2');
  assert.equal(memberOf(parsed, 'Ops', 'pp')?.hexType, 0x20007, 'Ops.pp P* field must stay int** data pointer');

  const scoped = parseLocalTypesHeader('typedef int *P;\ntypedef P (*cb_t)(void);\nvoid use(P (*cb)(void));\ncb_t get(void);\nvoid use_ptr(cb_t *p);\n');
  const cbBinding = scoped.refBindings.get(scoped.typedefs.get('cb_t'));
  assert.equal(cbBinding?.kind, 'funcptr', 'cb_t typedef target must bind as funcptr');
  assert.equal(cbBinding?.ptrDelta, 1, 'cb_t binding depth must be its external fp depth, not fp + P depth');
  const useFn = scoped.functions.find((f) => f.name === 'use');
  assert.equal(scoped.refBindings.get(useFn.params[0].type)?.ptrDelta, 1, 'direct P(*cb) binding depth must be 1');
  assert.equal(scoped.refBindings.get(useFn.params[0].type)?.kind, 'funcptr');
  assert.equal(compileParsedHeaderToIr(scoped).functions.find((f) => f.name === 'use')?.paramHexTypes[0], FUNC_PTR_1);
  assert.equal(compileParsedHeaderToIr(scoped).functions.find((f) => f.name === 'use_ptr')?.paramHexTypes[0], FUNC_PTR_2);
});

// PR #9993 case A3 (regression ID #9993-funcptr-param-semantic): identical
// callback typedefs whose parameter is spelled through a declaration-scope
// alias in one unit and directly in the other were withheld from an
// includer that sees both. Concrete failing input on integrated HEAD
// 298671376 (and e604eaf69/c83f34df): a.h `typedef long LI; typedef void
// (*CB)(LI);`, b.h `typedef void (*CB)(long);`, c.h includes both and
// declares `void use(CB); CB get(void);` — use/get were ABSENT, where
// baseline 8e01f482 published both. Expected: semantically identical
// callback params resolve in their declaration scope and publish at
// depth-1 FUNC_PTR (0x610001, 0x620001 for CB*), while conflicting
// callback params (different enum identities, pointer depth, const,
// array length, chained ultimate params, or an unresolvable param type)
// stay withheld from the includer (CB* degrades to opaque void*) and
// each own-unit use keeps its own type. This test FAILS on 298671376 and
// passes on the fix.
test('callback typedef params compare by declaration-scope semantics (#9993-funcptr-param-semantic A3)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS } = await import('../js/analysis/types/core/til-lite-data.js');
  const FUNC_PTR_1 = 0x610001;
  const FUNC_PTR_2 = 0x620001;
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs.map(([path, content]) => ({ path, content })), { compress: false });
    const merged = { functions: [], structLayouts: [], types: [], enums: [] };
    for (const pack of res.packs) {
      const parsed = parseTil1Buffer(pack.tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: pack.typeCount });
      merged.functions.push(...parsed.functions);
      merged.structLayouts.push(...parsed.structLayouts);
      merged.types.push(...parsed.types);
      merged.enums.push(...parsed.enums);
    }
    return merged;
  };
  const fnOf = (parsed, name) => parsed.functions.find((f) => f.name === name);
  const param0 = (parsed, name) => fnOf(parsed, name)?.paramHexTypes[0];
  const includer = (body) => '#include "a.h"\n#include "b.h"\n' + body;

  // A3 verbatim: alias-spelled param in a.h vs primitive in b.h.
  const a3 = await parseBatch([
    ['a.h', 'typedef long LI;\ntypedef void (*CB)(LI);\n'],
    ['b.h', 'typedef void (*CB)(long);\n'],
    ['c.h', includer('void use(CB c);\nCB get(void);\nvoid usePtr(CB *c);\nCB *getPtr(void);\n')],
  ]);
  assert.equal(param0(a3, 'use'), FUNC_PTR_1, 'A3 use(CB) must publish at depth-1 FUNC_PTR');
  assert.equal(fnOf(a3, 'get')?.retHexType, FUNC_PTR_1, 'A3 CB get() must publish at depth-1 FUNC_PTR');
  assert.equal(param0(a3, 'usePtr'), FUNC_PTR_2, 'A3 use(CB*) must publish at depth-2 FUNC_PTR');
  assert.equal(fnOf(a3, 'getPtr')?.retHexType, FUNC_PTR_2, 'A3 CB* get() must publish at depth-2 FUNC_PTR');

  // Qualifiers, alias chains, typedef-array params, chained funcptr
  // aliases and identical-enum params spelled differently must still
  // compare equal when their declaration-scope semantics are equal.
  const positives = [
    ['const-ptr', 'typedef long LI;\ntypedef void (*CB)(const LI *);\n', 'typedef void (*CB)(const long *);\n'],
    ['alias-chain', 'typedef long LI;\ntypedef LI LI2;\ntypedef void (*CB)(LI2);\n', 'typedef void (*CB)(signed long);\n'],
    ['array-typedef', 'typedef long A[3];\ntypedef void (*CB)(A);\n', 'typedef long A[3];\ntypedef void (*CB)(A);\n'],
    ['chained-funcptr', 'typedef void (*H)(long);\ntypedef H CB;\n', 'typedef void (*H)(long);\ntypedef H CB;\n'],
    ['enum-alias', 'enum E : unsigned char { A = 1 };\ntypedef enum E ET;\ntypedef void (*CB)(ET);\n', 'enum E : unsigned char { A = 1 };\ntypedef void (*CB)(enum E);\n'],
    ['variadic', 'typedef long LI;\ntypedef void (*CB)(LI, ...);\n', 'typedef void (*CB)(long, ...);\n'],
  ];
  for (const [label, aSrc, bSrc] of positives) {
    const parsed = await parseBatch([
      ['a.h', aSrc],
      ['b.h', bSrc],
      ['c.h', includer('void use(CB c);\nCB get(void);\n')],
    ]);
    assert.equal(param0(parsed, 'use'), FUNC_PTR_1, `${label}: semantically identical CB must publish from includer`);
    assert.equal(fnOf(parsed, 'get')?.retHexType, FUNC_PTR_1, `${label}: CB return must publish from includer`);
  }

  // Conflicting callback params must remain withheld from the includer
  // (CB* degrades to opaque void*); no blank syntactic shortcut may
  // equate them. Own-unit uses are exercised in the enum-width case.
  const negatives = [
    ['param-ptr-depth', 'typedef long LI;\ntypedef void (*CB)(LI);\n', 'typedef void (*CB)(long *);\n'],
    ['param-const', 'typedef void (*CB)(const long);\n', 'typedef void (*CB)(long);\n'],
    ['param-array-len', 'typedef long A[3];\ntypedef void (*CB)(A);\n', 'typedef long A[4];\ntypedef void (*CB)(A);\n'],
    ['chained-param', 'typedef void (*H)(long);\ntypedef H CB;\n', 'typedef void (*H)(int);\ntypedef H CB;\n'],
    ['enum-items', 'enum E : unsigned char { A = 1 };\ntypedef void (*CB)(enum E);\n', 'enum E : unsigned char { BB = 2 };\ntypedef void (*CB)(enum E);\n'],
    ['variadic-vs-fixed', 'typedef void (*CB)(long, ...);\n', 'typedef void (*CB)(long);\n'],
    ['unknown-param', 'typedef void (*CB)(Mystery);\n', 'typedef void (*CB)(Mystery);\n'],
  ];
  for (const [label, aSrc, bSrc] of negatives) {
    const parsed = await parseBatch([
      ['a.h', aSrc],
      ['b.h', bSrc],
      ['c.h', includer('void use(CB c);\nCB get(void);\nvoid usePtr(CB *c);\n')],
    ]);
    assert.equal(fnOf(parsed, 'use'), undefined, `${label}: conflicting CB param must withhold includer use`);
    assert.equal(fnOf(parsed, 'get'), undefined, `${label}: conflicting CB param must withhold includer return`);
    assert.equal(param0(parsed, 'usePtr'), 0x10001, `${label}: conflicting CB* must degrade to opaque void*`);
  }

  // Different enum identities (width and enumerators) in callback params.
  const enumConflict = await parseBatch([
    ['a.h', 'enum E : unsigned char { A = 1 };\ntypedef void (*CB)(enum E);\nvoid useA(CB c);\n'],
    ['b.h', 'enum E : unsigned long long { B = 2 };\ntypedef void (*CB)(enum E);\nvoid useB(CB c);\n'],
    ['c.h', includer('void use(CB c);\nCB get(void);\nvoid usePtr(CB *c);\n')],
  ]);
  assert.equal(param0(enumConflict, 'useA'), FUNC_PTR_1, 'a.h own-unit CB use must keep FUNC_PTR');
  assert.equal(param0(enumConflict, 'useB'), FUNC_PTR_1, 'b.h own-unit CB use must keep FUNC_PTR');
  assert.equal(fnOf(enumConflict, 'use'), undefined, 'different-enum-identity CB params must withhold includer use');
  assert.equal(fnOf(enumConflict, 'get'), undefined, 'different-enum-identity CB params must withhold includer return');
  assert.equal(param0(enumConflict, 'usePtr'), 0x10001, 'different-enum-identity CB* must degrade to opaque void*');
});

// Regression ID: PR #9993 thread PRRT_kwDOTzQT387CHCvf —
// `definitionHistory` context-key overwrite loses independent a.h/b.h
// struct/union definitions. Concrete inputs (all via the public
// compileSdkBatch -> parseTil1Buffer surface):
// - same-layout: a.h `struct S{int x;}; struct S fa(void); struct S
//   *fap(void);` + b.h identical S. Expected at c83f34df baseline:
//   fa omitted, fap void* (both failed). Fixed: fa/fb/fap/fbp publish
//   sharing one 4-byte S TID/layout.
// - different layouts: a.h `struct S{char}` vs b.h `struct
//   S{int,int}` (and union analogues). Expected: distinct S TIDs and
//   layouts (1-byte c vs 8-byte a,b), each function bound to its own
//   unit's TID, a.h `struct W{struct S v; struct S w[2];}` size 3
//   referencing the a-side TID.
// - shared includer c.h including both differing headers: only c.h's
//   own by-value ref withheld and pointer degraded to void*;
//   same-layout includer refs stay published on the shared TID.
// - conditional conflicting variants inside a.h only: a.h by-value
//   withheld (pointer retains its own tag TID), independent b.h
//   clean def and its functions stay published.
test('composite definitionHistory retains independent struct/union definitions per unit (#9993 CHCvf)', async () => {
  const { compileSdkBatch } = await import('../js/analysis/types/core/sdk-batch-compiler.js');
  const { parseTil1Buffer } = await import('../js/analysis/types/core/til-binary-compiler.js');
  const { TIL_NS, TIL_PRIM } = await import('../js/analysis/types/core/til-lite-data.js');
  const parseBatch = async (inputs) => {
    const res = await compileSdkBatch(inputs.map(([path, content]) => ({ path, content })), { compress: false });
    return parseTil1Buffer(res.packs[0].tilBytes, { tidBase: TIL_NS.PACK_MIN, tidCap: res.packs[0].typeCount });
  };
  const fnOf = (parsed, name) => parsed.functions.find((f) => f.name === name);
  const retTid = (parsed, name) => fnOf(parsed, name) && (fnOf(parsed, name).retHexType & 0xffff);
  const retDepth = (parsed, name) => (fnOf(parsed, name).retHexType >>> 16) & 7;
  const layoutsOf = (parsed, name) => parsed.structLayouts.filter((l) => l.name === name);
  const typesOf = (parsed, name) => parsed.types.filter((t) => t.name === name);

  // Same-layout independent struct + union: earlier unit keeps its
  // by-value and pointer functions on the shared layout/TID.
  const same = await parseBatch([
    ['a.h', 'struct S { int x; };\nstruct S fa(void);\nstruct S *fap(void);\nvoid fp(struct S s);\nunion U { int x; float y; };\nunion U fau(void);\nunion U *faup(void);\n'],
    ['b.h', 'struct S { int x; };\nstruct S fb(void);\nstruct S *fbp(void);\nunion U { int x; float y; };\nunion U fbu(void);\n'],
  ]);
  assert.equal(typesOf(same, 'S').length, 1, 'identical independent S defs must share one TID');
  assert.equal(typesOf(same, 'S')[0]?.bits, 32);
  assert.equal(layoutsOf(same, 'S').length, 1);
  assert.equal(layoutsOf(same, 'S')[0]?.totalSize, 4);
  assert.deepEqual(layoutsOf(same, 'S')[0]?.members.map((m) => m.name), ['x']);
  assert.ok(fnOf(same, 'fa'), 'a.h by-value struct S function must publish (was omitted at c83f34df)');
  assert.ok(fnOf(same, 'fp'), 'a.h struct S by-value param function must publish');
  assert.equal(retTid(same, 'fa'), retTid(same, 'fb'), 'same-layout fa/fb must share the S TID');
  assert.equal(retTid(same, 'fap'), retTid(same, 'fa'), 'a.h struct S* must keep the S TID (was void* at c83f34df)');
  assert.equal(retDepth(same, 'fap'), 1);
  assert.equal(retTid(same, 'fbp'), retTid(same, 'fa'));
  assert.equal(fnOf(same, 'fp').paramHexTypes[0] & 0xffff, retTid(same, 'fa'));
  assert.equal(typesOf(same, 'U').length, 1, 'identical independent U defs must share one TID');
  assert.equal(layoutsOf(same, 'U')[0]?.totalSize, 4);
  assert.deepEqual(layoutsOf(same, 'U')[0]?.members.map((m) => m.name), ['x', 'y']);
  assert.ok(fnOf(same, 'fau'), 'a.h by-value union U function must publish (was omitted at c83f34df)');
  assert.equal(retTid(same, 'fau'), retTid(same, 'fbu'));
  assert.equal(retTid(same, 'faup'), retTid(same, 'fau'), 'a.h union U* must keep the U TID (was void* at c83f34df)');
  assert.equal(retDepth(same, 'faup'), 1);

  // Different independent layouts: distinct TIDs, sizes and member
  // layouts per unit; nested composite uses its own unit's S.
  const diff = await parseBatch([
    ['a.h', 'struct S { char c; };\nstruct S fa(void);\nstruct S *fap(void);\nstruct W { struct S v; struct S w[2]; };\nstruct W fw(void);\nunion U { char c; };\nunion U fau(void);\n'],
    ['b.h', 'struct S { int a; int b; };\nstruct S fb(void);\nstruct S *fbp(void);\nunion U { long long a; long long b; };\nunion U fbu(void);\n'],
  ]);
  const aSTid = retTid(diff, 'fa');
  const bSTid = retTid(diff, 'fb');
  assert.ok(aSTid && bSTid && aSTid !== bSTid, 'different-layout S defs must allocate distinct TIDs');
  assert.equal(typesOf(diff, 'S').length, 2);
  assert.equal(diff.types.find((t) => t.tid === aSTid)?.bits, 8, 'a-side S must keep its 1-byte type');
  assert.equal(diff.types.find((t) => t.tid === bSTid)?.bits, 64, 'b-side S must keep its 8-byte type');
  assert.equal(layoutsOf(diff, 'S').find((l) => l.tid === aSTid)?.totalSize, 1);
  assert.deepEqual(layoutsOf(diff, 'S').find((l) => l.tid === aSTid)?.members.map((m) => m.name), ['c']);
  assert.equal(layoutsOf(diff, 'S').find((l) => l.tid === bSTid)?.totalSize, 8);
  assert.deepEqual(layoutsOf(diff, 'S').find((l) => l.tid === bSTid)?.members.map((m) => m.name), ['a', 'b']);
  assert.equal(retTid(diff, 'fap'), aSTid, 'a.h S* must point at the a-side TID');
  assert.equal(retDepth(diff, 'fap'), 1);
  assert.equal(retTid(diff, 'fbp'), bSTid, 'b.h S* must point at the b-side TID');
  const wLayout = layoutsOf(diff, 'W').find((l) => l.tid === retTid(diff, 'fw'));
  assert.equal(wLayout?.totalSize, 3, 'W must use the 1-byte a-side S three times');
  assert.equal(wLayout?.members[0]?.hexType & 0xffff, aSTid, 'W.v must reference the a-side S TID');
  assert.equal(wLayout?.members[1]?.offset, 1);
  const aUTid = retTid(diff, 'fau');
  const bUTid = retTid(diff, 'fbu');
  assert.ok(aUTid && bUTid && aUTid !== bUTid, 'different-layout U defs must allocate distinct TIDs');
  assert.equal(layoutsOf(diff, 'U').find((l) => l.tid === aUTid)?.totalSize, 1);
  assert.equal(layoutsOf(diff, 'U').find((l) => l.tid === bUTid)?.totalSize, 8);

  // Typedefs to the composite resolve per declaring unit.
  const tdSame = await parseBatch([
    ['a.h', 'struct S { int x; };\ntypedef struct S TS;\nTS fa(void);\nTS *fap(void);\n'],
    ['b.h', 'struct S { int x; };\ntypedef struct S TS;\nTS fb(void);\n'],
  ]);
  assert.ok(fnOf(tdSame, 'fa') && fnOf(tdSame, 'fb'), 'same-layout typedef-to-struct functions must publish');
  assert.equal(retTid(tdSame, 'fa'), retTid(tdSame, 'fb'));
  assert.equal(retTid(tdSame, 'fap'), retTid(tdSame, 'fa'));
  const tdDiff = await parseBatch([
    ['a.h', 'struct S { char c; };\ntypedef struct S TS;\nTS fa(void);\n'],
    ['b.h', 'struct S { int a; int b; };\ntypedef struct S TS;\nTS fb(void);\n'],
  ]);
  assert.notEqual(retTid(tdDiff, 'fa'), retTid(tdDiff, 'fb'), 'different-layout typedef-to-struct must keep per-unit TIDs');
  assert.equal(tdDiff.types.find((t) => t.tid === retTid(tdDiff, 'fa'))?.bits, 8);
  assert.equal(tdDiff.types.find((t) => t.tid === retTid(tdDiff, 'fb'))?.bits, 64);

  // Shared includer: differing layouts -> only the includer's own
  // refs are uncertain; same layouts -> includer refs stay valid.
  const sharedDiff = await parseBatch([
    ['a.h', 'struct S { char c; };\nstruct S fa(void);\n'],
    ['b.h', 'struct S { int a; int b; };\nstruct S fb(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nstruct S fc(void);\nstruct S *fcp(void);\n'],
  ]);
  assert.ok(fnOf(sharedDiff, 'fa') && fnOf(sharedDiff, 'fb'), 'own-unit refs must survive a co-visible includer');
  assert.equal(fnOf(sharedDiff, 'fc'), undefined, 'includer by-value ref seeing both layouts must be withheld');
  assert.equal(retTid(sharedDiff, 'fcp'), TIL_PRIM.VOID, 'includer pointer ref seeing both layouts must degrade to void*');
  assert.equal(retDepth(sharedDiff, 'fcp'), 1);
  const sharedSame = await parseBatch([
    ['a.h', 'struct S { int x; };\nstruct S fa(void);\n'],
    ['b.h', 'struct S { int x; };\nstruct S fb(void);\n'],
    ['c.h', '#include "a.h"\n#include "b.h"\nstruct S fc(void);\nstruct S *fcp(void);\n'],
  ]);
  assert.equal(retTid(sharedSame, 'fc'), retTid(sharedSame, 'fa'), 'identical-layout includer ref must stay published');
  assert.equal(retTid(sharedSame, 'fcp'), retTid(sharedSame, 'fa'));
  const onlyA = await parseBatch([
    ['a.h', 'struct S { char c; };\nstruct S fa(void);\n'],
    ['b.h', 'struct S { int a; int b; };\nstruct S fb(void);\n'],
    ['c.h', '#include "a.h"\nstruct S fc(void);\nstruct S *fcp(void);\nstruct W { struct S v; };\nstruct W fw(void);\n'],
  ]);
  assert.equal(retTid(onlyA, 'fc'), retTid(onlyA, 'fa'), 'includer of a.h only must bind the a-side S');
  assert.equal(retTid(onlyA, 'fcp'), retTid(onlyA, 'fa'));
  assert.equal(layoutsOf(onlyA, 'W').find((l) => l.tid === retTid(onlyA, 'fw'))?.totalSize, 1, 'includer W must use the a-side 1-byte S');

  // Conditional checks preserved, scoped per unit: conflicting
  // variants inside a.h withhold a.h by-value (pointer keeps the
  // a-side tag TID) while clean independent b.h stays published;
  // same-layout conditional variants in one unit stay published.
  const conditional = await parseBatch([
    ['a.h', '#ifdef X\nstruct S { int x; };\n#else\nstruct S { char c; };\n#endif\nstruct S fa(void);\nstruct S *fap(void);\n'],
    ['b.h', 'struct S { int x; };\nstruct S fb(void);\n'],
  ]);
  assert.equal(fnOf(conditional, 'fa'), undefined, 'conditional-conflicting a.h by-value ref must stay withheld');
  assert.ok(fnOf(conditional, 'fb'), 'clean b.h def must not be poisoned by a.h conditional variants');
  assert.equal(layoutsOf(conditional, 'S').find((l) => l.tid === retTid(conditional, 'fb'))?.totalSize, 4);
  assert.ok(fnOf(conditional, 'fap'), 'a.h pointer to conditional struct must survive');
  assert.notEqual(retTid(conditional, 'fap'), retTid(conditional, 'fb'), 'a.h pointer must keep its own (unknown-layout) S TID');
  const conditionalSame = await parseBatch([
    ['a.h', '#ifdef X\nstruct S { int x; };\n#else\nstruct S { int x; };\n#endif\nstruct S fa(void);\n'],
  ]);
  assert.ok(fnOf(conditionalSame, 'fa'), 'same-layout conditional variants must stay published');
  assert.equal(layoutsOf(conditionalSame, 'S')[0]?.totalSize, 4);
});
