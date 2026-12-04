import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgramIndex, mergeProgramScans } from '../../../js/program.js';
import { extractCallGraphFromProgram } from '../../../js/analysis/wasm-suite.js';

test('WASM graph fast path cannot re-promote a missing call-kind entry', () => {
  const caller = 0x1000n, target = 0x2000n;
  const symbols = {
    funcs: BigUint64Array.of(caller, target), functionCount: 2,
    functionAt(address) {
      const start = [caller, target].find(s => address >= s && address < s + 0x40n);
      return start == null ? null : { start, end: start + 0x40n };
    },
    nameAt() { return null; },
  };
  const region = { id: 'text', vmAddr: caller, size: 0x40n };
  const base = {
    regionId: region.id, vmAddr: caller,
    callFrom: BigUint64Array.of(caller + 4n),
    callTo: BigUint64Array.of(target),
  };
  function graph(kind) {
    return new ProgramIndex(mergeProgramScans([{ ...base, callKind: kind }], { regions: [region] }), symbols, region);
  }
  const known = extractCallGraphFromProgram(graph(Uint8Array.of(1)), symbols);
  assert.equal(known.edgeSrc.length, 1, 'positive control: typed tail call reaches structural input');
  const unknown = graph(new Uint8Array(0));
  const incoming = unknown.edgesOf(target, { direction: 'in' });
  assert.equal(incoming.complete, false);
  assert.equal(incoming.length, 0);
  const projected = extractCallGraphFromProgram(unknown, symbols);
  assert.equal(projected.edgeSrc.length, 0, 'unknown kind must not enter the numeric graph');
  assert.equal(projected.edgeDst.length, 0);
});
