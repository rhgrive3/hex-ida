import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { decompileEntry } from '../../tools/validation/phase8/decompile-corpus.mjs';
import { closeFunctionOutput } from '../../js/decompiler/c-output-closure.js';
import { buildSemanticModel } from '../../js/blocks.js';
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
