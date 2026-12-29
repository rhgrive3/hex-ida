import { classifyQualityCrash } from '../../../js/platform/quality-metrics.js';
import { Backend } from '../../../js/backend.js';
import { ArtifactStore } from '../../../js/core/artifacts/store.js';
import { MemoryArtifactBackend } from '../../../js/core/artifacts/backends.js';
import { ArtifactAnalysisOrchestrator } from '../../../js/cache/artifact-orchestration.js';
import { installNodeWorkerTransport, closeNodeWorkers } from '../public-benchmark/node-worker.mjs';
import { App } from '../../../js/app.js';
import { Store } from '../../../js/state.js';
import { SymbolIndex } from '../../../js/symbols.js';
import { EMPTY_NOTES } from '../../../js/names.js';
import { AnalysisQueryAPI, createAppAnalysisQueryAdapter } from '../../../js/analysis/query/index.js';
import { cxxMemberIndexForApp } from '../../../js/analysis/query/app-adapter.js';
import { pinpointField } from '../../../js/pinpoint.js';
import { parseGoal } from '../../../js/goals.js';
import { readWorker } from './worker-observer.mjs';
import { checkUpdate } from './oracle.mjs';

// Same product setup as public-benchmark/product-host.mjs, generalized to
// x86-64 and in-memory fixtures. Only rendering sinks are inert.
export async function analyzeProduct({ id, bytes }, run, measure) {
  installNodeWorkerTransport();
  const runtime = new ArtifactAnalysisOrchestrator({ store: new ArtifactStore({ backend: new MemoryArtifactBackend() }) });
  // REG-QUALITY-WORKER: the backend can consume a fatal event, detach the
  // worker and subsequently report only a generic program-scan failure.
  class ObservedBackend extends Backend {
    _setWorker(name, worker) {
      super._setWorker(name, worker);
      if (!worker) return;
      run.startedWorkers.push(name);
      for (const key of ['onmessage', 'onerror', 'onmessageerror']) {
        const handle = worker[key];
        worker[key] = event => {
          if (key !== 'onmessage' || event.data?.t === 'fatal') {
            const packet = key === 'onmessage' ? event.data : event;
            // Trap detection needs the original error's name and prototype.
            const error = packet.error ?? packet;
            const category = classifyQualityCrash(error);
            run.workerCrash ??= category === 'uncaught_error'
              ? classifyQualityCrash({ workerName: name, code: error?.code ?? packet.code,
                message: typeof error === 'string' ? error : error?.message ?? packet.message })
              : category;
          }
          return handle(event);
        };
      }
    }
  }
  const backend = new ObservedBackend({ artifactOrchestrator: runtime });
  const file = new File([bytes], id);
  const { actual, certainty } = run;
  const check = (stage, complete) => {
    if (complete !== true) run.incompleteStages.push(stage);
    const observation = run.stages.find(row => row.label === stage);
    if (observation) observation.completed = complete === true;
  };
  async function sample(phase, stats) {
    const workers = {};
    for (const [name, worker] of [['platform', backend.platformWorker], ['legacy', backend.legacyWorker]]) {
      if (!worker) continue;
      const reading = await readWorker(worker);
      const trackedCacheBytes = name === 'platform' ? stats?.bytesCached : reading?.legacyBytes;
      workers[name] = { trackedCacheBytes: trackedCacheBytes ?? null, wasmLinearMemoryBytes: reading?.wasmLinearMemoryBytes ?? null };
      if (reading) run.engines[name] = reading;
    }
    run.sample(phase, workers);
  }
  try {
    const info = await measure('workerOpen', () => backend.open(file));
    await measure('identity', () => backend.ensureBinaryId());
    const slice = info.slices[0], architecture = slice.capability.architecture;
    const app = Object.assign(Object.create(App.prototype), {
      backend, store: new Store(), viewer: { setSymbols() {}, clearBlockOverlay() {} }, notes: EMPTY_NOTES, projectRevision: 0,
    });
    app.store.set({ file, fileInfo: info, sliceIndex: 0, regions: slice.regions, architecture,
      capability: slice.capability, canDisassemble: slice.capability.canDisassemble !== false,
      instructionAlignment: architecture === 'arm64' ? 4 : 1 });
    const analysis = await measure('workerAnalysis', () => backend.analyze(0));
    const { metadata } = await backend.binaryMetadata();
    const truth = backend.formatId === 'macho' ? analysis.symbolTruth : metadata?.[backend.formatId + 'Metadata'];
    // REG-QUALITY-SYMTAB (quality.test.mjs): LC_FUNCTION_STARTS at EOF
    // raises the aggregate cap even when LC_SYMTAB coverage is complete.
    const symbolsCapped = typeof analysis.symbolsCapped === 'boolean' ? analysis.symbolsCapped : analysis.capped;
    check('workerAnalysis', truth?.complete === true && symbolsCapped === false);
    app.symbols = new SymbolIndex({ ...analysis, regions: slice.regions });
    app.store.set({ currentRegion: app.codeRegion() });
    const symbols = await measure('functionDiscovery', () => app.ensureFunctions(app.codeRegion(), { autoWasm: true }));
    check('functionDiscovery', symbols?.functionDiscovery?.complete);
    const program = await measure('programAnalysis', () => app.ensureProgram({ autoWasm: true }));
    check('programAnalysis', program?.completeness?.complete);
    const nameAt = (address, key) => {
      const index = analysis.addrs.indexOf(address);
      actual[key] = analysis.names[index];
      const evidence = analysis.nameProvenance?.[index];
      certainty[key] = evidence?.certainty ?? (evidence?.confirmed ? 'confirmed' : undefined);
    };
    nameAt(run.entrypoint, 'symbol:entry');
    nameAt(0x140002060n, 'symbol:iat');
    nameAt(0x2102a8n, 'symbol:update');
    actual['architecture:cpu'] = architecture;
    actual['format:loader'] = backend.formatId;
    actual['function:entry'] = symbols?.funcs.find(address => address === run.entrypoint);
    actual['function:second'] = symbols?.funcs[1];
    // REG-QUALITY-INTERIOR (quality.test.mjs): only complete discovery can
    // establish absence. A false start or a missing observation still fails.
    const hasInterior = symbols?.funcs.includes(0x100000304n);
    actual['function:interior'] = hasInterior;
    if (hasInterior === false) {
      certainty['function:interior'] = symbols?.functionDiscovery?.complete === true ? 'confirmed' : 'unknown';
    }
    for (const key of ['function:entry', 'function:second']) {
      const evidence = analysis.functionProvenance?.[analysis.funcs.indexOf(actual[key])];
      certainty[key] = evidence?.certainty ?? (evidence?.confirmed ? 'confirmed' : undefined);
    }
    if (id === 'cxx-holdout') {
      app.analysisQueries = new AnalysisQueryAPI(createAppAnalysisQueryAdapter(app));
      const query = app.analysisQueries;
      const output = await measure('decompile', async () =>
        query.decompile(await query.snapshot(), 0x2102a8n, { profile: 'fast' }));
      check('decompile', output.status?.completeness === 'complete');
      Object.assign(actual, checkUpdate(output.value?.pseudocode ?? ''));
      for (const key of ['type:receiver', 'decompiler:health', 'decompiler:power']) {
        certainty[key] = output.value?.certainty ?? output.status?.certainty;
      }
      const cxxFields = cxxMemberIndexForApp(app);
      const fields = [...(cxxFields?.classes.values() ?? [])].flatMap(cls => cls.ivars);
      for (const [key, offset] of [['type:health-width', 8], ['type:power-width', 12]]) {
        const field = fields.find(f => f.offset === offset);
        actual[key] = field?.size;
        certainty[key] = field?.certainty ?? field?.recoveredType?.certainty;
      }
      const answer = await measure('pinpoint', () =>
        pinpointField({ goal: parseGoal('health'), fields: app.fields, cxxFields, limit: 400 }));
      actual['pinpoint:health'] = answer.top?.offset;
      certainty['pinpoint:health'] = ['none', 'ambiguous'].includes(answer.verdict)
        ? 'unknown' : answer.certainty ?? answer.top?.certainty ?? answer.verdict;
    }
    await sample('active', await backend.memoryStats());
    await sample('cleanup', await backend.cleanupMemory());
  } finally {
    backend.dispose();
    runtime.close();
    await closeNodeWorkers();
  }
}
