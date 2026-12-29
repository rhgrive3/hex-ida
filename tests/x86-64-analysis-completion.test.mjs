import assert from 'node:assert/strict';
import test from 'node:test';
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
