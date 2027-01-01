import test from 'node:test';
import assert from 'node:assert/strict';

import { interactiveQuery } from '../js/analysis/interactive-priority.js';
import { App } from '../js/app.js';
import { Store } from '../js/state.js';
import { SymbolIndex } from '../js/symbols.js';
import { NoteStore } from '../js/names.js';
import { setLang } from '../js/i18n.js';
import {
  DeltaSessionStore,
  STAGED_AUTO_ANALYSIS_STAGES,
  makeDeltaKey,
  normalizeStagedAutoAnalysis,
} from '../js/cache/delta-session.js';
import {
  V6Workbench,
  formatStagedAutoAnalysisStatus,
} from '../js/ui/v6-workbench-bridge.js';
import { AUTO_ANALYSIS_STATUS } from '../js/analysis/common/v6-auto-contracts.js';

function waitTick(ms = 15) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Observe completion instead of assuming four cooperative yields finish in 80ms.
function waitForIndexes(wb) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error('auto-analysis timeout'));
    }, 5000);
    const off = wb.subscribeAutoAnalysis(({ staged }) => {
      if (!['done', 'error'].includes(staged.status)) return;
      clearTimeout(timer);
      off();
      resolve(staged);
    });
  });
}

function makeMemoryLocalStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(String(k)); },
    clear() { map.clear(); },
  };
}

function makeFakeDomElement(tag = 'span') {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    type: '',
    hidden: false,
    textContent: '',
    dataset: {},
    style: {},
    parentElement: null,
    children: [],
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    append(...nodes) {
      for (const n of nodes) {
        n.parentElement = el;
        el.children.push(n);
      }
    },
    appendChild(n) {
      n.parentElement = el;
      el.children.push(n);
      return n;
    },
    insertBefore(n, ref) {
      n.parentElement = el;
      const idx = el.children.indexOf(ref);
      if (idx >= 0) el.children.splice(idx, 0, n);
      else el.children.push(n);
      return n;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      for (const fn of listeners.get('click') || []) fn();
    },
  };
  return el;
}

function createHarnessApp({ sha256 = 'deadbeef0001', name = 'DemoApp', deltaStore = null } = {}) {
  const store = new Store();
  const regions = [{ id: 'text', name: '__TEXT.__text', section: '__text', vmAddr: 0x1000n, size: 0x4000n, exec: true }];
  const fileInfo = {
    name,
    size: 0x10000,
    format: 'Mach-O',
    slices: [{ info: { platform: 'ios', architecture: 'arm64', isArm64: true, uuid: `uuid-${sha256}` }, regions }],
  };
  store.set({
    file: { name, size: 0x10000 },
    fileInfo,
    sliceIndex: 0,
    regions,
    currentRegion: regions[0],
    architecture: 'arm64',
    canDisassemble: true,
    displayMode: 'asm',
  });

  const syms = new SymbolIndex({
    funcs: [0x1000n, 0x1100n, 0x1200n, 0x1300n],
    addrs: [0x1000n, 0x1100n],
    names: ['_main', 'sub_1100'],
    regions,
  });

  const app = Object.create(App.prototype);
  app.store = store;
  app.backend = {
    gen: 1,
    contentHash: sha256,
    binaryId: `bin_sha256_${sha256}`,
    formatId: 'macho',
    readAt: async () => ({ found: false, bytes: null }),
    dropQueued() {},
  };
  app.symbols = syms;
  app.notes = new NoteStore(`test-notes-${sha256}`, []);
  app.bookmarks = { list: () => [], restore: () => 0 };
  app.patches = { list: () => [], clear: () => {} };
  app.projectAnnotations = [];
  app.navigation = { entries: [], index: -1, limit: 40, snapshot: () => ({ canBack: false, canForward: false, current: null }) };
  app.uiResume = { explorerFilter: 'all', explorerSort: 'address', lastFunctionTab: null };
  app.sampleOpen = false;
  app._applyingDelta = false;
  app._deltaReadyEpoch = 1;
  app._deltaReadySlice = 0;
  app._deltaSaveTimer = null;
  app.lastDeltaRestore = null;
  app.stagedGoalCandidates = [];
  app.deltaSession = deltaStore || new DeltaSessionStore({ indexedDB: null, localStorage: makeMemoryLocalStorage() });
  app.viewer = {
    symbolUpdates: 0,
    setSymbols() { this.symbolUpdates += 1; },
    invalidate() {},
    setMode() {},
    setRegion() {},
    goToAddress() { return true; },
  };
  app.chromeUpdates = 0;
  app.updateChrome = () => { app.chromeUpdates += 1; };
  app.setMode = () => {};
  app.persistAnalysisSession = async () => true;
  app.v6 = new V6Workbench(app, {
    hexdbFactory: () => ({ open: async () => {}, close: async () => {} }),
  });
  app.v6Workbench = app.v6;
  app._unsubAutoAnalysisStatus = app.v6.subscribeAutoAnalysis((state) => {
    app._renderAutoAnalysisStatus(state);
  });

  return app;
}

test('Review 5.1: executes all 4 stages in order (names -> strings -> callgraph -> goals) with live JA/EN progress updates', async () => {
  setLang('ja');
  const wb = new V6Workbench(null, {
    hexdbFactory: () => ({ open: async () => {}, close: async () => {} }),
  });

  const stageOrder = [];
  const completedOrder = [];
  const jaStatuses = [];
  const enStatuses = [];
  let yieldCount = 0;

  wb.subscribeAutoAnalysis((state) => {
    const ja = formatStagedAutoAnalysisStatus(state, { lang: 'ja' });
    const en = formatStagedAutoAnalysisStatus(state, { lang: 'en' });
    if (ja.text) jaStatuses.push(ja.text);
    if (en.text) enStatuses.push(en.text);
  });

  const finished = waitForIndexes(wb);
  wb.onBinaryReady({ sha256: 'staged_order_bin', sliceIndex: 0 }, {
    yieldFn: async () => {
      yieldCount += 1;
      await waitTick(1);
    },
    getBinaryMeta: () => ({ platform: 'ios', arch: 'arm64' }),
    getFunctions: () => [],
    getDeobfCandidates: () => [],
    recoverNames: async ({ onProgress }) => {
      stageOrder.push('names');
      onProgress({ completed: 38395, total: 153492 });
      await waitTick(2);
      return {
        named: 41200,
        total: 153492,
        objcCount: 38000,
        swiftCount: 3200,
        hexsigCount: 0,
        entries: [{ va: '0x1000', name: '-[LoginVC tap:]', source: 'objc-runtime' }],
      };
    },
    indexStrings: async ({ onProgress }) => {
      stageOrder.push('strings');
      onProgress({ completed: 120, total: 240 });
      await waitTick(2);
      return { count: 240 };
    },
    indexCallGraph: async ({ onProgress }) => {
      stageOrder.push('callgraph');
      onProgress({ completed: 50, total: 100 });
      await waitTick(2);
      return { functionCount: 153492, callCount: 42000, refCount: 18000 };
    },
    rankGoalCandidates: async () => {
      stageOrder.push('goals');
      await waitTick(2);
      return {
        count: 2,
        candidates: [
          { vaHex: '0x1000', name: '-[LoginVC tap:]', score: 95, reason: 'auth entry', goal: 'auth' },
          { vaHex: '0x2000', name: 'verifyLicense', score: 88, reason: 'license check', goal: 'license' },
        ],
      };
    },
    onStageComplete: (stageId) => {
      completedOrder.push(stageId);
    },
  });

  await finished;

  assert.deepEqual(stageOrder, ['names', 'strings', 'callgraph', 'goals']);
  assert.deepEqual(completedOrder, ['names', 'strings', 'callgraph', 'goals']);
  assert.ok(yieldCount >= 3, 'must yield cooperatively between stages');

  assert.ok(jaStatuses.includes('名前 38,395 / 153,492（増加中）'), `expected JA name progress, got: ${JSON.stringify(jaStatuses)}`);
  assert.ok(jaStatuses.includes('文字列の参照を索引中…'), 'expected JA strings stage message');
  assert.ok(jaStatuses.includes('呼び出しグラフを構築中…'), 'expected JA callgraph stage message');
  assert.ok(jaStatuses.includes('読み始める関数を選択中…'), 'expected JA goals stage message');
  assert.ok(jaStatuses.some((s) => s === '索引作成完了 · 名前 41,200 / 153,492'), 'expected JA completion badge');

  assert.ok(enStatuses.includes('Names 38,395 / 153,492 (still growing)'), 'expected EN name progress');
  assert.ok(enStatuses.includes('Indexing string references…'), 'expected EN strings stage message');
  assert.ok(enStatuses.includes('Building call graph…'), 'expected EN callgraph stage message');
  assert.ok(enStatuses.includes('Selecting starting functions…'), 'expected EN goals stage message');
  assert.ok(enStatuses.some((s) => s === 'Index ready · Names 41,200 / 153,492'), 'expected EN completion badge');

  const finalState = wb.getAutoAnalysisState();
  assert.equal(finalState.staged.status, AUTO_ANALYSIS_STATUS.DONE);
  for (const stageId of STAGED_AUTO_ANALYSIS_STAGES) {
    assert.equal(finalState.staged.stages[stageId].status, AUTO_ANALYSIS_STATUS.DONE);
  }
  assert.equal(finalState.staged.goalCandidatesSummary.length, 2);
  wb.dispose();
});

test('Review 5.1: cancelling via status bar cancel trigger aborts remaining stages cleanly', async () => {
  setLang('ja');
  const prevDoc = globalThis.document;
  const footer = makeFakeDomElement('footer');
  const stLeft = makeFakeDomElement('span');
  const stRight = makeFakeDomElement('span');
  footer.append(stLeft, stRight);
  globalThis.document = {
    createElement: (tag) => makeFakeDomElement(tag),
    querySelector: (sel) => (sel === '.statusbar' ? footer : null),
    dispatchEvent: () => true,
  };

  try {
    const app = createHarnessApp({ sha256: 'cancel_test_bin' });
    app.dom = { stLeft, stRight };

    let resolveStrings;
    const stringsBlocked = new Promise((r) => { resolveStrings = r; });
    const executed = [];
    let observedAbortInStrings = false;

    app.ensureObjcIndex = async () => { executed.push('objc'); };
    app.ensureSwift = async () => { executed.push('swift'); };
    app.ensureStrings = async () => {
      executed.push('strings');
      await stringsBlocked;
      return [{ addr: 0x3000n, text: 'hello' }];
    };
    app.ensureProgram = async () => {
      executed.push('callgraph');
      return { callCount: 5, refCount: 2 };
    };

    const providers = app._buildV6AutoProviders(1, 0);
    const origIndexStrings = providers.indexStrings;
    providers.indexStrings = async (opts) => {
      opts.signal.addEventListener('abort', () => {
        observedAbortInStrings = true;
        resolveStrings();
      }, { once: true });
      return origIndexStrings(opts);
    };

    app.v6.onBinaryReady(app._currentDeltaFingerprint(), providers);

    // Wait until strings stage is running and cancel button is visible
    for (let i = 0; i < 30 && !executed.includes('strings'); i++) {
      await waitTick(10);
    }
    assert.ok(executed.includes('strings'), 'should reach strings stage');
    assert.equal(app.dom.stAuto.hidden, false, 'status bar auto indicator must be visible');
    assert.equal(app.dom.stAutoCancel.hidden, false, 'cancel button must be visible while running');
    // REG-HUD-ONE-LINE: the line on screen is the short name of the step.
    assert.equal(app.dom.stAutoText.textContent, '文字列を確認中');

    // Click the bottom status bar cancel button
    app.dom.stAutoCancel.click();
    await waitTick(40);

    assert.equal(observedAbortInStrings, true, 'AbortController signal must abort in-flight stage');
    assert.ok(!executed.includes('callgraph'), 'callgraph stage must NOT run after cancel');
    assert.equal(app.dom.stAutoCancel.hidden, true, 'cancel button hides after stopping');
    assert.equal(app.dom.stAutoText.textContent, '停止しました');
    assert.equal(app.v6.getAutoAnalysisState().staged.stages.names.status, AUTO_ANALYSIS_STATUS.DONE);
    assert.equal(app.v6.getAutoAnalysisState().staged.stages.callgraph.status, AUTO_ANALYSIS_STATUS.ABORTED);
    app.v6.dispose();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('Review 5.1: switching binaries aborts in-flight staged run cleanly and prevents stale updates', async () => {
  const wb = new V6Workbench(null, {
    hexdbFactory: () => ({ open: async () => {}, close: async () => {} }),
  });

  let releaseBinANames;
  const binANamesGate = new Promise((r) => { releaseBinANames = r; });
  const binAStages = [];
  const binBStages = [];
  let binAAborted = false;

  wb.onBinaryReady({ sha256: 'binary_A', sliceIndex: 0 }, {
    getBinaryMeta: () => ({ platform: 'ios', arch: 'arm64' }),
    getFunctions: () => [],
    getDeobfCandidates: () => [],
    recoverNames: async ({ signal }) => {
      binAStages.push('names');
      signal.addEventListener('abort', () => {
        binAAborted = true;
        releaseBinANames();
      }, { once: true });
      await binANamesGate;
      return { named: 10, total: 20 };
    },
    indexStrings: async () => {
      binAStages.push('strings');
      return { count: 10 };
    },
    indexCallGraph: async () => {
      binAStages.push('callgraph');
      return { functionCount: 20, callCount: 5, refCount: 1 };
    },
    rankGoalCandidates: async () => {
      binAStages.push('goals');
      return { count: 0, candidates: [] };
    },
  });

  // Wait for binary A to enter names stage
  for (let i = 0; i < 20 && binAStages.length === 0; i++) {
    await waitTick(10);
  }
  assert.deepEqual(binAStages, ['names']);

  // Switch to binary B while binary A is in-flight
  wb.onBinaryReady({ sha256: 'binary_B', sliceIndex: 0 }, {
    getBinaryMeta: () => ({ platform: 'ios', arch: 'arm64' }),
    getFunctions: () => [],
    getDeobfCandidates: () => [],
    recoverNames: async () => { binBStages.push('names'); return { named: 5, total: 5 }; },
    indexStrings: async () => { binBStages.push('strings'); return { count: 12 }; },
    indexCallGraph: async () => { binBStages.push('callgraph'); return { functionCount: 5, callCount: 2, refCount: 0 }; },
    rankGoalCandidates: async () => { binBStages.push('goals'); return { count: 1, candidates: [{ vaHex: '0x1000', name: 'entry', score: 90 }] }; },
  });

  await waitTick(80);

  assert.equal(binAAborted, true, 'Binary A AbortController must abort on binary switch');
  assert.deepEqual(binAStages, ['names'], 'Binary A remaining stages must never execute');
  assert.deepEqual(binBStages, ['names', 'strings', 'callgraph', 'goals'], 'Binary B must complete all 4 stages');
  assert.equal(wb.getAutoAnalysisState().binaryKey, 'binary_B|0|');
  assert.equal(wb.getAutoAnalysisState().staged.status, AUTO_ANALYSIS_STATUS.DONE);
  wb.dispose();
});

test('Review 5.1: persists staged results alongside delta session and skips completed stages on reopen', async () => {
  const sharedStorage = makeMemoryLocalStorage();
  const deltaStore1 = new DeltaSessionStore({ indexedDB: null, localStorage: sharedStorage });

  // Session 1: open binary, run all 4 stages, persist delta session
  const app1 = createHarnessApp({ sha256: 'persist_bin_01', name: 'PersistTarget', deltaStore: deltaStore1 });
  const run1Stages = [];

  app1.ensureObjcIndex = async () => {
    run1Stages.push('names');
    app1.symbols.addNames(
      [{ addr: 0x1200n, name: '-[GameState applyDamage:]' }],
      { source: 'objc-runtime', confidence: 1, confirmed: true },
    );
  };
  app1.ensureSwift = async () => {};
  app1.ensureStrings = async () => {
    run1Stages.push('strings');
    return [{ addr: 0x4000n, text: 'damage_multiplier' }];
  };
  app1.ensureProgram = async options => {
    run1Stages.push('callgraph');
    assert.equal(options.autoWasm, true);
    return { __hexAutoWasm:true, callCount: 14, refCount: 9 };
  };

  const finished1 = waitForIndexes(app1.v6);
  app1._startV6AutoAnalysis(1, 0);
  await finished1;

  assert.deepEqual(run1Stages, ['names', 'strings', 'callgraph']);
  const state1 = app1.getAutoAnalysisState();
  assert.equal(state1.staged.status, AUTO_ANALYSIS_STATUS.DONE);
  assert.equal(state1.staged.stages.goals.status, AUTO_ANALYSIS_STATUS.DONE);

  // Flush delta session save
  const saved = await app1.flushDeltaSave();
  assert.equal(saved, true, 'delta session must save staged auto-analysis metadata');
  const deltaKey = makeDeltaKey(app1._currentDeltaFingerprint());
  const storedRecord = await deltaStore1.load(deltaKey);
  assert.ok(storedRecord?.resume?.stagedAutoAnalysis, 'stagedAutoAnalysis must be stored in delta session resume');
  assert.equal(storedRecord.resume.stagedAutoAnalysis.stages.names.completed, true);
  assert.equal(storedRecord.resume.stagedAutoAnalysis.stages.strings.completed, true);
  assert.equal(storedRecord.resume.stagedAutoAnalysis.stages.callgraph.completed, true);
  assert.equal(storedRecord.resume.stagedAutoAnalysis.stages.goals.completed, true);
  assert.ok(
    storedRecord.resume.stagedAutoAnalysis.recoveredNamesSummary.entries.some((e) => e.name === '-[GameState applyDamage:]'),
    'recovered names summary must include ObjC recovered symbol',
  );
  app1.v6.dispose();

  // Session 2: reopen same binary with a fresh App + DeltaSessionStore backed by same storage
  const deltaStore2 = new DeltaSessionStore({ indexedDB: null, localStorage: sharedStorage });
  const app2 = createHarnessApp({ sha256: 'persist_bin_01', name: 'PersistTarget', deltaStore: deltaStore2 });
  // Reset delta readiness so restoreDeltaSession runs as on real binary open
  app2._deltaReadyEpoch = -1;
  app2._deltaReadySlice = -1;

  const run2Stages = [];
  app2.ensureObjcIndex = async () => { run2Stages.push('names'); };
  app2.ensureSwift = async () => { run2Stages.push('swift'); };
  app2.ensureStrings = async () => { run2Stages.push('strings'); return []; };
  app2.ensureProgram = async () => { run2Stages.push('callgraph'); return null; };

  const restored = await app2.restoreDeltaSession(1, 0);
  assert.ok(restored, 'restoreDeltaSession must load persisted record');
  // Recovered symbol should already be restored into symbols immediately!
  assert.equal(app2.symbols.nameAt(0x1200n), '-[GameState applyDamage:]');

  const finished2 = waitForIndexes(app2.v6);
  app2._startV6AutoAnalysis(1, 0);
  await finished2;

  // Already-completed stages must NOT be re-executed!
  assert.deepEqual(run2Stages, [], 'completed stages must be skipped on reopen');
  const state2 = app2.getAutoAnalysisState();
  assert.equal(state2.staged.status, AUTO_ANALYSIS_STATUS.DONE);
  assert.equal(state2.staged.restoredFromCache, true);
  for (const stageId of STAGED_AUTO_ANALYSIS_STAGES) {
    assert.equal(state2.staged.stages[stageId].status, AUTO_ANALYSIS_STATUS.DONE);
    assert.equal(state2.staged.stages[stageId].restoredFromCache, true);
  }
  app2.v6.dispose();
});

test('Review 5.1: partial cache restore skips completed stages and runs only remaining incomplete stages', async () => {
  const wb = new V6Workbench(null, {
    hexdbFactory: () => ({ open: async () => {}, close: async () => {} }),
  });

  const partialCache = normalizeStagedAutoAnalysis({
    version: 2,
    stages: {
      names: { completed: true, recovered: 500, total: 1000, objcCount: 500, completedAt: 1000 },
      strings: { completed: true, count: 320, completedAt: 2000 },
      callgraph: { completed: false },
      goals: { completed: false },
    },
    recoveredNamesSummary: { named: 500, total: 1000, objc: 500, swift: 0, hexsig: 0, entries: [] },
    goalCandidatesSummary: [],
  });

  const ran = [];
  const finished = waitForIndexes(wb);
  wb.onBinaryReady({ sha256: 'partial_resume_bin', sliceIndex: 0 }, {
    cachedStagedAnalysis: partialCache,
    getBinaryMeta: () => ({ platform: 'ios', arch: 'arm64' }),
    getFunctions: () => [],
    getDeobfCandidates: () => [],
    recoverNames: async () => { ran.push('names'); return { named: 500, total: 1000 }; },
    indexStrings: async () => { ran.push('strings'); return { count: 320 }; },
    indexCallGraph: async () => { ran.push('callgraph'); return { functionCount: 1000, callCount: 80, refCount: 40 }; },
    rankGoalCandidates: async () => { ran.push('goals'); return { count: 1, candidates: [{ vaHex: '0x1000', name: 'main', score: 92 }] }; },
  });

  await finished;

  assert.deepEqual(ran, ['callgraph', 'goals'], 'must skip cached names/strings and run only callgraph/goals');
  const st = wb.getAutoAnalysisState().staged;
  assert.equal(st.status, AUTO_ANALYSIS_STATUS.DONE);
  assert.equal(st.stages.names.restoredFromCache, true);
  assert.equal(st.stages.strings.restoredFromCache, true);
  assert.equal(st.stages.callgraph.restoredFromCache, false);
  assert.equal(st.stages.goals.restoredFromCache, false);
  wb.dispose();
});

test('Review 5.1: HexSig-recovered names update Stage 1 counts, status bar, and delta cache persistence', async () => {
  const wb = new V6Workbench(null, {
    hexdbFactory: () => ({ open: async () => {}, close: async () => {} }),
  });

  // Mount a distinctive ARM64 memcpy pattern into the workbench's hexsigIndex
  const memcpyBytes = new Uint8Array([
    0xe3, 0x03, 0x00, 0xaa, 0x02, 0x14, 0x17, 0xb4,
    0x24, 0x04, 0x40, 0x38, 0x64, 0x04, 0x00, 0x38,
    0x42, 0x04, 0x00, 0xf1, 0x01, 0x20, 0x23, 0x54,
    0xc0, 0x03, 0x5f, 0xd6, 0x1f, 0x20, 0x03, 0xd5,
    0x1f, 0x20, 0x03, 0xd5, 0x1f, 0x20, 0x03, 0xd5,
    0x1f, 0x20, 0x03, 0xd5, 0xc0, 0x03, 0x5f, 0xd6,
  ]);
  const { buildBuiltinHexSigDb } = await import('../js/analysis/signature/hexsig-db-data.js');
  const db = buildBuiltinHexSigDb();
  wb.hexsigIndex.libs = db.libs;
  for (const entry of db.entries) wb.hexsigIndex.addEntry(entry);

  const finished = waitForIndexes(wb);
  wb.onBinaryReady({ sha256: 'hexsig_stage1_bin', sliceIndex: 0 }, {
    getBinaryMeta: () => ({ platform: 'ios', arch: 'arm64' }),
    getFunctions: () => [
      { vaHex: '0x1000', name: '-[ExistingObjC foo]', size: 64 },
      { vaHex: '0x2000', name: 'sub_2000', size: 48 },
    ],
    readFunctionBytes: async (vaHex) => (vaHex === '0x2000' ? memcpyBytes : null),
    getDeobfCandidates: () => [],
    recoverNames: async () => ({
      named: 1,
      total: 2,
      objcCount: 1,
      swiftCount: 0,
      hexsigCount: 0,
      entries: [{ va: '0x1000', name: '-[ExistingObjC foo]', source: 'objc-runtime' }],
    }),
    indexStrings: async () => ({ count: 5 }),
    indexCallGraph: async () => ({ functionCount: 2, callCount: 1, refCount: 0 }),
    rankGoalCandidates: async () => ({ count: 0, candidates: [] }),
  });

  await finished;

  const st = wb.getAutoAnalysisState().staged;
  assert.equal(st.status, AUTO_ANALYSIS_STATUS.DONE);
  assert.equal(st.stages.names.hexsigCount, 1);
  assert.equal(st.stages.names.completed, 2, 'Stage 1 completed count must include HexSig-recovered names');
  assert.equal(st.recoveredNamesSummary.named, 2, 'recoveredNamesSummary.named must include HexSig-recovered names');
  assert.equal(st.recoveredNamesSummary.hexsig, 1);
  assert.ok(
    st.recoveredNamesSummary.entries.some((e) => e.va === '0x2000' && e.name === 'memcpy' && e.source === 'hexsig'),
    `expected HexSig entry in recoveredNamesSummary.entries, got: ${JSON.stringify(st.recoveredNamesSummary.entries)}`,
  );

  const statusModel = formatStagedAutoAnalysisStatus(wb.getAutoAnalysisState(), { lang: 'en' });
  assert.ok(statusModel.text.includes('2 / 2'), `expected status bar to reflect HexSig count, got: ${statusModel.text}`);

  const exported = wb.exportStagedAutoAnalysisCache();
  assert.equal(exported.stages.names.recovered, 2);
  assert.equal(exported.recoveredNamesSummary.named, 2);
  assert.ok(exported.recoveredNamesSummary.entries.some((e) => e.va === '0x2000' && e.name === 'memcpy'));
  wb.dispose();
});

test('Review 5.1: failed names stage is marked ERROR (not DONE) and all-failed run never stays stuck RUNNING', async () => {
  const wb = new V6Workbench(null, {
    hexdbFactory: () => ({ open: async () => {}, close: async () => {} }),
  });

  const completedStages = [];
  const finished = waitForIndexes(wb);
  wb.onBinaryReady({ sha256: 'all_error_bin', sliceIndex: 0 }, {
    getBinaryMeta: () => ({ platform: 'ios', arch: 'arm64' }),
    getFunctions: () => [],
    getDeobfCandidates: () => [],
    recoverNames: async () => { throw new Error('objc_index_failed'); },
    indexStrings: async () => { throw new Error('strings_failed'); },
    indexCallGraph: async () => { throw new Error('callgraph_failed'); },
    rankGoalCandidates: async () => { throw new Error('goals_failed'); },
    onStageComplete: (stageId) => completedStages.push(stageId),
  });

  await finished;

  const state = wb.getAutoAnalysisState();
  assert.equal(state.staged.stages.names.status, AUTO_ANALYSIS_STATUS.ERROR, 'failed names stage must be ERROR');
  assert.equal(state.staged.stages.names.completedAt, null, 'failed names stage must not set completedAt');
  assert.deepEqual(completedStages, [], 'failed stages must not invoke onStageComplete');
  assert.equal(state.staged.status, AUTO_ANALYSIS_STATUS.ERROR, 'all-failed run must transition staged.status to ERROR');
  assert.equal(state.staged.activeStage, null);

  const statusModel = formatStagedAutoAnalysisStatus(state, { lang: 'en' });
  assert.equal(statusModel.running, false, 'formatStagedAutoAnalysisStatus must never stay stuck in running: true');

  const exported = wb.exportStagedAutoAnalysisCache();
  assert.equal(exported, null, 'all-failed stages must not be cached as completed');
  wb.dispose();
});

test('Review 5.1 + 5.2: post-callgraph anchor refinement pass auto-names requireAnchor iOS arm64 functions and persists them', async () => {
  const { buildBuiltinHexSigDb } = await import('../js/analysis/signature/hexsig-db-data.js');
  const { HEXSIG_ARCH_ARM64 } = await import('../js/analysis/signature/hex-sig-extractor.js');
  const { ProgramIndex } = await import('../js/program.js');

  const db = buildBuiltinHexSigDb();
  const ccDirEntry = db.entries.find((e) => e.symbolName === 'CCDirector::sharedDirector' && e.archId === HEXSIG_ARCH_ARM64);
  const inflateEntry = db.entries.find((e) => e.symbolName === 'inflateInit2_' && e.archId === HEXSIG_ARCH_ARM64);
  assert.ok(ccDirEntry?.requireAnchor, 'CCDirector::sharedDirector must be requireAnchor: true');
  assert.ok(inflateEntry?.requireAnchor, 'inflateInit2_ must be requireAnchor: true');

  const materialize = (entry) => {
    const len = entry.prologueLen ?? entry.length;
    const buf = new Uint8Array(Math.max(48, len + 16));
    for (let i = 0; i < len; i++) {
      // REG-ANCHOR-MASK: mask 0x9f at ADRP byte 15 fixes opcode bits.
      // 0x41 there used to destroy the instruction before the scan.
      const mask = entry.mask[i];
      buf[i] = (entry.pattern[i] & mask) | ((0x14 + i * 3) & ~mask);
      assert.equal(buf[i] & mask, entry.pattern[i] & mask);
    }
    for (let off = len; off + 4 <= buf.length - 4; off += 4) {
      buf[off] = 0x1f; buf[off + 1] = 0x20; buf[off + 2] = 0x03; buf[off + 3] = 0xd5;
    }
    buf[buf.length - 4] = 0xc0; buf[buf.length - 3] = 0x03; buf[buf.length - 2] = 0x5f; buf[buf.length - 1] = 0xd6;
    return buf;
  };

  const ccDirBytes = materialize(ccDirEntry);
  const inflateBytes = materialize(inflateEntry);
  const unrelatedBytes = new Uint8Array([
    0x7f, 0x23, 0x03, 0xd5, 0xff, 0x43, 0x02, 0xd1,
    0xf4, 0x4f, 0x07, 0xa9, 0xfd, 0x7b, 0x08, 0xa9,
    0xfd, 0x03, 0x02, 0x91, 0x1f, 0x20, 0x03, 0xd5,
    0xe0, 0x03, 0x1f, 0xaa, 0xc0, 0x03, 0x5f, 0xd6,
  ]);

  const app = createHarnessApp({ sha256: 'anchor_refine_bin_01', name: 'TsumTsumMock' });
  app.symbols = new SymbolIndex({
    funcs: [0x1000n, 0x1100n, 0x1200n, 0x1300n],
    addrs: [0x1000n],
    names: ['_main'],
    regions: app.store.get('regions'),
  });
  app.v6.hexsigIndex.libs = db.libs;
  for (const entry of db.entries) app.v6.hexsigIndex.addEntry(entry);

  app.backend.readAt = async (va) => {
    const addr = BigInt(va);
    if (addr === 0x1100n) return { found: true, bytes: ccDirBytes };
    if (addr === 0x1200n) return { found: true, bytes: inflateBytes };
    if (addr === 0x1300n) return { found: true, bytes: unrelatedBytes };
    return { found: false, bytes: null };
  };

  // Stage 1 has no strings/program yet; Stage 2 populates stringIndex; Stage 3 populates ProgramIndex xrefs
  app.ensureObjcIndex = async () => {};
  app.ensureSwift = async () => {};
  app.ensureStrings = async () => {
    app.stringIndex = [
      { addr: 0x8000n, text: ccDirEntry.strings[0] },
      { addr: 0x8040n, text: inflateEntry.strings[0] },
      { addr: 0x8080n, text: 'unrelated_game_ui_label' },
    ];
    return app.stringIndex;
  };
  app.ensureProgram = async () => {
    const region = app.store.get('regions')[0];
    app.program = new ProgramIndex({
      vmAddr: region.vmAddr,
      refFrom: new BigUint64Array([0x1110n, 0x1210n, 0x1310n]),
      refTo: new BigUint64Array([0x8000n, 0x8040n, 0x8080n]),
      refKind: new Uint8Array([1, 1, 1]),
      refCount: 3,
      callCount: 0,
    }, app.symbols, region);
    return app.program;
  };

  const finished = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  await finished;

  const st = app.getAutoAnalysisState().staged;
  assert.equal(st.status, AUTO_ANALYSIS_STATUS.DONE);
  assert.equal(st.stages.callgraph.status, AUTO_ANALYSIS_STATUS.DONE);
  assert.equal(st.stages.names.hexsigCount, 2, 'post-callgraph pass must recover both requireAnchor functions');
  assert.equal(st.recoveredNamesSummary.hexsig, 2);
  assert.equal(app.symbols.nameAt(0x1100n), 'CCDirector::sharedDirector');
  assert.equal(app.symbols.nameAt(0x1200n), 'inflateInit2_');
  assert.equal(app.symbols.nameAt(0x1300n), null, 'unrelated stripped function must remain unnamed (zero false positives)');
  assert.ok(
    st.recoveredNamesSummary.entries.some((e) => e.va === '0x1100' && e.name === 'CCDirector::sharedDirector' && e.source === 'hexsig'),
    `expected CCDirector::sharedDirector in entries: ${JSON.stringify(st.recoveredNamesSummary.entries)}`,
  );
  assert.ok(
    st.recoveredNamesSummary.entries.some((e) => e.va === '0x1200' && e.name === 'inflateInit2_' && e.source === 'hexsig'),
    `expected inflateInit2_ in entries: ${JSON.stringify(st.recoveredNamesSummary.entries)}`,
  );

  // Already-named _main at 0x1000 must stay untouched
  assert.equal(app.symbols.nameAt(0x1000n), '_main');
  app.v6.dispose();
});

test('REG-AUTO-OUTCOME: a successful name pass cannot hide failed indexes or report a cached zero', async () => {
  const app = createHarnessApp();
  app.ensureStrings = async () => { throw new Error('test-string-read'); };
  app.ensureProgram = async () => { throw new Error('test-program-read'); };
  app.getBeginnerAutoGuide = () => { throw new Error('test-rank'); };
  const finished = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  const staged = await finished;
  assert.equal(staged.stages.names.status, 'done');
  assert.equal(staged.status, 'error');
  const hud = formatStagedAutoAnalysisStatus(staged, { lang:'ja' });
  assert.equal(hud.done, false);
  assert.match(hud.text, /失敗/);
  assert.notEqual(app.store.get('stringsReady'), true);
  for (const id of ['strings', 'callgraph', 'goals']) {
    assert.equal(staged.stages[id].status, 'error');
    assert.equal(staged.stages[id].completedAt, null);
    assert.equal(app.v6.exportStagedAutoAnalysisCache().stages[id].completed, false);
  }
  app.v6.dispose();
});

test('REG-AUTO-OUTCOME: distinguish a complete empty index from a capped scan', async () => {
  for (const partial of [true, false]) {
    const app = createHarnessApp();
    app.ensureStrings = async () => Object.assign([], { complete:!partial });
    app.ensureProgram = async () => ({ callCount:0, refCount:0, callsCapped:partial });
    app.getBeginnerAutoGuide = () => ({ starterFunctions:[] });
    const finished = waitForIndexes(app.v6);
    app._startV6AutoAnalysis(1, 0);
    const staged = await finished;
    const hud = formatStagedAutoAnalysisStatus(staged, { lang:'en' });
    assert.equal(hud.partial, partial);
    assert.equal(hud.done, !partial);
    assert.equal(hud.failed, false);
    const cached = app.v6.exportStagedAutoAnalysisCache();
    assert.equal(cached.stages.strings.completed, !partial);
    assert.equal(cached.stages.callgraph.completed, !partial);
    assert.equal(cached.stages.goals.completed, !partial);
    app.v6.dispose();
  }
});

test('REG-AUTO-RETRY: backend failing every region is retryable, not a saved empty graph', async () => {
  const app = createHarnessApp();
  const saves = [];
  app.persistAnalysisSession = async fields => { saves.push(fields); };
  app.recoverRangeAppleMetadata = async () => {};
  let attempts = 0;
  app.backend.scanProgram = async () => {
    if (++attempts === 1) throw new Error('read-failed');
    return { vmAddr:0x1000n, callFrom:new BigUint64Array(), callTo:new BigUint64Array(),
      refFrom:new BigUint64Array(), refTo:new BigUint64Array(), refKind:new Uint8Array(), callCount:0, refCount:0 };
  };
  const providers = app._buildV6AutoProviders(1, 0);
  await assert.rejects(providers.indexCallGraph(), /program-scan-failed/);
  assert.equal(app.programBusy, null);
  assert.equal(app.programScan ?? null, null);
  assert.equal(app.program ?? null, null);
  assert.deepEqual(saves, [['symbols']], 'only the independent symbols checkpoint should survive');
  const result = await providers.indexCallGraph();
  assert.equal(result.callCount, 0);
  assert.equal(attempts, 2);
  assert.equal(app.programScan.completeness.regionCount, 1);
  assert.equal(saves.some(fields => fields.includes('programScan')), true);
  app.v6.dispose();
});

test('REG-AUTO-RETRY: old completion flags do not skip new checks after a delta round trip', async () => {
  const app = createHarnessApp();
  const stages = {
    names:{ completed:true, recovered:2, total:4 },
    strings:{ completed:true, count:100 },
    callgraph:{ completed:true, callCount:0 },
    goals:{ completed:true, count:0 },
  };
  const legacy = normalizeStagedAutoAnalysis({ version:1, stages });
  const calls = [];
  const done = waitForIndexes(app.v6);
  app.v6.onBinaryReady({ sha256:'old-index', sliceIndex:0 }, {
    cachedStagedAnalysis:legacy,
    getFunctions:() => [], getDeobfCandidates:() => [],
    recoverNames:async () => { calls.push('names'); return { named:2, total:4 }; },
    indexStrings:async () => { calls.push('strings'); return { count:4 }; },
    indexCallGraph:async () => { calls.push('callgraph'); return { functionCount:4, callCount:2 }; },
    rankGoalCandidates:async () => { calls.push('goals'); return { candidates:[] }; },
  });
  const staged = await done;
  assert.deepEqual(calls, ['strings', 'callgraph', 'goals']);
  assert.equal(staged.stages.names.restoredFromCache, true);
  const fresh = normalizeStagedAutoAnalysis(app.v6.exportStagedAutoAnalysisCache());
  assert.equal(fresh.version, 2);
  assert.equal(fresh.stages.strings.completed, true);
  assert.equal(fresh.stages.strings.count, 4);
  assert.equal(fresh.stages.callgraph.callCount, 2);
  app.v6.dispose();
});

test('REG-AUTO-RETRY: installed browser producer retries an unreadable graph without checkpointing it', async () => {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { captureAppAnalysisState } = await import('../js/cache/analysis-resume.js');
  const app = createHarnessApp();
  app.symbols.functionStartsComplete = true;
  app.recoverRangeAppleMetadata = async () => {};
  let attempts = 0;
  app.backend.scanProgram = async regionId => {
    if (++attempts === 1) throw new Error('read-failed');
    return { regionId };
  };
  installDemandDrivenAnalysis(app);
  installSharedAppArtifacts(app);
  const providers = app._buildV6AutoProviders(1, 0);
  await assert.rejects(providers.indexCallGraph(), /program-scan-failed/);
  const checkpoint = captureAppAnalysisState(app, ['programScan', 'programKey']);
  assert.equal(checkpoint.programScan, null);
  assert.equal(checkpoint.programKey, null);
  const retried = await providers.indexCallGraph();
  assert.equal(attempts, 2);
  assert.equal(retried.callCount, 0);
  assert.equal(app.program.completeness.regionCount, 1);
  app.v6.dispose();
});

test('REG-SCAN-REUSE: retry discovery without rereading a healthy graph, invalidate on source change', async () => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
  const app = createHarnessApp();
  let reads = 0, discoveries = 0;
  app.symbols.functionStartsComplete = false;
  app.symbols.functionDiscovery = { attempted:true, complete:false, discoveryKey:'same-binary' };
  app.ensureFunctions = async () => { discoveries++; return app.symbols; };
  app.recoverRangeAppleMetadata = async () => {};
  app.backend.scanProgram = async regionId => {
    reads++;
    return { regionId, vmAddr:0x1000n, callFrom:new BigUint64Array(), callTo:new BigUint64Array(),
      refFrom:new BigUint64Array(), refTo:new BigUint64Array(), refKind:new Uint8Array(), callCount:0, refCount:0 };
  };
  installSharedAppArtifacts(app);
  const initial = await app.ensureProgram();
  assert.deepEqual(initial.completeness.reasons, ['function-discovery-incomplete']);
  const next = await investigationServiceFor(app).buildProgram();
  assert.equal(discoveries, 2);
  assert.equal(reads, 1);
  assert.equal(next.completeness.complete, false);
  app.backend.file = {};
  await app.ensureProgram();
  assert.equal(reads, 2);
  app.symbols.functionStartsComplete = true;
  const complete = await app.ensureProgram();
  assert.equal(reads, 3);
  assert.equal(complete.completeness.complete, true);
  app.v6.dispose();
});

for (const complete of [false, true]) {
  test(`REG-SCAN-ARCH: bind ${complete ? 'complete' : 'discovery-only'} graphs to the effective scan architecture`, async t => {
    const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.symbols.functionStartsComplete = complete;
    app.symbols.functionDiscovery = { attempted:true, complete, discoveryKey:'same-binary' };
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    let sliceArch = 'arm64';
    app.currentSlice = () => ({ capability:{ architecture:sliceArch } });
    const reads = [];
    app.backend.scanProgram = async (regionId, _, { architecture }) => {
      reads.push(architecture);
      return { regionId };
    };
    installSharedAppArtifacts(app);
    const arm = await app.ensureProgram();
    app.store.set({ architecture:null });
    assert.equal(await app.ensureProgram(), arm);
    sliceArch = 'x86_64';
    const x86 = await app.ensureProgram();
    assert.deepEqual(reads, ['arm64', 'x86_64']);
    assert.notEqual(x86, arm);
    assert.equal(await app.ensureProgram(), x86);
    assert.equal(reads.length, 2);
  });

  test(`REG-SCAN-ARCH: reject a stale ${complete ? 'complete' : 'discovery-only'} graph during the scan`, async t => {
    const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.symbols.functionStartsComplete = complete;
    app.symbols.functionDiscovery = { attempted:true, complete, discoveryKey:'same-binary' };
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    const reads = [];
    app.backend.scanProgram = async (regionId, _, { architecture }) => {
      reads.push(architecture);
      if (reads.length === 1) app.store.set({ architecture:'x86_64' });
      return { regionId };
    };
    installSharedAppArtifacts(app);
    await assert.rejects(app.ensureProgram(), { stale:true });
    assert.ok(!app.program);
    await app.ensureProgram();
    assert.deepEqual(reads, ['arm64', 'x86_64']);
  });
}

test('REG-INVESTIGATION-MODE: cold and manually warmed discovery both require WASM for automatic scans', async t => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  for (const warm of [false, true]) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.symbols.functionStartsComplete = false;
    app.symbols.functionDiscovery = null;
    const modes = [];
    const unavailable = Object.assign(new Error('discovery unavailable'), { code:'AUTO_WASM_REQUIRED' });
    app.backend.guessFunctions = async (_id, _limit, _progress, options) => {
      modes.push(options.autoWasm);
      if (options.autoWasm) throw unavailable;
      return { starts:[], complete:true };
    };
    let scans = 0;
    app.backend.scanProgram = async regionId => { scans++; return { regionId }; };
    installDemandDrivenAnalysis(app);
    if (warm) await app.ensureFunctions();
    const manual = app.symbols.functionDiscovery;
    const service = new InvestigationService(app);
    await assert.rejects(service.buildProgram({ autoWasm:true }), error => error === unavailable);
    assert.deepEqual(modes, warm ? [false, true] : [true]);
    assert.equal(scans, 0);
    assert.equal(await service.buildProgram({ autoWasm:true, cachedOnly:true }), null);
    if (warm) {
      assert.equal(app.symbols.functionDiscovery, manual);
      assert.equal((await app.ensureFunctions()).functionStartsComplete, true);
      assert.equal(manual.complete, true);
      assert.deepEqual(modes, [false, true]);
    }
  }
});

test('REG-INVESTIGATION-MODE: aborting an automatic retry preserves the completed manual discovery', async t => {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  app.backend.guessFunctions = async (_id, _limit, _progress, options) => {
    calls++;
    if (!options.autoWasm) return { starts:[], complete:true };
    started.resolve();
    return pending.promise;
  };
  installDemandDrivenAnalysis(app);
  await app.ensureFunctions();
  const manual = app.symbols.functionDiscovery;
  const retry = app.ensureFunctions(null, { autoWasm:true, signal:controller.signal });
  await started.promise;
  assert.equal(app.symbols.functionStartsComplete, true);
  assert.equal(app.symbols.functionDiscovery, manual);
  controller.abort();
  await assert.rejects(retry, { name:'AbortError' });
  pending.resolve({ starts:[0x1550n], complete:true });
  await waitTick(0);
  assert.equal((await app.ensureFunctions()).functionDiscovery, manual);
  assert.equal(manual.complete, true);
  assert.equal(app.symbols.functionCount, 4);
  assert.equal(calls, 2);
  app.backend.guessFunctions = async () => ({ starts:[], complete:false });
  await assert.rejects(app.ensureFunctions(null, { autoWasm:true }), { code:'FUNCTION_DISCOVERY_INCOMPLETE' });
  assert.equal(app.symbols.functionDiscovery, manual);
  assert.equal(app.symbols.functionStartsComplete, true);
  app.backend.guessFunctions = async () => ({ starts:[], complete:true });
  await app.ensureFunctions(null, { autoWasm:true });
  assert.equal(app.symbols.functionDiscovery.autoWasm, true);
  assert.equal(app.symbols.functionDiscovery.complete, true);
});

test('REG-DISCOVERY-REPLAY: count known starts once and still scan on a real cap', async t => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  for (const route of ['investigation', 'shared', 'app']) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.recoverRangeAppleMetadata = async () => {};
    const limits = [];
    let scans = 0;
    app.backend.guessFunctions = async (_id, limit, _progress, options) => {
      limits.push(limit);
      return options.autoWasm
        ? { starts:app.symbols.funcs, capped:true, complete:false, truncationReason:'function-start-cap-reached' }
        : { starts:[], complete:true };
    };
    app.backend.scanProgram = async regionId => { scans++; return { regionId }; };
    installDemandDrivenAnalysis(app);
    if (route === 'shared') installSharedAppArtifacts(app);
    await app.ensureFunctions();
    const manual = app.symbols.functionDiscovery;
    const program = route === 'investigation'
      ? await new InvestigationService(app).buildProgram({ autoWasm:true })
      : await app.ensureProgram({ autoWasm:true });
    assert.deepEqual(limits, [399996, 400000], route);
    assert.equal(scans, 1, route);
    assert.equal(program.completeness.complete, false, route);
    assert.ok(program.completeness.reasons.includes('function-discovery-incomplete'), route);
    assert.equal(app.symbols.functionDiscovery, manual, route);
    assert.equal(app.symbols.functionStartsComplete, true, route);
  }
});

test('REG-DISCOVERY-REPLAY: the first automatic pass replays the starts of the loader', async t => {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  // Four known starts, and a budget that leaves a share of two new ones.
  for (const [found, ok] of [[[0x1400n], true], [[0x1400n, 0x1500n, 0x1600n], false]]) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    Object.defineProperty(app.symbols, 'functionCount', { value:399998 });
    app.backend.guessFunctions = async (_id, limit) => {
      const all = [...app.symbols.funcs, ...found], capped = all.length > limit;
      return { starts:all.slice(0, limit), complete:!capped, capped, ...(capped ? { truncationReason:'function-start-cap-reached' } : null) };
    };
    installDemandDrivenAnalysis(app);
    await app.ensureFunctions(null, { autoWasm:true });
    // Three new starts exceed the share, so that list stays incomplete.
    assert.equal(app.symbols.functionDiscovery.complete, ok);
  }
});

test('REG-DISCOVERY-REPLAY: replay allowance cannot admit excess new starts', async t => {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  // Model a nearly full multi-section file with four known starts in this region.
  Object.defineProperty(app.symbols, 'functionCount', { value:399999 });
  const limits = [];
  app.backend.guessFunctions = async (_id, limit, _progress, options) => {
    limits.push(limit);
    return { starts:options.autoWasm ? [0x1000n, 0x1100n, 0x1400n, 0x1500n] : [], complete:true };
  };
  installDemandDrivenAnalysis(app);
  await app.ensureFunctions();
  await assert.rejects(app.ensureFunctions(null, { autoWasm:true }), {
    code:'FUNCTION_DISCOVERY_INCOMPLETE', reasons:['function-global-budget:text'],
  });
  assert.deepEqual(limits, [1, 5]);
  assert.deepEqual([...app.symbols.funcs], [0x1000n, 0x1100n, 0x1200n, 0x1300n, 0x1400n]);
});

test('REG-INVESTIGATION-MODE: manual discovery during a scan cannot certify an automatic index', async t => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  app.symbols.functionDiscovery = { complete:true, autoWasm:true };
  app.backend.scanProgram = async regionId => {
    app.symbols.functionDiscovery = { complete:true, autoWasm:false };
    return { regionId };
  };
  const service = new InvestigationService(app);
  await assert.rejects(service.buildProgram({ autoWasm:true }), { code:'AUTO_WASM_REQUIRED' });
  assert.equal(await service.buildProgram({ autoWasm:true, cachedOnly:true }), null);
});

test('REG-INVESTIGATION-MODE: a warm manual program cannot satisfy automatic indexing', async t => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  const modes = [];
  app.backend.scanProgram = async (regionId, _, options) => {
    modes.push(options.autoWasm === true);
    return { regionId, callCount:2, callFrom:BigUint64Array.of(8n, 4n), callTo:BigUint64Array.of(16n, 12n) };
  };
  const service = new InvestigationService(app);
  const saved = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = 'js';
    const manual = await service.buildProgram();
    assert.equal(manual.completeness.complete, true);
    await assert.rejects(service.buildProgram({autoWasm:true}), {code:'AUTO_WASM_REQUIRED'});
    assert.equal(await service.buildProgram({autoWasm:true, cachedOnly:true}), null);
    assert.equal(await service.buildProgram(), manual);
    assert.deepEqual(modes, [false, true]);
  } finally {
    if (saved === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = saved;
  }
  const automatic = await service.buildProgram({autoWasm:true});
  assert.deepEqual([...automatic.callTo], [12n, 16n]);
  assert.equal(await service.buildProgram({autoWasm:true, cachedOnly:true}), automatic);
  assert.equal(await service.buildProgram({autoWasm:true}), automatic);
  assert.deepEqual(modes, [false, true, true]);
});

test('REG-INVESTIGATION-MODE: automatic and manual scans in flight use separate worker requests', async t => {
  const { InvestigationService } = await import('../js/analysis/investigation-service.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  const service = new InvestigationService(app);
  const error = Object.assign(new Error('program scan unavailable'), {code:'AUTO_WASM_REQUIRED'});
  app.backend.scanProgram = async (regionId, _, options) => {
    if (options.autoWasm) throw error;
    return { regionId };
  };
  const manual = service.buildProgram();
  await assert.rejects(service.buildProgram({autoWasm:true}), e => e === error);
  assert.equal((await manual).completeness.complete, true);
});

test('REG-AUTO-METADATA: unavailable native metadata never publishes a provisional program', async () => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  for (const shared of [false, true]) {
    const app = createHarnessApp();
    app.symbols.functionStartsComplete = true;
    app.ensureFunctions = async () => app.symbols;
    app.backend.scanProgram = async regionId => ({ regionId });
    app.recoverRangeAppleMetadata = async options => {
      assert.equal(options.autoWasm,true);
      throw Object.assign(new Error('native metadata unavailable'),{ code:'AUTO_WASM_REQUIRED' });
    };
    if (shared) installSharedAppArtifacts(app);
    const previous = [app.program,app.programScan,app.programKey];
    await assert.rejects(app.ensureProgram({autoWasm:true}),{code:'AUTO_WASM_REQUIRED'});
    assert.deepEqual([app.program,app.programScan,app.programKey],previous);
    app.v6.dispose();
  }
});

test('REG-10194-GRAPH: a symbol refinement during automatic indexing retries only the stale projection', async () => {
  for (const persistent of [false, true]) {
    const app = createHarnessApp();
    app.ensureStrings = async () => [];
    let attempts = 0;
    app.ensureProgram = async options => {
      assert.equal(options.autoWasm, true);
      if (++attempts === 1 || persistent) throw Object.assign(new Error('stale shared program symbols'), {stale:true});
      return {callCount:17, refCount:2};
    };
    app.getBeginnerAutoGuide = () => ({ starterFunctions:[] });
    const finished = waitForIndexes(app.v6);
    app._startV6AutoAnalysis(1, 0);
    const { stages } = await finished;
    app.v6.dispose();
    assert.equal(stages.callgraph.status, persistent ? 'error' : 'done');
    assert.equal(attempts, persistent ? 4 : 2);
    if (!persistent) assert.equal(stages.callgraph.callCount, 17);
  }
});

test('REG-IMPORT-DURING-INDEX: bytes that change during indexing are read again, another file is not', async () => {
  for (const change of ['once', 'always', 'file']) {
    const app = createHarnessApp(), attempts = { strings:0, program:0 };
    const scan = (kind, value) => async () => {
      if (++attempts[kind] === 1 || change === 'always') {
        if (change === 'file') app.store.set({ sliceIndex:1 });
        throw Object.assign(new Error(`stale shared ${kind}`), { stale:true });
      }
      return value;
    };
    app.ensureStrings = scan('strings', Object.assign([{ text:'coin' }], { complete:true }));
    app.ensureProgram = scan('program', { callCount:17, refCount:2 });
    const providers = app._buildV6AutoProviders(1, 0);
    if (change === 'always') {
      await assert.rejects(providers.indexStrings(), /stale shared strings/);
      await assert.rejects(providers.indexCallGraph(), /stale shared program/);
      assert.deepEqual(attempts, { strings:4, program:4 });
    } else {
      const strings = await providers.indexStrings();
      if (change === 'file') {
        assert.equal(strings, null);
        assert.equal(attempts.strings, 1);
      } else {
        assert.equal(strings.count, 1);
        assert.equal((await providers.indexCallGraph()).callCount, 17);
        assert.deepEqual(attempts, { strings:2, program:2 });
      }
    }
    app.v6.dispose();
  }
});

test('REG-DISCOVERY-OWNER: staged graph retries discovery on the replacement index only for the same artifact', async t => {
  const { installDemandDrivenAnalysis } = await import('../js/analysis/demand-driven-runtime.js');
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  for (const change of ['symbols', 'slice', 'file', 'abort']) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.recoverRangeAppleMetadata = async () => {};
    const old = app.symbols, pending = Promise.withResolvers(), started = Promise.withResolvers();
    let discoveries = 0, scans = 0;
    app.backend.guessFunctions = async (_id, _limit, _progress, options) => {
      assert.equal(options.autoWasm, true);
      if (++discoveries > 1) return { starts:[0x1500n], complete:true };
      started.resolve();
      return pending.promise;
    };
    app.backend.scanProgram = async regionId => { scans++; return { regionId }; };
    installDemandDrivenAnalysis(app);
    installSharedAppArtifacts(app);
    const controller = new AbortController();
    const full = app._buildV6AutoProviders(1, 0).indexCallGraph({ signal:controller.signal });
    await started.promise;
    app.symbols = new SymbolIndex({ funcs:[0x1000n], regions:app.store.get('regions') });
    if (change === 'slice') app.store.set({ sliceIndex:1 });
    if (change === 'file') app.store.set({ file:{ name:'replacement' } });
    if (change === 'abort') controller.abort();
    pending.resolve({ starts:[0x1400n], complete:true });
    const result = change === 'file' ? await assert.rejects(full, /stale function discovery/) : await full;
    assert.equal(old.functionCount, 4);
    if (change === 'symbols') {
      assert.equal(discoveries, 2);
      assert.equal(scans, 1);
      assert.equal(result.functionCount, 2);
      assert.equal(app.program.symbols, app.symbols);
      assert.deepEqual(Array.from(app.symbols.funcs), [0x1000n, 0x1500n]);
    } else {
      assert.equal(discoveries, 1);
      assert.equal(scans, 0);
      if (change !== 'file') assert.equal(result, null);
      assert.ok(!app.program);
    }
  }
});

test('REG-SCAN-ORDER: both automatic program producers check calls and references in WASM', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { getWasmCallCount } = await import('../js/core/wasm-telemetry.js');
  for (const shared of [false, true]) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.symbols.functionStartsComplete = true;
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    app.backend.scanProgram = async regionId => ({
      regionId, callCount:2, refCount:2,
      callFrom:BigUint64Array.of(8n,4n), callTo:BigUint64Array.of(16n,12n),
      refFrom:BigUint64Array.of(4n,8n), refTo:BigUint64Array.of(12n,16n), refKind:new Uint8Array(2),
    });
    if (shared) installSharedAppArtifacts(app);
    const before = getWasmCallCount('auto_xref');
    const sorts = getWasmCallCount('auto_structure.28');
    const program = await app.ensureProgram({autoWasm:true});
    assert.ok(getWasmCallCount('auto_structure.28') > sorts);
    assert.ok(getWasmCallCount('auto_xref') >= before + 2);
    assert.deepEqual([...program.callTo],[12n,16n]);
  }
});

test('REG-10218: restored manual and legacy graphs need a WASM scan before automatic reuse', async t => {
  const { captureAppAnalysisState, applyAppAnalysisState } = await import('../js/cache/analysis-resume.js');
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  for (const shared of [false, true]) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    app.symbols.functionStartsComplete = true;
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    app.persistAnalysisSession = async () => {};
    const modes = [];
    app.backend.scanProgram = async (regionId, _, options) => {
      modes.push(options.autoWasm === true);
      return { regionId, callCount:2, callFrom:BigUint64Array.of(8n,4n), callTo:BigUint64Array.of(16n,12n) };
    };
    if (shared) installSharedAppArtifacts(app);
    const checkpoint = () => structuredClone(captureAppAnalysisState(app, ['programScan', 'programKey']));
    const providers = app._buildV6AutoProviders(1, 0);
    await app.ensureProgram();
    assert.ok(applyAppAnalysisState(app, checkpoint()));
    await providers.indexCallGraph();
    assert.deepEqual(modes, [false, true]);
    const automatic = checkpoint();
    assert.ok(applyAppAnalysisState(app, automatic));
    await providers.indexCallGraph();
    assert.deepEqual(modes, [false, true]);
    assert.equal(app.program.__hexAutoWasm, true);
    if (!shared) {
      app.program = null;
      const rebound = await app.ensureProgram();
      assert.equal(await app.ensureProgram({autoWasm:true}), rebound);
      const legacy = checkpoint();
      delete legacy.programScan.__hexAutoWasm;
      assert.ok(applyAppAnalysisState(app, legacy));
      await app.ensureProgram({autoWasm:true});
      assert.deepEqual(modes, [false, true, true]);
    }
  }
});

test('REG-10218: a completed delta must not mask a restored legacy graph on reopen', async t => {
  const { captureAppAnalysisState, applyAppAnalysisState } = await import('../js/cache/analysis-resume.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  app.ensureFunctions = async () => app.symbols;
  app.recoverRangeAppleMetadata = async () => {};
  const modes = [];
  app.backend.scanProgram = async (regionId, _, options) => {
    modes.push(options.autoWasm === true);
    return { regionId, callCount:1, callFrom:BigUint64Array.of(4n), callTo:BigUint64Array.of(12n) };
  };
  await app.ensureProgram();
  const legacy = structuredClone(captureAppAnalysisState(app, ['programScan', 'programKey']));
  delete legacy.programScan.__hexAutoWasm;
  assert.ok(applyAppAnalysisState(app, legacy));
  const stagedAutoAnalysis = normalizeStagedAutoAnalysis({
    version:2, stages:{
      names:{completed:true}, strings:{completed:true},
      callgraph:{completed:true, autoWasm:true, callCount:42}, goals:{completed:true, count:1},
    },
    goalCandidatesSummary:[{vaHex:'0x1000', name:'stale', score:90}],
  });
  app.deltaSession.load = async () => ({ delta:{}, resume:{stagedAutoAnalysis} });
  app._deltaReadyEpoch = -1;
  assert.ok(await app.restoreDeltaSession(1, 0));
  assert.deepEqual(app.stagedGoalCandidates, []);
  assert.equal(app.getAutoAnalysisState().staged.stages.callgraph.restoredFromCache, false);
  app.getBeginnerAutoGuide = () => ({ starterFunctions:[] });
  const finished = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  const { stages } = await finished;
  assert.deepEqual(modes, [false, true]);
  assert.equal(stages.names.restoredFromCache, true);
  assert.equal(stages.strings.restoredFromCache, true);
  assert.equal(stages.callgraph.callCount, 1);
  assert.equal(stages.goals.status, 'done');
  assert.equal(stages.goals.restoredFromCache, false);
  assert.deepEqual(app.stagedGoalCandidates, []);
  assert.equal(stagedAutoAnalysis.stages.callgraph.completed, true);
});

test('REG-INDEX-RETRY: keep a completed live string stage when the restored delta only had names', async t => {
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  const saved = normalizeStagedAutoAnalysis({ version:2, stages:{ names:{ completed:true, recovered:1, total:4 } } });
  app.lastDeltaRestore = { record:{ resume:{ stagedAutoAnalysis:saved } } };
  let strings = 0, graphs = 0;
  app.ensureStrings = async () => { strings++; return [{ text:'alpha' }]; };
  app.ensureProgram = async () => {
    if (++graphs === 1) throw new Error('graph unavailable');
    return { __hexAutoWasm:true, callCount:3, refCount:0 };
  };
  app.getBeginnerAutoGuide = () => ({ starterFunctions:[] });
  const first = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  assert.equal((await first).stages.callgraph.status, 'error');
  app.retryIndexing();
  const done = await waitForIndexes(app.v6);
  assert.equal(done.status, 'done');
  assert.equal(graphs, 2);
  assert.equal(strings, 1);
  assert.equal(done.stages.strings.restoredFromCache, true);
  assert.equal(done.stages.strings.count, 1);
  assert.equal(saved.stages.strings.completed, false);
});

test('REG-10218: a summary without a program needs proof of an automatic scan', async t => {
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  const cache = {
    version:2, stages:{
      names:{completed:true}, strings:{completed:true},
      callgraph:{completed:true, callCount:42}, goals:{completed:true, count:1},
    },
    goalCandidatesSummary:[{vaHex:'0x1000', name:'stale', score:90}],
  };
  app.deltaSession.load = async () => ({ delta:{}, resume:{stagedAutoAnalysis:cache} });
  app._deltaReadyEpoch = -1;
  assert.equal(app.program ?? null, null);
  assert.ok(await app.restoreDeltaSession(1, 0));
  assert.deepEqual(app.stagedGoalCandidates, []);
  const scans = [];
  app.ensureProgram = async options => {
    scans.push(options.autoWasm);
    return { __hexAutoWasm:true, callCount:3, refCount:0 };
  };
  app.getBeginnerAutoGuide = () => ({ starterFunctions:[] });
  const finished = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  const { stages } = await finished;
  assert.deepEqual(scans, [true]);
  assert.equal(stages.names.restoredFromCache, true);
  assert.equal(stages.strings.restoredFromCache, true);
  assert.equal(stages.callgraph.callCount, 3);
  assert.equal(stages.goals.restoredFromCache, false);
  const fresh = normalizeStagedAutoAnalysis(app.v6.exportStagedAutoAnalysisCache());
  assert.equal(fresh.stages.callgraph.autoWasm, true);
  app.lastDeltaRestore = null;
  const exported = app._buildV6AutoProviders(1, 0).cachedStagedAnalysis;
  assert.equal(exported.stages.callgraph.completed, true);
  assert.equal(exported.stages.goals.completed, true);
  assert.equal(cache.stages.callgraph.callCount, 42);
});

test('REG-10218: importing an old delta preserves verified live goals on save and reopen', async t => {
  const sha256 = 'a'.repeat(64);
  const app = createHarnessApp({ sha256 });
  app.notes = new NoteStore('import-summary', [], { memoryOnly:true });
  app._undoStack = [];
  app._redoStack = [];
  t.after(() => app.v6.dispose());
  app.ensureStrings = async () => [];
  app.ensureProgram = async () => ({ __hexAutoWasm:true, callCount:3, refCount:0 });
  app.getBeginnerAutoGuide = () => ({ starterFunctions:[{ vaHex:'0x1000', name:'live', score:90 }] });
  const finished = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  await finished;
  const legacy = JSON.parse(app.exportDeltaJson().json);
  const cache = legacy.resume.stagedAutoAnalysis;
  assert.equal(cache.stages.callgraph.autoWasm, true);
  delete cache.stages.callgraph.autoWasm;
  cache.stages.callgraph.callCount = 42;
  cache.goalCandidatesSummary[0].name = 'stale';
  assert.ok((await app.importDeltaJson(JSON.stringify(legacy))).ok);
  assert.deepEqual(app.stagedGoalCandidates.map(c => c.name), ['live']);
  const reopened = createHarnessApp({ sha256, deltaStore:app.deltaSession });
  t.after(() => reopened.v6.dispose());
  reopened._deltaReadyEpoch = -1;
  assert.ok(await reopened.restoreDeltaSession(1, 0));
  const restored = reopened.v6.exportStagedAutoAnalysisCache();
  assert.equal(restored.stages.callgraph.callCount, 3);
  assert.equal(restored.stages.goals.count, 1);
  assert.deepEqual(restored.goalCandidatesSummary.map(c => c.name), ['live']);
  assert.deepEqual(reopened.stagedGoalCandidates.map(c => c.name), ['live']);
});

test('REG-RESUME-MODE: automatic graphs rescan unmarked sessions but preserve a known source on rebuild', async t => {
  const { applyAppAnalysisState, captureAppAnalysisState } = await import('../js/cache/analysis-resume.js');
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const { mergeProgramScans, ProgramIndex } = await import('../js/program.js');
  const inherited = mergeProgramScans([], Object.create({ autoWasm:true }));
  assert.equal(Object.hasOwn(inherited, '__hexAutoWasm'), false);
  const manualOrder = mergeProgramScans([], { autoWasm:true });
  assert.equal(new ProgramIndex(manualOrder).__hexAutoWasm, false);
  for (const route of ['app', 'staged', 'shared']) {
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    const scans = [];
    app.symbols.functionStartsComplete = true;
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    app.backend.scanProgram = async (regionId, observer, options) => {
      scans.push(options.autoWasm === true);
      return { regionId, callCount:1, callFrom:BigUint64Array.of(0x1004n), callTo:BigUint64Array.of(0x1200n) };
    };
    await app.ensureProgram();
    const session = structuredClone(captureAppAnalysisState(app, ['programScan','programKey']));
    assert.equal(applyAppAnalysisState(app,session), true);
    assert.notEqual(app.program.__hexAutoWasm, true);
    if (route === 'shared') installSharedAppArtifacts(app);
    if (route === 'app') await app.ensureProgram({autoWasm:true});
    else await app._buildV6AutoProviders(1,0).indexCallGraph();
    assert.deepEqual(scans,[false,true],route);
    assert.equal(app.program.__hexAutoWasm,true,route);
    if (route === 'app') {
      app.symbols.addFunctions([0x1600n]);
      await app.ensureProgram();
      assert.equal(app.program.__hexAutoWasm,true,'the rescanned graph is still automatic');
      await app.ensureProgram({autoWasm:true});
      assert.deepEqual(scans,[false,true]);
    }
  }
});

for (const withSummary of [true, false]) {
  test(`REG-10218: manual index invalidates prior completions on import ${withSummary ? 'with' : 'without'} a summary`, async t => {
    const app = createHarnessApp({ sha256:'b'.repeat(64) });
    t.after(() => app.v6.dispose());
    app.notes = new NoteStore('manual-import', [], { memoryOnly:true });
    app._undoStack = [];
    app._redoStack = [];
    const record = JSON.parse(app.exportDeltaJson().json);
    record.resume.stagedAutoAnalysis = {
      version:2, stages:{
        names:{completed:true}, strings:{completed:true},
        callgraph:{completed:true, autoWasm:true, callCount:42}, goals:{completed:true, count:1},
      },
      goalCandidatesSummary:[{vaHex:'0x1000', name:'previous', score:90}],
    };
    const json = JSON.stringify(record);
    assert.ok((await app.importDeltaJson(json)).ok);
    assert.equal(app.stagedGoalCandidates.length, 1);
    app.symbols.functionStartsComplete = true;
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    app.backend.scanProgram = async regionId => ({ regionId, callCount:0 });
    await app.ensureProgram();
    assert.equal(app.program.__hexAutoWasm, false);
    if (!withSummary) delete record.resume.stagedAutoAnalysis;
    assert.ok((await app.importDeltaJson(JSON.stringify(record))).ok);
    assert.deepEqual(app.stagedGoalCandidates, []);
    const saved = await app.deltaSession.load(app._currentDeltaKey());
    const cache = saved.resume.stagedAutoAnalysis;
    assert.equal(cache.stages.callgraph.completed, false);
    assert.equal(cache.stages.goals.completed, false);
    assert.equal(cache.stages.goals.count, 0);
    assert.equal(app.getAutoAnalysisState().staged.status, 'idle');
    assert.deepEqual(cache.goalCandidatesSummary, []);
    assert.equal(cache.stages.names.completed, true);
    assert.equal(cache.stages.strings.completed, true);
  });
}

test('REG-10218: importing a legacy summary after goal failure keeps the verified graph', async t => {
  const app = createHarnessApp({ sha256:'c'.repeat(64) });
  t.after(() => app.v6.dispose());
  app.notes = new NoteStore('failed-goals-import', [], { memoryOnly:true });
  app._undoStack = [];
  app._redoStack = [];
  app.ensureStrings = async () => [];
  app.program = { __hexAutoWasm:true, callCount:3, refCount:0 };
  app.getBeginnerAutoGuide = () => { throw new Error('ranking failed'); };
  const finished = waitForIndexes(app.v6);
  app._startV6AutoAnalysis(1, 0);
  const { stages } = await finished;
  assert.equal(stages.callgraph.status, 'done');
  assert.equal(stages.goals.status, 'error');
  const legacy = JSON.parse(app.exportDeltaJson().json);
  delete legacy.resume.stagedAutoAnalysis.stages.callgraph.autoWasm;
  legacy.resume.stagedAutoAnalysis.stages.callgraph.callCount = 42;
  assert.ok((await app.importDeltaJson(JSON.stringify(legacy))).ok);
  const saved = await app.deltaSession.load(app._currentDeltaKey());
  const cache = saved.resume.stagedAutoAnalysis;
  assert.equal(cache.stages.callgraph.completed, true);
  assert.equal(cache.stages.callgraph.callCount, 3);
  assert.equal(cache.stages.goals.completed, false);
});

test('REG-RESULTS-COMPLETENESS: indexStrings drains partial cache via completeScan, merge limits match 8M scanners, and Stage 3 syncs names + triggers background overview', async t => {
  const { PROGRAM_MERGE_LIMITS } = await import('../js/program.js');
  const { STRING_SCAN_BUDGET } = await import('../js/string-budget.js');
  assert.equal(PROGRAM_MERGE_LIMITS.calls, 8_000_000);
  assert.equal(PROGRAM_MERGE_LIMITS.refs, 8_000_000);
  assert.ok(STRING_SCAN_BUDGET.resultLimit >= 250_000);
  assert.ok(STRING_SCAN_BUDGET.estimatedHeapBytes >= 48 * 1024 * 1024);

  const app = createHarnessApp({ sha256: 'd'.repeat(64) });
  t.after(() => app.v6.dispose());
  // Seed a partial stringIndex from a prior single batch; indexStrings must re-run with completeScan:true.
  const partialStrings = Object.assign([{ addr: 0x2000n, text: 'hello' }], { complete: false, truncated: true });
  Object.defineProperty(partialStrings, '__hexAutoWasm', { value: true, configurable: true });
  app.stringIndex = partialStrings;
  const ensureStringsCalls = [];
  app.ensureStrings = async (opts) => {
    ensureStringsCalls.push(opts);
    const full = Object.assign([{ addr: 0x2000n, text: 'hello' }, { addr: 0x2010n, text: 'world' }], { complete: true, truncated: false });
    Object.defineProperty(full, '__hexAutoWasm', { value: true, configurable: true });
    app.stringIndex = full;
    return full;
  };
  // Track objc-metadata provenance and late name recovery during callgraph stage.
  const names = new Map([[0x1000n, '-[App start]']]);
  const provenance = new Map([['4096', { source: 'objc-metadata' }]]);
  app.symbols = {
    funcs: [0x1000n, 0x1040n],
    functionCount: 2,
    nameAt: (va) => names.get(va) ?? null,
    nameProvenance: provenance,
  };
  app.ensureProgram = async () => {
    names.set(0x1040n, '-[App finish]');
    provenance.set(String(0x1040n), { source: 'objc-metadata' });
    const prog = { callCount: 5, refCount: 3, completeness: { complete: true }, statsComplete: true };
    Object.defineProperty(prog, '__hexAutoWasm', { value: true, configurable: true });
    app.program = prog;
    return prog;
  };
  app.getBeginnerAutoGuide = () => ({
    starterFunctions: [{ vaHex: '0x1000', name: '-[App start]', score: 10, reasons: ['entry'] }],
  });

  // Verify _countRecoveredNamesSummary counts objc-metadata.
  const beforeSummary = app._countRecoveredNamesSummary();
  assert.equal(beforeSummary.named, 1);
  assert.equal(beforeSummary.objcCount, 1);

  const providers = app._buildV6AutoProviders(1, 0);
  let overviewCalls = 0;
  let observedOverviewRunning = false;
  providers.runAutoOverview = async () => {
    overviewCalls += 1;
    observedOverviewRunning = app.v6.getAutoAnalysisState().staged.overviewRunning === true;
    return { ready: true };
  };

  const finished = waitForIndexes(app.v6);
  app.v6.onBinaryReady(app._currentDeltaFingerprint(), providers);
  const finalStaged = await finished;

  assert.equal(ensureStringsCalls.length, 1);
  assert.equal(ensureStringsCalls[0]?.completeScan, true);
  assert.equal(finalStaged.stages.strings.partial, false);
  assert.equal(finalStaged.stages.strings.count, 2);
  assert.equal(finalStaged.stages.callgraph.partial, false);
  assert.equal(finalStaged.stages.names.completed, 2);
  assert.equal(finalStaged.recoveredNamesSummary.named, 2);
  assert.equal(finalStaged.recoveredNamesSummary.objc, 2);
  assert.equal(overviewCalls, 1);
  assert.equal(observedOverviewRunning, true);
  assert.equal(finalStaged.overviewRunning, false);

  assert.equal(finalStaged.overviewFailed, false);

  // REG-OVERVIEW-FAILURE: a failed overview keeps every index and is
  // visible. A rerun clears it, and a stop by the user is no failure.
  const rerun = async run => {
    const retry = app._buildV6AutoProviders(1, 0);
    retry.runAutoOverview = run;
    retry.cachedStagedAnalysis = null;
    app.v6.onBinaryReady(app._currentDeltaFingerprint(), retry);
    return waitForIndexes(app.v6);
  };
  const failed = await rerun(async () => { throw Object.assign(new Error('auto_merge_calls'), { code: 'AUTO_WASM_REQUIRED' }); });
  assert.equal(failed.overviewFailed, true);
  assert.equal(failed.overviewFailure, 'AUTO_WASM_REQUIRED');
  assert.equal(failed.overviewRunning, false);
  assert.equal(failed.status, 'done');
  assert.equal(failed.recoveredNamesSummary.named, 2);
  assert.equal((await rerun(async () => ({ ready: true }))).overviewFailed, false);
  // onBinaryReady schedules an unref'ed idle timer. Keep Node alive until
  // each overview callback runs, and fail if that callback never arrives.
  async function waitForOverview(promise) {
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('auto-overview timeout')), 5000);
      });
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  for (const userStop of [false, true]) {
    const stopped = Promise.withResolvers();
    const stop = app._buildV6AutoProviders(1, 0);
    stop.cachedStagedAnalysis = null;
    stop.runAutoOverview = async ({ signal }) => {
      const { staged } = app.v6.getAutoAnalysisState();
      if (userStop) app.v6.cancelStagedAutoAnalysis();
      else app.v6.cancelAutoAnalysis({ resetState: false });
      setImmediate(() => stopped.resolve([signal.aborted, staged, app.v6.getAutoAnalysisState().staged]));
      signal.throwIfAborted();
    };
    app.v6.onBinaryReady(app._currentDeltaFingerprint(), stop);
    const [aborted, before, after] = await waitForOverview(stopped.promise);
    assert.equal(aborted, true);
    assert.deepEqual([before.overviewFailed, after.overviewFailed], [false, false]);
    assert.deepEqual([before.overviewRunning, after.overviewRunning], [true, false]);
    if (userStop) assert.equal(after.status, 'aborted');
  }

  // A late result from a cancelled generation must not clear a newer report's running state.
  const oldEntered = Promise.withResolvers(), oldFinish = Promise.withResolvers();
  const oldJob = app._buildV6AutoProviders(1, 0);
  oldJob.cachedStagedAnalysis = null;
  oldJob.runAutoOverview = ({ signal }) => {
    oldEntered.resolve(signal);
    return oldFinish.promise;
  };
  app.v6.onBinaryReady(app._currentDeltaFingerprint(), oldJob);
  const oldSignal = await waitForOverview(oldEntered.promise);
  const nextEntered = Promise.withResolvers(), nextFinish = Promise.withResolvers();
  const nextJob = app._buildV6AutoProviders(1, 0);
  nextJob.cachedStagedAnalysis = null;
  nextJob.runAutoOverview = () => { nextEntered.resolve(); return nextFinish.promise; };
  app.v6.onBinaryReady(app._currentDeltaFingerprint(), nextJob);
  await waitForOverview(nextEntered.promise);
  assert.equal(oldSignal.aborted, true);
  oldFinish.resolve({ ready: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.v6.getAutoAnalysisState().staged.overviewRunning, true);
  assert.equal(app.v6.getAutoAnalysisState().staged.overviewFailed, false);
  const finishedNext = waitForIndexes(app.v6);
  nextFinish.resolve({ ready: true });
  assert.equal((await finishedNext).overviewRunning, false);

  // Sample sessions must keep overview manual (sampleOpen === true).
  app.sampleOpen = true;
  app.autoReport = null;
  const sampleProviders = app._buildV6AutoProviders(1, 0);
  assert.equal(await sampleProviders.runAutoOverview({}), null);
});

test('REG-RESULTS-COMPLETENESS: indexStrings drains multi-window canContinue via continueStrings and recoverNames propagates AUTO_WASM_REQUIRED', async t => {
  const app = createHarnessApp({ sha256: 'e'.repeat(64) });
  t.after(() => app.v6.dispose());
  app.store.set({ regions: [{ id: 'r1', vmAddr: 0x1000n, size: 0x1000n, read: true, exec: true }] });

  // Multi-window string continuation: ensureStrings stops with canContinue=true after first 64 MiB window,
  // continueStrings finishes the remaining window.
  let continueCalls = 0;
  app.ensureStrings = async () => {
    const first = Object.assign([{ addr: 0x2000n, text: 'a' }], {
      complete: false,
      canContinue: true,
      truncated: false,
      scannedBytes: 8 * 1024 * 1024,
      scannedRegions: 1,
      cursor: { regionIndex: 0, byteOffset: 8 * 1024 * 1024, acceptedInRegion: 1 },
    });
    Object.defineProperty(first, '__hexAutoWasm', { value: true, configurable: true });
    return first;
  };
  app.continueStrings = async () => {
    continueCalls += 1;
    const second = Object.assign([{ addr: 0x2000n, text: 'a' }, { addr: 0x3000n, text: 'b' }], {
      complete: true,
      canContinue: false,
      truncated: false,
      scannedBytes: 16 * 1024 * 1024,
      scannedRegions: 2,
      cursor: { regionIndex: 2, byteOffset: 0, acceptedInRegion: 0 },
    });
    Object.defineProperty(second, '__hexAutoWasm', { value: true, configurable: true });
    return second;
  };
  const providers = app._buildV6AutoProviders(1, 0);
  const strRes = await providers.indexStrings({});
  assert.equal(continueCalls, 1);
  assert.equal(strRes.count, 2);
  assert.equal(strRes.partial, false);

  // AUTO_WASM_REQUIRED from recoverRangeAppleMetadata must propagate to fail the names stage.
  app.ensureObjcIndex = async () => {};
  app.ensureSwift = async () => {};
  app.recoverRangeAppleMetadata = async () => {
    throw Object.assign(new Error('WASM required'), { code: 'AUTO_WASM_REQUIRED' });
  };
  await assert.rejects(
    () => providers.recoverNames({}),
    (err) => err?.code === 'AUTO_WASM_REQUIRED',
  );

  // Without a live scanProgram backend, runAutoOverview returns null cleanly;
  // with a live backend and file it proceeds even when app.program is null (restored summary only).
  app.program = null;
  app.autoReport = null;
  app.sampleOpen = false;
  assert.equal(await providers.runAutoOverview({}), null);

  app.backend.file = new Blob([new Uint8Array(64)]);
  const programStop = Object.assign(new Error('fixture stopped at the program scan'), { code: 'AUTO_WASM_REQUIRED' });
  let scannedProgram = 0;
  app.ensureFunctions = async () => app.symbols;
  app.backend.valueShapes = async () => null;
  app.backend.strings = async () => [];
  app.backend.scanProgram = async (regionId, _progress, options) => {
    assert.equal(regionId, 'r1');
    assert.equal(options?.autoWasm, true);
    scannedProgram++;
    throw programStop;
  };
  await assert.rejects(() => providers.runAutoOverview({}), (err) => err === programStop);
  assert.equal(scannedProgram, 1);
});

test('background Results overview never overwrites a manual report that completed during its wait', async () => {
  const { investigationServiceFor } = await import('../js/analysis/investigation-service.js');
  let currentSlice = 0;
  const fileInfo = { name: 'authored.bin' };
  const fake = {
    backend: { gen: 1, file: { size: 64 }, scanProgram() {} },
    store: { get: (k) => ({ fileInfo, sliceIndex: currentSlice, regions: [{ size: 64n }] })[k] },
    symbols: { gen: 1 },
  };
  let writes = 0;
  fake.persistAnalysisSession = () => { writes++; };
  const service = investigationServiceFor(fake);
  const background = { report: { kind: 'background' }, context: { region: { id: 'text' } }, snapshotId: 'background' };
  const manual = { report: { kind: 'manual' }, snapshotId: 'manual' };
  for (const replaced of ['manual', 'slice', 'no-change']) {
    currentSlice = 0;
    fake.autoReport = null;
    let enter, complete;
    const entered = new Promise(resolve => { enter = resolve; });
    service.overview = () => new Promise(resolve => { complete = resolve; enter(); });
    const pending = App.prototype._buildV6AutoProviders.call(fake, 1, 0).runAutoOverview({});
    await entered;
    if (replaced === 'manual') fake.autoReport = manual;
    if (replaced === 'slice') currentSlice = 1;
    complete(background);
    const actual = await pending;
    if (replaced === 'no-change') {
      assert.equal(actual?.ready, true);
      assert.strictEqual(fake.autoReport?.report, background.report);
      assert.equal(writes, 1);
    } else {
      assert.equal(actual, null);
      assert.strictEqual(fake.autoReport, replaced === 'manual' ? manual : null);
      assert.equal(writes, 0);
    }
  }
});

test('REG-AUTO-FOREGROUND: name recovery and string windows yield to a selected function', async t => {
  const app = createHarnessApp({ sha256: 'd'.repeat(64) });
  t.after(() => app.v6.dispose());
  const providers = app._buildV6AutoProviders(1, 0);
  const calls = [];
  let release, selected;
  const select = () => {
    selected = interactiveQuery(app, {}, () => new Promise(resolve => { release = resolve; }));
  };
  app.ensureObjcIndex = async () => { calls.push('objc'); select(); };
  app.ensureSwift = async () => { calls.push('swift'); };
  app.recoverRangeAppleMetadata = async () => { calls.push('metadata'); };
  const names = providers.recoverNames({});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['objc']);
  release();
  await Promise.all([selected, names]);
  assert.deepEqual(calls, ['objc', 'swift', 'metadata']);

  app.ensureStrings = async options => {
    calls.push('scan:' + options.priority);
    select();
    return Object.assign([], { complete:false, canContinue:true });
  };
  app.continueStrings = async options => {
    calls.push('continue:' + options.priority);
    return Object.assign([], { complete:true });
  };
  const strings = providers.indexStrings({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.at(-1), 'scan:background');
  release();
  await Promise.all([selected, strings]);
  assert.equal(calls.at(-1), 'continue:background');

  select();
  const controller = new AbortController();
  const cancelled = providers.indexStrings({ signal:controller.signal });
  controller.abort();
  assert.equal(await cancelled, null);
  release();
  await selected;
  assert.equal(calls.length, 5);
});

test('REG-LIVE-ARTIFACT: a replaced partial graph and index invalidate live completions and retry the failed read', async t => {
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  const cache = normalizeStagedAutoAnalysis({ version:2, stages:{
    names:{completed:true}, strings:{completed:true, count:17},
    callgraph:{completed:true, autoWasm:true, callCount:99}, goals:{completed:true, count:1},
  }, goalCandidatesSummary:[{vaHex:'0x1000', name:'old', score:80}] });
  app.v6Workbench.exportStagedAutoAnalysisCache = () => cache;
  app.stringIndex = Object.assign([], { __hexAutoWasm:true, complete:false, canContinue:true });
  app.program = { __hexAutoWasm:true, callCount:4, completeness:{
    complete:false, regionCount:1, expectedRegionCount:2, reasons:['text2:program-scan-failed'] } };
  let attempts = 0;
  app.ensureProgram = async options => {
    assert.equal(options.autoWasm, true);
    attempts++;
    return app.program = { __hexAutoWasm:true, callCount:8, completeness:{complete:true} };
  };
  const providers = app._buildV6AutoProviders(1, 0);
  const live = providers.cachedStagedAnalysis;
  for (const stage of ['callgraph','strings','goals']) assert.equal(live.stages[stage].completed, false, stage);
  assert.deepEqual(live.goalCandidatesSummary, []);
  assert.equal((await providers.indexCallGraph()).callCount, 8);
  assert.equal(attempts, 1);
  assert.equal((await providers.indexCallGraph()).callCount, 8);
  assert.equal(attempts, 1);
  assert.equal(cache.stages.callgraph.callCount, 99);
  app.stringIndex = Object.assign([], { __hexAutoWasm:false, complete:true });
  const replaced = app._buildV6AutoProviders(1, 0).cachedStagedAnalysis;
  assert.equal(replaced.stages.callgraph.completed, false, '8 calls cannot validate 99');
  assert.equal(replaced.stages.strings.completed, false);
  app.program.callCount = 99;
  app.program.__hexEpoch = 1;
  app.program.__hexArtifact = app.backend.binaryId + '|slice:0|arch:x86_64';
  assert.equal(app._buildV6AutoProviders(1, 0).cachedStagedAnalysis.stages.callgraph.completed, false);
  app.program.__hexArtifact = app.backend.binaryId + '|slice:0|arch:arm64';
  const verified = app._buildV6AutoProviders(1, 0).cachedStagedAnalysis;
  assert.equal(verified.stages.callgraph.completed, true);
  assert.equal(verified.stages.goals.completed, false, 'the manual string index still invalidates goals');
});

test('REG-LIVE-ARTIFACT: the installed producer retries one failed region after publishing the other', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  const [text] = app.store.get('regions');
  app.store.set({regions:[text, {...text, id:'other', vmAddr:0x6000n}]});
  app.symbols.functionStartsComplete = true;
  app.recoverRangeAppleMetadata = async () => {};
  let reads = 0;
  app.backend.scanProgram = async regionId => {
    if (regionId === 'other' && ++reads === 1) throw new Error('retry this read');
    return {regionId, callCount:0, refCount:0};
  };
  installSharedAppArtifacts(app);
  const run = () => app._buildV6AutoProviders(1, 0).indexCallGraph();
  assert.equal((await run()).partial, true);
  assert.equal(app.program.completeness.regionCount, 1);
  assert.ok(app.program.completeness.reasons.includes('other:program-scan-failed'));
  await run();
  assert.equal(reads, 2);
  assert.equal(app.program.completeness.regionCount, 2);
});

test('REG-GOAL-INPUTS / REG-STAGE-SOURCE: a patch version change invalidates live stages and both producer shortcuts', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  app.ensureFunctions = async () => app.symbols;
  app.recoverRangeAppleMetadata = async () => {};
  let graphs = 0, strings = 0;
  app.patches.version = 0;
  app.backend.scanProgram = async regionId => { graphs++; return {regionId, callCount:0, refCount:0}; };
  app.backend.strings = async ({maxBytes}) => ({
    complete:true, scannedBytes:maxBytes, results:[{addr:0x1000n, text:'read-' + ++strings}],
  });
  installSharedAppArtifacts(app);
  const providers = () => app._buildV6AutoProviders(1,0);
  const live = providers();
  assert.equal((await live.indexStrings()).partial, false);
  assert.equal((await live.indexCallGraph()).partial, false);
  const cache = normalizeStagedAutoAnalysis({version:2, stages:{
    names:{completed:true}, strings:{completed:true, count:1},
    callgraph:{completed:true, autoWasm:true, callCount:0, refCount:0}, goals:{completed:true, count:1},
  }, goalCandidatesSummary:[{vaHex:'0x1000',name:'old',score:90}]});
  app.v6Workbench.exportStagedAutoAnalysisCache = () => cache;
  assert.deepEqual([strings,graphs], [1,1]);
  assert.equal(providers().cachedStagedAnalysis.stages.goals.completed, true);
  app.patches.version++;
  const next = providers().cachedStagedAnalysis;
  for (const stage of ['strings','callgraph','goals']) assert.equal(next.stages[stage].completed, false, stage);
  assert.deepEqual(next.goalCandidatesSummary, []);
  await live.indexCallGraph();
  await live.indexStrings();
  assert.deepEqual([strings,graphs], [2,2]);
  assert.equal(app.stringIndex[0].text, 'read-2');
  assert.equal(providers().cachedStagedAnalysis.stages.goals.completed, false);
  assert.deepEqual(providers().cachedStagedAnalysis.goalCandidatesSummary, []);
  app.getBeginnerAutoGuide = () => ({starterFunctions:[{vaHex:'0x1000',name:'new',score:90}]});
  const ranked = await live.rankGoalCandidates();
  cache.goalCandidatesSummary = ranked.candidates;
  assert.equal(providers().cachedStagedAnalysis.stages.goals.completed, true);
  await live.indexCallGraph();
  await live.indexStrings();
  assert.deepEqual([strings,graphs], [2,2]);
});

test('REG-SOURCE-LEAF: producer and stage checks share a tracker without app properties', async () => {
  const shared = await import('../js/analysis/shared-app-artifacts.js');
  const program = await import('../js/program.js');
  const app = {patches:{version:0}};
  assert.equal(shared.artifactSourceGeneration(app), 1);
  assert.equal(Object.hasOwn(app,'artifactSourceGeneration'), false);
  assert.equal(shared.artifactSourceGeneration,program.artifactSourceGeneration);
  app.patches.version++;
  assert.equal(program.artifactSourceGeneration(app),2);
});

for (const preload of [false,true]) test('REG-SEALED-SOURCE: patch after sealed ' + (preload ? 'preload' : 'scan'), async t => {
  const {installSharedAppArtifacts} = await import('../js/analysis/shared-app-artifacts.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  app.ensureFunctions = async () => app.symbols;
  app.recoverRangeAppleMetadata = async () => {};
  let graphs = 0, strings = 0;
  app.patches.version = 0;
  app.backend.scanProgram = async regionId => { graphs++; return {regionId,callCount:0,refCount:0}; };
  app.backend.strings = async ({maxBytes}) => ({
    complete:true, scannedBytes:maxBytes, results:[{addr:0x1000n,text:'read-' + ++strings}],
  });
  Object.assign(app,{programBusy:null,programBusyEpoch:-1,stringsBusy:null,stringsBusyEpoch:-1,programKey:null,
    programScan:null,program:preload ? {__hexAutoWasm:true,callCount:0,refCount:0} : null,
    stringIndex:preload ? Object.assign([{text:'preloaded'}],{__hexAutoWasm:true}) : null});
  installSharedAppArtifacts(app);
  Object.seal(app);
  const providers = () => app._buildV6AutoProviders(1,0);
  const live = providers();
  await live.indexStrings();
  await live.indexCallGraph();
  const count = preload ? 0 : 1;
  assert.deepEqual([strings,graphs],[count,count]);
  app.v6Workbench.exportStagedAutoAnalysisCache = () => normalizeStagedAutoAnalysis({version:2,stages:{
    names:{completed:true}, strings:{completed:true,count:1},
    callgraph:{completed:true,autoWasm:true,callCount:0,refCount:0},goals:{completed:true,count:1},
  },goalCandidatesSummary:[{vaHex:'0x1000',name:'old',score:90}]});
  assert.equal(providers().cachedStagedAnalysis.stages.goals.completed,true);
  app.patches.version++;
  const next = providers().cachedStagedAnalysis;
  for (const stage of ['strings','callgraph','goals']) assert.equal(next.stages[stage].completed,false,stage);
  await live.indexCallGraph();
  await live.indexStrings();
  assert.deepEqual([strings,graphs],[count+1,count+1]);
});

async function patchStageFixture(t) {
  const {PatchSet} = await import('../js/patch.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.patches = new PatchSet();
  app.stringIndex = Object.assign([{text:'old'}],{__hexAutoWasm:true});
  app.program = {__hexAutoWasm:true,callCount:0,refCount:0};
  const cache = normalizeStagedAutoAnalysis({version:2,stages:{
    names:{completed:true}, strings:{completed:true,count:1},callgraph:{completed:true,autoWasm:true,callCount:0,refCount:0},
    goals:{completed:true,count:1}},goalCandidatesSummary:[{vaHex:'0x1000',name:'old',score:90}]});
  cache.analysisIdentity = 'test-version';
  app.v6Workbench.exportStagedAutoAnalysisCache = () => cache;
  return {app,cache};
}

test('REG-PATCH-PRELOAD: a real patch before the first stage lookup invalidates preloaded indexes', async t => {
  const {app} = await patchStageFixture(t);
  const reads = [];
  app.ensureStrings = async () => { reads.push('strings'); return [{text:'fresh'}]; };
  app.ensureProgram = async () => { reads.push('graph'); return {__hexAutoWasm:true,callCount:0,refCount:0}; };
  Object.freeze(app);
  app.patches.add(4n,[0],[1]);
  const live = app._buildV6AutoProviders(1,0);
  await live.indexStrings();
  await live.indexCallGraph();
  assert.deepEqual(reads,['strings','graph']);
  for (const stage of ['strings','callgraph','goals']) assert.equal(live.cachedStagedAnalysis.stages[stage].completed,false,stage);
  assert.deepEqual(live.cachedStagedAnalysis.goalCandidatesSummary,[]);
});

test('REG-PATCH-RESTORE: empty patches preserve verified stages, changed bytes invalidate the checkpoint', async t => {
  for (const changed of [false,true]) {
    const {app,cache} = await patchStageFixture(t);
    app._deltaReadyEpoch = -1;
    app._analysisRestore = {epoch:1,sliceIndex:0,restored:true};
    app.analysisResume = {analysisIdentity:cache.analysisIdentity};
    const patches = changed ? [{offset:4n,before:[0],after:[1]}] : [];
    app.deltaSession = {load:async () => ({delta:{patches},resume:{stagedAutoAnalysis:cache}})};
    const restored = await app.restoreDeltaSession(1,0);
    assert.ok(restored);
    assert.equal(app.patches.size,Number(changed));
    const live = app._buildV6AutoProviders(1,0).cachedStagedAnalysis;
    for (const stage of ['strings','callgraph','goals']) {
      assert.equal(live.stages[stage].completed,!changed,stage);
      assert.equal(restored.record.resume.stagedAutoAnalysis.stages[stage].completed,!changed,stage);
    }
  }
});

test('REG-RESTORE-ALIASES: real restored graphs survive identical aliases and matching patch bytes only', async t => {
  const {applyAppAnalysisState,captureAppAnalysisState} = await import('../js/cache/analysis-resume.js');
  const {ProgramIndex,artifactSourceGeneration} = await import('../js/program.js');
  for (const mode of ['empty','matching','changed-byte','changed-name']) {
    const {app,cache} = await patchStageFixture(t);
    const patched = mode === 'matching' || mode === 'changed-byte';
    if (patched) app.patches.add(4n,[0],[1]);
    if (mode === 'matching') app.notes.setName(4096n,'original',{save:false});
    app.symbols.functionStartsComplete = true;
    app.symbols.functionDiscovery = {complete:true};
    app.programScan = {__hexAutoWasm:true,regions:app.store.get('regions'),callCount:0,refCount:0,
      completeness:{complete:true,reasons:[]}};
    app.program = new ProgramIndex(app.programScan,app.symbols,app.codeRegion());
    for (const index of [app.program,app.stringIndex]) {
      Object.defineProperty(index,'__hexSourceGeneration',{value:artifactSourceGeneration(app),configurable:true});
    }
    const checkpoint = structuredClone(captureAppAnalysisState(app,['symbols','strings','programScan']));
    app.patches.clear();
    assert.equal(applyAppAnalysisState(app,checkpoint),true);
    assert.ok(app.program instanceof ProgramIndex);
    assert.equal(app.program.gen,app.symbols.gen);
    assert.equal(app.program.completeness.complete,true);
    const graph = app.program;
    app._deltaReadyEpoch = -1;
    app._analysisRestore = {epoch:1,sliceIndex:0,restored:true};
    app.analysisResume = {analysisIdentity:cache.analysisIdentity};
    const patches = patched ? [{offset:4n,before:[0],after:[mode === 'matching' ? 1 : 2]}] : [];
    const names = mode === 'changed-name' ? {'4096':'different'} : Object.fromEntries(app.notes.names);
    app.deltaSession = {load:async () => ({delta:{patches,names},resume:{stagedAutoAnalysis:cache}})};
    const restored = await app.restoreDeltaSession(1,0);
    assert.ok(restored);
    assert.equal(app.program,graph);
    assert.equal(app.symbols.gen === graph.gen,mode !== 'changed-name',mode);
    const live = app._buildV6AutoProviders(1,0).cachedStagedAnalysis;
    const same = mode === 'matching' || mode === 'empty';
    for (const summary of [live,restored.record.resume.stagedAutoAnalysis]) {
      assert.equal(summary.stages.strings.completed,mode !== 'changed-byte',mode);
      assert.equal(summary.stages.callgraph.completed,same,mode);
      assert.equal(summary.stages.goals.completed,same,mode);
    }
  }
});

for (const kind of ['strings', 'callgraph']) test('REG-STAGE-PARTIAL-RETRY: a transient short ' + kind + ' response is retried on the next analysis', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  app.ensureFunctions = async () => app.symbols;
  app.recoverRangeAppleMetadata = async () => {};
  let reads = 0;
  app.backend.strings = async ({maxBytes}) => ++reads === 1
    ? { results:[], status:'partial', scannedBytes:32, reasons:['short-source'] }
    : { results:[], complete:true, scannedBytes:maxBytes };
  app.backend.scanProgram = async regionId => ++reads === 1
    ? {regionId, callCount:0, refCount:0, truncated:true, reasons:['short-source']}
    : {regionId, callCount:0, refCount:0};
  installSharedAppArtifacts(app);
  const run = () => {
    const providers = app._buildV6AutoProviders(1, 0);
    return kind === 'strings' ? providers.indexStrings() : providers.indexCallGraph();
  };
  assert.equal((await run()).partial, true);
  assert.equal(reads, 1);
  if (kind === 'strings') assert.ok(app.stringIndex.reasons.includes('short-source'));
  else assert.ok(app.program.completeness.reasons.some(reason => reason.endsWith(':short-source')));
  const retried = await run();
  assert.equal(reads, 2);
  assert.equal(retried.partial, false);
  assert.equal((await run()).partial, false);
  assert.equal(reads, 2, 'reuse the successful replacement');
});

test('REG-STAGE-PARTIAL-RETRY: local retention and edge limits remain reusable', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = true;
  app.ensureFunctions = async () => app.symbols;
  app.recoverRangeAppleMetadata = async () => {};
  let graphs = 0, strings = 0;
  app.backend.scanProgram = async regionId => {
    graphs++;
    return {regionId, callCount:0, refCount:0, truncated:true, callsCapped:true};
  };
  app.backend.strings = async () => { strings++; throw new Error('unexpected rescan'); };
  installSharedAppArtifacts(app);
  app.stringIndex = Object.assign([], {__hexAutoWasm:true, complete:false, canContinue:false,
    truncated:true, truncationReason:'heap-budget'});
  for (let i = 0; i < 2; i++) {
    const providers = app._buildV6AutoProviders(1, 0);
    assert.equal((await providers.indexCallGraph()).partial,true);
    assert.equal((await providers.indexStrings()).partial,true);
  }
  assert.equal(graphs,1);
  assert.equal(strings,0);
});

// REG-GRAPH-RETRY-LIMITS: eight ARM64 sections just over 64 MiB exhaust
// kind statistics. A failed second section must still be read next time,
// including when the first section exhausted its own call-edge allowance.
for (const [limit, fault] of [
  ['kind-stat-budget', null],
  ['call-edge-memory-budget', 'failed'],
  ['call-edge-memory-budget', null],
  [null, 'failed'],
  ['reference-memory-budget', 'cancelled'],
  ['program-index-memory-budget', 'short-source'],
]) {
  test(`REG-GRAPH-RETRY-LIMITS: ${limit ?? 'uncapped'} with ${fault ?? 'no read failure'}`, async t => {
    const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
    const app = createHarnessApp();
    t.after(() => app.v6.dispose());
    const [text] = app.store.get('regions');
    const size = 8n * 1024n * 1024n + 4n;
    const regions = Array.from({length:8}, (_, i) => ({
      ...text, id:'text' + i, size, vmAddr:text.vmAddr + BigInt(i) * size,
    }));
    app.store.set({ regions, currentRegion:regions[0] });
    app.symbols.functionStartsComplete = true;
    app.ensureFunctions = async () => app.symbols;
    app.recoverRangeAppleMetadata = async () => {};
    const reads = [];
    app.backend.scanProgram = async regionId => {
      reads.push(regionId);
      if (reads.length === 2 && fault === 'failed') throw new Error('one-shot worker failure');
      if (reads.length === 2 && fault === 'cancelled') return { cancelled:true };
      const reasons = regionId === 'text0' && limit ? [limit] : [];
      if (reads.length === 1 && fault === 'short-source') reasons.push(fault);
      return {
        regionId, callCount:0, refCount:0, complete:!reasons.length, truncated:!!reasons.length,
        callsCapped:reasons.includes('call-edge-memory-budget'),
        refsCapped:reasons.includes('reference-memory-budget'),
        budgetCapped:reasons.includes('program-index-memory-budget'),
        completeness:{ complete:!reasons.length, reasons },
      };
    };
    installSharedAppArtifacts(app);
    const run = () => app._buildV6AutoProviders(1, 0).indexCallGraph();
    const ids = regions.map(r => r.id);
    assert.equal((await run()).partial, true);
    assert.deepEqual(reads, ids);
    const first = app.program;
    assert.equal(first.completeness.regionCount, fault === 'failed' || fault === 'cancelled' ? 7 : 8);
    if (limit) assert.ok(first.completeness.reasons.includes('text0:' + limit));
    if (fault) assert.ok(first.completeness.reasons.includes(fault === 'short-source'
      ? 'text0:short-source' : 'text1:program-scan-' + fault));
    assert.equal((await run()).partial, !!limit);
    const expected = fault ? [...ids, ...ids] : ids;
    assert.deepEqual(reads, expected);
    assert.equal(first === app.program, !fault);
    assert.equal(app.program.completeness.regionCount, 8);
    assert.deepEqual(app.program.completeness.reasons, limit ? ['text0:' + limit] : []);
    const recovered = app.program;
    assert.equal((await run()).partial, !!limit);
    assert.equal(await app.ensureProgram({autoWasm:true}), recovered);
    assert.deepEqual(reads, expected, 'both caches retain the graph after recovery');
  });
}

test('REG-GRAPH-RETRY-LIMITS: confirming starts invalidates stale discovery even with a kind budget', async t => {
  const { installSharedAppArtifacts } = await import('../js/analysis/shared-app-artifacts.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  app.symbols.functionStartsComplete = false;
  app.symbols.functionDiscovery = { complete:false };
  app.ensureFunctions = async () => app.symbols;
  app.recoverRangeAppleMetadata = async () => {};
  let scans = 0;
  app.backend.scanProgram = async regionId => {
    scans++;
    return { regionId, truncated:true, truncationReason:'kind-stat-budget' };
  };
  installSharedAppArtifacts(app);
  const run = () => app._buildV6AutoProviders(1, 0).indexCallGraph();
  assert.equal((await run()).partial, true);
  assert.ok(app.program.completeness.reasons.includes('function-discovery-incomplete'));
  const gen = app.symbols.gen;
  app.symbols.functionStartsComplete = true;
  app.symbols.functionDiscovery = { complete:true };
  assert.equal(app.symbols.gen, gen);
  assert.equal((await run()).partial, true);
  assert.deepEqual(app.program.completeness.reasons, ['text:kind-stat-budget']);
  const refreshed = app.program;
  assert.equal((await run()).partial, true);
  assert.equal(app.program, refreshed);
  assert.equal(scans, 2);
});

test('REG-QUESTION-GUIDE: starter suggestions wait for the active question and respect aborts', async t => {
  const { questionGateFor } = await import('../js/analysis/producer-wait.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  let reads = 0;
  app.symbols.functionList = () => { reads++; return []; };
  app.getBeginnerAutoGuide = () => ({ starterFunctions:[] });
  const provider = app._buildV6AutoProviders(1, 0);
  const controller = new AbortController();
  let pending;
  await questionGateFor(app).run(async () => {
    pending = provider.rankGoalCandidates();
    const stopped = provider.rankGoalCandidates({ signal:controller.signal });
    assert.equal(reads, 0);
    controller.abort();
    assert.equal(await stopped, null);
    assert.equal(reads, 0);
  });
  assert.equal((await pending).count, 0);
  assert.equal(reads, 1);
});

test('REG-QUESTION-GRAPH: the staged graph cannot restart discovery while a question publishes symbols', async t => {
  const { questionGateFor } = await import('../js/analysis/producer-wait.js');
  const app = createHarnessApp();
  t.after(() => app.v6.dispose());
  let requests = 0, pending;
  app.ensureProgram = async () => {
    requests++;
    return { __hexAutoWasm:true, callCount:3, refCount:0 };
  };
  const provider = app._buildV6AutoProviders(1, 0);
  await questionGateFor(app).run(async () => {
    pending = provider.indexCallGraph();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests, 0);
  });
  assert.equal((await pending).callCount, 3);
  assert.equal(requests, 1);
});
