import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPACT_DIFF_FUNCTION_SET_SCHEMA,
  SYMMETRIC_DIFF_PROFILE,
  createCompactFunctionSet,
  materializeCompactFunctionSet,
  demoteLowInformationAbsenceClaims,
} from '../js/diff/compact-function-set.js';

function symbols() {
  return {
    funcs:[0x1000n,0x1040n,0x1100n],
    addrs:[0x1000n,0x1040n,0x1100n],
    names:['alpha','beta','gamma'],
    functionStartsComplete:true,
  };
}

test('compact diff function set keeps columns on the main side and materializes rows only in the worker helper', () => {
  const source=symbols();
  const compact=createCompactFunctionSet(source,'arm64',350000);
  assert.equal(compact.schema,COMPACT_DIFF_FUNCTION_SET_SCHEMA);
  assert.equal(compact.evidenceProfile,SYMMETRIC_DIFF_PROFILE);
  assert.notEqual(compact.functionAddresses,source.funcs);
  assert.ok(Object.isFrozen(compact.functionAddresses));
  assert.deepEqual([...compact.functionAddresses],[...source.funcs]);
  assert.equal(compact.total,3);
  assert.equal(compact.complete,true);
  assert.equal(Object.hasOwn(compact,'items'),false);
  const rows=materializeCompactFunctionSet(compact);
  assert.equal(rows.length,3);
  assert.deepEqual(rows.map((row)=>row.name),['alpha','beta','gamma']);
  assert.deepEqual(rows.map((row)=>row.size),[0x40,0xc0,0]);
  assert.ok(rows.every((row)=>row.evidenceProfile===SYMMETRIC_DIFF_PROFILE));
});

test('incomplete discovery stays incomplete without shrinking the function denominator', () => {
  const source=symbols(); source.functionStartsComplete=false;
  const compact=createCompactFunctionSet(source,'arm64',2);
  assert.equal(compact.count,2);
  assert.equal(compact.total,3);
  assert.equal(compact.complete,false);
  assert.equal(compact.truncationReason,'function-budget');
});

test('low-information symmetric profile never turns unmatched functions into definite new/deleted claims', () => {
  const before={address:0x1000n,name:'a'};
  const after={address:0x2000n,name:'b'};
  const result=demoteLowInformationAbsenceClaims({
    deleted:[{before,after:null,status:'deleted',changeType:'deleted',confidence:1}],
    new:[{before:null,after,status:'new',changeType:'new',confidence:1}],
    unresolved:[],
    changes:[
      {before,after:null,status:'deleted',changeType:'deleted',confidence:1},
      {before:null,after,status:'new',changeType:'new',confidence:1},
    ],
  });
  assert.deepEqual(result.deleted,[]);
  assert.deepEqual(result.new,[]);
  assert.equal(result.unresolved.length,2);
  assert.ok(result.unresolved.every((row)=>row.changeType==='unresolved'&&row.confidence===0));
});

// REG-DIFF-RANGE-EVIDENCE: reproduce the ordinary one-immediate ELF edit
// from the product audit, through the same range reader / matcher / demotion.
test('one changed byte in an unresolved same-range pair is observable without claiming function identity', async () => {
  const { readFile } = await import('node:fs/promises');
  const { createSymmetricCodeFunctionSet } = await import('../js/diff/symmetric-function-set.js');
  const { diffFunctions } = await import('../js/diff/index.js');
  const { __symmetricWorkspaceInternalsForTests: { demoteIncompleteAbsenceClaims } } = await import('../js/diff/symmetric-workspace-runtime.js');
  const { observedRangeBytesDiffer } = await import('../js/ui/diff-evidence.js');
  const elf = await readFile(new URL('./phase5/corpus/fixtures/vertical-sysv-amd64.elf', import.meta.url));
  const bytes = elf.subarray(0x1000,0x104d);
  // Buffer.slice aliases storage; make a detached copy before changing it.
  const edited = Uint8Array.from(bytes);
  assert.equal(edited[0x3e],1); edited[0x3e]=2;
  const start=0x401000n, name='p5_vertical_seed';
  const set = (b) => createSymmetricCodeFunctionSet({
    backend:{ readAt:(address,n)=>({found:true,bytes:b.subarray(Number(address-start),Number(address-start)+n)}) },
    symbols:{funcs:[start],funcEnds:[start+77n],nameAt:()=>name,functionStartsComplete:false},
    regions:[{exec:true,vmAddr:start,size:77}], architecture:'x86_64',
  });
  const before=await set(bytes), after=await set(edited);
  const run=(right)=>demoteIncompleteAbsenceClaims(diffFunctions(before,right,{mode:'full',threshold:0.62}), 'incomplete-symmetric-code-evidence');
  assert.deepEqual(run(before).changes.map(c=>c.changeType),['same']);
  const result=run(after);
  assert.deepEqual(result.changes.map(c=>c.changeType),['unresolved','unresolved']);
  assert.ok(result.changes.every(c=>!observedRangeBytesDiffer(c))); // individual, unpaired rows
  const pair={...result.unresolved.find(c=>c.before), after:result.unresolved.find(c=>c.after).after};
  assert.equal(observedRangeBytesDiffer(pair),true);
  for (const override of [
    {name:'not-this-function'}, {address:start+1n}, {architecture:'arm64'}, {architecture:'unknown'},
    {size:76}, {exactBytesHash:null}, {evidenceCompleteness:'partial'},
    {exactBytesHash:pair.before.exactBytesHash}, {evidenceProfile:'symmetric-symbol-fast/v1'},
    {exactBytesHash:'malformed'}, {version:pair.before.version+1},
  ]) assert.equal(observedRangeBytesDiffer({...pair,after:{...pair.after,...override}}),false);
  assert.equal(observedRangeBytesDiffer({...pair,changeType:'same'}),false);
  assert.equal(result.matches.length,0);
});
