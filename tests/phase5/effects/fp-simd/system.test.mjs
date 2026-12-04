import test from 'node:test';
import assert from 'node:assert/strict';
import { effects, reg, mem, legacy, legacyPrefix, ops, intrinsics } from './helpers.mjs';

test('LFENCE/SFENCE/MFENCE remain distinct partial results when generic barrier semantics are insufficient', () => {
  for(const family of ['lfence','sfence','mfence']){
    const bundle=effects(family,[],{prefixes:legacy(),instructionId:`p5-3:${family}`});
    assert.equal(bundle.completeness,'partial'); assert.equal(bundle.unknownEffects.reason,'x86-fence-generic-barrier-contract-insufficient'); assert.equal(bundle.metadata.operation,family); assert.equal(bundle.metadata.fenceKindsCollapsed,false); assert.equal(ops(bundle,'barrier').length,0);
  }
});

test('PAUSE is proven architectural state-preserving', () => {
  const bundle=effects('pause',[],{prefixes:legacyPrefix(0xf3),rawBytes:[0xf3,0x90],instructionId:'p5-3:pause'});
  assert.equal(bundle.completeness,'exact'); assert.equal(bundle.operations.length,0); assert.equal(bundle.statePreservation.proven,true); assert.equal(bundle.metadata.microarchitecturalHintOnly,true);
});

test('CPUID outputs are environment dependent and not falsely deterministic', () => {
  const bundle=effects('cpuid',[],{prefixes:legacy(),instructionId:'p5-3:cpuid'}); assert.equal(bundle.completeness,'partial'); assert.match(bundle.unknownEffects.reason,/environment-and-serialization-unmodelled/);
  const intrinsic=intrinsics(bundle,'x86.system.cpuid')[0]; assert.equal(intrinsic.effectSummary.determinism,'nondeterministic'); assert.deepEqual(intrinsic.effectSummary.registersWritten,['rax','rbx','rcx','rdx']); assert.equal(ops(bundle,'register-write').length,4);
});

test('RDTSC/RDTSCP model nondeterministic output shape and preserve hidden runtime state as partial', () => {
  const rdtsc=effects('rdtsc',[],{prefixes:legacy(),instructionId:'p5-3:rdtsc'}),rdtscp=effects('rdtscp',[],{prefixes:legacy(),instructionId:'p5-3:rdtscp'});
  for(const bundle of [rdtsc,rdtscp]){assert.equal(bundle.completeness,'partial'); assert.equal(intrinsics(bundle)[0].effectSummary.determinism,'nondeterministic'); assert.ok(bundle.possibleFaults.some((fault)=>fault.kind==='general-protection'));}
  assert.equal(ops(rdtsc,'register-write').length,2); assert.equal(ops(rdtscp,'register-write').length,3);
});

test('SYSCALL is not ordinary CALL and SYSRET is not ordinary RET', () => {
  const syscall=effects('syscall',[],{prefixes:legacy(),rawBytes:[0x0f,0x05],address:0x500000n,instructionId:'p5-3:syscall'}); assert.equal(syscall.completeness,'partial'); assert.equal(syscall.controlEffect.kind,'unknown'); assert.equal(syscall.metadata.ordinaryCall,false); assert.equal(syscall.metadata.stackCallSemantics,false); assert.ok(ops(syscall,'register-write').some((op)=>op.register.registerId==='rcx')); assert.ok(ops(syscall,'register-write').some((op)=>op.register.registerId==='r11'));
  const sysret=effects('sysretq',[],{prefixes:legacy(),instructionId:'p5-3:sysret'}); assert.equal(sysret.completeness,'partial'); assert.equal(sysret.controlEffect.kind,'unknown'); assert.equal(sysret.metadata.ordinaryReturn,false);
});

test('CLI/STI/HLT never become NOPs', () => {
  for(const family of ['cli','sti','hlt']){const bundle=effects(family,[],{prefixes:legacy(),instructionId:`p5-3:${family}`}); assert.equal(bundle.completeness,'partial',family); assert.equal(bundle.metadata.treatedAsNop,false,family); assert.ok(bundle.possibleFaults.some((fault)=>fault.kind==='general-protection'),family);}
});

test('synthetic x87 input fails closed unless trusted decoder provenance is present', () => {
  const bundle=effects('fldz',[],{prefixes:legacy(),rawBytes:[0xd9,0xee],instructionId:'p5-3:fldz'}); assert.equal(bundle.completeness,'partial'); assert.match(bundle.unknownEffects.reason,/trusted-decoder-provenance/); assert.equal(bundle.metadata.x87PhysicalStateModeled,true);
});

test('extended system ownership keeps unmodeled families fail-closed while modeled lifters emit explicit contracts', () => {
  const movdiri = effects('movdiri',[mem(32,{access:'write'}),reg('ecx','read')],{instructionId:'p5-3:movdiri-owner'});
  assert.equal(movdiri.completeness,'partial');
  assert.match(movdiri.unknownEffects.reason,/requires-dedicated-semantics/);
  assert.equal(movdiri.metadata.exactArchitecturalSummary,false);
  assert.equal(movdiri.controlEffect.kind,'unknown');

  const xbegin = effects('xbegin',[],{instructionId:'p5-3:xbegin-owner'});
  const pconfig = effects('pconfig',[],{instructionId:'p5-3:pconfig-owner'});
  for (const [bundle, opName] of [[xbegin,'xbegin'],[pconfig,'pconfig']]) {
    assert.equal(bundle.completeness,'exact-with-intrinsic',opName);
    assert.equal(bundle.metadata.operation,opName);
    assert.equal(bundle.metadata.environmentExact,true,opName);
    assert.equal(intrinsics(bundle,`x86.system.${opName}`).length,1,opName);
  }
  assert.equal(xbegin.metadata.systemCategory,'control-transfer');
  assert.equal(xbegin.controlEffect.kind,'conditional-branch');
  assert.equal(pconfig.metadata.systemCategory,'implicit-memory');
  assert.ok(pconfig.possibleFaults.some((fault)=>fault.kind==='general-protection'));
});
