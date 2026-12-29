import test from 'node:test';
import { getFallbackCount } from '../js/core/wasm-telemetry.js';
import assert from 'node:assert/strict';
import { machOPointerImport, parseChainedBindingSites, resolveMachOPointer } from '../js/binary/macho-dyld.js';
import { ByteView } from '../js/binary/reader.js';
import { buildSwiftMetadataModel, buildSwiftRuntimeIndex } from '../js/swift.js';
import { parseSwiftCaptureSection } from '../js/swift-context.js';

const ERROR = '_$ss5ErrorMp', DELETED = '_swift_deletedMethodError';
const TYPES = 0x1000n, PROTOCOLS = 0x1100n, CONFORMANCES = 0x1200n, CAPTURES = 0x1300n;
const TYPE = 0x2000n, OWN = 0x3000n, SLOT = 0x3800n, LOCAL = 0x4000n, EXTERNAL = 0x4100n, WITNESS = 0x5000n, CODE = 0x6000n;
const BIND = 1n << 63n; // raw word of an import slot in this synthetic image

/** A file with one type, one own protocol and two conformances. */
function swift({ flags = 0, imported = new Map([[SLOT, ERROR]]), witness = CODE } = {}) {
  const memory = new Uint8Array(0x7000), view = new DataView(memory.buffer);
  const rel = (at, to, bit = 0) => view.setInt32(Number(at), Number(to - at) | bit, true);
  const text = (at, value) => memory.set(new TextEncoder().encode(value + '\0'), Number(at));
  rel(TYPES, TYPE); rel(PROTOCOLS, OWN); rel(CONFORMANCES, LOCAL); rel(CONFORMANCES + 4n, EXTERNAL);
  view.setUint32(Number(TYPE), 17, true); rel(TYPE + 8n, 0x2100n); text(0x2100n, 'Failure');
  view.setUint32(Number(OWN), 3, true); rel(OWN + 8n, 0x3100n); text(0x3100n, 'Own');
  view.setUint32(Number(OWN) + 16, 1, true); view.setUint32(Number(OWN) + 24, 1, true); // one callable method
  rel(LOCAL, OWN); rel(LOCAL + 4n, TYPE); rel(LOCAL + 8n, WITNESS); view.setUint32(Number(LOCAL) + 12, flags, true);
  view.setBigUint64(Number(WITNESS), LOCAL, true); view.setBigUint64(Number(WITNESS) + 8, witness, true);
  // The other one names its protocol through an import slot: no witness table address.
  rel(EXTERNAL, SLOT, 1); rel(EXTERNAL + 4n, TYPE); view.setBigUint64(Number(SLOT), BIND, true);
  const asked = [];
  const read = async (at, length) => Number(at) >= memory.length ? null : memory.slice(Number(at), Number(at) + length);
  const sections = [
    { section:'__swift5_types', vmAddr:TYPES, size:4 }, { section:'__swift5_protos', vmAddr:PROTOCOLS, size:4 },
    { section:'__swift5_proto', vmAddr:CONFORMANCES, size:8 },
  ];
  const options = {
    budget:128, resolvePointer:async raw => raw & BIND ? null : raw,
    resolveImport:async (raw, { address }) => { asked.push(address); return raw & BIND ? imported.get(address) ?? null : null; },
  };
  return { build:(extra = {}) => buildSwiftMetadataModel(read, sections, { ...options, ...extra }), asked };
}

test('REG-SWIFT-EXTERNAL-PROTOCOL: a conformance to a protocol of another library is read', async () => {
  const file = swift(), model = await file.build();
  assert.equal(model.conformances.length, 2);
  const external = model.conformances[1];
  assert.deepEqual([external.protocol, external.protocolSymbol, external.protocolName], [null, ERROR, 'Swift.Error']);
  assert.equal(model.completeness.conformances.complete, true);
  assert.deepEqual(model.coverage, { complete:true, witnessTablesSkipped:0 });
  assert.equal(model.complete, true);
  assert.deepEqual(file.asked, [SLOT]);
  // It names the protocol for the reader, and creates no identity in this file.
  const [, row] = buildSwiftRuntimeIndex(model).conformancesByType.values().next().value;
  assert.deepEqual([row.protocolName, row.protocolIdentity ?? null], ['Swift.Error', null]);
});

test('REG-SWIFT-EXTERNAL-PROTOCOL: a pointer without a proven import stays an invalid record', async () => {
  for (const extra of [{ resolveImport:async () => null }, { resolveImport:undefined }, { resolveImport:async () => { throw new Error('gone'); } }]) {
    const model = await swift().build(extra);
    assert.equal(model.conformances.length, 1);
    assert.equal(model.completeness.conformances.complete, false);
    assert.equal(model.coverage.complete, false);
  }
  assert.ok(getFallbackCount('swift:resolve_import_error') > 0, 'a failed lookup is counted');
  await assert.rejects(swift().build({ resolveImport:async () => { throw new DOMException('stop', 'AbortError'); } }), { name:'AbortError' });
});

test('REG-SWIFT-COVERAGE: a skipped table is counted, an unread one is a gap, and both keep the proof strict', async () => {
  const conditional = await swift({ flags:1 << 8 }).build();
  assert.equal(conditional.complete, false);
  assert.deepEqual(conditional.coverage, { complete:true, witnessTablesSkipped:1 });
  // The entry of a removed method was read, but it has no target in this file.
  const removed = await swift({ witness:BIND, imported:new Map([[SLOT, ERROR], [WITNESS + 8n, DELETED]]) }).build();
  assert.equal(removed.witnessTables[0].entries[0].importName, DELETED);
  assert.deepEqual([removed.complete, removed.coverage.complete], [false, true]);
  const damaged = await swift({ witness:BIND }).build();
  assert.deepEqual([damaged.complete, damaged.coverage.complete], [false, false]);
});

test('REG-SWIFT-CAPTURES: a long capture section is read to its end', async () => {
  const count = 1468, data = new Uint8Array(count * 12), range = { addr:CAPTURES, size:BigInt(data.length) };
  const read = async (at, length) => data.slice(Number(at - CAPTURES), Number(at - CAPTURES) + length);
  const { completeness } = await parseSwiftCaptureSection(read, range, { budget:20000 });
  assert.deepEqual([completeness.complete, completeness.parsed, completeness.scannedBytes], [true, count, data.length]);
  const small = await parseSwiftCaptureSection(read, range, { budget:100 });
  assert.deepEqual([small.completeness.complete, small.completeness.reason], [false, 'capture-descriptor-count-budget']);
});

test('REG-SWIFT-EXTERNAL-PROTOCOL: only an exact recorded bind names an import', () => {
  const image = (raw, imports = [{ name:ERROR, sites:[] }]) => {
    const bytes = new Uint8Array(0x1200), view = new DataView(bytes.buffer), segment =
      { name:'__DATA', address:0x2000n, size:0x1000n, fileOffset:0x100n, fileSize:0x1000n };
    view.setUint32(4, 0x1c, true); view.setUint32(0x1c, 1, true); view.setUint32(0x20, 8, true);
    view.setUint32(0x24, 24, true); view.setUint16(0x28, 0x1000, true); view.setUint16(0x2a, 2, true);
    view.setBigUint64(0x2c, 0x1000n, true); view.setUint16(0x38, 1, true);
    view.setBigUint64(0x100, raw, true);
    const out = { imageBase:0x1000n, bits:64, segments:[segment], imports, metadata:{ chainedFixups:{ complete:true } }, warnings:[], libraries:[],
      addressToOffset:a => a >= 0x2000n && a < 0x3000n ? a - 0x2000n + 0x100n : null, sectionAt:() => null, segmentAt:() => null };
    parseChainedBindingSites(new ByteView(bytes), { offset:0, size:0x80 }, out, imports, [segment]);
    return out;
  };
  const at = { address:0x2000n }, plain = image(BIND);
  assert.equal(resolveMachOPointer(plain, BIND, at), null);
  assert.equal(machOPointerImport(plain, BIND, at), ERROR);
  assert.equal(machOPointerImport(plain, BIND | 1n << 51n, at), null, 'another word than the recorded one');
  assert.equal(machOPointerImport(plain, BIND, { address:0x2008n }), null, 'no bind is recorded there');
  assert.equal(machOPointerImport(plain, BIND), null);
  const addend = BIND | 8n << 24n;
  assert.equal(machOPointerImport(image(addend), addend, at), null, 'an address behind the symbol is not the symbol');
  const twice = image(BIND);
  twice.imports.push({ name:'_other', sites:twice.imports[0].sites });
  assert.equal(machOPointerImport(twice, BIND, at), null, 'two names for one slot');
});
