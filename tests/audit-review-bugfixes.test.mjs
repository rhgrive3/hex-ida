import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DeltaSessionStore, serializeDeltaJson } from '../js/cache/delta-session.js';
import { formatProjectError } from '../js/project/errors.js';
import { App } from '../js/app.js';
import { NoteStore } from '../js/names.js';
import { PatchSet } from '../js/patch.js';
import { ProductWorkspace } from '../js/workspace.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { eliminateDeadPreCallStores } from '../js/decompiler/ida-precall-dce.js';
import { foldCalleeSavedStackSpills, formatCleanViewLines } from '../js/decompiler/clean-view.js';
import { decompile } from '../js/decompile.js';
import { parseMachO } from '../js/binary/macho-core.js';
import { parseCHPELoadConfig } from '../js/binary/pe-chpe.js';
import { ByteView } from '../js/binary/reader.js';
import { demangleSymbol } from '../js/analysis/types/core/symbol-demangler.js';
import { recordFallback } from '../js/core/wasm-telemetry.js';
import {
  getHexEngineExports,
  invalidateHexEngineInstanceOnTrap,
} from '../js/core/hex-engine-wasm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function linesOf(res) {
  const arr = Array.isArray(res) ? res : (res?.lines ?? []);
  return arr.map((x) => (typeof x === 'string' ? x : String(x?.text ?? ''))).join('\n');
}

test('Ephemeral mode blocks all analysisResume, deltaSession, workspace, and NoteStore persistence', async () => {
  const prevEphemeral = globalThis.__HEX_EPHEMERAL_MODE__;
  globalThis.__HEX_EPHEMERAL_MODE__ = true;
  try {
    let resumeSaves = 0;
    let resumeLoads = 0;
    let deltaSaves = 0;
    let deltaLoads = 0;
    let storageWrites = 0;
    let idbWrites = 0;
    let idbLoads = 0;

    const fakeFile = Object.assign(new Blob([new Uint8Array(128)]), { name: 'secret.bin' });
    const fakeInfo = { name: 'secret.bin', size: 128, format: 'macho', slices: [{ offset: 0, size: 128, info: { architecture: 'arm64' } }] };
    const fakeApp = Object.create(App.prototype);
    fakeApp.sampleOpen = false;
    fakeApp.backend = { gen: 7, binaryId: 'bin-secret-1', ensureBinaryId: async () => 'bin-secret-1' };
    fakeApp.store = {
      get(key) {
        if (key === 'fileInfo') return fakeInfo;
        if (key === 'sliceIndex') return 0;
        if (key === 'file') return fakeFile;
        return null;
      },
      set() {},
    };
    fakeApp._syncAutoReportWasmAnalysis = () => {};
    fakeApp._isDeltaReady = () => true;
    fakeApp._currentDeltaKey = () => 'delta-secret';
    fakeApp._captureDeltaRecord = () => ({ savedCount: 1 });
    fakeApp._deltaSaveTimer = null;
    fakeApp._openSequence = 0;
    fakeApp.analysisResume = {
      save: async () => { resumeSaves += 1; return true; },
      load: async () => { resumeLoads += 1; return { symbols: [] }; },
      loadLastFile: async () => { resumeLoads += 1; return { file: {} }; },
      delete: async () => true,
    };
    fakeApp.deltaSession = {
      save: async () => { deltaSaves += 1; return true; },
      load: async () => { deltaLoads += 1; return { savedCount: 1 }; },
    };
    fakeApp.notesIdb = {
      saveProject: async () => { idbWrites += 1; },
      loadProject: async () => { idbLoads += 1; return null; },
      saveNotes: async () => { idbWrites += 1; },
      loadNotes: async () => { idbLoads += 1; return null; },
    };
    fakeApp.viewer = { setSymbols() {}, invalidate() {} };
    fakeApp.symbols = { gen: 0 };
    fakeApp.syncSymbolsStore = () => {};
    fakeApp.updateChrome = () => {};
    fakeApp._applySymbolRenames = () => {};
    fakeApp._reportSaveError = () => {};
    fakeApp._clearSaveError = () => {};

    assert.equal(fakeApp._isEphemeralMode(), true);
    assert.equal(await fakeApp.persistAnalysisSession(['symbols']), false);
    assert.equal(await fakeApp.restoreAnalysisSession('bin-secret-1', 0, 7), false);
    assert.equal(await fakeApp.restoreLastAnalysisFile(), false);
    assert.equal(fakeApp.scheduleDeltaSave(), false);
    assert.equal(await fakeApp.flushDeltaSave(), false);
    assert.equal(await fakeApp.restoreDeltaSession(7, 0), null);

    const fakeStorage = {
      getItem: () => { resumeLoads += 1; return null; },
      setItem: () => { storageWrites += 1; },
      removeItem: () => {},
    };
    const ws = new ProductWorkspace(fakeApp, {
      storage: fakeStorage,
      idb: fakeApp.notesIdb,
      autosaveDebounceMs: 0,
    });
    ws.identity = { hash: 'bin-secret-1', metadata: { name: 'secret.bin', sliceIndex: 0, architecture: 'arm64' } };
    assert.equal(ws.autosave({ immediate: true }), false);
    assert.equal(await ws.flushAutosave(), false);
    assert.equal(await ws._loadLocal(ws.identity), null);

    const attached = await fakeApp.attachNotes(fakeApp.store.get('file'), fakeApp.store.get('fileInfo'), 0, 7);
    assert.ok(attached, 'attachNotes must still provide an in-memory NoteStore');
    fakeApp.workspace = ws;
    fakeApp.patches = new PatchSet();
    await ws.bind();
    assert.equal(attached.setName(0x1000n, 'secret_key_fn'), true);
    assert.equal(attached.setComment(0x1000n, 'confidential'), true);
    assert.equal(attached.dirty, false);
    assert.equal(attached.lastSaveError, null);
    assert.equal(attached._channel, null);
    const file = await ws.exportProject();
    assert.equal(attached.clear(), true);
    assert.equal(attached.comment(0x1000n), null);
    await ws.importProject(file);
    assert.equal(attached.comment(0x1000n), 'confidential');
    assert.equal(attached.lastMutationSaved, true);
    assert.equal(attached.dirty, false);
    assert.equal(await ws.flushAutosave(), false);
    assert.equal(attached.nameOf(0x1000n), 'secret_key_fn');
    assert.equal(attached._idb, null);
    assert.equal(attached._storage(), null);
    attached.dispose();

    assert.equal(resumeSaves, 0, 'analysisResume.save must never run in ephemeral mode');
    assert.equal(resumeLoads, 0, 'analysisResume/localStorage loads must never run in ephemeral mode');
    assert.equal(deltaSaves, 0, 'deltaSession.save must never run in ephemeral mode');
    assert.equal(deltaLoads, 0, 'deltaSession.load must never run in ephemeral mode');
    assert.equal(storageWrites, 0, 'localStorage.setItem must never run in ephemeral mode');
    assert.equal(idbWrites, 0, 'IndexedDB writes must never run in ephemeral mode');
    assert.equal(idbLoads, 0, 'IndexedDB loads must never run in ephemeral mode');
  } finally {
    if (prevEphemeral === undefined) delete globalThis.__HEX_EPHEMERAL_MODE__;
    else globalThis.__HEX_EPHEMERAL_MODE__ = prevEphemeral;
  }
});

test('REG-EPHEMERAL-NOTES: missing storage alone must still report save failures', () => {
  const notes = new NoteStore('unavailable', [], { storage: null, enableSync: false });
  assert.equal(notes.setComment(0x1000n, 'backup needed'), false);
  assert.equal(notes.save({ replace: true }), false);
  assert.equal(notes.lastSaveError.code, 'STORAGE_ERROR');
  assert.equal(notes.dirty, true);
  assert.equal(notes.lastMutationSaved, false);
  assert.equal(notes.clear(), false);
  notes.dispose();
});

test('memcpy coalescing rejects reassigned parameter aliasing local array (JS & WASM parity)', () => {
  const sample = [
    'void h(uint64_t *a1) {',
    '    uint64_t buf[8];',
    '    a1 = buf + 1;',
    '    a1[0] = buf[0];',
    '    a1[1] = buf[1];',
    '}',
  ];
  for (const engine of ['js', 'wasm']) {
    const out = linesOf(idaStyleLines(sample, { _engine: engine }));
    assert.doesNotMatch(out, /\bmemcpy\s*\(/, `${engine}: must not emit overlapping memcpy when parameter a1 is reassigned`);
    assert.match(out, /a1\[0\]\s*=\s*buf\[0\]|buf\[0\]/);
    assert.match(out, /a1\[1\]\s*=\s*buf\[1\]|buf\[1\]/);
  }
});

test('memcpy coalescing never scales 1-byte cast offsets by 8x into bogus memcpy(..., 16) (JS & WASM)', () => {
  const sample = [
    'void g(uint64_t src) {',
    '    uint64_t buf[8];',
    '    *(uint64_t *)buf = *(uint64_t *)src;',
    '    *(uint64_t *)((uintptr_t)buf + 1) = *(uint64_t *)(src + 1);',
    '}',
  ];
  for (const reexecutable of [false, true]) {
    for (const engine of ['js', 'wasm']) {
      const out = linesOf(idaStyleLines(sample, { _engine: engine, reexecutable }));
      assert.doesNotMatch(
        out,
        /\bmemcpy\s*\(/,
        `${engine} (reexec=${reexecutable}): 1-byte offset copy must not be miscalculated as 8-byte contiguous memcpy`,
      );
    }
  }
});

test('memcpy coalescing rejects non-zero offsets between distinct global_* bases', () => {
  const sample = [
    'void f(void) {',
    '    *(uint64_t *)((uint8_t *)&global_1000 + 16) = *(uint64_t *)((uint8_t *)&global_1010 + 0);',
    '    *(uint64_t *)((uint8_t *)&global_1000 + 24) = *(uint64_t *)((uint8_t *)&global_1010 + 8);',
    '}',
  ];
  for (const engine of ['js', 'wasm']) {
    const out = linesOf(idaStyleLines(sample, { _engine: engine, reexecutable: true }));
    assert.doesNotMatch(out, /\bmemcpy\s*\(/, `${engine}: non-zero offset global_* copies may overlap`);
  }
});

test('Parenthesized address-of &(x) and &((x)) preserve pre-call stores (JS & WASM parity)', () => {
  for (const expr of ['&(x)', '&((x))']) {
    const sample = [
      'void f(void) {',
      '    uint64_t x = 0;',
      `    uint64_t *p = ${expr};`,
      '    x = 42;',
      '    use_ptr(p);',
      '    x = 99;',
      '    use_val(x);',
      '}',
    ];
    for (const engine of ['js', 'wasm']) {
      const out = linesOf(idaStyleLines(sample, { _engine: engine, reexecutable: true }));
      assert.match(out, /\bx\s*=\s*42\s*;/, `${engine} (${expr}): live store before use_ptr(p) must be preserved`);
    }
  }

  // Direct unit check on ida-precall-dce.js
  const body = [
    { kind: 'decl', indent: 1, code: 'uint64_t x = 0;', removed: false, blank: false },
    { kind: 'stmt', indent: 1, code: 'uint64_t *p = &(x);', removed: false, blank: false },
    { kind: 'stmt', indent: 1, code: 'x = 42;', removed: false, blank: false },
    { kind: 'stmt', indent: 1, code: 'use_ptr(p);', removed: false, blank: false },
    { kind: 'stmt', indent: 1, code: 'x = 99;', removed: false, blank: false },
  ];
  const changed = eliminateDeadPreCallStores(body, null, new Set(['x', 'p']));
  assert.equal(changed, false);
  assert.equal(body[2].removed, false, 'x = 42 must not be removed when &(x) takes address');
});

test('WASM trap invalidation discards trapped instance and cleanly re-instantiates fresh linear memory', () => {
  const before = getHexEngineExports({ _engine: 'wasm' });
  assert.ok(before && before.memory, 'initial WASM instance must be ready');
  const bufBefore = before.memory.buffer;

  invalidateHexEngineInstanceOnTrap();

  const after = getHexEngineExports({ _engine: 'wasm' });
  assert.ok(after && after.memory, 'WASM must cleanly re-instantiate after trap invalidation');
  assert.notStrictEqual(after.memory.buffer, bufBefore, 're-instantiated WASM must own fresh linear memory and __stack_pointer');
});

test('ARM64 memory emitter rejects contradictory UXTW and SXTW indexing on the same parameter', () => {
  // ldr w0, [x0, w1, uxtw #2] ; ldr w2, [x2, w1, sxtw #2] ; add w0, w0, w2 ; ret
  // 0xb8615800: ldr w0, [x0, w1, uxtw #2] (opt=2, S=1)
  // 0xb861d842: ldr w2, [x2, w1, sxtw #2] (opt=6, S=1)
  // 0x0b020000: add w0, w0, w2
  // 0xd65f03c0: ret
  const words = [0xb8615800, 0xb861d842, 0x0b020000, 0xd65f03c0];
  const res = decompile({
    name: 'mixed_ext_idx',
    arch: 'arm64',
    instructions: words.map((word, i) => ({
      address: 0x100004000n + BigInt(i * 4),
      word: word >>> 0,
      arch: 'arm64',
    })),
  });
  assert.equal(res.wasmAccelerated, true);
  // Must not emit arm64_memory_emit's single contradictory `int32 a1` signature
  // without explicit zero/sign-extension distinction.
  assert.ok(
    !res.pseudocode.includes('int32 mixed_ext_idx(int32 *a0, int32 a1, int32 *a2)'),
    `conflicting UXTW/SXTW must not silently emit single signed int32 index: ${res.pseudocode}`,
  );
});

test('Previously unpinned CI workflows declare explicit least-privilege permissions', () => {
  for (const rel of [
    '.github/workflows/cross-binary-accuracy.yml',
    '.github/workflows/migration-guardrails.yml',
    '.github/workflows/sandbox-security.yml',
  ]) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(text, /^permissions:\s*\n\s+contents:\s*read\b/m, `${rel} must declare least-privilege permissions`);
  }
});

test('CircleCI-owned guardrail workflows do not duplicate PR runs on GitHub', () => {
  // The GitHub jobs are gated on workflow_dispatch, so a pull_request run did no work.
  // CircleCI owns the PR route; GitHub keeps only manual exact-SHA dispatch.
  for (const rel of [
    '.github/workflows/migration-guardrails.yml',
    '.github/workflows/issue-2528-canonical-claims.yml',
  ]) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /^  pull_request:/m, `${rel} must not auto-run on pull_request`);
    assert.match(text, /^  workflow_dispatch:/m, `${rel} must keep manual dispatch`);
  }
});

test('App.prototype methods handle partial stubs without _isEphemeralMode (no TypeError)', async () => {
  const fakeApp = {
    disposed: false,
    _openSequence: 0,
    sampleOpen: false,
    _syncAutoReportWasmAnalysis: () => {},
    analysisResume: { loadLastFile: async () => null },
    store: { get: () => null },
    backend: { gen: 1 },
  };
  const restored = await App.prototype.restoreLastAnalysisFile.call(fakeApp);
  assert.equal(restored, false);
  const persisted = await App.prototype.persistAnalysisSession.call(fakeApp, ['symbols']);
  assert.equal(persisted, false);
  const scheduled = App.prototype.scheduleDeltaSave.call(fakeApp);
  assert.equal(scheduled, false);
});

test('parseMachO accepts valid empty (size=0, offset=0) S_REGULAR section inside non-zero fileOffset segment', () => {
  const buf = new Uint8Array(0x600);
  const dv = new DataView(buf.buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) buf[off + i] = s.charCodeAt(i); };

  // 64-bit little-endian Mach-O header (32 bytes)
  dv.setUint32(0, 0xfeedfacf, true);      // MH_MAGIC_64
  dv.setUint32(4, 0x0100000c, true);      // CPU_TYPE_ARM64
  dv.setUint32(8, 0, true);               // cpusubtype
  dv.setUint32(12, 2, true);              // MH_EXECUTE
  dv.setUint32(16, 1, true);              // ncmds = 1
  const segCmdSize = 72 + 2 * 80;         // LC_SEGMENT_64 + 2 sections
  dv.setUint32(20, segCmdSize, true);     // sizeofcmds
  dv.setUint32(24, 0, true);              // flags
  dv.setUint32(28, 0, true);              // reserved

  // LC_SEGMENT_64 at offset 32
  const segOff = 32;
  dv.setUint32(segOff + 0, 0x19, true);   // LC_SEGMENT_64
  dv.setUint32(segOff + 4, segCmdSize, true);
  writeStr(segOff + 8, '__TEXT');
  dv.setBigUint64(segOff + 24, 0x100000000n, true); // vmaddr
  dv.setBigUint64(segOff + 32, 0x200n, true);       // vmsize
  dv.setBigUint64(segOff + 40, 0x400n, true);       // fileoff > 0
  dv.setBigUint64(segOff + 48, 0x200n, true);       // filesize
  dv.setUint32(segOff + 56, 5, true);     // maxprot (R|X)
  dv.setUint32(segOff + 60, 5, true);     // initprot (R|X)
  dv.setUint32(segOff + 64, 2, true);     // nsects = 2
  dv.setUint32(segOff + 68, 0, true);     // flags

  // Section 0: non-empty __text at offset 0x400, size 0x10
  const s0 = segOff + 72;
  writeStr(s0 + 0, '__text');
  writeStr(s0 + 16, '__TEXT');
  dv.setBigUint64(s0 + 32, 0x100000000n, true);
  dv.setBigUint64(s0 + 40, 0x10n, true);
  dv.setUint32(s0 + 48, 0x400, true);     // offset
  dv.setUint32(s0 + 52, 2, true);         // align
  dv.setUint32(s0 + 64, 0x80000400, true); // S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS

  // Section 1: empty S_REGULAR section with size = 0, offset = 0 (must NOT throw!)
  const s1 = s0 + 80;
  writeStr(s1 + 0, '__empty');
  writeStr(s1 + 16, '__TEXT');
  dv.setBigUint64(s1 + 32, 0x100000010n, true);
  dv.setBigUint64(s1 + 40, 0n, true);     // size = 0
  dv.setUint32(s1 + 48, 0, true);         // offset = 0 (< seg.fileoff 0x400)
  dv.setUint32(s1 + 64, 0, true);         // S_REGULAR

  const image = parseMachO(buf);
  assert.equal(image.format, 'macho');
  assert.equal(image.sections.length, 2);
  assert.equal(image.sections[1].segment, '__TEXT');
  assert.equal(image.sections[1].name, '__empty');
  assert.equal(image.sections[1].size, 0n);
});

test('parseCHPELoadConfig handles null image.imageBase without BigInt TypeError', () => {
  const buf = new Uint8Array(0x400);
  const dv = new DataView(buf.buffer);
  const loadCfgOff = 0x20;
  const loadCfgSize = 216;
  const chpeMetaRva = 0x120;
  const codeMapRva = 0x160;

  // Load config declared size + CHPEMetadataPointer at offset +200 (64-bit)
  dv.setUint32(loadCfgOff, loadCfgSize, true);
  dv.setUint32(loadCfgOff + 200, chpeMetaRva, true);
  dv.setUint32(loadCfgOff + 204, 0, true);

  // CHPE metadata header at 0x120: Version=1, CodeMap=0x160, CodeMapCount=1
  dv.setUint32(chpeMetaRva + 0, 1, true);
  dv.setUint32(chpeMetaRva + 4, codeMapRva, true);
  dv.setUint32(chpeMetaRva + 8, 1, true);

  // 1 code map entry at 0x160: startRva=0x200 | type=1 (arm64ec), length=0x40
  dv.setUint32(codeMapRva + 0, 0x200 | 1, true);
  dv.setUint32(codeMapRva + 4, 0x40, true);

  const image = { format: 'pe', bits: 64, imageBase: null, metadata: { sizeOfImage: 0x400 } };
  const budget = { take: () => true, partial: () => {} };
  const spanForRva = (_img, rva, len) => (rva + len <= buf.length ? { start: rva, spanEnd: rva + len } : null);

  parseCHPELoadConfig(new ByteView(buf, { littleEndian: true }), loadCfgOff, loadCfgSize, image, budget, null, spanForRva);
  assert.equal(image.chpeCodeMap.length, 1);
  assert.equal(image.chpeCodeMap[0].arch, 'arm64ec');
  assert.equal(image.chpeCodeMap[0].startAddress, 0x200n);
  assert.equal(image.chpeCodeMap[0].endAddress, 0x240n);
});

test('clean-view detects &(var)/&(reg) as address-taken and excludes logical && (JS & WASM parity)', () => {
  const addrTakenCase = [
    'int f(int a) {',
    '    uint64_t local_sp_16 = 0;',
    '    local_sp_16 = x19_0;',
    '    uint64_t *p = &((local_sp_16));',
    '    use_ptr(p);',
    '    x19_1 = local_sp_16;',
    '    return a;',
    '}',
  ];
  for (const engine of ['js', 'wasm']) {
    const out = linesOf(formatCleanViewLines(addrTakenCase, { foldSpills: true, _engine: engine }));
    assert.match(out, /local_sp_16 = x19_0;/, `${engine}: address-taken &((local_sp_16)) spill must not be folded`);
  }

  const logicalAndCase = [
    'int g(int cond) {',
    '    uint64_t x19_0 = x19;',
    '    uint64_t local_sp_16 = 0;',
    '    local_sp_16 = x19_0;',
    '    int ok = (cond && x19);',
    '    x19 = local_sp_16;',
    '    return ok;',
    '}',
  ];
  const jsOut = linesOf(formatCleanViewLines(logicalAndCase, { foldSpills: true, _engine: 'js' }));
  const wasmOut = linesOf(formatCleanViewLines(logicalAndCase, { foldSpills: true, _engine: 'wasm' }));
  assert.equal(wasmOut, jsOut, 'clean-view JS and WASM must agree on logical && vs unary &');

  // Mutating x19 via &(x19) BEFORE saving it means it is not a prologue save of incoming x19.
  const regAddrBeforeSave = [
    'int h(void) {',
    '    mutate(&(x19));',
    '    *(uint64_t *)(sp + 16) = x19;',
    '    do_work();',
    '    x19 = *(uint64_t *)(sp + 16);',
    '    return 0;',
    '}',
  ];
  const regJs = linesOf(formatCleanViewLines(regAddrBeforeSave, { foldSpills: true, _engine: 'js' }));
  const regWasm = linesOf(formatCleanViewLines(regAddrBeforeSave, { foldSpills: true, _engine: 'wasm' }));
  assert.equal(regWasm, regJs, 'clean-view JS and WASM must agree on mutate(&(x19)) before save');
  assert.match(regJs, /\*\(uint64_t \*\)\(sp \+ 16\) = x19;/, 'spill after mutate(&(x19)) must be preserved');
  assert.equal(typeof foldCalleeSavedStackSpills, 'function');
});

test('ida-style / layout / pointers / structure / webs preserve &((x)) and exclude && (JS & WASM parity)', () => {
  const sample = [
    'uint64_t f(uint64_t a1) {',
    '    uint64_t x;',
    '    x = a1;',
    '    uint64_t *p = &((x));',
    '    touch(p);',
    '    if (a1 && x) {',
    '        return x;',
    '    }',
    '    return 0;',
    '}',
  ];
  const jsOut = linesOf(idaStyleLines(sample, { _engine: 'js', reexecutable: true }));
  const wasmOut = linesOf(idaStyleLines(sample, { _engine: 'wasm', reexecutable: true }));
  for (const [label, out] of [['js', jsOut], ['wasm', wasmOut]]) {
    assert.match(out, /touch\s*\(/, `${label}: touch(p) must remain`);
    assert.match(out, /&[\s(]*x/, `${label}: &((x)) address-of must not be eliminated`);
  }
});

test('WASM demangler handles LLONG_MIN, std::array, array dims, and long MSVC symbols without UB or false rejects', () => {
  const itaniumMin = demangleSymbol('_Z1fILxn9223372036854775808EEvv', { _engine: 'wasm' });
  assert.ok(typeof itaniumMin === 'string' && itaniumMin.includes('-9223372036854775808'), `expected LLONG_MIN demangle, got: ${itaniumMin}`);

  const stdArray = demangleSymbol('_ZNSt5arrayIiLm64EE4sizeEv', { _engine: 'wasm' });
  assert.ok(typeof stdArray === 'string' && stdArray.includes('array<int, 64'), `expected std::array demangle, got: ${stdArray}`);

  const bitset = demangleSymbol('_ZNSt6bitsetILm128EE4testEm', { _engine: 'wasm' });
  assert.ok(typeof bitset === 'string' && bitset.includes('bitset<128'), `expected std::bitset demangle, got: ${bitset}`);

  const arrParam = demangleSymbol('_Z1fPA256_i', { _engine: 'wasm' });
  assert.ok(typeof arrParam === 'string' && arrParam.includes('256'), `expected array dim demangle, got: ${arrParam}`);

  // Deeply-nested MSVC mangled symbol exercises OutputBuffer::insert without 32-bit wraparound or trap
  const longMsvc = '?foo@@YA' + 'PA'.repeat(400) + 'HXZ';
  const msvcRes = demangleSymbol(longMsvc, { _engine: 'wasm' });
  assert.ok(msvcRes === null || typeof msvcRes === 'string');
  // Engine must still be healthy after stress input
  const sanity = demangleSymbol('?bar@@YAHH@Z', { _engine: 'wasm' });
  assert.ok(typeof sanity === 'string' && sanity.includes('bar'), `WASM demangler must stay healthy: ${sanity}`);
});

test('recordFallback automatically invalidates poisoned WASM instance on any bridge trap', () => {
  const exBefore = getHexEngineExports({ _engine: 'wasm' });
  assert.ok(exBefore && exBefore.memory);
  const bufBefore = exBefore.memory.buffer;

  // Non-WASM JS callback exceptions must NOT discard the WASM instance
  recordFallback('ida_style_full:stringAt_exception');
  const exSame = getHexEngineExports({ _engine: 'wasm' });
  assert.strictEqual(exSame.memory.buffer, bufBefore, 'JS callback fallback must not invalidate WASM instance');

  // Bridge WASM trap/exception fallbacks MUST discard the poisoned instance
  recordFallback('clean_view:wasm_exception');
  const exAfterTrap = getHexEngineExports({ _engine: 'wasm' });
  assert.notStrictEqual(exAfterTrap.memory.buffer, bufBefore, 'clean_view:wasm_exception must invalidate trapped WASM instance');

  const bufAfterTrap = exAfterTrap.memory.buffer;
  recordFallback('ida_webs_full:wasm_throw');
  const exAfterThrow = getHexEngineExports({ _engine: 'wasm' });
  assert.notStrictEqual(exAfterThrow.memory.buffer, bufAfterTrap, 'ida_webs_full:wasm_throw must invalidate trapped WASM instance');
});

// #10214: load rejected overlapping records but pagehide still wrote the
// empty live maps over them. A different file must keep autosaving normally.
test('rejected legacy delta survives restore, edits, and a pagehide flush', async () => {
  const legacy = JSON.parse(serializeDeltaJson({delta: {
    patches: [true, false].map((enabled, offset) => ({offset, enabled, before:[0,0], after:[1,1]})),
    bookmarks: [{addr:12n, label:'keep'}],
  }}));
  for (const patch of legacy.delta.patches) delete patch.enabled;
  const raw = JSON.stringify(legacy);
  const records = new Map();
  const localStorage = {
    getItem:key => records.get(key) ?? null,
    setItem:(key, value) => records.set(key, value),
    removeItem:key => records.delete(key),
  };
  const deltaSession = new DeltaSessionStore({indexedDB:null, localStorage});
  records.set(deltaSession._lsKey('file1'), raw);
  const errors = [];
  const app = Object.assign(Object.create(App.prototype), {
    backend:{gen:1}, store:{get:key => ({sliceIndex:0, fileInfo:{}})[key]},
    deltaSession, _isEphemeralMode:() => false,
    _currentDeltaKey:() => 'file' + app.backend.gen,
    _captureDeltaRecord:() => ({delta:{comments:{12:'new'}}}),
    _reportRestoreError:error => errors.push(error.code),
  });
  await app.restoreDeltaSession();
  assert.equal(await app.flushDeltaSave(), false);
  assert.equal(records.get(deltaSession._lsKey('file1')), raw);
  assert.equal(app.scheduleDeltaSave(), false);
  assert.deepEqual(errors, ['DELTA_RESTORE_BLOCKED']);
  assert.match(formatProjectError({code:errors[0]}, 'en'), /autosave/i);
  assert.match(formatProjectError({code:errors[0]}, 'ja'), /自動保存/);
  app.backend.gen++;
  await app.restoreDeltaSession();
  assert.equal(await app.flushDeltaSave(), true);
  assert.equal((await deltaSession.load('file2')).delta.comments[12], 'new');
  assert.equal(records.get(deltaSession._lsKey('file1')), raw);
});

// #10214 / #10297: only a verified additions-only delta skips confirmation.
// A switch while loading the preview must stop both paths before the old
// file's note at 0x1000 reaches a prompt or the new workspace.
for (const verified of [true, false]) {
test('additions-only delta rechecks the workspace after loading the preview ' + (verified ? '(verified)' : '(legacy)'), async () => {
  const fingerprint = verified ? { sha256:'a'.repeat(64), sliceIndex:0 } : null;
  const json = serializeDeltaJson({ fingerprint, delta: { comments: { 4096: 'incoming' } } });
  for (const change of ['file', 'slice', 'notes', 'loading', 'unchanged']) {
    const state = { fileInfo: {}, sliceIndex: 0, fileLoading: false };
    const events = [];
    const app = Object.assign(Object.create(App.prototype), {
      backend: { gen: 1 }, store: { get: key => state[key] }, notes: { id: 'notes' },
      _currentDeltaFingerprint: () => fingerprint,
      _captureDeltaRecord: () => ({ delta: { comments: {} } }),
      _applyDeltaRecord(record) { events.push(record.delta.comments[4096]); return true; },
      clearUndoHistory() { events.push('clear'); },
      async flushDeltaSave() { events.push('save'); },
      syncSymbolsStore() {}, updateChrome() {},
    });
    const pending = app.importDeltaJson(json, {
      confirmReplace() { events.push('confirm'); return true; },
    });
    // A dynamic import yields even when the module is already cached.
    if (change === 'file') app.backend.gen++;
    if (change === 'slice') state.sliceIndex++;
    if (change === 'notes') app.notes = { id: 'notes' };
    if (change === 'loading') state.fileLoading = true;
    const result = await pending;
    if (change === 'unchanged') {
      assert.equal(result.ok, true);
      if (verified) assert.deepEqual(events, ['incoming', 'clear', 'save']);
      else assert.deepEqual(events, ['confirm', 'incoming', 'clear', 'save']);
    } else {
      assert.deepEqual(result, { ok: false, error: 'delta-preview-changed' }, change);
      assert.deepEqual(events, [], change);
    }
  }
});
}
