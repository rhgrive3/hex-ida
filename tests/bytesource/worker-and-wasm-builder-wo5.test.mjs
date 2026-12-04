import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { RangeReader, DEFAULT_PAGE_SIZE, DEFAULT_MAX_CACHED_BYTES, IPAD_MAX_CACHED_BYTES } from '../../js/bytesource/range-reader.js';
import { buildWasmAnalysisInputs, MAX_CODE_BYTES } from '../../js/analysis/wasm-input-builder.js';
import { resetAllTelemetry, getFallbackCount } from '../../js/core/wasm-telemetry.js';

test('WO-5 L7: worker.js uses RangeReader, 1 MiB SHA-256 streaming threshold, and dwarf_prefetch:size-limit', async () => {
  const workerSrc = await readFile(new URL('../../js/platform/worker.js', import.meta.url), 'utf8');
  assert.match(workerSrc, /RangeReader\.fromByteSource/, 'worker.js createSource must use RangeReader');
  assert.match(workerSrc, /const SUBTLE_SHA256_MAX_BYTES = 1 \* 1024 \* 1024;/, 'SHA-256 streaming threshold must be <= 1 MiB');
  assert.match(workerSrc, /recordFallback\('dwarf_prefetch:size-limit'\)/, 'DWARF 64 MiB limit must emit reason code');
  assert.equal(DEFAULT_PAGE_SIZE, 64 * 1024);
  assert.equal(DEFAULT_MAX_CACHED_BYTES, 64 * 1024 * 1024);
  assert.equal(IPAD_MAX_CACHED_BYTES, 32 * 1024 * 1024);
});

test('WO-5 L3/L6: js/app.js removes 64 MiB ObjC cap and whole-file arrayBuffer() calls', async () => {
  const appSrc = await readFile(new URL('../../js/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appSrc, /fileBytes\s*=\s*new Uint8Array\(await file\.arrayBuffer\(\)\)/, 'app.js must not read whole file for ObjC');
  assert.doesNotMatch(appSrc, /objc_method_recovery:skipped_file_too_large/, '64 MiB ObjC skip gate must be removed');
  assert.match(appSrc, /resolveStrippedObjcMethodsFromReader/, 'app.js must use RangeReader-based ObjC resolver');
});

test('WO-5 L8: buildWasmAnalysisInputs emits wasm_input_builder:size-limit when code exceeds MAX_CODE_BYTES', async () => {
  resetAllTelemetry();
  const fakeCodeSize = MAX_CODE_BYTES + 4096;
  const fakeFile = {
    size: fakeCodeSize + 0x4000,
    slice(start, end) {
      const len = Math.max(0, Math.min(end, this.size) - start);
      return {
        async arrayBuffer() { return new ArrayBuffer(len); },
      };
    },
  };
  const fakeApp = {
    backend: { file: fakeFile },
    store: {
      get(k) {
        if (k === 'regions') {
          return [{
            id: 'r0',
            segment: '__TEXT',
            section: '__text',
            vmAddr: 0x100004000n,
            size: BigInt(fakeCodeSize),
            fileOffset: 0x4000,
            exec: true,
          }];
        }
        if (k === 'architecture') return 'arm64';
        return null;
      },
    },
    currentSlice() { return { info: { textVM: 0x100000000n }, fileOffset: 0, fileSize: fakeFile.size }; },
  };
  const out = await buildWasmAnalysisInputs(fakeApp);
  assert.equal(out.codeBytes?.byteLength, MAX_CODE_BYTES);
  assert.ok(getFallbackCount('wasm_input_builder:size-limit') >= 1, 'must record wasm_input_builder:size-limit');
});
