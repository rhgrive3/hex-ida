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
import {
  createManualRecoveryPopoverController,
} from '../js/ui/manual-recovery-popover.js';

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

test('T02-R1-1: manual-recovery-popover setStackSlotOverride keeps same-offset spRel and fpRel entries distinct', () => {
  const ctrl = createManualRecoveryPopoverController();
  const r1 = ctrl.setStackSlotOverride({
    funcVa: '0x100004000',
    fpRel: false,
    spOffset: 16,
    byteSize: 8,
    type: 'uint64_t',
    name: 'sp_slot',
  });
  const r2 = ctrl.setStackSlotOverride({
    funcVa: '0x100004000',
    fpRel: true,
    spOffset: 16,
    byteSize: 8,
    type: 'int64_t',
    name: 'fp_slot',
  });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  const slots = ctrl.exportState().stackSlotOverrides;
  assert.equal(slots.length, 2, `expected 2 distinct (funcVa, fpRel, spOffset) overrides, got ${slots.length}`);
  assert.deepEqual(slots.map((s) => [s.fpRel, s.name]), [[false, 'sp_slot'], [true, 'fp_slot']]);

  // Updating the same (funcVa, fpRel=false, spOffset=16) replaces only the spRel entry
  const r3 = ctrl.setStackSlotOverride({
    funcVa: '0x100004000',
    fpRel: false,
    spOffset: 16,
    byteSize: 4,
    type: 'uint32_t',
    name: 'sp_slot_updated',
  });
  assert.equal(r3.ok, true);
  const updated = ctrl.exportState().stackSlotOverrides;
  assert.equal(updated.length, 2);
  assert.deepEqual(updated.map((s) => [s.fpRel, s.name]), [[false, 'sp_slot_updated'], [true, 'fp_slot']]);
});

test('T02-R1-2: stackSlotOverrides object-map keys (<va>:(sp|fp):<offset>) preserve funcVa and fpRel in export-interop and session-persistence', () => {
  const mapInput = {
    '0x100004000:sp:16': { spOffset: 16, byteSize: 8, type: 'uint64_t', name: 'fn1_sp' },
    '0x100004000:fp:16': { spOffset: 16, byteSize: 8, type: 'int64_t', name: 'fn1_fp' },
    '0x100008000:sp:16': { spOffset: 16, byteSize: 4, type: 'uint32_t', name: 'fn2_sp' },
  };

  const imp = importHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'stack-map.bin', format: 'mach-o', sliceIndex: 0 },
    delta: { stackSlotOverrides: mapInput },
  });
  assert.equal(imp.ok, true, `import failed: ${imp.errors.join('; ')}`);
  assert.equal(imp.state.stackSlotOverrides.length, 3);
  assert.deepEqual(
    imp.state.stackSlotOverrides.map((s) => [s.funcVa, s.fpRel, s.spOffset, s.name]),
    [
      ['0x100004000', false, 16, 'fn1_sp'],
      ['0x100004000', true, 16, 'fn1_fp'],
      ['0x100008000', false, 16, 'fn2_sp'],
    ],
  );

  const { persistence, getDelta } = createScratchPersistence({
    displayHints: {},
    pinnedMasks: {},
    manualSegments: [],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: { '0x100004000:sp:16': { spOffset: 16, byteSize: 8, type: 'uint64_t', name: 'fn1_sp' } },
    shiftedPtrs: [],
  });
  const mergedRes = persistence.applySessionSnapshot({
    version: SESSION_SCHEMA_VERSION,
    binaryKey: 'k-stack-map',
    v2Delta: {
      stackSlotOverrides: {
        '0x100004000:fp:16': { spOffset: 16, byteSize: 8, type: 'int64_t', name: 'fn1_fp' },
        '0x100008000:sp:16': { spOffset: 16, byteSize: 4, type: 'uint32_t', name: 'fn2_sp' },
      },
    },
  }, { binaryKey: 'k-stack-map' });
  assert.equal(mergedRes.restored, true);
  assert.equal(getDelta().stackSlotOverrides.length, 3);
});

test('T02-R1-3: exportHexDbDeltaBundle normalizes legacy shiftedPtrs key/offset to varKey/shiftOffset for arrays and maps', () => {
  const arrOut = exportHexDbDeltaBundle({
    fingerprint: { name: 'exp-shifted.bin' },
    shiftedPtrs: [{ funcVa: '0x1000', key: 'arg:0', offset: 12, parentType: 'Outer' }],
  });
  assert.equal(arrOut.bundle.delta.shiftedPtrs[0].varKey, 'arg:0');
  assert.equal(arrOut.bundle.delta.shiftedPtrs[0].shiftOffset, 12);

  const mapOut = exportHexDbDeltaBundle({
    fingerprint: { name: 'exp-shifted-map.bin' },
    shiftedPtrs: { 'arg:1': { funcVa: '0x2000', key: 'arg:1', offset: 0, parentType: 'Zero' } },
  });
  assert.equal(mapOut.bundle.delta.shiftedPtrs['arg:1'].varKey, 'arg:1');
  assert.equal(mapOut.bundle.delta.shiftedPtrs['arg:1'].shiftOffset, 0);
});

test('T02-R1-4: session-persistence falls back to legacy key when varKey is empty or whitespace', () => {
  const { persistence, getDelta } = createScratchPersistence({
    displayHints: {},
    pinnedMasks: {},
    manualSegments: [],
    funcChunks: [],
    customAbis: [],
    stackSlotOverrides: [],
    shiftedPtrs: [{ funcVa: '0x1000', varKey: '   ', key: 'arg:0', shiftOffset: 8, parentType: 'Base' }],
  });

  const res = persistence.applySessionSnapshot({
    version: SESSION_SCHEMA_VERSION,
    binaryKey: 'k-blank-varkey',
    v2Delta: {
      shiftedPtrs: [
        { funcVa: '0x1000', varKey: 'arg:0', shiftOffset: 8, parentType: 'DupCanonicalShouldSkip' },
        { funcVa: '0x1000', varKey: '', key: 'arg:1', shiftOffset: 8, parentType: 'DistinctBlankVarKey' },
      ],
    },
  }, { binaryKey: 'k-blank-varkey' });

  assert.equal(res.restored, true);
  assert.deepEqual(getDelta().shiftedPtrs.map((p) => p.parentType), ['Base', 'DistinctBlankVarKey']);
});

test('T02-R2: validateHexDbDeltaBundle accepts blank varKey with valid legacy key and popover checks slotFlags FP_REL bit', () => {
  const v = validateHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'r2.bin', format: 'mach-o', sliceIndex: 0 },
    delta: {
      shiftedPtrs: [{ funcVa: '0x1000', varKey: '   ', key: 'arg:0', offset: 12, parentType: 'Node' }],
    },
  });
  assert.equal(v.valid, true, `expected valid bundle, got: ${v.errors.join('; ')}`);

  const ctrl = createManualRecoveryPopoverController();
  const baseRes = ctrl.setStackSlotOverride({
    funcVa: '0x100004000',
    fpRel: false,
    slotFlags: 8,
    spOffset: 16,
    byteSize: 8,
    type: 'uint64_t',
    name: 'flag_fp',
  });
  const spRes = ctrl.setStackSlotOverride({
    funcVa: '0x100004000',
    fpRel: false,
    slotFlags: 0,
    spOffset: 16,
    byteSize: 8,
    type: 'uint64_t',
    name: 'plain_sp',
  });
  assert.equal(baseRes.ok, true);
  assert.equal(spRes.ok, true);
  assert.equal(ctrl.exportState().stackSlotOverrides.length, 2, 'slotFlags & 8 (HEX_STACK_FLAG_FP_REL) must stay distinct from spRel');
});

test('T02-R3: negative rejections and signed hex / string sliceIndex / non-string fingerprint guards', () => {
  // shiftedPtrs missing both varKey and key
  const noVarKey = validateHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'neg.bin', format: 'mach-o', sliceIndex: 0 },
    delta: { shiftedPtrs: [{ funcVa: '0x1000', shiftOffset: 8, parentType: 'Node' }] },
  });
  assert.equal(noVarKey.valid, false);
  assert.ok(noVarKey.errors.some((e) => /shiftedPtrs\[0\]\.varKey is required/.test(e)), `unexpected errors: ${noVarKey.errors.join('; ')}`);

  // customAbis invalid funcVa / fnVa (including array-form empty funcVa with invalid fnVa)
  const badAbi = validateHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'neg.bin', format: 'mach-o', sliceIndex: 0 },
    delta: {
      customAbis: [
        { funcVa: '', fnVa: 'not-a-va', args: [] },
      ],
    },
  });
  assert.equal(badAbi.valid, false);
  assert.ok(badAbi.errors.some((e) => /customAbis\[0\]\.funcVa is invalid/.test(e)), `unexpected errors: ${badAbi.errors.join('; ')}`);

  // customAbis array-form empty funcVa falls back to valid fnVa
  const fallbackAbi = validateHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'neg.bin', format: 'mach-o', sliceIndex: 0 },
    delta: {
      customAbis: [
        { funcVa: '   ', fnVa: '0x2000', args: [] },
      ],
    },
  });
  assert.equal(fallbackAbi.valid, true, `expected valid fallback fnVa, got: ${fallbackAbi.errors.join('; ')}`);

  // stackSlotOverrides invalid spOffset
  const badSlot = validateHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'neg.bin', format: 'mach-o', sliceIndex: 0 },
    delta: {
      stackSlotOverrides: [{ funcVa: '0x1000', spOffset: 'bad', byteSize: 8 }],
    },
  });
  assert.equal(badSlot.valid, false);
  assert.ok(badSlot.errors.some((e) => /stackSlotOverrides\[0\]\.spOffset must be an integer/.test(e)), `unexpected errors: ${badSlot.errors.join('; ')}`);

  // negative hex offset "-0x10" in stackSlotOverrides map key parses to -16
  const negHex = importHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { name: 'neg.bin', format: 'mach-o', sliceIndex: 0 },
    delta: {
      stackSlotOverrides: {
        '0x1000:fp:-0x10': { byteSize: 8, type: 'int64_t', name: 'saved_neg' },
      },
    },
  });
  assert.equal(negHex.ok, true, `expected -0x10 map key to pass, got: ${(negHex.errors || []).join('; ')}`);
  assert.equal(negHex.state.stackSlotOverrides[0].spOffset, -16);
  assert.equal(negHex.state.stackSlotOverrides[0].fpRel, true);

  // non-string sha256 / name (object or array) must normalize to null, never "[object Object]"
  const badFpObj = importHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { sha256: { bad: true }, name: ['not', 'a', 'string'], format: 'mach-o', sliceIndex: '1' },
    delta: {},
  });
  assert.equal(badFpObj.ok, true);
  assert.equal(badFpObj.state.fingerprint.sha256, null);
  assert.equal(badFpObj.state.fingerprint.name, null);
  // numeric string sliceIndex "1" parses as safe integer 1
  assert.equal(badFpObj.state.fingerprint.sliceIndex, 1);

  const badFpArr = importHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT,
    version: 2,
    fingerprint: { sha256: ['deadbeef'], name: { bad: 1 }, sliceIndex: 'not-an-int' },
    delta: {},
  });
  assert.equal(badFpArr.ok, true);
  assert.equal(badFpArr.state.fingerprint.sha256, null);
  assert.equal(badFpArr.state.fingerprint.name, null);
  assert.equal(badFpArr.state.fingerprint.sliceIndex, -1);
});

test('REG-RECOVERY-CANONICAL: restore, bundle import and file replay agree on aliases and map keys', async () => {
  const { V6Workbench } = await import('../js/ui/v6-workbench-bridge.js');
  const incoming = {
    customAbis: { '0x1000': { fnVa: '', args: [] } },
    stackSlotOverrides: {
      '0x1000:fp:16': { byteSize: 8, type: 'uint64_t', slotFlags: 0, name: 'fp_slot' },
      '0x1000:sp:16': { offset: 32, byteSize: 8, name: 'alias_slot' },
      '4096:sp:16': { byteSize: 8, name: 'must_not_replace_live' },
    },
    shiftedPtrs: {
      'arg:0': { funcVa: '0x1000', offset: 12, parentType: 'Node' },
      'arg:1': { funcVa: '0x1000', shiftOffset: 0, offset: 12, parentType: 'Zero' },
    },
  };
  const live = {
    stackSlotOverrides: [{ funcVa: '0x1000', spOffset: 16, byteSize: 8, slotFlags: 0, name: 'live_sp' }],
    shiftedPtrs: [{ funcVa: '0x1000', varKey: 'arg:2', shiftOffset: 4, parentType: 'Live' }],
  };
  const slots = (d) => d.stackSlotOverrides.map((s) => [s.name, s.spOffset, (s.slotFlags & 8) !== 0]).sort();
  const shifts = (d) => Object.fromEntries(d.shiftedPtrs.map((p) => [p.varKey, [p.shiftOffset, p.parentType]]));

  const wb = new V6Workbench({});
  try {
    // Session restore: merge into live state, then replay through the workbench.
    const { persistence, getDelta } = createScratchPersistence(live);
    const conflicting = { ...incoming.shiftedPtrs, 'arg:2': { funcVa: '4096', shiftOffset: 99, parentType: 'Snapshot' } };
    assert.equal(persistence.applySessionSnapshot({
      version: SESSION_SCHEMA_VERSION, binaryKey: 'k-canonical', v2Delta: { ...incoming, shiftedPtrs: conflicting },
    }, { binaryKey: 'k-canonical' }).restored, true);
    wb.importV2DeltaFields(getDelta(), { silent: true });
    let out = wb.exportV2DeltaFields();
    assert.deepEqual(slots(out), [['alias_slot', 32, false], ['fp_slot', 16, true], ['live_sp', 16, false]]);
    assert.deepEqual(shifts(out), { 'arg:0': [12, 'Node'], 'arg:1': [0, 'Zero'], 'arg:2': [4, 'Live'] });
    assert.equal(out.customAbis.length, 1);

    // Interactive file import replays the keyed maps directly.
    wb.importV2DeltaFields(incoming, { silent: true });
    out = wb.exportV2DeltaFields();
    assert.deepEqual(shifts(out), { 'arg:0': [12, 'Node'], 'arg:1': [0, 'Zero'] });
    assert.deepEqual(slots(out), [['alias_slot', 32, false], ['fp_slot', 16, true], ['must_not_replace_live', 16, false]]);
    assert.equal(out.customAbis.length, 1);

    const bundle = importHexDbDeltaBundle(JSON.stringify({ format: HEXDB_DELTA_FORMAT, version: 2, fingerprint: { name: 'x' }, delta: incoming }));
    assert.equal(bundle.ok, true, bundle.errors.join('; '));
    wb.importV2DeltaFields(bundle.state, { silent: true });
    assert.deepEqual(shifts(wb.exportV2DeltaFields()), { 'arg:0': [12, 'Node'], 'arg:1': [0, 'Zero'] });
  } finally { wb.dispose?.(); }

  const bad = validateHexDbDeltaBundle({
    format: HEXDB_DELTA_FORMAT, version: 2, fingerprint: { name: 'x' },
    delta: { customAbis: [{ fnVa: 'zz' }], stackSlotOverrides: { 'junk': { byteSize: 8 } }, shiftedPtrs: [{ offset: 1 }] },
  });
  assert.equal(bad.valid, false);
  for (const re of [/customAbis\[0\]\.funcVa is invalid/, /spOffset must be an integer/, /varKey is required/]) {
    assert.ok(bad.errors.some((e) => re.test(e)), String(re));
  }
});

test('REG-RECOVERY-CANONICAL: flags and string offsets win over the map key', async () => {
  const { canonicalRecoveryCollection } = await import('../js/cache/hexdb/session-persistence.js');
  const slot = (key, record) => canonicalRecoveryCollection('stackSlotOverrides', { [key]: record })[0];
  assert.deepEqual([slot('0x1000:sp:16', { slotFlags: 8 }).fpRel, slot('0x1000:sp:16', { slotFlags: 1 }).fpRel], [true, false]);
  assert.equal(slot('0x1000:sp:16', { offset: '-16' }).spOffset, -16);
  assert.equal(slot('0x1000:sp:16', { offset: '' }).spOffset, 16);
  assert.equal(slot('0x1000:sp:16', { offset: '-16', spOffset: 4 }).spOffset, 4);
  assert.equal(canonicalRecoveryCollection('shiftedPtrs', [{ varKey: 'a', offset: '0x10' }])[0].shiftOffset, 16);
});
