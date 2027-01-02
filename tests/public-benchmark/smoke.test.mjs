import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {spawnSync} from 'node:child_process';
test('real ARM64 ELF reaches product discovery/query/decompiler terminal path',{timeout:60000},()=>{const d=fs.mkdtempSync(path.join(os.tmpdir(),'hex-public-bench-')),src=path.join(d,'f.c'),bin=path.join(d,'f');fs.writeFileSync(src,'__attribute__((noinline)) int add(int a,int b){return a+b;} int _start(void){return add(1,2);}\n');const cc=spawnSync('clang',['--target=aarch64-linux-gnu','-fuse-ld=lld','-nostdlib','-O1','-Wl,-e,_start','-o',bin,src],{encoding:'utf8',timeout:15000});assert.equal(cc.status,0,cc.stderr);const r=spawnSync(process.execPath,['tools/validation/public-benchmark/subject.mjs',bin],{encoding:'utf8',timeout:45000});assert.equal(r.status,0,r.stderr);const o=JSON.parse(r.stdout.trim().split('\n').at(-1));assert.equal(o.state,'PASS');assert.equal(o.productRoute?.route,'artifact');assert.ok(o.functions?.length>=2);assert.ok(o.functions.some(x=>typeof x.pseudocode==='string'));fs.rmSync(d,{recursive:true,force:true})});

// #10308 / G15: the prototype-only benchmark host did not set engineOnly,
// unlike the real browser App. A rejected function was credited as a
// complete JS rendering. The fixture is self-authored and never executed.
test('REG-BENCH-PRODUCT-ROUTE: benchmark subjects do not count rejected ARM64 as JS success', {timeout:120000}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-bench-route-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const source = path.join(dir, 'route.s'), binary = path.join(dir, 'route.elf');
  fs.writeFileSync(source, `.text
.globl add
.type add,%function
add:
  add w0,w0,w1
  ret
.size add,.-add
.globl malformed
.type malformed,%function
malformed:
  .inst 0xffffffff
  .inst 0xfffffffe
  .inst 0xfffffffd
  ret
.size malformed,.-malformed
`);
  const cc = spawnSync('clang', ['--target=aarch64-linux-gnu','-fuse-ld=lld','-nostdlib','-static','-Wl,-e,add','-o',binary,source],
    {encoding:'utf8',timeout:15000});
  assert.equal(cc.status, 0, cc.stderr);
  const run = (...args) => {
    const child = spawnSync(process.execPath,args,{encoding:'utf8',timeout:45000});
    assert.equal(child.error, undefined, child.error?.message);
    const output = args[0].endsWith('profile-fresh.mjs') ? child.stdout.trim() : child.stdout.trim().split('\n').at(-1);
    return { code:child.status, result:JSON.parse(output) };
  };
  const suite = run('tools/validation/public-benchmark/subject.mjs',binary);
  assert.equal(suite.code, 0);
  assert.equal(suite.result.functions.length, 2, 'both fixture functions remain in the denominator');
  const add = suite.result.functions.find(fn => fn.name === 'add');
  const malformed = suite.result.functions.find(fn => fn.name === 'malformed');
  assert.equal(add.state, 'PASS');
  assert.equal(malformed.state, 'UNSUPPORTED');
  assert.equal(malformed.pseudocode, null);
  assert.equal(malformed.reason, 'arm64-display-data');
  assert.equal(suite.result.productEngineOnly, true);
  const reexec = run('tools/validation/reexec/subject.mjs',binary,'malformed');
  assert.equal(reexec.code, 1);
  assert.equal(reexec.result.state, 'NO_OUTPUT');
  assert.equal(reexec.result.reason, 'arm64-display-data');
  assert.equal(reexec.result.engine, 'none');
  assert.equal(reexec.result.raw, undefined);
  assert.equal(reexec.result.clean, undefined);
  assert.equal(reexec.result.productEngineOnly, true);
  assert.equal(reexec.result.telemetry.fallbacks['decompile_result:js'] ?? 0, 0);
  const fresh = run('tools/validation/public-benchmark/fresh-subject.mjs',binary,
    '--case-id','route','--receipt-dir',path.join(dir,'receipts'),'--source-id','fixture','--function-timeout-ms','30000');
  assert.equal(fresh.code, 0);
  assert.equal(fresh.result.productEngineOnly, true);
  assert.equal(fresh.result.functions.length, 2);
  const freshMalformed = fresh.result.functions.find(fn => fn.name === 'malformed');
  assert.equal(freshMalformed.state, 'UNSUPPORTED');
  assert.equal(freshMalformed.reason, malformed.reason);
  assert.equal(freshMalformed.pseudocode, null);
  const profile = run('tools/validation/public-benchmark/profile-fresh.mjs',binary);
  assert.equal(profile.code, 0);
  assert.equal(profile.result.rows[0].productEngineOnly, true);
  assert.equal(profile.result.rows[0].functionCount, 2);
  assert.equal(profile.result.rows[0].functions.find(fn => fn.name === 'malformed').state, 'UNSUPPORTED');
});

// A product setup that does not return an ARM64 handle must still release
// its workers. In particular the caller cannot close an unavailable handle.
test('REG-BENCH-PRODUCT-ROUTE: an unavailable benchmark host exits rather than leaking a worker', {timeout:60000}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-bench-unavailable-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const source = path.join(dir,'other.s'), binary = path.join(dir,'other.elf');
  fs.writeFileSync(source, '.text\n.globl _start\n_start:\n  ret\n');
  const cc = spawnSync('clang',['--target=x86_64-linux-gnu','-fuse-ld=lld','-nostdlib','-static','-Wl,-e,_start','-o',binary,source],
    {encoding:'utf8',timeout:15000});
  assert.equal(cc.status,0,cc.stderr);
  const r = spawnSync(process.execPath,['tools/validation/public-benchmark/subject.mjs',binary],{encoding:'utf8',timeout:30000});
  assert.equal(r.error,undefined,r.error?.message);
  assert.equal(r.status,2);
  const o=JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(o.state,'UNSUPPORTED');
  assert.equal(o.reason,'ARM64_SLICE_UNAVAILABLE');
  assert.deepEqual(o.functions,[]);
});
