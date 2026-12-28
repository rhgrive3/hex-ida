import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/macho.js';
import { parseMachO } from '../js/binary/macho.js';
import { parseAppleCodeSignature } from '../js/apple/knowledge.js';
import { parseUnifiedLanguageMetadata } from '../js/metadata/index.js';

const utf8 = (text) => new TextEncoder().encode(text);
const xml = (body) => [5, 0xfade7171, utf8(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>\n`)];
const der = [7, 0xfade7172, Uint8Array.of(0x70, 15, 2, 1, 1, 0xb0, 10, 0x30, 8, 12, 3, 97, 112, 112, 1, 1, 255)];

function signature(...entries) {
  const directory = new Uint8Array(40);
  const view = new DataView(directory.buffer);
  view.setUint32(0, 0x20001);
  view.setUint32(8, 48);
  view.setUint32(12, 44);
  directory.set([32, 2, 0, 12, 0, 0, 0, 0, 97, 112, 112, 0], 28);
  entries.unshift([0, 0xfade0c02, directory]);
  let pos = 12 + entries.length * 8;
  const bytes = new Uint8Array(pos + entries.reduce((n, entry) => n + 8 + entry[2].length, 0));
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0xfade0cc0);
  dv.setUint32(4, bytes.length);
  dv.setUint32(8, entries.length);
  entries.forEach(([type, magic, payload], i) => {
    dv.setUint32(12 + i * 8, type);
    dv.setUint32(16 + i * 8, pos);
    dv.setUint32(pos, magic);
    dv.setUint32(pos + 4, payload.length + 8);
    bytes.set(payload, pos + 8);
    pos += payload.length + 8;
  });
  return bytes;
}

function macho(payload, count = 1) {
  const start = 32 + 16 * count;
  const bytes = new Uint8Array(start + payload.length);
  const dv = new DataView(bytes.buffer);
  [0xfeedfacf, 0x0100000c, 2, 1, count, count * 16].forEach((x, i) => dv.setUint32(i * 4, x, true));
  for (let off = 32; off < start; off += 16) {
    [0x1d, 16, start, payload.length].forEach((x, i) => dv.setUint32(off + i * 4, x, true));
  }
  bytes.set(payload, start);
  return bytes;
}

test('ENT-SLOTS: Mach-O retains XML and DER separately without claiming signature validity', () => {
  const bytes = macho(signature(xml('<key>app</key><false/><key>groups</key><array><string>A&amp;B</string><integer>42</integer></array>'), der));
  const sig = parseMachO(bytes).metadata.codeSignature;
  assert.equal(sig.status, 'structurally-valid');
  assert.equal(sig.validity, 'unknown');
  assert.deepEqual(sig.entitlements.map(e => e.format), ['xml', 'der']);
  assert.equal(sig.entitlements[0].values.app, false);
  assert.deepEqual(sig.entitlements[0].values.groups, ['A&B', 42]);
  assert.equal(sig.entitlements[1].values.app, true);
  assert.equal(sig.entitlements[0].offset, sig.blobs[1].provenance.blobOffset + 8n);
  assert.ok(Object.isFrozen(sig.entitlements[0].values));
});

test('ENT-SLOTS: invalid slots, duplicate keys, malformed DER and excessive nesting publish no values', () => {
  const item = xml('<key>a</key><true/>');
  const duplicate = parseAppleCodeSignature(signature(item, item));
  assert.equal(duplicate.status, 'malformed');
  assert.deepEqual(duplicate.reasons, ['blob-type-duplicate']);
  assert.equal(duplicate.entitlements, undefined);
  for (const entries of [[[5, der[1], der[2]]], [[7, der[1], der[2].slice(0, -1)]],
    [xml('<key>a</key><true/><key>a</key><false/>')], [xml('<key>a</key><string>&external;</string>')],
    [xml('<key>a</key>' + '<array>'.repeat(80) + '</array>'.repeat(80))]]) {
    const sig = parseAppleCodeSignature(signature(...entries));
    assert.equal(sig.entitlements.length, 1);
    assert.notEqual(sig.entitlements[0].status, 'parsed');
    assert.equal(sig.entitlements[0].values, undefined);
  }
  assert.deepEqual(parseAppleCodeSignature(signature()).entitlements, []);
});

test('ENT-SLICE: signature reads use the selected slice and reject duplicates and foreign ranges', async () => {
  const bytes = macho(signature(der));
  const size = BigInt(bytes.length);
  const info = globalThis.MachO.parseSlice(bytes.buffer, 100n, size);
  assert.equal(info.codeSignature.valid, true);
  assert.equal(globalThis.MachO.parseSlice(bytes.buffer, 100n, size - 1n).codeSignature.valid, false);
  const twice = macho(signature(der), 2);
  assert.equal(globalThis.MachO.parseSlice(twice.buffer, 0n, BigInt(twice.length)).codeSignature.valid, false);
  const { readSliceEntitlements } = await import('../js/apple/read-entitlements.js');
  const file = new Blob([new Uint8Array(100), bytes]);
  const entries = await readSliceEntitlements(file, { offset: 100n, size, info });
  assert.equal(entries[0].values.app, true);
  assert.equal(entries[0].offset, BigInt(file.size - der[2].length));
  await assert.rejects(readSliceEntitlements(file, { offset: 100n, size: size - 1n, info }), /range/);
});

test('UE-REFLECTION: recover UHT names and qualified script paths as candidates', async () => {
  const ctor = 'Z_Construct_UClass_AHero';
  const { results, authoritative } = await parseUnifiedLanguageMetadata({
    symbols: [`__Z${ctor.length}${ctor}v`, 'Z_Construct_UClass_AHero_NoRegister()',
      '?Z_Construct_UFunction_AHero_Jump@@YAPEAVUFunction@@XZ',
      'Z_Construct_UScriptStruct_FStats', 'Z_Construct_UEnum_Game_EMode', 'Z_Construct_UPackage__Script_Game'],
    strings: [{ text: '/Script/Game.Hero', addr: 0x100n }, "Class'/Script/Game.Hero'", '/Script/Game.Hero:Run'],
  });
  assert.equal(authoritative, false);
  const ue = results.find(r => r.ecosystem === 'unreal');
  assert.ok(ue);
  assert.equal(ue.result.completeness.complete, false);
  assert.deepEqual(ue.provider.types().records.map(r => r.name), ['AHero', 'FStats', 'Game.EMode', 'Game.Hero']);
  assert.deepEqual(ue.provider.methods().records.map(r => r.name), ['AHero::Jump', 'Game.Hero::Run']);
  assert.equal(ue.provider.methods().records[0].address, null);
  assert.equal(ue.provider.types().records.at(-1).descriptor.sourceAddress, '0x100');
  assert.equal(ue.provider.symbols().records.filter(r => r.kind === 'module').length, 1);
});

test('UE-REFLECTION: no generic engine hints, bad mangling or arbitrary substrings, explicit scan limits', async () => {
  const noise = await parseUnifiedLanguageMetadata({
    symbols: ['__Z1Z_Construct_UClass_Foov', 'FooZ_Construct_UClass_A', 'UObject', 'FNamePool'],
    strings: ['UE4', 'UnrealEngine', 'path /Script/Game.Foo', '/Script/../bad'],
  });
  assert.deepEqual(noise.ecosystems, []);
  const { results: [ue] } = await parseUnifiedLanguageMetadata({ strings: ['/Script/Test.A', '/Script/Test.B'] }, { maxRecords: 1 });
  assert.equal(ue.result.completeness.capped, true);
  assert.equal(ue.provider.types().records.length, 1);
});

test('UE-REFLECTION: property symbols round-trip across encodings and pages', async () => {
  const owner = 'Z_Construct_UClass_AHero_Statics';
  const { results } = await parseUnifiedLanguageMetadata({
    symbols: [
      { name: `__ZN${owner.length}${owner}13NewProp_ScoreE`, address: 0x234n },
      `?NewProp_Label@${owner}@@2UFStrPropertyParams@UECodeGen_Private@@B`,
      `${owner}::NewProp_Score`, `__ZN3${owner}11NewProp_BadE`,
    ],
    strings: ["/Script/CoreUObject.Class'/Script/Game.Hero'", "Class'/Script/Game.Hero:Run'"],
  });
  const ue = results.find(r => r.ecosystem === 'unreal');
  assert.ok(ue);
  const first = ue.provider.fields(null, { limit: 1 });
  assert.equal(first.records[0].name, 'AHero::Score');
  assert.equal(first.records[0].descriptor.sourceAddress, '0x234');
  assert.equal(first.nextCursor, '1');
  const last = ue.provider.fields(null, { limit: 1, cursor: first.nextCursor });
  assert.equal(last.records[0].name, 'AHero::Label');
  assert.equal(last.nextCursor, null);
  assert.equal(ue.result.counts.field, 2);
  assert.equal(ue.result.counts.method, 0);
  assert.equal(ue.provider.types().records[0].name, 'Game.Hero');
});

test('ENT-SLOTS: nested XML and DER arrays, literal keys, and per-slot limits', () => {
  const nested = xml('<key>__proto__</key><dict><key>name</key><string>&#x41;&#66;</string></dict>');
  const list = [7, 0xfade7172, Uint8Array.of(0x31, 15, 0x30, 13, 12, 3, 97, 112, 112, 0x30, 6, 12, 1, 65, 2, 1, 255)];
  const { entitlements } = parseAppleCodeSignature(signature(nested, list));
  assert.equal(entitlements[0].values.__proto__.name, 'AB');
  assert.equal(Object.getPrototypeOf(entitlements[0].values), null);
  assert.deepEqual(entitlements[1].values.app, ['A', -1]);
  const large = [5, 0xfade7171, new Uint8Array(1024 * 1024 + 1)];
  const limited = parseAppleCodeSignature(signature(large, der)).entitlements;
  assert.equal(limited[0].status, 'partial');
  assert.equal(limited[1].values.app, true);
});
