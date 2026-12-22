import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HEXDB_DELTA_FORMAT,
  exportHexDbDeltaBundle,
  validateHexDbDeltaBundle,
  importHexDbDeltaBundle,
} from '../js/ui/export-interop.js';
import {
  parseDeltaJson,
  serializeDeltaJson,
  makeDeltaKey,
} from '../js/cache/delta-session.js';
import {
  SESSION_SCHEMA_VERSION,
  HexDbSessionPersistence,
} from '../js/cache/hexdb/session-persistence.js';

function createScratchPersistence(initialDelta) {
  let currentDelta = initialDelta;
  const app = {
    notes: {
      names: new Map(),
      comments: new Map(),
      types: new Map(),
      vars: new Map(),
    },
    bookmarks: { items: new Map() },
  };
  const persistence = new HexDbSessionPersistence({
    app,
    eventTarget: null,
    exportV2Delta: () => currentDelta,
    importV2Delta: (next) => { currentDelta = next; },
  });
  return {
    persistence,
    getDelta: () => currentDelta,
  };
}

test('T02-1a: exportHexDbDeltaBundle/importHexDbDeltaBundle preserve full v2 fingerprint (prefix, size, format, sliceIndex, uuid)', () => {
  const fp = {
    sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    prefix: 'deadbeefcafebabe',
    name: 'UniversalApp',
    size: 4194304,
    format: 'mach-o-fat',
    sliceIndex: 1,
    uuid: '550e8400-e29b-41d4-a716-446655440000',
    architecture: 'arm64',
  };

  const exported = exportHexDbDeltaBundle({ fingerprint: fp, names: { '0x100004000': 'entry' } });
  assert.deepEqual(exported.bundle.fingerprint, fp);

  const imported = importHexDbDeltaBundle(exported.json);
  assert.equal(imported.ok, true, `import failed: ${imported.errors.join('; ')}`);
  assert.deepEqual(imported.state.fingerprint, fp);

  const parsed = parseDeltaJson(exported.json);
  assert.equal(parsed.ok, true, `parseDeltaJson failed: ${parsed.error}`);
  assert.equal(makeDeltaKey(parsed.record.fingerprint), makeDeltaKey(fp));

  const reserialized = serializeDeltaJson(parsed.record);
  const back = importHexDbDeltaBundle(reserialized);
  assert.equal(back.ok, true);
  assert.deepEqual(back.state.fingerprint, fp);
});

test('T02-1b: prefix-only fat Mach-O fingerprint (no sha256) preserves delta key across export/import round-trip', () => {
  const fp = {
    sha256: null,
    prefix: 'abcd1234ef567890',
    name: 'fat_bin',
    size: 2048576,
    format: 'mach-o-fat',
    sliceIndex: 0,
    uuid: '12345678-1234-5678-1234-567812345678',
    architecture: 'x86_64',
  };
  const exported = exportHexDbDeltaBundle({ fingerprint: fp });
  const parsed = parseDeltaJson(exported.json);
  assert.equal(parsed.ok, true);
  assert.equal(makeDeltaKey(parsed.record.fingerprint), makeDeltaKey(fp));
  const imported = importHexDbDeltaBundle(exported.json);
  assert.equal(imported.ok, true);
  assert.deepEqual(imported.state.fingerprint, fp);
});

test('T02-1c: export-interop preserves map keys when customAbis / shiftedPtrs are object maps', () => {
  const input = {
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'maps.bin', format: 'elf', size: 1234, architecture: 'arm64' },
    delta: {
      customAbis: {
        '0x100004000': { cc: '__usercall', spPurgeBytes: 16, args: [{ decl: 'void *p', loc: 'x20' }] },
      },
      stackSlotOverrides: {
        '0x100004000:sp:16': { spOffset: 16, byteSize: 8, type: 'uint64_t', fpRel: false },
      },
      shiftedPtrs: {
        'arg:0': { funcVa: '0x100004000', shiftOffset: 8, parentType: 'Ctx' },
      },
    },
  };

  const valid = validateHexDbDeltaBundle(input);
  assert.equal(valid.valid, true, `validation failed: ${valid.errors.join('; ')}`);

  const imported = importHexDbDeltaBundle(input);
  assert.equal(imported.ok, true, `import failed: ${imported.errors.join('; ')}`);
  assert.equal(imported.state.customAbis.length, 1);
  assert.equal(imported.state.customAbis[0].funcVa, '0x100004000');
  assert.equal(imported.state.shiftedPtrs.length, 1);
  assert.equal(imported.state.shiftedPtrs[0].varKey, 'arg:0');
  assert.equal(imported.state.shiftedPtrs[0].shiftOffset, 8);
});

test('T02-1d: session-persistence preserves entries when v2Delta collections are plain-object maps', () => {
  const { persistence, getDelta } = createScratchPersistence({
    displayHints: {},
    pinnedMasks: {},
    manualSegments: [],
    funcChunks: [],
    customAbis: { '0x1000': { cc: '__usercall', args: [] } },
    stackSlotOverrides: {},
    shiftedPtrs: { 'arg:0': { funcVa: '0x1000', shiftOffset: 8, parentType: 'A' } },
  });

  const res = persistence.applySessionSnapshot({
    version: SESSION_SCHEMA_VERSION,
    binaryKey: 'k-maps',
    v2Delta: {
      customAbis: { '0x2000': { cc: '__cdecl', args: [] } },
      shiftedPtrs: { 'arg:1': { funcVa: '0x2000', shiftOffset: 16, parentType: 'B' } },
    },
  }, { binaryKey: 'k-maps' });

  assert.equal(res.restored, true);
  const merged = getDelta();
  assert.equal(merged.customAbis.length, 2);
  assert.equal(merged.shiftedPtrs.length, 2);
});

test('T02-2: session-persistence keeps stackSlotOverrides unique by (funcVa, fpRel, spOffset)', () => {
  const { persistence, getDelta } = createScratchPersistence({
    displayHints: {},
    pinnedMasks: {},
    manualSegments: [],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: [
      { funcVa: '0x1000', fpRel: false, spOffset: 16, byteSize: 8, type: 'uint64_t', name: 'sp_slot' },
    ],
    shiftedPtrs: [],
  });

  const res = persistence.applySessionSnapshot({
    version: SESSION_SCHEMA_VERSION,
    binaryKey: 'k-stack',
    v2Delta: {
      stackSlotOverrides: [
        { funcVa: '0x1000', fpRel: true, spOffset: 16, byteSize: 8, type: 'int64_t', name: 'fp_slot' },
        { funcVa: '0x1000', fpRel: false, spOffset: 16, byteSize: 4, type: 'uint32_t', name: 'dup_sp_should_skip' },
        { funcVa: '0x1000', slotFlags: 8, spOffset: 24, byteSize: 8, type: 'void *', name: 'fp_flag_slot' },
      ],
    },
  }, { binaryKey: 'k-stack' });

  assert.equal(res.restored, true);
  const slots = getDelta().stackSlotOverrides;
  assert.equal(slots.length, 3, `expected 3 distinct (funcVa, fpRel, spOffset) slots, got ${slots.length}`);
  assert.deepEqual(slots.map((s) => s.name), ['sp_slot', 'fp_slot', 'fp_flag_slot']);
});

test('T02-3a: session-persistence preserves distinct canonical shiftedPtrs (varKey/shiftOffset) and deduplicates legacy key/offset aliases', () => {
  const { persistence, getDelta } = createScratchPersistence({
    displayHints: {},
    pinnedMasks: {},
    manualSegments: [],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: [],
    shiftedPtrs: [
      { funcVa: '0x1000', varKey: 'arg:0', shiftOffset: 8, parentType: 'Node' },
    ],
  });

  const res = persistence.applySessionSnapshot({
    version: SESSION_SCHEMA_VERSION,
    binaryKey: 'k-shift',
    v2Delta: {
      shiftedPtrs: [
        { funcVa: '0x1000', varKey: 'arg:1', shiftOffset: 16, parentType: 'Node' },
        { funcVa: '0x1000', key: 'arg:0', offset: 8, parentType: 'DupLegacy' },
        { funcVa: '0x1000', key: 'arg:2', offset: 0, parentType: 'ZeroLegacy' },
      ],
    },
  }, { binaryKey: 'k-shift' });

  assert.equal(res.restored, true);
  const ptrs = getDelta().shiftedPtrs;
  assert.equal(ptrs.length, 3, `expected 3 distinct shiftedPtrs, got ${ptrs.length}`);
  assert.deepEqual(
    ptrs.map((p) => p.parentType),
    ['Node', 'Node', 'ZeroLegacy'],
  );
});

test('T02-3b: export-interop accepts legacy shiftedPtrs key/offset and aligns them to varKey/shiftOffset', () => {
  const legacyBundle = {
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'legacy-shifted.bin', format: 'mach-o', sliceIndex: 0 },
    delta: {
      shiftedPtrs: [
        { funcVa: '0x100004000', key: 'arg:0', offset: 12, parentType: 'Outer' },
      ],
    },
  };

  const v = validateHexDbDeltaBundle(legacyBundle);
  assert.equal(v.valid, true, `validation failed: ${v.errors.join('; ')}`);

  const imp = importHexDbDeltaBundle(legacyBundle);
  assert.equal(imp.ok, true);
  assert.equal(imp.state.shiftedPtrs.length, 1);
  assert.equal(imp.state.shiftedPtrs[0].varKey, 'arg:0');
  assert.equal(imp.state.shiftedPtrs[0].shiftOffset, 12);
});

test('T02-4: legacy v1 structOverrides + fat Mach-O fingerprint migrate losslessly through export-interop and delta-session', () => {
  const v1 = JSON.stringify({
    format: HEXDB_DELTA_FORMAT,
    version: 1,
    fingerprint: {
      prefix: 'faceb00c12345678',
      name: 'FatLegacy',
      size: 1048576,
      format: 'mach-o-fat',
      sliceIndex: 1,
      uuid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      architecture: 'arm64e',
    },
    delta: {
      structOverrides: {
        '0x100008000': { size: 32, structName: 'HeaderV1' },
      },
      names: { '0x100008000': 'g_hdr' },
    },
  });

  const imp = importHexDbDeltaBundle(v1);
  assert.equal(imp.ok, true);
  assert.equal(imp.migratedFromV1, true);
  assert.equal(imp.state.manualSegments.length, 1);
  assert.equal(imp.state.manualSegments[0].startVa, '0x100008000');
  assert.equal(imp.state.manualSegments[0].byteLen, 32);
  assert.equal(imp.state.fingerprint.sliceIndex, 1);
  assert.equal(imp.state.fingerprint.uuid, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(imp.state.fingerprint.format, 'mach-o-fat');
  assert.equal(imp.state.fingerprint.size, 1048576);
  assert.equal(imp.state.fingerprint.prefix, 'faceb00c12345678');

  const reExport = exportHexDbDeltaBundle(imp.state);
  const parsed = parseDeltaJson(reExport.json);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.record.fingerprint.sliceIndex, 1);
  assert.equal(parsed.record.fingerprint.uuid, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(makeDeltaKey(parsed.record.fingerprint), makeDeltaKey(imp.state.fingerprint));
});
