import test from 'node:test';
import assert from 'node:assert/strict';

import { App } from '../js/app.js';
import { SymbolIndex } from '../js/symbols.js';
import { getFallbackCount, getFallbackCounts, resetAllTelemetry } from '../js/core/wasm-telemetry.js';

const REASON_CODE = 'objc_method_recovery:skipped_file_too_large';
const SIXTY_FOUR_MIB = 64 * 1024 * 1024;

function makeMockAppForProgram(file) {
  const regions = [
    { id: 'text', section: '__text', segment: '__TEXT', vmAddr: 0x1000n, size: 0x100n, exec: true, fileOffset: 0 },
    { id: 'cls', section: '__objc_classlist', segment: '__DATA_CONST', vmAddr: 0x2000n, size: 8n, exec: false, fileOffset: 0x100 },
  ];
  const storeState = new Map([
    ['regions', regions],
    ['file', file],
    ['fileInfo', { formatId: 'macho', slices: [{ name: 'arm64', info: { textVM: 0x1000n, architecture: 'arm64' } }] }],
    ['architecture', 'arm64'],
    ['currentRegion', regions[0]],
  ]);
  const app = Object.create(App.prototype);
  app.store = { get: (k) => storeState.get(k) };
  app.backend = {
    gen: 1,
    scanProgram: async () => ({
      cancelled: false,
      callFrom: [],
      callTo: [],
      refFrom: [],
      refTo: [],
      kinds: [],
    }),
  };
  app.symbols = new SymbolIndex({
    addrs: new BigUint64Array([0x1000n]),
    kinds: new Uint8Array([0]),
    flags: new Uint8Array([1]),
    names: ['_fn0'],
    funcs: new BigUint64Array([0x1000n]),
    regions,
  });
  app.analysisResumeReady = null;
  app.program = null;
  app.programScan = null;
  app.programKey = null;
  app.programBusy = null;
  app.programBusyEpoch = -1;
  app.swiftModel = { skipped: true };
  app.ensureFunctions = async () => app.symbols;
  app.programRegions = () => [regions[0]];
  app.codeRegion = () => regions[0];
  app.currentSlice = () => ({ info: { textVM: 0x1000n, architecture: 'arm64' } });
  return app;
}

test('AUD-D: records skipped_file_too_large fallback when file exceeds 64 MiB', async () => {
  resetAllTelemetry();
  let arrayBufferCalled = false;
  const largeFile = {
    size: SIXTY_FOUR_MIB + 1,
    arrayBuffer: async () => {
      arrayBufferCalled = true;
      return new ArrayBuffer(0);
    },
  };
  const app = makeMockAppForProgram(largeFile);
  await app.ensureProgram();

  assert.equal(arrayBufferCalled, false, 'should not read arrayBuffer for > 64 MiB file');
  assert.equal(getFallbackCount(REASON_CODE), 1);
  assert.equal(getFallbackCounts()[REASON_CODE], 1);
});

test('AUD-D: does not record skipped_file_too_large fallback when file is at or below 64 MiB', async () => {
  resetAllTelemetry();
  let arrayBufferCalls = 0;
  const boundaryFile = {
    size: SIXTY_FOUR_MIB,
    arrayBuffer: async () => {
      arrayBufferCalls += 1;
      return new ArrayBuffer(16);
    },
  };
  const appAtLimit = makeMockAppForProgram(boundaryFile);
  await appAtLimit.ensureProgram();

  assert.equal(arrayBufferCalls, 1, 'should read arrayBuffer at exact 64 MiB boundary');
  assert.equal(getFallbackCount(REASON_CODE), 0);

  const smallFile = {
    size: 1024,
    arrayBuffer: async () => {
      arrayBufferCalls += 1;
      return new ArrayBuffer(16);
    },
  };
  const appSmall = makeMockAppForProgram(smallFile);
  await appSmall.ensureProgram();

  assert.equal(arrayBufferCalls, 2, 'should read arrayBuffer for small file');
  assert.equal(getFallbackCount(REASON_CODE), 0);
});
