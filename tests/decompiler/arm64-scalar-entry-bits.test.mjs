import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { decompileEntry } from '../../tools/validation/phase8/decompile-corpus.mjs';
import { closeFunctionOutput } from '../../js/decompiler/c-output-closure.js';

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
