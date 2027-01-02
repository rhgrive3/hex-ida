import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import { idaStyleText, liftReexecutableText } from '../js/decompiler/ida-style.js';

test('repairClobberedHelperSignatures restores static helper overwritten by target prototype', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'static int sub_1658(uint64 a1, uint64 a2);',
    'static int sub_166C(uint64 a1, uint64 a2);',
    '',
    'int large_jump_table(int op, int a, int b)',
    '{',
    '    uint64 x0 = op;',
    '    uint64 x1 = a;',
    '    if ((uint32_t)x1 == 0) { x0 = (uint32_t)(0ULL); return (int32_t)x0; }',
    '    x0 = ((uint32_t)x1 != 0 ? (uint32_t)((int32_t)x0 / (int32_t)x1) : 0);',
    '    return (int32_t)x0;',
    '}',
    '',
    'static int sub_166C(uint64 op, uint64 a)',
    '{',
    '    uint64 x0 = op;',
    '    uint64 x1 = a;',
    '    return (int32_t)(x0 - x1);',
    '}',
    '',
    'int large_jump_table(uint64 op, uint64 a, uint64 a3)',
    '{',
    '    uint64 x0 = op;',
    '    uint64 x1 = a;',
    '    uint64 x2 = a3;',
    '    if ((uint32_t)x0 == 3) return sub_1658(x1, x2);',
    '    return sub_166C(x1, x2);',
    '}',
  ].join('\n');

  const { code, applied } = liftReexecutableText(input);
  assert.equal(applied, true);
  assert.match(code, /static int sub_1658\(uint64 op, uint64 a\)/);
  assert.equal((code.match(/\bint large_jump_table\s*\(/g) || []).length, 1);
  assert.match(code, /int large_jump_table\(uint64 op, uint64 a, uint64 a3\)/);
});

test('repairClobberedHelperSignatures handles single-parameter static helper', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'static int sub_1760(uint64 a1);',
    '',
    'int fsm_func_table(int event, int state)',
    '{',
    '    uint64 x0 = event;',
    '    x0 = (uint64)((uint32_t)x0 == 1);',
    '    return (int32_t)x0;',
    '}',
    '',
    'int fsm_func_table(uint64 event, uint64 a2)',
    '{',
    '    uint64 x0 = event;',
    '    uint64 x1 = a2;',
    '    if ((uint32_t)x1 == 0) return sub_1760(x0);',
    '    return 3;',
    '}',
  ].join('\n');

  const { code, applied } = liftReexecutableText(input);
  assert.equal(applied, true);
  assert.match(code, /static int sub_1760\(uint64 event\)/);
  assert.equal((code.match(/\bint fsm_func_table\s*\(/g) || []).length, 1);
});

test('demoteAliasedStackSlots restores memory reads when wide sp stores overlap local_sp_* slots', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'typedef unsigned __int128 uint128;',
    'int call_struct_byval(void)',
    '{',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint32_t local_sp_0 = 0;',
    '    uint32_t local_sp_3c = 0;',
    '    uint64 x0 = 0;',
    '    uint64 x8 = 0;',
    '    uint128 q0 = 0;',
    '    uint128 q1 = 0;',
    '    q0 = *(uint128 *)((uintptr_t)(&global_11F0));',
    '    q1 = *(uint128 *)((uintptr_t)(&global_1200));',
    '    sp = sp - 64;',
    '    *(uint128 *)(uintptr_t)sp = q0;',
    '    *(uint128 *)((uintptr_t)(sp) + 48) = q1;',
    '    x8 = local_sp_0;',
    '    x0 = (uint32_t)((local_sp_3c) + (uint32_t)x8);',
    '    sp = sp + 64;',
    '    return (int32_t)x0;',
    '}',
  ].join('\n');

  const { code, applied } = liftReexecutableText(input);
  assert.equal(applied, true);
  assert.doesNotMatch(code, /\blocal_sp_0\b|\blocal_sp_3c\b/);
  assert.doesNotMatch(code, /__hex_stack_frame/);
  // Both wide stores must precede two live overlapping word reads.
  // A staged low-word read is valid; do not demand reordering that read
  // into another memory expression merely for display compactness.
  const first=code.match(/memcpy\(stack_buf, &global_11F0, 16\);/);
  const q=code.match(/memcpy\(&([A-Za-z_]\w*), &global_1200, 16\);/);
  assert.ok(first&&q,code);
  const wide=code.match(new RegExp('\\(\\(uint128 \\*\\)stack_buf\\)\\[3\\] = '+q[1]+';'));
  assert.ok(wide && wide.index>q.index,code);
  const reads=[...code.matchAll(/stack_buf\[(?:0|15)\]/g)];
  assert.equal(reads.length,2,code);
  assert.ok(reads.every(read=>read.index>first.index&&read.index>wide.index),code);
  const direct=/stack_buf\[15\] \+ stack_buf\[0\]|stack_buf\[0\] \+ stack_buf\[15\]/.test(code);
  if (!direct) {
    const low=code.match(/\b(\w+) = stack_buf\[0\];/);
    assert.ok(low,code);
    assert.match(code,new RegExp('\\b(\\w+) = stack_buf\\[15\\] \\+ '+low[1]+';\\s*return \\1;'),code);
  }
  const cc=['clang','gcc'].find(bin=>spawnSync(bin,['--version'],{timeout:3000}).status===0);
  assert.ok(cc);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-stack-live-reads-'));
  try {
    const driver=`#include <stdint.h>
#include <string.h>
static unsigned __int128 global_11F0,global_1200;
${code}
int main(void) {
    unsigned char *lo=(unsigned char *)&global_11F0,*hi=(unsigned char *)&global_1200;
    for(unsigned seed=0;seed<256;++seed) {
      for(unsigned i=0;i<16;++i) {lo[i]=(unsigned char)(i*17+seed);hi[i]=(unsigned char)(i*31-seed);}
      uint32_t a,b;
      memcpy(&a,lo,4); memcpy(&b,hi+12,4);
      if((uint32_t)call_struct_byval()!=a+b) return 1;
    }
    return 0;
}`;
    for(const opt of ['-O0','-O2']) {
      const exe=path.join(dir,opt.slice(1));
      const built=spawnSync(cc,['-std=gnu11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined','-x','c','-','-o',exe],{input:driver,encoding:'utf8'});
      assert.equal(built.status,0,built.stderr+'\n'+code);
      const run=spawnSync(exe,[],{encoding:'utf8'});
      assert.equal(run.status,0,run.stderr+'\n'+code);
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('demoteAliasedStackSlots leaves non-overlapping or explicitly written local_sp_* slots untouched', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT8_TYPE__ uint8_t;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'typedef __UINTPTR_TYPE__ uintptr_t;',
    'typedef unsigned __int128 uint128;',
    'int keep_non_overlapping(void)',
    '{',
    '    uint8_t __hex_stack_frame[4096] = {0};',
    '    uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));',
    '    uint32_t local_sp_20 = 0;',
    '    uint32_t local_sp_4 = 0;',
    '    uint64 x0 = 0;',
    '    uint128 q0 = 0;',
    '    sp = sp - 64;',
    '    *(uint128 *)(uintptr_t)sp = q0;',
    '    local_sp_4 = 7;',
    '    x0 = (uint32_t)(local_sp_20 + local_sp_4);',
    '    sp = sp + 64;',
    '    return (int32_t)x0;',
    '}',
  ].join('\n');

  const { code } = liftReexecutableText(input);
  assert.doesNotMatch(code, /\*\(uint32_t \*\)\(\(uintptr_t\)sp \+ 32\)/);
  assert.doesNotMatch(code, /\*\(uint32_t \*\)\(\(uintptr_t\)sp \+ 4\)/);
});

test('structureGuardedCountdownLoops preserves first iteration when unsigned W countdown can wrap', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'int countdown_while(int n, int depth)',
    '{',
    '    uint64 x0 = n;',
    '    uint64 x1 = depth;',
    '    uint64 x8 = 0, x9 = 0;',
    '    if ((int32_t)x1 < 1) return (int32_t)x0;',
    '    x8 = (uint32_t)(x1 + 2);',
    '    while (1) {',
    '        if ((x0 & 1ULL) == 0) {',
    '            x9 = (uint32_t)(((int32_t)x0 >= 0) ? x0 : (x0 + 1ULL));',
    '            x0 = (uint32_t)((int32_t)x9 >> 1);',
    '            if ((uint32_t)x8 == 3) return (int32_t)x0;',
    '            x0 = (uint32_t)(x0 + 1);',
    '        } else {',
    '            x9 = (uint32_t)(x0 + ((uint32_t)x0 << 1));',
    '            if ((uint32_t)x8 == 3) { x0 = (uint32_t)(x9 + 1); return (int32_t)x0; }',
    '            x0 = (uint32_t)(x9 + 2);',
    '        }',
    '        x8 = (uint32_t)(x8 - 2);',
    '        if ((int32_t)x8 < 3) return (int32_t)x0;',
    '    }',
    '}',
  ].join('\n');

  const { code, applied } = liftReexecutableText(input);
  assert.equal(applied, true);
  // #10314: W addition wraps at depth=INT32_MAX. A pre-test for-loop
  // with signed sum=depth+2 both invokes signed overflow and can skip the
  // mandatory first body (old GCC O0 result 2, original 1). Keep the
  // structured post-test; separately tested proven signed loops still
  // must become canonical for loops below.
  assert.match(code,/do\s*\{[\s\S]*\}\s*while\s*\(\s*\(int32_t\)\w+\s*>=\s*3\s*\);/);
  assert.doesNotMatch(code, /while \( 1 \)/);
  // An early body return makes the same boundary an inexpensive executable
  // test instead of executing a billion countdown steps.
  const fast=input.replace('    while (1) {','    while (1) {\n        if ((int32_t)x0 == 2) return 1;').replace('countdown_while','countdown_fast');
  const fastStyled=liftReexecutableText(fast).code;
  assert.match(fastStyled,/do\s*\{/);
  const cc=['clang','gcc'].find(bin=>spawnSync(bin,['--version'],{timeout:3000}).status===0);
  assert.ok(cc);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hex-countdown-wrap-'));
  try {
    const driver=`#include <stdint.h>
#include <limits.h>
${input}
${code.replace('countdown_while','styled_while')}
${fast}
${fastStyled.replace('countdown_fast','styled_fast')}
int main(void) {
    for(int n=-3;n<=12;++n) for(int d=-2;d<=20;++d) {
        if(countdown_while(n,d)!=styled_while(n,d)) return 1;
        if(countdown_fast(n,d)!=styled_fast(n,d)) return 2;
    }
    if(countdown_fast(2,INT_MAX)!=1 || styled_fast(2,INT_MAX)!=1) return 3;
    if(countdown_fast(2,INT_MAX-1)!=1 || styled_fast(2,INT_MAX-1)!=1) return 4;
    return 0;
}`;
    for(const opt of ['-O0','-O2']) {
      const exe=path.join(dir,opt.slice(1));
      const built=spawnSync(cc,['-std=gnu11',opt,'-fsanitize=undefined','-fno-sanitize-recover=undefined','-x','c','-','-o',exe],{input:driver,encoding:'utf8'});
      assert.equal(built.status,0,built.stderr);
      const run=spawnSync(exe,[],{encoding:'utf8',timeout:10000});
      assert.equal(run.status,0,run.stderr+'\n'+code);
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('structureGuardedCountdownLoops converts guarded do-while countdown into canonical for loop', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'int countdown_do(int n, int depth)',
    '{',
    '    uint64 x0 = n;',
    '    uint64 x1 = depth;',
    '    uint64 x8 = 0;',
    '    if ((int32_t)x1 < 1) return (int32_t)x0;',
    '    x8 = (uint32_t)(x1 + 2);',
    '    do {',
    '        x0 = (uint32_t)(x0 + 1);',
    '        x8 = (uint32_t)(x8 - 2);',
    '    } while ((int32_t)x8 >= 3);',
    '    return (int32_t)x0;',
    '}',
  ].join('\n');

  const { code, applied } = idaStyleText(input);
  assert.equal(applied, true);
  assert.match(code, /for \( v\d+ = .*\+ 2; .*>= 3; v\d+ -= 2 \)/);
  assert.doesNotMatch(code, /\bdo\b/);
});

test('structureGuardedCountdownLoops does not rewrite unguarded loops or loops with continue', () => {
  const input = [
    'typedef __UINT64_TYPE__ uint64;',
    'typedef __UINT32_TYPE__ uint32_t;',
    'typedef __INT32_TYPE__ int32_t;',
    'int unguarded_or_continue(int n, int depth)',
    '{',
    '    uint64 x0 = n;',
    '    uint64 x1 = depth;',
    '    uint64 x8 = 0;',
    '    if ((int32_t)x1 < 1) return (int32_t)x0;',
    '    x8 = (uint32_t)(x1 + 2);',
    '    while (1) {',
    '        if ((uint32_t)x0 == 0) { x0 = 1; continue; }',
    '        x8 = (uint32_t)(x8 - 2);',
    '        if ((int32_t)x8 < 3) return (int32_t)x0;',
    '    }',
    '}',
  ].join('\n');

  const { code } = liftReexecutableText(input);
  assert.match(code, /while \( 1 \)/);
  assert.doesNotMatch(code, /\bfor \(/);
});
