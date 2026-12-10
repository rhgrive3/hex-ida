import test from 'node:test';
import assert from 'node:assert/strict';

import { DARWIN_ARM64_ABI, classifyDarwinArm64Arguments } from '../../../js/targets/abi/darwin-arm64.js';
import { classifyAAPCS64Arguments, classifyAAPCS64FunctionReturn, classifyAAPCS64CallReturn } from '../../../js/targets/abi/aapcs64.js';

/* Issue #5603: Apple arm64 defines `long double` as IEEE754 binary64,
 * identical to `double`.  The Darwin classifier routed the type through the
 * integer lane (x0/xN); it must classify as a 64-bit FP argument/return
 * (v0 low 64 bits) while generic AAPCS64 keeps its own quad-precision
 * semantics. */

test('#5603: Darwin long double argument occupies the FP lane', () => {
  const arg = classifyDarwinArm64Arguments({ callPrototype:{ args:[{ type:'long double' }] } }).arguments[0];
  assert.equal(arg.location, 'register');
  assert.equal(arg.reg, 'v0');
  assert.equal(arg.abiClass, 'fp');
  assert.equal(arg.bits, 64);
});

test('#5603: mixed argument sequence keeps independent gp/fp counters', () => {
  const args = classifyDarwinArm64Arguments({
    callPrototype:{ args:[{ type:'int' }, { type:'long double' }, { type:'int' }] },
  }).arguments;
  assert.deepEqual(args.map((entry) => entry.reg), ['x0', 'v0', 'x1']);
  assert.equal(args[1].abiClass, 'fp');
});

test('#5603: Darwin long double return uses v0', () => {
  const fnReturn = DARWIN_ARM64_ABI.classifyFunctionReturn(
    { functionPrototype:{ returnType:'long double', returnsValue:true } });
  assert.equal(fnReturn.reg, 'v0');
  assert.equal(fnReturn.bits, 64);

  const callReturn = DARWIN_ARM64_ABI.classifyCallReturn(
    { callPrototype:{ returnType:'long double', returnsValue:true } });
  assert.equal(callReturn.reg, 'v0');
  assert.equal(callReturn.bits, 64);
});

test('#5603: Darwin long double matches the double classification physically', () => {
  const longDouble = classifyDarwinArm64Arguments({ callPrototype:{ args:[{ type:'long double' }] } }).arguments[0];
  const doubleArg = classifyDarwinArm64Arguments({ callPrototype:{ args:[{ type:'double' }] } }).arguments[0];
  assert.deepEqual(
    { reg:longDouble.reg, abiClass:longDouble.abiClass, bits:longDouble.bits, bytes:longDouble.bytes },
    { reg:doubleArg.reg, abiClass:doubleArg.abiClass, bits:doubleArg.bits, bytes:doubleArg.bytes },
  );
});

test('#5603: long double pointers stay in the pointer/integer lane', () => {
  const arg = classifyDarwinArm64Arguments({
    callPrototype:{ args:[{ type:'long double *' }] },
  }).arguments[0];
  assert.equal(arg.reg, 'x0');
  assert.equal(arg.pointer, true);
  assert.notEqual(arg.abiClass, 'fp');

  const fnReturn = DARWIN_ARM64_ABI.classifyFunctionReturn({
    functionPrototype:{ returnType:'long double *', returnsValue:true },
  });
  assert.equal(fnReturn.reg, 'x0');
  assert.notEqual(fnReturn.reg, 'v0');

  const callReturn = DARWIN_ARM64_ABI.classifyCallReturn({
    callPrototype:{ returnType:'long double *', returnsValue:true },
  });
  assert.equal(callReturn.reg, 'x0');
  assert.notEqual(callReturn.reg, 'v0');

  const widthAnnotated = DARWIN_ARM64_ABI.classifyFunctionReturn({
    functionPrototype:{ returnType:'long double *', returnBits:128, returnsValue:true },
  });
  assert.equal(widthAnnotated.reg, 'x0');
  assert.notEqual(widthAnnotated.partial, true);
});

test('#5603: generic AAPCS64 does not adopt the Apple narrowing', () => {
  const generic = classifyAAPCS64FunctionReturn({ functionPrototype:{ returnType:'long double', returnsValue:true } });
  assert.equal(generic.reg, 'v0', 'generic AAPCS64 returns quad-precision long double in v0');
  assert.equal(generic.bits, 128, 'generic AAPCS64 keeps 128-bit long double instead of Apple 64-bit narrowing');
  const explicit128 = classifyAAPCS64FunctionReturn({ functionPrototype:{ returnType:'long double', returnBits:128, returnsValue:true } });
  assert.equal(explicit128.reg, 'v0', 'AAPCS64 returns 128-bit IEEE binary128 long double in v0 (q0)');
  assert.equal(explicit128.bits, 128, 'AAPCS64 preserves 128-bit IEEE binary128 width without Apple narrowing');
  assert.notEqual(explicit128.unsupported, true, 'generic AAPCS64 accepts 128-bit long double without Apple narrowing conflict');
});

test('#5603: explicit contradictory width evidence fails closed instead of being re-typed', () => {
  const arg = classifyDarwinArm64Arguments({ callPrototype:{ args:[{ type:'long double', bits:128 }] } }).arguments[0];
  assert.equal(arg.location, 'unknown');
  assert.equal(arg.partial, true);
  assert.equal(arg.reason, 'darwin-arm64-long-double-width-conflicts-with-apple-binary64');

  const fnReturn = DARWIN_ARM64_ABI.classifyFunctionReturn(
    { functionPrototype:{ returnType:'long double', returnBits:128, returnsValue:true } });
  assert.equal(fnReturn.reg, null);
  assert.equal(fnReturn.partial, true);
  assert.equal(fnReturn.unsupported, true);
  assert.equal(fnReturn.reason, 'darwin-arm64-long-double-width-conflicts-with-apple-binary64');

  const callReturn = DARWIN_ARM64_ABI.classifyCallReturn(
    { callPrototype:{ returnType:'long double', returnBits:128, returnsValue:true } });
  assert.equal(callReturn.reg, null);
  assert.equal(callReturn.unsupported, true);
});

test('AAPCS64 complex scalars consume two FP argument registers', () => {
  for (const [type,bits] of [['float _Complex',64],['double _Complex',128],['long double _Complex',256]]) {
    const result = classifyAAPCS64Arguments({callPrototype:{args:[
      {type,bits,bytes:bits/8},{type:'double',bits:64,bytes:8},
    ]}});
    assert.equal(result.partial,false,type);
    assert.deepEqual(result.arguments[0].regs,['v0','v1'],type);
    assert.equal(result.arguments[1].reg,'v2',type);
    assert.deepEqual(result.arguments[0].pieces.map(p=>p.bits),[bits/2,bits/2],type);
  }
  const bad = classifyAAPCS64Arguments({callPrototype:{args:[{type:'double _Complex',bits:64,bytes:8}]}});
  assert.equal(bad.partial,true);
  assert.equal(bad.arguments[0].location,'unknown');
});


function namedComplexHfa(memberType, bits) {
  const member = {type:memberType,bits,bytes:bits/8};
  return {type:'struct Complex',hfa:true,bits:bits*2,bytes:bits/4,
    members:[{...member,byteOffset:0},{...member,byteOffset:bits/8}]};
}
for (const [memberType,bits,genericValid,darwinValid] of [
  ['float',64,false,false], ['double',32,false,false],
  ['float',32,true,true], ['double',64,true,true],
  ['const f64',64,true,true], ['long double',64,false,true],
  ['long double',128,true,false],
]) {
  test('PR #9993 named HFA member width: '+memberType+'/'+bits, () => {
    const desc = namedComplexHfa(memberType,bits);
    const ret = {...desc,returnType:desc.type,returnBits:desc.bits};
    const genericArg = classifyAAPCS64Arguments({callPrototype:{args:[desc]}}).arguments[0];
    const darwinArg = classifyDarwinArm64Arguments({callPrototype:{args:[desc]}}).arguments[0];
    assert.equal(genericArg.location,genericValid?'register':'unknown');
    assert.equal(darwinArg.location,darwinValid?'register':'unknown');
    const genericFn = classifyAAPCS64FunctionReturn({functionPrototype:ret});
    const genericCall = classifyAAPCS64CallReturn({callPrototype:ret});
    const darwinFn = DARWIN_ARM64_ABI.classifyFunctionReturn({functionPrototype:ret});
    const darwinCall = DARWIN_ARM64_ABI.classifyCallReturn({callPrototype:ret});
    for (const [result,valid] of [[genericFn,genericValid],[genericCall,genericValid],[darwinFn,darwinValid],[darwinCall,darwinValid]]) {
      assert.equal(result.reg,valid?'v0':null);
      assert.equal(result.partial===true,!valid);
    }
  });
}
