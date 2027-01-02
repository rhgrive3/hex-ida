import assert from 'node:assert/strict';
import test from 'node:test';
import { AnalysisQueryAPI, createAppAnalysisQueryAdapter } from '../js/analysis/query/index.js';
import { AnalysisResumeStore, captureAppAnalysisState, applyAppAnalysisState } from '../js/cache/analysis-resume.js';
import { lang, setLang } from '../js/i18n.js';
import { queryFunctionsFast } from '../js/ui/explorer-index.js';
import { App } from '../js/app.js';
import { Backend } from '../js/backend.js';
import { ArtifactAnalysisOrchestrator } from '../js/cache/artifact-orchestration.js';
import { ArtifactStore, MemoryArtifactBackend } from '../js/core/artifacts/index.js';
import { Store } from '../js/state.js';
import { SymbolIndex } from '../js/symbols.js';
import { installDemandDrivenAnalysis } from '../js/analysis/demand-driven-runtime.js';
import { installSharedAppArtifacts } from '../js/analysis/shared-app-artifacts.js';
import { reasonText } from '../js/ui/primitives.js';
import { installNodeWorkerTransport, closeNodeWorkers } from '../tools/validation/public-benchmark/node-worker.mjs';
import { makeElf64Fixture, makePe64Fixture } from './universal-binary.mjs';

function makeApp(backend, regions, analysis) {
  const app = Object.assign(Object.create(App.prototype), {
    backend, store:new Store(), projectRevision:0,
    symbols:new SymbolIndex({ ...analysis, regions }),
    viewer:{ setSymbols() {}, setProgram() {} }, persistAnalysisSession() {},
  });
  app.store.set({ regions, architecture:'x86_64', sliceIndex:0, instructionAlignment:1 });
  return app;
}

// REG-X64-SEED-COVERAGE: check both the scorecard's App route and the
// installed UX producers against the real platform worker and WASM bundle.
for (const [name, build, entry, installed] of [
  ['ELF', makeElf64Fixture, 0x401000n, false],
  ['PE', makePe64Fixture, 0x140001000n, true],
  ['ELF ending in a truncated CALL', () => {
    const bytes = makeElf64Fixture();
    bytes[0x10f] = 0xe8; // No room for rel32 in the executable segment.
    return bytes;
  }, 0x401000n, false],
]) {
  test(name + ' keeps metadata seeds separate from exhaustive discovery and program coverage', async t => {
    const original = globalThis.Worker;
    installNodeWorkerTransport();
    const runtime = new ArtifactAnalysisOrchestrator({ store:new ArtifactStore({ backend:new MemoryArtifactBackend() }) });
    const backend = new Backend({ artifactOrchestrator:runtime });
    t.after(async () => {
      backend.dispose();
      runtime.close();
      await closeNodeWorkers();
      if (original === undefined) delete globalThis.Worker;
      else globalThis.Worker = original;
    });
    const file = new File([build()], name);
    const fileInfo = await backend.open(file);
    const { regions, capability } = fileInfo.slices[0];
    assert.equal(capability.architecture, 'x86_64');
    await backend.ensureBinaryId();
    const app = makeApp(backend, regions, await backend.analyze(0));
    app.store.set({ file, fileInfo, capability, currentRegion:app.codeRegion() });
    if (installed) {
      installDemandDrivenAnalysis(app);
      installSharedAppArtifacts(app);
    }
    const symbols = await app.ensureFunctions(app.codeRegion(), { autoWasm:true });
    assert.deepEqual([...symbols.funcs], [entry]);
    assert.equal(symbols.allSeedsExact, true);
    assert.equal(symbols.funcEnds[0], entry + 16n);
    assert.equal(symbols.functionStartsComplete, false);
    assert.equal(symbols.functionDiscovery.complete, false);
    if (installed) {
      const coverage = symbols.functionDiscovery.coverage;
      assert.equal(coverage.executableBytes, 256);
      assert.equal(coverage.attributedBytes, 16);
      assert.deepEqual(coverage.unclassified, [{ start:entry + 16n, end:entry + 256n, class:'unknown' }]);
    }
    const program = await app.ensureProgram({ autoWasm:true });
    assert.equal(program.unsupported, true);
    assert.equal(program.completeness.complete, false);
    assert.equal(program.queryIncompleteReason, 'unsupported-program-analysis');
    assert.equal(program.callersOf(entry).complete, false);
    assert.equal(program.functionsReferencing(entry).complete, false);
    assert.equal(program.statsOf(entry, entry + 16n).covered, false);
    assert.deepEqual(symbols.functionDiscovery.reasons, [app.codeRegion().id + ':platform-function-discovery-not-exhaustive']);
    assert.ok(reasonText(symbols.functionDiscovery.reasons[0]));
    assert.ok(reasonText(program.queryIncompleteReason));
    if (installed) {
      // REG-X64-QUERY-REASONS: a local miss cannot prove absence. The
      // unsupported graph has a different cause from metadata-only starts.
      app.store.set({ symbolsReady:true });
      const api = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
      const originalLang = lang();
      t.after(() => setLang(originalLang));
      for (const [locale, startsText, graphText] of [
        ['en', /Function starts came from file metadata/, /Whole-program call/],
        ['ja', /ファイルのメタデータ/, /このバイナリではプログラム全体/],
      ]) {
        setLang(locale);
        const snapshot = await api.snapshot();
        const reason = symbols.functionDiscovery.reasons[0];
        for (const filter of [{}, { name:'missing-symbol' }]) {
          const result = await api.functions(snapshot, filter, { limit:20 });
          assert.equal(result.status.completeness, 'partial');
          assert.equal(result.status.reason, reason);
          assert.match(reasonText(result.status.reason), startsText);
          assert.equal(result.page.total, null);
        }
        const callers = await api.callers(snapshot, entry, { limit:20 });
        assert.equal(callers.status.completeness, 'unsupported');
        assert.equal(callers.status.reason, 'unsupported-program-analysis');
        assert.match(reasonText(callers.status.reason), graphText);
        const fast = await queryFunctionsFast(app, 'missing-symbol', { limit:20 });
        assert.equal(fast.complete, false);
        assert.equal(fast.total, null);
        assert.deepEqual(fast.items, []);
        assert.equal(fast.reason, reason);
        assert.match(reasonText(fast.reason), startsText);
      }
    }
  });
}

for (const restored of [false, true]) {
  test('REG-X64-SEED-COVERAGE: 500 exact seeds in 256 KiB still require discovery, restored=' + restored, async () => {
    const region = { id:'text', vmAddr:0x1000n, fileOffset:0n, size:256n * 1024n, exec:true };
    const funcs = BigUint64Array.from({ length:500 }, (_, i) => region.vmAddr + BigInt(i * 16));
    const analysis = { funcs, allSeedsExact:true };
    if (restored) {
      analysis.functionStartsComplete = true;
      analysis.functionDiscovery = { complete:true, attempted:false, skippedLargeExactSeeds:true, regions:[], reasons:[], capped:false };
    }
    const requests = [];
    const app = makeApp({
      gen:1,
      guessFunctions(id, limit, progress, options) {
        requests.push([id, options.autoWasm]);
        return { starts:funcs, allSeedsExact:true, complete:false };
      },
    }, [region], analysis);
    assert.equal(app.symbols.functionStartsComplete, false);
    assert.equal(app.symbols.functionDiscovery.complete, false);
    assert.equal(app.symbols.allSeedsExact, true);
    const symbols = await app.ensureFunctions(region, { autoWasm:true });
    assert.deepEqual(requests, [['text', true]]);
    assert.equal(symbols.functionDiscovery.attempted, true);
    assert.equal(symbols.functionStartsComplete, false);
    assert.equal(symbols.functionDiscovery.complete, false);
    assert.deepEqual(symbols.funcs, funcs);
    const complete = makeApp(app.backend, [region], { funcs, discoveryComplete:true, allSeedsExact:true });
    assert.equal((await complete.ensureFunctions(region, { autoWasm:true })).functionStartsComplete, true);
    assert.equal(requests.length, 1, 'authoritative discovery still bypasses the scanner');
  });
}

const text = { id:'text', vmAddr:0x100000300n, fileOffset:0x300n, size:256n * 1024n, exec:true };
const seeds = BigUint64Array.from({ length:500 }, (_, i) => text.vmAddr + BigInt(i * 16));

function seededApp(region, backend = {}) {
  const app = makeApp({ gen:1, ...backend }, [region], { funcs:seeds, allSeedsExact:true });
  app.store.set({ architecture:'arm64', instructionAlignment:4, currentRegion:region });
  app.updateChrome = () => {};
  return app;
}

for (const installed of [false, true]) {
  test('REG-WO5-DISCOVERY: 128 MiB ARM64 text defers discovery without coverage reads, installed=' + installed, async () => {
    const region = { ...text, size:128n * 1024n * 1024n };
    const calls = [];
    const app = seededApp(region, {
      guessFunctions() { calls.push('guess'); return { starts:seeds, complete:true }; },
      classifyExecutableCoverage() { calls.push('classify'); return null; },
      readAt() { calls.push('read'); return null; },
    });
    if (installed) {
      installDemandDrivenAnalysis(app);
      installSharedAppArtifacts(app);
    }
    const symbols = await app.ensureFunctions(region, { autoWasm:true });
    assert.deepEqual(calls, []);
    assert.deepEqual(symbols.funcs, seeds);
    assert.equal(symbols.functionStartsComplete, false);
    assert.equal(symbols.functionDiscovery.attempted, false);
    assert.equal(symbols.functionDiscovery.complete, false);
    assert.equal(symbols.functionDiscovery.capped, true);
    assert.deepEqual(symbols.functionDiscovery.reasons, ['function-discovery-byte-budget']);
    assert.ok(reasonText(symbols.functionDiscovery.reasons[0]));
  });
}

test('REG-WO5-DISCOVERY: the limit applies to aggregate bytes and preserves completed manual discovery', async () => {
  const region = { ...text, size:32n * 1024n * 1024n };
  const calls = [];
  const app = seededApp(region, {
    guessFunctions(id) { calls.push(id); return { starts:seeds, complete:true }; },
  });
  const extra = { ...text, id:'other', vmAddr:text.vmAddr + region.size, size:4n };
  const deferred = await app.ensureFunctions(extra, { autoWasm:true });
  assert.equal(deferred.functionDiscovery.complete, false);
  assert.deepEqual(calls, []);
  const manual = await app.ensureFunctions(region);
  assert.deepEqual(calls, ['text']);
  assert.equal(manual.functionStartsComplete, true);
  await assert.rejects(app.ensureFunctions(extra, { autoWasm:true }), { code:'FUNCTION_DISCOVERY_INCOMPLETE' });
  assert.equal(manual.functionDiscovery.complete, true);
  assert.equal(manual.functionDiscovery.autoWasm, false);
  assert.deepEqual(calls, ['text']);
});

test('REG-X64-QUERY-REASONS: a complete index can certify a miss and a partial query fallback cannot', async () => {
  const complete = makeApp({}, [text], { funcs:seeds, discoveryComplete:true });
  complete.store.set({ symbolsReady:true });
  const confirmed = await queryFunctionsFast(complete, 'missing-symbol');
  assert.equal(confirmed.complete, true);
  assert.equal(confirmed.total, 0);
  const reason = 'text:platform-function-discovery-not-exhaustive';
  const fallback = await queryFunctionsFast({ analysisQueries:{
    snapshot:async () => ({}),
    functions:async () => ({ value:[], page:{ total:null, next:null }, status:{ completeness:'partial', reason } }),
  } }, 'missing-symbol');
  assert.equal(fallback.complete, false);
  assert.equal(fallback.total, null);
  assert.equal(fallback.reason, reason);
});

function scannedRegion() {
  return {
    regions:[text], regionId:text.id, vmAddr:text.vmAddr,
    callFrom:new BigUint64Array([text.vmAddr]), callTo:new BigUint64Array([seeds[1]]), callCount:1,
    refFrom:new BigUint64Array(), refTo:new BigUint64Array(), refKind:new Uint8Array(), refCount:0,
    kinds:new Uint8Array(8), kindsCovered:8, words:8, callsCapped:false, refsCapped:false,
    completeness:{ complete:true, reasons:[], regionCount:1, expectedRegionCount:1 },
  };
}

function programCheckpoint(state, scan = scannedRegion()) {
  const source = seededApp(text);
  source.symbols.functionStartsComplete = state !== 'partial';
  source.symbols.functionDiscovery = {
    complete:state !== 'partial', attempted:state !== 'legacy-skip',
    ...(state === 'legacy-skip' ? { skippedLargeExactSeeds:true } : {}),
    regions:[], reasons:[], capped:false,
  };
  source.programKey = text.id;
  source.programScan = scan;
  return structuredClone(captureAppAnalysisState(source, ['symbols', 'programScan', 'programKey']));
}

for (const state of ['legacy-skip', 'partial', 'exhaustive']) {
  test('REG-DISCOVERY-RESUME: restored callers require exhaustive starts, state=' + state, async () => {
    const checkpoint = programCheckpoint(state);
    const app = seededApp(text);
    assert.equal(applyAppAnalysisState(app, checkpoint), true);
    const complete = state === 'exhaustive';
    assert.equal(app.symbols.functionStartsComplete, complete);
    assert.equal(app.programScan.completeness.complete, complete);
    assert.equal(app.program.callersOf(seeds[1]).complete, complete);
    for (const rebuild of [false, true]) {
      if (rebuild) app.program = null;
      const program = await app.ensureProgram();
      const callers = program.callersOf(seeds[1]);
      assert.equal(callers.length, 1);
      assert.equal(callers.complete, complete);
      if (!complete) assert.ok(program.completeness.reasons.includes('function-discovery-incomplete'));
    }
    assert.equal(checkpoint.programScan.completeness.complete, true, 'restore leaves the source checkpoint intact');
  });
}

test('PR #10239: a symbols-only save cannot certify a legacy graph on the second reload', async () => {
  class MemoryStore extends AnalysisResumeStore {
    data = new Map();
    async get(key) { return structuredClone(this.data.get(key)); }
    async put(key, value) { this.data.set(key, structuredClone(value)); return true; }
  }
  const disk = new MemoryStore({ analysisIdentity:'two-reloads' });
  const late = text.vmAddr + 8000n;
  let scans = 0;
  function reload() {
    const app = seededApp(text, {
      binaryId:'fixture',
      guessFunctions:() => ({ starts:[late], complete:true }),
      scanProgram() {
        scans++;
        return { ...scannedRegion(), callFrom:BigUint64Array.of(seeds[0], late),
          callTo:BigUint64Array.of(seeds[1], seeds[1]), callCount:2 };
      },
    });
    app.store.set({ fileInfo:{ name:'fixture' } });
    app.analysisResume = disk;
    app.persistAnalysisSession = App.prototype.persistAnalysisSession;
    return app;
  }
  const legacy = programCheckpoint('legacy-skip');
  legacy.programScan = scannedRegion(); // Pre-upgrade disk format, no discovery evidence.
  assert.equal(await disk.save('fixture', 0, legacy), true);
  const first = reload();
  assert.equal(await first.restoreAnalysisSession('fixture', 0), true);
  assert.equal(first.program.callersOf(seeds[1]).complete, false);
  await first.ensureFunctions(text);
  await disk.writeChain;
  assert.equal((await disk.load('fixture', 0)).symbols.functionDiscovery.complete, true);

  const second = reload();
  assert.equal(await second.restoreAnalysisSession('fixture', 0), true);
  assert.equal(second.symbols.functionStartsComplete, true);
  assert.equal(second.program.callersOf(seeds[1]).complete, false);
  const callers = (await second.ensureProgram()).callersOf(seeds[1]);
  assert.equal(callers.length, 2);
  assert.equal(callers.complete, true);
  await disk.writeChain;

  const third = reload();
  assert.equal(await third.restoreAnalysisSession('fixture', 0), true);
  assert.equal(third.program.callersOf(seeds[1]).complete, true);
  assert.equal((await third.ensureProgram()).callersOf(seeds[1]).length, 2);
  assert.equal(scans, 1, 'the new exhaustive checkpoint is reusable');
});

test('PR #10239: an exhaustive scan belongs to its exact starts even when function counts match', () => {
  const checkpoint = programCheckpoint('exhaustive');
  checkpoint.symbols.funcs[499] += 4n;
  const app = seededApp(text);
  assert.equal(applyAppAnalysisState(app, checkpoint), true);
  assert.equal(app.program.callersOf(seeds[1]).complete, false);
});

test('REG-DISCOVERY-RESUME: a fresh scan cannot prove complete callers with partial starts', async () => {
  const app = seededApp(text, {
    guessFunctions:() => ({ starts:seeds, complete:false }),
    scanProgram:scannedRegion,
  });
  const program = await app.ensureProgram();
  assert.equal(program.callersOf(seeds[1]).complete, false);
  assert.ok(program.completeness.reasons.includes('function-discovery-incomplete'));
});

for (const addsStart of [true, false]) {
  test('REG-DISCOVERY-REFRESH: exhaustive discovery retries the restored graph once, addsStart=' + addsStart, async () => {
    const newStart = text.vmAddr + 8000n;
    let scans = 0;
    const app = seededApp(text, {
      guessFunctions:() => ({ starts:addsStart ? [newStart] : seeds, complete:true }),
      scanProgram() { scans++; return scannedRegion(); },
    });
    assert.equal(applyAppAnalysisState(app, programCheckpoint('legacy-skip')), true);
    const restored = await app.ensureProgram();
    const generation = app.symbols.gen;
    assert.equal(restored.callersOf(seeds[1]).complete, false);
    assert.equal(scans, 0);
    await app.ensureFunctions(text);
    assert.equal(app.symbols.functionDiscovery.complete, true);
    assert.equal(app.symbols.gen > generation, addsStart);
    const refreshed = await app.ensureProgram();
    const callers = refreshed.callersOf(seeds[1]);
    assert.equal(callers.complete, true);
    assert.equal(callers.length, 1);
    assert.equal(refreshed.gen, app.symbols.gen);
    assert.deepEqual(refreshed.completeness.reasons, []);
    assert.equal(app.programScan.completeness.complete, true);
    assert.equal(await app.ensureProgram(), refreshed);
    assert.equal(scans, 1);
  });
}

for (const limitation of ['call-budget', 'unsupported-program-analysis', 'other:program-scan-failed', 'program-analysis-incomplete']) {
  test('REG-DISCOVERY-REFRESH: completed discovery preserves independent scan limits, reason=' + limitation, async () => {
    const scan = scannedRegion();
    scan.callsCapped = limitation === 'call-budget';
    scan.unsupported = limitation === 'unsupported-program-analysis';
    scan.completeness = { ...scan.completeness, complete:false, reasons:limitation === 'program-analysis-incomplete' ? [] : [limitation] };
    const app = seededApp(text, {
      guessFunctions:() => ({ starts:[text.vmAddr + 8000n], complete:true }),
    });
    assert.equal(applyAppAnalysisState(app, programCheckpoint('legacy-skip', scan)), true);
    assert.equal((await app.ensureProgram()).callersOf(seeds[1]).complete, false);
    await app.ensureFunctions(text);
    assert.equal(app.symbols.functionStartsComplete, true);
    const program = await app.ensureProgram();
    assert.equal(program.callersOf(seeds[1]).complete, false);
    assert.equal(program.completeness.complete, false);
    assert.deepEqual(program.completeness.reasons, [limitation]);
    assert.deepEqual(app.programScan.completeness.reasons, [limitation]);
    assert.equal(program.callsCapped, scan.callsCapped);
    assert.equal(program.unsupported, scan.unsupported);
  });
}

test('REG-DISCOVERY-REFRESH: the staged graph also retries and honors a newly capped scan', async () => {
  const original = scannedRegion();
  original.__hexAutoWasm = true;
  const scans = [];
  const app = seededApp(text, {
    guessFunctions:() => ({ starts:seeds, complete:true }),
    scanProgram(id, progress, options) {
      scans.push([id, options.autoWasm]);
      const scan = scannedRegion();
      scan.callsCapped = true;
      scan.completeness = { complete:false, reasons:['call-budget'] };
      return scan;
    },
  });
  assert.equal(applyAppAnalysisState(app, programCheckpoint('legacy-skip', original)), true);
  await app.ensureFunctions(text, { autoWasm:true });
  const result = await app._buildV6AutoProviders(1, 0).indexCallGraph();
  assert.deepEqual(scans, [[text.id, true]]);
  assert.equal(result.partial, true);
  assert.equal(app.program.callersOf(seeds[1]).complete, false);
  assert.deepEqual(app.program.completeness.reasons, ['text:call-budget']);
});

test('#10239 program-only checkpoints match exhaustive live starts', () => {
  const app = seededApp(text);
  const checkpoint = programCheckpoint('exhaustive');
  assert.ok(applyAppAnalysisState(app, checkpoint));
  delete checkpoint.symbols;
  assert.ok(applyAppAnalysisState(app, checkpoint));
  assert.equal(app.programScan.completeness.complete, true);
  checkpoint.programScan.exhaustiveStarts[0]++;
  assert.ok(applyAppAnalysisState(app, checkpoint));
  assert.equal(app.programScan.completeness.complete, false);
});

test('#10239 permanent byte cap keeps one partial graph for identical requests', async () => {
  const region = { ...text, size:128n * 1024n * 1024n };
  let scans = 0;
  const app = seededApp(region, {
    guessFunctions() { assert.fail("byte cap must prevent discovery"); },
    scanProgram() { scans++; return scannedRegion(); },
  });
  installDemandDrivenAnalysis(app);
  installSharedAppArtifacts(app);
  const first = await app.ensureProgram();
  assert.deepEqual(first.completeness.reasons, ['function-discovery-incomplete']);
  const second = await app.ensureProgram();
  assert.equal(scans, 1);
  assert.equal(first, second);
});

test('REG-X86-LOOP-CFG: partial x86 CFG keeps LOOP targets and fallthrough', async () => {
  for (const mnemonic of ['loop', 'loope', 'loopne', 'loopz', 'loopnz']) {
    const start = 0x1000n;
    const end = start + 5n;
    const region = { id:'text', vmAddr:start, fileOffset:0n, size:end - start, exec:true };
    const instructions = [
      { address:start, mnemonic:'nop' },
      { address:start + 1n, mnemonic:'nop' },
      { address:start + 2n, mnemonic, branchTarget:start + 1n },
      { address:start + 4n, mnemonic:'ret' },
    ];
    const app = makeApp({
      disassembleAt:async () => ({ supported:true, found:true, instructions }),
    }, [region], { funcs:BigUint64Array.of(start) });
    app.analyzeFunction = async () => ({});
    app.validatedFunctionRange = () => ({ ok:true, start, end, region, function:{ start, end } });
    const cfg = await createAppAnalysisQueryAdapter(app).cfg(null, start);
    assert.equal(cfg.status.completeness, 'partial');
    assert.deepEqual(cfg.value.edges, [
      { from:'bb_1000', to:'bb_1001', kind:'fallthrough' },
      { from:'bb_1001', to:'bb_1001', kind:'back' },
      { from:'bb_1001', to:'bb_1004', kind:'conditional-false' },
    ], mnemonic);
  }
});
