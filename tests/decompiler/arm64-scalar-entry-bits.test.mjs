import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { decompileEntry } from '../../tools/validation/phase8/decompile-corpus.mjs';
import { closeFunctionOutput } from '../../js/decompiler/c-output-closure.js';
import { buildSemanticModel } from '../../js/blocks.js';
import { integerSumReduction, lowerAddvCExpr } from '../../js/decompiler/arm64-extra-semantics.js';
import { arm64FmovTransfer } from '../../js/types-legacy.js';
import { packedFmovRegisters } from '../../js/decompile-legacy.js';
import { buildValues, render } from '../../js/expr.js';
import { decompile, decompiledText } from '../../js/decompile-base.js';

function decompileFixture(name, assembly) {
  const entry = decompileEntry({id:name, architectureId:'arm64', representation:'assembly',
    optimization:'O1', function:name, assembly});
  assert.ok(entry.result, entry.failure);
  return closeFunctionOutput(entry.result).pseudocode;
}

function cCompiler() {
  return [process.env.CC, 'clang', 'gcc', 'cc'].filter(Boolean)
    .find(bin => spawnSync(bin, ['--version'], {timeout:2000}).status === 0);
}

function runC(source) {
  const compiler = cCompiler();
  assert.ok(compiler, 'A host C compiler (CC, clang, gcc, or cc) is required to compile and execute these fixtures');
  const dir = mkdtempSync(join(tmpdir(), 'hex-scalar-entry-bits-'));
  try {
    const exe = join(dir, 'fixture');
    const build = spawnSync(compiler, ['-std=c11','-O2','-Werror=implicit-function-declaration','-o',exe,'-x','c','-'],
      {input:'#include <stdint.h>\n'+source,encoding:'utf8',timeout:10000});
    assert.equal(build.status, 0, build.stderr);
    const run = spawnSync(exe, [], {encoding:'utf8',timeout:5000});
    assert.equal(run.status, 0, run.stderr);
  } finally { rmSync(dir,{recursive:true,force:true}); }
}

test('compiled BFI keeps the full word before logical/arithmetic right shifts', () => {
  const unsigned = decompileFixture('mix_unsigned','mov w3,w1\nbfi w3,w0,#16,#16\nlsr w2,w3,#16\nlsr w3,w3,#24\nadd w0,w2,w3\nret');
  const signed = decompileFixture('mix_signed','mov w3,w1\nbfi w3,w0,#16,#16\nasr w2,w3,#16\nasr w3,w3,#24\nadd w0,w2,w3\nret');
  assert.doesNotMatch(unsigned + signed, /local_\d+|bit_insert\(/);
  runC(`${unsigned}\n${signed}\n
    int main(void) {
      const uint32_t args[] = {0, 1, 0xFF, 0x100, 0x7FFF, 0x8000, 0xFFFF, 0x1234F123U};
      for (unsigned i=0; i<sizeof(args)/sizeof(*args); i++) {
        uint32_t src = args[i], built = (src & 0xFFFFu) << 16 | 0x347Cu;
        if ((uint32_t)mix_unsigned(src, 0xABCD347C) != (built >> 16) + (built >> 24)) return 1;
        if (mix_signed(src, 0xABCD347C) != ((int32_t)built >> 16) + ((int32_t)built >> 24)) return 2;
      }
      return 0;
    }`);
});

test('compiled floating-width and integer-width scalar bit copies are not numeric casts', () => {
  const toFloat = decompileFixture('subtract_f32','fmov s1,w0\nfsub s0,s1,s0\nret');
  const toDouble = decompileFixture('subtract_f64','fmov d1,x0\nfsub d0,d1,d0\nret');
  const toInt = decompileFixture('float_bits_plus_one','fadd s0,s0,s0\nfmov w0,s0\nadd w0,w0,#1\nret');
  assert.match(toFloat, /__hex_u32_to_f32\(.*a1\).*a2/);
  assert.match(toDouble, /__hex_u64_to_f64\(.*a1\).*a2/);
  assert.match(toInt, /__hex_f32_to_u32\(a1 \+ a1\)/);
  runC(`${toFloat}\n${toDouble}\n${toInt}\n
    int main(void) {
      if (subtract_f32(0x3F800000u, 0.25f) != 0.75f) return 1;
      if (subtract_f64(0x3FF0000000000000ull, 0.25) != 0.75) return 2;
      if ((uint32_t)float_bits_plus_one(1.0f) != 0x40000001u) return 3;
      return 0;
    }`);
});

function decompileVectorBitFixture(name, move, rawWord) {
  // Use the initial semantic renderer and exact instruction words, as the
  // EOR3 regression fixture does. The optional later phase is not needed for
  // these scalar bit-copy semantics.
  const rows = [['ldr', 'q0, [x0]', 0x3dc00000], ['ldr', 'q2, [x1]', 0x3dc00022],
    ['ldr', 'q3, [x2]', 0x3dc00043], ['eor3', 'v0.16b, v2.16b, v0.16b, v3.16b', 0xce000c40],
    ['ext', 'v1.16b, v0.16b, v0.16b, #8', 0x6e004001], ['eor', 'v0.8b, v0.8b, v1.8b', 0x2e211c00],
    ['fmov', move, rawWord], ['ret', '', 0xd65f03c0]];
  const addr = 0x100000n;
  const raw = rows.map(([mn, ops], row) => ({mn, ops, row, address:addr + BigInt(row * 4)}));
  const addresses = new Map(raw.map(({address,row}) => [address,row]));
  const model = buildSemanticModel(raw, {startRow:0, endRow:raw.length - 1, name,
    rowOfAddress:a => addresses.get(a) ?? null, addrOfRow:row => raw[row]?.address ?? null, symbolFor:() => null});
  model.instructions.forEach((instruction, row) => { instruction.word = rows[row][2]; });
  const result = decompile(model, {addr, name, phase8Optimize:false});
  assert.equal(result.semantic, true);
  assert.ok(!result.legacyFallback);
  assert.equal(result.ctx.unknownInstructions, 0);
  return decompiledText(result);
}

test('compiled FMOV preserves materialized vector bits and reinterprets genuine FP sources', () => {
  const raw64 = decompileVectorBitFixture('reduce_u64', 'x0, d0', 0x9e660000);
  const raw32 = decompileVectorBitFixture('reduce_u32', 'w0, s0', 0x1e260000);
  const fp64 = decompileFixture('double_bits', 'fadd d0,d0,d0\nfmov x0,d0\nret');
  const fp32 = decompileFixture('float_bits', 'fadd s0,s0,s0\nfmov w0,s0\nret');
  const unclassified = decompileFixture('unclassified_bits', 'fmov x0,d0\nret');
  assert.doesNotMatch(raw64 + raw32, /__hex_f(?:32|64)_to_u|\b(?:float|double)\b/);
  assert.match(raw64, /return vec_\d+;/);
  assert.match(raw32, /return \(uint32_t\)vec_\d+;/);
  assert.match(fp64, /__hex_f64_to_u64\(a1 \+ a1\)/);
  assert.match(fp32, /__hex_f32_to_u32\(a1 \+ a1\)/);
  assert.match(unclassified, /return __hex_f64_to_u64\(/,
    'a physical register name or a generic bitvector is not an integer rendering proof');
  for (const [code, fn, type] of [[raw64, 'reduce_u64', 'uint64_t'], [raw32, 'reduce_u32', 'uint32_t']]) {
    // Independently closed C translation units can declare similarly named
    // inferred structures; compile each on its own, as a viewer export.
    runC(`${code}\n
      int main(void) {
        const uint64_t patterns[] = {
          0, 1, 0x12345678FEEDFACEULL, 0x3FF0000000000000ULL,
          0x8000000000000000ULL, 0x7FF8000000000001ULL, UINT64_C(0xFFFFFFFFFFFFFFFF)
        };
        for (unsigned i=0; i<sizeof(patterns)/sizeof(*patterns); ++i) {
          const uint64_t word = patterns[i];
          const unsigned __int128 lhs = ((unsigned __int128)0x10u << 64) | word;
          const unsigned __int128 rhs = ((unsigned __int128)0xA5u << 64) | 0x100u;
          const unsigned __int128 mask = ((unsigned __int128)0x93u << 64) | 0x26u;
          const uint64_t expected = word ^ 0x10u ^ 0xA5u ^ 0x100u ^ 0x93u ^ 0x26u;
          if ((${type})${fn}((uintptr_t)&lhs,(uintptr_t)&rhs,(uintptr_t)&mask) != (${type})expected) return 1;
        }
        return 0;
      }`);
  }
  runC(`${fp64}\n${fp32}\n
    int main(void) {
      if (double_bits(1.5) != UINT64_C(0x4008000000000000)) return 1;
      if (double_bits(-0.0) != UINT64_C(0x8000000000000000)) return 2;
      if ((uint32_t)float_bits(1.5f) != UINT32_C(0x40400000)) return 3;
      if ((uint32_t)float_bits(-0.0f) != UINT32_C(0x80000000)) return 4;
      return 0;
    }`);
});

function fmovModel(instructions, name = 'check') {
  const addr = 0x100000n;
  const rows = instructions.map(([mn, ops], row) => ({mn, ops, row, address:addr + BigInt(row * 4)}));
  const model = buildSemanticModel(rows, {startRow:0, endRow:rows.length - 1, name,
    rowOfAddress:a => rows.find(r => r.address === a)?.row ?? null,
    addrOfRow:i => rows[i]?.address ?? null, symbolFor:() => null});
  model.instructions.forEach((insn, i) => { insn.word = instructions[i][2]; });
  return model;
}

function manualFmov(name, instructions) {
  const model = fmovModel(instructions, name);
  return decompile(model, {addr:model.instructions[0].address, name, engine:'js', forceLegacyDecompiler:true}).pseudocode;
}

test('REG-FMOV-PACKED-BITS manual and WASM read the same low bits after loads and ADDV', async () => {
  const { wasmDecompileArm64Function } = await import('../../js/core/hex-engine-bridge.js');
  const load = ['ldr','q1, [x0]',0x3dc00001], ret = ['ret','',0xd65f03c0];
  const cases = [
    ['word',[load,['fmov','w0, s1',0x1e260020]],'lo'],
    ['full',[load,['fmov','x0, d1',0x9e660020]],'low64'],
    ['sum',[load,['addv','s0, v1.4s',0x4eb1b820],['fmov','w0, s0',0x1e260000]],'sum'],
    ['inplace',[load,['addv','s1, v1.4s',0x4eb1b821],['fmov','x0, d1',0x9e660020]],'sum'],
    ['byte',[load,['addv','b1, v1.8b',0x0e31b821],['fmov','w0, s1',0x1e260020]],'byteSum'],
    ['half',[load,['addv','h2, v1.8h',0x4e71b822],['fmov','x0, d2',0x9e660040]],'halfSum'],
    ['wide8',[load,['uaddlv','h1, v1.8b',0x2e303821],['fmov','w0, s1',0x1e260020]],'wide8'],
    ['wide16',[load,['uaddlv','h2, v1.16b',0x6e303822],['fmov','w0, s2',0x1e260040]],'wide16'],
    ['wide4h',[load,['uaddlv','s2, v1.4h',0x2e703822],['fmov','w0, s2',0x1e260040]],'wide4h'],
    ['wide8h',[load,['uaddlv','s2, v1.8h',0x6e703822],['fmov','x0, d2',0x9e660040]],'wide8h'],
    ['wide4s',[load,['uaddlv','d0, v1.4s',0x6eb03820],['fmov','x0, d0',0x9e660000]],'wide4s'],
    ['extend',[['ldr','s1, [x0]',0xbd400001],['fmov','x0, d1',0x9e660020]],'lo'],
    ['truncate',[['ldr','d1, [x0]',0xfd400001],['fmov','w0, s1',0x1e260020]],'lo'],
    ['write32',[['fmov','s1, w0',0x1e270001],['str','q1, [x1]',0x3d800021]],'lo'],
    ['write64',[['fmov','d1, x0',0x9e670001],['str','q1, [x1]',0x3d800021]],'low64'],
  ];
  const functions = [], checks = [];
  for (const [label, ops, expected] of cases) {
    const rows = [...ops,ret];
    const words = Uint32Array.from(rows, row => row[2]);
    for (const engine of ['js','wasm']) {
      const name = engine + '_' + label;
      const source = engine === 'js' ? manualFmov(name, rows)
        : wasmDecompileArm64Function({words,baseAddr:0x100000n,funcName:name})?.pseudocode;
      assert.ok(source, name);
      assert.doesNotMatch(source, /__asm\b/);
      if (engine === 'js') {
        assert.doesNotMatch(source, /\b(?:float|double)\b/, name);
        if (ops[1][0] === 'addv') assert.match(source, /__a64_addv_/);
      }
      functions.push(source);
      checks.push(label.startsWith('write')
        ? `out = ~input; ${name}(low64, &out); if (out != ${expected}) return ${checks.length+1};`
        : `if ((uint64_t)${name}(&input) != ${expected}) return ${checks.length+1};`);
    }
  }
  runC(`${functions.join('\n')}
    int main(void) {
      const uint64_t words[] = {1, 0x80000000U, 0x7f800001U, 0x7ff0000000000001ULL,
        0x8000000000000000ULL, 0xffffffffffffffffULL, 0x1122334455667788ULL};
      for (unsigned i=0;i<sizeof(words)/sizeof(*words);++i) {
        uint64_t low64 = words[i];
        uint32_t lo = low64;
        unsigned __int128 input = ((unsigned __int128)0xfffeffff76543210ULL << 64) | low64, out;
        uint64_t wide8 = 0, wide16 = 0, wide4h = 0, wide8h = 0, wide4s = 0;
        for (unsigned j=0;j<16;++j) {
          wide16 += (uint8_t)(input >> (8*j));
          if (j < 8) {
            wide8 += (uint8_t)(input >> (8*j));
            wide8h += (uint16_t)(input >> (16*j));
          }
          if (j < 4) {
            wide4h += (uint16_t)(input >> (16*j));
            wide4s += (uint32_t)(input >> (32*j));
          }
        }
        uint32_t sum = wide4s;
        uint8_t byteSum = wide8;
        uint16_t halfSum = wide8h;
        ${checks.join('\n')}
      }
      return 0;
    }`);
});

test('REG-FMOV-PACKED-BITS proves unsigned projection for every ordinary GP/S and GP/D encoding', () => {
  // An unsigned cast is a linear bit projection. Check the actual value
  // graph and printer against the identity on each retained basis bit and
  // zero on every discarded bit. No integer operation here writes NZCV.
  let checked = 0;
  for (const [opcode, toGp, bits] of [
    [0x1e260000,true,32], [0x1e270000,false,32], [0x9e660000,true,64], [0x9e670000,false,64],
  ]) for (let g = 0; g < 31; ++g) for (let v = 0; v < 32; ++v) {
    const gp = {k:'reg', cls:'gp', num:g, bits, text:(bits === 32 ? 'w' : 'x') + g};
    const fp = {k:'reg', cls:'fp', num:v, bits, text:(bits === 32 ? 's' : 'd') + v};
    const x = 'x' + g, q = 'v' + v;
    const word = (opcode | (toGp ? (v << 5) | g : (g << 5) | v)) >>> 0;
    const insn = {row:toGp ? 1 : 0, mnemonic:'fmov', ops:toGp ? [gp,fp] : [fp,gp], word,
      reads:[toGp ? q : x], writes:[toGp ? x : q]};
    assert.deepEqual(arm64FmovTransfer(insn), {toGp, x, v:q, bits});
    for (let bit = 0; bit < 32; ++bit) {
      assert.equal(arm64FmovTransfer({...insn,word:(word ^ (1 << bit)) >>> 0}), null);
    }
    const mem = {row:toGp ? 0 : 1, mnemonic:toGp ? 'ldr' : 'str',
      ops:[{...fp,bits:128,text:'q'+v},{k:'mem',mode:'offset',base:{k:'reg',cls:'gp',num:8,bits:64,text:'x8'}}],
      memory:{kind:toGp ? 'load' : 'store',base:'x8',size:16,stack:false,mode:'offset'},
      reads:toGp ? ['x8'] : ['x8',q],writes:toGp ? [q] : []};
    const model = {instructions:toGp ? [mem,insn] : [insn,mem]};
    const packedFmov = packedFmovRegisters(model);
    assert.ok(packedFmov.has(q));
    const graph = buildValues(model, {packedFmov});
    const out = graph.defAt(insn.row, insn.writes[0]);
    assert.equal(out.k, 'un');
    assert.equal(out.a, graph.at(insn.row, insn.reads[0]));
    const text = render(out, {nameOf:node => node === out.a ? 'source' : null});
    const cast = /^\(uint(32|64)\)source$/.exec(text);
    assert.ok(cast, text);
    const width = Number(cast[1]);
    for (let i = 0; i < 128; ++i) {
      const bit = 1n << BigInt(i);
      assert.equal(BigInt.asUintN(width, bit), i < bits ? bit : 0n);
    }
    ++checked;
  }
  assert.equal(checked,3968);
});

test('REG-FMOV-PACKED-BITS keeps incoming, mixed FP and ambiguous register histories out', () => {
  const load = ['ldr','q1, [x0]',0x3dc00001];
  const move = ['fmov','w0, s1',0x1e260020];
  const fadd = ['fadd','s1, s1, s2',0x1e222821];
  const ret = ['ret','',0xd65f03c0];
  const chosen = rows => packedFmovRegisters(fmovModel([...rows,ret])).has('v1');
  assert.equal(chosen([load,move]), true);
  assert.equal(chosen([load,['fmov','w0, s1']]), true);
  for (const rows of [
    [move], [move,load,move], [load,fadd,move], [load,move,fadd],
    [load,['bl','#0x200000'],move], [load,['b.eq','#0x100008'],move],
    [['ldr','s1, [x0]'],move], [['ldr','q1, [sp]'],move],
    [load,['fmov','w0, d1']], [load,['fmov','x0, v1.d[1]',0x9eae0020]],
    [load,['fmov','w0, s1',0x1e260040]], [load,['fmov','w0, s1',0x9e660020]],
    [load,['fmov','w0, s1',0x1e260020 + 2**32]],
    [load,['addv','s1, v1.2s'],move],
    [load,['uaddlv','d1, v1.2s'],move], [load,['uaddlv','s1, v1.4s'],move],
    [load,['uaddlv','d1, v1.4s',0x6eb03841],move],
    [['uaddlv','d1, v2.4s'],move],
  ]) assert.equal(chosen(rows), false, JSON.stringify(rows));
  const fpReturn = fmovModel([['ldr','q0, [x0]'],['fmov','w2, s0'],['fmov','d0, x1'],ret]);
  assert.equal(packedFmovRegisters(fpReturn).has('v0'), false);
  const scalar = manualFmov('scalar', [fadd,move,ret]);
  assert.match(scalar, /union \{ float f; uint32_t u; \}/);
  const model = fmovModel([load,move,ret]);
  for (const invalid of [{data:true},{parseError:true},{unknownMnemonic:true},{reads:['v2']},{writes:['x1']},{reads:['v1','nzcv']},{writes:[]}]) {
    assert.equal(arm64FmovTransfer({...model.instructions[1],...invalid}), null);
  }
});

test('REG-FMOV-PACKED-BITS proves ADDV/UADDLV layouts and emitted widening sums', () => {
  // The C expression is a sum of independent lane projections modulo
  // 2^resultBits. Verify every coefficient and the C promotion bounds.
  // The cast of the first term controls every following left-associated +.
  let checked = 0;
  for (const [arr,bits,count,base] of [
    ['8b',8,8,0x0e31b800], ['16b',8,16,0x4e31b800], ['4h',16,4,0x0e71b800],
    ['8h',16,8,0x4e71b800], ['4s',32,4,0x4eb1b800],
  ]) for (const widen of [false,true]) {
    const mnemonic = widen ? 'uaddlv' : 'addv', width = widen ? bits*2 : bits;
    const opcode = widen ? (base & 0x40c00000) | 0x2e303800 : base;
    const dstView = {8:'b',16:'h',32:'s',64:'d'}[width];
    for (let d=0;d<32;++d) for (let n=0;n<32;++n) {
      const insn = {mnemonic, word:opcode | (n << 5) | d,
        reads:['v'+n], writes:['v'+d], ops:[
          {k:'reg',cls:'fp',bits:width,num:d,text:dstView+d},
          {k:'reg',cls:'vec',bits:128,num:n,text:'v'+n+'.'+arr,arr},
        ]};
      const match = integerSumReduction(insn);
      assert.deepEqual(match, {source:'v'+n,destination:'v'+d,arrangement:arr,width:count*bits,widen});
      assert.equal(integerSumReduction({...insn, word:insn.word ^ 0x40000000}), null);
      ++checked;
    }
    const expr = lowerAddvCExpr('v1',arr,widen);
    const terms = /^\(unsigned __int128\)\(uint(8|16|32|64)_t\)\((.*)\)$/.exec(expr);
    assert.equal(Number(terms[1]),width);
    const parts = terms[2].split(' + ');
    assert.equal(parts.length,count);
    for (let i=0;i<count;++i) {
      const projection = i ? `((v1) >> ${bits*i})` : '(v1)';
      assert.equal(parts[i], (widen && !i ? '(uint64_t)' : '') + `(uint${bits}_t)` + projection);
      assert.ok(bits*i < 128);
    }
    const max = BigInt(count) * ((1n << BigInt(bits)) - 1n);
    if (widen) assert.ok(max < 1n << BigInt(width) && width <= 64);
    else if (bits < 32) assert.ok(max <= 0x7fffffffn); // int promotions
    else assert.equal(width,32); // unsigned word addition wraps as ADDV
    const rows = [['ldr','q1, [x0]',0x3dc00001],[mnemonic,dstView+'2, v1.'+arr,opcode | 34],
      ['fmov','x0, d2',0x9e660040],['ret','',0xd65f03c0]];
    const source = manualFmov('sum_bits',rows);
    assert.ok(source.includes('v2 = ' + expr + ';'),source);
    assert.match(source,/return \(uint64\)v2;/);
  }
  assert.equal(checked,10240);
});

test('REG-FMOV-PACKED-BITS closes reduction producers and snapshots unaligned memory before aliases', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const load = ['ldr','q1, [x0]',0x3dc00001], move = ['fmov','w0, s1',0x1e260020];
  const chain = [load,['uaddlv','d2, v1.4s',0x6eb03822],['uaddlv','h3, v2.8b',0x2e303843],
    ['fmov','w0, s3',0x1e260060]];
  const ret = ['ret','',0xd65f03c0];
  for (const forceLegacyDecompiler of [true,false]) {
    const emit = (name,rows) => publicDecompile(fmovModel([...rows,ret],name),
      {_engine:'js',arch:'arm64',name,addr:0x100000n,forceLegacyDecompiler});
    const chained = emit('chained',chain);
    assert.equal(chained.engine,'js');
    assert.match(chained.pseudocode,/v2 = .*uint64_t.*v1/);
    assert.match(chained.pseudocode,/v3 = .*uint16_t.*v2/);
    const mixed = emit('blocked',[...chain,['fadd','d2, d2, d4',0x1e642842],['str','d2, [x1]',0xfd000022]]);
    assert.equal(mixed.unsupported,true);
    assert.ok(mixed.lossReasons.includes('unmodeled-arm64-reduction-chain'));
    assert.equal(mixed.pseudocode,'');
    const fp = emit('mixed_fp',[load,['fadd','s1, s1, s2',0x1e222821],move]);
    assert.equal(fp.unsupported,true);
    assert.ok(fp.lossReasons.includes('unmodeled-arm64-vector-fp-transfer'));
    const copySum = emit('copy_sum',[['fmov','d1, x0',0x9e670001],
      ['uaddlv','h2, v1.8b',0x2e303822],['fmov','w0, s2',0x1e260040]]).pseudocode;
    const reuse = emit('reuse',[load,['fmov','w2, s1',0x1e260022],
      ['ldr','q1, [x1]',0x3dc00021],['fmov','w3, s1',0x1e260023],['sub','w0, w2, w3',0x4b030040]]).pseudocode;
    const scalar = emit('scalar',[['fmov','s1, w0',0x1e270001],['fadd','s1, s1, s1',0x1e212821],move]).pseudocode;
    const overlap = emit('overlap',[load,['str','w1, [x0]',0xb9000001],move]).pseudocode;
    const flags = emit('flags',[['cmp','w1, #0',0x7100003f],load,move,['csel','w0, w0, w1, eq',0x1a810000]]).pseudocode;
    assert.equal(overlap.match(/__builtin_memcpy\(/g)?.length,2);
    assert.match(flags,/__builtin_memcpy\([^;]+;[^?]+\?/s);
    assert.doesNotMatch(chained.pseudocode + overlap + flags,/__asm\b|\*\(uint(?:32|128)\s*\*\)/);
    runC(`${copySum}\n${scalar}\n${reuse}\n${chained.pseudocode}\n${overlap}\n${flags}
      int main(void) {
        _Alignas(16) unsigned char buf[18];
        const uint32_t lanes[] = {UINT32_MAX, 2, 0, 0};
        for (unsigned k = 0; k < 2; ++k) {
          __builtin_memcpy(buf+k, lanes, sizeof(lanes));
          if (chained(buf+k) != 2) return 1;
          if (flags(buf+k, 0) != UINT32_MAX || flags(buf+k, 3) != 3) return 2;
          if (overlap(buf+k, 123) != UINT32_MAX) return 3;
          if (reuse((void *)lanes,buf+k) != UINT32_MAX-123) return 5;
          if ((uint32_t)scalar(0x3f800000) != 0x40000000) return 6;
          if (copy_sum(UINT64_MAX) != 8*255) return 7;
          uint32_t after[4];
          __builtin_memcpy(after,buf+k,sizeof(after));
          if (after[0]!=123 || after[1]!=2 || after[2] || after[3]) return 4;
        }
        return 0;
      }`);
  }
});

test('REG-FMOV-PACKED-BITS rejects inconsistent or writeback memory producers transitively', () => {
  const load = ['ldr','q1, [x0]',0x3dc00001];
  const chain = [['uaddlv','d2, v1.4s',0x6eb03822],['uaddlv','h3, v2.8b',0x2e303843],
    ['fmov','w0, s3',0x1e260060],['ret','',0xd65f03c0]];
  const model = fmovModel([load,...chain]);
  assert.deepEqual([...packedFmovRegisters(model)].sort(),['v1','v2','v3']);
  const src = model.instructions[0];
  const check = changed => assert.equal(packedFmovRegisters({...model,instructions:[{...src,...changed},
    ...model.instructions.slice(1)]}).size,0);
  for (let i=0;i<32;++i) check({word:(src.word ^ (1 << i)) >>> 0});
  for (const bad of [{size:8},{kind:'store'},{base:'x2'},{mode:'pre'},{indexed:true},{disp:16n},{writebackDisp:16n}]) {
    check({memory:{...src.memory,...bad}});
  }
  check({reads:['x2']});
  check({writes:['v3']});
  for (const wb of [['ldr','q1, [x0], #16',0x3cc10401],['ldr','q1, [x0, #16]!',0x3cc10c01]]) {
    assert.equal(packedFmovRegisters(fmovModel([wb,...chain])).size,0);
  }
});

test('REG-FMOV-JS-SELECTOR effective environment and global JS modes preserve packed definitions', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const load = ['ldr','q1, [x0]',0x3dc00001];
  const move = ['fmov','w0, s1',0x1e260020], ret = ['ret','',0xd65f03c0];
  const chain = [load,['uaddlv','d2, v1.4s',0x6eb03822],['uaddlv','h3, v2.8b',0x2e303843],
    ['fmov','w0, s3',0x1e260060]];
  const prev = process.env.HEX_ENGINE, global = globalThis.HEX_ENGINE, mode = globalThis.__HEX_ENGINE_MODE__;
  try {
    delete globalThis.HEX_ENGINE;
    delete globalThis.__HEX_ENGINE_MODE__;
    process.env.HEX_ENGINE = 'js';
    const emit = (name,rows,opts = {}) => publicDecompile(fmovModel([...rows,ret],name),
      {arch:'arm64',name,addr:0x100000n,...opts});
    const env = emit('env_chain',chain);
    const overlap = emit('env_overlap',[load,['str','w1, [x0]',0xb9000001],move]);
    const blocked = emit('blocked',[...chain,['fadd','d2, d2, d4',0x1e642842]]);
    assert.equal(env.engine,'js');
    assert.deepEqual(env.lossReasons ?? [],[]);
    assert.match(env.pseudocode,/v2 = .*uint64_t.*v1/);
    assert.equal(overlap.pseudocode.match(/__builtin_memcpy\(/g)?.length,2);
    assert.equal(blocked.completeness,'unsupported');
    assert.deepEqual(blocked.lossReasons,['unmodeled-arm64-reduction-chain']);
    assert.throws(() => emit('automatic',chain,{autoWasm:true}), {code:'AUTO_WASM_REQUIRED',domain:'decompile'});
    process.env.HEX_ENGINE = 'wasm';
    globalThis.HEX_ENGINE = ' JS ';
    const globalResult = emit('global_chain',chain);
    assert.equal(globalResult.engine,'js');
    assert.match(globalResult.pseudocode,/v3 = .*uint16_t.*v2/);
    runC(`${env.pseudocode}\n${overlap.pseudocode}\n${globalResult.pseudocode}
      int main(void) {
        uint32_t lanes[] = {UINT32_MAX,2,0,0};
        if (env_chain(lanes)!=2 || global_chain(lanes)!=2) return 1;
        if (env_overlap(lanes,123)!=UINT32_MAX || lanes[0]!=123) return 2;
        return 0;
      }`);
  } finally {
    if (prev === undefined) delete process.env.HEX_ENGINE; else process.env.HEX_ENGINE = prev;
    if (global === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = global;
    if (mode === undefined) delete globalThis.__HEX_ENGINE_MODE__; else globalThis.__HEX_ENGINE_MODE__ = mode;
  }
});

test('REG-FMOV-JS-SELECTOR scalar V0 remains live across both stores and returns its bits', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const bodies = [];
  for (const [fp,gp,bits,word,store] of [['d','x',64,0x9e670020,0xfd000000],['s','w',32,0x1e270020,0xbd000000]]) {
    const rows = [['ldr','q0, [x0]',0x3dc00000],['fmov','w2, s0',0x1e260002],
      ['fmov',fp+'0, '+gp+'1',word],['str',fp+'0, [x0]',store],['str','w2, [x0, #8]',0xb9000802],['ret','',0xd65f03c0]];
    const name = 'stored'+bits;
    const model = fmovModel(rows,name);
    const result = publicDecompile(model,{arch:'arm64',addr:0x100000n,name,_engine:'js'});
    assert.ok(packedFmovRegisters(model,{functionPrototype:{returnType:bits === 64 ? 'double' : 'float'}}).has('v0'));
    for (const returnType of ['void','uint64_t',bits === 64 ? 'float' : 'double']) {
      assert.equal(packedFmovRegisters(model,{functionPrototype:{returnType}}).size,0);
    }
    const competing = fmovModel([...rows.slice(0,-1),['mov','w0, #1',0x52800020],rows.at(-1)]);
    assert.equal(packedFmovRegisters(competing).size,0);
    assert.equal(result.engine,'js');
    assert.match(result.pseudocode,bits === 64 ? /double stored64\(/ : /float stored32\(/);
    assert.match(result.pseudocode,/return .*\.f/);
    bodies.push(result.pseudocode);
  }
  runC(`${bodies.join('\n')}
    int main(void) {
      uint32_t data[] = {123,9,8,7};
      if (stored64(data,UINT64_C(0x3ff8000000000000)) != 1.5 ||
          data[0] || data[1] != 0x3ff80000 || data[2] != 123 || data[3] != 7) return 1;
      data[0] = 456;
      if (stored32(data,UINT64_C(0xaaaaaaaa3fc00000)) != 1.5f ||
          data[0] != 0x3fc00000 || data[1] != 0x3ff80000 || data[2] != 456) return 2;
      return 0;
    }`);
});

test('REG-FMOV-JS-SELECTOR unary FP consumers of Q bits need a proven scalar representation', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const load = ['ldr','q1, [x0]',0x3dc00001], move = ['fmov','w0, s1',0x1e260020];
  const sqrt = ['fsqrt','s1, s1',0x1e21c021], ret = ['ret','',0xd65f03c0];
  const emit = rows => publicDecompile(fmovModel([...rows,ret]),{arch:'arm64',addr:0x100000n,_engine:'js'});
  const result = emit([load,sqrt,move]);
  assert.equal(result.completeness,'unsupported');
  assert.deepEqual(result.lossReasons,['unmodeled-arm64-vector-fp-transfer']);
  assert.equal(result.pseudocode,'');
  const replaced = emit([load,['fmov','s1, w1',0x1e270021],sqrt,move]);
  assert.ok(replaced.pseudocode);
  assert.ok(!replaced.unsupported);
});

test('REG-FMOV-GP-RETURN reaching V0 projections keep integer returns and stores bit exact', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const ret = ['ret','',0xd65f03c0], low = ['fmov','w0, s0',0x1e260000];
  const load = [['ldr','q0, [x0]',0x3dc00000],low];
  const store = [['fmov','s0, w1',0x1e270020],['str','q0, [x0]',0x3d800000],low];
  const sum = [['ldr','q1, [x0]',0x3dc00001],['uaddlv','d0, v1.4s',0x6eb03820]];
  const temp = ['fmov','x8, d0',0x9e660008], add = ['add','x0, x8, #1',0x91000500];
  const direct = [...sum,['fmov','x0, d0',0x9e660000]];
  const emit = (name,rows,returnType) => {
    const model = fmovModel([...rows,ret],name);
    const opts = {arch:'arm64',addr:0x100000n,name,_engine:'js',
      ...(returnType ? {functionPrototype:{returnType,args:[{type:'void *'}]}} : {})};
    return {matched:packedFmovRegisters(model,opts).has('v0'),result:publicDecompile(model,opts)};
  };
  for (const mode of [{engineOnly:true},{autoWasm:true}]) {
    assert.throws(() => publicDecompile(fmovModel([...load,ret]),{_engine:'js',arch:'arm64',...mode}),
      {code:'AUTO_WASM_REQUIRED',domain:'decompile'});
  }
  const codes = [];
  for (const [name,rows,type] of [['low_bits',load],['store_bits',store],
    ['added_bits',[...sum,temp,add]],['declared_bits',direct,'uint64_t']]) {
    const {matched,result} = emit(name,rows,type);
    assert.ok(matched,name);
    assert.equal(result.engine,'js');
    assert.doesNotMatch(result.pseudocode,/__asm\b|__hex_f32_to_u32/);
    codes.push(result.pseudocode);
  }
  runC(`${codes.join('\n')}
    int main(void) {
      unsigned char buf[17];
      uint32_t lanes[] = {1,2,3,4};
      __builtin_memcpy(buf+1,lanes,16);
      if (low_bits(buf+1)!=1) return 1;
      if (store_bits(buf+1,UINT64_C(0xdeadbeef3fc00000))!=0x3fc00000) return 2;
      __builtin_memcpy(lanes,buf+1,16);
      if (lanes[0]!=0x3fc00000 || lanes[1] || lanes[2] || lanes[3]) return 3;
      lanes[0]=UINT32_MAX; lanes[1]=2;
      if (added_bits(lanes)!=UINT64_C(0x100000002)) return 4;
      if (declared_bits(lanes)!=UINT64_C(0x100000001)) return 5;
      return 0;
    }`);
  for (const [rows,type] of [[direct,'double'],[direct,'uint32_t'],[load,'float'],
    [[...load,['mov','w0, #1',0x52800020]]],
    [[...sum,temp,['mov','x8, #0',0xd2800008],add]]]) {
    const {matched,result} = emit('conflict',rows,type);
    assert.equal(matched,false);
    assert.deepEqual(result.lossReasons,['unmodeled-arm64-packed-return']);
    assert.equal(result.completeness,'unsupported');
    assert.equal(result.pseudocode,'');
  }
});

test('REG-FMOV-GP-RETURN EXT leaves packed storage until a scalar overwrite', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const prefix = [['ldr','q1, [x0]',0x3dc00001],['ext','v2.16b, v1.16b, v1.16b, #0',0x6e010022]];
  const emit = rows => publicDecompile(fmovModel([...prefix,...rows,['fsqrt','s2, s2',0x1e21c042],
    ['fmov','w0, s2',0x1e260040],['ret','',0xd65f03c0]]),{arch:'arm64',addr:0x100000n,_engine:'js'});
  const blocked = emit([]);
  assert.deepEqual(blocked.lossReasons,['unmodeled-arm64-vector-fp-transfer']);
  assert.equal(blocked.pseudocode,'');
  assert.equal(blocked.completeness,'unsupported');
  const replaced = emit([['fmov','s2, w1',0x1e270022]]);
  assert.match(replaced.pseudocode,/sqrtf\(/);
  assert.ok(!replaced.unsupported);
});

test('REG-FMOV-GP-RETURN in-place ADDV reads a vector source, not its scalar destination', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const model = fmovModel([['ldr','q1, [x0]',0x3dc00001],['addv','s1, v1.4s',0x4eb1b821],
    ['ldr','w2, [x1]',0xb9400022],['fmov','w0, s1',0x1e260020],['add','w0, w0, w2',0x0b020000],
    ['ret','',0xd65f03c0]]);
  const result = publicDecompile(model,{arch:'arm64',addr:0x100000n,_engine:'js'});
  assert.deepEqual(result.lossReasons,['unmodeled-arm64-reduction-chain']);
  assert.equal(result.pseudocode,'');
});

test('REG-FMOV-WX-WIDTH X reads widen W writes before arithmetic, W reads still wrap', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const load = ['ldr','q0, [x0]',0x3dc00000], ret = ['ret','',0xd65f03c0];
  const sum = [['ldr','q1, [x0]',0x3dc00001],['uaddlv','d0, v1.4s',0x6eb03820]];
  const w = ['fmov','w8, s0',0x1e260008], x = ['fmov','x8, d0',0x9e660008];
  const wide = ['add','x0, x8, #1',0x91000500], narrow = ['add','w0, w8, #1',0x11000500];
  const codes = [];
  for (const [name,rows] of [
    ['wide_sum',[...sum,w,wide]],
    ['wide_load',[load,w,wide]],
    ['wide_alias',[load,w,['mov','w9, w8',0x2a0803e9],['add','x0, x9, #1',0x91000520]]],
    ['wide_same',[load,['fmov','w0, s0',0x1e260000],['add','x0, x0, #1',0x91000400]]],
    ['wide_sub',[load,w,['sub','x0, x8, #1',0xd1000500]]],
    ['wide_after_wrap',[load,w,['add','w8, w8, #1',0x11000508],wide]],
    ['full_sum',[...sum,x,wide]],
    ['narrow_sum',[...sum,x,narrow]],
    ['narrow_load',[load,w,narrow]],
  ]) {
    const model = fmovModel([...rows,ret],name);
    const result = publicDecompile(model,{arch:'arm64',addr:0x100000n,name,_engine:'js'});
    assert.ok(packedFmovRegisters(model).has('v0'),name);
    assert.ok(result.pseudocode,name);
    assert.doesNotMatch(result.pseudocode,/__asm\b|__hex_f32_to_u32/);
    codes.push(result.pseudocode);
  }
  runC(`${codes.join('\n')}
    int main(void) {
      const uint32_t values[] = {UINT32_MAX,UINT32_MAX-1,0,1,0x7fffffff,0x80000000};
      for (unsigned i=0;i<sizeof(values)/sizeof(*values);++i) {
        for (unsigned carry=0;carry<=2;++carry) {
          uint32_t lanes[4]={values[i],carry,0,0};
          uint64_t low=lanes[0], sum=low+carry;
          if (wide_sum(lanes)!=(uint64_t)(uint32_t)sum+1) return 1;
          if (wide_load(lanes)!=low+1 || wide_alias(lanes)!=low+1 || wide_same(lanes)!=low+1) return 2;
          if (wide_sub(lanes)!=low-1) return 3;
          if (wide_after_wrap(lanes)!=(uint64_t)(uint32_t)(low+1)+1) return 4;
          if (full_sum(lanes)!=sum+1 || narrow_sum(lanes)!=(uint32_t)(sum+1)) return 5;
          if (narrow_load(lanes)!=(uint32_t)(low+1)) return 6;
        }
      }
      return 0;
    }`);
});

test('REG-FMOV-WX-WIDTH proves the emitted extension on every GP alias before ADD', () => {
  // The C casts are unsigned bit projections. Equality on the 128 basis
  // vectors proves their composition, including zeroes in X[63:32].
  // Check the actual ADD edge too, since widening its result is too late.
  for (let g=0;g<31;++g) for (const bits of [32,64]) {
    const wide = bits === 64;
    const model = fmovModel([['ldr','q0, [x0]',0x3dc00000],
      ['fmov','w'+g+', s0',0x1e260000+g],
      ['add',wide ? 'x0, x'+g+', #1' : 'w0, w'+g+', #1',(wide ? 0x91000400 : 0x11000400)+(g<<5)]]);
    const packedFmov = packedFmovRegisters(model);
    assert.ok(packedFmov.has('v0'));
    const graph = buildValues(model,{packedFmov});
    const word = graph.defAt(1,'x'+g), result = graph.defAt(2,'x0');
    assert.equal(word.op,'uxt32');
    assert.equal(word.a,graph.at(1,'v0'));
    if (!wide) assert.equal(result.op,'uxt32');
    const add = wide ? result : result.a;
    assert.equal(add.op,'add');
    assert.equal(add.bits ?? 64,bits);
    assert.equal(add.b.v,1n);
    assert.equal(wide ? add.a.a : add.a,word);
    const printed = render(add,{nameOf:node => node === word.a ? 'source' : null});
    const match = /^(?:\(uint(64)\))?\(uint(32)\)source \+ 1$/.exec(printed);
    assert.ok(match,printed);
    const outer = Number(match[1] ?? match[2]), inner = Number(match[2]);
    assert.equal(outer,bits);
    for (let i=0;i<128;++i) {
      const bit = 1n << BigInt(i);
      assert.equal(BigInt.asUintN(outer,BigInt.asUintN(inner,bit)),i < 32 ? bit : 0n);
    }
  }
});

test('REG-FMOV-EXTENDED packed GP extensions use the operation width before ADD and SUB', async () => {
  const { decompile: publicDecompile } = await import('../../js/decompile.js');
  const load = ['ldr','q0, [x0]',0x3dc00000], ret = ['ret','',0xd65f03c0];
  const w8 = ['fmov','w8, s0',0x1e260008], x8 = ['fmov','x8, d0',0x9e660008];
  const one = ['mov','w9, #1',0x52800029];
  const codes = [], checks = [];
  const emit = (name,rows) => {
    const model = fmovModel([load,...rows,ret],name);
    const result = publicDecompile(model,{arch:'arm64',addr:0x100000n,name,_engine:'js'});
    assert.ok(packedFmovRegisters(model).has('v0'),name);
    assert.ok(result.pseudocode,name);
    assert.doesNotMatch(result.pseudocode,/__asm\b|__hex_f32_to_u32/);
    codes.push(result.pseudocode);
  };
  for (const [option,ext] of ['uxtb','uxth','uxtw','uxtx','sxtb','sxth','sxtw','sxtx'].entries()) {
    const width = [8,16,32,64][option%4], source = width === 64 ? 'x8' : 'w8';
    for (const [bits,sub,shift] of [[64,false,0],[64,true,4],[32,false,0]]) {
      if (bits === 32 && width === 64) continue;
      const gp = bits === 64 ? 'x' : 'w', name = 'ext_'+ext+'_'+bits+'_'+shift;
      const word = (bits === 64 ? 0x8b280120 : 0x0b280120)+(sub ? 0x40000000 : 0)+(option<<13)+(shift<<10);
      emit(name,[width === 64 || sub ? x8 : w8,one,
        [sub ? 'sub' : 'add',gp+'0, '+gp+'9, '+source+', '+ext+(shift ? ' #'+shift : ''),word]]);
      checks.push(`if (${name}(lanes)!=(uint${bits}_t)(UINT64_C(1) ${sub ? '-' : '+'} (extend(input,${width},${option>=4 ? 1 : 0}) << ${shift}))) return ${checks.length+1};`);
    }
  }
  emit('extended_reg',[w8,['add','x0, x1, w8, sxtw',0x8b28c020]]);
  emit('extended_tmp',[w8,['sxtw','x8, w8',0x93407d08],['add','x0, x8, #1',0x91000500]]);
  runC(`${codes.join('\n')}
    static uint64_t extend(uint64_t x,unsigned width,int sign) {
      uint64_t mask=UINT64_MAX>>(64-width);
      x &= mask;
      if (sign && (x & (UINT64_C(1)<<(width-1)))) x |= ~mask;
      return x;
    }
    int main(void) {
      const uint64_t values[] = {UINT32_MAX,INT32_MAX,0x80000000,0,1,127,128,255,32767,32768,65535,
        UINT64_C(0xffff000080000001),UINT64_C(0x8000000000000000),UINT64_MAX};
      for (unsigned i=0;i<sizeof(values)/sizeof(*values);++i) {
        uint64_t input=values[i], lanes[2]={input,UINT64_MAX};
        ${checks.join('\n')}
        if (extended_reg(lanes,UINT64_MAX)!=UINT64_MAX+extend(input,32,1)) return 30;
        if (extended_tmp(lanes)!=1+extend(input,32,1)) return 31;
      }
      return 0;
    }`);
});

test('REG-FMOV-EXTENDED proves extension and shift placement for every modifier and operation width', () => {
  // Extract the production casts and shift multiplier. Extension and
  // fixed shifts are linear on bits, including replication of a sign bit.
  let checked = 0;
  for (const [option,ext] of ['uxtb','uxth','uxtw','uxtx','sxtb','sxth','sxtw','sxtx'].entries()) {
    const width = [8,16,32,64][option%4], source = width === 64 ? 'x8' : 'w8';
    for (const bits of [32,64]) for (let shift=0;shift<=4;++shift) {
      if (bits === 32 && width === 64) continue;
      const gp = bits === 64 ? 'x' : 'w';
      const word = (bits === 64 ? 0x8b280120 : 0x0b280120)+(option<<13)+(shift<<10);
      const model = fmovModel([['ldr','q0, [x0]',0x3dc00000],['fmov','x8, d0',0x9e660008],
        ['mov','w9, #1',0x52800029],['add',gp+'0, '+gp+'9, '+source+', '+ext+(shift ? ' #'+shift : ''),word]]);
      const packedFmov = packedFmovRegisters(model);
      assert.ok(packedFmov.has('v0'));
      const graph = buildValues(model,{packedFmov});
      const out = graph.defAt(3,'x0');
      if (bits === 32) assert.equal(out.op,'uxt32');
      const add = bits === 32 ? out.a : out;
      assert.equal(add.op,'add');
      assert.equal(add.bits ?? 64,bits);
      assert.equal(add.b.v,1n);
      if (shift) {
        assert.equal(add.a.op,'mul');
        assert.equal(add.a.bits ?? 64,bits);
        assert.equal(add.a.b.v,1n<<BigInt(shift));
      }
      const operand = shift ? add.a.a : add.a;
      const printed = render(operand,{nameOf:n => n === graph.at(1,'v0') ? 'source' : null});
      assert.match(printed,/^(?:\(u?int(?:8|16|32|64)\))+source$/);
      const casts = [...printed.matchAll(/\((u?)int(\d+)\)/g)];
      assert.equal(casts[0][0],'(uint'+bits+')');
      for (let i=0;i<128;++i) {
        const bit = 1n<<BigInt(i);
        const projected = casts.reduceRight((v,[,u,n]) =>
          u ? BigInt.asUintN(Number(n),v) : BigInt.asIntN(Number(n),v),bit);
        const expected = i>=width ? 0n : option>=4 && i===width-1 ? -bit : bit;
        const scale = shift ? add.a.b.v : 1n;
        assert.equal(BigInt.asUintN(bits,projected*scale),BigInt.asUintN(bits,expected<<BigInt(shift)));
      }
      ++checked;
    }
  }
  assert.equal(checked,70);
});

test('#10308 packed FMOV keeps the original GP result after overwriting the vector copy', async () => {
  const { decompile: emit } = await import('../../js/decompile.js');
  const emitCopy = (name, extra, bits) => {
    const word = bits === 32, gp = word ? 'w' : 'x', fp = word ? 's' : 'd';
    const rows = [
      ['add',gp+'8, '+gp+'1, #3',word ? 0x11000c28 : 0x91000c28],
      ['fmov',fp+'1, '+gp+'8',word ? 0x1e270101 : 0x9e670101],
      ['str','q1, [x0]',0x3d800001],
      ...(extra ? [['fmov',fp+'1, '+gp+'2',word ? 0x1e270041 : 0x9e670041]] : []),
      ['mov',gp+'0, '+gp+'8',word ? 0x2a0803e0 : 0xaa0803e0], ['ret','',0xd65f03c0],
    ];
    const model = fmovModel(rows, name);
    const graph = buildValues(model,{packedFmov:packedFmovRegisters(model)});
    assert.notEqual(graph.defAt(0,'x8'),graph.defAt(1,'v1'),'separately writable register identities');
    return emit(model, {_engine:'js', forceLegacyDecompiler:true, arch:'arm64', name}).pseudocode;
  };
  for (const bits of [32,64]) {
    const type = 'uint'+bits+'_t';
    for (const overwrite of [false,true]) {
      const body = emitCopy('copy_word',overwrite,bits);
      runC(body+`
        int main(void) {
          const ${type} inputs[] = {0,7,UINT${bits}_MAX,UINT${bits}_MAX-2};
          for (unsigned i=0;i<4;i++) {
            unsigned __int128 dst = (unsigned __int128)-1;
            ${type} want = (${type})(inputs[i]+(${type})3);
            if ((${type})copy_word(&dst, inputs[i]${overwrite ? ', 99' : ''}) != want) return 1;
            if (dst != (unsigned __int128)want) return 2;
          }
          return 0;
        }`);
    }
  }
});

test('#10308 malformed manual instruction entries are removed before every packed-FMOV scan', async () => {
  const {decompile: publicDecompile} = await import('../../js/decompile.js');
  for (const instructions of [[null], [42, null, 'invalid']]) {
    const result = decompile({instructions, basicBlocks:[]}, {forceLegacyDecompiler:true});
    assert.deepEqual(result.warnings,['命令なし']);
    assert.deepEqual(publicDecompile({instructions,basicBlocks:[]},{forceLegacyDecompiler:true}).warnings,['命令なし']);
    assert.equal(packedFmovRegisters({instructions,basicBlocks:[]}).size,0);
  }
  const entries = [['ldr','q1, [x0]',0x3dc00001],['fmov','w0, s1',0x1e260020],['ret','',0xd65f03c0]];
  const model = fmovModel(entries);
  const expected = decompile(model,{forceLegacyDecompiler:true});
  const mixed = Object.freeze({...model,instructions:Object.freeze([null,...model.instructions,17])});
  const actual = decompile(mixed,{forceLegacyDecompiler:true});
  assert.equal(actual.pseudocode,expected.pseudocode);
  assert.deepEqual([...packedFmovRegisters(mixed)], [...packedFmovRegisters(model)]);
  assert.equal(mixed.instructions.length,entries.length+2);
});

test('#10308 packed FMOV initializes the GP register that raw asm reads before a vector reload', async () => {
  const { decompile: emit } = await import('../../js/decompile.js');
  const model = fmovModel([
    ['ldr','q1, [x0]',0x3dc00001], ['fmov','x8, d1',0x9e660028],
    ['crc32x','w10, w1, x8',0x9ac84c2a], ['ldr','q1, [x0, #16]',0x3dc00401],
    ['fmov','x0, d1',0x9e660020], ['add','x0, x0, x10',0x8b0a0000], ['ret','',0xd65f03c0],
  ], 'raw_input');
  // A manual model may carry decoded CRC operands even when the renderer uses asm.
  model.instructions[2].unknownMnemonic = false;
  assert.ok(packedFmovRegisters(model).has('v1'));
  const body = emit(model,{_engine:'js',arch:'arm64',name:'raw_input',forceLegacyDecompiler:true}).pseudocode;
  assert.match(body, /\bx8 = __hex_fmov_1 = [^;]+;\s*__asm\("crc32x w10, w1, x8"\)/);
  // Stand in for the raw instruction with a consumer of its physical input.
  runC(`#define __asm(op) (x10 = x8)
    ${body}
    int main(void) {
      uint64_t data[4] = {17,0,83,0};
      return raw_input(data, 0) != 100;
    }`);
});

test('#10308 packed FMOV aliases reach every physical asm input without rereading V1', async () => {
  const { decompile: emit } = await import('../../js/decompile.js');
  const load = ['ldr','q1, [x0]',0x3dc00001], reload = ['ldr','q1, [x0, #16]',0x3dc00401];
  const wide = ['fmov','x8, d1',0x9e660028], narrow = ['fmov','w8, s1',0x1e260028];
  const copy = ['mov','x9, x8',0xaa0803e9], copyW = ['mov','w9, w8',0x2a0803e9];
  const next = ['add','x12, x9, #0',0x9100012c], result = ['fmov','x0, d1',0x9e660020];
  const read8 = ['crc32x','w10, w1, x8',0x9ac84c2a], read9 = ['crc32x','w11, w1, x9',0x9ac94c2b];
  const read12 = ['crc32x','w11, w1, x12',0x9acc4c2b];
  const old = 0x12345678abcdef01n, low = BigInt.asUintN(32, old), fresh = 83n;
  for (const [sequence, first, second] of [
    [[wide, copy, read8, read9, reload, result], old, old],
    [[wide, read8, copy, read9, reload, result], old, old],
    [[wide, reload, copy, read8, read9, result], old, old],
    // Reusing the load address for the return evicts the memory expression.
    [[wide, copy, reload, result, read8, read9], old, old],
    [[wide, copy, reload, wide, read8, read9, result], fresh, old],
    [[wide, copy, ['mov','x8, #3',0xd2800068], next, read8, read12, result], 3n, old],
    [[wide, copy, ['mov','x9, #5',0xd28000a9], read8, read9, reload, result], old, 5n],
    [[narrow, copyW, read8, read9, reload, result], low, low],
    [[wide, copyW, read8, read9, reload, result], old, low],
    [[narrow, copy, read8, read9, next, reload, read12, result], low, low],
  ]) {
    const model = fmovModel([load, ...sequence, ['add','x0, x0, x10',0x8b0a0000],
      ['add','x0, x0, x11',0x8b0b0000], ['ret','',0xd65f03c0]], 'raw_copies');
    for (const insn of model.instructions) if (insn.mnemonic === 'crc32x') insn.unknownMnemonic = false;
    const body = emit(model,{_engine:'js',arch:'arm64',name:'raw_copies',forceLegacyDecompiler:true}).pseudocode;
    assert.equal(body.match(/__builtin_memcpy\(/g)?.length, sequence.includes(reload) ? 2 : 1, body);
    if (second === old) assert.match(body, /\bx(?:9|12) = __hex_fmov_1;/, body);
    if (second === 5n) assert.doesNotMatch(body, /\bx9 = __hex_fmov_1;/, body);
    // Check each input at its actual use, including overwritten CRC destinations.
    let count = 0;
    const checked = body.replace(/__asm\("crc32x w(10|11), w1, x(8|9|12)"\);/g, (_, dst, src) => {
      ++count;
      return 'if (x' + src + ' != ' + (dst === '10' ? first : second) + 'ULL) return 0; x' + dst + ' = 1;';
    });
    assert.equal(count, sequence.filter(insn => insn[0] === 'crc32x').length, body);
    runC(checked + `
      int main(void) {
        uint64_t data[4] = {${old}ULL, 0, ${fresh}ULL, 0};
        return raw_copies(data, 0) != ${(sequence.includes(reload) ? fresh : old) + 2n}ULL;
      }`);
  }
});
