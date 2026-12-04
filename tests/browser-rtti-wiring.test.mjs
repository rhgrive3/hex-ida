import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildWasmAnalysisInputs,
  MAX_CODE_BYTES,
  MAX_SECTION_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
} from '../js/analysis/wasm-input-builder.js';
import { autoAnalyze } from '../js/auto.js';
import { App } from '../js/app.js';
import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { Store } from '../js/state.js';
import { SYM_STUB } from '../js/symbols.js';

function buildSyntheticMachoBytes() {
  const imageBase = 0x100000000n;
  const textVa = 0x100004000n;
  const textSize = 0x1000;
  const textOff = 0x1000;

  const cstrVa = 0x100008000n;
  const cstrSize = 0x400;
  const cstrOff = 0x2000;

  const dataVa = 0x10000c000n;
  const dataSize = 0x400;
  const dataOff = 0x3000;

  const totalSize = 0x4000;
  const bytes = new Uint8Array(totalSize);
  const dv = new DataView(bytes.buffer);
  const enc = new TextEncoder();

  const writeU32 = (off, val) => dv.setUint32(off, val >>> 0, true);
  // fn0 @ +0x00, fn1 @ +0x40, fn2 @ +0x80 (RMW on [X0, #0x18]), helper @ +0xc0
  writeU32(textOff + 0x00, 0xD65F03C0);
  writeU32(textOff + 0x40, 0xD65F03C0);
  writeU32(textOff + 0x80, 0xB9401809); // LDR W9, [X0, #0x18]
  writeU32(textOff + 0x84, 0x11000529); // ADD W9, W9, #1
  writeU32(textOff + 0x88, 0xB9001809); // STR W9, [X0, #0x18]
  writeU32(textOff + 0x8c, 0xD65F03C0); // RET
  writeU32(textOff + 0xc0, 0xD65F03C0);

  // Itanium _ZTS names
  const ztsBase = 'N4Game6System4Coin4BaseE';
  const ztsWallet = 'N4Game6System4Coin6WalletE';
  const ztsBaseOff = 0x10;
  const ztsWalletOff = 0x60;
  bytes.set(enc.encode(ztsBase), cstrOff + ztsBaseOff);
  bytes.set(enc.encode(ztsWallet), cstrOff + ztsWalletOff);

  const ztsBaseVa = cstrVa + BigInt(ztsBaseOff);
  const ztsWalletVa = cstrVa + BigInt(ztsWalletOff);

  // typeinfo for Base @ dataVa + 0x20
  const tiBaseOff = 0x20;
  const tiBaseVa = dataVa + BigInt(tiBaseOff);
  dv.setBigUint64(dataOff + tiBaseOff + 0, 0x8000000000000001n, true);
  dv.setBigUint64(dataOff + tiBaseOff + 8, ztsBaseVa, true);

  // typeinfo for Wallet @ dataVa + 0x60
  const tiWalletOff = 0x60;
  const tiWalletVa = dataVa + BigInt(tiWalletOff);
  dv.setBigUint64(dataOff + tiWalletOff + 0, 0x8000000000000002n, true);
  dv.setBigUint64(dataOff + tiWalletOff + 8, ztsWalletVa, true);
  dv.setBigUint64(dataOff + tiWalletOff + 16, tiBaseVa, true);

  const fn0 = textVa + 0x00n;
  const fn1 = textVa + 0x40n;
  const fn2 = textVa + 0x80n;
  const fnHelper = textVa + 0xc0n;

  // Base vtable @ dataVa + 0x100
  const vtBaseOff = 0x100;
  dv.setBigInt64(dataOff + vtBaseOff - 16, 0n, true);
  dv.setBigUint64(dataOff + vtBaseOff - 8, tiBaseVa, true);
  dv.setBigUint64(dataOff + vtBaseOff + 0, fn0, true);
  dv.setBigUint64(dataOff + vtBaseOff + 8, fn1, true);
  dv.setBigUint64(dataOff + vtBaseOff + 16, fn0, true);

  // Wallet vtable @ dataVa + 0x160
  const vtWalletOff = 0x160;
  dv.setBigInt64(dataOff + vtWalletOff - 16, 0n, true);
  dv.setBigUint64(dataOff + vtWalletOff - 8, tiWalletVa, true);
  dv.setBigUint64(dataOff + vtWalletOff + 0, fn0, true);
  dv.setBigUint64(dataOff + vtWalletOff + 8, fn1, true);
  dv.setBigUint64(dataOff + vtWalletOff + 16, fn2, true);

  const regions = [
    {
      id: 'sec0',
      kind: 'section',
      name: '__TEXT,__text',
      segment: '__TEXT',
      section: '__text',
      fileOffset: BigInt(textOff),
      vmAddr: textVa,
      size: BigInt(textSize),
      declaredSize: BigInt(textSize),
      exec: true,
      zerofill: false,
    },
    {
      id: 'sec1',
      kind: 'section',
      name: '__TEXT,__cstring',
      segment: '__TEXT',
      section: '__cstring',
      fileOffset: BigInt(cstrOff),
      vmAddr: cstrVa,
      size: BigInt(cstrSize),
      declaredSize: BigInt(cstrSize),
      exec: false,
      zerofill: false,
      cstrings: true,
    },
    {
      id: 'sec2',
      kind: 'section',
      name: '__DATA_CONST,__const',
      segment: '__DATA_CONST',
      section: '__const',
      fileOffset: BigInt(dataOff),
      vmAddr: dataVa,
      size: BigInt(dataSize),
      declaredSize: BigInt(dataSize),
      exec: false,
      zerofill: false,
    },
    {
      id: 'sec3',
      kind: 'section',
      name: '__DATA,__bss',
      segment: '__DATA',
      section: '__bss',
      fileOffset: 0n,
      vmAddr: 0x100010000n,
      size: 0n,
      declaredSize: 0x200n,
      exec: false,
      zerofill: true,
    },
  ];

  const stubSha256 = 0x100005000n;
  const funcs = [fn0, fn1, fn2, fnHelper];
  const symbols = {
    funcs,
    gen: 1,
    functionCount: funcs.length,
    nameAt(addr) {
      if (addr === stubSha256) return '_CC_SHA256';
      return null;
    },
    exact(addr) {
      if (addr === stubSha256) return { name: '_CC_SHA256', addr, kind: SYM_STUB };
      return null;
    },
    isFunctionStart(addr) {
      return funcs.includes(addr);
    },
    functionAt(addr) {
      for (let i = 0; i < funcs.length; i++) {
        const start = funcs[i];
        const end = i + 1 < funcs.length ? funcs[i + 1] : textVa + 0x100n;
        if (addr >= start && addr < end) return { start, end };
      }
      return null;
    },
  };

  const program = {
    callFrom: BigUint64Array.from([fn2 + 4n]),
    callTo: BigUint64Array.from([stubSha256]),
    refFrom: new BigUint64Array(0),
    refTo: new BigUint64Array(0),
    refKind: new Uint8Array(0),
    functionStartOf(site) {
      const fn = symbols.functionAt(site);
      return fn ? fn.start : null;
    },
    functionRange(addr) {
      return symbols.functionAt(addr);
    },
    functionsReferencing() { return []; },
    calleesOf() { return []; },
    callersOf() { return []; },
    callCountOf() { return 0; },
    statsOf() { return { total: 4, load: 1, store: 1, cmp: 0, branch: 0, call: 1, mul: 0, div: 0, fmul: 0, farith: 0 }; },
    stringsOf() { return []; },
  };

  return {
    bytes,
    imageBase,
    textVa,
    textSize,
    cstrOff,
    cstrSize,
    dataOff,
    dataSize,
    regions,
    symbols,
    program,
    addrs: { fn0, fn1, fn2, fnHelper, stubSha256 },
  };
}

test('1. production browser mock (no app.image/dataSections): buildWasmAnalysisInputs -> autoAnalyze -> _syncAutoReportWasmAnalysis', async () => {
  const fixture = buildSyntheticMachoBytes();
  const store = new Store();
  store.set({
    regions: fixture.regions,
    architecture: 'arm64',
    sliceIndex: 0,
  });

  const dispatchedEvents = [];
  const prevDoc = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.document = {
    dispatchEvent(ev) {
      dispatchedEvents.push(ev);
      return true;
    },
  };

  try {
    // Production-like app mock: app.image === undefined, app.dataSections === undefined
    const app = {
      image: undefined,
      dataSections: undefined,
      codeBytes: undefined,
      backend: {
        file: new Blob([fixture.bytes]),
      },
      store,
      symbols: fixture.symbols,
      program: fixture.program,
      v6Workbench: new V6Workbench(null),
      currentSlice() {
        return {
          offset: 0n,
          size: BigInt(fixture.bytes.length),
          info: {
            architecture: 'arm64',
            textVM: fixture.imageBase,
            formatMetadata: { imageBase: fixture.imageBase },
          },
          capability: { architecture: 'arm64' },
        };
      },
      _syncAutoReportWasmAnalysis: App.prototype._syncAutoReportWasmAnalysis,
    };
    app.v6Workbench.app = app;

    assert.equal(app.image, undefined);
    assert.equal(app.dataSections, undefined);

    const wasmInputs = await buildWasmAnalysisInputs(app, {
      region: fixture.regions[0],
      program: fixture.program,
      symbols: fixture.symbols,
    });

    assert.ok(wasmInputs.image, 'image must be built from backend.file Blob');
    assert.ok(wasmInputs.image.bytes instanceof Uint8Array);
    assert.equal(wasmInputs.image.sections.length, 3, 'zerofill __bss must be excluded');
    assert.ok(Array.isArray(wasmInputs.dataSections) && wasmInputs.dataSections.length >= 1);
    assert.ok(wasmInputs.codeBytes instanceof Uint8Array && wasmInputs.codeBytes.length === fixture.textSize);
    assert.equal(wasmInputs.imageBase, fixture.imageBase);
    assert.equal(wasmInputs.textVa, fixture.textVa);
    assert.equal(wasmInputs.textLo, fixture.textVa);
    assert.equal(wasmInputs.textHi, fixture.textVa + BigInt(fixture.textSize));
    assert.equal(wasmInputs.architecture, 'arm64');
    assert.ok(wasmInputs.apisByFunc instanceof Map);
    assert.deepEqual(wasmInputs.apisByFunc.get(fixture.addrs.fn2), ['_CC_SHA256']);

    const report = await autoAnalyze({
      strings: [],
      program: fixture.program,
      symbols: fixture.symbols,
      region: fixture.regions[0],
      fields: null,
      shapes: null,
      image: wasmInputs.image,
      dataSections: wasmInputs.dataSections,
      codeBytes: wasmInputs.codeBytes,
      imageBase: wasmInputs.imageBase,
      textVa: wasmInputs.textVa,
      textLo: wasmInputs.textLo,
      textHi: wasmInputs.textHi,
      apisByFunc: wasmInputs.apisByFunc,
      architecture: wasmInputs.architecture,
    });

    assert.ok(report.wasmAnalysis, 'autoAnalyze must produce wasmAnalysis');
    assert.ok(report.wasmAnalysis.cxxRtti, 'cxxRtti must be recovered');
    assert.ok(report.wasmAnalysis.virtualTree, 'virtualTree must be built');

    app.autoReport = { report };
    app._syncAutoReportWasmAnalysis(report);

    const rtti = app.v6Workbench.getCxxRtti();
    assert.ok(rtti, 'v6Workbench.getCxxRtti() must be populated');
    assert.equal(rtti.byFunction.get(fixture.addrs.fn0)?.primaryOwner, 'Game::System::Coin::Base');
    assert.equal(rtti.byFunction.get(fixture.addrs.fn2)?.primaryOwner, 'Game::System::Coin::Wallet');

    const tree = app.v6Workbench.getVirtualTree();
    assert.ok(tree, 'v6Workbench.getVirtualTree() must be populated');
    const searchRes = tree.search('game');
    assert.ok(Array.isArray(searchRes.matches) && searchRes.matches.length > 0, 'virtualTree.search("game") must hit');
    assert.ok(
      searchRes.matches.some((m) => String(m.fullPath || m.label || '').toLowerCase().includes('game')),
      'search match must include Game namespace path',
    );

    const unified = app.v6Workbench.getUnifiedMetadata();
    assert.ok(unified, 'v6Workbench.getUnifiedMetadata() must return normalized metadata');
    assert.ok(unified.stats.cppClasses >= 2);

    const walletFields = app.v6Workbench.getClassFields('Game::System::Coin::Wallet');
    assert.ok(walletFields, 'v6Workbench.getClassFields() must recover Wallet fields');
    assert.ok(walletFields.fields.some((f) => f.offset === 0x18));

    assert.ok(
      dispatchedEvents.some((ev) => ev.type === 'hex:wasm-analysis-updated'),
      '_syncAutoReportWasmAnalysis must dispatch hex:wasm-analysis-updated',
    );
  } finally {
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCustomEvent;
  }
});

test('2. large slice (> 32 MiB) packs selected sections into virtual image with rewritten fileOffset/foff', async () => {
  const fixture = buildSyntheticMachoBytes();
  const virtualFileSize = 48 * 1024 * 1024; // 48 MiB > 32 MiB threshold

  // Shift region fileOffsets into high positions in the 48 MiB virtual file
  const cstrVirtOff = 40 * 1024 * 1024;
  const dataVirtOff = 42 * 1024 * 1024;
  const textVirtOff = 0x1000;

  const largeRegions = [
    { ...fixture.regions[0], fileOffset: BigInt(textVirtOff) },
    { ...fixture.regions[1], fileOffset: BigInt(cstrVirtOff) },
    { ...fixture.regions[2], fileOffset: BigInt(dataVirtOff) },
  ];

  let sliceCalls = 0;
  const virtualFile = {
    size: virtualFileSize,
    slice(start, end) {
      sliceCalls++;
      const len = Math.max(0, end - start);
      // Blob.slice must return the entire requested span, including padding
      // and arbitrary page-aligned ranges, rather than just exact section
      // starts. RangeReader intentionally coalesces those reads into pages.
      const src = new Uint8Array(len);
      for (const [virtOff, sourceOff, size] of [
        [cstrVirtOff, fixture.cstrOff, fixture.cstrSize],
        [dataVirtOff, fixture.dataOff, fixture.dataSize],
        [textVirtOff, 0x1000, fixture.textSize],
      ]) {
        const lo = Math.max(start, virtOff);
        const hi = Math.min(start + len, virtOff + size);
        if (lo < hi) src.set(fixture.bytes.subarray(sourceOff + lo - virtOff, sourceOff + hi - virtOff), lo - start);
      }
      return {
        async arrayBuffer() {
          return src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength);
        },
      };
    },
  };

  const store = new Store();
  store.set({ regions: largeRegions, architecture: 'arm64', sliceIndex: 0 });

  const app = {
    backend: { file: virtualFile },
    store,
    currentSlice() {
      return {
        offset: 0n,
        size: BigInt(virtualFileSize),
        info: {
          architecture: 'arm64',
          formatMetadata: { imageBase: fixture.imageBase },
        },
      };
    },
  };

  const wasmInputs = await buildWasmAnalysisInputs(app, {
    region: largeRegions[0],
    program: fixture.program,
    symbols: fixture.symbols,
  });

  assert.equal(MAX_CODE_BYTES, 32 * 1024 * 1024);
  assert.equal(MAX_SECTION_BYTES, 16 * 1024 * 1024);
  assert.equal(MAX_TOTAL_IMAGE_BYTES, 64 * 1024 * 1024);

  assert.ok(sliceCalls >= 3, 'must selectively slice relevant sections and code');
  assert.ok(wasmInputs.image, 'packed virtual image must be created');
  assert.ok(wasmInputs.image.bytes.length < 4096, 'packed image must contain only selected sections, not 48 MiB');
  for (const sec of wasmInputs.image.sections) {
    assert.equal(sec.fileOffset, sec.foff);
    assert.ok(sec.fileOffset + sec.size <= wasmInputs.image.bytes.length);
  }

  const report = await autoAnalyze({
    strings: [],
    program: fixture.program,
    symbols: fixture.symbols,
    region: largeRegions[0],
    image: wasmInputs.image,
    dataSections: wasmInputs.dataSections,
    codeBytes: wasmInputs.codeBytes,
    imageBase: wasmInputs.imageBase,
    textVa: wasmInputs.textVa,
    textLo: wasmInputs.textLo,
    textHi: wasmInputs.textHi,
    apisByFunc: wasmInputs.apisByFunc,
    architecture: wasmInputs.architecture,
  });

  assert.ok(report.wasmAnalysis?.cxxRtti, 'RTTI must resolve from packed virtual image');
  assert.equal(
    report.wasmAnalysis.cxxRtti.byFunction.get(fixture.addrs.fn2)?.primaryOwner,
    'Game::System::Coin::Wallet',
  );
  const hit = report.wasmAnalysis.virtualTree?.search('game');
  assert.ok(hit && hit.matches.length > 0);
});

test('3. V6Workbench preserves objcMethods and exposes getObjcMethods() and getUnifiedMetadata()', () => {
  const wb = new V6Workbench(null);
  const objcMethods = { classes: [{ name: 'AppDelegate' }], methodsByIMP: new Map([[0x1000n, { sel: 'start' }]]) };
  const unifiedMetadata = { classes: [{ className: 'AppDelegate' }], stats: { objcClasses: 1 } };

  wb.ingestWasmAnalysis({ objcMethods, unifiedMetadata });
  assert.strictEqual(wb.getObjcMethods(), objcMethods);
  assert.strictEqual(wb.getUnifiedMetadata(), unifiedMetadata);
});

test('4. App._applyUndoEntry dispatches hex:symbol-renamed and _reportSaveError/_clearSaveError sync store.saveError', () => {
  const dispatched = [];
  const prevDoc = globalThis.document;
  const prevCustomEvent = globalThis.CustomEvent;
  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.document = {
    dispatchEvent(ev) {
      dispatched.push(ev);
      return true;
    },
    getElementById() { return { append() {}, replaceChildren() {}, querySelector() { return null; } }; },
    createElement() {
      return {
        className: '',
        textContent: '',
        style: {},
        classList: { add() {}, remove() {} },
        setAttribute() {},
        append() {},
        remove() {},
      };
    },
    body: { append() {} },
  };

  try {
    const store = new Store();
    const renamed = [];
    const mockApp = {
      store,
      dom: {},
      notes: { setName() {} },
      symbols: { rename(addr, val) { renamed.push({ addr, val }); } },
      viewer: { setSymbols() {} },
      syncSymbolsStore() {},
      updateChrome() {},
      _saveErrorActive: false,
      _lastSaveErrorMessage: '',
      _saveErrorBadgeText: '',
      _lastSaveErrorToastAt: Date.now(),
      _applyUndoEntry: App.prototype._applyUndoEntry,
      _reportSaveError: App.prototype._reportSaveError,
      _clearSaveError: App.prototype._clearSaveError,
    };

    const ok = mockApp._applyUndoEntry({ type: 'name', addr: '0x100004080', before: 'oldName', after: 'newName' }, 'undo');
    assert.equal(ok, true);
    assert.equal(renamed.length, 1);
    assert.equal(renamed[0].val, 'oldName');
    const ev = dispatched.find((e) => e.type === 'hex:symbol-renamed');
    assert.ok(ev, 'hex:symbol-renamed must be dispatched on rename undo');
    assert.equal(ev.detail.addr, 0x100004080n);

    mockApp._reportSaveError(new Error('QuotaExceededError'));
    assert.ok(typeof store.get('saveError') === 'string' && store.get('saveError').length > 0);

    mockApp._clearSaveError();
    assert.equal(store.get('saveError'), null);
  } finally {
    globalThis.document = prevDoc;
    globalThis.CustomEvent = prevCustomEvent;
  }
});
