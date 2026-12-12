import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { forEachX86BrowserSession } from './helpers/x86-browser-effects.mjs';
import { dispatchX86MachineEffects } from '../../js/targets/architecture/x86_64/effects/index.js';
import { X86_LONG64_DECODER_WITNESSES } from '../../tools/validation/machine-effects/fixtures/x86-long64-decoder-witnesses.mjs';
import { bytesFromX86Long64WitnessHex } from '../../tools/validation/machine-effects/x86-long64-decoder-denominator.mjs';
import {
  X86_LONG64_CLOSURE_MATRIX_ID,
  X86_LONG64_CLOSURE_MATRIX_SCHEMA,
  evaluateX86Long64ClosureMatrix,
  validateX86Long64ClosureMatrix,
} from '../../tools/validation/machine-effects/x86-long64-closure-matrix.mjs';

// Exercise the default production path in BOTH engines before applying the
// terminal acceptance assertions. No forged provenance, Node semantic evidence,
// closureMatrixTerminal override, witness substitution or skipped partial row.
const matrices=[];
const proofPath=process.env.HEX_X86_CLOSURE_PROOF;
const targetSha=process.env.HEX_X86_CLOSURE_TARGET_SHA;
function publishProof(validated, failure = null) {
  if (!proofPath) return;
  assert.match(targetSha ?? '', /^[0-9a-f]{40}$/);
  mkdirSync(dirname(proofPath), {recursive:true});
  const payload = { targetSha, validated, matrices };
  if (failure !== null) payload.failure = failure;
  writeFileSync(proofPath, JSON.stringify(payload)+'\n');
}
assert.equal(X86_LONG64_DECODER_WITNESSES.length,1487);
await forEachX86BrowserSession(async ({engine,browserVersion,decodeAndLift})=>{
  const decodedRows=[];
  const observed=new WeakMap();
  let currentWitnessId=null;
  let currentWitnessName=null;
  try {
    for(const [id,name,hex] of X86_LONG64_DECODER_WITNESSES) {
      currentWitnessId=id;
      currentWitnessName=name;
      const bytes=bytesFromX86Long64WitnessHex(hex);
      const [{decoded:instruction,effects}]=await decodeAndLift(bytes,0x100000n+BigInt(id)*0x20n);
      assert.equal(instruction.instructionCode,id,`${engine}: exact canonical witness ID: ${name}`);
      if (name === 'maskmovdqu') {
        const store=effects.operations.find((op)=>op.intrinsicId==='x86.simd.maskmovdqu');
        assert.equal(store?.effectSummary.memoryRead.scope,'none',`${engine}: maskmovdqu has no memory input`);
        assert.equal(store.effectSummary.memoryWrite.accesses[0].addressExpr.base.registerId,'rdi');
        assert.equal(store.effectSummary.memoryWrite.accesses[0].widthBits,128);
        assert.equal(store.metadata.maskBit,'high-bit-of-each-byte');
      }
      observed.set(instruction,effects);
      decodedRows.push({id,name,hex,instruction});
    }
  } catch (error) {
    publishProof(false, {
      engine,
      browserVersion,
      failingWitnessId: currentWitnessId,
      failingWitnessName: currentWitnessName,
      decodedCount: decodedRows.length,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  // Bundle metadata.family is diagnostic, not dispatcher ownership (e.g.
  // flags, bit-manipulation and foundation). Use the existing canonical
  // dispatcher ONLY for ownership; discard its unbranded Node effect result.
  // Completeness and effects must come exclusively from the actual receiver.
  const matrix=evaluateX86Long64ClosureMatrix(decodedRows,instruction=>{
    assert.ok(observed.has(instruction),'every counted effect must be from the receiver');
    const result=observed.get(instruction);
    const {ownerId}=dispatchX86MachineEffects({...instruction,
      instructionId:result.instructionId,origin:result.origin,mode:result.mode});
    return {ownerId,result};
  });
  matrices.push({engine,browserVersion,matrix});
  // Persist even a non-closed matrix, rather than losing its rows on assertion failure.
  publishProof(false);
  // Bounded diagnostics only; all 1487 rows still participate in the gate.
  console.log(JSON.stringify({engine,browserVersion,matrixId:matrix.matrixId,totalWitnessCount:matrix.totalWitnessCount,
    exactTotal:matrix.exactTotal,partialCount:matrix.partialCount,unownedCount:matrix.unownedCount,
    blockingGapCount:matrix.blockingGapCount,closed:matrix.closed,byCompleteness:matrix.byCompleteness,
    byOwner:matrix.byOwner,completenessByOwner:matrix.completenessByOwner,firstBlockingGaps:matrix.blockingGaps.slice(0,12)}));
});
assert.deepEqual(matrices.map(item=>item.engine),['chromium','webkit']);
for(const {engine,matrix} of matrices) {
  assert.equal(validateX86Long64ClosureMatrix(matrix),true);
  assert.equal(matrix.schemaVersion,X86_LONG64_CLOSURE_MATRIX_SCHEMA);
  assert.equal(matrix.matrixId,X86_LONG64_CLOSURE_MATRIX_ID);
  assert.equal(matrix.totalWitnessCount,1487);
  assert.equal(matrix.unownedCount,0,'No witness may be unowned');
  assert.equal(matrix.rows.length,1487);
  assert.equal(new Set(matrix.rows.map(row=>row.id)).size,1487);

  for(const row of matrix.rows) {
    assert.ok(row.id>=1 && row.id<=1523);
    assert.ok(typeof row.name==='string' && row.name.length>0);
    assert.ok(typeof row.hex==='string' && row.hex.length>0);
    assert.ok(['control','memory','lea','integer','string','atomic','fp','simd','system'].includes(row.ownerId));
    assert.ok(['exact','exact-with-intrinsic','partial'].includes(row.completeness));
    assert.ok(Array.isArray(row.registersRead));
    assert.ok(Array.isArray(row.registersWritten));
    assert.ok(Array.isArray(row.faultKinds));
    assert.ok(typeof row.requiredFeature==='string');
  }
  assert.equal(matrix.partialCount,0,`${engine}: no valid witness may remain partial (${matrix.partialCount}/1487)`);
  assert.equal(matrix.blockingGapCount,0,`${engine}: no semantic closure gap may remain`);
  assert.equal(matrix.closed,true,`${engine}: long-64 witness matrix must be terminal`);
}
publishProof(true);
console.log('x86 long-64 1487 semantic closure matrix: PASS (Chromium and WebKit)');
