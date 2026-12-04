import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { V6Workbench } from '../js/ui/v6-workbench-bridge.js';
import { markMission, missionSteps, missionFunction } from '../js/ui/mission.js';
import { setSyncAddress, syncAddressFor } from '../js/ui/view-sync.js';
import { createExportInteropController } from '../js/ui/export-interop.js';
import { createManualRecoveryPopoverController } from '../js/ui/manual-recovery-popover.js';
import { cfgGraph } from '../js/graphview-base.js';
import { setLang, lang as getLang } from '../js/i18n.js';

// N2-1: V6Workbench open* controller API contract alignment
test('N2-1: V6Workbench open* methods pass expected controller contracts', () => {
  const names = new Map([[0x1000n, 'hero_damage']]);
  const wb = new V6Workbench({
    notes: { names, structs: [{ name: 'Hero', size: 16, fields: [] }] },
  });

  // 1) openExportInteropModal passes { format, model, deltaState } so preview is non-empty
  wb.openExportInteropModal({ format: 'c-header' });
  const expSnap = wb.exportInteropController.getState();
  assert.equal(expSnap.open, true);
  assert.match(expSnap.previewText, /hero_damage/);
  wb.closeActivePopover();

  // 2) openManualRecoveryPopover passes string tab name
  wb.openManualRecoveryPopover({ tab: 'abi', va: '0x1000' });
  const recSnap = wb.manualRecoveryController.getState();
  assert.equal(recSnap.open, true);
  assert.equal(recSnap.activeTab, 'abi');
  wb.closeActivePopover();

  // 3) openSlicePanel passes rootTarget object (not anchorVa)
  wb.openSlicePanel({ va: '0x2000', funcName: 'hero_damage', direction: 'forward' });
  const sliceSnap = wb.slicePanelController.getState();
  assert.equal(sliceSnap.open, true);
  assert.equal(sliceSnap.direction, 'forward');
  assert.ok(sliceSnap.rootTarget, 'rootTarget must be populated');
  assert.equal(sliceSnap.rootTarget.va, '0x2000');
  assert.equal(sliceSnap.rootTarget.funcName, 'hero_damage');
  wb.closeActivePopover();

  // 4a) openTypeEditPopover with kind='function' uses a valid function signature with name
  wb.openTypeEditPopover({ kind: 'function', va: '0x1000', name: 'hero_damage' });
  const fnTypeSnap = wb.typeEditController.getState();
  assert.equal(fnTypeSnap.open, true);
  assert.equal(fnTypeSnap.validation.valid, true, `expected valid function signature, got: ${fnTypeSnap.validation.errors.join(', ')}`);
  wb.closeActivePopover();

  // 4b) openTypeEditPopover with non-function kind uses simple type default (ADJUST constraint)
  wb.openTypeEditPopover({ kind: 'variable', va: '0x1000', name: 'hp' });
  const varTypeSnap = wb.typeEditController.getState();
  assert.equal(varTypeSnap.open, true);
  assert.equal(varTypeSnap.draftText, 'int64_t');
  assert.equal(varTypeSnap.validation.valid, true, `expected valid variable type, got: ${varTypeSnap.validation.errors.join(', ')}`);
  wb.dispose();
});

// N2-2: Quickstart landingHost cleanup across hardened routes and product-base destroy
test('N2-2: hardened routes and product-base clean up .ui-quickstart-host and sync nav', () => {
  const productBase = fs.readFileSync('js/ui/product-base.js', 'utf8');
  const hardened = fs.readFileSync('js/ui/product-hardened.js', 'utf8');
  const evidenceHardened = fs.readFileSync('js/ui/product-evidence-hardened.js', 'utf8');
  const product = fs.readFileSync('js/ui/product.js', 'utf8');

  // product-base.js must not directly replaceChildren on landingHost outside clearLandingHost
  const directReplaces = (productBase.match(/landingHost\.replaceChildren\(\);/g) || []).length;
  assert.equal(directReplaces, 1, 'only clearLandingHost() should call landingHost.replaceChildren()');
  assert.match(productBase, /clearLandingHost\(\);\s*landingHost\.remove\(\);/);

  // hardened shells must clean up .ui-quickstart-host
  assert.match(hardened, /\.ui-quickstart-host[\s\S]*?_cleanupMission/);
  assert.match(evidenceHardened, /\.ui-quickstart-host[\s\S]*?_cleanupMission/);
  assert.match(evidenceHardened, /syncRouteNavigation\(app, router, route, meta\)/);
  assert.match(product, /\.ui-quickstart-host[\s\S]*?_cleanupMission/);
  assert.match(product, /updateScreenTitle\(view\.root\)/);
  assert.match(product, /syncRouteNavigation\(app, router, route, routeContext\)/);
});

// N2-3: openFile / selectSlice projectReady generation guard
test('N2-3: app.js projectReady guards activeProject assignment by epoch and sliceIndex', () => {
  const appSrc = fs.readFileSync('js/app.js', 'utf8');
  assert.match(
    appSrc,
    /attachNotes\(file,info,sliceIndex,openEpoch\)\s*\.then\(\(notes\)=>\{\s*if\(!notes \|\| openEpoch !== this\.backend\.gen \|\| this\.store\.get\('sliceIndex'\) !== sliceIndex\) return null;/,
  );
  assert.match(
    appSrc,
    /attachNotes\(file,info,index,epoch\)\s*\.then\(\(notes\)=>\{\s*if\(!notes \|\| epoch !== this\.backend\.gen \|\| this\.store\.get\('sliceIndex'\) !== index\) return null;/,
  );
});

// N2-4: mission.js and view-sync.js isolate state across slice/generation switches
test('N2-4: mission and view-sync reset when sliceIndex or backend.gen changes', () => {
  const state = new Map([
    ['fileInfo', { name: 'FatApp', size: 4096, format: 'Mach-O' }],
    ['sliceIndex', 0],
    ['architecture', 'arm64'],
  ]);
  const app = {
    backend: { gen: 1 },
    store: { get: (k) => state.get(k) },
  };

  markMission(app, 'open-function', 0x100004000n);
  markMission(app, 'read-pseudo');
  setSyncAddress(app, 0x100004000n, 0x100004010n);

  assert.equal(missionFunction(app), 0x100004000n);
  assert.equal(missionSteps(app).find((s) => s.id === 'pseudo')?.done, true);
  assert.equal(syncAddressFor(app, 0x100004000n), 0x100004010n);

  // Switch Fat Mach-O slice without changing fileInfo
  state.set('sliceIndex', 1);
  state.set('architecture', 'x86_64');
  app.backend.gen = 2;

  assert.equal(missionFunction(app), null);
  assert.equal(missionSteps(app).find((s) => s.id === 'pseudo')?.done, false);
  assert.equal(syncAddressFor(app, 0x100004000n), null);
});

// N2-5: css/ux.css imports mobile.css after ai/*.css
test('N2-5: css/ux.css imports mobile.css after ai/panel.css and ai/message.css', () => {
  const uxCss = fs.readFileSync('css/ux.css', 'utf8');
  const mobileIdx = uxCss.indexOf('./mobile.css');
  const panelIdx = uxCss.indexOf('./ai/panel.css');
  const messageIdx = uxCss.indexOf('./ai/message.css');
  assert.ok(mobileIdx > panelIdx && mobileIdx > messageIdx, 'mobile.css must be imported after ai/*.css');
});

// N2-6: renderExplorer aliases legacy /explorer/types scope to classes
test('N2-6: product-base.js renderExplorer maps /explorer/types to classes scope', () => {
  const productBase = fs.readFileSync('js/ui/product-base.js', 'utf8');
  assert.match(productBase, /route\.params\.scope === 'types' \? 'classes' : route\.params\.scope/);
});

// N2-7: export-interop controller does not throw when preview exceeds size cap
test('N2-7: exportInteropController catches size-cap errors in open() and setFormat()', () => {
  const ctrl = createExportInteropController();
  const hugeBlob = 'x'.repeat(600 * 1024); // exceeds 512 KiB hexdb-delta-v2 cap
  const snap = ctrl.open({
    format: 'hexdb-delta-v2',
    model: { functions: [] },
    deltaState: { displayHints: { big: hugeBlob } },
  });
  assert.equal(snap.open, true);
  assert.match(snap.previewText, /Export preview failed/);

  // Switching format back and forth also stays safe
  const snap2 = ctrl.setFormat('c-header');
  assert.equal(snap2.format, 'c-header');
  const snap3 = ctrl.setFormat('hexdb-delta-v2');
  assert.match(snap3.previewText, /Export preview failed/);
});

// N2-8: cfgGraph omits onTap when block address is null
test('N2-8: graphview-base cfgGraph does not attach onTap for addressless blocks', () => {
  const model = {
    basicBlocks: [{ index: 0, startRow: 0, endRow: 0, rows: [0], isLoopHeader: false, succs: [] }],
    instructions: [], // missing row 0 -> addr === null
    backEdges: [],
  };
  let called = false;
  const g = cfgGraph(model, { onNode: () => { called = true; } });
  assert.equal(g.nodes.length, 1);
  assert.equal(g.nodes[0].addr, null);
  assert.equal(g.nodes[0].onTap, null);
  assert.equal(called, false);
});

// N2-9: manual-recovery-popover loadState clears undo/redo stacks
test('N2-9: manualRecoveryController loadState clears undoStack and redoStack', () => {
  const ctrl = createManualRecoveryPopoverController();
  assert.equal(ctrl.addOrUpdateManualSegment({ startVa: '0x1000', byteLen: 16, kind: 1 }).ok, true);
  assert.equal(ctrl.getState().canUndo, true);

  ctrl.loadState({
    manualSegments: [{ startVa: '0x3000', byteLen: 32, kind: 1 }],
  });
  assert.equal(ctrl.getState().canUndo, false);
  assert.equal(ctrl.getState().canRedo, false);
  assert.equal(ctrl.getState().manualSegments.length, 1);
  assert.equal(ctrl.getState().manualSegments[0].startVa, '0x3000');
});

test('N2-9: manual segment ranges use byteLen and retain half-open bounds on restore and update', () => {
  const ctrl = createManualRecoveryPopoverController();
  const start = 0xffff000010000000n;
  const code = (va, byteLen) => ({ startVa: va, byteLen, kind: 1 });
  const legacy = { startVa: start, size: 16, kind: 1 };
  const before = ctrl.loadState({ manualSegments: [legacy] });
  assert.equal(before.manualSegments.length, 1);
  assert.equal(before.manualSegments[0].byteLen, 16);

  // A restored segment has the same rejection behavior as a newly added one.
  for (const entry of [code(start - 4n, 8), code(start + 4n, 4)]) {
    const res = ctrl.addOrUpdateManualSegment(entry);
    assert.equal(res.ok, false);
    assert.match(res.errors[0], /overlaps an existing segment/);
    assert.equal(ctrl.getState().revision, before.revision);
    assert.equal(ctrl.getState().canUndo, false);
    assert.deepEqual(ctrl.getState().manualSegments, before.manualSegments);
  }

  const canonical = { ...code(start + 16n, 4), size: 12 };
  const adjacent = ctrl.addOrUpdateManualSegment(canonical);
  assert.equal(adjacent.ok, true);
  assert.equal(adjacent.entry.byteLen, 4, 'explicit byteLen wins over legacy size');
  assert.equal(ctrl.addOrUpdateManualSegment(code(start + 20n, 4)).ok, true);
  assert.equal(ctrl.addOrUpdateManualSegment(code(start + 24n, 6)).ok, false, 'ARM64 CODE alignment still applies');
  const beforeUpdate = ctrl.getState();
  const expanded = ctrl.addOrUpdateManualSegment(code(start, 20));
  assert.equal(expanded.ok, false);
  assert.match(expanded.errors[0], /overlaps an existing segment/);
  assert.equal(ctrl.getState().revision, beforeUpdate.revision);
  assert.deepEqual(ctrl.getState().manualSegments, beforeUpdate.manualSegments);

  const updated = ctrl.addOrUpdateManualSegment(code(start, 12));
  assert.equal(updated.ok, true);
  assert.equal(ctrl.getState().manualSegments[0].byteLen, 12);
  assert.equal(ctrl.undo().ok, true);
  assert.equal(ctrl.getState().manualSegments[0].byteLen, 16);
  assert.equal(ctrl.redo().ok, true);
  assert.equal(ctrl.getState().manualSegments[0].byteLen, 12);
});

// N2-10: async panel stale-generation guards and showCallGraph dispose
test('N2-10: panels-base and investigation check isCurrent on catch and dispose call graph', () => {
  const panelsBase = fs.readFileSync('js/panels-base.js', 'utf8');
  const investigation = fs.readFileSync('js/ui/panels/investigation.js', 'utf8');

  assert.match(panelsBase, /function showXrefsLegacy[\s\S]*?if \(!isCurrent\(\) \|\| err\?\.name === 'AbortError'/);
  assert.match(panelsBase, /function showFieldLegacy[\s\S]*?if \(!isCurrent\(\) \|\| err\?\.name === 'AbortError'/);
  assert.match(panelsBase, /export function showDataTables[\s\S]*?if \(!isSchemaCurrent\(\) \|\| err\?\.name === 'AbortError'/);
  assert.match(panelsBase, /export function showCallGraph[\s\S]*?graphWrap\?\.dispose\?\.\(\)/);
  assert.match(panelsBase, /export function showCallGraph[\s\S]*?if \(!isCurrent\(\) \|\| err\?\.name === 'AbortError'/);
  assert.equal((investigation.match(/!isCurrentBinary\(\)/g) || []).length >= 2, true);
});

// N2-11: decompiler-provenance resets tokNav on Clean View re-render
test('N2-11: decompiler-provenance renderActiveLines resets tokNav and tokCount', () => {
  const src = fs.readFileSync('js/ui/decompiler-provenance.js', 'utf8');
  assert.match(
    src,
    /tokenHighlight\?\.destroy\?\.\(\);\s*tokenHighlight = null;\s*tokNav\.hidden = true;\s*tokCount\.textContent = '';\s*tokCount\.title = '';/,
  );
});

// N2-12 & N2-13: English UI localization in investigation, provenance sheet, globals, navigation
test('N2-12 & N2-13: English UI uses goalLabel and pick() instead of hardcoded Japanese', () => {
  const prev = getLang();
  try {
    setLang('en');
    const inv = fs.readFileSync('js/ui/panels/investigation.js', 'utf8');
    const provSheet = fs.readFileSync('js/ui/decompiler-provenance-sheet.js', 'utf8');
    const globals = fs.readFileSync('js/ui/tools/globals.js', 'utf8');
    const nav = fs.readFileSync('js/ui/panels/navigation.js', 'utf8');

    assert.match(inv, /item\?\.goal \? goalLabel\(item\.goal\) : pick\('解析結果', 'Finding'\)/);
    assert.match(provSheet, /import \{ pick \} from '\.\.\/i18n\.js';/);
    assert.match(provSheet, /text:\(jaText, enText\) => pick\(jaText, enText \?\? jaText\)/);
    assert.match(globals, /import \{ pick \} from '\.\.\/\.\.\/i18n\.js';/);
    assert.match(globals, /Reference counts are complete\./);
    assert.match(nav, /items · \$\{completeness\}/);
    assert.match(nav, /No references confirmed yet \(analysis state:/);
  } finally {
    setLang(prev);
  }
});
