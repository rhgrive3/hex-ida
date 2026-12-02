import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { App } from '../js/app.js';
import { ProductWorkspace } from '../js/workspace.js';
import { idaStyleLines } from '../js/decompiler/ida-style.js';
import { eliminateDeadPreCallStores } from '../js/decompiler/ida-precall-dce.js';
import { decompile } from '../js/decompile.js';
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
    attached.setName(0x1000n, 'secret_key_fn');
    attached.setComment(0x1000n, 'confidential');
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
