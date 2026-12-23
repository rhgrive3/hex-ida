import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

async function runPrepass(edgeKind, overwrite = true) {
  // Real ADRP x0, NOP, literal load into x0, then B or B.EQ back to NOP.
  const words = new Uint32Array([0x90000000, 0xd503201f, overwrite ? 0x58000000 : 0xd503201f,
    edgeKind === 1 ? 0x17fffffe : 0x54ffffc0]);
  const bytes = new Uint8Array(words.buffer);
  const context = {
    BigInt, Number, Map, Set, Array, Math, DataView, console,
    functionStartsForRegion:()=>[],
    cancelled:()=>false,
    readRange:async(offset,length)=>bytes.slice(Number(offset),Number(offset)+length),
    yieldToQueue:async()=>{},
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../js/words.js', import.meta.url), 'utf8'), context);
  const source = fs.readFileSync(new URL('../js/worker-loop-unconditional-fix.js', import.meta.url),'utf8');
  vm.runInContext(source,context);
  return await context.__backwardLoopEntryKills({size:16n,fileOffset:0n,vmAddr:0x1000n},'r');
}

for (const kind of [1,2]) {
  const result = await runPrepass(kind);
  assert.equal(result.cancelled,false);
  assert.deepEqual([...result.entries.get(0x1004n)],[0], kind===1 ? 'unconditional B back-edge must seed x0 kill' : 'conditional back-edge regressed');
  const preserved = await runPrepass(kind, false);
  assert.equal(preserved.cancelled, false);
  assert.equal(preserved.entries.get(0x1004n)?.has(0) ?? false, false, 'a loop with no writes must retain the ADRP base');
}

const wired = fs.readFileSync(new URL('../js/worker.js',import.meta.url),'utf8');
assert.match(wired,/worker-loop-provenance-fix\.js[\s\S]*worker-loop-unconditional-fix\.js/,'#2117 shared prepass must be loaded with #1900 request handling');
console.log('issue #2117 regression: PASS');
