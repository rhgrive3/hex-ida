// B261, synthetic C display controls only. Run from repo root, or pass another root.
// With --compile, test generated arithmetic with gcc and clang -fsyntax-only.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
const root = process.argv.slice(2).find(s => !s.startsWith('--')) ?? '.';
const { printExpression: render, printProgram: program } =
  await import(pathToFileURL(resolve(root, 'js/decompiler/pretty/c.js')));
const lit = (value,bits=64) => ({kind:'const', value, bits, signed:false});
const expr = (op,bits,signed,left,right) => ({kind:'binary', op, bits, signed, left, right});
const shared = { kind:'var', name:'pear', bits:32 };
assert.equal(render(expr('add',32,false,shared,shared)), 'pear + pear');
const side = {kind:'call', callee:'fruit', args:[]};
const call = render(expr('sub',13,true,side,lit(2)));
assert.equal((call.match(/fruit\(\)/g) || []).length, 1);
for (const signed of [true, false]) {
  const index = {kind:'index', base:shared, index:lit(2), bits:128, signed};
  assert.ok(render(index).startsWith(signed ? '((__int128 *)' : '((unsigned __int128 *)'));
  assert.equal(render(index, 0, {indexBaseIsPointer:true}), 'pear[2]');
  assert.equal(render({...index, elemType:'Fruit'}), '((Fruit *)(uintptr_t)(pear))[2]');
}
// Acyclic display budget, not a run on circular input.
let branch = shared;
for (let i = 1; i <= 256; ++i) {
  branch = { kind:'unary', op:'not', bits:32, arg:branch };
  if ([127,128,129,255,256].includes(i)) {
    assert.equal(render(branch), '~'.repeat(i) + (i < 256 ? 'pear' : 'unknown'));
  }
}
assert.equal(render(shared), 'pear');
const directive = '#define TOTAL(n) ' + '\\' + '\n ((n) + 111111 + 222222 + 333333 + 444444 + 555555 + 666666)';
const macro = program({body:[{text:directive}]},{columnWidth:48});
assert.equal(macro.text, directive);
assert.equal(macro.mapping[0].outputEndLine, 2);
const source = ['#include <stdint.h>', macro.text, '_Static_assert(TOTAL(1) == 2333332,"continued");'];
let checked = 0;
function verify(node, expected) {
  const bits = node.bits;
  // Build the expected 128-bit pattern from independent high/low halves,
  // never via the printer's integer formatter or the expression under test.
  const pattern = BigInt.asUintN(128, expected);
  const hi = (pattern >> 64n).toString(16);
  const lo = BigInt.asUintN(64, pattern).toString(16);
  const literal = '(((unsigned __int128)0x'+hi+'ULL << 64) | 0x'+lo+'ULL)';
  source.push('_Static_assert((unsigned __int128)('+render(node)+') == '+literal+',"'+node.op+' width '+bits+' signed '+node.signed+' #'+checked+'");');
  checked++;
}
for (let bits = 1; bits <= 128; ++bits) {
  const top = 1n << BigInt(bits - 1);
  const max = top * 2n - 1n;
  for (const signed of [false,true]) {
    const reduce = v => signed ? BigInt.asIntN(bits,v) : BigInt.asUintN(bits,v);
    // The natural, unsigned 32/64 rendering deliberately relies on its C
    // operand declarations. No typed declaration is supplied by this test.
    if (signed || (bits !== 32 && bits !== 64)) {
      for (const [x,y] of [[top-1n,1n],[0n,1n],[max,1n],[top,top],[max,max]]) {
        for (const [op, value] of [['add',x+y],['sub',x-y],['mul',x*y]]) {
          verify(expr(op,bits,signed,lit(x,bits),lit(y,bits)),reduce(value));
        }
      }
    }
    for (const number of [-bits-1,-1,0,bits-1,bits,2*bits+1]) {
      const count = ((number % bits) + bits) % bits;
      const shift = expr('shl',bits,signed,lit(max,bits),lit(number));
      assert.equal(render(shift), render({...shift,right:lit(BigInt(number))}));
      verify(shift, reduce(max << BigInt(count)));
    }
  }
}
console.log(checked, 'integer-display cases generated, plus text and acyclic controls');
if (process.argv.includes('--compile')) {
  for (const compiler of [process.env.CC ?? 'gcc',process.env.CLANG ?? 'clang']) {
    const result = spawnSync(compiler,['-x','c','-std=gnu11','-fsyntax-only','-'],{
      encoding:'utf8',input:source.join('\n')+'\n',maxBuffer:4_000_000,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(compiler+': '+result.stderr.slice(0,1200));
    console.log(compiler, checked + 1, 'static assertions passed');
  }
}
