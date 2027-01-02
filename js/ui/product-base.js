import { navigationKey } from './navigation-keys.js';
import { createBookmarkFoldersBar } from './bookmark-folders.js';
import { noFileActions, openFilePicker } from './no-file-actions.js';
import { X86_64_DECOMPILE_MAX_BYTES, engineRequired } from '../core/hex-engine-bridge.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { regionContainingAddress, fileBackedRegionForAddress, regionHasFileBackedBytesAt } from '../binary/region-lookup.js';
import { interactiveQuery, programAutoWasm, programPublication } from '../analysis/interactive-priority.js';
import { ProductRouter, createChildTaskScope } from './router.js';
import { isUnmappedFileRegion, unmappedStringFileOffset } from '../analysis/query/product-surface.js';
import {
  ROUTES, PRIMARY_NAV, EXPLORER_SCOPES, FUNCTION_TABS, functionTabPath, createActionRegistry,
  primaryNavOwner,
} from './registry.js';
import {
  h, uiButton, bindIndexSearch, plainTextInput, screen, card, emptyState, loadingState, errorState, evidenceBadge,
  tabs, loadingLabel, noteButton, tabPanel, updateScreenTitle, sectionTitle, listRow, VirtualList, scrollStrip, reasonText, statusNotice, statusCodeDetails, tabRail, placeWorkspaceTabs, focusRouteHostSoon, wrapRouteView, visibleStringText, attachTouchLongPress } from './primitives.js';
import { icon as uiIcon } from './icons.js';
import { observedRangeBytesDiffer } from './diff-evidence.js';
import { indexRowHeight, indexHeightBeforeSearch } from './dense-rows.js';
import { indexColumns, functionWindow, bindIndexColumns, indexRow, addressRow, refsButton } from './index-columns.js';
import { readIndexView, applyIndexDensity, scopeColumns, INDEX_VIEW_EVENT } from './index-view.js';
import { filterSegments, indexViewButton, indexFoot, indexPager } from './index-controls.js';
import { rowGroup, actionRow } from './setting-rows.js';
import { renderSecondaryRoute } from './secondary.js';
import * as formatMod from '../format.js';
import { pick, t, isJa as i18nIsJa, lang as i18nLang } from '../i18n.js';
import { formatProjectError } from '../project/errors.js';
import { createScreenRestore } from './screen-restore.js';
import { MAX_BOOKMARK_NOTE_UNITS } from '../cache/delta-session.js';
import { menu, copyText, toast, closeTopSheet, closeAllSheets, openSheetTag, closeMenu, Sheet, el, button, alertDialog } from '../ui.js';
import {
  currentFunctionAddr, showTools, showRename, showComment, showDebugger, showGlobals, showPatches, prettyName,
  quickPatchAt,
} from '../tools.js';
import { findGlobals, importInventory } from '../linkage.js';
import { patchVirtualAddress } from '../patch.js';
import { inlinePatchAddress } from './inline-patch-entry.js';
import { findCxxClasses, demangleSwiftObjcBridgeName, isMangled, readableName } from '../rtti.js';
import { GOAL_BUTTON_LABELS } from '../goals.js';
import { compileGoal } from '../goalc.js';
import { arm64DisplayOptions, decompile, decompiledText } from '../decompile.js';
import { formatCleanViewLines } from '../decompiler/clean-view.js';
import { compactPseudoC } from './pseudocode-compact.js';
import { idaStyleLines } from '../decompiler/ida-style.js';
import { debugLayoutsWasm } from '../decompiler/ida-batch-wasm.js';
import { cStringLiteral } from '../decompiler/string-literals.js';
import { globalSlotLabels, loadDisplayDataForApp, loadSlotCommentsForApp, nameDataSlots } from '../decompiler/data-slots.js';
import { explainDecompiledLine } from '../decompiler/line-notes.js';
import { cfgGraph, cfgInstructionText, callGraph, renderGraph, graphLegend } from '../graphview.js';
import { MAX_CHARS, MAX_LINES, textUnits } from '../graph-routing.js';
import { classifyFunction, discoverSubsystems } from '../recognition/classifier.js';
import { traceAppFunction, runtimeEvidenceForApp } from '../runtime/app-runtime.js';
import {
  COMMANDS, classifyOmnibox, intentLabel,
} from '../ai/interaction/omnibox.js';
import {
  buildOmniboxCandidatesSync, buildOmniboxCandidates, dispatchOmniboxItem,
  decimalSearchIsDefault,
} from './omnibox-dispatch.js';
import { buildGoalCandidateSummary, findGoalHighlightLines } from './function-analysis-presentation.js';
import { invalidateScopedAnalysis } from '../analysis/query/scoped-host.js';
import { LRU } from '../lru.js';
import { invalidateAnalysisCacheAt, clearAnalysisCache } from '../analyze.js';
import { createLivePropagationController } from '../analysis/live-propagation.js';
import { machOObjectDecompileRequiresLink, resolveUserFunctionPrototype } from '../analysis/query/app-adapter.js';
import { askAiMenuItem, functionAiItems } from '../ai/interaction/contextual.js';
import { productDescriptor } from '../platform/product-descriptor.js';
import * as explorerIndex from './explorer-index.js';
import { reportFile, waitForReportStrings } from './investigation-report.js';
import { setSyncAddress, syncAddressFor, highlightGraphNode } from './view-sync.js';
import { findEntryPaths } from '../analysis/entry-paths.js';
import { functionBreakdown, functionCountLabel, getCanonicalCounts, onFunctionIndexChange, resultCountText } from './canonical-counts.js';
import { markMission, missionSteps, missionFunction, notifyMission } from './mission.js';
import {
  probeFunction, summarize as summarizeProbe, arityFromPseudocode, formatArgs, formatValue,
  parseRuntimeInputs, observedRuntimeInputs, runtimeStopInfo, runtimeStopText, formatRuntimeWord,
} from '../analysis/io-probe.js';
import { libraryIndexFor, libraryInfoAt, isFoldable, libraryKindLabel, classifyClassName, recognitionVendorContext } from '../analysis/library-code.js';
import { genericEvidenceStatus, ownerEvidence, summaryEvidenceStatus, provenanceStatus } from './evidence-model.js';
import { uiRoot } from '../ui-root.js';
import { createLauncher } from '../ai/ui/launcher.js';
import {
  createDecompilerProvenanceView, createReadingControls, createReadingRows, resetReadingMode, appendHighlighted, attachTokenHighlight,
  preludeLength, findSignatureLineIndex, codeTextHasIdentifier, isPseudocodeVarName,
  paintedStatement, trackPseudocodeIdentifiers,
  codeElementHasIdentifier,
} from './decompiler-provenance.js';
import { createAssemblyPane } from './assembly-pane.js';
import { codeFrame, createCodeSplit } from './code-split.js';
import { addNameBreaks, createFunctionSidebar } from './function-sidebar.js';
import { createFileMap } from './file-map.js';
import { WIDE_WINDOW } from './window-size.js';
import { cxxVirtualCount, objcClassMethods, swiftTypeMethods } from '../class-methods.js';
import { cocosEntry, cocosSearchEntry } from './panels/cocos2d.js';
import { inferredNameAt, inferredForRow, inferredText, isUnnamed } from './inferred-name.js';
import { mountInferredLabel } from './inferred-label.js';


function normalizeNodeAddr(raw) {
  if (raw == null) return null;
  if (typeof raw === 'object') {
    return normalizeNodeAddr(raw.va ?? raw.addr ?? raw.address ?? raw.start ?? null);
  }
  if (typeof raw === 'bigint') return raw >= 0n ? raw : null;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return null;
    try {
      const v = BigInt(s);
      return v >= 0n ? v : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function getCallersForApp(app, targetAddr, maxCallers = 256) {
  const va = normalizeNodeAddr(targetAddr);
  if (va == null || maxCallers <= 0) return [];
  const out = new Set();
  const addCaller = (raw) => {
    if (out.size >= maxCallers) return;
    const c = normalizeNodeAddr(raw);
    if (c != null && c !== va) out.add(c);
  };

  try {
    const progCallers = app?.program?.callersOf?.(va, maxCallers);
    if (progCallers && typeof progCallers[Symbol.iterator] === 'function') {
      for (const c of progCallers) {
        addCaller(c);
        if (out.size >= maxCallers) return Array.from(out);
      }
    }
  } catch { recordFallback('product-base:catch_L100'); }

  try {
    const cg = (app?.v6Workbench ?? app?.v6)?.getWasmAnalysis?.()?.callgraph;
    if (cg && typeof cg === 'object') {
      const hasNodeList = Array.isArray(cg.nodes) || ArrayBuffer.isView(cg.nodes);
      const nodeAddrs = hasNodeList ? Array.from(cg.nodes, (n) => normalizeNodeAddr(n)) : null;
      if (nodeAddrs && (Array.isArray(cg.edgeSrc) || ArrayBuffer.isView(cg.edgeSrc)) && (Array.isArray(cg.edgeDst) || ArrayBuffer.isView(cg.edgeDst))) {
        const edgeCount = Math.min(cg.edgeSrc.length, cg.edgeDst.length);
        for (let i = 0; i < edgeCount; i++) {
          if (out.size >= maxCallers) break;
          const srcIdx = Number(cg.edgeSrc[i]);
          const dstIdx = Number(cg.edgeDst[i]);
          if (
            Number.isInteger(srcIdx) && srcIdx >= 0 && srcIdx < nodeAddrs.length
            && Number.isInteger(dstIdx) && dstIdx >= 0 && dstIdx < nodeAddrs.length
            && nodeAddrs[dstIdx] === va && nodeAddrs[srcIdx] != null
          ) {
            addCaller(nodeAddrs[srcIdx]);
          }
        }
      }
      if (nodeAddrs && Array.isArray(cg.edges) && out.size < maxCallers) {
        for (const edge of cg.edges) {
          if (out.size >= maxCallers) break;
          if (!edge) continue;
          const rawFrom = Array.isArray(edge)
            ? edge[0]
            : (edge.from ?? edge.caller ?? edge.source ?? null);
          const rawTo = Array.isArray(edge)
            ? edge[1]
            : (edge.to ?? edge.callee ?? edge.target ?? null);
          if (rawFrom == null || rawTo == null) continue;
          let toAddr = null;
          let fromAddr = null;
          if (
            typeof rawTo === 'number' && Number.isInteger(rawTo)
            && rawTo >= 0 && rawTo < nodeAddrs.length
            && typeof rawFrom === 'number' && Number.isInteger(rawFrom)
            && rawFrom >= 0 && rawFrom < nodeAddrs.length
          ) {
            toAddr = nodeAddrs[rawTo];
            fromAddr = nodeAddrs[rawFrom];
          } else {
            toAddr = normalizeNodeAddr(rawTo);
            fromAddr = normalizeNodeAddr(rawFrom);
          }
          if (toAddr === va && fromAddr != null) addCaller(fromAddr);
        }
      }
      if (cg.callersByFunc && out.size < maxCallers) {
        const hexKey = '0x' + va.toString(16);
        const list = typeof cg.callersByFunc.get === 'function'
          ? (cg.callersByFunc.get(hexKey) ?? cg.callersByFunc.get(va))
          : cg.callersByFunc[hexKey];
        if (list && typeof list[Symbol.iterator] === 'function') {
          for (const c of list) {
            addCaller(c);
            if (out.size >= maxCallers) break;
          }
        }
      }
    }
  } catch { recordFallback('product-base:catch_L163'); }

  return Array.from(out);
}

function cachePseudocodeForApp(app, addr, text, cacheEpoch) {
  // REG-IPAD-PSEUDOCODE (tests/ui/mobile-state.mjs): pageshow lifts the
  // suspension, but a render started before eviction still owns the old epoch.
  if (app?.backend?.uiSuspended || app?.backend?.cacheEpoch !== cacheEpoch) return;
  if (!app?._pseudocodeCache || typeof app._pseudocodeCache.set !== 'function') return;
  if (addr == null || typeof text !== 'string' || !text.length) return;
  const va = normalizeNodeAddr(addr);
  if (va == null) return;
  try {
    app._pseudocodeCache.set('0x' + va.toString(16), text);
  } catch { recordFallback('product-base:catch_L175'); }
}

export function parseNoteEventAddr(ev) {
  if (!ev) return null;
  const rawAddr = ev.addr ?? ev.detail?.addr;
  if (rawAddr != null) return normalizeNodeAddr(rawAddr);
  const rawKey = typeof ev.key === 'string' && ev.key.length > 0
    ? ev.key
    : (typeof ev.detail?.key === 'string' && ev.detail.key.length > 0 ? ev.detail.key : null);
  if (rawKey) {
    const colon = rawKey.indexOf(':');
    const addrPart = colon >= 0 ? rawKey.slice(0, colon) : rawKey;
    return normalizeNodeAddr(addrPart);
  }
  return null;
}

let _productPanelsPromise = null;
let _classTreePanelPromise = null;
function productPanels() { return _productPanelsPromise ||= import('../panels.js'); }
const graphicsLeadsTitle = () => commandLabel('graphics');
const showGraphicsLeads = (app) => import('./panels/graphics-leads.js').then((panel) => panel.showGraphicsLeads(app));
function lazyProductPanel(name) {
  return (...args) => productPanels().then((module) => {
    if (typeof module?.[name] === 'function') return module[name](...args);
    if (name === 'showClassTree') {
      return (_classTreePanelPromise ||= import('./panels/class-tree.js')).then((m) => m.showClassTree(...args));
    }
    return module[name](...args);
  });
}
const showFileInfo = lazyProductPanel('showFileInfo');
const showSections = lazyProductPanel('showSections');
const showStructure = lazyProductPanel('showStructure');
const showCandidates = lazyProductPanel('showCandidates');
const showClass = lazyProductPanel('showClass');
// The class tree is not on the js/panels.js facade (by contract); load it directly.
const showClassTree = (...args) => import('./panels/class-tree.js').then((module) => module.showClassTree(...args));
const showJump = lazyProductPanel('showJump');
const showSearchPanel = lazyProductPanel('showSearch');
const showXrefs = lazyProductPanel('showXrefs');

function openClassTreeFromProduct(app) {
  try { app?._syncAutoReportWasmAnalysis?.(); } catch { recordFallback('product-base:catch_L217'); }
  return showClassTree(app);
}

const { addrHex, parseAddress, sizeText } = formatMod;
function isExplicitAddressOrExpr(q) {
  const s = String(q || '').trim();
  if (!s) return false;
  if (/^(?:#\d+|\d+d)$/i.test(s) || /^0x[0-9a-f]+$/i.test(s) || /^sub_[0-9a-f]+$/i.test(s)) return true;
  if (/^[0-9a-f]{6,16}$/i.test(s) && /[0-9]/.test(s)) return true;
  if (/[+-]/.test(s) && /^(?:(?:0x[0-9a-f]+|[0-9a-f]{6,16})\s*[+-]\s*(?:0x[0-9a-f]+|\d+)|[A-Za-z_$][\w$]*(?:(?:::|\.|->)[\w$]+)*\s*(?:\+\s*(?:0x[0-9a-f]+|\d+)|-\s*0x[0-9a-f]+))$/i.test(s)) return true;
  return false;
}

function parseAddressInput(app, q, { allowBareSymbol = true } = {}) {
  const s = String(q || '').trim();
  if (!s) return null;
  if (!allowBareSymbol && !isExplicitAddressOrExpr(s)) return null;
  if (typeof formatMod.parseAddressExpr === 'function') {
    try {
      const resolved = formatMod.parseAddressExpr(s, (name) => symbolAddress(app, name));
      if (resolved != null && BigInt(resolved) >= 0n) return BigInt(resolved);
    } catch { recordFallback('product-base:catch_L239'); }
  }
  const direct = parseAddress(q);
  return direct != null && direct >= 0n ? direct : null;
}

const rootLangOf = () => {
  const root = uiRoot();
  return root?.getAttribute?.('lang') || root?.lang || '';
};
const ja = () => {
  const rootLang = rootLangOf();
  if (rootLang) return String(rootLang).toLowerCase().startsWith('ja');
  return i18nIsJa();
};
const text = (j, e) => (rootLangOf() ? (ja() ? j : e) : pick(j, e));
const tText = (key, vars, jaFallback, enFallback) => {
  const rl = rootLangOf();
  if (rl && String(rl).toLowerCase().startsWith('ja') !== i18nIsJa()) {
    return ja() ? jaFallback : enFallback;
  }
  return t(key, vars);
};

function safeBigInt(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

export function safeNonNegativeBigInt(value) {
  const big = safeBigInt(value);
  return big != null && big >= 0n ? big : null;
}

function addressText(value) {
  const big = safeBigInt(value);
  if (big != null) {
    try { return addrHex(big); } catch { recordFallback('product-base:catch_L283'); }
  }
  return String(value || '—');
}

/** sub_10044CE34 already is the address; say what the engine read there instead. */
function callSubtitle(app, addr) {
  const inferred = isUnnamed(functionName(app, addr)) ? inferredNameAt(app, addr) : null;
  return inferred ? inferredText(inferred.name) : addressText(addr);
}

function functionName(app, addr) {
  if (addr == null) return text('関数', 'Function');
  const sym = app.symbols;
  const raw = sym && (sym.nameAt?.(addr) || sym.label?.(addr));
  return prettyName(raw) || ('sub_' + BigInt(addr).toString(16).toUpperCase());
}

function toBigIntStrict(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    try { return BigInt(s); } catch { return null; }
  }
  return null;
}

export function isFunctionStart(app, rawAddr) {
  if (rawAddr == null) return false;
  const big = toBigIntStrict(rawAddr);
  if (big == null) return false;
  const regions = app?.store?.get?.('regions') || [];
  const region = regionContainingAddress(regions, big);
  if (region && !region.exec) return false;
  const sym = app?.symbols;
  if (!sym) return false;
  try {
    const fn = sym.functionAt?.(big);
    if (fn?.start != null && BigInt(fn.start) === big) return true;
    const start = sym.functionStartAt?.(big);
    if (start != null && BigInt(start) === big) return true;
  } catch { recordFallback('product-base:catch_L309'); }
  if ((Array.isArray(sym.funcs) || ArrayBuffer.isView(sym.funcs)) && sym.funcs.length) {
    const idx = lowerBoundBigInt(sym.funcs, big);
    if (idx < sym.funcs.length) {
      try { if (BigInt(sym.funcs[idx]) === big) return true; } catch { recordFallback('product-base:catch_L313'); }
    }
  }
  return false;
}

export function bookmarkLabel(app, rawAddr) {
  if (rawAddr == null) return text('アドレス', 'Address');
  const big = toBigIntStrict(rawAddr);
  if (big == null) return String(rawAddr);
  const regions = app?.store?.get?.('regions') || [];
  const region = regionContainingAddress(regions, big);
  const sym = app?.symbols;
  const exactSym = sym && (sym.nameAt?.(big) || sym.label?.(big)) || null;
  if (!region || region.exec) {
    let start = null;
    try { start = sym?.functionAt?.(big)?.start ?? sym?.functionStartAt?.(big) ?? null; } catch { start = null; }
    if (start != null) {
      const startBig = BigInt(start);
      const fnName = functionName(app, startBig);
      const offset = big - startBig;
      return offset > 0n ? `${fnName}+0x${offset.toString(16).toUpperCase()}` : fnName;
    }
    if (exactSym) return exactSym;
  }
  if (exactSym) return exactSym;
  const regName = region?.section || region?.name || text('データ', 'Data');
  return `${regName} @ ${addressText(big)}`;
}

export function openAddressTarget(app, router, rawAddr, { preferTab } = {}) {
  if (rawAddr == null || !router) return false;
  const big = toBigIntStrict(rawAddr);
  if (big == null) return false;
  const regions = app?.store?.get?.('regions') || [];
  const region = regionContainingAddress(regions, big);
  const isExec = !region || !!region.exec;
  if (isExec && isFunctionStart(app, big)) {
    const verified = app?.validatedFunctionRange?.(big);
    if (!verified || verified.ok) {
      const tab = preferTab || app?.uiResume?.lastFunctionTab || 'pseudocode';
      const safeTab = FUNCTION_TABS.some((t) => t.id === tab) ? tab : 'pseudocode';
      return router.navigate(functionTabPath(big, safeTab));
    }
  }
  return router.navigate('/code/' + big.toString());
}

export function openAddressInPseudocode(app, router, rawAddr, { functionStart = null } = {}) {
  if (rawAddr == null || !router) return false;
  const big = toBigIntStrict(rawAddr);
  if (big == null) return false;
  const regions = app?.store?.get?.('regions') || [];
  const region = regionContainingAddress(regions, big);
  const isExec = !region || !!region.exec;
  if (isExec) {
    let fnStart = safeBigInt(functionStart);
    if (fnStart == null) {
      try {
        const sym = app?.symbols;
        const found = sym?.functionAt?.(big)?.start ?? sym?.functionStartAt?.(big) ?? null;
        fnStart = safeBigInt(found);
      } catch { fnStart = null; }
    }
    if (fnStart == null && isFunctionStart(app, big)) fnStart = big;
    if (fnStart != null) {
      const verified = app?.validatedFunctionRange?.(fnStart);
      if (!verified || verified.ok) {
        setSyncAddress(app, fnStart, big);
        const query = big !== fnStart ? ('?addr=' + big.toString()) : '';
        return router.navigate('/function/' + fnStart.toString() + '/pseudocode' + query);
      }
    }
  }
  return router.navigate('/code/' + big.toString());
}

export async function openDataOrXrefTarget(app, router, rawAddr, { region = null, label = '' } = {}) {
  if (rawAddr == null || !router) return false;
  let big;
  try { big = BigInt(rawAddr); } catch { return false; }
  let rows = [];
  let hasMore = false;
  try {
    const api = app?.analysisQueries;
    if (api && typeof api.snapshot === 'function' && typeof api.xrefs === 'function') {
      const snapshot = await api.snapshot();
      const page = await api.xrefs(snapshot, big, { offset: 0, limit: 2 });
      if (Array.isArray(page?.value)) rows = page.value;
      if (page?.page?.next != null || (typeof page?.page?.total === 'number' && page.page.total > 1)) hasMore = true;
    } else if (app?.program) {
      const refs = app.program.refSitesTo?.(big, 1n, 2) || [];
      const calls = app.program.callSitesTo?.(big, 2) || [];
      rows = [
        ...Array.from(refs).map((x) => ({ site: x.site, caller: x.caller ?? null })),
        ...Array.from(calls).map((x) => ({ site: x.site, caller: x.caller ?? null })),
      ];
    }
  } catch { rows = []; }

  if (rows.length === 1 && !hasMore) {
    const site = safeBigInt(rows[0]?.site ?? rows[0]?.addr ?? rows[0]?.address);
    if (site != null) {
      const callerStart = safeBigInt(rows[0]?.caller);
      return openAddressInPseudocode(app, router, site, { functionStart: callerStart });
    }
  }
  if (rows.length >= 2 || hasMore) {
    return requireFile(app, () => showXrefs(app, big));
  }
  const allRegions = app?.store?.get?.('regions') || [];
  const explicitRegion = region || null;
  // REG-UI-UNMAPPED-STRINGS / PR #10074 (U20): use the exact same file-backed
  // byte-range check as App.goToAddress so addresses in .bss or zero-fill tails
  // (declaredSize > size) route to xrefs instead of hitting an unmapped alert.
  const resolvedRegion = explicitRegion
    ? (isUnmappedFileRegion(explicitRegion)
      ? null
      : (regionHasFileBackedBytesAt(explicitRegion, big)
        ? explicitRegion
        : fileBackedRegionForAddress(allRegions, big)))
    : fileBackedRegionForAddress(allRegions, big);
  const isZerofillOrUnmapped = explicitRegion
    ? !resolvedRegion
    : (!resolvedRegion && allRegions.length > 0);
  if (isZerofillOrUnmapped) {
    if (typeof document !== 'undefined') {
      try {
        toast(text(
          label
            ? `「${String(label).slice(0, 32)}」は実行時に使われる領域です。使っている場所を表示します。`
            : 'ここは実行時に使われる領域です。使っている場所を表示します。',
          'This area exists only while the app runs. Showing where it is used.',
        ));
      } catch { recordFallback('product-base:catch_L429'); }
    }
    return requireFile(app, () => showXrefs(app, big));
  }
  if (typeof document !== 'undefined') {
    try {
      toast(text(
        '使っている場所が見つからないので、データの場所を開きました。',
        'No code uses it. Opened the data itself.',
      ));
    } catch { recordFallback('product-base:catch_L429'); }
  }
  const navigated = router.navigate('/code/' + big.toString());
  if (resolvedRegion && typeof app?.goToStringAddress === 'function') {
    try {
      app.goToStringAddress(resolvedRegion, big, { history: false });
    } catch { recordFallback('product-base:catch_L432'); }
  }
  return navigated;
}

export function syncRouteNavigation(app, router, route, routeContext = {}) {
  if (!route) return;
  const id = route.route?.id;
  let label = '';
  let navAddr = null;
  if (!routeContext?.replace && !routeContext?.historyNavigation && route.fullPath !== '/code') {
    router?._onUserNavigation?.();
  }
  if (!routeContext?.replace) router?._onScreenChange?.();
  if (id === 'code') {
    if (route.params?.address) {
      navAddr = safeNonNegativeBigInt(route.params.address);
    }
    const addr = navAddr ?? currentAddress(app);
    label = addr != null ? bookmarkLabel(app, addr) : text('コード', 'Code');
  } else if (id === 'function') {
    if (route.params?.address) {
      navAddr = safeNonNegativeBigInt(route.params.address);
    }
    label = navAddr != null ? functionName(app, navAddr) : text('関数', 'Function');
  } else if (id === 'explorer') {
    label = text('索引', 'Explorer');
  } else if (id === 'results' || id === 'finding') {
    label = text('結果', 'Results');
  } else if (id === 'investigate') {
    label = text('調べる', 'Investigate');
  } else if (id === 'diff') {
    label = text('バイナリ差分', 'Binary Diff');
  } else {
    label = id || '';
  }
  router?.setCurrentLabel?.(label);
  if (routeContext?.historyNavigation && (id === 'code' || id === 'function') && Array.isArray(app?.navigation?.entries)) {
    const entries = app.navigation.entries;
    const curIdx = Number.isInteger(app.navigation.index) ? app.navigation.index : entries.length - 1;
    const matchAddr = navAddr ?? (id === 'code' ? currentAddress(app) : null);
    const matches = (entry) => (
      (route.fullPath && entry?.key === route.fullPath)
      || (matchAddr != null && entry?.addr != null && String(entry.addr) === String(matchAddr))
    );
    const prevDepth = typeof router?._lastNavDepth === 'number' ? router._lastNavDepth : null;
    const curDepth = typeof router?.depth === 'number' ? router.depth : null;
    const movingForward = prevDepth != null && curDepth != null && curDepth > prevDepth;
    let idx = -1;
    if (movingForward) {
      for (let i = curIdx + 1; i < entries.length; i++) {
        if (matches(entries[i])) { idx = i; break; }
      }
    } else {
      for (let i = Math.min(curIdx - 1, entries.length - 1); i >= 0; i--) {
        if (matches(entries[i])) { idx = i; break; }
      }
    }
    if (idx < 0) {
      let bestDist = Infinity;
      for (let i = 0; i < entries.length; i++) {
        if (!matches(entries[i])) continue;
        const d = Math.abs(i - curIdx);
        if (d < bestDist) { bestDist = d; idx = i; }
      }
    }
    if (idx < 0 && route.fullPath === '/code' && entries.length > 0) idx = 0;
    if (idx >= 0 && app.navigation.index !== idx) {
      app.navigation.index = idx;
      app.navigation.onChange?.(app.navigation.snapshot?.());
    }
  } else if (!routeContext?.historyNavigation && (id === 'code' || id === 'function') && navAddr != null) {
    const entry = app?.navigationEntry?.(navAddr, label) || {
      key: route.fullPath || (`/${id}/${navAddr.toString()}`),
      addr: navAddr,
      label,
    };
    app?.navigation?.visit?.(entry);
  }
  if (router && typeof router.depth === 'number') router._lastNavDepth = router.depth;
  if (app?.store?.get?.('fileInfo') && !app._applyingDelta) {
    app.scheduleDeltaSave?.();
  }
}

function bookmarkListOf(app) {
  try {
    const raw = app?.bookmarks?.list?.();
    return Array.isArray(raw) ? raw : [];
  } catch { return []; }
}

function guardBookmarkRestore(app) {
  if (app.canEditBookmarks?.() !== false) return false;
  toast(text('ブックマークの復元中です。完了を待つか、ファイルを開き直してください。',
    'Bookmarks are still being restored. Wait for completion or reopen the file.'));
  return true;
}

export function editBookmarkNote(app, addr, name) {
  // REG-BOOKMARK-RESTORING: an accepted edit before automatic restoration
  // can be overwritten by the old saved bookmark list.
  if (guardBookmarkRestore(app)) return;
  const sheet = new Sheet(text('ブックマークメモを編集', 'Edit bookmark note'));
  const file=app.store?.get?.('fileInfo'), generation=app.backend?.gen, slice=app.store?.get?.('sliceIndex');
  const bookmarkStore = app.bookmarks;
  const readBookmark = () => app.bookmarks?.get?.(addr)
    ?? bookmarkListOf(app).find((b) => { try { return BigInt(b.addr) === BigInt(addr); } catch { return false; } });
  const existing = readBookmark();
  const bookmarkWitness = existing ? { ...existing } : null;
  const field = el('div', 'field');
  const original = String(existing?.note || '');
  // REG-BOOKMARK-MULTILINE (tests/reload-resume.test.mjs): a text input
  // drops imported interior CR/LF. Keep a multiline note editable and
  // preserve the original line endings if its displayed value is unchanged.
  const multiline = /[\r\n]/.test(original);
  const input = el(multiline ? 'textarea' : 'input');
  if (!multiline) input.type = 'text';
  else { input.rows = 3; input.style.flex = '1'; input.style.minWidth = '0'; }
  input.value = original;
  const displayedOriginal = input.value;
  input.placeholder = text('メモを入力…', 'Enter note…');
  const warning = el('div', 'hint warn bookmark-note-warning');
  warning.setAttribute('role', 'alert');
  const save = () => {
    if (file!==app.store?.get?.('fileInfo') || generation!==app.backend?.gen || slice!==app.store?.get?.('sliceIndex')) {
      warning.textContent = text('ファイルが変わりました。入力は保持しています。','The file changed. Your draft is still here.');
      return;
    }
    if (app.canEditBookmarks?.() === false) {
      warning.textContent = text('ブックマークの復元が完了するまでお待ちください。入力は保持しています。',
        'Wait for bookmark restoration to finish. Your draft is still here.');
      return;
    }
    // REG-BOOKMARK-EDIT-WITNESS (reload-resume.test.mjs): after a delayed
    // portable import finishes, readiness and file identity can be unchanged
    // even though this particular bookmark was replaced. Don't overwrite a
    // value the user never saw, or resurrect a removed bookmark. Unrelated
    // bookmark edits are not a reason to reject this draft.
    const currentBookmark = readBookmark();
    const sameBookmark = bookmarkWitness && currentBookmark
      ? ['addr', 'name', 'note', 'tag', 'folder', 'createdAt'].every(key => bookmarkWitness[key] === currentBookmark[key])
      : !bookmarkWitness && !currentBookmark;
    if (app.bookmarks !== bookmarkStore || !sameBookmark) {
      warning.textContent = text('ブックマークが変更されました。入力は保持しています。必要ならコピーして、編集を開き直して確認してください。',
        'The bookmark changed. Your draft is still here. Copy it if needed, then reopen the editor to review the current bookmark.');
      input.focus();
      return;
    }
    const note = (input.value === displayedOriginal ? original : input.value).trim();
    // REG-BOOKMARK-NOTE-LIMIT: keep the original input editable on overflow.
    if (note.length > MAX_BOOKMARK_NOTE_UNITS) {
      warning.textContent = text(
        `メモが長すぎます（${note.length} / ${MAX_BOOKMARK_NOTE_UNITS} UTF-16単位）。短くしてから保存してください。`,
        `Note too long (${note.length} / ${MAX_BOOKMARK_NOTE_UNITS} UTF-16 units). Shorten it before saving.`);
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    // REG-BOOKMARK-NOTE-SAVE-FEEDBACK: setNote updates the in-memory
    // bookmark and schedules autosave; it has no durable storage receipt.
    let updated = false;
    if (typeof app.bookmarks?.setNote === 'function') {
      // setNote also creates an absent bookmark. A preliminary toggle could
      // publish an empty entry (and evict another at capacity) before failure.
      const result = app.bookmarks.setNote(addr, { note, name });
      updated = result !== null && app.bookmarks.get?.(addr)?.note === note;
    }
    if (!updated) {
      warning.textContent = text('ブックマークメモを更新できませんでした。入力したメモを残しています。もう一度お試しください。',
        'Could not update the bookmark note. Your draft is still here. Try again.');
      input.focus();
      return;
    }
    notifyMission();
    sheet.close();
    toast(app._isEphemeralMode?.()
      ? text('ブックマークメモをこのタブ内だけで更新しました。端末には保存されません。', 'Bookmark note updated in this tab only. It will not be saved to this device.')
      : text('ブックマークメモを更新しました。自動保存はまだ確認できていません。', 'Bookmark note updated. Automatic save has not yet been confirmed.'));
  };
  input.addEventListener('input', () => { warning.textContent = ''; input.removeAttribute('aria-invalid'); });
  field.append(input, button(text('保存', 'Save'), 'chip', save));
  sheet.body.append(field, warning);
  input.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) { e.preventDefault?.(); save(); } });
  setTimeout(() => input.focus(), 50);
}

function resolveVarKeyFromNotes(app, funcAddr, displayName) {
  if (funcAddr == null || !displayName) return displayName;
  const varsMap = app?.notes?.vars;
  if (!(varsMap instanceof Map)) return displayName;
  let funcDec = '';
  try { funcDec = BigInt(funcAddr).toString(); } catch { return displayName; }
  const prefix = `${funcDec}:`;
  for (const [k, v] of varsMap.entries()) {
    if (typeof k === 'string' && k.startsWith(prefix) && v === displayName) {
      return k.slice(prefix.length);
    }
  }
  return displayName;
}

// The user's variable names for one function, keyed by the identifier the
// rename was made on.
export function functionVarNames(app, funcAddr) {
  const out = new Map();
  const varsMap = app?.notes?.vars;
  if (!(varsMap instanceof Map) || funcAddr == null) return out;
  let prefix = '';
  try { prefix = `${BigInt(funcAddr).toString()}:`; } catch { return out; }
  for (const [k, v] of varsMap.entries()) {
    if (typeof k === 'string' && k.startsWith(prefix) && v) out.set(k.slice(prefix.length), String(v));
  }
  return out;
}

// REG-SAVED-PROTOTYPE-READBACK (ipad-comfort): a saved "int f(int x)"
// may legitimately be rendered with ABI variable a1. Show the actual user
// annotation separately; replacing identifiers in generated code could rename
// a struct member, a helper parameter or a different local.
export function savedPrototypeNotice(app, addr) {
  const proto = resolveUserFunctionPrototype(app?.notes?.types, addr, null);
  if (!proto?.signature) return null;
  const row = h('p', 'ui-user-prototype');
  row.append(h('span', null, text('保存した宣言：', 'Saved declaration: ')),
    h('code', null, proto.signature));
  return row;
}

// REG-DEVICE-DWARF (dwarf-and-rename-wiring): pass only the current
// function's records to the reading view. User edits take precedence.
export function dwarfDisplayOptions(app, addr) {
  const info = app.symbols?.functionDwarfTypesAt?.(addr);
  const proto = app.symbols?.functionPrototypeAt?.(addr);
  if (!info || !proto || app.patches?.size || functionVarNames(app, addr).size ||
      resolveUserFunctionPrototype(app.notes?.types, addr, proto) !== proto) return null;
  const dwarfTypes = new Map();
  for (const binding of Object.values(info.params || {})) {
    const name = binding?.structName;
    const def = name && app.symbols.dwarfTypeByName?.(name);
    if (def) dwarfTypes.set(name, def);
  }
  return { autoWasm: true, displayDwarf: true, functionPrototype: proto, functionDwarfTypes: info, dwarfTypes };
}

export function resolvePseudocodeTokenTarget(app, funcAddr, explicitEl = null) {
  if (typeof document === 'undefined') return null;
  const tokEl = explicitEl?.closest?.('[data-tok]')
    || document.activeElement?.closest?.('[data-tok]')
    || document.querySelector('.ui-pseudocode .tok-hit-current[data-tok], .ui-pseudocode .tok-hit[data-tok]');
  if (!tokEl) return null;
  const tokName = tokEl.getAttribute('data-tok') || tokEl.textContent?.trim() || '';
  if (!tokName || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tokName)) return null;
  if (tokEl.classList.contains('tok-fn-link')) {
    const calleeAddr = symbolAddress(app, tokName);
    if (calleeAddr != null) return { kind: 'function', va: calleeAddr, name: tokName };
  }
  if (tokEl.closest?.('.ui-pseudocode-line.is-sig') && tokEl.classList.contains('tok-fn')) {
    return funcAddr != null ? { kind: 'function', va: funcAddr, name: tokName } : null;
  }
  if (tokEl.classList.contains('tok-fn')) {
    const symAddr = symbolAddress(app, tokName);
    return symAddr != null ? { kind: 'function', va: symAddr, name: tokName } : null;
  }
  if (tokEl.classList.contains('tok-id') || tokEl.classList.contains('tok-internal')) {
    if (funcAddr == null) return null;
    const fnName = functionName(app, funcAddr);
    if (fnName && (tokName === fnName || tokName === app.symbols?.nameAt?.(funcAddr))) {
      return { kind: 'function', va: funcAddr, name: tokName };
    }
    const isParam = Boolean(tokEl.closest?.('.ui-pseudocode-line.is-sig'));
    // A local the user renamed is that local, even when its name is also a
    // data symbol's: check this function's saved names before the globals.
    const varKey = resolveVarKeyFromNotes(app, funcAddr, tokName);
    if (!isParam && varKey === tokName) {
      const globalAddr = resolveGlobalTokenAddress(app, tokName);
      if (globalAddr != null) return { kind: 'global', va: globalAddr, name: tokName };
    }
    let notesKey = `${varKey}`;
    try { notesKey = `${BigInt(funcAddr).toString()}:${varKey}`; } catch { notesKey = `${funcAddr}:${varKey}`; }
    return {
      kind: isParam ? 'param' : 'local',
      va: funcAddr,
      varKey,
      displayName: tokName,
      notesKey,
      gen: app?.backend?.gen ?? null,
      sliceIndex: app?.store?.get?.('sliceIndex') ?? null,
    };
  }
  return null;
}

/* Whether `name` already names something in the pseudo-C on screen. The
   provenance view answers from its line texts (the folded preamble is plain
   text there, with no per-name tokens); other code views from row text. */
export function pseudocodeHasIdentifier(name, root = typeof document === 'undefined' ? null : document) {
  if (!root || !name) return false;
  for (const codeEl of root.querySelectorAll('.ui-pseudocode')) {
    const known = codeElementHasIdentifier(codeEl, name);
    if (known != null) {
      if (known) return true;
      continue;
    }
    for (const tok of codeEl.querySelectorAll('[data-tok]')) {
      if (tok.getAttribute('data-tok') === name) return true;
    }
    for (const lineEl of codeEl.querySelectorAll('.ui-pseudocode-line')) {
      let lineText = '';
      for (const node of lineEl.childNodes) {
        if (node.nodeType === 1 && node.classList?.contains('ui-line-note')) continue;
        lineText += node.textContent || '';
      }
      if (codeTextHasIdentifier(lineText, name)) return true;
    }
  }
  return false;
}

export function showVarRename(app, funcAddr, varKey, { displayName = '', gen = null, sliceIndex = null } = {}) {
  if (!app || funcAddr == null || !varKey) return null;
  let funcBig;
  try { funcBig = BigInt(funcAddr); } catch { return null; }
  const initialCustom = app.notes?.varName?.(funcBig, varKey) || '';
  const sheet = new Sheet(text('変数の名前を変更', 'Rename Variable'));
  sheet.body.append(el('div', 'hint',
    `0x${funcBig.toString(16)} · ${varKey}` + (displayName && displayName !== varKey ? ` (${displayName})` : '') + '\n' +
    text('疑似C上のローカル変数・引数に分かりやすい名前を付けます。Undo/Redo に対応しています。',
      'Assign a custom name to this local variable or parameter. Supports Undo/Redo.')));
  const fieldWrap = el('div', 'field');
  const nameIn = el('input');
  nameIn.type = 'text';
  plainTextInput(nameIn);
  // Start from the name the reader sees (selected), so a small edit is one
  // keystroke away and typing still replaces it.
  const shownName = initialCustom || String(displayName || '').trim() || varKey;
  nameIn.value = shownName;
  nameIn.placeholder = varKey;
  const apply = () => {
    if (gen != null && app.backend?.gen != null && app.backend.gen !== gen) {
      toast(text('別のファイルに変わったため、名前は変えていません。', 'The file changed, so nothing was renamed.'));
      sheet.close();
      return;
    }
    const nextName = nameIn.value.trim();
    // The prefilled default left as is is not a custom name.
    if (!initialCustom && nextName === shownName) {
      sheet.close();
      return;
    }
    // Only what the pseudo-C can show: the decompiler applies a variable
    // name only when it is a plain C identifier (ASCII letters, digits, _ and
    // $, not a keyword), so anything else would be saved and never seen.
    if (nextName && !isPseudocodeVarName(nextName)) {
      toast(text(`「${nextName}」は変数名に使えません。半角英数字・_・$ で、数字以外から始め、C のキーワード以外にしてください。`,
        `"${nextName}" cannot be a variable name. Use ASCII letters, digits, _ or $, not starting with a digit, and not a C keyword.`));
      return;
    }
    if (nextName && nextName !== shownName && nextName !== (displayName || varKey) && pseudocodeHasIdentifier(nextName)) {
      toast(text(`「${nextName}」はこの関数で既に使われています。別の名前にしてください。`,
        `"${nextName}" is already used in this function. Choose another name.`));
      return;
    }
    // REG-SAME-VAR (tests/ui/ipad-comfort.test.mjs): saving latest as
    // Undo restores initial must record initial, not the sheet's old fixed.
    if (nameIn.disabled) return;
    const pending = app.pendingVarReplay?.(funcBig, varKey);
    if (pending) {
      const notes = app.notes;
      nameIn.disabled = true;
      void pending.then(() => {
        if (!sheet.root.isConnected || notes !== app.notes) return;
        nameIn.disabled = false;
        apply();
      });
      return;
    }
    const before = app.notes?.varName?.(funcBig, varKey) || '';
    const ok = app.notes?.setVarName?.(funcBig, varKey, nextName);
    if (ok === false) {
      toast(text('変数名を保存できませんでした。', 'Could not save the variable name.'));
      return;
    }
    app._pseudocodeCache?.delete?.('0x' + funcBig.toString(16));
    if (nextName !== before) {
      app.recordUndo?.({
        type: 'var',
        addr: funcBig,
        varKey,
        before,
        after: nextName,
        gen,
        sliceIndex,
      });
    }
    app.updateChrome?.();
    sheet.close();
    toast(nextName
      ? text(`変数を「${nextName}」に変更しました。`, `Renamed variable to "${nextName}".`)
      : text(`変数名を「${varKey}」に戻しました。`, `Restored variable name "${varKey}".`));
  };
  fieldWrap.append(nameIn, button(text('決定', 'Save'), 'chip strong', apply));
  sheet.body.append(fieldWrap);
  if (initialCustom) {
    sheet.body.append(button(text('元の変数名に戻す', 'Restore original name'), 'tb-btn danger', () => {
      nameIn.value = '';
      apply();
    }));
  }
  nameIn.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') apply();
  });
  setTimeout(() => { nameIn.focus(); nameIn.select?.(); }, 50); // clock-ok: defers input focus after the rename sheet opens (UI only)
  return sheet;
}

function shouldUseTypeUndo(app) {
  const canTypeUndo = Boolean(app?.v6?.typeTx?.canUndo?.() && typeof app.v6?.undoTypeEdit === 'function');
  if (!canTypeUndo) return false;
  const appUndoTop = app?._undoStack?.[app._undoStack.length - 1];
  if (!appUndoTop) return true;
  const typeUndoTop = app?.v6?.typeTx?.undoStack?.[app.v6.typeTx.undoStack.length - 1];
  return (typeUndoTop?._seq ?? 0) >= (appUndoTop?._seq ?? 0);
}

function shouldUseTypeRedo(app) {
  const canTypeRedo = Boolean(app?.v6?.typeTx?.canRedo?.() && typeof app.v6?.redoTypeEdit === 'function');
  if (!canTypeRedo) return false;
  const appRedoTop = app?._redoStack?.[app._redoStack.length - 1];
  if (!appRedoTop) return true;
  const typeRedoTop = app?.v6?.typeTx?.redoStack?.[app.v6.typeTx.redoStack.length - 1];
  if (typeRedoTop?._seq != null && appRedoTop?._seq != null) {
    return typeRedoTop._seq <= appRedoTop._seq;
  }
  return false;
}

/**
 * The function screen's ••• menu, the same on every function tab: AI, then
 * the edits, then (pseudo-C only) the display toggles under 「表示」.
 * @param {object} app
 * @param {bigint} addr function start
 * @param {{ assistant?: object|null, anchor?: {x:number,y:number}, viewItems?: object[] }} [options]
 */
export function functionActionMenuItems(app, addr, { assistant = null, anchor = null, viewItems = [] } = {}) {
  const name = () => functionName(app, addr);
  const glyph = (id) => menuIcon(COMMANDS.find((command) => command.id === id)?.icon);
  return [
    ...(assistant ? [askAiMenuItem(assistant, functionAiItems(assistant, { address: addr, name: name() }), anchor)] : []),
    { icon: glyph('rename'), label: commandLabel('rename'), action: () => showRename(app, addr) },
    { icon: glyph('comment'), label: commandLabel('comment'), action: () => showComment(app, addr) },
    { icon: glyph('bookmark-note'), label: commandLabel('bookmark-note'), action: () => editBookmarkNote(app, addr, name()) },
    ...(app.v6?.openTypeEditPopover ? [{ icon: glyph('type'), label: commandLabel('type') + text('（Y）', ' (Y)'), action: () => requireFile(app, () => app.v6.openTypeEditPopover({ va: addr })) }] : []),
    { icon: glyph('patch'), label: commandLabel('patch'), action: () => requireFile(app, () => showPatches(app, addr)) },
    ...(app.v6?.openManualRecoveryPopover ? [{ icon: glyph('recover'), label: commandLabel('recover') + text('（Shift+Y）', ' (Shift+Y)'), action: () => requireFile(app, () => app.v6.openManualRecoveryPopover({ va: addr })) }] : []),
    ...(viewItems.length ? [{ header: text('表示', 'View') }, ...viewItems] : []),
  ];
}

function toggleBookmark(app, address) {
  if (guardBookmarkRestore(app)) return;
  const name = bookmarkLabel(app, address);
  app.bookmarks?.toggle?.(address, { name });
  toast(app.bookmarks?.has?.(address)
    ? text(`「${name}」をブックマークしました。`, `Bookmarked "${name}".`)
    : text(`「${name}」のブックマークを解除しました。`, `Removed bookmark "${name}".`));
}

export function makeStarButton(app, addr, name, { cls = 'ui-icon-action ui-star-btn', stopPropagation = false, onToggled = null } = {}) {
  const isSaved = () => !!app.bookmarks?.has?.(addr);
  const starTitle = (saved) => saved
    ? text('ブックマークを解除（B）', 'Remove bookmark (B)')
    : text('ブックマークに追加（B）', 'Bookmark function (B)');
  const btn = uiButton('', {
    cls,
    ariaLabel: isSaved() ? text('ブックマークを解除', 'Remove bookmark') : text('ブックマークに追加', 'Bookmark function'),
    pressed: isSaved(),
    onClick: (event) => {
      if (stopPropagation) event.stopPropagation();
      if (guardBookmarkRestore(app)) return;
      app.bookmarks?.toggle?.(addr, { name });
      sync();
      onToggled?.(isSaved());
    },
  });
  btn.title = starTitle(isSaved());
  const sync = () => {
    const saved = isSaved();
    btn.setAttribute('aria-pressed', String(saved));
    btn.setAttribute('aria-label', saved ? text('ブックマークを解除', 'Remove bookmark') : text('ブックマークに追加', 'Bookmark function'));
    btn.title = starTitle(saved);
  };
  btn._syncStar = sync;
  return btn;
}

function deltaCountOf(info) {
  if (!info || typeof info !== 'object') return 0;
  const raw = info.savedCount ?? info.count ?? info.total ?? info.applied ?? info.deltaCount ?? info.changes;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (Array.isArray(raw)) return raw.length;
  return 0;
}

function formatRecentTime(ts) {
  if (ts == null) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return d.toLocaleString(ja() ? 'ja-JP' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function currentAddress(app) {
  const stored = app.store.get('currentAddress');
  if (stored != null) return stored;
  const region = app.store.get('currentRegion');
  if (!region) return null;
  return region.vmAddr;
}

/* The targets of the commands and shortcuts, one rule for both. A function
   screen acts on the function it shows (its route address): following a
   callee link in pseudo-C opens that function without moving the listing's
   selection, so the selected row there may still be the previous function.
   The listing acts on the address shown in its bar. */
function routeFunctionAddress(route) {
  if (route?.route?.id !== 'function' || route?.params?.address == null) return null;
  try { return BigInt(route.params.address); } catch { recordFallback('product-base:catch_L6306'); return null; }
}

// REG-LISTING-TARGET (tests/ui/workbench-columns.browser.mjs): after scrolling
// 0x100000440 out of view, ";" must follow the bar to the top line (e.g.
// 0x1000004BC). Read the live viewport since the store updates on the next paint.
function listingAddress(app) {
  const viewer = app.viewer;
  const selected = viewer?.selectedRow ?? app.store.get('selectedRow');
  const top = viewer?.topRow?.();
  const hasSelection = selected != null && selected >= 0;
  // REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635): only read
  // visibleRows() (vp.clientHeight) when a row is actually selected; otherwise
  // the boot update forced a synchronous layout for an unused value.
  const visible = hasSelection ? viewer?.visibleRows?.() : null;
  const useSelection = hasSelection && (top == null || visible == null ||
    (selected >= top && BigInt(selected) < BigInt(top) + BigInt(visible)));
  const row = useSelection ? selected : top;
  return (row != null ? viewer?.rowAddress?.(row) : null) ?? currentAddress(app);
}

export function commandFunctionTarget(app, route) {
  if (route?.route?.id === 'code') return resolveFunctionStart(app, listingAddress(app));
  return routeFunctionAddress(route) ?? currentFunctionAddr(app);
}

export function commandLineTarget(app, route) {
  const routeId = route?.route?.id;
  if (routeId === 'code') return listingAddress(app);
  if (routeId === 'function') return commandFunctionTarget(app, route) ?? currentAddress(app);
  return currentAddress(app) ?? currentFunctionAddr(app);
}

function isFileLoading(app) {
  return !!app?.store?.get?.('fileLoading');
}

function guardFileLoading(app) {
  if (!isFileLoading(app)) return false;
  toast(text('ファイルを開き終わるまでお待ちください。', 'Wait until the file is open.'));
  return true;
}

export function isTruncatedWithoutFunctions(app) {
  const info = app?.store?.get?.('fileInfo') || null;
  if (!info) return false;
  const sliceIndex = app?.store?.get?.('sliceIndex') ?? -1;
  const slice = sliceIndex >= 0 ? info?.slices?.[sliceIndex] || null : null;
  const truncated = Boolean(info?.truncated || slice?.info?.truncated || slice?.truncated);
  if (!truncated) return false;
  const canDisassemble = app?.store?.get?.('canDisassemble');
  const symbolsReady = app?.store?.get?.('symbolsReady');
  if (canDisassemble !== false && symbolsReady !== true) return false;
  const fnCount = getCanonicalCounts(app).functions.discovered;
  return fnCount === 0;
}

function guardGoalAction(app) {
  if (guardFileLoading(app)) return false;
  if (isTruncatedWithoutFunctions(app)) {
    toast(text('ファイルが途中で切れています。完全なファイルを開き直してください。', 'This file is cut off. Open the complete file instead.'));
    return false;
  }
  return true;
}

function buildTruncatedGoalWarning() {
  return statusNotice(
    text(
      'このファイルは途中で切れているか破損しており、解析可能な関数が見つかりません。完全なファイルを開き直してください。',
      'This file appears truncated or damaged and no analyzable functions were found. Re-open the complete file.',
    ),
    'warn',
  );
}

function requireFile(app, action) {
  if (guardFileLoading(app)) return null;
  if (app.store.get('fileInfo')) return action();
  toast(text('先にファイルを開いてください。', 'Open a file first.'));
  return null;
}

/** The one "nothing is open yet" screen body: what is missing and the two ways on. */
export function noFileState(app) {
  return emptyState(text('ファイルを開いてください', 'Open a file to start'), '', noFileActions(app, text), { icon: 'open' });
}

export function formatBlockCount(blocks, { instructions = null, size = null } = {}) {
  const hasCode = (Number(instructions) > 0) || (Number(size) > 0);
  if (blocks == null) return hasCode ? text('計算中', 'Computing...') : '—';
  const n = Number(blocks);
  if (Number.isFinite(n) && n === 0 && hasCode) return text('計算中', 'Computing...');
  return String(blocks);
}

/** Opens the class that was open before the reload, once its data is there. */
function reopenClassSheet(app, { name, type }) {
  if (getClassEntities(app).some((item) => item.name === name)) { showClass(app, name, type); return; }
  // Classes are read again in the background: Objective-C first, C++ last. A
  // sheet that opens over something the reader has started would only disturb.
  const epoch = app.backend?.gen;
  const events = [['hex:auto-analysis-stage', onClasses], ['hex:wasm-analysis-updated', onClasses], ['pointerdown', stop], ['keydown', stop]];
  function stop() { for (const [event, fn] of events) document.removeEventListener(event, fn, true); }
  function onClasses() {
    if (app.backend?.gen !== epoch) { stop(); return; }
    if (!getClassEntities(app).some((item) => item.name === name)) return;
    stop();
    if (!document.querySelector('.sheet:not(.parked)')) showClass(app, name, type);
  }
  for (const [event, fn] of events) document.addEventListener(event, fn, true);
}

export function isBinaryUnboundError(error) {
  const msg = String(error?.message || error || '');
  return msg.includes('analysis-query-binary-unbound');
}

export function renderBinaryUnboundCard(app, { title = null, subtitle = null } = {}) {
  const actions = h('div', 'ui-actions');
  const prevBtn = uiButton(text('前回のファイルを開く', 'Open previous file'), {
    cls: 'ui-primary-action ui-open-previous-btn',
    onClick: async () => {
      try {
        const saved = typeof app?.analysisResume?.loadLastFile === 'function'
          ? await Promise.resolve(app.analysisResume.loadLastFile())
          : null;
        if (saved?.file && typeof app.openFile === 'function') {
          await app.openFile(saved.file, { restored: true });
          return;
        }
      } catch { recordFallback('product-base:catch_L665'); }
      openFilePicker();
    },
  });
  actions.append(
    prevBtn,
    uiButton(text('ファイルを開く', 'Open file'), { cls: 'ui-secondary-action', onClick: openFilePicker }),
    uiButton(text('サンプルで試す', 'Try sample'), { cls: 'ui-secondary-action', onClick: () => app?.openSample?.() }),
  );
  const state = emptyState(
    title || text('前回のファイルがまだ開かれていません。', 'Previous file is not open yet'),
    subtitle || text(
      'ページを再読み込みした後は、バイナリを再度開く必要があります。「前回のファイルを開く」から作業を再開できます。',
      'After reloading, reopen the binary to continue viewing this function or code. Use "Open previous file" to resume.',
    ),
    actions,
  );
  state.classList.add('ui-binary-unbound-card');
  return state;
}

function collectFrequentFunctions(app, limit = 5) {
  const out = [];
  const seen = new Set();
  const pushFn = (addr, name, callCount = null) => {
    if (addr == null) return;
    let big;
    try { big = BigInt(addr); } catch { return; }
    const key = big.toString();
    if (seen.has(key)) return;
    seen.add(key);
    if (isFoldable(libraryInfoAt(app, big))) return;
    out.push({ addr: big, name: String(name || functionName(app, big)), callCount });
  };
  const hot = app?.appMap?.hotFunctions || app?.autoReport?.report?.notable || null;
  if (Array.isArray(hot)) {
    for (const item of hot) {
      if (out.length >= limit) break;
      const addr = item?.addr ?? item?.address ?? item?.start;
      pushFn(addr, item?.name, item?.callCount ?? item?.calls ?? null);
    }
  }
  if (out.length < limit && app?.symbols) {
    const funcs = Array.isArray(app.symbols.funcs) ? app.symbols.funcs : [];
    const scored = [];
    const maxScan = Math.min(funcs.length, 400);
    for (let i = 0; i < maxScan; i++) {
      const f = funcs[i];
      const addr = f?.start ?? f?.addr ?? (typeof f === 'bigint' || typeof f === 'number' ? f : null);
      if (addr == null) continue;
      let big;
      try { big = BigInt(addr); } catch { continue; }
      const calls = typeof app.program?.callCountOf === 'function' ? Number(app.program.callCountOf(big) || 0) : 0;
      const name = app.symbols.nameAt?.(big) || f?.name || '';
      if (calls > 0 || name) scored.push({ addr: big, name: name || functionName(app, big), callCount: calls });
    }
    scored.sort((a, b) => (b.callCount - a.callCount) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of scored) {
      if (out.length >= limit) break;
      pushFn(item.addr, item.name, item.callCount > 0 ? item.callCount : null);
    }
  }
  return out.slice(0, limit);
}

/*
 * What the automatic analysis itself is doing, in one line.
 * REG-MISSION-NOT-PROGRESS (tests/mission.test.mjs): on a phone the checklist
 * stood where the progress bar had been and read "進捗 1 / 6", so a finished
 * analysis looked stuck. The checklist names itself and this line stands by it.
 */
export function analysisStateText(app) {
  const model = app?.store?.get?.('autoAnalysisStatus');
  if (model?.running) return text('解析: 実行中', 'Analysis: running');
  // The reason ("途中まで: 文字列の参照") is already worded by the model.
  if (model?.partial || model?.failed) return text('解析: ', 'Analysis: ') + model.text;
  if (model?.cancelled) return text('解析: 停止しました', 'Analysis: stopped');
  if (model?.done) return text('解析: 完了', 'Analysis: finished');
  return text('解析: まだ始まっていません', 'Analysis: not started');
}

export function buildMissionSection(app, router, { signal = null } = {}) {
  const wrap = h('div', 'ui-quickstart-section ui-mission');
  const state = h('p', 'ui-mission-analysis', '');
  let shownState = '';
  const render = () => {
    const steps = missionSteps(app);
    // A direct visit starts from the file. Don't ask for a goal retroactively
    // or record a goal the user never chose.
    const goal = steps.find(step => step.id === 'goal');
    const open = steps.find(step => step.id === 'open');
    if (goal && !goal.done && open?.done) {
      Object.assign(goal, { ja: 'ファイルを開く', en: 'Open a file', done: true });
      Object.assign(open, { ja: '関数を開く', en: 'Open a function' });
    }
    const doneCount = steps.filter((x) => x.done).length;
    const heading = h('h3', 'ui-quickstart-heading', text(`調べ方の手順 ${doneCount} / ${steps.length}`, `Guide: step ${doneCount} / ${steps.length}`));
    state.textContent = shownState = analysisStateText(app);
    const list = h('ul', 'ui-mission-steps');
    const next = steps.find((x) => !x.done) || null;
    const fn = missionFunction(app);
    const actions = {
      open: () => router?.navigate?.(fn != null ? '/function/' + fn.toString() + '/overview' : '/explorer/functions'),
      pseudo: fn == null ? null : () => router?.navigate?.('/function/' + fn.toString() + '/pseudocode'),
      name: fn == null ? null : () => showRename(app, fn),
      note: fn == null ? null : () => showComment(app, fn),
      report: () => exportReportFromProduct(app, 'html'),
    };
    for (const step of steps) {
      const li = h('li', 'ui-mission-step' + (step.done ? ' is-done' : '') + (step === next ? ' is-next' : ''));
      if (step === next) li.setAttribute('aria-current', 'step');
      const label = text(step.ja, step.en);
      const action = step === next && actions[step.id];
      li.append(h('span', 'ui-mission-mark', step.done ? '✓' : ''), action
        ? uiButton(label, { cls: 'ui-secondary-action', onClick: action })
        : h('span', 'ui-mission-label', label));
      list.append(li);
    }
    wrap.replaceChildren(state, heading, list);
  };
  render();
  let mounted = false;
  let cleaned = false;
  const markMounted = () => {
    if (cleaned || !wrap.isConnected) return false;
    mounted = true;
    if (wrap.dataset) wrap.dataset.mounted = '1';
    return true;
  };
  const refresh = () => {
    if (cleaned) return;
    if (!wrap.isConnected) {
      if (mounted || wrap.dataset?.mounted) cleanup();
      return;
    }
    markMounted();
    render();
  };
  let unsubNotes = null;
  const bindNotesSub = () => {
    if (typeof unsubNotes === 'function') { unsubNotes(); unsubNotes = null; }
    unsubNotes = app?.notes?.subscribe?.(refresh) || null;
  };
  bindNotesSub();
  const unsubBookmarks = app?.bookmarks?.subscribe?.(refresh) || null;
  // REG-MISSION-STATUS-PRESERVE (tests/mission.test.mjs, #10201): autoAnalysisStatus
  // transitions (e.g. running -> done) only change the one-line status text;
  // rebuilding the whole section detached the active mission button mid-tap.
  const unsubAnalysis = app?.store?.subscribe?.((_state, patch) => {
    if (!patch || !('autoAnalysisStatus' in patch)) return;
    const nextState = analysisStateText(app);
    if (nextState === shownState || cleaned) return;
    if (!wrap.isConnected) {
      if (mounted || wrap.dataset?.mounted) cleanup();
      return;
    }
    markMounted();
    state.textContent = shownState = nextState;
  }) || null;
  const onNotesAttached = () => {
    if (cleaned) return;
    bindNotesSub();
    refresh();
  };
  const doc = globalThis.document;
  const win = globalThis.window;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    doc?.removeEventListener?.('hex:mission', refresh);
    doc?.removeEventListener?.('hex:notes-attached', onNotesAttached);
    win?.removeEventListener?.('hashchange', refresh);
    if (typeof unsubNotes === 'function') { unsubNotes(); unsubNotes = null; }
    if (typeof unsubBookmarks === 'function') unsubBookmarks();
    if (typeof unsubAnalysis === 'function') unsubAnalysis();
  };
  doc?.addEventListener?.('hex:mission', refresh);
  doc?.addEventListener?.('hex:notes-attached', onNotesAttached);
  win?.addEventListener?.('hashchange', refresh);
  if (signal) {
    if (signal.aborted) cleanup();
    else signal.addEventListener?.('abort', cleanup, { once: true });
  }
  queueMicrotask(() => { markMounted(); });
  wrap._cleanupMission = cleanup;
  return wrap;
}

function collectTopClassesOrModules(app, limit = 5) {
  const out = [];
  const seen = new Set();
  const pushItem = (name, meta = '', onClick = null) => {
    const clean = String(name || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    if (isFoldable(classifyClassName(app, clean))) return;
    out.push({ name: clean, meta, onClick });
  };
  const mapClasses = app?.appMap?.classes || app?.appMap?.modules;
  if (Array.isArray(mapClasses)) {
    for (const item of mapClasses) {
      if (out.length >= limit) break;
      const name = typeof item === 'string' ? item : (item?.name || item?.className || item?.module);
      const count = typeof item === 'object' && item != null ? (item.methods?.length ?? item.functions?.length ?? item.count ?? null) : null;
      pushItem(name, count != null ? text(`${count}件`, `${count} items`) : '');
    }
  }
  if (out.length < limit) {
    try {
      const classes = classItems(app, '');
      for (const item of classes) {
        if (out.length >= limit) break;
        pushItem(item.name, item.meta || '');
      }
    } catch { recordFallback('product-base:catch_L842'); }
  }
  if (out.length < limit) {
    try {
      const sections = sectionItems(app, '');
      for (const sec of sections) {
        if (out.length >= limit) break;
        pushItem(sec.name, sec.size != null ? `${sec.size} B` : '');
      }
    } catch { recordFallback('product-base:catch_L851'); }
  }
  return out.slice(0, limit);
}

export function buildInitialLandingCard(app, router, { onDismiss = null } = {}) {
  const fileInfo = app?.store?.get?.('fileInfo') || {};
  const fileName = String(fileInfo.name || fileInfo.fileName || text('開いたバイナリ', 'Opened binary'));
  const counts = getCanonicalCounts(app);
  const fnCount = counts.functions.discovered;
  const stateLabel = functionCountLabel(counts.functions.countState, text);
  const inProgressSuffix = counts.functions.inProgress ? t('l5.counts.inProgressSuffix') : stateLabel ? ` · ${stateLabel}` : '';
  const subtitleParts = [
    fnCount > 0
      ? text(
          `${t('l5.counts.discoveredFunctions')} ${fnCount.toLocaleString()} 件${inProgressSuffix}`,
          `${fnCount.toLocaleString()} ${t('l5.counts.discoveredFunctions')}${inProgressSuffix}`,
        )
      : (counts.functions.inProgress ? text(`${t('l5.counts.discoveredFunctions')} 解析中…`, `Discovering functions…`) : null),
    counts.bytes.file != null
      ? `${t('l5.counts.fileSize')} ${sizeText(counts.bytes.file)}`
      : null,
  ].filter(Boolean);
  const c = card(tText('quickstart.title', { name: fileName }, fileName, fileName), {
    subtitle: subtitleParts.join(' · '),
    className: 'ui-quickstart-card',
  });
  if (typeof onDismiss === 'function') {
    /* A corner close control, like every other dismissible surface. As a full
       button at the top of the body it read as the card's first action. */
    const dismissBtn = uiButton(null, {
      cls: 'ui-icon-button ui-quickstart-dismiss',
      ariaLabel: tText('quickstart.dismissAria', null, 'クイックスタートを閉じる', 'Dismiss quick start'),
      onClick: onDismiss,
    });
    dismissBtn.title = tText('quickstart.dismiss', null, '閉じる', 'Dismiss');
    const closeGlyph = uiIcon('close', { size: 18 });
    if (closeGlyph) dismissBtn.append(closeGlyph);
    else dismissBtn.textContent = '×';
    c.root.classList.add('has-dismiss');
    c.root.append(dismissBtn);
  }

  const goalsWrap = h('div', 'ui-quickstart-section ui-quickstart-goals');
  goalsWrap.append(h('h3', 'ui-quickstart-heading', tText('quickstart.startByGoal', null, '目的から探す', 'Start by goal')));
  if (isTruncatedWithoutFunctions(app)) goalsWrap.append(buildTruncatedGoalWarning());
  const goalBar = h('div', 'ui-goal-suggestions');
  for (const preset of [
    { id: 'hp', label: text('HP・体力', 'HP / health'), query: text('HPを書き換える処理', 'where HP is written') },
    { id: 'attack', label: text('攻撃力', 'Attack power'), query: text('攻撃力を決める・書き換える処理', 'where attack power is calculated or written') },
    { id: 'money', label: text(...GOAL_BUTTON_LABELS.money), query: text('所持金・コインを増減する処理', 'where money or coins are changed') },
    { id: 'network', label: text(...GOAL_BUTTON_LABELS.network), query: text('通信している場所', 'network') },
  ]) {
    goalBar.append(goalPresetButton(preset, 'ui-suggestion ui-quickstart-goal-btn', () => runInvestigation(app, preset)));
  }
  goalBar.append(uiButton(text('アプリ全体を解析', 'Full overview'), {
    cls: 'ui-primary-action ui-quickstart-overview-btn',
    onClick: () => {
      if (!guardGoalAction(app)) return;
      if (typeof app?.openOverview === 'function') app.openOverview();
      else router?.navigate?.('/investigate');
    },
  }));
  goalsWrap.append(goalBar);
  c.body.append(goalsWrap);
  const missionEl = buildMissionSection(app, router);
  c.body.append(missionEl);
  c.root._cleanupMission = missionEl._cleanupMission;

  const classes = collectTopClassesOrModules(app, 5);
  if (classes.length) {
    const classWrap = h('div', 'ui-quickstart-section ui-quickstart-classes');
    classWrap.append(h('h3', 'ui-quickstart-heading', tText('quickstart.topClasses', null, '主なクラス・モジュール', 'Top classes & modules')));
    const list = h('div', 'ui-list');
    for (const item of classes) {
      list.append(listRow({
        title: item.name,
        meta: item.meta,
        onClick: () => router?.navigate?.('/explorer/classes?q=' + encodeURIComponent(item.name)),
      }));
    }
    classWrap.append(list);
    c.body.append(classWrap);
  }

  const hotFns = collectFrequentFunctions(app, 5);
  if (hotFns.length) {
    const fnWrap = h('div', 'ui-quickstart-section ui-quickstart-functions');
    fnWrap.append(h('h3', 'ui-quickstart-heading', tText('quickstart.frequentFunctions', null, 'よく呼ばれる関数', 'Frequently called functions')));
    const list = h('div', 'ui-list');
    for (const fn of hotFns) {
      list.append(listRow({
        title: fn.name,
        subtitle: addressText(fn.addr),
        meta: fn.callCount != null ? text(`${fn.callCount}回呼ばれる`, `${fn.callCount} calls`) : '',
        onClick: () => router?.navigate?.('/function/' + fn.addr.toString() + '/pseudocode'),
      }));
    }
    fnWrap.append(list);
    c.body.append(fnWrap);
  }

  return c.root;
}

function architectureOf(app) {
  const capability=app?.store?.get?.('capability') || {};
  const info = app?.store?.get?.('fileInfo') || {};
  const value = capability.architecture || app?.store?.get?.('architecture') || info.architecture || info.arch || info.cpu || 'unknown';
  return String(value).toLowerCase();
}
function instructionBytes(app) {
  const cap = app?.store?.get?.('capability') || {};
  if (cap && Object.prototype.hasOwnProperty.call(cap, 'fixedInstructionSize')) {
    const fixed = cap.fixedInstructionSize;
    return (typeof fixed === 'number' && fixed > 0) ? fixed : null;
  }
  return null;
}
function fixedArm64Rows(app) { return !!app?.store?.get?.('canDisassemble') && instructionBytes(app) != null; }
const EXPLORER_SOURCE_LIMIT=50000;
function annotateCollection(items,{complete=true,total=items?.length||0,scannedCount=items?.length||0,truncationReason=null,provenance='canonical-app-state'}={}) {
  if(items && typeof items==='object'){items.complete=!!complete;items.total=total;items.scannedCount=scannedCount;items.truncationReason=truncationReason;items.provenance=provenance;}
  return items;
}

function installViewportBridge() {
  const root = uiRoot();
  const viewport = window.visualViewport;
  let lastHeight = null;
  let lastKeyboard = null;
  let lastOpen = null;
  let disposed = false;
  let bootSyncFrame = 0;
  const sync = () => {
    if (disposed || typeof window === 'undefined') return;
    // REG-KEYBOARD-PINCH (tests/ui/keyboard-blank.browser.mjs): pinched to 2x
    // an iPad window of 820px reports a height of 410px and no keyboard at all,
    // and the page was laid out as if one covered its lower half. The scale is
    // taken out; where a zoomed page is panned to stays with the reader.
    const scale = viewport?.scale > 0 ? viewport.scale : 1;
    const height = viewport ? viewport.height * scale : window.innerHeight;
    const offset = viewport && scale === 1 ? viewport.offsetTop : 0;
    const keyboard = Math.max(0, window.innerHeight - height - offset);
    if (height !== lastHeight) {
      lastHeight = height;
      root.style.setProperty('--ui-visual-height', height + 'px');
    }
    if (keyboard !== lastKeyboard) {
      lastKeyboard = keyboard;
      root.style.setProperty('--ui-keyboard-inset', keyboard + 'px');
    }
    // REG-KEYBOARD-PAN (same test): Safari pans the page up by offsetTop to
    // show the field. That much less is hidden at the foot, but the keyboard
    // is as open as before: panned by 300px of 380px it still counts.
    const open = window.innerHeight - height > 120;
    if (open !== lastOpen) {
      lastOpen = open;
      root.classList.toggle('ui-keyboard-open', open);
    }
  };
  // REG-FE-SWEEP-R2-T3-03 (tests/fe-sweep-r2-track-03.test.mjs): retain and
  // cancel the deferred initial sync handle on cleanup so torn-down test envs
  // never observe post-test async window access.
  if (typeof requestAnimationFrame === 'function') {
    bootSyncFrame = requestAnimationFrame(() => {
      bootSyncFrame = 0;
      sync();
    });
  } else {
    sync();
  }
  window.addEventListener('resize', sync, { passive: true });
  window.addEventListener('orientationchange', sync, { passive: true });
  viewport?.addEventListener('resize', sync, { passive: true });
  viewport?.addEventListener('scroll', sync, { passive: true });
  const isStickyOrFixedChrome = (node) => {
    for (let el = node; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      const pos = getComputedStyle(el).position;
      if (pos === 'sticky') return true;
      if (pos === 'fixed') return !node.closest('.sheet-body, .ai-messages, .ai-composer, .ai-panel-foot');
    }
    return false;
  };
  let focusTimer = 0;
  const focus = (event) => {
    const target = event.target;
    if (!target || !/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
    if (isStickyOrFixedChrome(target)) return;
    if (focusTimer) clearTimeout(focusTimer);
    focusTimer = setTimeout(() => {
      focusTimer = 0;
      if (document.activeElement !== target) return;
      const rect = target.getBoundingClientRect();
      const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      if (rect.top >= 0 && rect.bottom <= vh) return;
      target.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    }, 120);
  };
  document.addEventListener('focusin', focus);
  return () => {
    disposed = true;
    if (bootSyncFrame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(bootSyncFrame);
      bootSyncFrame = 0;
    }
    if (focusTimer) { clearTimeout(focusTimer); focusTimer = 0; }
    window.removeEventListener('resize', sync);
    window.removeEventListener('orientationchange', sync);
    viewport?.removeEventListener('resize', sync);
    viewport?.removeEventListener('scroll', sync);
    document.removeEventListener('focusin', focus);
  };
}

function recentQueriesKey(app) {
  const id = app?.backend?.binaryId;
  return id ? `hex.ui.recentQueries:v2:${id}` : null;
}

// Before the content identity is ready, keep queries on the File object only.
const pendingQueries = new WeakMap();
function recentQueries(app) {
  try {
    const key = recentQueriesKey(app);
    const file = app?.store?.get?.('file');
    const pending = file && pendingQueries.get(file);
    if (!key) return pending || [];
    let parsed = JSON.parse(sessionStorage.getItem(key) || '[]');
    if (pending) {
      parsed = [...pending, ...(Array.isArray(parsed) ? parsed : []).filter(q => !pending.some(p => p.query === q?.query && p.id === q?.id))].slice(0, 6);
      sessionStorage.setItem(key, JSON.stringify(parsed));
      pendingQueries.delete(file);
    }
    return Array.isArray(parsed)
      ? parsed.map(normalizeInvestigation).filter((item) => item.query)
      : [];
  } catch { return []; }
}

function normalizeInvestigation(input) {
  return {
    query: String(typeof input === 'string' ? input : (input?.query || '')).trim(),
    id: typeof input?.id === 'string' ? input.id : undefined,
  };
}

function rememberQuery(query, app) {
  const investigation = normalizeInvestigation(query);
  if (!investigation.query) return;
  const dedupKey = (item) => `${item.id ?? ''}\0${item.query}`;
  const key = dedupKey(investigation);
  const next = [investigation, ...recentQueries(app).filter((item) => dedupKey(item) !== key)].slice(0, 6);
  const storageKey = recentQueriesKey(app);
  const file = app?.store?.get?.('file');
  if (!storageKey) { if (file && typeof file === 'object') pendingQueries.set(file, next); return; }
  try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { recordFallback('product-base:catch_L1043'); }
}

function goalPresetButton(preset, cls, onClick) {
  const el = uiButton(preset.label || preset.query, { cls, onClick });
  el.dataset.goalPreset = preset.id;
  if (cls.includes('ui-purpose-chip')) {
    const glyph = uiIcon('goal-' + preset.id, { size: 18 });
    if (glyph) el.prepend(glyph);
  }
  return el;
}

/*
 * Canonical Investigate no longer opens the legacy question sheet and then
 * searches its DOM for an input to fake an Enter key. The Goal Compiler is the
 * domain boundary; only the candidate presentation remains a compatibility Sheet.
 */
function runInvestigation(app, query) {
  if (!guardGoalAction(app)) return null;
  return requireFile(app, () => {
    try {
      const investigation = normalizeInvestigation(query);
      const compiled = compileGoal(investigation.query, { presetId: investigation.id });
      const goal = compiled?.goal;
      if (!goal) {
        const missing = Array.isArray(compiled?.missing) && compiled.missing.length ? ' ' + compiled.missing.join(' / ') : '';
        toast(text('何を調べるか、もう少し具体的に書いてください。', 'Say a little more about what to look for.') + missing);
        return null;
      }
      const res = showCandidates(app, { ...goal, query: compiled });
      notifyMission();
      return res;
    } catch (error) {
      toast(text('質問を読み取れませんでした。言い方を変えてもう一度お試しください。', 'Could not read that question. Try other words.'));
      console.error('[hex] question', error);
      return null;
    }
  });
}

const PURPOSE_GROUPS = [
  { id: 'battle', label: ['戦闘', 'Battle'], ids: ['hp', 'attack', 'damage', 'cooldown', 'speed'] },
  { id: 'goods', label: ['お金とアイテム', 'Money and items'], ids: ['money', 'battle-money', 'item', 'purchase'] },
  { id: 'other', label: ['成長・記録と広告', 'Progress, records and ads'], ids: ['level', 'score', 'medal', 'ads'] },
];

export function renderInvestigate(app, router, route = null, routeContext = {}) {
  const s = screen(text('調べる', 'Investigate'), {
    id: 'investigate',
  });
  const hero = card(null, { className: 'ui-investigate-hero' });
  const form = h('form', 'ui-goal-form');
  const input = h('input', 'ui-command-input');
  input.type = 'search';
  input.placeholder = text('例: 敵を倒したときの報酬', 'For example: the reward for a kill');
  input.setAttribute('aria-label', text('調査対象', 'Search target'));
  plainTextInput(input, { enterKeyHint: 'search' });
  const submit = uiButton(text('調べる', 'Investigate'), { cls: 'ui-primary-action' });
  submit.type = 'submit';
  const searchIcon = uiIcon('investigate');
  if (searchIcon) form.append(searchIcon);
  form.append(input, submit);
  let activePreset = null;
  const setInvestigationInput = (value, preset = null) => {
    input.value = value;
    activePreset = preset && preset.id ? { id: preset.id, query: String(preset.query || value).trim() } : null;
  };
  input.addEventListener('input', () => {
    if (activePreset && input.value.trim() !== activePreset.query) activePreset = null;
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const q = input.value.trim();
    if (!q) { input.focus(); return; }
    const submission = activePreset && q === activePreset.query ? activePreset : q;
    rememberQuery(submission, app);
    runInvestigation(app, submission);
  });
  hero.body.append(h('h2', 'rs-ask', text('何を調べますか？', 'What do you want to find?')), form);
  const selectPreset = (preset) => {
    setInvestigationInput(preset.query, preset);
    rememberQuery(preset, app);
    runInvestigation(app, preset);
  };
  const presetLabels = new Map();
  const suggestions = h('div', 'ui-goal-suggestions');
  for (const preset of [
    { id: 'level', query: text('経験値が増える場所', 'where experience increases') },
    { id: 'network', query: text('通信している場所', 'network') },
    { id: 'gacha', query: text('ガチャの結果を決める処理', 'where gacha results are decided') },
  ]) {
    presetLabels.set(preset.id, preset.label || preset.query);
    suggestions.append(goalPresetButton(preset, 'ui-suggestion', () => selectPreset(preset)));
  }
  // REG-CONTROL-LANGUAGE (tests/ui/workbench-columns.browser.mjs): 13 purposes
  // leave one over in 2, 3 and 4 columns. In the three groups they belong to,
  // each column is a plate of its own and all of them end on one line.
  const commonGoals = h('div', 'ui-goal-suggestions ui-purpose-presets');
  const purposes = new Map();
  for (const group of PURPOSE_GROUPS) {
    const section = h('section', 'ui-purpose-section');
    const heading = h('h3', 'ui-purpose-group', text(...group.label));
    const plate = h('div', 'rs-group');
    heading.id = `purpose-${group.id}`;
    section.setAttribute('aria-labelledby', heading.id);
    section.append(heading, plate);
    purposes.set(group.id, plate);
    commonGoals.append(section);
  }
  for (const preset of [
    { id: 'hp', label: text('HP・体力', 'HP / health'), query: text('HPを書き換える処理', 'where HP is written') },
    { id: 'attack', label: text('攻撃力', 'Attack power'), query: text('攻撃力を決める・書き換える処理', 'where attack power is calculated or written') },
    { id: 'damage', label: text('ダメージ計算', 'Damage calculation'), query: text('ダメージを計算して適用する処理', 'where damage is calculated and applied') },
    { id: 'money', label: text(...GOAL_BUTTON_LABELS.money), query: text('所持金・コインを増減する処理', 'where money or coins are changed') },
    { id: 'battle-money', label: text('戦闘中のお金', 'Battle funds'), query: text('戦闘中のお金を増減する処理', 'where battle funds are changed') },
    { id: 'item', label: text(...GOAL_BUTTON_LABELS.item), query: text('アイテム・所持品を増減する処理', 'where inventory items are changed') },
    { id: 'level', label: text(...GOAL_BUTTON_LABELS.level), query: text('レベル・経験値を書き換える処理', 'where level or experience is written') },
    { id: 'score', label: text('スコア', 'Score'), query: text('スコアが増える処理', 'where score increases') },
    { id: 'medal', label: text('メダル', 'Medals'), query: text('メダルの所持数が増える処理', 'where the medal count increases') },
    { id: 'ads', label: text(...GOAL_BUTTON_LABELS.ads), query: text('広告表示を判定する処理', 'where ad display is checked') },
    { id: 'purchase', label: text(...GOAL_BUTTON_LABELS.purchase), query: text('アプリ内購入を確認する処理', 'where in-app purchases are checked') },
    { id: 'cooldown', label: text(...GOAL_BUTTON_LABELS.cooldown), query: text('クールダウンを判定する処理', 'where cooldown is checked') },
    { id: 'speed', label: text(...GOAL_BUTTON_LABELS.speed), query: text('移動速度を設定する処理', 'where movement speed is set') },
  ]) {
    presetLabels.set(preset.id, preset.label || preset.query);
    const chip = goalPresetButton(preset, 'ui-suggestion ui-purpose-chip', () => selectPreset(preset));
    const own = PURPOSE_GROUPS.find((group) => group.ids.includes(preset.id));
    chip.dataset.group = own?.id || 'other';
    purposes.get(chip.dataset.group).append(chip);
  }
  // The examples belong to the empty field: a phone shows them while it is in
  // use, and a moment longer so that a tap on one still lands.
  let leaving = 0;
  hero.root.addEventListener('focusin', (event) => {
    // Keep an open list in place during Tab or a tap, but never open it over a preset.
    clearTimeout(leaving);
    if (event.target === input) hero.root.classList.add('is-asking');
  });
  hero.root.addEventListener('focusout', () => { clearTimeout(leaving); leaving = setTimeout(() => hero.root.classList.remove('is-asking'), 250); }); // clock-ok: lets a tap land (UI only)
  if (isTruncatedWithoutFunctions(app)) hero.body.append(buildTruncatedGoalWarning());
  hero.body.append(suggestions, commonGoals);
let disposed = false;
if (!app.store?.get?.('fileInfo')) {
  s.body.append(noFileState(app));
  if (typeof app.listRecentDeltaBinaries === 'function') {
    const recentDeltaHost = h('div', 'ui-recent-delta-host');
    s.body.append(recentDeltaHost);
    const lastFilePromise = typeof app.analysisResume?.loadLastFile === 'function'
      ? Promise.resolve(app.analysisResume.loadLastFile()).catch(() => null)
      : Promise.resolve(null);
    Promise.all([
      Promise.resolve(app.listRecentDeltaBinaries({ onlyWithDelta: true, limit: 8 })),
      lastFilePromise,
    ]).then(([entries, saved]) => {
      if (disposed || !Array.isArray(entries) || !entries.length) return;
      const recentCard = card(text('最近のバイナリ（差分あり）', 'Recent binaries (with saved delta)'), {
        className: 'ui-recent-delta-card',
      });
      const list = h('div', 'ui-list');
      const savedFile = saved?.file || null;
      const savedName = savedFile?.name || saved?.name || '';
      const savedHash = String(saved?.sha256 || saved?.meta?.sha256 || saved?.binaryId || saved?.meta?.binaryId || '');
      for (const entry of entries.slice(0, 8)) {
        const name = String(entry?.name || entry?.filename || entry?.fileName || text('バイナリ', 'Binary'));
        const rawHash = String(entry?.sha256 || entry?.fingerprint || entry?.deltaKey || entry?.id || '');
        const fp = rawHash.slice(0, 12);
        const count = deltaCountOf(entry);
        const ts = formatRecentTime(entry?.lastOpenedAt ?? entry?.lastOpened ?? entry?.updatedAt ?? entry?.timestamp);
        const subParts = [
          fp ? fp : null,
          text(`${count}件の差分`, `${count} changes`),
          ts || null,
        ].filter(Boolean);
        const matchesSaved = Boolean(savedFile && (
          (savedHash && rawHash
            ? (savedHash === rawHash || rawHash.includes(savedHash) || savedHash.includes(rawHash))
            : (savedName && savedName === name))
        ));
        const instantBadge = matchesSaved
          ? h('span', 'ui-badge ui-badge-confirmed', text('すぐ再開', 'Instant resume'))
          : null;
        list.append(listRow({
          title: name,
          subtitle: subParts.join(' · '),
          meta: matchesSaved ? '' : text('ローカルファイルを再選択', 'Re-select local file'),
          badge: instantBadge,
          onClick: () => {
            if (matchesSaved && typeof app.openFile === 'function') {
              void app.openFile(savedFile, { restored: true });
              return;
            }
            toast(text(`「${name}」を選択すると前回の差分を自動で復元します。`, `Select "${name}" to restore its saved delta automatically.`));
            openFilePicker();
          },
        }));
      }
      recentCard.body.append(list);
      recentDeltaHost.replaceChildren(recentCard.root);
    }).catch(() => {});
  }
}
/* REG-UI-DESIGN-NOFILE: a search box that can only answer "open a file first"
   is a dead end, so without a file this screen offers just the ways to open
   one. The field still exists (deep links restore a query into it). */
if (app.store?.get?.('fileInfo')) s.body.append(hero.root);
let missionSection = null;
if (app.store?.get?.('fileInfo')) {
  const missionCard = card(null, { className: 'ui-mission-card' });
  missionSection = buildMissionSection(app, router, { signal: routeContext?.signal || null });
  missionCard.body.append(missionSection);
  s.body.append(missionCard.root);
}

  if (app.store?.get?.('fileInfo')) {
    // The name is what the button does; the line under it is what one gets.
    const scan = (id, label, gives, glyph, cls, onClick) => {
      const button = uiButton('', { cls: `ui-investigate-all ${cls}`.trim(), icon: glyph, ariaLabel: label, onClick });
      const words = h('span', 'rs-scan-words');
      const line = h('span', 'rs-scan-gives', gives);
      line.id = id;
      words.append(h('strong', null, label), line);
      button.querySelector('span')?.remove();
      button.append(words, h('span', 'ui-chevron', '›'));
      button.setAttribute('aria-describedby', id);
      return button;
    };
    const scans = h('div', 'rs-group rs-scans');
    scans.append(
      scan('scan-all-gives', text('ファイル全体を解析', 'Analyse the whole file'),
        text('主な目的をまとめて探し、結果に並べます', 'Looks for the main goals at once and lists them in Results'), 'results', '',
        () => requireFile(app, () => app.openOverview({
          onReport: () => { if (!disposed) router.navigate('/results'); },
        }))),
      // REG-3D-LEADS (tests/ui/graphics-leads.test.mjs): beside the whole-file
      // analysis that produces them, not among the twelve purposes.
      scan('scan-3d-gives', graphicsLeadsTitle(), text('立体の描画に関係する場所を探します', 'Looks for the places that draw in 3D'), 'goal-item', 'ui-investigate-3d',
        () => requireFile(app, () => showGraphicsLeads(app))),
    );
    suggestions.after(scans);
  }

  const initialQuery = route?.query?.get?.('q') || '';
  if (initialQuery) {
    setInvestigationInput(initialQuery, null);
    if (app.store?.get?.('fileInfo')) {
      rememberQuery(initialQuery, app);
      queueMicrotask(() => { if (!disposed) runInvestigation(app, initialQuery); });
    }
  }
  const recent = recentQueries(app);
  if (recent.length) {
    const past = h('section', 'rs-recent');
    const list = h('div', 'ui-list rs-group');
    past.append(h('h2', 'rs-recent-title', text('最近の調査', 'Recent investigations')), list);
    for (const item of recent) {
      const kindLabel = item.id
        ? (presetLabels.get(item.id) ? `${text('プリセット', 'Preset')}: ${presetLabels.get(item.id)}` : text('プリセット', 'Preset'))
        : text('自由入力', 'Free text');
      const row = listRow({
        title: item.query,
        meta: item.id ? presetLabels.get(item.id) || '' : '',
        onClick: () => { setInvestigationInput(item.query, item.id ? item : null); runInvestigation(app, item); },
      });
      row.setAttribute('aria-label', `${item.query} (${kindLabel})`);
      list.append(row);
    }
    // A question asked before is nearer than the guide to the first one.
    if (missionSection) s.body.insertBefore(past, s.body.lastElementChild);
    else s.body.append(past);
  }
  return { root: s.root, focus: () => input.focus(), dispose: () => { disposed = true; missionSection?._cleanupMission?.(); } };
}

function lowerBoundBigInt(array, value) {
  let lo = 0, hi = array.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (array[mid] < value) lo = mid + 1; else hi = mid;
  }
  return lo;
}

const VALID_EXPLORER_FILTERS = new Set(['all', 'saved', 'edited']);
const VALID_EXPLORER_SORTS = new Set(['address', 'name', 'size', 'size-asc', 'priority']);

function resolveFunctionStart(app, rawAddr) {
  if (rawAddr == null || rawAddr === '') return null;
  let big;
  try { big = BigInt(rawAddr); } catch { return null; }
  try {
    const fn = app?.symbols?.functionAt?.(big);
    if (fn?.start != null) return BigInt(fn.start);
    const start = app?.symbols?.functionStartAt?.(big);
    if (start != null) return BigInt(start);
  } catch { recordFallback('product-base:catch_L1242'); }
  return big;
}

export function collectEditedFunctions(app) {
  const map = new Map();
  const touch = (rawAddr, reason, commentText = null, preferComment = false) => {
    const start = resolveFunctionStart(app, rawAddr);
    if (start == null) return;
    const key = start.toString();
    let entry = map.get(key);
    if (!entry) {
      entry = { addr: start, reasons: new Set(), comment: null };
      map.set(key, entry);
    }
    entry.reasons.add(reason);
    if (commentText) {
      if (!entry.comment || preferComment) entry.comment = String(commentText).trim();
    }
  };
  const notes = app?.notes;
  if (notes) {
    if (notes.names instanceof Map) {
      for (const [k, v] of notes.names) {
        if (v) touch(k, 'rename');
      }
    } else if (typeof notes.nameEntries === 'function') {
      for (const item of notes.nameEntries() || []) {
        if (item?.name) touch(item.addr, 'rename');
      }
    }
    if (notes.comments instanceof Map) {
      for (const [k, v] of notes.comments) {
        if (!v) continue;
        const start = resolveFunctionStart(app, k);
        let isStart = false;
        try { isStart = start != null && BigInt(k) === start; } catch { isStart = false; }
        touch(k, 'comment', v, isStart);
      }
    }
    if (notes.vars instanceof Map) {
      for (const [k, v] of notes.vars) {
        if (!v) continue;
        const sep = String(k).indexOf(':');
        if (sep > 0) touch(String(k).slice(0, sep), 'var');
      }
    }
    if (notes.types instanceof Map) {
      for (const [k, v] of notes.types) {
        if (!v) continue;
        const sep = String(k).indexOf(':');
        if (sep > 0) touch(String(k).slice(0, sep), 'type');
      }
    }
  }
  const patchList = typeof app?.patches?.list === 'function' ? app.patches.list() : [];
  if (Array.isArray(patchList)) {
    for (const patch of patchList) {
      if (patch?.addr != null) touch(patch.addr, 'patch');
    }
  }
  return map;
}

function sortFunctionItems(items, sortMode, app, editedMap = null) {
  if (!Array.isArray(items) || items.length <= 1) return items;
  const mode = VALID_EXPLORER_SORTS.has(sortMode) ? sortMode : 'address';
  const compareAddr = (a, b) => {
    try {
      const aa = BigInt(a.addr);
      const bb = BigInt(b.addr);
      return aa < bb ? -1 : aa > bb ? 1 : 0;
    } catch { return 0; }
  };
  if (mode === 'address') {
    items.sort(compareAddr);
    return items;
  }
  if (mode === 'name') {
    items.sort((a, b) => {
      const an = String(a.name || '').toLowerCase();
      const bn = String(b.name || '').toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      return compareAddr(a, b);
    });
    return items;
  }
  if (mode === 'size' || mode === 'size-asc') {
    items.sort((a, b) => explorerIndex.compareFunctionSize(a, b, mode === 'size-asc') || compareAddr(a, b));
    return items;
  }
  if (mode === 'priority') {
    const edited = editedMap || collectEditedFunctions(app);
    const scoreOf = (item) => {
      let score = Number.isFinite(Number(item?.priority ?? item?.score)) ? Number(item.priority ?? item.score) : 0;
      try {
        const big = BigInt(item.addr);
        if (app?.bookmarks?.has?.(big)) score += 1000;
        if (edited.has(big.toString())) score += 500;
      } catch { recordFallback('product-base:catch_L1347'); }
      return score + explorerIndex.functionSizePriority(item);
    };
    items.sort((a, b) => {
      const diff = scoreOf(b) - scoreOf(a);
      return diff !== 0 ? diff : compareAddr(a, b);
    });
  }
  return items;
}

// REG-REPEAT-FUNCTION-QUERY (tests/library-code.test.mjs): setPosterImage
// has only three hits among 39,211 folded addresses on TsumTsum. The index
// already owns exact decimal keys. Avoid rebuilding a BigInt set per search.
export function libraryQueryFilter(query, folded) {
  if (!folded?.size) return {};
  return query ? { foldedKeys: folded } : { excludeSet: folded };
}

async function matchingFunctionItems(app, query, options = {}) {
  const q = String(query || '').trim();
  const sortMode = VALID_EXPLORER_SORTS.has(options?.sort) ? options.sort : 'address';
  const offset = Number.isSafeInteger(options?.offset) && options.offset >= 0 ? options.offset : 0;
  const limit = Number.isSafeInteger(options?.limit) && options.limit > 0 ? options.limit : 200;
  if (typeof explorerIndex.queryFunctionsFast === 'function') {
    try {
      let prioritySet = options?.prioritySet || null;
      let savedSet = options?.savedSet || null;
      let editedSet = options?.editedSet || null;
      if (sortMode === 'priority') {
        if (!savedSet) {
          savedSet = new Set();
          for (const bm of bookmarkListOf(app)) {
            if (bm?.addr != null) {
              try { savedSet.add(BigInt(bm.addr).toString()); } catch { recordFallback('product-base:catch_L1374'); }
            }
          }
        }
        if (!editedSet) {
          editedSet = new Set(collectEditedFunctions(app).keys());
        }
        if (!prioritySet) {
          prioritySet = new Set([...savedSet, ...editedSet]);
        }
      }
      const fast = await explorerIndex.queryFunctionsFast(app, q, {
        ...options,
        offset,
        limit,
        sort: sortMode,
        prioritySet,
        savedSet,
        editedSet,
      });
      if (Array.isArray(fast)) return fast;
      if (fast && Array.isArray(fast.items)) {
        const rows = fast.items;
        const total = Number.isSafeInteger(fast.total) && fast.total >= 0 ? fast.total : rows.length;
        const next = offset + rows.length < total ? offset + rows.length : null;
        Object.defineProperty(rows, 'queryPage', {
          value: { offset, limit, returned: rows.length, total:fast.complete === false ? null : total, next },
          enumerable: false,
          configurable: true,
        });
        Object.defineProperty(rows, 'completeness', {
          value: fast.complete === false ? 'partial' : 'complete',
          enumerable: false,
          configurable: true,
        });
        const fastReason = fast.reason || fast.truncationReason || fast.status?.reason || (fast.complete === false ? 'function-discovery-incomplete' : null);
        if (fastReason) {
          Object.defineProperty(rows, 'truncationReason', {
            value: fastReason,
            enumerable: false,
            configurable: true,
          });
        }
        if (Number.isSafeInteger(fast.excludedCount)) {
          Object.defineProperty(rows, 'hiddenCount', {
            value: fast.excludedCount,
            enumerable: false,
            configurable: true,
          });
        }
        return rows;
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
    }
  }
  const items = await explorerIndex.queryFunctions(app, q, options);
  if (Array.isArray(items) && sortMode !== 'address') {
    sortFunctionItems(items, sortMode, app);
  }
  return items;
}
function sectionItems(app, query) {
  const q = String(query || '').trim().toLowerCase();
  const descriptor = productDescriptor(app.store.get('fileInfo'), app.currentSlice?.());
  return (descriptor.regions || []).filter((r) => !q || String(r.name || r.section || '').toLowerCase().includes(q)).map((r) => ({
    name: r.section || r.name, addr: r.vmAddr, size: r.size, region: r,
  }));
}

// The file-backed range stays authoritative for navigation. A zero-fill
// section also has a virtual size; show both without changing its mapping.
export function explorerSectionRow(app, router, item) {
  return sectionIndexRow(item, () => {
    // A zero-fill or empty region has no file bytes. selectRegion owns the
    // explanation; a second Code navigation would try the same unreadable VA.
    const region = item.region;
    if (region.zerofill || region.size === 0n) {
      app.selectRegion(region, { silent: true });
      return;
    }
    openProductSection(app, router, region);
  });
}

export function sectionIndexRow(item, onSelect) {
  const row = listRow({ title: item.name, subtitle: addressText(item.addr), meta: (item.size ?? 0).toLocaleString() + ' bytes', onClick: onSelect });
  indexRow(row, { name: row.querySelector('.ui-list-row-title'), address: row.querySelector('.ui-list-row-subtitle'), size: row.querySelector('.ui-list-row-meta') });
  if (item.region.zerofill && item.region.declaredSize != null) {
    const meta = row.querySelector('.ui-list-row-meta');
    const file = text('ファイル', 'File') + ': ' + item.size + ' B';
    const vm = 'VM: ' + item.region.declaredSize + ' B';
    meta.classList.add('ui-section-size-pair');
    meta.replaceChildren(h('span', null, file), h('span', null, vm));
    meta.title = file + ' / ' + vm;
  }
  return row;
}

async function stringItems(app, query, options = {}) {
  const signal = options?.signal;
  const onProgress = typeof options?.onProgress === 'function' ? options.onProgress : null;
  let rows = await app.ensureStrings(onProgress);
  if (signal?.aborted) {
    const err = new Error('Aborted');
    err.name = 'AbortError';
    throw err;
  }
  const q = String(query || '').trim();
  let result = await explorerIndex.queryStrings(rows || [], query, options);
  if (q && rows && rows.complete === false && typeof app.continueStrings === 'function') {
    const offset = Number.isSafeInteger(options?.offset) ? options.offset : 0;
    const limit = Number.isSafeInteger(options?.limit) ? options.limit : 200;
    while (rows && rows.complete === false && !signal?.aborted) {
      const hasEnough = result.length >= limit && result.queryPage?.next != null;
      if (hasEnough) break;
      const prevLen = rows.length;
      const prevBytes = rows.scannedBytes ?? 0;
      const prevRegions = rows.scannedRegions ?? 0;
      const nextRows = await app.continueStrings(onProgress);
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (!nextRows) break;
      rows = nextRows;
      result = await explorerIndex.queryStrings(rows, query, options);
      if (rows.length === prevLen && (rows.scannedBytes ?? 0) === prevBytes && (rows.scannedRegions ?? 0) === prevRegions) break;
    }
  }
  return result;
}
function snapshotCollection(col) {
  if (col instanceof Map) return { kind: 'map', entries: [...col.entries()] };
  if (Array.isArray(col)) return { kind: 'array', length: col.length };
  return null;
}

function matchesCollectionSnapshot(col, snap) {
  if (!snap) return true;
  if (snap.kind === 'map') {
    if (!(col instanceof Map) || col.size !== snap.entries.length) return false;
    for (let i = 0; i < snap.entries.length; i++) {
      const [k, v] = snap.entries[i];
      if (!col.has(k) || col.get(k) !== v) return false;
    }
    return true;
  }
  if (snap.kind === 'array') {
    return Array.isArray(col) && col.length === snap.length;
  }
  return true;
}

let cachedClassesRef = null;
let cachedClassEntities = null;
let classEntitiesWasmRev = 0;

function invalidateClassEntitiesCache() {
  classEntitiesWasmRev += 1;
  cachedClassesRef = null;
  cachedClassEntities = null;
}

if (typeof globalThis.document?.addEventListener === 'function') {
  globalThis.document.addEventListener('hex:wasm-analysis-updated', invalidateClassEntitiesCache);
}

function getClassEntities(app) {
  const classes = app.fields?.classes || app.objcModel?.classes || null;
  const swiftTypes = app.swiftModel?.types || app.swiftRuntime?.types || null;
  const il2cppTypes = app.il2cppModel?.types || app.il2cpp?.types || null;
  const symbols = app.symbols || null;
  const symbolsGen = symbols?.gen ?? null;
  let cxxRtti = null;
  let unifiedMeta = null;
  let objcMethods = null;
  try { cxxRtti = app.v6Workbench?.getCxxRtti?.() || null; } catch { cxxRtti = null; }
  try { unifiedMeta = app.v6Workbench?.getUnifiedMetadata?.() || null; } catch { unifiedMeta = null; }
  try { objcMethods = app.v6Workbench?.getObjcMethods?.() || null; } catch { objcMethods = null; }
  const isJapanese = ja();

  if (
    cachedClassesRef
    && cachedClassesRef.classes === classes
    && matchesCollectionSnapshot(classes, cachedClassesRef.classesSnap)
    && cachedClassesRef.swift === swiftTypes
    && matchesCollectionSnapshot(swiftTypes, cachedClassesRef.swiftSnap)
    && cachedClassesRef.il2cpp === il2cppTypes
    && matchesCollectionSnapshot(il2cppTypes, cachedClassesRef.il2cppSnap)
    && cachedClassesRef.symbols === symbols
    && cachedClassesRef.symbolsGen === symbolsGen
    && cachedClassesRef.cxxRtti === cxxRtti
    && cachedClassesRef.unifiedMeta === unifiedMeta
    && cachedClassesRef.objcMethods === objcMethods
    && matchesCollectionSnapshot(objcMethods, cachedClassesRef.objcMethodsSnap)
    && cachedClassesRef.wasmRev === classEntitiesWasmRev
    && cachedClassesRef.isJapanese === isJapanese
    && cachedClassEntities
  ) {
    return cachedClassEntities;
  }

  const cxxClasses = symbols ? findCxxClasses(symbols) : null;

  const items = [];
  const seen = new Set();

  const swiftNameSet = new Set();
  const swiftBridgeByName = new Map();
  if (Array.isArray(swiftTypes)) {
    for (const t of swiftTypes) {
      const qn = t?.qualifiedName || t?.fullName || (t?.moduleName && t?.name ? `${t.moduleName}.${t.name}` : null);
      if (qn) swiftNameSet.add(qn);
      if (t?.name) swiftNameSet.add(t.name);
      if (t?.typeName) swiftNameSet.add(t.typeName);
    }
  }

  if (classes) {
    const entries = (classes instanceof Map)
      ? classes.entries()
      : Array.isArray(classes)
        ? classes.filter((c) => c != null).map((c) => [c?.name, c])
        : Object.entries(classes);
    for (const [name, info] of entries) {
      if (!name) continue;
      const strName = String(name);
      const swiftBridge = demangleSwiftObjcBridgeName(strName);
      if (swiftBridge && (swiftNameSet.has(swiftBridge) || swiftNameSet.has(swiftBridge.split('.').at(-1)))) {
        swiftBridgeByName.set(swiftBridge, { rawName: strName, info });
        swiftBridgeByName.set(swiftBridge.split('.').at(-1), { rawName: strName, info });
        continue;
      }
      const keyPrefix = swiftBridge ? 'swift:' : 'objc:';
      if (seen.has(keyPrefix + strName)) continue;
      seen.add(keyPrefix + strName);
      const methods = objcClassMethods(info).length;
      const ivars = (info?.ivars?.length || 0);
      const superName = info?.superName || info?.superclass || '';
      const metaParts = [swiftBridge
        ? text('Swift クラス（ObjC ブリッジ）', 'Swift Class (ObjC Bridge)')
        : text('Objective-C クラス', 'Objective-C Class')];
      if (swiftBridge && swiftBridge !== strName) metaParts.push(swiftBridge);
      if (methods) metaParts.push(text(`${methods} メソッド`, `${methods} method${methods === 1 ? '' : 's'}`));
      if (ivars) metaParts.push(text(`${ivars} フィールド`, `${ivars} field${ivars === 1 ? '' : 's'}`));
      if (superName) metaParts.push(text(`${superName} を継承`, `extends ${superName}`));
      items.push({
        name: strName,
        normalizedName: (swiftBridge ? `${strName} ${swiftBridge}` : strName).toLowerCase(),
        kind: swiftBridge ? 'swift' : 'objc',
        methods,
        ivars,
        superName,
        meta: metaParts.join(' · '),
        addr: info?.addr ?? info?.address ?? null,
      });
    }
  }

  if (Array.isArray(swiftTypes)) {
    for (const t of swiftTypes) {
      const name = t?.qualifiedName || t?.fullName || (t?.moduleName && t?.name ? `${t.moduleName}.${t.name}` : (t?.name || t?.typeName));
      if (!name || seen.has('swift:' + name)) continue;
      seen.add('swift:' + name);
      const bridge = swiftBridgeByName.get(name) || (t?.name ? swiftBridgeByName.get(t.name) : null);
      const kindLabel = t.kind === 'struct'
        ? text('Swift 構造体', 'Swift Struct')
        : t.kind === 'enum'
          ? text('Swift 列挙型', 'Swift Enum')
          : (bridge ? text('Swift クラス（ObjC ブリッジ）', 'Swift Class (ObjC Bridge)') : text('Swift クラス', 'Swift Class'));
      const fields = t.fields?.length || bridge?.info?.ivars?.length || 0;
      const methods = swiftTypeMethods(t, bridge?.info).length;
      const metaParts = [kindLabel];
      if (methods) metaParts.push(text(`${methods} メソッド`, `${methods} method${methods === 1 ? '' : 's'}`));
      if (fields) metaParts.push(text(`${fields} フィールド`, `${fields} field${fields === 1 ? '' : 's'}`));
      items.push({
        name: String(name),
        normalizedName: String(name).toLowerCase(),
        kind: 'swift',
        methods,
        ivars: fields,
        meta: metaParts.join(' · '),
        addr: t?.address ?? t?.addr ?? bridge?.info?.addr ?? null,
      });
    }
  }

  const cxxRttiClasses = Array.isArray(cxxRtti?.classes)
    ? cxxRtti.classes
    : (cxxRtti?.classes instanceof Map ? [...cxxRtti.classes.values()] : []);
  const virtualLabel = (count) => text(`仮想関数 ${count.toLocaleString()}`, `${count.toLocaleString()} virtual function${count === 1 ? '' : 's'}`);
  if (Array.isArray(cxxClasses)) {
    const virtuals = new Map();
    for (const c of cxxRttiClasses) {
      const name = c?.className || c?.name;
      if (name && !virtuals.has(name)) virtuals.set(name, cxxVirtualCount(c));
    }
    for (const c of cxxClasses) {
      const name = c?.name;
      if (!name || seen.has('cxx:' + name)) continue;
      seen.add('cxx:' + name);
      const metaParts = [text('C++ クラス（RTTI / vtable）', 'C++ Class (RTTI/vtable)')];
      const mCount = virtuals.get(name) || 0;
      if (mCount) metaParts.push(virtualLabel(mCount));
      if (c.vtable != null) metaParts.push('vtable ' + addressText(c.vtable));
      else if (c.typeinfo != null) metaParts.push('typeinfo ' + addressText(c.typeinfo));
      items.push({
        name: String(name),
        normalizedName: String(name).toLowerCase(),
        kind: 'cxx',
        methods: mCount,
        meta: metaParts.join(' · '),
        addr: c.vtable ?? c.typeinfo ?? c.typeName ?? null,
      });
    }
  }

  if (Array.isArray(il2cppTypes)) {
    for (const t of il2cppTypes) {
      const name = t?.name || t?.fullName;
      if (!name || seen.has('il2cpp:' + name)) continue;
      seen.add('il2cpp:' + name);
      const metaParts = [text('IL2CPP 型', 'IL2CPP Type')];
      if (t.namespace) metaParts.push(t.namespace);
      items.push({
        name: String(name),
        normalizedName: String(name).toLowerCase(),
        kind: 'il2cpp',
        meta: metaParts.join(' · '),
        addr: t?.addr ?? t?.address ?? null,
      });
    }
  }

  for (const c of cxxRttiClasses) {
    const name = c?.className || c?.name;
    if (!name || seen.has('cxx:' + name)) continue;
    seen.add('cxx:' + name);
    const metaParts = [text('C++ クラス（RTTI）', 'C++ Class (RTTI)')];
    const mCount = cxxVirtualCount(c);
    if (mCount) metaParts.push(virtualLabel(mCount));
    const vtableAddr = c?.vtableVas?.[0]?.va ?? c?.vtableVa ?? c?.vtable ?? c?.rttiVa ?? c?.typeinfoVa ?? c?.typeinfo ?? null;
    if (vtableAddr != null) metaParts.push('vtable ' + addressText(vtableAddr));
    items.push({
      name: String(name),
      normalizedName: String(name).toLowerCase(),
      kind: 'cxx',
      methods: mCount,
      meta: metaParts.join(' · '),
      addr: vtableAddr,
    });
  }

  if (unifiedMeta && typeof unifiedMeta === 'object') {
    const unifiedCollections = [
      { list: unifiedMeta.classes, defaultKind: 'cxx' },
      { list: unifiedMeta.types, defaultKind: 'cxx' },
      { list: unifiedMeta.objcClasses, defaultKind: 'objc' },
      { list: unifiedMeta.cxxClasses, defaultKind: 'cxx' },
      { list: unifiedMeta.swiftTypes, defaultKind: 'swift' },
    ];
    for (const col of unifiedCollections) {
      const list = Array.isArray(col.list)
        ? col.list
        : (col.list instanceof Map ? [...col.list.values()] : (col.list && typeof col.list === 'object' ? Object.values(col.list) : []));
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const name = entry.className || entry.name || entry.fullName;
        if (!name) continue;
        const rawKind = String(entry.language || entry.runtime || entry.kind || col.defaultKind).toLowerCase();
        const kind = rawKind.includes('objc') ? 'objc' : rawKind.includes('swift') ? 'swift' : rawKind.includes('il2cpp') ? 'il2cpp' : 'cxx';
        if (seen.has(kind + ':' + name)) continue;
        seen.add(kind + ':' + name);
        const mCount = Array.isArray(entry.methods) ? entry.methods.length : (Number.isFinite(entry.methodCount) ? entry.methodCount : 0);
        const fCount = Array.isArray(entry.fields) ? entry.fields.length : (Array.isArray(entry.ivars) ? entry.ivars.length : 0);
        const label = kind === 'objc'
          ? text('Objective-C クラス', 'Objective-C Class')
          : kind === 'swift'
            ? text('Swift 型', 'Swift Type')
            : kind === 'il2cpp'
              ? text('IL2CPP 型', 'IL2CPP Type')
              : text('C++ クラス', 'C++ Class');
        const metaParts = [label];
        if (mCount) metaParts.push(text(`${mCount} メソッド`, `${mCount} method${mCount === 1 ? '' : 's'}`));
        if (fCount) metaParts.push(text(`${fCount} フィールド`, `${fCount} field${fCount === 1 ? '' : 's'}`));
        items.push({
          name: String(name),
          normalizedName: String(name).toLowerCase(),
          kind,
          methods: mCount,
          ivars: fCount,
          meta: metaParts.join(' · '),
          addr: entry.addr ?? entry.address ?? entry.vtableVa ?? entry.vtable ?? null,
        });
      }
    }
  }

  if (objcMethods) {
    const byClass = new Map();
    const rawList = Array.isArray(objcMethods)
      ? objcMethods
      : (Array.isArray(objcMethods.methods) ? objcMethods.methods : null);
    if (Array.isArray(objcMethods.classes)) {
      for (const c of objcMethods.classes) {
        if (!c || typeof c !== 'object') continue;
        const clsName = c.className || c.name;
        if (!clsName) continue;
        const key = String(clsName);
        const count = (Array.isArray(c.methods) ? c.methods.length : 0)
          + (Array.isArray(c.classMethods) ? c.classMethods.length : 0);
        const repAddr = c.methods?.[0]?.imp ?? c.classMethods?.[0]?.imp ?? null;
        const prev = byClass.get(key) || { count: 0, addr: null };
        prev.count += count;
        if (prev.addr == null && repAddr != null) prev.addr = repAddr;
        byClass.set(key, prev);
      }
    } else if (rawList) {
      for (const m of rawList) {
        const clsName = m?.className || m?.owner || m?.class;
        if (!clsName) continue;
        const key = String(clsName);
        const prev = byClass.get(key) || { count: 0, addr: null };
        prev.count += 1;
        if (prev.addr == null && (m?.imp != null || m?.addr != null || m?.address != null)) {
          prev.addr = m.imp ?? m.addr ?? m.address;
        }
        byClass.set(key, prev);
      }
    } else if (objcMethods instanceof Map) {
      for (const [k, v] of objcMethods.entries()) {
        if (!k) continue;
        const count = Array.isArray(v) ? v.length : (Number.isFinite(v?.count) ? v.count : 1);
        byClass.set(String(k), { count, addr: v?.[0]?.imp ?? v?.[0]?.addr ?? v?.addr ?? null });
      }
    } else if (objcMethods.byClass instanceof Map) {
      for (const [k, v] of objcMethods.byClass.entries()) {
        if (!k) continue;
        const count = Array.isArray(v) ? v.length : 1;
        byClass.set(String(k), { count, addr: v?.[0]?.imp ?? v?.[0]?.addr ?? null });
      }
    } else if (typeof objcMethods === 'object') {
      const mapObj = (objcMethods.byClass && typeof objcMethods.byClass === 'object') ? objcMethods.byClass : objcMethods;
      const excludedKeys = new Set(['methods', 'byClass', 'classes', 'methodsByIMP', 'stats', 'completeness', 'truncated']);
      for (const [k, v] of Object.entries(mapObj)) {
        if (!k || excludedKeys.has(k)) continue;
        const count = Array.isArray(v) ? v.length : (Number.isFinite(v?.count) ? v.count : 0);
        if (count > 0) byClass.set(String(k), { count, addr: v?.[0]?.imp ?? v?.[0]?.addr ?? v?.addr ?? null });
      }
    }
    for (const [name, info] of byClass.entries()) {
      if (seen.has('objc:' + name)) continue;
      seen.add('objc:' + name);
      const metaParts = [text('Objective-C クラス', 'Objective-C Class')];
      if (info.count) metaParts.push(text(`${info.count} メソッド`, `${info.count} methods`));
      items.push({
        name,
        normalizedName: name.toLowerCase(),
        kind: 'objc',
        methods: info.count,
        meta: metaParts.join(' · '),
        addr: info.addr,
      });
    }
  }

  if (symbols?.dwarfTypes instanceof Map) {
    for (const [name, def] of symbols.dwarfTypes) {
      if (!name || !Array.isArray(def?.fields) || !def.fields.length) continue;
      const label = def.kind === 'union' ? text('共用体', 'Union') : text('構造体', 'Struct');
      const count = def.fields.length;
      items.push({
        name, kind: 'dwarf', ivars: count, methods: 0, addr: null,
        normalizedName: [name, ...def.fields.map(f => f.name)].join(' ').toLowerCase(),
        meta: ['DWARF ' + label, sizeText(def.byteSize), text(`${count} フィールド`, `${count} field${count === 1 ? '' : 's'}`)].join(' · '),
      });
    }
  }

  cachedClassesRef = {
    classes, classesSnap: snapshotCollection(classes),
    swift: swiftTypes, swiftSnap: snapshotCollection(swiftTypes),
    il2cpp: il2cppTypes, il2cppSnap: snapshotCollection(il2cppTypes),
    symbols, symbolsGen,
    cxxRtti, unifiedMeta,
    objcMethods, objcMethodsSnap: snapshotCollection(objcMethods),
    wasmRev: classEntitiesWasmRev, isJapanese,
  };
  cachedClassEntities = items;
  return items;
}

export function classItems(app, query) {
  const q = String(query || '').trim().toLowerCase();
  const all = getClassEntities(app);
  if (!q) return all;
  const list = [];
  for (const item of all) {
    if (item.normalizedName.includes(q)) {
      list.push(item);
    }
  }
  return list;
}

/**
 * True while the class list can be missing rows, so that its length is a floor.
 * REG-INDEX-RESULT-COUNT (tests/issue-bainary-L5-canonical-counts.test.mjs):
 * C++ classes join when the automatic analysis ends, and a list cut at the
 * limit of the RTTI reader (50,000 classes) stays cut afterwards.
 */
export function classesIncomplete(app) {
  if (app.getAutoAnalysisState?.()?.staged?.status === 'running') return true;
  try { return app.v6Workbench?.getCxxRtti?.()?.truncated === true; } catch { return true; }
}

const EMPTY_DATA_LIST = Object.freeze([]);
const DATA_GLOBAL_LIMIT = 400;
const DATA_REFERENCE_LIMIT = 10000;
let cachedDataRef = null;
let cachedDataEntities = null;

function getDataEntities(app) {
  const regions = app.store?.get?.('regions') || EMPTY_DATA_LIST;
  const symbols = app.symbols || null;
  const symbolsGen = symbols?.gen ?? null;
  const program = app.program || null;
  const structs = app.structs || app.types?.structs || EMPTY_DATA_LIST;
  const schemas = app.schemas || app.store?.get?.('schemas') || EMPTY_DATA_LIST;
  const isJapanese = ja();

  if (
    cachedDataRef
    && cachedDataRef.regions === regions
    && matchesCollectionSnapshot(regions, cachedDataRef.regionsSnap)
    && cachedDataRef.symbols === symbols
    && cachedDataRef.symbolsGen === symbolsGen
    && cachedDataRef.program === program
    && cachedDataRef.structs === structs
    && matchesCollectionSnapshot(structs, cachedDataRef.structsSnap)
    && cachedDataRef.schemas === schemas
    && matchesCollectionSnapshot(schemas, cachedDataRef.schemasSnap)
    && cachedDataRef.isJapanese === isJapanese
    && cachedDataEntities
  ) {
    return cachedDataEntities;
  }

  const items = [];
  const seen = new Set();
  const dataRegions = regions.filter((r) => r && !r.exec && (r.read || r.write));

  if (app.symbols) {
    try {
      const globals = findGlobals(app.symbols, app.program || null, regions, {
        limit: DATA_GLOBAL_LIMIT, referenceLimit: DATA_REFERENCE_LIMIT,
      });
      if (globals.length >= DATA_REFERENCE_LIMIT || (globals.length === DATA_GLOBAL_LIMIT && globals.every(g => g.named))) {
        Object.defineProperty(items, 'atLeast', { value: true });
      }
      for (const g of globals) {
        if (!g) continue;
        const name = g.readable || (g.addr != null ? addressText(g.addr) : 'global');
        if (seen.has('global:' + g.addr)) continue;
        seen.add('global:' + g.addr);
        const metaParts = [text('グローバル変数', 'Global Variable')];
        if (g.region) metaParts.push(g.region);
        if (g.refs != null && g.refsComplete !== false) metaParts.push(text(`${g.refs} か所から参照`, `${g.refs} refs`));
        else if (g.refs != null && g.refs > 0) metaParts.push(text(`少なくとも ${g.refs} か所から参照`, `at least ${g.refs} refs`));
        else if (g.relationSupported === false || g.relationComplete === false) metaParts.push(text('参照範囲は未確定', 'reference coverage unknown'));
        items.push({
          name: String(name),
          normalizedName: (String(name) + ' ' + (g.region || '')).toLowerCase(),
          kind: 'global',
          named: g.named !== false,
          region: g.region || '',
          refCount: g.refs != null && (g.refsComplete !== false || g.refs > 0)
            ? String(g.refs) + (g.refsComplete === false ? '+' : '') : '',
          addr: g.addr,
          meta: metaParts.join(' · '),
        });
      }
    } catch { recordFallback('product-base:catch_L1779'); }
  }


  if (Array.isArray(structs) || (structs instanceof Map)) {
    const list = structs instanceof Map ? structs.values() : structs;
    for (const s of list) {
      const name = s?.name;
      if (!name || seen.has('struct:' + name)) continue;
      seen.add('struct:' + name);
      const fieldCount = s.fields?.length || s.members?.length || 0;
      const metaParts = [text('構造体', 'Struct')];
      if (s.size) metaParts.push(sizeText(s.size));
      if (fieldCount) metaParts.push(text(`${fieldCount} メンバー`, `${fieldCount} members`));
      items.push({
        name: String(name),
        normalizedName: String(name).toLowerCase(),
        kind: 'struct',
        addr: s.addr ?? null,
        meta: metaParts.join(' · '),
      });
    }
  }


  if (Array.isArray(schemas)) {
    for (const sch of schemas) {
      if (!sch) continue;
      const files = sch.files?.join(', ') || '';
      const name = files || (sch.loader != null ? addressText(sch.loader) : 'table');
      if (seen.has('table:' + name)) continue;
      seen.add('table:' + name);
      const cols = sch.best?.columns || 0;
      const metaParts = [text('復元データ表', 'Recovered Schema')];
      if (cols) metaParts.push(text(`${cols} 列`, `${cols} columns`));
      items.push({
        name: String(name),
        normalizedName: (String(name) + ' ' + files).toLowerCase(),
        kind: 'table',
        addr: sch.loader ?? null,
        meta: metaParts.join(' · '),
      });
    }
  }

  for (const r of dataRegions) {
    const name = r.section || r.name || r.id;
    const regionKey = 'region:' + (r.segment ? `${r.segment},` : '') + name + '@' + (r.vmAddr ?? r.id ?? '');
    if (!name || seen.has(regionKey)) continue;
    seen.add(regionKey);
    const metaParts = [text('データ領域', 'Data Region')];
    const displaySize = r.declaredSize ?? r.size;
    if (displaySize) metaParts.push(sizeText(displaySize));
    items.push({
      name: String(name),
      normalizedName: String(name).toLowerCase(),
      kind: 'region',
      addr: r.vmAddr,
      meta: metaParts.join(' · '),
    });
  }

  cachedDataRef = { regions, regionsSnap: snapshotCollection(regions), symbols, symbolsGen, program, structs, structsSnap: snapshotCollection(structs), schemas, schemasSnap: snapshotCollection(schemas), isJapanese };
  cachedDataEntities = items;
  return items;
}

let cachedNamedGlobalsRef = null;
let cachedNamedGlobalEntities = null;

// REG-ELF-DATA-GLOBALS (PR #10074 U19/U27): cached named-only global list for
// Explorer & Omnibox search. Uses `namedOnly: true, includeRefs: false` so
// queries match symbols past the 400-item Explorer cap without scanning
// `program.refCount` / `hotDataAddresses` on every keystroke.
function getNamedGlobalEntities(app) {
  const regions = app?.store?.get?.('regions') || EMPTY_DATA_LIST;
  const symbols = app?.symbols || null;
  if (!symbols) return new Map();
  const symbolsGen = symbols.gen ?? null;
  const renameSize = symbols.renames instanceof Map
    ? symbols.renames.size
    : (symbols.renames && typeof symbols.renames === 'object' ? Object.keys(symbols.renames).length : 0);
  // REG-ELF-DATA-GLOBALS (PR #10074 A->B-3): real SymbolIndex bumps `gen` on
  // every rename; when a mock omits `gen`, fingerprint renames so in-place
  // edits still invalidate the cache without extra cost on real binaries.
  const renameSig = symbolsGen == null && renameSize > 0
    ? (symbols.renames instanceof Map
      ? [...symbols.renames.entries()].map(([k, v]) => `${k}=${v}`).join('\0')
      : Object.entries(symbols.renames).map(([k, v]) => `${k}=${v}`).join('\0'))
    : null;
  const isJapanese = ja();
  if (
    cachedNamedGlobalsRef
    && cachedNamedGlobalsRef.regions === regions
    && cachedNamedGlobalsRef.symbols === symbols
    && cachedNamedGlobalsRef.symbolsGen === symbolsGen
    && cachedNamedGlobalsRef.renameSize === renameSize
    && cachedNamedGlobalsRef.renameSig === renameSig
    && cachedNamedGlobalsRef.isJapanese === isJapanese
    && cachedNamedGlobalEntities
  ) {
    return cachedNamedGlobalEntities;
  }
  const items = new Map();
  try {
    const label = text('グローバル変数', 'Global Variable');
    const globals = findGlobals(symbols, null, regions, {
      limit: Number.MAX_SAFE_INTEGER,
      namedOnly: true,
      includeRefs: false,
    });
    for (const g of globals) {
      if (g.named === false || g.addr == null) continue;
      const name = String(g.readable || addressText(g.addr));
      items.set(String(g.addr), {
        name,
        normalizedName: (name + ' ' + (g.region || '')).toLowerCase(),
        kind: 'global',
        named: true,
        region: g.region || '',
        addr: g.addr,
        meta: g.region ? `${label} · ${g.region}` : label,
      });
    }
  } catch { recordFallback('product-base:catch_dataItems_extra'); }
  cachedNamedGlobalsRef = { regions, symbols, symbolsGen, renameSize, renameSig, isJapanese };
  cachedNamedGlobalEntities = items;
  return items;
}

export function dataItems(app, query) {
  const q = String(query || '').trim().toLowerCase();
  const all = getDataEntities(app);
  // #10273: the 400-row reference-count preview is not the named
  // symbol index. Merge the cached tail for the unfiltered list too.
  const list = [];
  if (all.atLeast) Object.defineProperty(list, 'atLeast', { value: true });
  const seenGlobalAddrs = new Set();
  const namedGlobals = getNamedGlobalEntities(app);
  // #10273 (reg-elf-data-globals): a reference past the 400-name
  // preview can still have a symbol. Keep the count and filter by its name.
  for (const row of all) {
    const named = row.named === false && namedGlobals.get(String(row.addr));
    const item = named ? { ...row, named: true, name: named.name, normalizedName: named.normalizedName } : row;
    if (item.normalizedName.includes(q)) {
      list.push(item);
      if (item.kind === 'global' && item.addr != null) seenGlobalAddrs.add(String(item.addr));
    }
  }
  for (const item of namedGlobals.values()) {
    if (!item.normalizedName.includes(q)) continue;
    const key = String(item.addr);
    if (seenGlobalAddrs.has(key)) continue;
    seenGlobalAddrs.add(key);
    list.push(item);
  }
  return list;
}

let cachedExternalDescriptor = null;
let cachedExternalItems = null;

function getExternalEntities(app) {
  const slice = app.currentSlice?.();
  const fileInfo = app.store?.get?.('fileInfo');
  // REG-EXPLORER-IMPORTS (tests/ui/explorer-query-regressions.mjs):
  // the compatibility slice supplies dylib paths. Its normalized counterpart
  // supplies import owners, but only for the selected slice of a fat Mach-O.
  const platform = app.backend?.platformInfo;
  const selected = platform?.platform?.selectedSliceIndex ?? (fileInfo?.slices?.length === 1 ? 0 : null);
  const active = app.store?.get?.('sliceIndex') ?? fileInfo?.slices?.indexOf(slice);
  const source = platform?.normalizedDyldTruth && selected != null && selected >= 0 && selected === active ? platform : fileInfo;
  const descriptorImports = source?.productDescriptor?.imports ?? slice?.descriptor?.imports
    ?? slice?.info?.descriptor?.imports ?? slice?.info?.imports;
  const symbols = app.symbols;
  const symbolsGen = symbols?.gen ?? null;
  const program = app.program || null;
  const isJapanese = ja();
  if (
    cachedExternalDescriptor
    && cachedExternalDescriptor.fileInfo === fileInfo
    && cachedExternalDescriptor.slice === slice
    && cachedExternalDescriptor.symbols === symbols
    && cachedExternalDescriptor.symbolsGen === symbolsGen
    && cachedExternalDescriptor.descriptorImports === descriptorImports
    && matchesCollectionSnapshot(descriptorImports, cachedExternalDescriptor.descriptorSnap)
    && cachedExternalDescriptor.imports === symbols?.imports
    && matchesCollectionSnapshot(symbols?.imports, cachedExternalDescriptor.importsSnap)
    && cachedExternalDescriptor.program === program
    && cachedExternalDescriptor.isJapanese === isJapanese
    && cachedExternalItems
  ) {
    return cachedExternalItems;
  }
  const descriptor = productDescriptor(source, slice);
  const items = [];
  const libraries = new Map();
  for (const name of descriptor.dependencies) {
    const row = { name, normalizedName:name.toLowerCase(), kind:'dylib',
      meta:text('依存ライブラリ', 'Dependency Library'), addr:null, count:0 };
    libraries.set(name, row);
    items.push(row);
  }

  const byName = new Map();
  const addImport = (imp, fromIndex = false) => {
    const rawName = typeof imp === 'string' ? imp : imp?.name;
    if (!rawName) return;
    const name = String(imp.readable || rawName);
    const owners = byName.get(rawName) ?? new Map();
    let library = imp.library || null;
    // Never transfer an unqualified stub to one of two same-named imports.
    if (!library && fromIndex && owners.size) {
      if (owners.size > 1) return;
      library = owners.keys().next().value;
    }
    const sites = Array.isArray(imp.sites) ? imp.sites : [];
    const site = sites.find(s => s?.kind === 'indirect-symbol-stub') ?? sites.find(s => s?.address != null);
    const addr = safeNonNegativeBigInt(imp.addr ?? imp.address ?? site?.address);
    const prior = owners.get(library);
    if (prior) {
      if (prior.addr == null && addr != null) prior.addr = addr;
      return;
    }
    const row = { name, normalizedName:(name + ' ' + rawName).toLowerCase(), kind:'import',
      meta:library || imp.framework || text('インポート関数', 'Imported API'), addr, library };
    if (imp.calls) row.meta += text(` · ${imp.calls} か所から呼出`, ` · ${imp.calls} calls`);
    items.push(row);
    owners.set(library, row);
    byName.set(rawName, owners);
    const parent = libraries.get(library);
    if (parent) parent.count++;
  };
  for (const imp of descriptor.imports) addImport(imp);
  if (Array.isArray(symbols?.imports)) {
    for (const imp of symbols.imports) addImport(imp, true);
  }
  const inventory = symbols?.symbolCount && typeof symbols.symbolList === 'function'
    ? importInventory(symbols, typeof program?.callCountOf === 'function' ? program : null)
    : null;
  for (const imp of inventory?.imports ?? []) addImport(imp, true);
  cachedExternalDescriptor = { fileInfo, slice, symbols, symbolsGen, imports:symbols?.imports,
    importsSnap:snapshotCollection(symbols?.imports), descriptorImports,
    descriptorSnap:snapshotCollection(descriptorImports), program, isJapanese };
  cachedExternalItems = { items, indexMayBeLimited: !!inventory?.mayBeLimited };
  return cachedExternalItems;
}

export function externalItems(app, query, library = null) {
  return filterExternalItems(getExternalEntities(app).items, query, library);
}

function filterExternalItems(all, query, library) {
  const q = String(query || '').trim().toLowerCase();
  if (library != null) return all.filter(item => item.library === library && item.normalizedName.includes(q));
  if (!q) return all;
  const list = [];
  for (const item of all) {
    if (item.normalizedName.includes(q)) {
      list.push(item);
    }
  }
  return list;
}

function renderExplorer(app, router, route, routeContext = {}) {
  const normalizedScope = route.params.scope === 'types' ? 'classes' : route.params.scope;
  const scope = EXPLORER_SCOPES.some((x) => x.id === normalizedScope) ? normalizedScope : 'functions';
  const s = screen(text('索引', 'Explorer'), {
    id: 'explorer',
  });
  s.root.dataset.scope = scope;
  let view = readIndexView();
  applyIndexDensity(view);
  if (!app.store?.get?.('fileInfo')) {
    s.body.append(noFileState(app));
    return { root: s.root };
  }
  const controls = h('div', 'ui-explorer-controls');
  const scopes = tabs(EXPLORER_SCOPES, scope, (id) => router.navigate('/explorer/' + id), { panelId: 'ui-explorer-panel', label: text('索引の種類', 'Explorer categories') });
  scopes.classList.add('ui-scope-tabs');
  scopes.setAttribute('aria-label', text('索引の種類', 'Explorer categories'));
  for (const button of scopes.querySelectorAll('button')) button.classList.add('ui-scope');
  const search = h('input', 'ui-search-field');
  search.type = 'search'; search.placeholder = scope === 'functions' ? text('関数を検索', 'Find function') : text('名前・文字列・アドレス', 'Name or address');
  search.setAttribute('aria-label', text('索引を検索', 'Search explorer'));
  plainTextInput(search, { enterKeyHint: 'search' });
  const restored = routeContext.restoredState;
  search.value = restored?.query ?? route.query.get('q') ?? '';
  const pageSize = 200;
  let pageLimit = Number.isSafeInteger(restored?.limit) && restored.limit >= pageSize ? restored.limit : pageSize;
  let queryOffset = Number.isSafeInteger(restored?.offset) && restored.offset >= 0 ? restored.offset : 0;
  let pendingVirtualState = restored?.virtual ?? null;
  const resumedFilter = app.uiResume?.explorerFilter;
  const initialFilter = restored?.filterMode
    ?? (restored?.savedOnly ? 'saved' : null)
    ?? (VALID_EXPLORER_FILTERS.has(route.query.get('filter')) ? route.query.get('filter') : null)
    ?? (view.openFilter !== 'last' ? view.openFilter : null)
    ?? (VALID_EXPLORER_FILTERS.has(resumedFilter) ? resumedFilter : 'all');
  let filterMode = scope === 'functions' && VALID_EXPLORER_FILTERS.has(initialFilter) ? initialFilter : 'all';
  const resumedSort = app.uiResume?.explorerSort;
  const initialSort = restored?.sortMode ?? (view.openSort !== 'last' ? view.openSort : null) ?? (VALID_EXPLORER_SORTS.has(resumedSort) ? resumedSort : 'address');
  let sortMode = VALID_EXPLORER_SORTS.has(initialSort) ? initialSort : 'address';
  let hideLibrary = app.uiResume?.explorerHideLibrary !== false;
  let sortSelect = null;
  const searchRow = h('div', 'ui-explorer-search-row');
  searchRow.append(search);
  const columns = bindIndexColumns(s.root, scope, () => view);
  let segments = null;
  let filterToggle = null;
  const syncFilterChips = () => {
    if (!segments) return;
    segments.set('all', text('すべて', 'All'), 0, filterMode === 'all');
    segments.set('saved', text('保存済み', 'Saved'), bookmarkListOf(app).length, filterMode === 'saved');
    segments.set('edited', text('編集済み', 'Edited'), collectEditedFunctions(app).size, filterMode === 'edited');
    // On a phone the filter is folded away: its button says that one is on.
    filterToggle?.classList.toggle('is-on', filterMode !== 'all');
  };
  let folders = null;
  const setHideLibrary = (next) => {
    if (hideLibrary === Boolean(next)) return;
    hideLibrary = Boolean(next);
    queryOffset = 0; pageLimit = pageSize;
    pendingVirtualState = null;
    app.setUiResume?.({ explorerHideLibrary: hideLibrary });
    syncFilterChips();
    void update();
  };
  const setFilterMode = (next) => {
    if (!VALID_EXPLORER_FILTERS.has(next) || filterMode === next) return;
    filterMode = next;
    if (folders) folders.root.hidden = next !== 'saved';
    queryOffset = 0; pageLimit = pageSize;
    pendingVirtualState = null;
    app.setUiResume?.({ explorerFilter: filterMode });
    syncFilterChips();
    void update();
  };
  const setSort = (next) => {
    if (!VALID_EXPLORER_SORTS.has(next)) return;
    sortMode = next;
    if (sortSelect) sortSelect.value = next;
    queryOffset = 0; pageLimit = pageSize;
    pendingVirtualState = null;
    app.setUiResume?.({ explorerSort: sortMode });
    void update();
  };
  if (scope !== 'functions') searchRow.append(indexViewButton(app, scope));
  controls.append(tabRail(scopes), searchRow);
  let classTreeBar = null;
  let syncClassTreeAction = null;
  if (scope === 'classes') {
    classTreeBar = h('div', 'ui-explorer-filter-bar ui-explorer-class-tree-bar');
    const classTreeBtn = uiButton(text('クラスツリーを開く', 'Open Class Tree'), {
      cls: 'ui-secondary-action ui-class-tree-btn',
      onClick: () => requireFile(app, () => openClassTreeFromProduct(app)),
    });
    classTreeBar.append(classTreeBtn);
    syncClassTreeAction = () => {
      let hasTree = false;
      try { hasTree = Boolean(app.v6Workbench?.getVirtualTree?.()); } catch { hasTree = false; }
      classTreeBar.hidden = !hasTree;
    };
    syncClassTreeAction();
    controls.append(classTreeBar);
  }
  if (scope === 'functions') {
    const filterBar = h('div', 'ui-explorer-filter-bar');
    filterBar.id = 'ui-function-filters';
    const toggle = filterToggle = uiButton(text('絞り込み', 'Filters'), {
      cls: 'ui-secondary-action ui-filter-toggle',
      onClick: () => toggle.setAttribute('aria-expanded', String(controls.classList.toggle('is-expanded'))),
    });
    toggle.setAttribute('aria-controls', filterBar.id);
    toggle.setAttribute('aria-expanded', String(!!restored?.expanded));
    controls.classList.toggle('is-expanded', !!restored?.expanded);
    searchRow.append(toggle);
    // REG-UI-EXPLORER-FILTERS (tests/ui/design-refresh.browser.mjs): five
    // buttons looked alike, but only three of them exclude each other. Those
    // three are one control; the library switch stands beside its count.
    segments = filterSegments(text('表示する関数', 'Functions to list'), [
      { id: 'all', cls: '', onSelect: () => setFilterMode('all') },
      { id: 'saved', cls: 'ui-saved-filter-chip', onSelect: () => setFilterMode('saved') },
      { id: 'edited', cls: 'ui-edited-filter-chip', onSelect: () => setFilterMode('edited') },
    ]);
    sortSelect = h('select', 'ui-explorer-sort');
    sortSelect.setAttribute('aria-label', text('並び順', 'Sort functions'));
    for (const [val, lbl] of [
      ['address', text('アドレス順', 'Address')],
      ['name', text('名前順', 'Name')],
      ['size', text('大きい順', 'Size ↓')],
      ['size-asc', text('小さい順', 'Size ↑')],
      ['priority', text('優先度順', 'Priority')],
    ]) {
      const opt = h('option', null, lbl);
      opt.value = val;
      if (val === sortMode) opt.selected = true;
      sortSelect.append(opt);
    }
    sortSelect.addEventListener('change', () => setSort(sortSelect.value));
    syncFilterChips();
    filterBar.append(segments.root, sortSelect, indexViewButton(app, scope, {
      library: () => hideLibrary, setLibrary: setHideLibrary, sort: () => sortMode, setSort,
    }));
    controls.append(filterBar);
    folders = createBookmarkFoldersBar(app, () => { queryOffset = 0; pageLimit = pageSize; pendingVirtualState = null; void update(); });
    folders.root.hidden = filterMode !== 'saved';
    controls.append(folders.root);
  }
  // Do not eagerly read file bytes while scrolling the virtual index.
  if (scope === 'data') controls.append(uiButton(text('初期値を見る', 'Show initial values'), {
    cls:'ui-secondary-action', onClick:() => requireFile(app, () => showGlobals(app)),
  }));
  s.body.append(controls);
  const content = tabPanel(scopes, 'ui-explorer-content');
  s.body.append(content);
  let disposed = false;
  let virtual = null;
  let querySerial = 0;
  const fallbackRouteController = routeContext.signal ? null : new AbortController();
  const routeSignal = routeContext.signal || fallbackRouteController.signal;
  const queryScope = createChildTaskScope(routeSignal);

  const showRows = (items, renderRow, emptyText, emptyAction = null, measureHeight = indexRowHeight, word = null) => {
    // REG-INDEX-INPUT-TURN: read the density before replacing any rows.
    // Reading computed style between the count and the list forces style
    // calculation on a partially populated result.
    const rowHeight = items?.length || pendingVirtualState ? measureHeight() : 0;
    const output = document.createDocumentFragment();
    // The reader may keep scrolling the old page while Load more is pending.
    if (pendingVirtualState && virtual) {
      pendingVirtualState = virtual.getState();
      // Another row height (「表示」): stay at the same row.
      pendingVirtualState.scrollTop = Math.round(pendingVirtualState.scrollTop * rowHeight / virtual.rowHeight);
    }
    const retain = word && !pendingVirtualState && virtual?.root.hidden &&
      virtual.functionWindow?.refresh(items, renderRow, rowHeight);
    if (!retain) { virtual?.dispose(); virtual = null; }
    const page = items?.queryPage;
    let foot = null;
    let more = null;
    if (page) {
      foot = indexFoot();
      const status = h('p', 'ui-hint ui-index-range');
      status.setAttribute('role', 'status');
      const start = items.length ? page.offset + 1 : 0;
      const end = page.offset + items.length;
      const total = Number.isSafeInteger(page.total) && page.total >= 0 ? page.total : null;
      const continuation = Number.isSafeInteger(page.next) && page.next > page.offset;
      const counts = scope === 'functions' ? getCanonicalCounts(app) : null;
      const label = counts ? functionCountLabel(counts.functions.countState, text, items.completeness === 'partial') : '';
      // REG-FUNCTION-COUNT-LABEL: on a wide window this line is the only one
      // left, so "1–200 / 128,695" next to 174,698 must say what it leaves out.
      const left = Number(items?.hiddenCount) || 0;
      const countSuffix = (left ? text(` · ライブラリ ${left.toLocaleString()} 件を除く`, ` · ${left.toLocaleString()} in libraries not shown`) : '') + (label ? ` · ${label}` : '');
      const allFunctions = counts?.functions?.discovered;
      const fileScope = Number.isSafeInteger(allFunctions) && allFunctions !== total
        ? text(` · ファイル内の検出関数 ${allFunctions.toLocaleString()} 件`, ` · ${allFunctions.toLocaleString()} functions indexed in file`) : '';
      if (label) status.dataset.countState = label;
      status.textContent = !items.length ? text('0 件', '0 results') + countSuffix : total != null
        ? text(`${start.toLocaleString()}–${end.toLocaleString()} / ${total.toLocaleString()} 件${countSuffix}`, `${start.toLocaleString()}–${end.toLocaleString()} of ${total.toLocaleString()} results${countSuffix}`)
        : text(`${start.toLocaleString()}–${end.toLocaleString()} 件${continuation ? '（続きがあります）' : ''}${countSuffix}`, `${start.toLocaleString()}–${end.toLocaleString()} results${continuation ? ' (more available)' : ''}${countSuffix}`);
      status.textContent += fileScope;
      output.append(status);
      if (continuation || page.offset > 0) {
        foot.root.append(indexPager({ page, size: pageSize, go: (offset) => { queryOffset = offset; pageLimit = pageSize; pendingVirtualState = null; void update(); } }));
      }
      if (scope === 'functions' && continuation) {
        more = uiButton(text('続きを読み込む', 'Load more'), {
          cls:'ui-secondary-action ui-explorer-more',
          onClick:() => {
            pendingVirtualState = virtual?.getState();
            pageLimit = items.length + pageSize;
            more.disabled = true;
            void update();
          },
        });
      }
    }
    const partialReason = items?.truncationReason || items?.status?.reason || null;
    if ((items?.completeness && items.completeness !== 'complete') || items?.complete === false) {
      const v6State = app?.v6Workbench?.getAutoAnalysisState?.() ?? null;
      const autoComplete = Boolean(
        (v6State?.status === 'done' || v6State?.staged?.status === 'done')
        && app?.store?.get?.('symbolsReady') !== false
      );
      const rawCodes = partialReason ? [partialReason] : (autoComplete ? [] : ['function-discovery-incomplete']);
      const codes = autoComplete
        ? rawCodes.filter((c) => !String(c).includes('function-discovery-incomplete') && c !== 'functions-partial')
        : rawCodes;
      if (codes.length > 0) {
        if (scope === 'strings') {
          const scannedRegs = Number(items?.scannedRegions ?? 0);
          const totalRegs = Number(items?.totalRegions ?? 0);
          const hasUnscanned = (Array.isArray(items?.unscannedRegions) && items.unscannedRegions.length > 0)
            || (totalRegs > 0 && scannedRegs < totalRegs);
          const canContinueStrings = hasUnscanned && typeof app.continueStrings === 'function';
          const lead = totalRegs > 0
            ? (hasUnscanned
              ? text(`一部の結果です（${scannedRegs}/${totalRegs} 領域を検索済み）。`, `Partial result (${scannedRegs}/${totalRegs} regions scanned).`)
              : text(`全領域を検索済み（${scannedRegs}/${totalRegs} 領域）。表示件数の上限により一部のみ表示しています。`, `Scanned all ${scannedRegs}/${totalRegs} regions; results capped by display limit.`))
            : '';
          output.append(statusNotice(codes, {
            lead,
            actionLabel: text('続きを調べる', 'Continue scanning'),
            onAction: canContinueStrings ? () => {
              Promise.resolve(app.continueStrings()).finally(() => void update());
            } : null,
          }));
        } else {
          const canContinue = codes.some((c) => String(c).includes('function-discovery-incomplete'))
            && (typeof app.discoverMoreFunctions === 'function' || typeof app.resumeDiscovery === 'function' || typeof app.ensureFunctions === 'function' || scope === 'functions');
          output.append(statusNotice(codes, {
            actionLabel: text('続きを調べる', 'Continue scanning'),
            onAction: canContinue ? () => {
              if (typeof app.discoverMoreFunctions === 'function') Promise.resolve(app.discoverMoreFunctions()).finally(() => void update());
              else if (typeof app.resumeDiscovery === 'function') Promise.resolve(app.resumeDiscovery()).finally(() => void update());
              else if (typeof app.ensureFunctions === 'function') Promise.resolve(app.ensureFunctions()).finally(() => void update());
              else void update();
            } : null,
          }));
        }
      }
    }
    if (!items || !Number(items.length)) {
      const q = String(search.value || '').trim();
      const fallbackAction = (!emptyAction && q)
        ? uiButton(text(`「${q}」を自動解析で探す`, `Auto-investigate "${q}"`), {
            cls: 'ui-primary-action',
            onClick: () => runInvestigation(app, q),
          })
        : emptyAction;
      output.append(emptyState(text('見つかりません', 'Nothing found'), emptyText, fallbackAction));
      content.replaceChildren(output);
      return;
    }
    // REG-INDEX-RESULT-COUNT (tests/ui/phone-status.browser.mjs): a class
    // search for "Layer" listed its hits without saying how many. Functions
    // state the total in the pager line, so only a search repeats it here.
    const query = search.value.trim();
    const counted = page ? (query && Number.isSafeInteger(page.total) ? page.total : null) : items.length;
    if (counted != null) {
      const atLeast = items.atLeast === true || (page != null && getCanonicalCounts(app).functions.countState !== 'complete');
      const note = h('p', 'ui-hint ui-complete-note ui-index-count', resultCountText(counted, text, { query, atLeast }));
      note.setAttribute('role', 'status');
      if (!page) note.dataset.resultCount = resultCountText(counted, text, { atLeast });
      (foot ? foot.words : output).append(note);
    }
    if (!retain) virtual = new VirtualList({ items, rowHeight, measureRowHeight: indexRowHeight, dense: rowHeight < 44, ariaLabel: text('索引の結果', 'Explorer results'), renderRow });
    // Column titles sort the table of functions; the others have one order.
    output.append(indexColumns(scope, scope === 'functions' ? { sort: sortMode, onSort: setSort } : {}));
    if (retain) {
      // The rows stay mounted. Publish fresh counts, controls and status
      // even if only the number of hidden library matches has changed.
      content.firstElementChild.replaceWith(output);
      virtual.root.hidden = false;
      content.append(foot.root);
      return foot.words;
    }
    if (word) virtual.functionWindow = functionWindow(app, word, virtual);
    output.append(virtual.root);
    if (more) {
      // Continue scrolling without replacing the first page. Keep page jumps for
      // distant addresses and stop automatically growing very large queries.
      const list = virtual.root;
      if (queryOffset === 0 && items.length < 2000) {
        more.classList.add('is-auto'); // the list goes on by itself
        output.append(more);
        list.addEventListener('scroll', () => {
          if (!more.disabled && list.isConnected && list.clientHeight > 0 &&
              list.scrollTop + list.clientHeight >= list.scrollHeight - 2 * indexRowHeight()) more.click();
        }, { passive: true });
      } else foot.root.insertBefore(more, foot.words.nextSibling);
    }
    if (foot) output.append(foot.root);
    content.replaceChildren(output);
    if (pendingVirtualState) { virtual.restoreState(pendingVirtualState); pendingVirtualState = null; }
    return foot?.words ?? null;
  };

  const showSearching = word => {
    if (pendingVirtualState && virtual) return;
    if (virtual?.functionWindow?.available(virtual, word)) {
      // Never leave old rows visible or interactive during an async query.
      const list = virtual.root;
      list.hidden = true;
      while (list.previousSibling) list.previousSibling.remove();
      while (list.nextSibling) list.nextSibling.remove();
      list.before(loadingState(text('索引を検索しています…', 'Searching index…')));
    } else {
      virtual?.dispose(); virtual = null;
      content.replaceChildren(loadingState(text('索引を検索しています…', 'Searching index…')));
    }
  };
  const indexSearch = bindIndexSearch(search, () => {
    queryOffset = 0; pageLimit = pageSize;
    pendingVirtualState = null;
    void update();
  }, 25, { eagerWholeInput: scope === 'functions' });
  if (scope === 'functions') search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || indexSearch.composing || filterMode !== 'all') return;
    const submitted = search.value.trim();
    if (!submitted) return;
    event.preventDefault();
    indexSearch.cancel();
    queryOffset = 0; pageLimit = pageSize; pendingVirtualState = null;
    void update(submitted);
  });
  const update = async (submitted = null) => {
    if (disposed) return;
    if (!app.store?.get?.('fileInfo')) {
      virtual?.dispose(); virtual = null;
      content.replaceChildren(noFileState(app));
      return;
    }
    // REG-UI-IME-REFRESH (tests/ui/design-refresh.browser.mjs): a symbol
    // import must not replace visible rows with an uncommitted query.
    // compositionend schedules one search against the latest data.
    if (indexSearch.composing) return;
    const signal = queryScope.spawn('explorer-query-replaced');
    const serial = ++querySerial;
    const current = () => !disposed && !indexSearch.composing && !routeSignal.aborted && !signal.aborted && serial === querySerial;
    const q = search.value.trim();
    const parsed = parseAddressInput(app, q, { allowBareSymbol: false });
    if (parsed != null && q) {
      showRows([{ addr: parsed }], (item) => listRow({ title: addressText(item.addr), subtitle: text('このアドレスへ移動', 'Jump to this address'), onClick: () => router.navigate('/code/' + item.addr.toString()) }), '');
      return;
    }
    if (scope === 'functions') {
      const editedMap = collectEditedFunctions(app);
      const bookmarkMap = new Map();
      for (const bm of bookmarkListOf(app)) {
        if (bm?.addr == null) continue;
        try { bookmarkMap.set(BigInt(bm.addr).toString(), bm); } catch { recordFallback('product-base:catch_L2211'); }
      }
      const previewClip = (val, max = 48) => {
        const sVal = String(val || '').replace(/\s+/g, ' ').trim();
        if (!sVal) return '';
        return sVal.length > max ? sVal.slice(0, max - 1) + '…' : sVal;
      };
      const makeEditedBadge = (keyStr) => {
        if (!editedMap.has(keyStr)) return null;
        const badge = h('span', 'ui-edited-badge');
        badge.title = text('編集済み', 'Edited');
        badge.setAttribute('aria-label', text('編集済み', 'Edited'));
        return badge;
      };
      /** What the reader wrote about it: the bookmark note, else the comment. */
      const memoOf = (addrBig, bm = null) => {
        const keyStr = addrBig.toString();
        return previewClip((bm || bookmarkMap.get(keyStr))?.note)
          || previewClip(editedMap.get(keyStr)?.comment || app.notes?.comment?.(addrBig));
      };
      const program = app.program;
      const callsOf = (addrBig) => {
        if (typeof program?.callCountOf !== 'function') return '—';
        try { return program.callCountOf(addrBig).toLocaleString() + (program.callsCapped ? '+' : ''); } catch { return '—'; }
      };
      const lookupSize = explorerIndex.functionSizeLookup(app);
      const fnSizeOf = (addrBig) => {
        try { return lookupSize(addrBig); }
        catch { recordFallback('product-base:catch_L2238'); }
        return { size:null };
      };
      const sizeLabel = item => {
        if (item.size != null) return item.size + ' B';
        if (item.estimatedSize != null) return '~' + item.estimatedSize + ' B';
        return sortMode === 'size' || sortMode === 'size-asc' ? text('サイズ未確定', 'Size unknown') : '';
      };

      const makeFnRowAction = (rowAddr, rowName, onToggled) => {
        const star = makeStarButton(app, rowAddr, rowName, {
          cls: 'ui-icon-action ui-star-btn ui-row-star',
          stopPropagation: true,
          onToggled,
        });
        const wrap = h('span', 'ui-row-actions');
        // REG-EXPLORER-PSEUDO (tests/ui/workbench-boundaries.browser.mjs):
        // bookmarks may also be data. Offer this action only for function starts.
        if (isFunctionStart(app, rowAddr)) {
          const label = text('疑似Cで開く', 'Open in Pseudo-C');
          const open = uiButton(text('疑似C', 'Pseudo-C'), {
            cls:'ui-secondary-action ui-row-pseudocode', ariaLabel:label,
            onClick:event => {
              event.stopPropagation();
              resetReadingMode(app.store.get('fileInfo'));
              openAddressTarget(app, router, rowAddr, { preferTab:'pseudocode' });
            },
          });
          open.title = label;
          wrap.append(open);
        }
        wrap.append(star);
        return wrap;
      };

      /**
       * One function: the same cells whether it is listed as a function, a
       * bookmark or an edit.
       * @param {any} item @param {{ title?: string, onToggled?: () => void, bookmark?: any, remark?: string }} options
       */
      const functionRow = (item, { title = prettyName(item.name) || item.name, onToggled = syncFilterChips, bookmark = null, remark = '' } = {}) => {
        const itemAddr = safeBigInt(item.addr);
        if (itemAddr == null) return listRow({ title: String(item?.name || '—'), subtitle: '' });
        const meta = sizeLabel(item);
        const row = listRow({
          title,
          subtitle: addressText(itemAddr),
          meta,
          badge: makeEditedBadge(itemAddr.toString()),
          action: makeFnRowAction(itemAddr, item.name, onToggled),
          onClick: () => openAddressTarget(app, router, itemAddr),
        });
        row.classList.add('ui-index-function');
        const inferred = view.inferred ? inferredForRow(app, item) : null;
        const memo = memoOf(itemAddr, bookmark);
        const tags = Array.isArray(bookmark?.tags) ? bookmark.tags.join(', ') : String(bookmark?.tag || '');
        const remarks = [view.memo && memo, tags, remark].filter(Boolean);
        const name = row.querySelector('.ui-list-row-title');
        if (inferred || remarks.length || bookmark) name?.replaceChildren(h('span', 'ui-fn-symbol', title));
        if (inferred) {
          row.classList.add('has-inferred');
          name?.append(h('span', 'ui-inferred-name', inferredText(inferred)));
        }
        if (bookmark) {
          // In the list of bookmarks the note is also where it is written.
          const note = uiButton(remarks.join(' · ') || text('メモ…', 'Note…'), {
            cls: remarks.length ? 'ui-row-note-btn ui-row-memo' : 'ui-row-note-btn is-empty',
            ariaLabel: [text('ブックマークメモを編集', 'Edit bookmark note'), memo].filter(Boolean).join(': '),
            onClick: (event) => { event.stopPropagation(); editBookmarkNote(app, itemAddr, item.name); },
          });
          note.title = text('ブックマークメモを編集', 'Edit bookmark note');
          name?.append(note);
        } else if (remarks.length) name?.append(h('span', 'ui-row-memo', remarks.join(' · ')));
        row.title = [title, inferred && inferredText(inferred), addressText(itemAddr), meta, ...remarks].filter(Boolean).join(' · ');
        if (isUnnamed(item.name)) row.classList.add('is-unnamed');
        // REG-EXPLORER-SIZE: the desktop size column and bar must use the
        // same bounded gap as the sort, including when a region ends first.
        const span = item.size ?? item.estimatedSize;
        const main = row.querySelector('.ui-list-row-main');
        let size = null;
        if (span != null && Number.isFinite(Number(span)) && span > 0) {
          const estimated = item.size == null;
          const bar = h('span', estimated ? 'ui-fn-size is-gap' : 'ui-fn-size');
          bar.title = (estimated ? text('推定サイズ ', 'Estimated size: ') : '') + span + ' B';
          bar.style.setProperty('--extent', Math.min(100, Math.log2(Number(span) + 1) * 6) + '%');
          size = h('span', 'nt-size mono', (estimated ? '~' : '') + span.toLocaleString() + ' B');
          main?.append(bar, size);
        } else if (sortMode === 'size' || sortMode === 'size-asc') {
          size = h('span', 'nt-size', text('サイズ未確定', 'Size unknown'));
          main?.append(size);
        }
        const calls = h('span', 'nt-calls', callsOf(itemAddr));
        main?.append(calls);
        return indexRow(row, { name, address: row.querySelector('.ui-list-row-subtitle'), size, calls,
          pseudocode: row.querySelector('.ui-row-pseudocode'), star: row.querySelector('.ui-row-star') });
      };

      if (filterMode === 'saved') {
        const ql = q.toLowerCase();
        const marks = bookmarkListOf(app);
        folders.refresh(marks);
        const saved = marks.filter((bm) => {
          if (!folders.matches(bm)) return false;
          const bAddr = safeBigInt(bm?.addr);
          if (bAddr == null) return false;
          const liveName = isFunctionStart(app, bAddr)
            ? (app.symbols?.nameAt?.(bAddr) || bm.name || functionName(app, bAddr))
            : (bm.name || bookmarkLabel(app, bAddr));
          if (!ql) return true;
          const tags = Array.isArray(bm?.tags) ? bm.tags.join(' ') : String(bm?.tag || '');
          const hay = [liveName, bm?.name, bm?.note, tags, addressText(bAddr)].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(ql);
        }).map((bm) => {
          const bAddr = safeBigInt(bm.addr);
          const liveName = isFunctionStart(app, bAddr)
            ? (app.symbols?.nameAt?.(bAddr) || bm.name || functionName(app, bAddr))
            : (bm.name || bookmarkLabel(app, bAddr));
          return { ...bm, addr: bAddr, name: liveName, ...fnSizeOf(bAddr) };
        });
        sortFunctionItems(saved, sortMode, app, editedMap);
        showRows(saved, (bm) => functionRow(bm, {
          title: bm.name || bookmarkLabel(app, safeBigInt(bm.addr)),
          bookmark: bm,
          onToggled: () => { syncFilterChips(); if (filterMode === 'saved') void update(); },
        }), folders.filtered() ? text('このフォルダに一致する関数はありません。', 'No function in this folder matches.')
          : text('一覧の ☆ を押すとここに入ります。', 'Press ☆ in a list to keep a function here.'));
        return;
      }

      if (filterMode === 'edited') {
        const ql = q.toLowerCase();
        const editedRows = [];
        for (const entry of editedMap.values()) {
          const eAddr = entry.addr;
          const eName = functionName(app, eAddr);
          const bmEntry = bookmarkMap.get(eAddr.toString());
          if (ql) {
            const hay = [eName, addressText(eAddr), entry.comment, bmEntry?.note].filter(Boolean).join(' ').toLowerCase();
            if (!hay.includes(ql)) continue;
          }
          editedRows.push({ addr: eAddr, name: eName, ...fnSizeOf(eAddr) });
        }
        sortFunctionItems(editedRows, sortMode, app, editedMap);
        showRows(editedRows, (item) => functionRow(item),
          text('名前・メモ・型・パッチを変えた関数がここに入ります。', 'Functions you rename, comment, type or patch are listed here.'));
        return;
      }

      const measureHeight = q && virtual && !pendingVirtualState
        ? indexHeightBeforeSearch(content.ownerDocument?.defaultView)
        : indexRowHeight;
      showSearching(q);
      try {
        let library = null;
        try { library = await libraryIndexFor(app, { signal }); } catch (err) { if (err?.name === 'AbortError') throw err; library = null; }
        if (!current()) return;
        const filter = libraryQueryFilter(q, hideLibrary ? library?.folded : null);
        const items = await matchingFunctionItems(app, q, { signal, offset: queryOffset, limit: pageLimit, sort: sortMode, ...filter });
        if (!current()) return;
        // Never open an earlier query if the user typed while the index yielded.
        if (submitted === q && search.value.trim() === q && items.length === 1
            && items.queryPage?.total === 1 && items.queryPage.offset === 0 && items[0]?.addr != null) {
          openAddressTarget(app, router, items[0].addr);
          return;
        }
        let hiddenCount = Number(items?.hiddenCount || 0);
        const libraryLabel = (addrBig) => {
          const info = library?.byAddr?.get(addrBig.toString());
          if (!isFoldable(info)) return '';
          return `${text('ライブラリ', 'Library')}: ${info.vendor}`;
        };
        const discoveryInProgress = app.store?.get?.('symbolsReady') === false
          || app.store?.get?.('fileLoading') === true
          || Boolean(app.functionsBusy);
        if (!items?.length && discoveryInProgress) {
          virtual?.dispose(); virtual = null;
          content.replaceChildren(loadingState(text('関数一覧をバックグラウンドで復元しています…', 'Recovering functions in the background…')));
          const pending = app.analysisBaseSymbolsReady || app.functionsBusy;
          if (pending && typeof pending.then === 'function') {
            Promise.resolve(pending).then(() => { if (!disposed && !routeSignal.aborted && scope === 'functions') void update(); }, () => {});
          }
          return;
        }
        // REG-SOURCE-LIST-MALFORMED-ROWS (#10280): guard the remark lookup before constructing the row.
        const words = showRows(items, (item) => {
          const address = safeNonNegativeBigInt(item?.addr);
          if (address == null) return listRow({ title: String(item?.name || '—'), subtitle: '—' });
          return functionRow(item, { remark: libraryLabel(address) });
        },
          hiddenCount ? text(`ライブラリに ${hiddenCount.toLocaleString()} 件あります。`, `${hiddenCount.toLocaleString()} matches are in libraries.`) : text('関数名がまだ復元されていない可能性があります。', 'Function names may not be recovered yet.'),
          hiddenCount
            ? uiButton(text('ライブラリも表示', 'Show libraries'), { cls: 'ui-secondary-action', onClick: () => setHideLibrary(false) })
            // A word that is not a function name is often in a string: offer that search.
            : (q ? uiButton(text(`「${q}」を文字列から探す`, `Search strings for "${q}"`), { cls: 'ui-secondary-action', onClick: () => router.navigate('/explorer/strings?q=' + encodeURIComponent(q)) }) : null), measureHeight, q);
        if (q) explorerIndex.prioritizeIndexPaint(app, signal, content.ownerDocument);
        if (words && library?.total) {
          words.prepend(h('p', 'ui-function-breakdown', functionBreakdown(app, library, text)));
          if (q && hiddenCount) words.append(h('p', 'ui-library-hidden-note', text(`ライブラリの ${hiddenCount.toLocaleString()} 件を非表示`, `${hiddenCount.toLocaleString()} library matches hidden`)));
          // The split into own and library code needs the owner of each class.
          if (library.ownerMetadataIncomplete) words.append(noteButton(
            text('所有クラス情報を復元できていないため、ライブラリの内訳は暫定です。', 'Library counts are provisional because class ownership is not yet available.'),
            { label: text('内訳は暫定です', 'Provisional counts'), warning: true }));
          if (library.folded?.size && (!q || hiddenCount || !hideLibrary)) words.append(uiButton(
            hideLibrary ? text('ライブラリも表示', 'Show libraries') : text('ライブラリを隠す', 'Hide libraries'),
            { cls: 'ui-link-action ui-library-filter-chip', onClick: () => setHideLibrary(!hideLibrary) }));
        }
      } catch (err) {
        if (err?.name !== 'AbortError' && current()) { virtual?.dispose(); virtual = null; content.replaceChildren(errorState(text('検索できませんでした', 'Search failed'), String(err?.message || err))); }
      }
      return;
    }
    if (scope === 'sections') {
      const items = sectionItems(app, q);
      showRows(items, (item) => explorerSectionRow(app, router, item), text('表示できるセクションがありません。', 'No sections are available.'));
      return;
    }
    const makeAddrRowAction = (rawAddr, label, refLabel = '') => {
      if (rawAddr == null) return null;
      let big;
      try { big = BigInt(rawAddr); } catch { return null; }
      const wrap = h('span', 'ui-row-actions');
      const xrefBtn = refsButton(refLabel, () => requireFile(app, () => showXrefs(app, big)));
      const star = makeStarButton(app, big, label || bookmarkLabel(app, big), {
        cls: 'ui-icon-action ui-star-btn ui-row-star',
        stopPropagation: true,
      });
      wrap.append(xrefBtn, star);
      return wrap;
    };
    if (scope === 'external') {
      const library = route.query.get('library');
      const external = getExternalEntities(app);
      const items = filterExternalItems(external.items, q, library);
      // On a narrow table every system library would read "/System/Library/…":
      // the folder is its own span so the file name can stand alone there.
      const namedPath = (row, name) => {
        const cut = String(name || '').lastIndexOf('/') + 1;
        const title = row.querySelector('.ui-list-row-title');
        if (title && cut > 0 && cut < name.length) { title.title = name; title.replaceChildren(h('span', 'ui-path-folder', name.slice(0, cut)), name.slice(cut)); }
        return row;
      };
      showRows(items, (item) => {
        if (item.kind === 'dylib') {
          return namedPath(addressRow(listRow({
            title:item.name,
            subtitle:text(`${item.count} シンボル ›`, `${item.count} symbols ›`),
            onClick:() => router.navigate('/explorer/external?library=' + encodeURIComponent(item.name)),
          })), item.name);
        }
        const row = addressRow(listRow({
          title:item.name,
          subtitle:item.addr != null ? addressText(item.addr) : text('アドレス不明', 'No address'),
          action:item.addr != null ? makeAddrRowAction(item.addr, item.name) : null,
          onClick:item.addr != null ? () => { void openDataOrXrefTarget(app, router, item.addr, { label:item.name }); } : null,
        }));
        row.title = item.name + ' · ' + item.meta;
        return row;
      }, library && !q
        ? text('このライブラリに対応するシンボルを特定できませんでした。', 'No symbols could be attributed to this library.')
        : text('外部ライブラリ情報がありません。', 'No external library information is available.'));
      if (library) {
        const back = uiButton(text('‹ すべての外部API', '‹ All external APIs'), {
          cls:'ui-secondary-action', onClick:() => router.navigate('/explorer/external'),
        });
        const header = h('div', 'ui-import-library');
        const label = h('span', null, library.split('/').pop() + ' (' + items.length.toLocaleString() + ')');
        label.title = library;
        header.append(back, label);
        content.prepend(header);
      }
      // REG-IMPORT-LIMIT-LABEL: descriptor rows are not capped here; the
      // supplementary symbol-index pass is bounded and may have missed rows.
      if (external.indexMayBeLimited) {
        const limit = h('p', 'ui-import-limit', text('一部のみ表示', 'Partial list'));
        limit.append(noteButton(text(
          '索引から補ったインポートには件数上限があります。一部が表示されていない可能性があります。',
          'The supplemental import index reached a limit. Some imports may be missing.',
        ), { warning: true }));
        content.append(limit);
      }
      return;
    }
    if (scope === 'strings') {
      virtual?.dispose(); virtual = null;
      const loadingEl = loadingState(text('文字列を集めています…', 'Collecting strings…'));
      content.replaceChildren(loadingEl);
      try {
        const items = await stringItems(app, q, {
          signal,
          offset: queryOffset,
          limit: pageSize,
          onProgress: (p) => {
            if (!current() || !p?.totalRegions) return;
            const msgEl = loadingLabel(loadingEl);
            if (msgEl) msgEl.textContent = text(`文字列を走査しています…（${p.regionIndex + 1}/${p.totalRegions} 領域）`, `Scanning strings… (${p.regionIndex + 1}/${p.totalRegions} regions)`);
          },
        });
        if (!current()) return;
        const scannedRegs = Number(items?.scannedRegions ?? 0);
        const totalRegs = Number(items?.totalRegions ?? 0);
        const hasUnscanned = items?.complete === false && ((Array.isArray(items?.unscannedRegions) && items.unscannedRegions.length > 0) || (totalRegs > 0 && scannedRegs < totalRegs));
        const emptyMsg = hasUnscanned
          ? text(`未走査の領域があります（${scannedRegs}/${totalRegs} 領域を検索済み）。「続きを調べる」で残りを走査できます。`, `Unscanned regions remain (${scannedRegs}/${totalRegs} scanned). Use Continue scanning to search remaining regions.`)
          : (items?.complete === false
            ? text('走査上限に達したため一部の文字列のみ検索しました。', 'Scan limit reached; only partial strings were searched.')
            : text('文字列が見つかりません（全領域を走査済み）。', 'No strings were found (all regions scanned).'));
        showRows(items, (item) => {
          const unmapped = isUnmappedFileRegion(item.region);
          const fileOff = unmapped ? unmappedStringFileOffset(item) : null;
          const sectionName = item.region?.section || item.region?.name || '';
          const subtitle = unmapped
            ? [fileOff != null ? text(`ファイル内 +0x${fileOff.toString(16).toUpperCase()}`, `file +0x${fileOff.toString(16).toUpperCase()}`) : text('未マップ', 'not mapped')].filter(Boolean).join(' · ')
            : addressText(item.addr);
          const shown = visibleStringText(item.text);
          return addressRow(listRow({
            title: shown.text,
            meta: sectionName,
            subtitle: shown.suspicious ? [subtitle, text('文字化けの可能性', 'May not be text')].filter(Boolean).join(' · ') : subtitle,
            action: unmapped ? null : makeAddrRowAction(item.addr, bookmarkLabel(app, item.addr)),
            onClick: unmapped ? null : () => { void openDataOrXrefTarget(app, router, item.addr, { region: item.region, label: item.text }); },
          }));
        }, emptyMsg);
      } catch (err) {
        if (err?.name !== 'AbortError' && current()) { virtual?.dispose(); virtual = null; content.replaceChildren(errorState(text('文字列を表示できません', 'Could not show strings'), String(err && err.message || err))); }
      }
      return;
    }
    if (scope === 'classes') {
      try { app._syncAutoReportWasmAnalysis?.(); } catch { recordFallback('product-base:catch_L2454'); }
      syncClassTreeAction?.();
      let items = classItems(app, q);
      // REG-RELOAD-CLASSES (tests/reload-resume.test.mjs): right after a reload
      // "No class information" was shown for a file with 13,000 classes.
      const reading = app.classInfoPending?.() === true;
      if (reading && !items.length) {
        virtual?.dispose(); virtual = null;
        content.replaceChildren(loadingState(text('クラスの情報を読み直しています…', 'Reading the class information again…')));
        return;
      }
      if (reading || classesIncomplete(app)) items = Object.defineProperty(items.slice(), 'atLeast', { value: true });
      showRows(items, (item) => {
        const row = listRow({
          title: item.name,
          subtitle: item.meta,
          onClick: () => requireFile(app, () => showClass(app, item.name, item.kind)),
        });
        row.title = [item.name, item.meta].filter(Boolean).join(' · ');
        return indexRow(row, { name: row.querySelector('.ui-list-row-title'), kind: row.querySelector('.ui-list-row-subtitle') });
      }, text('クラス情報がありません。', 'No class information is available.'));
      // The namespace / class folder tree used to be reachable only from a chip
      // inside the search sheet. It belongs with the classes it organises.
      const virtualTree = app.v6Workbench?.getVirtualTree?.();
      if (reading) {
        content.append(h('p', 'ui-hint ui-complete-note', text('C++ のクラスを読み直しています。終わると件数が増えます。', 'C++ classes are being read again. The count grows when that is done.')));
      } else if ((!virtualTree || typeof virtualTree.getChildren !== 'function') && current() && app.store?.get?.('fileInfo') && typeof app.openOverview === 'function') {
        // The tree is built by the whole-app analysis. Say so, and offer it.
        const entry = h('div', 'ui-class-tree-entry');
        entry.append(
          h('span', null, text('クラスツリーは全体の解析後に使えます', 'The class tree needs the whole-app analysis')),
          noteButton(text('名前空間・クラスごとに関数をまとめた一覧です。', 'It groups the functions by namespace and class.')),
          uiButton(text('全体を解析する', 'Analyse the app'), { cls: 'ui-secondary-action', onClick: () => app.openOverview() }),
        );
        content.prepend(entry);
      }
      return;
    }
    if (scope === 'data') {
      const items = dataItems(app, q);
      // #10273: reuse the initial-value sheet's labels for visible rows.
      // Virtual rows are replaced on scroll. Never publish an old file's
      // value or apply it to a row that was recycled during the read.
      const labels = new Map();
      let queued = new Map();
      let loading = false;
      const file = app.backend?.file ?? app.store.get('file');
      const slice = app.store.get('sliceIndex');
      const valid = () => current() && file === (app.backend?.file ?? app.store.get('file')) && slice === app.store.get('sliceIndex');
      const paintLabel = (node, item, value) => {
        if (value == null) return;
        node.textContent = item.name + ' → ' + value;
        node.title = text('ファイル上の初期値　', 'Initial value in file · ') + value;
      };
      const flushLabels = async () => {
        if (loading || !valid()) return;
        loading = true;
        try {
          while (queued.size && valid()) {
            const batch = [...queued.entries()].filter(([node]) => node.isConnected).slice(0, 300);
            if (!batch.length) { queued.clear(); break; }
            for (const [node] of batch) queued.delete(node);
            const values = await globalSlotLabels(app, batch.map(([, item]) => item), signal);
            if (!valid()) return;
            for (const [node, item] of batch) {
              const value = values.get(item.addr);
              labels.set(item.addr, value);
              if (node.isConnected) paintLabel(node, item, value);
            }
          }
        } catch (error) {
          if (valid()) recordFallback('explorer:initial-values', error);
        } finally { loading = false; }
      };
      showRows(items, (item) => {
        const ref = item.refCount ? Number(item.refCount).toLocaleString() : '';
        const row = addressRow(listRow({
          title: item.name, mono: true,
          subtitle: item.addr != null ? addressText(item.addr) : '',
          meta: item.kind === 'global' ? '' : item.meta,
          action: item.addr != null ? makeAddrRowAction(item.addr, item.name || bookmarkLabel(app, item.addr), ref) : null,
          onClick: item.addr != null ? () => { void openDataOrXrefTarget(app, router, item.addr, { label: item.name }); } : () => requireFile(app, () => showGlobals(app)),
        }));
        if (item.kind === 'global') {
          row.classList.add('ui-data-global');
          const title = row.querySelector('.ui-list-row-title');
          if (file && title && item.addr != null) {
            if (labels.has(item.addr)) paintLabel(title, item, labels.get(item.addr));
            else {
              queued.set(title, item);
              if (queued.size === 1 && !loading) queueMicrotask(flushLabels);
            }
          }
          const refs = row.querySelector('.ui-row-xrefs');
          if (refs) {
            refs.title = item.meta;
            refs.setAttribute('aria-label', text('参照元を見る', 'Show cross-references') + ' · ' + item.meta);
          }
          const region = h('span', 'ui-data-region', item.region || '—');
          region.title = item.region || '';
          region.dataset.cell = 'section';
          row.querySelector('.ui-list-row-main').append(region);
        }
        return row;
      }, text('データ構造・グローバル変数情報がありません。', 'No data structures or global variables found.'));
      return;
    }
  };

  const unsubBookmarks = scope === 'functions' ? (app.bookmarks?.subscribe?.(() => {
    if (disposed) return;
    syncFilterChips();
    if (filterMode === 'saved' || filterMode === 'all' || filterMode === 'edited') void update();
  }) || null) : null;
  let unsubNotes = null;
  const bindNotes = () => {
    if (typeof unsubNotes === 'function') { unsubNotes(); unsubNotes = null; }
    if (scope !== 'functions') return;
    unsubNotes = app.notes?.subscribe?.(() => {
      if (disposed) return;
      syncFilterChips();
      void update();
    }) || null;
  };
  bindNotes();
  const onNotesAttached = () => {
    if (disposed) return;
    bindNotes();
    if (scope === 'functions') { syncFilterChips(); void update(); }
  };
  document.addEventListener('hex:notes-attached', onNotesAttached);
  const onWasmAnalysisUpdated = () => {
    if (disposed) return;
    invalidateClassEntitiesCache();
    syncClassTreeAction?.();
    if (scope === 'classes' || scope === 'functions') void update();
  };
  document.addEventListener('hex:wasm-analysis-updated', onWasmAnalysisUpdated);
  const onAutoAnalysisStage = (event) => {
    if (disposed) return;
    const stage = event?.detail?.stage;
    if (stage === 'names') {
      invalidateClassEntitiesCache();
      if (scope === 'functions' || scope === 'classes') void update();
    } else if (stage === 'strings' && scope === 'strings') {
      void update();
    } else if (stage === 'callgraph' && (scope === 'functions' || scope === 'data' || scope === 'external')) {
      void update();
    }
  };
  document.addEventListener('hex:auto-analysis-stage', onAutoAnalysisStage);
  const onUiResumeChanged = () => {
    if (disposed || scope !== 'functions') return;
    const nextHide = app.uiResume?.explorerHideLibrary !== false;
    if (nextHide === hideLibrary) return;
    hideLibrary = nextHide;
    syncFilterChips();
    void update();
  };
  document.addEventListener('hex:ui-resume-changed', onUiResumeChanged);
  // The rows are drawn again on the same place: 100 rows down stays 100 rows down.
  const onViewChanged = (event) => {
    if (disposed) return;
    view = /** @type {any} */ (event).detail || readIndexView();
    columns.apply();
    if (!virtual) return;
    pendingVirtualState = virtual.getState();
    void update();
  };
  document.addEventListener(INDEX_VIEW_EVENT, onViewChanged);
  const unsubIndex = scope === 'functions' || scope === 'classes' ? onFunctionIndexChange(app, () => { if (!disposed) void update(); }) : null;
  const isSymbolReactiveScope = scope === 'functions' || scope === 'classes' || scope === 'data' || scope === 'external' || scope === 'strings';
  const unsubStore = isSymbolReactiveScope ? (app.store?.subscribe?.((_state, patch) => {
    if (disposed || !patch) return;
    if (scope === 'strings') {
      if ('stringsReady' in patch || 'stringsCount' in patch || 'fileLoading' in patch) void update();
      return;
    }
    if ('symbolsGen' in patch || 'symbolsReady' in patch || 'fileLoading' in patch) {
      if (scope === 'functions') syncFilterChips();
      void update();
      return;
    }
    if ((scope === 'data' || scope === 'external' || (scope === 'functions' && !scopeColumns(view, scope).hidden.includes('calls'))) && 'programReady' in patch) {
      void update();
      return;
    }
    if (scope === 'functions' && 'patches' in patch) {
      syncFilterChips();
      if (filterMode === 'edited' || filterMode === 'all') void update();
    }
  }) || null) : null;
  update();
  return {
    root: s.root,
    getState: () => ({ query: search.value, offset: queryOffset, limit: pageLimit, expanded: controls.classList.contains('is-expanded'), savedOnly: filterMode === 'saved', filterMode, sortMode, virtual: virtual?.getState() || null }),
    restoreState: (state) => {
      if (!state) return;
      if (virtual) virtual.restoreState(state.virtual);
      else pendingVirtualState = state.virtual ?? null;
    },
    dispose: () => {
      disposed = true;
      document.removeEventListener('hex:notes-attached', onNotesAttached);
      document.removeEventListener('hex:wasm-analysis-updated', onWasmAnalysisUpdated);
      document.removeEventListener('hex:auto-analysis-stage', onAutoAnalysisStage);
      document.removeEventListener('hex:ui-resume-changed', onUiResumeChanged);
      document.removeEventListener(INDEX_VIEW_EVENT, onViewChanged);
      columns.dispose();
      if (typeof unsubBookmarks === 'function') unsubBookmarks();
      if (typeof unsubNotes === 'function') unsubNotes();
      unsubIndex?.();
      if (typeof unsubStore === 'function') unsubStore();
      queryScope.abort('explorer-disposed');
      fallbackRouteController?.abort('explorer-disposed');
      indexSearch.cancel();
      virtual?.dispose();
      scopes.disposeScrollStrip?.();
    },
  };
}

function codeViewState(app) {
  return {
    getState: () => {
      const viewer = app?.viewer;
      const topRow = typeof viewer?.topRow === 'function' ? viewer.topRow() : 0;
      const selectedRow = viewer?.selectedRow ?? -1;
      let topAddress = null;
      let selectedAddress = null;
      try {
        if (Number.isFinite(topRow) && topRow >= 0 && typeof viewer?.rowAddress === 'function') {
          const a = viewer.rowAddress(topRow);
          if (a != null) topAddress = BigInt(a).toString();
        }
      } catch { recordFallback('product-base:catch_L2564'); }
      try {
        if (Number.isFinite(selectedRow) && selectedRow >= 0 && typeof viewer?.rowAddress === 'function') {
          const a = viewer.rowAddress(selectedRow);
          if (a != null) selectedAddress = BigInt(a).toString();
        }
      } catch { recordFallback('product-base:catch_L2570'); }
      return {
        topRow,
        selectedRow,
        topAddress,
        selectedAddress,
        mode: app?.store?.get?.('displayMode'),
        regionId: app?.store?.get?.('currentRegion')?.id || null,
      };
    },
    restoreState: (state) => {
      if (!state) return;
      if (state.regionId && app?.store?.get?.('currentRegion')?.id !== state.regionId) {
        const region = (app?.store?.get?.('regions') || []).find((r) => r?.id === state.regionId);
        if (region) app.selectRegion?.(region, { silent: true });
      }
      // Revisiting a history entry restores its display, not the user's global preference.
      if (state.mode) app?.setMode?.(state.mode, { remember: false });
      const viewer = app?.viewer;
      let topRow = Number.isFinite(state.topRow) ? state.topRow : null;
      if (state.topAddress != null && typeof viewer?.rowOfAddress === 'function') {
        try {
          const mapped = viewer.rowOfAddress(BigInt(state.topAddress));
          if (mapped != null && mapped >= 0) topRow = mapped;
        } catch { recordFallback('product-base:catch_L2593'); }
      }
      if (topRow != null && Number.isFinite(topRow)) viewer?.goToRow?.(topRow, 'top');
      let selectedRow = Number.isFinite(state.selectedRow) && state.selectedRow >= 0 ? state.selectedRow : null;
      if (state.selectedAddress != null && typeof viewer?.rowOfAddress === 'function') {
        try {
          const mapped = viewer.rowOfAddress(BigInt(state.selectedAddress));
          if (mapped != null && mapped >= 0) selectedRow = mapped;
        } catch { recordFallback('product-base:catch_L2601'); }
      }
      if (selectedRow != null && selectedRow >= 0) {
        viewer?.select?.(selectedRow, false);
        app?.store?.set?.({ selectedRow });
      }
    },
  };
}

function summaryText(res) {
  const value = res?.summary;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.filter(Boolean).join(' ');
  if (value && typeof value === 'object') return value.text || value.summary || value.what || '';
  return '';
}

function recognitionInput(app, addr, res) {
  const owner = app.ownerOf?.(addr);
  const model = res?.model || {};
  const semantic = res?.semanticFacts || {};
  const fn = app.symbols?.functionAt?.(addr);
  const instructions = (model.instructions || []).map((item) => ({ mnemonic: item.mnemonic || item.mn || '', operands: item.operands || item.ops || '' }));
  const blocks = model.blocks || [];
  const edges = blocks.reduce((sum, block) => sum + (block.succ?.length || block.successors?.length || 0), 0);
  const writes = (semantic.stores || []).map((store) => store.location?.key || store.location?.text || store.lhsText).filter(Boolean);
  const calls = (semantic.calls || []).map((call) => call.name).filter(Boolean);
  const operations = [];
  for (const store of semantic.stores || []) {
    const op = store.readModifyWrite?.kind || store.expression?.op || store.expression?.name;
    if (op) operations.push(op);
  }
  return {
    address: addr,
    name: app.symbols?.nameAt?.(addr) || null,
    architecture: architectureOf(app),
    size: fn?.end != null && fn.end > fn.start ? Number(fn.end - fn.start) : 0,
    instructions,
    cfg: { blocks: blocks.length, edges, exits: blocks.filter((block) => !(block.succ?.length || block.successors?.length)).length, calls: calls.length },
    semantic: { writes, calls, operations, reads: [], thresholds: [] },
    calls,
    objcClass: owner?.className || null,
    objcSelector: owner?.sel || null,
  };
}

function evidenceStatus(item) { return genericEvidenceStatus(item); }

function evidenceTitle(item, index) {
  return String(item?.reason || item?.kind || item?.type || item?.source || item?.family || text(`根拠 ${index + 1}`, `Evidence ${index + 1}`));
}

function evidenceSubtitle(item) {
  const bits = [];
  if (item?.address != null) bits.push(addressText(item.address));
  else if (item?.addr != null) bits.push(addressText(item.addr));
  if (item?.row != null) bits.push('row ' + item.row);
  if (item?.provenance?.group) bits.push(String(item.provenance.group));
  else if (item?.group) bits.push(String(item.group));
  if (item?.detail) bits.push(String(item.detail));
  return bits.join(' · ');
}

// REG-X86-DISPLAY: the interactive query has its own variable-width path.
// Other architectures must still stop before the fixed-width ARM64 route.
export function requiresAssemblyView(currentArch) {
  return !!currentArch && currentArch !== 'arm64' && currentArch !== 'aarch64' && currentArch !== 'x86_64';
}

// REG-X86-ASSEMBLY-PAGES (tests/ui/pseudocode-offthread-decompile.test.mjs):
// A complete function can span several query pages even within the byte cap.
export async function loadX86Assembly(analysisQueries, addr, signal) {
  const snapshot = await analysisQueries.snapshot({ signal });
  const rows = [];
  while (!signal?.aborted) {
    const offset = rows.length;
    const { completeness, value, page } = await analysisQueries.instructions(
      snapshot, { functionId:addr }, { offset, limit:5000 }, { signal });
    if (signal?.aborted || completeness !== 'complete' || !Array.isArray(value)) return null;
    if (page?.offset !== offset || offset + value.length > X86_64_DECOMPILE_MAX_BYTES) return null;
    rows.push(...value);
    if (page.next == null) return rows.length === page.total ? rows : null;
    if (!value.length || page.next !== rows.length) return null;
  }
  return null;
}

/** The texts this function's own instructions refer to, each once, in code order. */
export function stringsUsedIn(app, range, limit = 512) {
  const index = app.stringIndex;
  if (!Array.isArray(index) || !index.length || range?.start == null) return [];
  const wanted = new Map();
  for (const ref of app.program?.refsFrom?.(range.start, range.end, limit) || []) {
    // REG-OVERVIEW-STRINGS-OPEN-END (tests/ui/overview-facts.test.mjs): in a
    // file without symbols a function has no known end, and this card never
    // appeared. As with callees, a reference belongs to the function it is in.
    if (range.end == null && app.program.functionStartOf?.(ref.site) !== range.start) break;
    if (ref.target != null && !wanted.has(ref.target)) wanted.set(ref.target, { site:ref.site, text:null });
  }
  if (!wanted.size) return [];
  for (const item of index) {
    const hit = item?.text && item.addr != null ? wanted.get(BigInt(item.addr)) : null;
    if (hit && hit.text == null) hit.text = item.text;
  }
  const seen = new Set();
  return [...wanted.values()].filter(({ text: value }) => value?.trim() && !seen.has(value) && seen.add(value));
}

function renderFunctionWorkspace(app, router, route, routeContext = {}) {
  const rawAddrParam = route.params?.address;
  let addr = safeNonNegativeBigInt(rawAddrParam);
  if (addr == null && rawAddrParam != null && rawAddrParam !== '') {
    const s = screen(text('関数', 'Function'), { id: 'function' });
    s.body.append(errorState(text('関数アドレスが不正です', 'Invalid function address'), String(rawAddrParam)));
    return { root: s.root };
  }
  if (addr == null) addr = currentFunctionAddr(app);
  // Keep the same function accessible even without a pseudocode producer.
  const unsupportedPseudocodeState = () => emptyState(
    text('このアーキテクチャの疑似Cは未対応です', 'Pseudocode is unavailable for this architecture'),
    text('疑似Cは ARM64 と一部の x86_64 関数で表示できます。この関数はアセンブリで確認できます。', 'Pseudo-C is available for ARM64 and selected x86_64 functions. You can read this function in Assembly.'),
    uiButton(text('アセンブリで読む', 'Read the assembly'), {
      cls: 'ui-secondary-action',
      onClick: () => { if (addr != null) router.navigate(functionTabPath(addr, 'assembly')); },
    }),
  );
  if (!app.store?.get?.('fileInfo')) {
    const s = screen(text('関数', 'Function'), { id: 'function', subtitle: addr != null ? addressText(addr) : '' });
    s.body.append(renderBinaryUnboundCard(app));
    return { root: s.root };
  }
  if (addr == null) {
    const s = screen(text('関数', 'Function'), { id: 'function' });
    s.body.append(emptyState(text('関数が選択されていません', 'No function selected'), text('コードまたは索引から関数を開いてください。', 'Open a function from Code or Explorer.')));
    return { root: s.root };
  }
  const unknownTab = route.params.tab != null && !FUNCTION_TABS.some((x) => x.id === route.params.tab);
  if (route.params.tab === 'assembly' || unknownTab) {
    /* The assembly tab is the code view; a typed or restored
       /function/:a/assembly link lands there instead of a blank tab. An
       unknown tab goes to the overview route, whose renderer owns it, rather
       than drawing a second, older overview here. */
    const target = functionTabPath(addr, unknownTab ? 'overview' : 'assembly');
    queueMicrotask(() => router.navigate(target, { replace: true }));
    const s = screen(functionName(app, addr), { id: 'function', subtitle: addressText(addr) });
    s.body.append(loadingState(unknownTab ? text('概要を開いています…', 'Opening overview…') : text('アセンブリを開いています…', 'Opening assembly…')));
    return { root: s.root };
  }
  const verifiedRange=app.validatedFunctionRange?.(addr);
  const tab = FUNCTION_TABS.some((x) => x.id === route.params.tab) ? route.params.tab : 'overview';
  app.setUiResume?.({ lastFunctionTab: tab });
  if(verifiedRange && !verifiedRange.ok){
    /* Keep the tab bar: this used to replace the whole workspace, so the user
       was stuck on one tab with only a reason code and no way forward. */
    const s=screen(functionName(app,addr),{id:'function',subtitle:addressText(addr)});
    const tabbar = tabs(FUNCTION_TABS, tab, (next) => router.navigate(functionTabPath(addr, next), { replace: next !== 'assembly' }), { panelId: 'ui-function-panel', label: text('関数の表示', 'Function views') });
    placeWorkspaceTabs(s, tabbar);
    const content=tabPanel(tabbar,'ui-workspace-content');
    const buildUnverifiedState = (reasonCode) => {
      const actions = h('div', 'ui-actions');
      actions.append(
        uiButton(text('アセンブリで開く', 'Open in Assembly'), { cls: 'ui-primary-action', onClick: () => router.navigate(functionTabPath(addr, 'assembly')) }),
        uiButton(text('関数一覧を開く', 'Browse Functions'), { cls: 'ui-secondary-action', onClick: () => router.navigate('/explorer/functions') }),
      );
      return emptyState(
        text('関数境界を検証できません', 'Function boundary could not be verified'),
        reasonText(reasonCode) || text('このアドレスでは関数境界を検証できませんでした。アセンブリ表示または関数一覧から確認できます。', 'The function boundary could not be verified at this address. You can inspect it in Assembly or pick a function from Explorer.'),
        actions,
      );
    };
    // REG-LATE-FUNCTION-ROUTE (v6-reactive-explorer-and-pseudocode-ux):
    // the base table can be ready before discovery adds the requested
    // function. Keep the alternate actions available while it is missing.
    if (verifiedRange.reason === 'function-symbol-missing') {
      const file = app.store?.get?.('fileInfo');
      const slice = app.store?.get?.('sliceIndex');
      const epoch = app.backend?.gen;
      let waiting = app.store?.get?.('symbolsReady') === false && Boolean(app.analysisBaseSymbolsReady);
      let disposed = false;
      let discovery = null;
      let unsubscribe;
      const stop = () => {
        disposed = true;
        unsubscribe?.();
        unsubscribe = null;
        discovery?.abort();
      };
      // REG-ROUTE-DISCOVERY: symbolsReady precedes late function starts.
      // Ask the shared producer once for a user-requested executable address
      // instead of waiting for unrelated indexing stages. Never invent a range.
      const discover = async () => {
        if (disposed || waiting || discovery || tab !== 'pseudocode' || typeof app.ensureFunctions !== 'function') return;
        const region = app.executableRegionFor?.(addr);
        if (!region) return;
        discovery = new AbortController();
        try {
          await app.ensureFunctions(region, { signal:discovery.signal, autoWasm:true, priority:'user-visible' });
          recheck();
        } catch (error) {
          if (!disposed && !error?.stale && error?.name !== 'AbortError') recordFallback('function-view:discovery');
        }
      };
      const recheck = () => {
        if (disposed) return;
        if (file !== app.store?.get?.('fileInfo') || slice !== app.store?.get?.('sliceIndex') ||
            epoch !== app.backend?.gen || routeContext.signal?.aborted) {
          stop();
          return;
        }
        const range = app.validatedFunctionRange?.(addr);
        if (range?.ok) {
          stop();
          router.navigate(route.fullPath || ('/function/' + addr.toString() + '/' + tab), { replace: true, forcePush: true });
          return;
        }
        if (waiting && app.store?.get?.('symbolsReady') !== false) {
          waiting = false;
          content.replaceChildren(buildUnverifiedState(range?.reason || verifiedRange.reason));
          void discover();
        }
      };
      content.append(waiting
        ? loadingState(text('シンボル復元を待機しています…', 'Waiting for symbol recovery…'))
        : buildUnverifiedState(verifiedRange.reason));
      unsubscribe = app.store?.subscribe?.((_st, patch) => {
        if (patch && ('symbolsReady' in patch || 'symbolsGen' in patch || 'fileInfo' in patch ||
            'sliceIndex' in patch || 'functionDiscoveryBusy' in patch)) recheck();
      });
      if (waiting) Promise.resolve(app.analysisBaseSymbolsReady).then(recheck, recheck);
      else void discover();
      s.body.append(content);
      return { root: s.root, dispose: () => { stop(); tabbar.disposeScrollStrip?.(); } };
    }
    content.append(buildUnverifiedState(verifiedRange.reason || 'unverified-function-range'));
    s.body.append(content);
    return { root: s.root, dispose: () => { tabbar.disposeScrollStrip?.(); } };
  }
  const actions = h('div', 'ui-screen-actions');
  // REG-SAMPLE-FIRST-READ (tests/ui/browser.mjs): on phones the 8s toast
  // covered Explorer, then left no way back to the annotated function list.
  if (app.sampleOpen) {
    actions.append(uiButton(text('練習ガイド', 'Practice'), {
      cls: 'ui-secondary-action ui-sample-guide', icon: 'learn', ariaLabel: text('練習ガイド', 'Practice'),
      onClick: () => {
        import('../panels.js').then((m) => app.sampleOpen && actions.isConnected && m.showSampleGuide(app)).catch(() => {
          recordFallback('product-base:sample-guide-import');
          toast(text('練習ガイドを開けませんでした', 'Could not open the practice guide'));
        });
      },
    }));
  }
  const starBtn = makeStarButton(app, addr, functionName(app, addr));
  const unsubBookmarks = app.bookmarks?.subscribe?.(() => starBtn._syncStar?.()) || null;
  actions.append(starBtn, uiButton('•••', { icon: 'more', iconOnly: true, cls: 'ui-icon-action', ariaLabel: text('関数の操作', 'Function actions'), onClick: (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const assistant = window.__hexAi;
    // 参照元 and アセンブリ live in the 呼び出し / アセンブリ tabs; the pseudo-C
    // display toggles join this menu under 「表示」 (one menu, not two).
    const pseudoView = activeProvenanceView?.root?.isConnected ? activeProvenanceView : null;
    let viewItems = [];
    try { viewItems = pseudoView?.viewMenuItems?.() || []; } catch { viewItems = []; }
    const copyReading = readingItems()[1];
    if (copyReading) viewItems.push(copyReading);
    if (pseudoView) viewItems.push({ label:text('参照文字列', 'Referenced strings'), action:showFunctionStrings });
    menu(functionActionMenuItems(app, addr, { assistant, anchor: { x: r.left + r.width / 2, y: r.bottom + 4 }, viewItems }), r.left + r.width / 2, r.bottom + 4, e.currentTarget);
  } }));
  const s = screen(functionName(app, addr), { id: 'function', subtitle: addressText(addr), actions });
  s.heading.title = app.symbols?.nameAt?.(addr) || s.heading.textContent;
  markMission(app, 'open-function', addr);
  const libInfo = libraryInfoAt(app, addr);
  if (isFoldable(libInfo)) {
    s.body.append(h('p', 'ui-hint ui-library-note', text(
      `ライブラリ: ${libInfo.vendor}（${libraryKindLabel(libInfo.kind, true)}）`,
      `Library: ${libInfo.vendor} (${libraryKindLabel(libInfo.kind, false)})`,
    )));
  }
  const tabbar = tabs(FUNCTION_TABS, tab, (next) => {
    if (next === 'pseudocode' && next === tab) {
      const items = readingItems();
      const button = tabbar.querySelector('#ui-function-panel-pseudocode-tab');
      if (button && items.length && button.getClientRects().length) {
        const rect = button.getBoundingClientRect();
        menu(items, rect.left + rect.width / 2, rect.bottom + 4, button);
      }
      return;
    }
    if (next === 'assembly') {
      /* From pseudo-C, open the line the reader is on, and remember it so
         the way back lands on the same line. */
      const line = tab === 'pseudocode' ? selectedPseudocodeAddress() : null;
      if (line != null) setSyncAddress(app, addr, line);
      router.navigate(functionTabPath(addr, next, { lineAddress: line }));
      return;
    }
    router.navigate(functionTabPath(addr, next), { replace: true });
  }, { panelId: 'ui-function-panel', label: text('関数の表示', 'Function views') });
  placeWorkspaceTabs(s, tabbar);
  // A late suggestion may label an unnamed entry, but not compete with a file or user name.
  const inferredLabel = mountInferredLabel(app, s, addr);
  // REG-READING-LABELS (pseudocode-layout.browser.mjs): the phone title
  // mirrors this tab. Keep its route and the original C clipboard unchanged.
  const labelReadingMode = (enabled, copyButton) => {
    const pseudoTab = tabbar.querySelector('#ui-function-panel-pseudocode-tab');
    // REG-READING-TAB (ux-review-54-candidate-summary): the body and
    // copy action also work in hosts without the full tab strip.
    if (pseudoTab) {
      // Preserve the patch badge that shares the tab with its text.
      const title = enabled ? text('疑似JS', 'Pseudo-JS') : text('疑似C', 'Pseudo-C');
      if (pseudoTab.firstChild?.nodeType === 3) pseudoTab.firstChild.textContent = title;
      else pseudoTab.textContent = title;
      pseudoTab.title = text('表示形式とコピー', 'Display format and copy');
      pseudoTab.setAttribute('aria-haspopup', 'menu');
    }
    const label = copyButton.querySelector('span') || copyButton;
    label.textContent = enabled ? text('Cをコピー', 'Copy C') : text('コピー', 'Copy');
  };
  const content = tabPanel(tabbar, 'ui-workspace-content');
  if (tab !== 'pseudocode') content.append(loadingState(text('関数を解析しています…', 'Analysing function…')));
  s.body.append(content);
  let disposed = false;
  let pendingPseudoState = routeContext?.restoredState || null;
  let activeProvenanceView = null;
  let activeAssemblyPane = null;
  let fallbackReader = null;
  // REG-READER-FRAME: both menus act on the current view, never a stale
  // function's text. The normal Copy button always copies pseudo-C.
  const readingItems = () => {
    const view = activeProvenanceView || fallbackReader;
    if (!view?.reading || !view.code.isConnected) return [];
    const { button } = view.reading;
    const live = () => view.code.isConnected && (activeProvenanceView || fallbackReader) === view;
    /** @type {Array<{label:string, checked?:boolean, action:()=>void}>} */
    const items = [{ label: button.textContent, checked: view.reading.enabled,
      action: () => { if (live()) button.click(); } }];
    if (view.reading.enabled) items.push({
      label: text('疑似JSをコピー', 'Copy pseudo-JS'),
      action: () => {
        if (!live()) return;
        const value = view.getReadingText();
        if (value) copyText(value, text('疑似JS', 'Pseudo-JS'));
      },
    });
    return items;
  };
  s.root._readingItems = readingItems;

  // REG-PATCH-MARKS (tests/ui/workbench-columns.browser.mjs): editing
  // byte 0x4ad affects the instruction at 0x4ac. Use the same active
  // virtual ranges as the backend, even for patches saved by offset.
  const showPatchStatus = tab === 'pseudocode' || tab === 'flow';
  let patchRanges = [];
  const syncPatchStatus = () => {
    const regions = app.store.get('regions');
    patchRanges = [];
    for (const item of app.patches?.list?.() || []) {
      const start = patchVirtualAddress(item, regions);
      if (start == null || !item.after?.length) continue;
      const end = start + BigInt(item.after.length);
      if (end > addr && start < (verifiedRange?.end ?? addr + 1n)) patchRanges.push({ start, end });
    }
    const active = tabbar.querySelector?.('.ui-tab.active');
    active?.querySelector?.('.ui-patch-marker')?.remove();
    if (!patchRanges.length || !active) return;
    const badge = h('span', 'ui-patch-marker', text('書き換え済み', 'Patched'));
    badge.title = patchRanges.map(range => addressText(range.start)).join(', ');
    active.append(badge);
  };
  const overlapsPatch = (address, width) => {
    const at = safeNonNegativeBigInt(address);
    return at != null && patchRanges.some(range => range.start < at + width && range.end > at);
  };
  const isPatched = address => overlapsPatch(address, 4n);
  if (showPatchStatus) syncPatchStatus();
  let activeSplit = null;
  const disposeProvenanceView = () => {
    activeSplit?.destroy();
    activeSplit = null;
    fallbackReader?.reading.destroy();
    fallbackReader = null;
    activeAssemblyPane?.destroy();
    activeAssemblyPane = null;
    if (!activeProvenanceView) return;
    if (typeof activeProvenanceView.destroy === 'function') activeProvenanceView.destroy();
    else activeProvenanceView.tokenHighlight?.destroy?.();
    activeProvenanceView = null;
  };
  let activeFallbackTokHl = null;
  let activeFindBar = null;
  let activeDecompileCleanup = null;
  let unsubNotes = null;
  let lastSyncedName = functionName(app, addr);
  let refreshActiveTabOnRename = null;
  let activeGraphWraps = [];
  const disposeGraphWraps = () => {
    for (const wrap of activeGraphWraps) wrap?.dispose?.();
    activeGraphWraps = [];
  };
  // Restores a graph's zoom/scroll when this function's graph is shown again.
  const graphViewKey = (kind) => `${kind}:${app.backend?.gen ?? ''}:${String(addr)}`;
  const trackGraphWrap = (wrap) => {
    if (wrap && typeof wrap.dispose === 'function') activeGraphWraps.push(wrap);
    return wrap;
  };
  const syncLiveName = (forceRefresh = false, { skipTabRefresh = false, skipScopedInvalidation = false } = {}) => {
    if (disposed) return;
    const liveName = functionName(app, addr);
    const nameChanged = liveName !== lastSyncedName;
    lastSyncedName = liveName;
    inferredLabel.sync();
    if (s.heading) {
      s.heading.textContent = liveName;
      s.heading.title = app.symbols?.nameAt?.(addr) || liveName;
    }
    updateScreenTitle(s.root);
    router.setCurrentLabel?.(liveName);
    if ((forceRefresh || nameChanged) && !skipTabRefresh) {
      if (!skipScopedInvalidation) {
        try { invalidateScopedAnalysis(app, null); } catch { recordFallback('product-base:catch_L2815'); }
      }
      refreshActiveTabOnRename?.();
    }
  };
  const bindNotesSub = () => {
    if (typeof unsubNotes === 'function') { unsubNotes(); unsubNotes = null; }
    unsubNotes = app.notes?.subscribe?.((ev) => {
      const force = Boolean(
        ev?.remote
        || ev?.kind === 'remote-sync'
        || ev?.kind === 'comment'
        || ev?.kind === 'var'
        || ev?.kind === 'type'
        || ev?.kind === 'struct'
      );
      const handledByLivePropagation = Boolean(
        app._livePropagationActive
        && (ev?.kind === 'name' || ev?.kind === 'type' || ev?.remote || ev?.kind === 'remote-sync')
      );
      if (handledByLivePropagation) {
        syncLiveName(false, { skipTabRefresh: true, skipScopedInvalidation: true });
        return;
      }
      syncLiveName(force);
    }) || null;
  };
  bindNotesSub();
  const onNotesAttached = () => { if (!disposed) { bindNotesSub(); syncLiveName(false); } };
  const onSymbolRenamed = () => {
    if (disposed) return;
    if (app._livePropagationActive) {
      syncLiveName(false, { skipTabRefresh: true, skipScopedInvalidation: true });
      return;
    }
    syncLiveName(true);
  };
  const onAnalysisPropagated = (e) => {
    if (disposed) return;
    const detail = e?.detail || {};
    const affected = Boolean(detail.bulk)
      || (Array.isArray(detail.affectedAddrs) && detail.affectedAddrs.some((a) => normalizeNodeAddr(a) === addr));
    if (!affected) return;
    // REG-PATCH-MARKS (tests/ui/workbench-columns.browser.mjs): extending
    // +0x4ad to four bytes changes two rows but not the active count. Use
    // the patch set's coalesced invalidation before rendering the tab.
    if (showPatchStatus && detail.bulk) syncPatchStatus();
    syncLiveName(true, { skipScopedInvalidation: true });
  };
  document.addEventListener('hex:notes-attached', onNotesAttached);
  document.addEventListener('hex:symbol-renamed', onSymbolRenamed);
  document.addEventListener('hex:analysis-propagated', onAnalysisPropagated);
  const viewEpoch = app.backend?.gen;
  const viewSlice = app.store.get('sliceIndex');
  const viewCurrent = () => !disposed && app.backend?.gen === viewEpoch && app.store.get('sliceIndex') === viewSlice;

  const selectedPseudocodeAddress = () => {
    if (typeof activeProvenanceView?.selectedAddress === 'function') {
      try {
        const a = activeProvenanceView.selectedAddress();
        if (a != null) return BigInt(a);
      } catch { recordFallback('product-base:catch_L2872'); }
    }
    const codeEl = content.querySelector('.ui-pseudocode');
    if (codeEl) {
      const selLine = codeEl.querySelector('.ui-pseudocode-line.selected');
      const dataAddr = selLine?.dataset?.addr || selLine?.querySelector?.('[data-addr]')?.getAttribute?.('data-addr');
      if (dataAddr) {
        try { return BigInt(dataAddr); } catch { recordFallback('product-base:catch_L2879'); }
      }
      const firstAddrBtn = content.querySelector('.ui-decompiler-provenance .ui-provenance-details button');
      if (firstAddrBtn && /^0x[0-9a-f]+$/i.test(firstAddrBtn.textContent?.trim() || '')) {
        try { return BigInt(firstAddrBtn.textContent.trim()); } catch { recordFallback('product-base:catch_L2883'); }
      }
    }
    return addr;
  };
  s.root._selectedCodeAddress = selectedPseudocodeAddress;
  /* Address of the pseudo-C line that holds `el`: selects that line first
     (as clicking it would), so the action and the highlight agree. */
  const pseudocodeLineAddressAt = async (el) => {
    const lineEl = el?.closest?.('.ui-pseudocode-line');
    if (!lineEl) return null;
    if (typeof activeProvenanceView?.selectLineAt === 'function') {
      try {
        const a = await activeProvenanceView.selectLineAt(lineEl);
        if (a != null) return BigInt(a);
      } catch { recordFallback('product-base:slice-line-select'); }
    }
    const dataAddr = lineEl.dataset?.addr || lineEl.querySelector?.('[data-addr]')?.getAttribute?.('data-addr');
    if (dataAddr) {
      try { return BigInt(dataAddr); } catch { recordFallback('product-base:slice-line-addr'); }
    }
    return null;
  };
  // On touch, names in pseudo-C are not text-selectable (a long press opens
  // their menu instead of iOS word selection), so that menu also offers the
  // whole line for copying.
  const touchLineCopyItems = (event) => {
    if (!event?.touchLongPress) return [];
    const lineEl = event.target?.closest?.('.ui-pseudocode-line');
    if (!lineEl) return [];
    let lineText = '';
    for (const node of lineEl.childNodes) {
      if (node.nodeType === 1 && node.classList?.contains('ui-line-note')) continue;
      lineText += node.textContent || '';
    }
    lineText = lineEl.dataset?.originalC ?? lineText.replace(/\n$/, '');
    if (!lineText.trim()) return [];
    return [{ label: text('この行をコピー', 'Copy this line'), action: () => copyText(lineText, text('疑似Cの行', 'Pseudocode line')) }];
  };
  /* 参照元 of this function has one home: the 呼び出し tab, whose callers
     list comes first (the X key goes there too). */
  const functionXrefsButton = () => {
    const btn = uiButton(text('参照元', 'Xrefs'), { icon: 'callers', cls: 'ui-secondary-action', onClick: () => router.navigate(functionTabPath(addr, 'calls')) });
    btn.title = text('この関数の参照元（呼び出し元）を見る（X）', 'Show what calls this function (X)');
    return btn;
  };
  // #10273 (overview-facts): C++ output can omit literals. Show the
  // overview's existing references on demand, separate from generated code.
  const showFunctionStrings = () => {
    const sheet = new Sheet(text('参照文字列', 'Referenced strings'));
    const rows = stringsUsedIn(app, app.program?.functionRange?.(addr));
    sheet.body.append(h('p', 'ui-hint', rows.length
      ? text('索引にある先頭512件の参照から表示しています。', 'From the first 512 indexed references.')
      : text('先頭512件の参照で確認できた文字列はありません。', 'No indexed strings found in the first 512 references.')));
    for (const row of rows) {
      const line = h('p', 'mono');
      line.style.overflowWrap = 'anywhere';
      line.append(h('span', 'ui-hint', addressText(row.site) + '  '), visibleStringText(row.text).text);
      sheet.body.append(line);
    }
  };
  const onPseudocodeContextMenu = (event) => {
    const pseudoEl = event.target?.closest?.('.ui-pseudocode');
    if (!pseudoEl || !content.contains(pseudoEl)) return;
    if (event.target?.closest?.('.tok-addr-link')) return;
    const strLink = event.target?.closest?.('.tok-str-link');
    if (strLink) {
      let strVa = null;
      try { strVa = BigInt(strLink.getAttribute('data-str-addr')); } catch { strVa = null; }
      if (strVa == null) return;
      event.preventDefault();
      menu([
        { label: text('この文字列を開く', 'Open this string'), action: () => { openGlobalData(app, router, strVa, strLink.textContent || ''); } },
        { label: text('参照元', 'Xrefs'), action: () => requireFile(app, () => showXrefs(app, strVa)) },
        ...touchLineCopyItems(event),
      ], event.clientX, event.clientY);
      return;
    }
    const tokTarget = resolvePseudocodeTokenTarget(app, addr, event.target);
    if (!tokTarget) return;
    event.preventDefault();
    const menuTarget = event.target;
    if (tokTarget.kind === 'local' || tokTarget.kind === 'param') {
      menu([
        { label: text('変数の名前を変更（N）', 'Rename variable (N)'), action: () => showVarRename(app, tokTarget.va, tokTarget.varKey, tokTarget) },
        { label: text('変数の型を編集（Y）', 'Edit variable type (Y)'), action: () => app.v6?.openTypeEditPopover?.({ va: tokTarget.va, kind: tokTarget.kind, varKey: tokTarget.varKey, name: tokTarget.displayName, notesKey: tokTarget.notesKey }) },
        ...(app.v6?.openSlicePanel ? [{ label: text('データの流れをたどる（Shift+S）', 'Data slice (Shift+S)'), action: async () => {
          // Trace from the line the menu was opened on, not the line that
          // happened to be selected before.
          const va = await pseudocodeLineAddressAt(menuTarget);
          if (disposed) return;
          app.v6.openSlicePanel({ va: va ?? addr, funcVa: addr, varName: tokTarget.displayName });
        } }] : []),
        ...touchLineCopyItems(event),
      ], event.clientX, event.clientY);
    } else if (tokTarget.kind === 'global') {
      menu([
        { label: text('参照元', 'Xrefs'), action: () => requireFile(app, () => showXrefs(app, tokTarget.va)) },
        { label: text('中身を開く', 'Open its data'), action: () => { openGlobalData(app, router, tokTarget.va, tokTarget.name); } },
        { label: text('名前を変更（N）', 'Rename (N)'), action: () => showRename(app, tokTarget.va) },
        ...touchLineCopyItems(event),
      ], event.clientX, event.clientY);
    } else if (tokTarget.kind === 'function') {
      menu([
        { label: text('関数の名前を変更（N）', 'Rename function (N)'), action: () => showRename(app, tokTarget.va) },
        { label: text('関数の型を編集（Y）', 'Edit function type (Y)'), action: () => app.v6?.openTypeEditPopover?.({ va: tokTarget.va, kind: 'function', name: tokTarget.name }) },
        ...touchLineCopyItems(event),
      ], event.clientX, event.clientY);
    }
  };
  content.addEventListener('contextmenu', onPseudocodeContextMenu);
  // Same menu by long press on iPad and phones (no right click there).
  // A long press on an address link does what its right-click does
  // (bookmark); anywhere else it opens the token menu.
  const detachPseudoLongPress = attachTouchLongPress(content, (event) => {
    const link = event.target?.closest?.('.tok-addr-link');
    if (link) {
      const forwarded = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY });
      forwarded.touchLongPress = true;
      link.dispatchEvent(forwarded);
      return;
    }
    onPseudocodeContextMenu(event);
  });

  const createPseudocodeFindBar = (codeEl, { lookupAddress = null } = {}) => {
    const bar = h('div', 'ui-pseudocode-find');
    bar.hidden = true;
    const findInput = h('input', 'ui-pseudocode-find-input');
    findInput.type = 'search';
    plainTextInput(findInput, { enterKeyHint: 'search' });
    findInput.placeholder = lookupAddress
      ? text('文字で検索 / 0x… で命令の行へ', 'Find text, or 0x… to go to an instruction')
      : text('関数内を検索…', 'Find in function…');
    findInput.setAttribute('aria-label', text('関数内を検索', 'Find in function'));
    const countEl = h('span', 'ui-hint ui-pseudocode-find-count', '0/0');
    let matches = [];
    let matchIdx = -1;
    const clearHighlights = () => {
      for (const node of matches) node.classList.remove('ui-find-match', 'ui-find-active');
      matches = [];
      matchIdx = -1;
      countEl.textContent = '0/0';
    };
    const focusMatch = (nextIdx, scroll = true) => {
      if (!matches.length) { countEl.textContent = '0/0'; return; }
      if (matchIdx >= 0 && matches[matchIdx]) matches[matchIdx].classList.remove('ui-find-active');
      matchIdx = ((nextIdx % matches.length) + matches.length) % matches.length;
      const node = matches[matchIdx];
      node.classList.add('ui-find-active');
      if (scroll) node.scrollIntoView?.({ block: 'center' });
      countEl.textContent = `${matchIdx + 1}/${matches.length}`;
    };
    const runFind = (scroll = true) => {
      const requested = scroll ? 0 : Math.max(0, matchIdx);
      clearHighlights();
      const q = findInput.value.trim().toLowerCase();
      if (!q || !codeEl) return;
      const lines = codeEl.querySelectorAll('.ui-pseudocode-line');
      for (const line of lines) {
        if ((line.textContent || '').toLowerCase().includes(q) || line.dataset.unwrapped?.toLowerCase().includes(q)) {
          line.classList.add('ui-find-match');
          matches.push(line);
        }
      }
      if (matches.length) focusMatch(Math.min(requested, matches.length - 1), scroll);
    };
    let returnFocus = null;
    const closeBar = () => {
      if (bar.hidden) return;
      clearHighlights();
      bar.hidden = true;
      const origin = returnFocus;
      returnFocus = null;
      if (!bar.isConnected) return; // never steal focus from a newer route
      if (origin?.isConnected) origin.focus?.({ preventScroll: true });
      if (!origin || document.activeElement !== origin) codeEl?.focus?.({ preventScroll: true });
    };
    const openBar = (origin = document.activeElement) => {
      if (bar.hidden) returnFocus = origin === document.body ? codeEl : origin;
      bar.hidden = false;
      findInput.focus();
      findInput.select();
      if (findInput.value.trim()) runFind();
    };
    const prevBtn = uiButton('↑', { cls: 'ui-icon-action', ariaLabel: text('前の一致', 'Previous match'), onClick: () => focusMatch(matchIdx - 1) });
    const nextBtn = uiButton('↓', { cls: 'ui-icon-action', ariaLabel: text('次の一致', 'Next match'), onClick: () => focusMatch(matchIdx + 1) });
    const closeBtn = uiButton('×', { cls: 'ui-icon-action ui-find-close', ariaLabel: text('検索を閉じる', 'Close find'), onClick: closeBar });
    findInput.addEventListener('input', () => runFind());
    findInput.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeBar(); return; }
      if (event.key === 'Enter') {
        event.preventDefault();
        const raw = findInput.value.trim();
        if (lookupAddress && !matches.length && /^0x[0-9a-f]+$/i.test(raw) && lookupAddress(raw)) return;
        focusMatch(event.shiftKey ? matchIdx - 1 : matchIdx + 1);
      }
    });
    bar.append(findInput, countEl, prevBtn, nextBtn, closeBtn);
    // REG-READER-FIND: toggling JS-style replaces matched nodes. Refresh
    // their references without scrolling away from the reader's position.
    const refresh = () => { if (!bar.hidden) runFind(false); };
    return { root: bar, open: openBar, close: closeBar, refresh };
  };
  s.root._openPseudocodeFind = (origin) => activeFindBar?.open?.(origin);

  const applyPseudoState = (state) => {
    if (!state) return;
    const bodyTop = Number(state.bodyScrollTop ?? state.scrollTop) || 0;
    s.body.scrollTop = bodyTop;
    const codeEl = content.querySelector('.ui-pseudocode');
    if (!codeEl) { pendingPseudoState = state; return; }
    pendingPseudoState = null;
    if (Number.isFinite(state.codeScrollTop)) codeEl.scrollTop = state.codeScrollTop;
    if (Number.isSafeInteger(state.selectedLineIndex) && state.selectedLineIndex >= 0) {
      const lineNodes = codeEl.querySelectorAll('.ui-pseudocode-line');
      // Counted within the preamble or within the rest, never across: a long
      // folded preamble is added after the first paint (decompiler-provenance).
      const inPrelude = state.selectedLineInPrelude === true;
      const targetLine = [...lineNodes].filter((n) => n.classList.contains('prelude') === inPrelude)[state.selectedLineIndex];
      if (targetLine) {
        for (const n of lineNodes) {
          n.classList.toggle('selected', n === targetLine);
          n.setAttribute('aria-current', n === targetLine ? 'true' : 'false');
        }
      }
    }
  };

  const rowMapper = () => {
    const region = app.store.get('currentRegion');
    if (!fixedArm64Rows(app)) return { supported: false, rowOfAddress: () => null, addrOfRow: () => null };
    return {
      supported: true,
      rowOfAddress: (a) => !region || a == null ? null : Number((a - region.vmAddr) / BigInt(instructionBytes(app))),
      addrOfRow: (row) => region ? region.vmAddr + BigInt(row) * BigInt(instructionBytes(app)) : null,
    };
  };

  const renderOverview = (res) => {
    const owner = app.ownerOf?.(addr);
    const ownerFact = ownerEvidence(owner);
    const recognition = classifyFunction(recognitionInput(app, addr, res), recognitionVendorContext(app, addr));
    const subsystems = discoverSubsystems(recognitionInput(app, addr, res));
    const grid = h('div', 'ui-card-grid');
    const summary = card(text('何をしている？', 'What does it do?'));
    const recovered = summaryText(res);
    const recoveredStatus = summaryEvidenceStatus(res);
    const ownerLead = ownerFact.unique
      ? text(`${ownerFact.unique.className} の ${ownerFact.unique.sel || 'メソッド'} として実行時メタデータから一意に識別されています。`, `Runtime metadata uniquely identifies this as ${ownerFact.unique.sel || 'a method'} on ${ownerFact.unique.className}.`)
      : ownerFact.candidates.length
        ? text('この実装アドレスは複数の Objective-C メソッドで共有されています。候補を確認してください。', 'This implementation address is shared by multiple Objective-C methods; review the candidates below.')
        : text('命令列と参照関係から、この関数の役割を確認できます。', 'Use the instructions and references below to determine this function’s role.');
    summary.body.append(h('p', 'ui-lead', recovered || ownerLead));
    summary.body.append(evidenceBadge(recovered ? recoveredStatus : ownerFact.status));
    if (ownerFact.candidates.length > 1) {
      for (const candidate of ownerFact.candidates.slice(0, 8)) summary.body.append(listRow({ title: candidate.className || text('不明なクラス', 'Unknown class'), subtitle: candidate.sel || text('メソッド名不明', 'Unknown selector'), badge: evidenceBadge('likely') }));
    }
    grid.append(summary.root);

    const identity = card(text('コードの分類', 'Code identity'));
    const recScore = Number(recognition.confidence ?? 0);
    identity.body.append(listRow({
      title: recognition.classification,
      subtitle: (recognition.evidence || []).join(' · ') || text('まだ十分な識別根拠がありません', 'Not enough identity evidence yet'),
      meta: Number.isFinite(recScore) ? 'score ' + recScore.toFixed(2) : '',
      badge: evidenceBadge(recognition.classification === 'UNKNOWN' ? 'unverified' : 'likely'),
    }));
    for (const subsystem of subsystems.slice(0, 3)) {
      const subScore = Number(subsystem.confidence ?? 0);
      identity.body.append(listRow({
        title: subsystem.subsystem,
        subtitle: (subsystem.evidence || []).join(' · '),
        meta: Number.isFinite(subScore) ? 'score ' + subScore.toFixed(2) : '',
        badge: evidenceBadge(subsystem.confidence >= 0.72 ? 'likely' : 'unverified'),
      }));
    }
    grid.append(identity.root);

    const facts = card(text('基本情報', 'Basic facts'));
    const insnCount = res.instructions || res.model?.instructions?.length || 0;
    const fnSize = res.size || (res.model?.end != null && res.model?.start != null ? Number(res.model.end - res.model.start) : 0);
    facts.body.append(listRow({ title: text('命令数', 'Instructions'), meta: String(insnCount) }));
    facts.body.append(listRow({ title: text('ブロック数', 'Basic blocks'), meta: formatBlockCount((res.model?.basicBlocks || res.model?.blocks)?.length || 0, { instructions: insnCount, size: fnSize }) }));
    facts.body.append(listRow({ title: text('アドレス', 'Address'), meta: addressText(addr), mono: true }));
    facts.body.append(listRow({ title: text('アーキテクチャ', 'Architecture'), meta: architectureOf(app) }));
    grid.append(facts.root);

    let enrichment = null;
    try { enrichment = app.v6Workbench?.getFunctionEnrichment?.(addr) ?? null; } catch { enrichment = null; }
    const cxxOwner = enrichment?.cxxClass?.primaryOwner || enrichment?.cxxClass?.className || enrichment?.cxxClass?.name || null;
    const semObj = enrichment?.semanticName || null;
    const semRole = semObj
      ? text(
          semObj.labelJa || semObj.nameEn || semObj.naming?.labelJa || semObj.naming?.nameEn || '',
          semObj.nameEn || semObj.labelJa || semObj.naming?.nameEn || semObj.naming?.labelJa || '',
        )
      : '';
    const virtualFolder = typeof enrichment?.virtualFolderPath === 'string' && enrichment.virtualFolderPath
      ? enrichment.virtualFolderPath
      : null;
    const targetClassName = cxxOwner || ownerFact.unique?.className || null;
    let classFields = [];
    if (targetClassName) {
      try {
        const rawLayout = app.v6Workbench?.getClassFields?.(targetClassName);
        if (Array.isArray(rawLayout)) classFields = rawLayout;
        else if (Array.isArray(rawLayout?.fields)) classFields = rawLayout.fields;
      } catch { classFields = []; }
    }
    if (cxxOwner || semRole || virtualFolder || classFields.length) {
      const recoveredCard = card(text('復元された構造・役割', 'Recovered structure & role'));
      if (cxxOwner) {
        recoveredCard.body.append(listRow({
          title: text('所属クラス', 'Owner class'),
          meta: String(cxxOwner),
          mono: true,
        }));
      }
      if (semRole) {
        recoveredCard.body.append(listRow({
          title: text('役割推定', 'Inferred role'),
          meta: String(semRole),
        }));
      }
      if (virtualFolder) {
        recoveredCard.body.append(listRow({
          title: text('仮想フォルダ', 'Virtual folder'),
          meta: String(virtualFolder),
          mono: true,
        }));
      }
      if (classFields.length) {
        const fieldSummary = classFields.slice(0, 6).map((f) => {
          const parts = [];
          if (f?.offset != null) {
            try { parts.push('+0x' + BigInt(f.offset).toString(16)); } catch { parts.push(String(f.offset)); }
          }
          if (f?.name || f?.fieldName) parts.push(String(f.name || f.fieldName));
          const fieldType = f?.type || f?.typeName || f?.inferredType || f?.typeHint || '';
          if (fieldType) {
            parts.push(`(${fieldType})`);
          } else {
            const byteWidth = f?.width ?? f?.size;
            if (byteWidth != null && Number.isFinite(Number(byteWidth)) && Number(byteWidth) > 0) {
              parts.push(`(${Number(byteWidth)}B)`);
            }
          }
          return parts.join(' ').trim();
        }).filter(Boolean).join(', ');
        recoveredCard.body.append(listRow({
          title: text(`推定フィールド（${classFields.length} 件）`, `Inferred fields (${classFields.length})`),
          subtitle: fieldSummary || text(`${targetClassName} のフィールド`, `Fields on ${targetClassName}`),
          meta: String(targetClassName),
          mono: true,
        }));
      }
      grid.append(recoveredCard.root);
    }
    // No 「関連ビュー」 card: the tab bar above already lists those views.
    content.replaceChildren(grid);
  };

  const resolveMatchingGoalContext = () => {
    const stored = app?.lastGoalContext && typeof app.lastGoalContext === 'object'
      ? app.lastGoalContext
      : null;
    if (!stored) return null;
    const ctxAddr = stored.targetAddr ?? stored.addr ?? stored.address ?? stored.candidate?.addr ?? null;
    if (ctxAddr == null || addr == null) return null;
    try {
      if (BigInt(ctxAddr) !== BigInt(addr)) return null;
    } catch {
      return null;
    }
    return stored;
  };

  const applyGoalLineHighlight = (lineEl, lineIndex) => {
    lineEl.classList.add('hex-goal-highlight');
    lineEl.setAttribute('data-line-index', String(lineIndex));
    // The colours are in components.css: an inline background also covered the
    // background of the selected line and left white text on pale orange.
  };

  const buildGoalBanner = (summary, highlightLines, jumpToFirst, preludeLength = 0) => {
    const banner = h('section', 'goal-candidate-summary');
    const topRow = h('div', 'goal-summary-head');
    topRow.append(h('div', 'goal-summary-title', summary.goalLabel
      ? text(`目的との関連: ${summary.goalLabel}`, `Goal context: ${summary.goalLabel}`)
      : text('目的候補の要約', 'Goal candidate summary')));
    if (summary.verdictLabel) topRow.append(h('span', 'goal-summary-verdict', summary.verdictLabel));
    banner.append(topRow);
    const [primary, ...details] = summary.evidence;
    if (primary) banner.append(h('div', 'goal-summary-headline', primary));
    if (details.length) {
      const ul = h('ul', 'goal-summary-list');
      for (const item of details) ul.append(h('li', 'goal-summary-item', item));
      banner.append(ul);
    }
    if (Array.isArray(highlightLines) && highlightLines.length && (highlightLines[0] >= 4 || highlightLines[0] < preludeLength) && jumpToFirst) {
      banner.append(uiButton(text('該当箇所へ移動', 'Jump to match'), {
        cls: 'ui-secondary-action goal-jump-btn',
        onClick: jumpToFirst,
      }));
    }
    return banner;
  };

  let pendingFallbackImageOptions = null;
  let pendingFallbackSignal = null;

  const renderPseudocode = (res) => {
    const map = rowMapper();
    if (!map.supported) {
      content.replaceChildren(unsupportedPseudocodeState());
      return;
    }
    const imageOptions = pendingFallbackImageOptions && typeof pendingFallbackImageOptions === 'object'
      ? pendingFallbackImageOptions
      : {};
    const fallbackSignal = pendingFallbackSignal || routeSignal;
    pendingFallbackImageOptions = null;
    pendingFallbackSignal = null;

    const sliceInfo = app.currentSlice?.()?.info || null;
    const symbolFor = (a) => {
      try { return app.symbols?.nameAt?.(a) || null; } catch { return null; }
    };
    const fallbackProto = app.symbols?.functionPrototypeAt?.(addr) ?? null;
    const functionPrototype = resolveUserFunctionPrototype(app.notes?.types, addr, fallbackProto);
    const dwarf = dwarfDisplayOptions(app, addr);
    const out = decompile(res.model, {
      ...imageOptions,
      ...arm64DisplayOptions(app, res.model),
      allowGeneralObjcWasm: true,
      globalDataDisplay: true,
      originalNameAt: a => app.symbols?.originalExact?.(a)?.name,
      name: app.symbols?.nameAt?.(addr), addr,
      rowOfAddress: map.rowOfAddress, addrOfRow: map.addrOfRow,
      symbolFor,
      notes: app.notes,
      ...(functionPrototype ? { functionPrototype } : {}),
      relocations: sliceInfo?.relocations || [],
      isRelocatableObject: sliceInfo?.filetype === 1,
    });
    const toolbar = h('div', 'ui-code-toolbar');
    const code = h('pre', 'ui-pseudocode mono');
    code.id = `ui-pseudocode-fb-${addr.toString(16)}`;
    code.tabIndex = 0;
    const foldBar = h('button', 'ui-prelude-fold-bar');
    foldBar.type = 'button';
    foldBar.hidden = true;
    foldBar.setAttribute('role', 'button');
    foldBar.tabIndex = 0;
    foldBar.setAttribute('aria-expanded', 'false');
    foldBar.setAttribute('aria-controls', code.id);

    const structuredRawLines = Array.isArray(out?.lines) ? out.lines : null;
    const fallbackRawText = decompiledText(out);
    cachePseudocodeForApp(app, addr, fallbackRawText, res.cacheEpoch);
    const fallbackRawLines = fallbackRawText.split('\n');

    let cleanViewOn = true;
    let notesOn = false;
    let notesTouched = false;
    let activeStringAt = null;
    let activeDataSlots = null;

    const buildActiveLines = (stringAt) => {
      if (!structuredRawLines) {
        return {
          lines: fallbackRawLines.map((t, i) => ({
            kind: 'stmt',
            indent: 0,
            text: t,
            addr: Array.isArray(out?.lineAddrs) ? out.lineAddrs[i] : null,
          })),
          text: fallbackRawText,
        };
      }
      let active = structuredRawLines;
      trackPseudocodeIdentifiers(code, active);
      if (cleanViewOn && !styleDeclined(out.warnings)) {
        try {
          const cleaned = formatCleanViewLines(structuredRawLines, {
            hideTypedefPrelude: false,
            elideDeadSpills: true,
            refineAppleSwift: true,
          });
          const baseClean = Array.isArray(cleaned?.lines) ? cleaned.lines : structuredRawLines;
          const styled = idaStyleLines(baseClean, {
            hideCompilePrelude: false,
            stringAt,
            symbolFor,
            engineOnly: engineRequired(app),
          });
          const lines = Array.isArray(styled?.lines) ? styled.lines : baseClean;
          active = nameDataSlots(dwarf ? debugLayoutsWasm(lines, dwarf) ?? lines : lines, activeDataSlots).lines;
          trackPseudocodeIdentifiers(code, active);
          if (!styled.styleSkipped) active = compactPseudoC(active, findSignatureLineIndex(active),
            { wrapExpressions: !reading.enabled });
        } catch {
          active = structuredRawLines;
        }
      }
      const renderedText = active.map((l) => (
        typeof l === 'string'
          ? l
          : (l?.kind === 'blank' ? '' : '    '.repeat(Math.max(0, l?.indent || 0)) + String(l?.text ?? ''))
      )).join('\n');
      return { lines: active, text: renderedText };
    };

    const calleeOpts = {
      resolveCallee: (name) => symbolAddress(app, name),
      onOpenCallee: (targetAddr) => router.navigate('/function/' + BigInt(targetAddr).toString() + '/pseudocode'),
      onOpenAddress: (targetAddr) => {
        setSyncAddress(app, addr, targetAddr);
        router.navigate('/code/' + BigInt(targetAddr).toString());
      },
    };
    const syncedAddr = syncAddressFor(app, addr);
    const hlBadge = h('span', 'ui-highlight-nav');
    hlBadge.hidden = true;
    const hlCount = h('span', 'ui-hint ui-highlight-count', '');
    let tokHl = null;
    const hlPrev = uiButton('↑', { cls: 'ui-icon-action', ariaLabel: text('前の出現', 'Previous occurrence'), onClick: () => tokHl?.prev?.() });
    const hlNext = uiButton('↓', { cls: 'ui-icon-action', ariaLabel: text('次の出現', 'Next occurrence'), onClick: () => tokHl?.next?.() });
    hlBadge.append(hlCount, hlPrev, hlNext);

    const goalCtx = resolveMatchingGoalContext();
    let initialHighlightLines = [];
    let initialFirstGoalHighlight = null;
    let initialGoalSummary = null;
    let activePreludeCount = 0;
    let fallbackPreludeShown = false;
    let fallbackToolbarToggle = null;
    const syncFallbackPreludeUi = (count = activePreludeCount) => {
      activePreludeCount = count;
      const hasPrelude = count > 0;
      const showLabel = text(`▸ 関数前の定義（${count} 行）を表示`, `▸ Show preamble definitions (${count} lines)`);
      const hideLabel = text(`▾ 関数前の定義（${count} 行）をたたむ`, `▾ Hide preamble definitions (${count} lines)`);
      const hint = text(
        'typedef・#pragma・#define・extern などの定義です。コピーやエクスポートには常に含まれます。',
        'Includes typedef, #pragma, #define, and extern definitions. Always included in Copy and Export.',
      );
      code.classList.toggle('fold-prelude', hasPrelude);
      code.classList.toggle('show-prelude', hasPrelude && fallbackPreludeShown);
      foldBar.hidden = !hasPrelude;
      foldBar.setAttribute('aria-expanded', String(hasPrelude && fallbackPreludeShown));
      foldBar.textContent = fallbackPreludeShown ? hideLabel : showLabel;
      foldBar.title = hint;
      if (fallbackToolbarToggle) {
        fallbackToolbarToggle.hidden = !hasPrelude;
        fallbackToolbarToggle.setAttribute('aria-pressed', String(hasPrelude && fallbackPreludeShown));
        fallbackToolbarToggle.setAttribute('aria-expanded', String(hasPrelude && fallbackPreludeShown));
        fallbackToolbarToggle.textContent = fallbackPreludeShown ? hideLabel : showLabel;
        fallbackToolbarToggle.title = hint;
      }
    };
    // Folded preamble lines are plain text until unfolded (a data blob there
    // costs one span per byte otherwise); the text is the same.
    let plainFallbackPrelude = [];
    const upgradeFallbackPrelude = () => {
      if (!plainFallbackPrelude.length) return;
      for (const { row, lineText, hasTail } of plainFallbackPrelude.splice(0)) {
        row.replaceChildren();
        appendHighlighted(row, lineText, { ...calleeOpts, isSig: false });
        if (hasTail) row.append(h('span', null, '\n'));
      }
      tokHl?.refresh?.();
    };
    const toggleFallbackPrelude = () => {
      if (activePreludeCount <= 0) return;
      fallbackPreludeShown = !fallbackPreludeShown;
      if (fallbackPreludeShown) upgradeFallbackPrelude();
      syncFallbackPreludeUi(activePreludeCount);
    };
    foldBar.addEventListener('click', toggleFallbackPrelude);
    foldBar.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault?.();
        toggleFallbackPrelude();
      }
    });

    const findBar = createPseudocodeFindBar(code);
    const copyBtn = uiButton(text('コピー', 'Copy'), { cls: 'ui-secondary-action', onClick: () => copyText(fallbackRawText, text('疑似C', 'Pseudo-C')) });
    const reading = createReadingControls(text, code, () => {
      labelReadingMode(reading.enabled, copyBtn);
      renderFallbackLines(false);
    }, { file: app.store.get('fileInfo') });
    let readingRows = null;
    const renderFallbackLines = (isInitial = false) => {
      tokHl?.destroy?.();
      tokHl = null;
      hlBadge.hidden = true;
      hlCount.textContent = '';
      code.replaceChildren();
      plainFallbackPrelude = [];

      const { lines: activeLines, text: activeText } = buildActiveLines(activeStringAt);
      const lineStrings = activeLines.map((l) => (
        typeof l === 'string'
          ? l
          : (l?.kind === 'blank' ? '' : '    '.repeat(Math.max(0, l?.indent || 0)) + String(l?.text ?? ''))
      ));
      const sigIdx = findSignatureLineIndex(activeLines);
      const prelude = preludeLength(activeLines);
      syncFallbackPreludeUi(prelude);
      readingRows = reading.enabled ? createReadingRows(activeLines, i => lineStrings[i], prelude, sigIdx) : null;

      const highlightLines = goalCtx && activeText ? findGoalHighlightLines(lineStrings, { ...goalCtx, functionAddr: addr }) : [];
      const highlightSet = new Set(highlightLines);
      let firstGoalHighlight = null;
      const noteCache = new Map();
      const noteFor = (lineObj) => {
        if (!lineObj || lineObj.kind === 'blank' || lineObj.kind === 'sig') return null;
        const key = String(lineObj.text ?? '');
        if (!noteCache.has(key)) {
          try {
            const n = explainDecompiledLine(key, { stringAt: activeStringAt });
            noteCache.set(key, n ? text(n.ja, n.en) : null);
          } catch {
            noteCache.set(key, null);
          }
        }
        return noteCache.get(key);
      };

      const commentState = { inBlockComment: false };
      for (let index = 0; index < activeLines.length; index++) {
        const lineObj = activeLines[index];
        const lineText = lineStrings[index];
        const rowClasses = ['ui-pseudocode-line'];
        if (index < prelude) rowClasses.push('prelude');
        const isSig = index === sigIdx || lineObj?.kind === 'sig';
        if (isSig) rowClasses.push('is-sig');
        const row = h('span', rowClasses.join(' '));
        const rawLineAddr = (lineObj && typeof lineObj === 'object')
          ? (lineObj.addr ?? lineObj.address ?? null)
          : (Array.isArray(out?.lineAddrs) ? out.lineAddrs[index] : null);
        const lineAddr = safeBigInt(rawLineAddr);
        if (lineAddr != null) {
          row.dataset.addr = lineAddr.toString();
          if (syncedAddr != null && lineAddr === syncedAddr) {
            row.classList.add('selected');
            row.setAttribute('aria-current', 'true');
          }
        }
        row.addEventListener('click', () => {
          const target = lineAddr ?? addr;
          setSyncAddress(app, addr, target);
        });
        if (highlightSet.has(index)) {
          applyGoalLineHighlight(row, index);
          if (!firstGoalHighlight) firstGoalHighlight = row;
        }
        const hasTail = index + 1 < activeLines.length;
        if (index < prelude && !fallbackPreludeShown && !isSig) {
          const plain = hasTail ? lineText + '\n' : lineText;
          if (plain) row.append(plain);
          plainFallbackPrelude.push({ row, lineText, hasTail });
        } else {
          appendHighlighted(row, paintedStatement(row, lineObj, lineText), { ...calleeOpts, isSig, commentState, reader: readingRows, index, reading: reading.enabled && index >= prelude });
          if (notesOn && index >= prelude) {
            const lineNote = noteFor(typeof lineObj === 'object' ? lineObj : { kind: 'stmt', text: lineText });
            if (lineNote) row.append(h('span', 'tok-cmt ui-line-note', `  // ${lineNote}`));
          }
          if (hasTail) row.append(h('span', null, '\n'));
        }
        code.append(row);
      }

      tokHl = attachTokenHighlight(code, {
        onHighlightChange: (info) => {
          const count = Number(info?.count || 0);
          if (!info || count <= 0) { hlBadge.hidden = true; return; }
          const idx = Number.isSafeInteger(info.index) ? info.index + 1 : 1;
          hlCount.textContent = `${idx}/${count}`;
          hlBadge.hidden = false;
        },
      });
      activeFallbackTokHl = tokHl;
      findBar.refresh();

      if (isInitial) {
        initialHighlightLines = highlightLines;
        initialFirstGoalHighlight = firstGoalHighlight;
        initialGoalSummary = goalCtx
          ? buildGoalCandidateSummary({
            goal: goalCtx.goal,
            candidate: goalCtx.candidate,
            pinpoint: goalCtx.pinpoint,
            fields: goalCtx.fields,
            pseudocode: activeText || null,
            disasm: goalCtx.disasm ?? res?.model?.instructions ?? null,
            functionAddr: addr,
          })
          : null;
      }
    };

    disposeProvenanceView();
    activeFallbackTokHl?.destroy?.();
    activeFallbackTokHl = null;

    fallbackReader = { reading, code, getReadingText: () => readingRows?.copy() ?? null };
    labelReadingMode(reading.enabled, copyBtn);
    renderFallbackLines(true);

    activeFindBar = findBar;
    const findBtn = uiButton(text('検索', 'Find'), { icon: 'investigate', cls: 'ui-secondary-action', onClick: (event) => findBar.open(event.currentTarget) });
    findBtn.title = text('関数内を検索（Ctrl+F）', 'Find in function (Ctrl+F)');
    const cleanToggle = uiButton(text('整形表示', 'Clean View'), {
      cls: 'ui-secondary-action',
      pressed: cleanViewOn,
      onClick: () => {
        cleanViewOn = !cleanViewOn;
        cleanToggle.setAttribute('aria-pressed', String(cleanViewOn));
        if (!notesTouched) {
          notesOn = !cleanViewOn;
          notesToggle.setAttribute('aria-pressed', String(notesOn));
        }
        renderFallbackLines(false);
      },
    });
    const notesToggle = uiButton(text('行ごとの説明', 'Line notes'), {
      cls: 'ui-secondary-action',
      pressed: notesOn,
      onClick: () => {
        notesOn = !notesOn;
        notesTouched = true;
        notesToggle.setAttribute('aria-pressed', String(notesOn));
        renderFallbackLines(false);
      },
    });
    toolbar.append(
      copyBtn,
      reading.wrap,
      cleanToggle,
      reading.button,
      notesToggle,
      findBtn,
      functionXrefsButton(),
      uiButton(text('参照文字列', 'Referenced strings'), { cls: 'ui-secondary-action', onClick: showFunctionStrings }),
      hlBadge,
    );
    fallbackToolbarToggle = uiButton('', {
      cls: 'ui-secondary-action',
      pressed: false,
      onClick: toggleFallbackPrelude,
    });
    syncFallbackPreludeUi(activePreludeCount);
    if (activePreludeCount > 0) toolbar.append(fallbackToolbarToggle);
    markMission(app, 'read-pseudo');
    const goalBanner = initialGoalSummary ? buildGoalBanner(initialGoalSummary, initialHighlightLines,
      initialFirstGoalHighlight && (() => initialFirstGoalHighlight.scrollIntoView?.({ behavior: 'smooth', block: 'center' }))) : null;
    const savedProto = savedPrototypeNotice(app, addr);
    content.classList.remove('ui-code-split');
    content.replaceChildren(...(goalBanner ? [goalBanner] : []), toolbar, findBar.root, reading.hint, ...(savedProto ? [savedProto] : []), foldBar, code);
    if (pendingPseudoState) applyPseudoState(pendingPseudoState);

    if (structuredRawLines && structuredRawLines.length > 0 && !fallbackSignal?.aborted && !routeSignal.aborted) {
      void loadDisplayDataForApp(app, structuredRawLines, { signal: fallbackSignal })
        .then(({ stringAt, slots }) => {
          if (!stringAt && slots.size === 0) return;
          if (!viewCurrent() || fallbackSignal?.aborted || routeSignal.aborted) return;
          activeStringAt = stringAt;
          activeDataSlots = slots;
          renderFallbackLines(false);
        })
        .catch(() => { /* string literal hydration is optional */ });
    }
  };

  // REG-ARM64-QUERY-AUTO (v6-reactive-explorer-and-pseudocode-ux):
  // a declined native display must not silently queue a second decompiler.
  const renderPseudocodeTab = async () => {
    const cacheEpoch = app.backend?.uiSuspended ? null : app.backend?.cacheEpoch;
    activeDecompileCleanup?.();
    activeDecompileCleanup = null;
    /* REG-STEADY-CODE (tests/ui/function-press-sync.browser.mjs): a rename, a
       note or a finished analysis pass draws the code again. The screen went
       blank, then came back at line 1 with nothing selected. The view that is
       there stays, dimmed after a moment, until the next one can take its
       place at the same line. */
    const previous = activeProvenanceView?.root?.isConnected ? activeProvenanceView : null;
    if (!previous) disposeProvenanceView();
    const put = (...nodes) => {
      disposeProvenanceView();
      content.classList.remove('ui-code-split');
      content.replaceChildren(...nodes);
    };
    if (!viewCurrent() || routeSignal.aborted) return;

    if (!app.analysisQueries) {
      const map = rowMapper();
      if (!map.supported) {
        put(unsupportedPseudocodeState());
        return;
      }
    }

    const localController = new AbortController();
    const localSignal = localController.signal;
    let cancelledByUser = false;
    let timerId = null;

    const clearTimer = () => {
      if (timerId != null) {
        clearInterval(timerId);
        timerId = null;
      }
    };
    const onRouteAbort = () => {
      clearTimer();
      if (!localController.signal.aborted) localController.abort(routeSignal.reason || 'route-aborted');
    };
    const cleanup = () => {
      clearTimer();
      routeSignal.removeEventListener('abort', onRouteAbort);
      if (activeDecompileCleanup === teardown) activeDecompileCleanup = null;
    };
    const teardown = () => {
      cleanup();
      if (!localController.signal.aborted) localController.abort('superseded');
    };
    activeDecompileCleanup = teardown;
    routeSignal.addEventListener('abort', onRouteAbort, { once: true });

    const baseLabel = text('関数を解析しています…', 'Analysing function…');
    const loadingEl = loadingState(baseLabel);
    const labelEl = loadingLabel(loadingEl);
    const cancelBtn = uiButton(text('キャンセル', 'Cancel'), {
      cls: 'ui-secondary-action',
      onClick: () => {
        if (localController.signal.aborted) return;
        cancelledByUser = true;
        cleanup();
        localController.abort('user-cancelled');
        if (viewCurrent() && !routeSignal.aborted) {
          put(emptyState(
            text('逆コンパイルをキャンセルしました', 'Decompilation cancelled'),
            text('解析を中断しました。必要なときに再試行できます。', 'Analysis was stopped. You can retry whenever you are ready.'),
            uiButton(text('再試行', 'Retry'), {
              cls: 'ui-primary-action',
              onClick: () => {
                void renderPseudocodeTab().catch((retryErr) => {
                  if (viewCurrent() && !routeSignal.aborted) {
                    put(errorState(text('表示できませんでした', 'Could not render this view'), String(retryErr && retryErr.message || retryErr)));
                  }
                });
              },
            }),
          ));
        }
      },
    });
    loadingEl.append(cancelBtn);
    if (previous) content.setAttribute('aria-busy', 'true');
    else {
      content.replaceChildren(...codeFrame(loadingEl, { assembly: app.prefs?.sideAssembly !== false }));
      content.classList.add('ui-code-split');
      content.dataset.asm = app.prefs?.sideAssembly !== false ? 'open' : 'closed';
    }

    const renderUnavailablePseudocode = (reason) => {
      const actions = h('div', 'ui-actions');
      actions.append(
        uiButton(text('アセンブリで開く', 'Open in Assembly'), {
          cls: 'ui-primary-action',
          onClick: () => router.navigate(functionTabPath(addr, 'assembly')),
        }),
        uiButton(text('関数一覧を開く', 'Browse Functions'), {
          cls: 'ui-secondary-action',
          onClick: () => router.navigate('/explorer/functions'),
        }),
      );
      const body = reasonText(reason) || text(
        'このアドレスの関数情報を取得できませんでした。アセンブリ表示または関数一覧から確認できます。',
        'Function information could not be resolved at this address. You can inspect it in Assembly or pick a function from Explorer.',
      );
      put(emptyState(
        text('このアドレスの疑似Cを表示できません', 'Pseudocode is unavailable at this address'),
        body,
        actions,
      ));
    };

    let activeLoadingBase = baseLabel;
    const startedAt = Date.now();
    timerId = setInterval(() => {
      if (disposed || routeSignal.aborted || localSignal.aborted || !viewCurrent()) {
        clearTimer();
        return;
      }
      const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
      if (elapsedSec >= 2 && labelEl) {
        labelEl.textContent = text(`${activeLoadingBase}（${elapsedSec} 秒）`, `${activeLoadingBase} (${elapsedSec}s)`);
        const answer = previous && activeSplit?.bar.querySelector('[role="status"]');
        if (answer) answer.textContent = labelEl.textContent;
      }
    }, 500);

    try {
      const currentArch = String(app.store?.get?.('architecture') || app.store?.get?.('capability')?.architecture || '').toLowerCase();
      if (requiresAssemblyView(currentArch)) {
        put(unsupportedPseudocodeState());
        return;
      }
      if (app.store?.get?.('symbolsReady') === false && app.analysisBaseSymbolsReady) {
        if (localSignal.aborted) return;
        const waitingLabel = text('シンボル復元を待機しています…', 'Waiting for symbol recovery…');
        activeLoadingBase = waitingLabel;
        if (labelEl) labelEl.textContent = waitingLabel;
        let onSymbolWaitAbort = null;
        try {
          await new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              resolve();
            };
            onSymbolWaitAbort = finish;
            if (localSignal.aborted) {
              finish();
              return;
            }
            localSignal.addEventListener('abort', onSymbolWaitAbort, { once: true });
            Promise.resolve(app.analysisBaseSymbolsReady).then(finish, finish);
          });
        } finally {
          if (onSymbolWaitAbort) localSignal.removeEventListener('abort', onSymbolWaitAbort);
        }
        if (!viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
        activeLoadingBase = baseLabel;
        if (labelEl) labelEl.textContent = baseLabel;
      }

      if (app.analysisQueries) {
        const autoWasm = arm64DisplayOptions(app).autoWasm === true;
        // A slow decompile runs off the main thread, so background analysis
        // can advance the snapshot meanwhile: re-read it and retry (bounded).
        // REG-AUTO-FOREGROUND: keep the lease through the query API's
        // post-conversion snapshot check, including any stale retry.
        const res = await interactiveQuery(app, { signal:localSignal }, async () => {
          for (let attempt = 1; ; attempt++) {
            const snapshot = await app.analysisQueries.snapshot({ signal: localSignal });
            if (!viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
            try {
              return await app.analysisQueries.decompile(snapshot, addr, { signal: localSignal, globalDataDisplay: true, autoWasm });
            } catch (err) {
              const stale = err?.name === 'AnalysisSnapshotStaleError' || err?.code === 'analysis-snapshot-stale';
              if (!stale || attempt >= 3 || localSignal.aborted) throw err;
            }
          }
        });
        if (!viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
        if (res.completeness === 'unsupported' || !res.value) {
          const reason = res?.status?.reason || '';
          if (reason.startsWith('function-analysis-unsupported-architecture:') || (!reason && !rowMapper().supported)) {
            put(unsupportedPseudocodeState());
            return;
          }
          renderUnavailablePseudocode(reason);
          return;
        }
        let initialAddr = null;
        const rawInitial = route.query?.get?.('addr');
        if (rawInitial) {
          try { initialAddr = BigInt(rawInitial); } catch { initialAddr = null; }
        }
        if (initialAddr == null) initialAddr = syncAddressFor(app, addr);
        // #10172 N4: the prologue can first map to line 22. At function
        // entry show the signature, not the first mapped expression.
        if (initialAddr != null && BigInt(initialAddr) === BigInt(addr)) initialAddr = null;
        const functionComment = app.notes?.comment?.(addr) || '';
        let codeRef = null;
        let provenanceViewRef = null;
        let findBarRef = null;

        const copyBtn = uiButton(text('コピー', 'Copy'), { icon: 'copy', cls: 'ui-secondary-action', onClick: () => {
          const copyValue = typeof provenanceViewRef?.getCompilableText === 'function'
            ? provenanceViewRef.getCompilableText()
            : codeRef?.textContent;
          if (copyValue != null) copyText(copyValue, text('疑似C', 'Pseudo-C'));
        } });
        const findBtn = uiButton(text('検索', 'Find'), { icon: 'investigate', cls: 'ui-secondary-action', onClick: (event) => findBarRef?.open?.(event.currentTarget) });
        findBtn.title = text('関数内の文字を検索（Ctrl+F）', 'Find text in this function (Ctrl+F)');
        // One row of actions; display toggles (Wrap / Clean View / type
        // definitions) are grouped in the provenance view's "View" menu. The
        // assembly is the アセンブリ tab, so it has no button here.
        const xrefsBtn = functionXrefsButton();
        /* The instructions stay beside the pseudo-C where the screen has room
           (css/theme.css decides). Put away, it leaves a narrow strip that
           brings it back; the toolbar and the tabs keep one 'Assembly' only. */
        let assemblyPane = null;
        // REG-X86-PATCH-MARKS (tests/ui/workbench-columns.browser.mjs):
        // +3 belongs to the second two-byte instruction. Share the decoded
        // widths between the two views, including when the pane is closed.
        let loadPatchedRows = null;
        let isInstructionPatched = isPatched;
        if (currentArch === 'x86_64' && patchRanges.length) {
          // REG-X86-PATCH-MARKS (#10217): the lookup can outlive first paint,
          // when the decompile signal detaches. Cancel it with this tab.
          const widthSignal = tabRenderScope.spawn('patch-widths');
          const widths = new Map();
          isInstructionPatched = address => overlapsPatch(address, BigInt(widths.get(address) || 1));
          let pending = null;
          loadPatchedRows = () => {
            if (pending) return pending;
            if (widthSignal.aborted || !viewCurrent()) return null;
            pending = loadX86Assembly(app.analysisQueries, addr, widthSignal).then(rows => {
              if (!rows?.length || !viewCurrent() || widthSignal.aborted ||
                  activeProvenanceView !== provenanceViewRef) return null;
              for (const row of rows) widths.set(row.address, row.size || row.raw?.rawBytes?.length);
              provenanceViewRef?.refreshPatchMarks();
              return rows;
            }).catch(() => {
              if (!widthSignal.aborted) recordFallback('product-base:x86-patch-widths');
              return null;
            }).then(rows => {
              // Keep successful rows shared. Reopening after an incomplete
              // or rejected load must ask again instead of replaying null.
              if (!rows) pending = null;
              return rows;
            });
            return pending;
          };
        }
        // The instruction the reader pressed in the pane; its line answers it.
        let askedFromAssembly = null;
        const assemblyStrip = uiButton('', { cls: 'ui-asm-strip', icon: 'side-pane', iconOnly: true, ariaLabel: text('アセンブリを横に表示', 'Assembly beside the code'), onClick: () => setAssemblyShown(true) });
        assemblyStrip.title = assemblyStrip.getAttribute('aria-label');
        const split = createCodeSplit({
          content, text, width: app.prefs?.sideAssemblyWidth ?? null,
          onWidth: (px) => { if (app.prefs) { app.prefs.sideAssemblyWidth = px; app.saveSettings?.('sideAssemblyWidth'); } },
        });
        // `class NSString` for an instruction that loads that class reference.
        let slotComments = new Map();
        const makeAssemblyPane = (seed = null) => createAssemblyPane({
          seed,
          isPatched: isInstructionPatched,
          text,
          load: async () => {
            if (loadPatchedRows) return loadPatchedRows();
            if (currentArch === 'x86_64') {
              return loadX86Assembly(app.analysisQueries, addr, localSignal);
            }
            let model = res.value?.model;
            if (!model?.instructions?.length) model = (await app.analyzeFunctionAt?.(addr))?.model;
            slotComments = await loadSlotCommentsForApp(app, model, { signal: localSignal });
            return model?.instructions ?? null;
          },
          nameAt: instructionNameAt,
          commentAt: (a) => [slotComments.get(String(a)), app.notes?.comment?.(a)].filter(Boolean).join(' · '),
          onSelect: (a, at) => {
            askedFromAssembly = a;
            setSyncAddress(app, addr, a);
            if (!provenanceViewRef?.lookupAddress?.(a, { scroll: 'nearest', from: 'assembly', at })) askedFromAssembly = null;
          },
          onOpenTarget: (a) => { openAddressTarget(app, router, a, { preferTab: 'pseudocode' }); },
          onOpenCode: (a) => {
            if (a != null) setSyncAddress(app, addr, a);
            router.navigate(functionTabPath(addr, 'assembly', { lineAddress: a }));
          },
          onClose: () => { setAssemblyShown(false); assemblyStrip.focus?.(); },
        });
        const setAssemblyShown = (shown, { remember = true, seed = null } = {}) => {
          if (shown === !!assemblyPane) return;
          if (shown) {
            assemblyStrip.remove();
            assemblyPane = activeAssemblyPane = makeAssemblyPane(seed);
            assemblyPane.mark(provenanceViewRef?.selectedAddresses() ?? []);
            split.open(assemblyPane.root, { animate: remember });
          } else {
            const leaving = assemblyPane;
            assemblyPane = activeAssemblyPane = null;
            split.close(() => leaving.destroy());
            content.append(assemblyStrip);
          }
          if (remember && app.prefs) { app.prefs.sideAssembly = shown; app.saveSettings?.('sideAssembly'); }
        };
        const pressedLineTop = () => provenanceViewRef?.code.querySelector('.ui-pseudocode-line.selected')?.getBoundingClientRect().top ?? null;
        const onLineSelected = (selected, addresses = [selected]) => {
          const asked = askedFromAssembly;
          askedFromAssembly = null;
          setSyncAddress(app, addr, asked ?? selected);
          if (!assemblyPane) return;
          if (asked == null) { assemblyPane.mark(addresses, { reveal: true, at: pressedLineTop() }); return; }
          assemblyPane.mark([asked, ...addresses.filter((a) => a !== asked)]);
          // Selecting the line focuses it; keep the arrow keys in the pane the reader is in.
          const from = document.activeElement;
          if (from && assemblyPane.root.contains(from)) queueMicrotask(() => { if (from.isConnected) from.focus({ preventScroll: true }); });
        };
        const extraToolbarActions = [copyBtn, findBtn, xrefsBtn];

        // Real strings for addresses like `(const char *)0x3B8` (only bytes from read-only data).
        // The same pass reads what Objective-C class, selector and CFString slots hold.
        let stringAt = null;
        let dataSlots = null;
        let pendingStringLoad = null;
        try {
          let timerId = null;
          pendingStringLoad = loadDisplayDataForApp(app, res.value?.lines, { signal: localSignal })
            .catch(() => null);
          const loaded = await Promise.race([
            pendingStringLoad,
            new Promise((resolve) => { timerId = setTimeout(() => resolve(null), 20); }),
          ]);
          if (timerId != null) clearTimeout(timerId);
          if (loaded) {
            stringAt = loaded.stringAt;
            dataSlots = loaded.slots;
            pendingStringLoad = null;
          }
        } catch { stringAt = null; dataSlots = null; pendingStringLoad = null; }
        if (!viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
        const goalCtx = resolveMatchingGoalContext();
        let goalBanner = null;
        const goalSearch = goalCtx && { ...goalCtx, functionAddr: addr };
        let originalMatches = null;
        const prepareLineHighlights = goalCtx ? (lines, jumpToFirst, originals, positions, preludeLength) => {
          const matches = new Set(findGoalHighlightLines(lines, goalSearch));
          // A formatted expression can hide the text that matched in the
          // original, e.g. a byte offset displayed as an array subscript.
          if (originals) {
            originalMatches ??= findGoalHighlightLines(originals, goalSearch);
            for (const original of originalMatches) {
              const position = positions.get(original);
              if (position != null) matches.add(position);
            }
          }
          const indices = [...matches].sort((a, b) => a - b);
          const summary = buildGoalCandidateSummary({
            goal: goalCtx.goal, candidate: goalCtx.candidate,
            pinpoint: goalCtx.pinpoint, fields: goalCtx.fields,
            pseudocode: lines.join('\n') || null,
            disasm: goalCtx.disasm ?? res?.value?.model?.instructions ?? null,
            functionAddr: addr,
          });
          // A clean-view toggle or late string lookup can change line positions.
          const previous = goalBanner;
          goalBanner = summary ? buildGoalBanner(summary, indices, jumpToFirst, preludeLength) : null;
          if (previous?.parentNode === content) {
            if (goalBanner) previous.replaceWith(goalBanner);
            else previous.remove();
          } else if (goalBanner && provenanceViewRef?.root?.parentNode === content) {
            content.prepend(goalBanner);
          }
          return { indices, apply: applyGoalLineHighlight };
        } : undefined;
        // Taken now, not when the work began: the reader may have moved since.
        const place = previous?.root.isConnected ? previous.takePlace() : null;
        const assemblySeed = place ? activeAssemblyPane?.seed() : null;
        disposeProvenanceView();
        activeSplit = split;
        const provenanceView = createDecompilerProvenanceView(res, {
          dwarf: dwarfDisplayOptions(app, addr),
          isPatched: patchRanges.length ? isInstructionPatched : null,
          onRowsRendered: () => findBarRef?.refresh(),
          onReadingChange: enabled => labelReadingMode(enabled, copyBtn),
          prepareLineHighlights,
          text, signal:routeSignal, stringAt, dataSlots,
          symbolFor:(a) => { try { return app.symbols?.nameAt?.(a) ?? null; } catch { return null; } },
          userVarNames:() => functionVarNames(app, addr),
          isCurrent:() => viewCurrent() && !routeSignal.aborted,
          currentSnapshot:() => app.analysisQueries.snapshot({ signal:routeSignal }),
          onNavigate:address => router.navigate('/code/' + address.toString()),
          onOpenInstruction:address => router.navigate(functionTabPath(address, 'assembly')),
          resolveCallee:(name) => symbolAddress(app, name),
          onOpenCallee:(targetAddr) => router.navigate('/function/' + BigInt(targetAddr).toString() + '/pseudocode'),
          onOpenString:(strAddr, literal) => { openGlobalData(app, router, strAddr, literal); },
          resolveStringLiteral:(literal) => resolveStringLiteralAddress(app, literal),
          // Tapping a global variable shows where else it is used and lets
          // the user open it, next to the occurrence counter.
          tokenActions:(token) => {
            // A local renamed to a data symbol's name is still that local.
            for (const name of functionVarNames(app, addr).values()) if (name === token) return null;
            const globalAddr = resolveGlobalTokenAddress(app, token);
            if (globalAddr == null) return null;
            return [
              { label: text('参照元', 'Xrefs'), title: text(`${token} を使っている場所`, `Where ${token} is used`), onClick: () => requireFile(app, () => showXrefs(app, globalAddr)) },
              { label: text('中身', 'Data'), title: text(`${token} の中身を開く`, `Open ${token}`), onClick: () => { openGlobalData(app, router, globalAddr, token); } },
            ];
          },
          extraToolbarActions,
          hostViewMenu: true,
          // REG-LIGHTNINGCSS-STYLE (pseudocode-offthread-decompile.test):
          // do not repeat the declined whole-body pass on each string refresh.
          idaStyle: !styleDeclined(res.value.warnings),
          engineOnly: engineRequired(app),
          wrapFile: app.store.get('fileInfo'),
          functionComment,
          initialAddr: place ? null : initialAddr,
          statusHost: split.bar,
          onSelectAddress:onLineSelected,
          onSelectNothing: () => { assemblyPane?.mark([]); },
          // Nothing in the pseudo-C stands for this instruction: show it in the
          // assembly beside it instead of lighting up an unrelated line.
          onUnmappedAddress:(a) => {
            const fromPane = askedFromAssembly != null;
            askedFromAssembly = null;
            setSyncAddress(app, addr, a);
            assemblyPane?.mark([a], { reveal: !fromPane });
            // The bar below the code says so, with a way to the full listing.
          },
          onBookmarkAddress:(targetAddr) => {
            if (targetAddr == null) return;
            const big = BigInt(targetAddr);
            const name = bookmarkLabel(app, big);
            if (guardBookmarkRestore(app)) return;
            app.bookmarks?.toggle?.(big, { name });
            const saved = !!app.bookmarks?.has?.(big);
            toast(saved
              ? text(`「${name}」をブックマークしました。`, `Bookmarked "${name}".`)
              : text(`「${name}」のブックマークを解除しました。`, `Removed bookmark "${name}".`));
          },
        });
        activeFallbackTokHl?.destroy?.();
        activeFallbackTokHl = null;
        provenanceViewRef = provenanceView;
        for (const type of ['pointerdown', 'keydown']) provenanceView.root.addEventListener?.(type, () => { askedFromAssembly = null; }, true);
        activeProvenanceView = provenanceView;
        if (provenanceView.reading) labelReadingMode(provenanceView.reading.enabled, copyBtn);
        // Start only after the cancellable display-data wait. A cancelled
        // view must never start a second request behind the loading screen.
        void loadPatchedRows?.();
        if (pendingStringLoad && typeof provenanceView?.setStringAt === 'function') {
          const loadRef = pendingStringLoad;
          pendingStringLoad = null;
          loadRef.then((late) => {
            if (!late || activeProvenanceView !== provenanceView || !viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
            provenanceView.setStringAt(late.stringAt, late.slots);
          }).catch(() => {});
        }
        markMission(app, 'read-pseudo');
        const code = provenanceView.code;
        codeRef = code;
        const cachedPseudoText = (typeof res.value?.text === 'string' && res.value.text)
          || (typeof res.value?.pseudocode === 'string' && res.value.pseudocode)
          || (Array.isArray(res.value?.lines) ? decompiledText(res.value) : '')
          || String(code?.textContent || '');
        cachePseudocodeForApp(app, addr, cachedPseudoText, cacheEpoch);
        const findBar = createPseudocodeFindBar(code, { lookupAddress: provenanceView.lookupAddress });
        findBarRef = findBar;
        activeFindBar = findBar;
        if (!provenanceView.root.contains(copyBtn)) {
          const innerToolbar = provenanceView.root.querySelector('.ui-code-toolbar');
          if (innerToolbar) innerToolbar.prepend(...extraToolbarActions);
        }
        const savedProto = savedPrototypeNotice(app, addr);
        const cut = cutCodeNote(res.value?.warnings, app, currentArch, addr, next => {
          if (!localSignal.aborted) router.navigate('/code/' + next.toString() + '?mode=asm');
        });
        code.before(findBar.root, ...(savedProto ? [savedProto] : []), ...(cut ? [cut] : []));
        content.classList.add('ui-code-split');
        content.dataset.asm = 'closed';
        content.replaceChildren(...(goalBanner ? [goalBanner] : []), provenanceView.root);
        content.append(split.bar);
        if (app.prefs?.sideAssembly !== false) setAssemblyShown(true, { remember: false, seed: assemblySeed });
        else content.append(assemblyStrip);
        // The screen's own style pass can decline where the worker's did not.
        const skipped = provenanceViewRef?.styleSkipped?.();
        const notice = decompileNotice(skipped && !styleDeclined(res.value?.warnings)
          ? { ...res, value:{ ...res.value, warnings:[...(res.value?.warnings || []), `wasm-style-skipped:${skipped}`] } } : res);
        if (notice) {
          // Sits inside the toolbar row (an ⓘ summary) so it costs no extra line.
          const innerToolbar = provenanceView.root.querySelector('.ui-code-toolbar');
          const addrAnchor = innerToolbar?.querySelector?.('.ui-toolbar-addr') || innerToolbar?.querySelector?.('.ui-view-menu');
          if (addrAnchor) addrAnchor.before(notice);
          else if (innerToolbar) innerToolbar.after(notice);
          else provenanceView.root.prepend(notice);
        }
        if (place) {
          assemblyPane?.showSeed();
          provenanceView.putPlace(place);
          assemblyPane?.mark(provenanceView.selectedAddresses());
        } else if (pendingPseudoState) applyPseudoState(pendingPseudoState);
        return;
      }

      if (machOObjectDecompileRequiresLink(app, addr)) {
        renderUnavailablePseudocode('macho-object-relocations-unapplied');
        return;
      }
      const res = await app.analyzeFunctionAt(addr, { signal: localSignal });
      if (!viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
      if (!res || !res.model) { put(errorState(text('関数を解析できません', 'Could not analyse function'), text('このアドレスは現在のコード領域の関数として解析できませんでした。', 'This address could not be analysed as a function in the current code region.'))); return; }
      let imageOptions = {};
      try {
        const { imageDecompilerOptionsForApp } = await import('../analysis/query/app-adapter.js');
        imageOptions = await imageDecompilerOptionsForApp(app, res.model, { signal: localSignal });
      } catch { imageOptions = {}; }
      if (!viewCurrent() || localSignal.aborted || routeSignal.aborted) return;
      pendingFallbackImageOptions = imageOptions && typeof imageOptions === 'object' ? imageOptions : {};
      pendingFallbackSignal = localSignal;
      renderPseudocode({ model: res.model, cacheEpoch });
    } catch (err) {
      if (cancelledByUser || localSignal.aborted || routeSignal.aborted || err?.stale || err?.name === 'StaleRequestError') return;
      if (err?.displayReason && viewCurrent()) {
        renderUnavailablePseudocode(err.displayReason);
        return;
      }
      if (err?.code === 'AUTO_WASM_REQUIRED' && viewCurrent()) {
        const assembly = uiButton(text('アセンブリで開く', 'Open in Assembly'), {
          cls:'ui-primary-action ui-open-assembly',
          onClick:() => router.navigate(functionTabPath(addr, 'assembly')),
        });
        // The worker RPC preserves causeCode and this exact producer message,
        // but not the domain/operation fields. Never infer rejection from size,
        // an arbitrary error string, or contradictory typed fields.
        const rejected = err.message === 'この関数は疑似Cに正しく直せませんでした（decompile:wasm_rejected）。アセンブリで確認してください。'
          && ((err.domain === 'decompile' && err.operation === 'wasm_rejected')
            || (err.domain == null && err.operation == null));
        put(emptyState(
          text('WASMで疑似Cを生成できませんでした', 'WASM could not generate pseudocode'),
          rejected ? text('疑似Cに正しく変換できなかったため、表示を止めました。', 'Pseudocode was withheld because it could not be converted correctly.') : '', assembly,
        ));
        return;
      }
      if (reasonText(err?.message)) {
        renderUnavailablePseudocode(err.message);
        return;
      }
      throw err;
    } finally {
      cleanup();
      // A later pass owns the dimming when this one was replaced by it.
      if (!activeDecompileCleanup) content.removeAttribute('aria-busy');
    }
  };

  function instructionNameAt(target) {
    try { return prettyName(app.symbols?.nameAt?.(target)) || null; }
    catch { recordFallback('product-base:instruction-name'); return null; }
  }

  function flowBlockSubtitle(node) {
    // PR #10210 (tests/ui/workbench-boundaries.browser.mjs): tapping a
    // clipped “bl _long_function_…” opens Code instead of the SVG title.
    // Include those full calls in the text list for touch readers.
    const parts = node.addr != null ? [addressText(node.addr)] : [];
    for (const line of node.lines.slice(0, MAX_LINES)) {
      if (/^bl\s/i.test(line) && textUnits(line) > MAX_CHARS) parts.push(line);
    }
    return parts.join(' · ');
  }

  const renderFlow = (res) => {
    const map = rowMapper();
    if (!map.supported) {
      content.replaceChildren(emptyState(text('このアーキテクチャのCFG表示は未対応です', 'CFG view is unavailable for this architecture'), text('このファイルの命令の長さが固定ではないため、図を正しく描けません。表示を止めています。', 'This view is disabled rather than assuming fixed four-byte instruction rows.')));
      return;
    }
    const graph = cfgGraph(res.model, {
      isPatched: patchRanges.length ? isPatched : null,
      rowOfAddress: map.rowOfAddress,
      nameAt: instructionNameAt,
      onNode: (_block, target) => { if (target == null) return; setSyncAddress(app, addr, target); router.navigate('/code/' + BigInt(target).toString()); },
    });
    if (!graph.nodes.length) { content.replaceChildren(emptyState(text('フローを作れませんでした', 'No control flow available'), text('この関数には図にできるブロック情報がありません。', 'This function has no graphable block information.'))); return; }
    disposeGraphWraps();
    const mode = h('div', 'ui-graph-shell');
    const graphHost = h('div', 'ui-graph-host');
    graphHost.append(trackGraphWrap(renderGraph(graph.nodes, graph.edges, { viewKey: graphViewKey('flow'), instructions: true })));
    highlightGraphNode(graphHost, graph.nodes, syncAddressFor(app, addr));
    const list = h('details', 'ui-graph-text');
    list.append(h('summary', null, text('テキスト一覧でも見る', 'View as text list')));
    const rows = h('div', 'ui-list');
    graph.nodes.forEach((node, index) => rows.append(listRow({
      title: String(node.label || node.title || node.id || `Block ${index + 1}`),
      subtitle: flowBlockSubtitle(node),
      // Same destination as tapping the block in the graph.
      onClick: node.addr != null ? () => { setSyncAddress(app, addr, node.addr); router.navigate('/code/' + BigInt(node.addr).toString()); } : null,
    })));
    list.append(rows);
    mode.append(graphHost, graphLegend('cfg'), list);
    content.replaceChildren(mode);
  };

  /** Repeats a read that the background index overtook, a few times. */
  const currentRead = async (signal, read) => {
    for (let attempt = 1; ; attempt++) {
      try { return await read(); } catch (error) {
        const stale = error?.name === 'AnalysisSnapshotStaleError' || error?.code === 'analysis-snapshot-stale';
        if (!stale || attempt >= 6 || signal.aborted) throw error;
        await new Promise(resolve => setTimeout(resolve, 60 * attempt)); // clock-ok: let the publication settle
      }
    }
  };

  const renderFlowTab = async () => {
    const tabSignal = tabRenderScope.spawn('render-flow');
    if (app.analysisQueries) {
      try {
        // REG-FLOW-STALE (tests/ui/function-overview.browser.mjs): opening the
        // flow of sub_61F2C while its file was still being indexed ended on
        // "Snapshot became stale during query". Read it again, as pseudo-C does.
        const res = await currentRead(tabSignal, async () => {
          const snapshot = await app.analysisQueries.snapshot({ signal: tabSignal });
          return app.analysisQueries.cfg(snapshot, addr, { signal: tabSignal });
        });
        if (!viewCurrent() || tabSignal.aborted) return;
        const canonical = res.completeness !== 'unsupported' && !!res.value;
        if (!canonical && !rowMapper().supported) {
          content.replaceChildren(emptyState(text('このアーキテクチャのCFG表示は未対応です', 'CFG view is unavailable for this architecture'), text('このファイルの命令の長さが固定ではないため、図を正しく描けません。表示を止めています。', 'This view is disabled rather than assuming fixed four-byte instruction rows.')));
          return;
        }
        /* No canonical CFG for this function (the fast route does not always
           build one) on an ARM64 file: fall through to the local model below
           instead of wrongly saying the architecture is unsupported. */
        if (canonical) {
          const cfg = res.value;
          const parseBlockAddr = (value) => {
            if (value == null) return null;
            if (typeof value === 'bigint') return value >= 0n ? value : null;
            if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
            if (typeof value === 'string') {
              const trimmed = value.trim();
              if (!trimmed) return null;
              try {
                const parsed = BigInt(trimmed);
                return parsed >= 0n ? parsed : null;
              } catch { return null; }
            }
            return null;
          };
          const originAddr = (origin) => {
            if (!origin || typeof origin !== 'object') return null;
            for (const candidate of [
              origin.address, origin.virtualAddress, origin.vmAddress,
              origin.virtualRange?.start, origin.addressRange?.start, origin.addresses?.[0],
            ]) {
              const parsed = parseBlockAddr(candidate);
              if (parsed != null) return parsed;
            }
            return null;
          };
          const blockAddrOf = (b, id) => {
            const direct = parseBlockAddr(b?.startAddress ?? b?.address ?? b?.addr ?? b?.start);
            if (direct != null) return direct;
            const fromOrigin = originAddr(b?.origin);
            if (fromOrigin != null) return fromOrigin;
            const insts = Array.isArray(b?.insts) ? b.insts : (Array.isArray(b?.instructions) ? b.instructions : null);
            if (insts?.length) {
              const first = parseBlockAddr(insts[0]?.address) ?? originAddr(insts[0]?.origin);
              if (first != null) return first;
            }
            const idMatch = /^(?:(?:bb|block|blk|b)[_:-]?)?(0x[0-9a-f]+)$/i.exec(id);
            if (idMatch) {
              const parsed = parseBlockAddr(idMatch[1]);
              if (parsed != null) return parsed;
            }
            if (cfg.entryBlockId != null && id === String(cfg.entryBlockId)) {
              return parseBlockAddr(addr);
            }
            return null;
          };
          const blockLinesOf = (b) => {
            if (Array.isArray(b?.lines)) return b.lines.map((line) => String(line));
            const insts = Array.isArray(b?.insts) ? b.insts : (Array.isArray(b?.instructions) ? b.instructions : null);
            if (!insts?.length) return [];
            return insts.slice(0, 24).map((inst) => {
              if (String(inst?.mnemonic ?? '').trim()) return cfgInstructionText(inst, instructionNameAt);
              const op = String(inst?.op ?? inst?.kind ?? '').trim();
              const sub = String(inst?.sub ?? '').trim();
              return sub ? `${op}.${sub}` : op;
            }).filter(Boolean);
          };
          const edgeStyle = (rawKind, explicitLabel = null) => {
            switch (rawKind) {
              case 'conditional-true': return { kind:'true', label:explicitLabel ?? text('成り立つ', 'true') };
              case 'conditional-false': return { kind:'false', label:explicitLabel ?? text('成り立たない', 'false') };
              case 'true': return { kind:'true', label:explicitLabel };
              case 'false': return { kind:'false', label:explicitLabel };
              case 'back': return { kind:'back', label:explicitLabel };
              case 'exception': return { kind:'jump', label:explicitLabel ?? text('例外', 'exception') };
              case 'indirect-candidate': return { kind:'jump', label:explicitLabel ?? text('間接候補', 'indirect') };
              case 'unknown': return { kind:'jump', label:explicitLabel ?? text('未確定', 'unknown') };
              case 'call': return { kind:'call', label:explicitLabel ?? text('呼び出し', 'call') };
              case 'tail-call': return { kind:'call', label:explicitLabel ?? text('末尾呼び出し', 'tail call') };
              default: return { kind:'jump', label:explicitLabel };
            }
          };

          const rawBlocks = Array.isArray(cfg.blocks) ? cfg.blocks : [];
          const nodes = rawBlocks.map((b, index) => {
            const id = String(b?.id ?? `b${index}`);
            const nodeAddr = blockAddrOf(b, id);
            const displayTitle = String(b?.title || b?.label || b?.name || (nodeAddr != null ? addressText(nodeAddr) : id));
            const instructions = b?.insts ?? b?.instructions;
            const patched = patchRanges.length && (isPatched(nodeAddr) ||
              (Array.isArray(instructions) && instructions.some(i => isPatched(i?.address ?? originAddr(i?.origin)))));
            const kind = b?.kind || (cfg.entryBlockId != null && id === String(cfg.entryBlockId) ? 'entry' : '');
            return {
              id,
              title: displayTitle + (patched ? text(' · 書き換え済み', ' · Patched') : ''),
              label: displayTitle,
              lines: blockLinesOf(b),
              kind,
              addr: nodeAddr,
              end: b?.endAddr ?? b?.end ?? null,
              onTap: nodeAddr != null ? () => { setSyncAddress(app, addr, nodeAddr); router.navigate('/code/' + nodeAddr.toString()); } : null,
            };
          });
          const nodeIds = new Set(nodes.map((n) => n.id));
          const edges = [];
          const seenEdges = new Set();
          const pushEdge = (fromRaw, toRaw, rawKind, explicitLabel = null) => {
            if (fromRaw == null || toRaw == null) return;
            const from = String(fromRaw);
            const to = String(toRaw);
            if (!nodeIds.has(from) || !nodeIds.has(to)) return;
            const style = edgeStyle(rawKind, explicitLabel);
            const key = JSON.stringify([from, to, style.kind, style.label ?? '']);
            if (seenEdges.has(key)) return;
            seenEdges.add(key);
            edges.push({ from, to, kind:style.kind, label:style.label });
          };
          rawBlocks.forEach((b, index) => {
            const from = String(b?.id ?? `b${index}`);
            const outgoing = Array.isArray(b?.successors)
              ? b.successors
              : (Array.isArray(b?.succs) ? b.succs : (Array.isArray(b?.outEdges) ? b.outEdges : []));
            for (const edge of outgoing) {
              if (typeof edge === 'string' || typeof edge === 'number') {
                pushEdge(from, edge, 'branch', null);
              } else if (edge && typeof edge === 'object') {
                pushEdge(from, edge.to ?? edge.target ?? edge.id, edge.kind, edge.label ?? null);
              }
            }
          });
          if (Array.isArray(cfg.edges)) {
            for (const e of cfg.edges) {
              if (e && typeof e === 'object') {
                pushEdge(e.from ?? e.source, e.to ?? e.target, e.kind, e.label ?? null);
              }
            }
          }
          if (!nodes.length) {
            content.replaceChildren(emptyState(text('フローを作れませんでした', 'No control flow available'), text('この関数には図にできるブロック情報がありません。', 'This function has no graphable block information.')));
            return;
          }
          disposeGraphWraps();
          const mode = h('div', 'ui-graph-shell');
          const graphHost = h('div', 'ui-graph-host');
          graphHost.append(trackGraphWrap(renderGraph(nodes, edges, { viewKey: graphViewKey('flow'), instructions: true })));
          highlightGraphNode(graphHost, nodes, syncAddressFor(app, addr));
          const list = h('details', 'ui-graph-text');
          list.append(h('summary', null, text('テキスト一覧でも見る', 'View as text list')));
          const rows = h('div', 'ui-list');
          nodes.forEach((node, index) => rows.append(listRow({
            title: String(node.title || node.label || node.id || `Block ${index + 1}`),
            subtitle: flowBlockSubtitle(node),
            onClick: node.addr != null ? () => { setSyncAddress(app, addr, node.addr); router.navigate('/code/' + BigInt(node.addr).toString()); } : null,
          })));
          list.append(rows);
          mode.append(graphHost, graphLegend('cfg'), list);
          content.replaceChildren(mode);
          return;
        }
      } catch (err) {
        if (tabSignal.aborted || routeSignal.aborted || err?.stale || err?.name === 'StaleRequestError') return;
        throw err;
      }
    }
    const map = rowMapper();
    if (!map.supported) {
      content.replaceChildren(emptyState(text('このアーキテクチャのCFG表示は未対応です', 'CFG view is unavailable for this architecture'), text('このファイルの命令の長さが固定ではないため、図を正しく描けません。表示を止めています。', 'This view is disabled rather than assuming fixed four-byte instruction rows.')));
      return;
    }
    const res = await currentRead(tabSignal, () => app.analyzeFunctionAt(addr, { signal: tabSignal }));
    if (!viewCurrent() || tabSignal.aborted) return;
    if (!res || !res.model) { content.replaceChildren(errorState(text('関数を解析できません', 'Could not analyse function'), text('このアドレスは現在のコード領域の関数として解析できませんでした。', 'This address could not be analysed as a function in the current code region.'))); return; }
    renderFlow(res);
  };

  let callDepth = 1;
  let callersLimit = 50;
  let calleesLimit = 50;
  const renderCalls = async () => {
    const tabSignal = tabRenderScope.spawn('render-calls');
    let displayed = null;
    let provenRange = null;
    let proofPending = false;
    const loading = loadingState(text('呼び出し関係を集めています…', 'Mapping calls…'));
    content.replaceChildren(loading);
    try {
      // REG-CALLS-RETRY (fewer-clearer-screens.test.mjs): keep the local
      // preview through stale-symbol retries. Stay strict on automatic
      // preview and refresh, while retaining explicit manual graphs.
      const indexing = app.programBusy;
      const autoWasm = programAutoWasm(app);
      // REG-CALLS-OVERLAP (scan-parallel-equivalence.test.mjs): capture
      // the outcome before awaiting local edges. A later automatic scan
      // must never replace the manual graph or redirect its refresh.
      const publication = indexing && !app.program && app.localCallGraph
        ? programPublication(indexing).then(full => full, () => null) : null;
      // REG-CALLS-UNION (fewer-clearer-screens.test.mjs): a failed
      // local scan must not abandon the independent publication or launch
      // another producer. Treat it like a missing local region.
      let preview = null;
      if (publication) {
        try {
          preview = await app.localCallGraph(addr, { signal:tabSignal, autoWasm }) ?? { program:null };
        } catch (error) {
          if (!viewCurrent() || tabSignal.aborted) return;
          recordFallback('product-base:calls-preview', error);
          preview = { program:null };
        }
      }
      let program = preview ? preview.program : await app.ensureProgram({ signal:tabSignal, autoWasm });
      if (!viewCurrent() || tabSignal.aborted) return;
      if (!autoWasm && !supportedCalls(program) && architectureOf(app) === 'x86_64' && app.backend?.disassembleAt) {
        try {
          const fn = app.symbols?.functionAt?.(addr);
          const start = safeBigInt(fn?.start ?? fn?.addr ?? addr) ?? addr;
          const end = safeBigInt(fn?.end) ?? (start + 4096n);
          const len = Number(end > start ? (end - start > 32768n ? 32768n : end - start) : 256n);
          const parseX64CallTarget = (ins) => {
            if (typeof ins?.branchTarget === 'bigint') return ins.branchTarget;
            if (typeof ins?.target === 'bigint') return ins.target;
            const m = /^(?:0x)?([0-9a-f]+)$/i.exec(String(ins?.operands || ins?.opStr || '').trim());
            if (!m) return null;
            try { return BigInt('0x' + m[1]); }
            catch (e) { recordFallback('product-base:x86_64_calls_parse', e); return null; }
          };
          const dec = await app.backend.disassembleAt(start, { architecture: 'x86_64', length: len, signal: tabSignal });
          if (!viewCurrent() || tabSignal.aborted) return;
          const insts = Array.isArray(dec?.instructions) ? dec.instructions : [];
          const callees = [];
          const seenT = new Map();
          for (const ins of insts) {
            const mn = String(ins?.mnemonic || '').trim().toLowerCase();
            if (mn !== 'call' && mn !== 'jmp') continue;
            const tgt = parseX64CallTarget(ins);
            if (tgt != null && (mn === 'call' || tgt < start || tgt >= end)) {
              const site = safeBigInt(ins?.address);
              const existing = seenT.get(tgt);
              if (existing) {
                existing.count += 1;
              } else {
                const row = { addr: tgt, site, target: tgt, to: tgt, from: site, count: 1, kind: mn === 'call' ? 'call' : 'tail-call' };
                seenT.set(tgt, row);
                callees.push(row);
              }
            }
          }
          const rawFuncs = app.symbols?.funcs;
          const funcs = (Array.isArray(rawFuncs) || ArrayBuffer.isView(rawFuncs)) ? rawFuncs : [];
          const regions = app.store?.get?.('regions') || [];
          const resolveX64CallerFn = (site) => {
            const hit = app.symbols?.functionAt?.(site);
            const hitStart = safeBigInt(hit?.start ?? hit?.addr);
            if (hitStart != null) return hitStart;
            if (!funcs.length) return null;
            let lo = 0;
            let hi = funcs.length - 1;
            let best = -1;
            while (lo <= hi) {
              const mid = (lo + hi) >>> 1;
              const fAddr = safeBigInt(funcs[mid]);
              if (fAddr == null) break;
              if (fAddr <= site) { best = mid; lo = mid + 1; }
              else hi = mid - 1;
            }
            if (best < 0) return null;
            const candidate = safeBigInt(funcs[best]);
            if (candidate == null) return null;
            const fEnd = safeBigInt(app.symbols?._functionEnd?.(best));
            if (fEnd != null && site >= fEnd) return null;
            if (regions.length) {
              const sReg = regionContainingAddress(regions, site);
              const cReg = regionContainingAddress(regions, candidate);
              if (sReg && cReg && sReg !== cReg) return null;
            }
            return site - candidate <= 0x40000n ? candidate : null;
          };
          const callerMap = new Map();
          const addCallerSite = (callerStart, site, kind = 'call') => {
            const key = callerStart != null ? `f:${callerStart}` : `s:${site}`;
            const existing = callerMap.get(key);
            if (existing) {
              existing.count += 1;
            } else {
              callerMap.set(key, {
                addr: callerStart,
                site,
                from: callerStart ?? site,
                to: start,
                callSite: site,
                count: 1,
                kind,
              });
            }
          };
          let scannedByBytes = false;
          if (typeof app.backend?.readAt === 'function' && regions.length) {
            const execRegions = regions.filter((r) => r && r.exec && r.zerofill !== true && r.vmAddr != null && r.size != null && BigInt(r.size) > 0n);
            const MAX_SCAN_BYTES = 4 * 1024 * 1024;
            const CHUNK_BYTES = 256 * 1024;
            let scannedBytes = 0;
            for (const reg of execRegions) {
              if (scannedBytes >= MAX_SCAN_BYTES) break;
              const regStart = safeBigInt(reg.vmAddr);
              const regSize = safeBigInt(reg.size);
              if (regStart == null || regSize == null || regSize <= 0n) continue;
              const regEnd = regStart + regSize;
              let cursor = regStart;
              while (cursor < regEnd && scannedBytes < MAX_SCAN_BYTES) {
                if (!viewCurrent() || tabSignal.aborted) return;
                const remainingReg = regEnd - cursor;
                const remainingBudget = BigInt(MAX_SCAN_BYTES - scannedBytes);
                const toReadBig = remainingReg < remainingBudget ? remainingReg : remainingBudget;
                const readLen = Number(toReadBig < BigInt(CHUNK_BYTES) ? toReadBig : BigInt(CHUNK_BYTES));
                if (!Number.isSafeInteger(readLen) || readLen < 5) break;
                let readRes = null;
                try {
                  readRes = await app.backend.readAt(cursor, readLen, false);
                } catch (e) {
                  recordFallback('product-base:x86_64_callers_read', e);
                  break;
                }
                if (!viewCurrent() || tabSignal.aborted) return;
                const bytes = readRes?.found && readRes.bytes ? readRes.bytes : null;
                if (!bytes || bytes.length < 5) break;
                scannedByBytes = true;
                scannedBytes += bytes.length;
                const limit = bytes.length - 5;
                for (let i = 0; i <= limit; i++) {
                  if (bytes[i] !== 0xE8) continue;
                  const rel = (bytes[i + 1] | (bytes[i + 2] << 8) | (bytes[i + 3] << 16) | (bytes[i + 4] << 24)) | 0;
                  const site = cursor + BigInt(i);
                  const tgt = (site + 5n + BigInt(rel)) & 0xFFFFFFFFFFFFFFFFn;
                  if (tgt === start) {
                    const callerStart = resolveX64CallerFn(site);
                    addCallerSite(callerStart, site, 'call');
                  }
                }
                if (bytes.length < readLen) break;
                const step = BigInt(bytes.length - 4);
                cursor += step > 0n ? step : BigInt(bytes.length);
              }
            }
          }
          if (!scannedByBytes) {
            const maxFuncs = Math.min(funcs.length, 256);
            for (let i = 0; i < maxFuncs; i++) {
              const oStart = safeBigInt(funcs[i]);
              if (oStart == null) continue;
              const oEnd = safeBigInt(app.symbols?._functionEnd?.(i)) ?? safeBigInt(app.symbols?.functionAt?.(oStart)?.end);
              const nextStart = i + 1 < funcs.length ? safeBigInt(funcs[i + 1]) : null;
              const fallbackEnd = oEnd ?? (nextStart != null && nextStart > oStart ? nextStart : oStart + 256n);
              const oLen = Number(fallbackEnd > oStart ? (fallbackEnd - oStart > 8192n ? 8192n : fallbackEnd - oStart) : 256n);
              const oDec = oStart === start
                ? dec
                : await app.backend.disassembleAt(oStart, { architecture: 'x86_64', length: oLen, signal: tabSignal }).catch((e) => {
                  recordFallback('product-base:x86_64_callers_disasm', e);
                  return null;
                });
              if (!viewCurrent() || tabSignal.aborted) return;
              for (const ins of (oDec?.instructions || [])) {
                const mn = String(ins?.mnemonic || '').trim().toLowerCase();
                if (mn !== 'call' && mn !== 'jmp') continue;
                const tgt = parseX64CallTarget(ins);
                if (tgt === start) {
                  addCallerSite(oStart, safeBigInt(ins?.address) ?? oStart, mn === 'call' ? 'call' : 'tail-call');
                }
              }
            }
          }
          const callers = Array.from(callerMap.values()).sort((a, b) => {
            const aa = a.addr ?? a.site ?? 0n;
            const bb = b.addr ?? b.site ?? 0n;
            return aa < bb ? -1 : aa > bb ? 1 : 0;
          });
          program = {
            unsupported: false,
            graphCompleteness: { supported: true, callsComplete: false },
            functionRange: (a) => {
              const f = app.symbols?.functionAt?.(a);
              if (f) {
                const fs = safeBigInt(f.start ?? f.addr ?? a) ?? a;
                return { start: fs, end: safeBigInt(f.end) ?? (fs + 4096n) };
              }
              return a === start ? { start, end } : null;
            },
            callersOf: (a, limit) => (a === start ? (limit != null ? callers.slice(0, limit) : callers) : []),
            calleesOf: (s, e, limit) => (s === start ? (limit != null ? callees.slice(0, limit) : callees) : []),
          };
        } catch (e) { recordFallback('product-base:x86_64_calls', e); }
      }
      if (!publication) {
        drawCalls(program, null);
        return;
      }
      const local = supportedCalls(program) ? program : null;
      const hint = local ? h('p', 'ui-hint', text('索引作成中です。現在の領域の結果を表示しています。', 'Indexing is in progress. Showing local results.')) : loading;
      if (local) drawCalls(local, hint, true);
      publication.then(full => {
        if (!viewCurrent() || tabSignal.aborted) return;
        if (!full) {
          hint.textContent = local
            ? text('全体の索引を取得できません。現在の領域の結果のみ表示しています。', 'The full index is unavailable. Showing local results only.')
            : text('全体の索引を取得できません。', 'The full index is unavailable.');
        } else if (local && !supportedCalls(full)) {
          hint.textContent = text('呼び出し索引が未完成です。現在の領域の結果のみ表示しています。', 'The call index is incomplete. Showing local results only.');
        } else {
          drawCalls(local && incompleteCalls(full) ? combinedCalls(local, full) : full, null);
        }
      }).catch(error => {
        if (!viewCurrent() || tabSignal.aborted) return;
        recordFallback('product-base:calls-draw', error);
        hint.textContent = local
          ? text('全体の呼び出しグラフを描画できません。現在の領域の結果のみ表示しています。', 'Could not draw the full call graph. Showing local results only.')
          : text('呼び出しグラフを描画できません。', 'Could not draw the full call graph.');
      });
    } catch (err) {
      if (tabSignal.aborted || routeSignal.aborted || err?.stale || err?.name === 'StaleRequestError') return;
      throw err;
    }

    function supportedCalls(program) {
      return program && !program.unsupported && program.graphCompleteness?.supported !== false;
    }

    // REG-CALLS-PARTIAL (fewer-clearer-screens.test.mjs): even a fresh
    // tab can receive zero edges after a region failure. Prefer the explicit
    // call coverage and qualify older indexes using their scan flags.
    function incompleteCalls(program) {
      const complete = program.graphCompleteness?.callsComplete;
      if (complete != null) return complete === false;
      return program.callsCapped || program.completeness?.complete === false;
    }

    // REG-CALLS-UNION (fewer-clearer-screens.test.mjs): a failed text scan
    // can lose local edges while other regions add proven callers. Merge the
    // bounded queries at every hop, without modifying either ProgramIndex.
    function combinedCalls(local, full) {
      function mergeRows(first, second, limit) {
        const rows = new Map();
        for (const source of [first, second]) {
          for (const row of source || []) {
            if (row.candidate || row.confidence === 'candidate') continue;
            // Match ProgramIndex grouping. Overlapping scans may count the
            // same sites, so retain the larger proven count rather than sum.
            const key = `${row.addr ?? 's' + row.site}:${row.edgeKind ?? row.kind ?? 'direct'}`;
            const prior = rows.get(key);
            if (!prior || row.count > prior.count) rows.set(key, row);
          }
        }
        return Object.assign([...rows.values()].slice(0, limit), { complete:false });
      }
      return {
        graphCompleteness:{ supported:true, callsComplete:false },
        functionRange:addr => full.functionRange?.(addr) ?? local.functionRange?.(addr),
        callersOf:(addr, limit) => mergeRows(local.callersOf?.(addr, limit), full.callersOf?.(addr, limit), limit),
        calleesOf:(start, end, limit) => mergeRows(local.calleesOf?.(start, end, limit), full.calleesOf?.(start, end, limit), limit),
      };
    }

    // REG-CALLS-END (fewer-clearer-screens.test.mjs): the last symbol
    // may have no end. Keep preview and full publication independent of
    // the query, and only redraw the most recently committed graph.
    async function resolveRootEnd() {
      if (proofPending || provenRange || !displayed?.openEnd) return;
      const api = app.analysisQueries;
      if (!api?.function || !api.snapshot) return;
      const startedLocal = displayed.localOnly;
      proofPending = true;
      try {
        const range = app.validatedFunctionRange?.(addr);
        if (!range?.ok || range.start !== addr || range.reason !== 'function-end-unproven') return;
        const snapshot = await api.snapshot({ signal:tabSignal });
        if (!viewCurrent() || tabSignal.aborted) return;
        const result = await api.function(snapshot, addr, { signal:tabSignal, texts:false });
        if (!viewCurrent() || tabSignal.aborted || api !== app.analysisQueries || !displayed) return;
        const value = result?.value, proof = value?.completeness;
        const end = proof?.provenEnd;
        if (!snapshot.snapshotId || result?.snapshotId !== snapshot.snapshotId || result.completeness !== 'complete'
          || value?.startAddress !== addr || proof?.complete !== true || typeof end !== 'bigint'
          || end <= addr || end !== value.endAddress || end > range.end || proof.regionId !== range.region.id) return;
        provenRange = { start:addr, end, regionId:proof.regionId };
        drawCalls(displayed.program, displayed.previewHint, displayed.localOnly);
      } catch (error) {
        if (viewCurrent() && !tabSignal.aborted) recordFallback('product-base:calls-end', error);
      } finally {
        // #10211 (REG-CALLS-END): a stale or partial preview must not
        // suppress a fresh proof. Publication may already have drawn the
        // full index while this request was pending. Catch up once.
        proofPending = false;
        if (startedLocal && displayed && !displayed.localOnly && !provenRange
            && viewCurrent() && !tabSignal.aborted) void resolveRootEnd();
      }
    }

    function drawCalls(program, previewHint, localOnly = false) {
      if (!viewCurrent() || tabSignal.aborted) return;
      if (!supportedCalls(program)) {
        content.replaceChildren(emptyState(
          text('呼び出し関係を構築できません', 'Call graph unsupported'),
          text('このアーキテクチャまたはフォーマットではプログラム全体の呼び出し索引に対応していません。', 'Whole-program call index is not supported for this architecture or format.'),
        ));
        return;
      }
      if (!previewHint && incompleteCalls(program)) {
        previewHint = h('p', 'ui-hint', text('呼び出し索引が未完成です。一部の呼び出しが表示されない場合があります。', 'The call index is incomplete. Some calls may be missing.'));
      }
      const fnInfo = app.symbols?.functionAt?.(addr) || null;
      const openEnd = fnInfo?.start === addr && fnInfo.end == null;
      // REG-CALLS-END: discovery can put a new start at 0x4004 inside
      // the preview's [0x4000, 0x4010) while the symbol end stays null.
      if (provenRange) {
        const current = openEnd && app.validatedFunctionRange(addr);
        if (!current?.ok || current.start !== addr || current.region.id !== provenRange.regionId
          || current.end < provenRange.end) provenRange = null;
      }
      const rootRange = provenRange;
      const graph = callGraph(program, app.symbols, addr, {
        rootRange,
        depth: callDepth, limit: 8, label: (a) => functionName(app, a),
        // A caller whose function start is unknown is drawn at its call site.
        // Name it like the Callers list does, never as a made-up sub_ function.
        siteLabel: (a) => {
          const near = app.symbols?.label?.(a);
          return typeof near === 'string' && /\+0x[0-9a-f]+$/i.test(near)
            ? prettyName(near)
            : text(`呼び出し位置 ${addressText(a)}`, `Call site ${addressText(a)}`);
        },
        onNode: (a) => openAddressTarget(app, router, a),
      });
      const shell = h('div', 'ui-graph-shell');
      const callsActions = h('div', 'ui-actions');
      const depthGroup = h('div', 'ui-segmented');
      depthGroup.setAttribute('role', 'group');
      depthGroup.setAttribute('aria-label', text('呼び出しグラフの深さ', 'Call graph depth'));
      for (const d of [1, 2, 3]) {
        const dBtn = uiButton(text(`深さ ${d}`, `${d} hop${d > 1 ? 's' : ''}`), {
          // ui-secondary-action gives the buttons the same look as the rest of
          // the toolbar and shows the chosen depth through aria-pressed; plain
          // 'ui-seg' had no style, so the buttons looked like raw browser
          // buttons and the current depth could not be seen.
          cls: 'ui-secondary-action ui-seg' + (callDepth === d ? ' is-active' : ''),
          pressed: callDepth === d,
          onClick: () => {
            if (callDepth === d) return;
            callDepth = d;
            drawCalls(program, previewHint, localOnly);
          },
        });
        dBtn.dataset.depth = String(d);
        depthGroup.append(dBtn);
      }
      /* Calls are one kind of reference; data reads, pointers and tables are
         the rest. The full 参照元 list keeps those, with names. */
      const allRefsBtn = uiButton(text('全参照元', 'All xrefs'), {
        cls: 'ui-secondary-action',
        onClick: () => requireFile(app, () => showXrefs(app, addr)),
      });
      allRefsBtn.title = text('呼び出し以外の参照（データの読み書き・ポインタ）も一覧にします', 'List every reference, including data reads, writes and pointers');
      callsActions.append(depthGroup);
      const origin = { root: h('details', 'ui-call-paths'), body: h('div', 'ui-path-list') };
      origin.root.append(h('summary', null, text('入口からの呼び出し経路', 'Call paths from an entry point')), origin.body);
      const nameOf = (a) => {
        const sym = app.symbols?.nameAt?.(a);
        if (sym) return sym;
        // A call site inside a function whose start is unknown still has a
        // nearest symbol ("_main+0x2C"); its base name tells whether it is an
        // entry point.
        // Only for addresses outside every known function: a function start
        // without a symbol would otherwise borrow the previous function's name.
        if (!app.symbols?.functionAt?.(a)) {
          const near = app.symbols?.label?.(a);
          const base = typeof near === 'string' ? near.replace(/\+0x[0-9a-f]+$/i, '') : '';
          if (base && base !== near) return base;
        }
        try {
          const enr = app.v6Workbench?.getFunctionEnrichment?.(a);
          if (enr?.displayName) return enr.displayName;
          const sem = enr?.semanticName || app.v6Workbench?.getSemanticName?.(a);
          const semName = sem?.nameEn || sem?.labelJa || sem?.naming?.nameEn || sem?.naming?.labelJa || null;
          if (semName) return semName;
        } catch { recordFallback('product-base:catch_L4106'); }
        return null;
      };
      // REG-CALLS-ENTRY (#10211, fewer-clearer-screens.test.mjs): a local
      // preview can be complete within its region and still miss _main.
      const { paths, complete } = findEntryPaths(program, nameOf, addr, { callsComplete:!previewHint });
      if (!paths.length && complete && !previewHint) {
        origin.body.append(h('p', 'ui-sub', text('入口までの道は見つかりませんでした。', 'No path from a known entry point.')));
      } else {
        for (const path of paths) {
          const row = h('div', 'ui-entry-path');
          row.append(h('span', 'ui-entry-kind', ja() ? path.ja : path.en));
          path.nodes.forEach((node, index) => {
            const isSelf = node === addr;
            const step = uiButton(functionName(app, node), { cls: 'ui-secondary-action ui-entry-step' + (isSelf ? ' is-self' : '') });
            if (!isSelf) step.addEventListener('click', () => openAddressTarget(app, router, node));
            else { step.disabled = true; step.setAttribute('aria-current', 'step'); }
            if (index) {
              const link = h('span', 'ui-entry-link');
              link.append(h('span', 'ui-entry-arrow', '→'), step);
              row.append(link);
            } else row.append(step);
          });
          origin.body.append(row);
        }
      }
      if (!complete) origin.body.append(h('p', 'ui-hint', text('一部のみ探索', 'Partial search')));

      const listsGrid = h('div', 'ui-card-grid ui-call-summary');
      const rawCallers = typeof program.callersOf === 'function' ? (program.callersOf(addr, callersLimit + 1) || []) : [];
      const callersTruncated = rawCallers.length > callersLimit;
      const callers = callersTruncated ? rawCallers.slice(0, callersLimit) : rawCallers;
      const rawCallees = typeof program.calleesOf === 'function'
        ? (program.calleesOf(fnInfo?.start ?? addr, fnInfo?.end ?? rootRange?.end ?? null, calleesLimit + 1) || [])
        : [];
      const calleesTruncated = rawCallees.length > calleesLimit;
      const callees = calleesTruncated ? rawCallees.slice(0, calleesLimit) : rawCallees;
      // REG-MACHO-DATA-XREF: keep dispatch-table uses distinct from call
      // edges (tests/phase7/issue-3882-analysis-query-xrefs-continuation.test.mjs).
      // REG-CALLS-TABLE (tests/ui/fewer-clearer-screens.test.mjs):
      // with zero callers, a slow table scan used to hide even known
      // callees. Only supplement the card that requested the lookup.
      async function appendTableReferences(body) {
        const current = () => viewCurrent() && !tabSignal.aborted && shell.parentNode === content && body.isConnected;
        const showFailure = () => body.append(h('p', 'ui-hint', text('データからの参照は確認できませんでした。', 'Data references could not be checked.')));
        try {
          const snapshot = await app.analysisQueries.snapshot({ signal:tabSignal });
          if (!current()) return;
          const refs = await app.analysisQueries.xrefs(snapshot, addr, { offset:0, limit:5, dataPointersOnly:true }, { signal:tabSignal });
          if (!current()) return;
          // REG-CALLS-TABLE (#10217, fewer-clearer-screens.test.mjs): a
          // failed provider can resolve with a status instead of rejecting.
          // Unsupported formats have no provider and need no warning.
          if (refs.status?.reason === 'data-references-failed') {
            showFailure();
            return;
          }
          const pointers = refs.value.filter(row => row.kind === 'data-pointer');
          if (pointers.length) {
            body.append(h('p', 'ui-hint', text(
              'データの表がこの関数を指しています。間接呼び出しに使われる可能性があります。',
              'A table points to this function. It may be called indirectly.')));
            for (const { site } of pointers.slice(0, 5)) {
              body.append(listRow({
                title:addressText(site), subtitle:text('データ内のポインタ', 'Data pointer'),
                onClick:() => openAddressTarget(app, router, site),
              }));
            }
          }
        } catch (error) {
          if (!current()) return;
          recordFallback('product-base:table-xrefs-unavailable');
          showFailure();
        }
      }
      // REG-CALLS-ADDRESS (#10302, tests/ui/function-overview.browser.mjs):
      // keep an address readable on touch even when the symbol is very long.
      const callRow = (target, options) => {
        const subtitle = callSubtitle(app, target);
        const row = listRow({ ...options, subtitle });
        if (subtitle === addressText(target)) row.classList.add('has-call-address');
        row.title = options.title + '\n' + subtitle;
        return row;
      };
      const appendCalls = (body, list) => {
        body.append(list);
        const remaining = list.children.length - 4;
        if (remaining <= 0) return;
        const expand = uiButton(text(`あと${remaining}件`, `Show ${remaining} more`), {
          cls: 'ui-secondary-action ui-expand-calls',
          onClick: () => {
            const open = list.classList.toggle('is-expanded');
            expand.setAttribute('aria-expanded', String(open));
            expand.textContent = open ? text('折りたたむ', 'Show fewer') : text(`あと${remaining}件`, `Show ${remaining} more`);
          },
        });
        expand.setAttribute('aria-expanded', 'false');
        body.append(expand);
      };
      const callersCard = card(text(`呼び出し元（${callers.length}${callersTruncated ? '+' : ''}）`, `Callers (${callers.length}${callersTruncated ? '+' : ''})`));
      if (!callers.length && !previewHint && rawCallers.complete !== false) {
        callersCard.body.append(h('p', 'ui-sub', text('直接の呼び出し元は確認できませんでした。', 'No direct callers confirmed.')));
        // REG-CALLS-OBJC-NONE: "no callers" for -[AppController application:…]
        // read as dead code; a message send never appears as a direct call.
        if (/^[-+]\[/.test(functionName(app, fnInfo?.start ?? addr))) {
          callersCard.body.append(h('p', 'ui-hint', text('Objective-C のメソッドは objc_msgSend から名前で呼ばれるため、呼び出し元としてここには出ません。使われていないという意味ではありません。', 'Objective-C methods are called by name through objc_msgSend, so those callers are not listed here. This does not mean the method is unused.')));
        }
      } else {
        if (callersTruncated) {
          callersCard.body.append(h('p', 'ui-hint', text(`先頭 ${callersLimit} 件を表示しています（さらに呼び出し元があります）。`, `Showing first ${callersLimit} callers; more exist.`)));
        }
        const list = h('div', 'ui-list');
        for (const item of callers) {
          const target = safeBigInt(item.addr) ?? safeBigInt(item.site);
          if (target == null) continue;
          list.append(callRow(target, {
            title: item.addr != null ? functionName(app, target) : bookmarkLabel(app, target),
            meta: item.count > 1 ? `×${item.count}` : '',
            onClick: () => (item.addr != null ? openAddressTarget(app, router, target) : openAddressInPseudocode(app, router, target)),
          }));
        }
        appendCalls(callersCard.body, list);
        if (callersTruncated) {
          callersCard.body.append(uiButton(text('さらに読み込む（+50）', 'Load more (+50)'), {
            cls: 'ui-secondary-action',
            onClick: () => { callersLimit += 50; drawCalls(program, previewHint, localOnly); },
          }));
        }
      }
      const calleesCard = card(text(`呼び出し先（${callees.length}${calleesTruncated ? '+' : ''}）`, `Callees (${callees.length}${calleesTruncated ? '+' : ''})`));
      if (openEnd && !rootRange) {
        calleesCard.body.append(h('p', 'ui-hint', text('関数の終端が未確定のため、呼び出し先が一部表示されない場合があります。', 'The function end is unknown. Some callees may be missing.')));
      }
      if (!callees.length && (!openEnd || rootRange) && !previewHint && rawCallees.complete !== false) {
        calleesCard.body.append(h('p', 'ui-sub', text('呼び出し先は見つかりませんでした。', 'No callees found.')));
      } else {
        if (calleesTruncated) {
          calleesCard.body.append(h('p', 'ui-hint', text(`先頭 ${calleesLimit} 件を表示しています（さらに呼び出し先があります）。`, `Showing first ${calleesLimit} callees; more exist.`)));
        }
        const list = h('div', 'ui-list');
        for (const item of callees) {
          const target = safeBigInt(item.addr);
          if (target == null) continue;
          list.append(callRow(target, {
            title: functionName(app, target),
            meta: item.count > 1 ? `×${item.count}` : '',
            onClick: () => openAddressTarget(app, router, target),
          }));
        }
        appendCalls(calleesCard.body, list);
        if (calleesTruncated) {
          calleesCard.body.append(uiButton(text('さらに読み込む（+50）', 'Load more (+50)'), {
            cls: 'ui-secondary-action',
            onClick: () => { calleesLimit += 50; drawCalls(program, previewHint, localOnly); },
          }));
        }
      }
      callsActions.append(allRefsBtn);
      listsGrid.append(callersCard.root, calleesCard.root);
      // REG-UI-CALLS-VIEW: repeated entry steps left no graph visible on phones.
      shell.classList.add('ui-calls');
      // REG-CALLS-RETRY (fewer-clearer-screens.test.mjs): renderGraph may
      // throw after the lists are built. Keep the visible preview's pan,
      // zoom and click handlers alive until the new shell is ready.
      const legend = graphLegend('call');
      const graphWrap = renderGraph(graph.nodes, graph.edges, { viewKey: graphViewKey('calls') });
      try {
        const side = h('div', 'ui-call-side');
        side.append(listsGrid, origin.root);
        shell.append(side, callsActions, graphWrap, legend);
        if (previewHint) shell.prepend(previewHint);
        // REG-CALLS-RETRY (fewer-clearer-screens.test.mjs): even the DOM
        // swap can fail. Keep the previous wrappers tracked until it commits.
        content.replaceChildren(shell);
      } catch (error) {
        if ('dispose' in graphWrap && typeof graphWrap.dispose === 'function') graphWrap.dispose();
        throw error;
      }
      disposeGraphWraps();
      trackGraphWrap(graphWrap);
      displayed = { program, previewHint, localOnly, openEnd };
      void resolveRootEnd();
      // #10211 / #10214: publish the graph synchronously and never append
      // table references to a preview replaced during the lookup.
      // REG-CALLS-TABLE: a partial index cannot rule out callers, but
      // an independently confirmed data pointer still belongs on the card.
      if (!localOnly && !callers.length && app.analysisQueries?.xrefs) {
        void appendTableReferences(callersCard.body);
      }
    }
  };

  const renderEvidence = (res) => {
    const stack = h('div', 'ui-evidence-stack');
    const name = app.symbols?.nameAt?.(addr);
    const boundaryEvidence = app.symbols?.functionEvidence?.(addr);
    const nameEvidence = app.symbols?.nameEvidence?.(addr);
    const boundaryStatus = provenanceStatus(boundaryEvidence);
    const nameStatus = provenanceStatus(nameEvidence);
    stack.append(listRow({ title: text('関数境界', 'Function boundary'), subtitle: addressText(addr), meta: boundaryEvidence?.source === 'unverified' ? '' : boundaryEvidence?.source || text('由来不明', 'unknown source'), badge: evidenceBadge(boundaryStatus === 'manual' ? 'unverified' : boundaryStatus) }));
    stack.append(listRow({ title: text('関数名', 'Function name'), subtitle: name || text('シンボル名なし', 'No symbol name'), meta: nameStatus === 'manual' ? text('手動 / User', 'Manual / User') : (nameEvidence?.source === 'unverified' ? '' : nameEvidence?.source || ''), badge: evidenceBadge(nameStatus === 'manual' ? 'unverified' : nameStatus) }));

    const deterministic = Array.isArray(res.evidence) ? res.evidence : [];
    deterministic.slice(0, 80).forEach((item, index) => stack.append(listRow({
      title: evidenceTitle(item, index),
      subtitle: evidenceSubtitle(item),
      badge: evidenceBadge(evidenceStatus(item)),
    })));

    const runtime = runtimeEvidenceForApp(app, addr);
    runtime.slice(-20).forEach((item, index) => stack.append(listRow({
      title: text('実行時観測: ', 'Runtime observation: ') + evidenceTitle(item, index),
      subtitle: evidenceSubtitle(item),
      badge: evidenceBadge(evidenceStatus(item)),
    })));

    const proof = Array.isArray(res.rewriteProof) ? res.rewriteProof : [];
    proof.slice(0, 30).forEach((item) => stack.append(listRow({
      title: text('逆コンパイル変換: ', 'Decompiler rewrite: ') + String(item.rule || item.name || item.proof?.kind || 'rewrite'),
      subtitle: item.proof?.detail || item.detail || '',
      badge: evidenceBadge('confirmed'),
    })));

    const goalCtx = resolveMatchingGoalContext();
    if (goalCtx) {
      const goalSummary = buildGoalCandidateSummary({
        goal: goalCtx.goal,
        candidate: goalCtx.candidate,
        pinpoint: goalCtx.pinpoint,
        fields: goalCtx.fields,
        disasm: goalCtx.disasm ?? res?.model?.instructions ?? null,
        functionAddr: addr,
      });
      if (goalSummary) {
        const goalVerdict = goalSummary.verdict === 'confirmed'
          ? 'confirmed'
          : (goalSummary.verdict === 'likely' ? 'likely' : 'unverified');
        stack.append(listRow({
          title: goalSummary.goalLabel
            ? text(`目的との関連: ${goalSummary.goalLabel}`, `Goal context: ${goalSummary.goalLabel}`)
            : text('目的検索の根拠', 'Goal investigation evidence'),
          subtitle: goalSummary.evidence.join(' · '),
          badge: evidenceBadge(goalVerdict),
        }));
      }
    }
    const note = card(text('表示の意味', 'How to read this'), { subtitle: text('「確認済み」はバイナリまたは実行観測に直接結び付いた事実です。推論は「可能性が高い」「未確認」のまま分離します。ランキング点を確率として表示しません。', 'Confirmed is reserved for facts tied directly to binary/runtime evidence. Inference remains Likely or Unverified; ranking scores are not presented as probabilities.') });
    const nodes = [note.root, stack];
    if (Array.isArray(res.warnings) && res.warnings.length) {
      const warnings = card(text('未解決 / 注意', 'Unresolved / warnings'));
      for (const warning of res.warnings.slice(0, 20)) warnings.body.append(listRow({ title: String(warning), badge: evidenceBadge('unverified') }));
      nodes.push(warnings.root);
    }
    content.replaceChildren(...nodes);
  };

  const renderEvidenceTab = async () => {
    const tabSignal = tabRenderScope.spawn('render-evidence');
    content.replaceChildren(loadingState(text('根拠を集めています…', 'Collecting evidence…')));
    if (app.analysisQueries) {
      try {
        const snapshot = await app.analysisQueries.snapshot({ signal: tabSignal });
        const res = await app.analysisQueries.evidence(snapshot, { functionId: addr }, { limit: 100 }, { signal: tabSignal });
        if (!viewCurrent() || tabSignal.aborted) return;
        const stack = h('div', 'ui-evidence-stack');
        const name = app.symbols?.nameAt?.(addr);
        const boundaryEvidence = app.symbols?.functionEvidence?.(addr);
        const nameEvidence = app.symbols?.nameEvidence?.(addr);
        const boundaryStatus = provenanceStatus(boundaryEvidence);
        const nameStatus = provenanceStatus(nameEvidence);
        stack.append(listRow({ title: text('関数境界', 'Function boundary'), subtitle: addressText(addr), meta: boundaryEvidence?.source === 'unverified' ? '' : boundaryEvidence?.source || text('由来不明', 'unknown source'), badge: evidenceBadge(boundaryStatus === 'manual' ? 'unverified' : boundaryStatus) }));
        stack.append(listRow({ title: text('関数名', 'Function name'), subtitle: name || text('シンボル名なし', 'No symbol name'), meta: nameStatus === 'manual' ? text('手動 / User', 'Manual / User') : (nameEvidence?.source === 'unverified' ? '' : nameEvidence?.source || ''), badge: evidenceBadge(nameStatus === 'manual' ? 'unverified' : nameStatus) }));

        const items = Array.isArray(res.value) ? res.value : [];
        items.forEach((item, index) => {
          const itemEvidence = item?.evidence ?? item;
          const status = item?.verdict ?? evidenceStatus(itemEvidence);
          stack.append(listRow({
            title: evidenceTitle(itemEvidence, index),
            subtitle: evidenceSubtitle(itemEvidence),
            badge: evidenceBadge(status),
          }));
        });
        const goalCtx = resolveMatchingGoalContext();
        if (goalCtx) {
          const goalSummary = buildGoalCandidateSummary({
            goal: goalCtx.goal,
            candidate: goalCtx.candidate,
            pinpoint: goalCtx.pinpoint,
            fields: goalCtx.fields,
            disasm: goalCtx.disasm ?? null,
            functionAddr: addr,
          });
          if (goalSummary) {
            const goalVerdict = goalSummary.verdict === 'confirmed'
              ? 'confirmed'
              : (goalSummary.verdict === 'likely' ? 'likely' : 'unverified');
            stack.append(listRow({
              title: goalSummary.goalLabel
                ? text(`目的との関連: ${goalSummary.goalLabel}`, `Goal context: ${goalSummary.goalLabel}`)
                : text('目的検索の根拠', 'Goal investigation evidence'),
              subtitle: goalSummary.evidence.join(' · '),
              badge: evidenceBadge(goalVerdict),
            }));
          }
        }
        const note = card(text('表示の意味', 'How to read this'), { subtitle: text('「確認済み」はバイナリまたは実行観測に直接結び付いた事実です。推論は「可能性が高い」「未確認」のまま分離します。ランキング点を確率として表示しません。', 'Confirmed is reserved for facts tied directly to binary/runtime evidence. Inference remains Likely or Unverified; ranking scores are not presented as probabilities.') });
        content.replaceChildren(note.root, stack);
        return;
      } catch (err) {
        if (tabSignal.aborted || routeSignal.aborted || err?.stale || err?.name === 'StaleRequestError') return;
        throw err;
      }
    }
    const res = await app.analyzeFunctionAt(addr, { signal: tabSignal });
    if (!viewCurrent() || tabSignal.aborted) return;
    if (!res || !res.model) { content.replaceChildren(errorState(text('関数を解析できません', 'Could not analyse function'), text('このアドレスは現在のコード領域の関数として解析できませんでした。', 'This address could not be analysed as a function in the current code region.'))); return; }
    renderEvidence(res);
  };

  const renderRuntimeTab = () => {
    const runScope = createChildTaskScope(routeSignal);
    const ioScope = createChildTaskScope(routeSignal);
    const root = h('div', 'ui-card-grid ui-runtime-grid');
    const c = card(text('実行記録', 'Execution trace'), { subtitle: text('関数を単独で動かし、分岐や書き込みを記録します。', 'Run the function in isolation and record branches and writes.') });
    const resultHost = h('div', 'ui-runtime-result');
    const custom = h('textarea', 'ui-runtime-args');
    custom.rows = 3;
    custom.maxLength = 384;
    custom.placeholder = '0x22, -3';
    custom.setAttribute('aria-label', text('試す整数引数', 'Integer arguments to test'));
    const help = h('p', 'ui-runtime-help', text('1行に最大4個、4行まで', 'Up to four per line, four lines'));
    help.append(noteButton(text(
      '10進数か、0x を付けた16進数で書きます。空欄なら既定値を使います。「実行記録」は1行目の値で動かします。',
      'Write decimal numbers, or hexadecimal with 0x. Leave blank for defaults. The execution trace uses the first line.',
    ), { label:text('入力の書き方', 'How to write the inputs') }));
    const readArguments = host => {
      const inputs = parseRuntimeInputs(custom.value);
      if (inputs === null) host.replaceChildren(errorState(
        text('整数引数を確認してください', 'Check the integer arguments'),
        text('1行4個・最大4行。64ビット整数の範囲で、式や小数は使えません。',
          'Use up to four 64-bit integers per line, at most four lines, without expressions or fractions.'),
      ));
      return inputs;
    };
    const stopReason = (stop) => new Map([
      ['return', text('関数から復帰', 'Returned')], ['unsupported', text('未対応の命令', 'Unsupported instruction')],
      ['timeout', text('時間切れ', 'Timed out')], ['error', text('実行エラー', 'Execution error')],
      ['limit', text('命令数の上限', 'Instruction limit')], ['fault', text('実行中に異常停止', 'Execution fault')],
      ['exception', text('実行中の例外', 'Execution exception')],
      ['breakpoint', text('ブレークポイント', 'Breakpoint')], ['abort', text('中断', 'Aborted')],
    ]).get(stop) || text(`途中で停止（${stop}）`, `Stopped (${stop})`);
    const run = uiButton(text('ローカル実行で観測する', 'Run local observation'), { cls: 'ui-primary-action' });
    run.addEventListener('click', async () => {
      run.disabled = true;
      const runSignal = runScope.spawn('runtime-run-replaced');
      const inputs = readArguments(resultHost);
      if (!inputs) { run.disabled = false; return; }
      const args = inputs[0] || null;
      resultHost.replaceChildren(loadingState(text('実行して観測しています…', 'Running and collecting observations…')));
      try {
        const result = await traceAppFunction(app, addr, {
          ...(args ? { args, objectAsArg0: false } : {}),
          signal: runSignal, maxSteps: 12000, timeoutMs: 1500, limit: 4096,
        });
        if (!viewCurrent() || runSignal.aborted) return;
        const obs = result.observation || {};
        const { kind: stop, code, detail } = runtimeStopInfo(obs);
        const recorded = observedRuntimeInputs(result);
        const list = h('div', 'ui-list');
        list.append(listRow({
          title: args ? text('入力した引数', 'Entered arguments') : text('既定の試行条件', 'Default trial'),
          subtitle: args ? args.map(String).join(', ') : recorded?.syntheticArg0
            ? text('先頭引数はサンドボックスの仮オブジェクトです。', 'The first argument is a synthetic sandbox object.')
            : text('入力は指定していません。', 'No arguments were entered.'),
        }));
        list.append(listRow({
          title: text('実際に渡した引数（64ビット）', 'Actual arguments (64-bit)'),
          subtitle: recorded ? recorded.args.map(formatRuntimeWord).join(', ') || '—'
            : text('記録なし', 'Not recorded'),
          mono: true,
        }));
        list.append(listRow({ title: text('停止理由', 'Stop reason'), subtitle: [stopReason(stop), runtimeStopText({ code, detail }, text) ?? [detail, code].filter(Boolean).join(' · ')].filter(Boolean).join(' · ') }));
        list.append(listRow({ title: text('実行命令数', 'Executed instructions'), meta: String(obs.steps ?? '—') }));
        list.append(listRow({ title: text('この試行の戻り値（x0）', 'Return register (x0) on this trial'), meta: stop === 'return' ? formatRuntimeWord(obs.returnValue) : '—', mono: true }));
        list.append(listRow({ title: text('分岐観測', 'Observed branches'), meta: String(obs.branches?.length || 0) }));
        list.append(listRow({ title: text('メモリ書き込み', 'Memory writes'), meta: String(obs.stores?.length || obs.memoryDelta?.length || 0) }));
        list.append(listRow({ title: text('実行で得た根拠', 'Runtime evidence'), meta: String(result.evidence?.length || 0), badge: evidenceBadge(result.evidence?.length ? 'confirmed' : 'unverified') }));
        resultHost.replaceChildren(list);
      } catch (error) {
        if (!disposed && !runSignal.aborted && !routeSignal.aborted) {
          resultHost.replaceChildren(errorState(text('ローカル実行を完了できませんでした', 'Local runtime observation could not complete'), String(error?.message || error)));
        }
      } finally {
        if (!disposed && !routeSignal.aborted) run.disabled = false;
      }
    });
    c.body.append(run, resultHost);

    const io = card(text('入力と出力', 'Inputs and outputs'), { subtitle: text('入力値を変えて戻り値を比較します。', 'Compare return values for different inputs.') });
    const ioHost = h('div', 'ui-io-result');
    const ioRun = uiButton(text('入力値を試す', 'Test inputs'), { cls: 'ui-secondary-action ui-io-run' });
    ioRun.addEventListener('click', async () => {
      if (guardFileLoading(app)) return;
      ioRun.disabled = true;
      const ioSignal = ioScope.spawn('io-probe-replaced');
      const inputs = readArguments(ioHost);
      if (!inputs) { ioRun.disabled = false; return; }
      const customInputs = inputs.length ? inputs : null;
      ioHost.replaceChildren(loadingState(text('実行しています…', 'Running…')));
      try {
        let arity = null;
        if (!customInputs) try {
          const snap = await app.analysisQueries.snapshot({ signal: ioSignal });
          const dec = await app.analysisQueries.decompile(snap, addr, { signal: ioSignal, ...arm64DisplayOptions(app) });
          const decSource = dec?.value?.pseudocode
            ?? dec?.value?.code
            ?? dec?.value?.text
            ?? (Array.isArray(dec?.value?.lines) ? dec.value.lines.map((l) => (typeof l === 'string' ? l : (l?.text ?? ''))).join('\n') : '');
          arity = arityFromPseudocode(decSource);
        } catch (err) { if (ioSignal.aborted) return; }
        const { rows } = await probeFunction(app, addr, { trace: traceAppFunction, arity, customInputs, signal: ioSignal });
        if (!viewCurrent() || ioSignal.aborted) return;
        const rule = customInputs ? null : summarizeProbe(rows, { ja: ja() });
        const table = h('table', 'ui-io-table');
        const head = h('tr');
        for (const label of [text('入力', 'Input'), text('出力（x0）', 'Output (x0)'), text('状態', 'Status')]) head.append(h('th', null, label));
        const thead = h('thead'); thead.append(head); table.append(thead);
        const body = h('tbody');
        const stopText = (r) => [stopReason(r.stop),
          r.writes ? text(`書き込み ${r.writes}`, `${r.writes} writes`) : '',
          r.code, r.detail,
        ].filter(Boolean).join(' · ');
        for (const r of rows) {
          const tr = h('tr');
          const input = h('td', 'mono', customInputs ? r.args.map(String).join(', ') : formatArgs(r.args));
          if (r.actual) {
            const synthetic = !customInputs && r.args.length === 0 && r.actual.syntheticArg0;
            const label = synthetic ? text('仮オブジェクト: ', 'Synthetic object: ') : text('実際: ', 'Actual: ');
            input.append(h('small', null, label + (r.actual.args.map(formatRuntimeWord).join(', ') || '—')));
          }
          const output = h('td', 'mono', formatRuntimeWord(r.rawOut));
          if (!customInputs && r.out != null) output.append(h('small', null,
            text('符号付き表示: ', 'Signed view: ') + formatValue(r.out)));
          tr.append(input, output, h('td', null, stopText(r)));
          body.append(tr);
        }
        table.append(body);
        const parts = [];
        if (rule) parts.push(h('p', 'ui-io-rule', text(`きまり（試した範囲・符号付き値）: ${rule}`, `Rule (tested inputs, signed values): ${rule}`)));
        parts.push(table);
        ioHost.replaceChildren(...parts);
      } catch (error) {
        if (!disposed && !ioSignal.aborted && !routeSignal.aborted) ioHost.replaceChildren(errorState(text('実行できませんでした', 'Could not run'), String(error?.message || error)));
      } finally {
        if (!disposed && !routeSignal.aborted) ioRun.disabled = false;
      }
    });
    io.body.append(custom, help, ioRun, ioHost);
    root.append(io.root, c.root);

    // #10273: showDebugger opens the local emulator, with no bridge.
    const capability = card(text('ブラウザ内デバッガ', 'Browser debugger'), {
      subtitle: text('ARM64 エミュレータで関数をステップ実行します。', 'Step through the function in the browser’s ARM64 emulator.'),
    });
    capability.body.append(uiButton(text('デバッガを開く', 'Open advanced debugger'), { cls: 'ui-secondary-action', onClick: () => showDebugger(app, addr) }));
    root.append(capability.root);
    content.replaceChildren(root);
  };

  const fallbackRouteController = routeContext.signal ? null : new AbortController();
  const routeSignal = routeContext.signal || fallbackRouteController.signal;
  const tabRenderScope = createChildTaskScope(routeSignal);

  refreshActiveTabOnRename = () => {
    if (!viewCurrent() || routeSignal.aborted) return;
    if (tab === 'pseudocode') {
      tabRenderScope.spawn('rename-refresh-pseudocode');
      void renderPseudocodeTab().catch(() => {});
    } else if (tab === 'calls') {
      void renderCalls().catch(() => {});
    } else if (tab === 'flow') {
      void renderFlowTab().catch(() => {});
    } else if (tab === 'evidence') {
      void renderEvidenceTab().catch(() => {});
    } else if (tab === 'overview' || !tab) {
      const tabSignal = tabRenderScope.spawn('rename-refresh-overview');
      void app.analyzeFunctionAt(addr, { signal: tabSignal })
        .then((res) => { if (viewCurrent() && !tabSignal.aborted && res?.model) renderOverview(res); })
        .catch(() => {});
    }
  };

  (async () => {
    try {
      if (tab === 'calls') {
        await renderCalls();
      } else if (tab === 'runtime') {
        renderRuntimeTab();
      } else if (tab === 'pseudocode') {
        await renderPseudocodeTab();
      } else if (tab === 'flow') {
        await renderFlowTab();
      } else if (tab === 'evidence') {
        await renderEvidenceTab();
      } else {
        const tabSignal = tabRenderScope.spawn('initial-overview');
        let res = await app.analyzeFunctionAt(addr, { signal: tabSignal });
        if (!viewCurrent() || tabSignal.aborted) return;
        if ((!res || !res.model) && app.analysisQueries) {
          try {
            const snapshot = await app.analysisQueries.snapshot({ signal: tabSignal });
            const [cfgRes, decRes] = await Promise.all([
              app.analysisQueries.cfg(snapshot, addr, { signal: tabSignal }).catch(() => { recordFallback('product-base:x86_64_overview_cfg'); return null; }),
              app.analysisQueries.decompile(snapshot, addr, { globalDataDisplay: true, signal: tabSignal }).catch(() => { recordFallback('product-base:x86_64_overview_decompile'); return null; }),
            ]);
            if (!viewCurrent() || tabSignal.aborted) return;
            const cfgVal = cfgRes && cfgRes.completeness !== 'unsupported' ? cfgRes.value : null;
            const decVal = decRes && decRes.completeness !== 'unsupported' ? decRes.value : null;
            if (cfgVal || decVal) {
              const blocks = Array.isArray(cfgVal?.blocks) ? cfgVal.blocks : [];
              const allInsts = blocks.flatMap((b) => Array.isArray(b?.insts) ? b.insts : []);
              const lastIns = allInsts.at(-1);
              const fnEnd = lastIns && typeof lastIns.address === 'bigint'
                ? lastIns.address + BigInt(lastIns.rawBytes?.length || lastIns.size || 1)
                : addr;
              res = {
                addr,
                instructions: allInsts.length,
                size: Number(fnEnd > addr ? fnEnd - addr : 0n),
                pseudocode: decVal?.pseudocode || '',
                model: {
                  start: addr,
                  end: fnEnd,
                  basicBlocks: blocks,
                  blocks,
                  instructions: allInsts,
                },
              };
            }
          } catch (e) { recordFallback('product-base:x86_64_overview', e); }
        }
        if (!res || !res.model) { content.replaceChildren(errorState(text('関数を解析できません', 'Could not analyse function'), text('このアドレスは現在のコード領域の関数として解析できませんでした。', 'This address could not be analysed as a function in the current code region.'))); return; }
        renderOverview(res);
      }
    } catch (err) {
      if (viewCurrent() && !routeSignal.aborted) {
        content.classList.remove('ui-code-split');
        if (isBinaryUnboundError(err) || !app.store?.get?.('fileInfo')) content.replaceChildren(renderBinaryUnboundCard(app));
        else content.replaceChildren(errorState(text('表示できませんでした', 'Could not render this view'), String(err && err.message || err)));
      }
    }
  })();

  return {
    root: s.root,
    getState: () => {
      const codeEl = content.querySelector('.ui-pseudocode');
      let selectedLineIndex = null;
      let selectedLineInPrelude = false;
      if (codeEl) {
        const counts = [0, 0];
        for (const lineEl of codeEl.querySelectorAll('.ui-pseudocode-line')) {
          const inPrelude = lineEl.classList.contains('prelude');
          if (lineEl.classList.contains('selected')) { selectedLineIndex = counts[+inPrelude]; selectedLineInPrelude = inPrelude; break; }
          counts[+inPrelude]++;
        }
      }
      return {
        scrollTop: s.body.scrollTop,
        bodyScrollTop: s.body.scrollTop,
        codeScrollTop: codeEl ? codeEl.scrollTop : 0,
        selectedLineIndex,
        selectedLineInPrelude,
      };
    },
    restoreState: (state) => {
      if (!state) return;
      if (tab === 'pseudocode') applyPseudoState(state);
      else s.body.scrollTop = Number(state.bodyScrollTop ?? state.scrollTop) || 0;
    },
    dispose: () => {
      disposed = true;
      tabRenderScope.abort('function-workspace-disposed');
      disposeGraphWraps();
      tabbar.disposeScrollStrip?.();
      disposeProvenanceView();
      activeFallbackTokHl?.destroy?.();
      activeFallbackTokHl = null;
      activeFindBar = null;
      activeDecompileCleanup?.();
      activeDecompileCleanup = null;
      document.removeEventListener('hex:notes-attached', onNotesAttached);
      content.removeEventListener('contextmenu', onPseudocodeContextMenu);
      detachPseudoLongPress();
      document.removeEventListener('hex:symbol-renamed', onSymbolRenamed);
      inferredLabel.dispose();
      document.removeEventListener('hex:analysis-propagated', onAnalysisPropagated);
      if (typeof unsubBookmarks === 'function') unsubBookmarks();
      if (typeof unsubNotes === 'function') unsubNotes();
      fallbackRouteController?.abort('function-workspace-disposed');
    },
  };
}

export function findingIdentifier(item, idx) {
  if (item?.id != null && item.id !== '') return String(item.id);
  if (item?.findingId != null && item.findingId !== '') return String(item.findingId);
  if (item?.claimId != null && item.claimId !== '') return String(item.claimId);
  if (item?.key != null && item.key !== '') return String(item.key);
  const goal = item?.goal?.text || item?.goal?.id || item?.goal || item?.title || item?.name || 'finding';
  const addr = item?.addr ?? item?.address ?? item?.functionAddr ?? item?.function;
  const addrBig = safeBigInt(addr);
  const addrStr = addrBig != null ? addrBig.toString(16) : (addr != null ? String(addr) : 'global');
  const kind = item?.kind || item?.type || item?.claimType || item?.verdict || '';
  const evidenceId = item?.evidenceId || item?.evidence?.id || '';
  const rawKey = `${goal}:${addrStr}:${kind}:${evidenceId}`;
  let hash = 5381;
  for (let i = 0; i < rawKey.length; i++) {
    hash = ((hash << 5) + hash) + rawKey.charCodeAt(i);
    hash = hash & hash;
  }
  return 'f-' + (hash >>> 0).toString(16);
}

function renderFindingDetail(app, router, findingId) {
  const report = app.autoReport && app.autoReport.report;
  const findings = (report && (report.findings || report.results || report.goals)) || [];
  const targetId = String(findingId ?? '');
  const item = findings.find((f, idx) => findingIdentifier(f, idx) === targetId || String(f.id ?? f.claimId ?? f.key ?? '') === targetId);
  const s = screen(text('結果の詳細', 'Finding Detail'), {
    id: 'finding',
    subtitle: item ? (item.title || item.label || item.goal?.text || item.goal || text('解析結果', 'Finding')) : text('結果が見つかりません', 'Finding not found'),
  });
  if (!item) {
    s.body.append(emptyState(
      text('結果が見つかりません', 'Finding not found'),
      text('このIDの結果は現在の解析結果に存在しないか、更新されました。', 'This finding ID is not present in current analysis results or has expired.'),
      uiButton(text('結果一覧へ', 'Back to Results'), { cls: 'ui-primary-action', onClick: () => router.navigate('/results') })
    ));
    return { root: s.root };
  }
  const title = item.title || item.label || item.goal?.text || item.goal || text('解析結果', 'Finding');
  const address = item.addr ?? item.address ?? item.functionAddr ?? item.function;
  const c = card(String(title), { subtitle: address != null ? addressText(address) : '' });
  const verdict = item.verdict || (item.confirmed ? 'confirmed' : item.confidence > 0.7 ? 'likely' : 'unverified');
  const itemConf = Number(item.confidence);
  c.body.append(listRow({
    title: text('確信度 / 状態', 'Verdict / Status'),
    meta: item.confidence != null && Number.isFinite(itemConf) ? `confidence ${itemConf.toFixed(2)}` : '',
    badge: evidenceBadge(verdict),
  }));
  if (item.summary || item.description || item.detail) {
    c.body.append(h('p', 'ui-lead', String(item.summary || item.description || item.detail)));
  }
  const actions = h('div', 'ui-actions');
  const addressBig = safeBigInt(address);
  if (addressBig != null) {
    actions.append(uiButton(text('該当関数を開く', 'Open function overview'), {
      cls: 'ui-primary-action',
      onClick: () => router.navigate('/function/' + addressBig.toString() + '/overview'),
    }));
    actions.append(uiButton(text('根拠を確認する', 'Review evidence'), {
      cls: 'ui-secondary-action',
      onClick: () => router.navigate('/function/' + addressBig.toString() + '/evidence'),
    }));
  }
  actions.append(uiButton(text('結果一覧に戻る', 'Back to Results'), {
    cls: 'ui-secondary-action',
    onClick: () => router.navigate('/results'),
  }));
  c.body.append(actions);
  s.body.append(c.root);
  return { root: s.root };
}

function renderResults(app, router, route) {
  if (route?.route?.id === 'finding' || route?.params?.id != null) {
    return renderFindingDetail(app, router, route.params.id);
  }
  const s = screen(text('結果', 'Results'), { id: 'results' });
  if (!app.store?.get?.('fileInfo')) {
    s.body.append(noFileState(app));
    return { root: s.root };
  }
  const report = app.autoReport && app.autoReport.report;
  const findings = report && (report.findings || report.results || report.goals);
  let virtualList = null;
  if (Array.isArray(findings) && findings.length) {
    const renderFinding = (item, index) => {
      const title = item.title || item.label || item.goal?.text || item.goal || text('解析結果', 'Finding');
      const address = item.addr ?? item.address ?? item.functionAddr ?? item.function;
      const findingId = findingIdentifier(item, index);
      const verdict = item.verdict || (item.confirmed ? 'confirmed' : item.confidence > 0.7 ? 'likely' : 'unverified');
      return listRow({
        title: String(title),
        subtitle: address != null ? addressText(address) : '',
        badge: evidenceBadge(verdict),
        onClick: () => router.navigate('/finding/' + encodeURIComponent(String(findingId))),
      });
    };
    if (findings.length > 80) { virtualList = new VirtualList({ items: findings, rowHeight: 64, ariaLabel: text('解析結果', 'Analysis results'), renderRow: renderFinding }); s.body.append(virtualList.root); }
    else {
      const list = h('div', 'ui-list');
      findings.forEach((item, index) => list.append(renderFinding(item, index)));
      s.body.append(list);
    }
  } else {
    s.body.append(emptyState(text('まだ確定した結果がありません', 'No confirmed results yet'), text('「調べる」で目的を入力すると、答えと根拠をここから辿れるようになります。', 'Investigate a goal to create results you can revisit.'), uiButton(text('調べるへ', 'Go to Investigate'), { cls: 'ui-primary-action', onClick: () => router.navigate('/investigate') })));
  }
  return { root: s.root, dispose: () => { virtualList?.dispose?.(); } };
}

function pickOneFile(accept='') {
  return new Promise((resolve) => {
    const input=document.createElement('input'); input.type='file'; input.accept=accept;
    input.style.position='fixed'; input.style.left='-10000px'; document.body.append(input);
    let settled=false;
    let focusTimer=0;
    const onFocus=()=>{ focusTimer=setTimeout(()=>{ focusTimer=0; if(!settled) finish(input.files?.[0]||null); }, 300); };
    const finish=(file)=>{ if(settled)return; settled=true; if(focusTimer){ clearTimeout(focusTimer); focusTimer=0; } window.removeEventListener('focus',onFocus); input.remove(); resolve(file||null); };
    input.addEventListener('change',()=>finish(input.files?.[0]||null),{once:true});
    input.addEventListener('cancel',()=>finish(null),{once:true});
    window.addEventListener('focus',onFocus,{once:true});
    input.click();
  });
}
function downloadBlob(blob,name) {
  const url=URL.createObjectURL(blob); const a=document.createElement('a');
  a.href=url;a.download=name||'analysis.hexproj';a.style.display='none';document.body.append(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
function exportReceipt(message, name, blob) {
  toast(message + ' ' + name + ' · ' + sizeText(blob.size), { duration: 4500 });
}
async function exportProjectFromProduct(app) {
  if (guardFileLoading(app)) return;
  const name=(app.store.get('fileInfo')?.name||'analysis')+'.hexproj';
  try { const blob=await app.exportProjectFile(); downloadBlob(blob,name); exportReceipt(text('プロジェクトを書き出しました。','Project exported.'), name, blob); }
  catch(error){toast(formatProjectError(error, i18nLang()));}
}
async function exportReportFromProduct(app, format) {
  if (guardFileLoading(app)) return;
  if (!app.stringIndex && app.stringsBusy && !(await waitForReportStrings(app))) return;
  try { const { blob, name } = reportFile(app, format, { ja: ja() }); downloadBlob(blob, name); markMission(app, 'report'); exportReceipt(text('レポートを書き出しました。', 'Report exported.'), name, blob); }
  catch (error) { toast(text('レポートを書き出せませんでした。', 'Could not export the report.')); console.error(error); }
}
export async function importProjectFromProduct(app) {
  if (guardFileLoading(app)) return;
  const workspace=app.workspace;
  const ready=()=>app.workspace===workspace && workspace?.canImportProject?.()!==false;
  const waitForRestore=()=>toast(text('プロジェクトの復元が終わるまで待ってから、もう一度読み込んでください。', 'Wait for project restoration to finish, then retry importing.'));
  // REG-ORDINARY-IMPORT-READY: an ordinary memo can already have a primary
  // receipt while the first workspace bind is pending. Do not open the
  // picker or implicitly replace it before that binding is ready.
  if(!ready()){waitForRestore();return;}
  try {
    const assertBinding=workspace?.historyBinding?.()?.guard;
    const assertUnedited=workspace?.captureImportEditGuard?.();
    const file=await pickOneFile('.hexproj,application/json'); if(!file)return;
    if (guardFileLoading(app)) return;
    if(!ready()){waitForRestore();return;}
    assertBinding?.();assertUnedited?.();
    const project=await app.importProjectFile(file);
    // REG-IMPORT-RECEIPT-BINDING (#10298): a save can settle after another
    // file was opened. Neither its success nor its warning belongs there.
    if (app.workspace !== workspace) return;
    const saved=app.notes?.memoryOnly || !workspace?.confirmImportedProjectSave
      || await workspace.confirmImportedProjectSave(project);
    if (app.workspace !== workspace) return;
    try { assertBinding?.(); }
    catch (error) { if (error?.code === 'HEX_WORKSPACE_STALE') return; throw error; }
    toast(app.notes?.memoryOnly ? temporaryImportMessage() : saved
      ? text('プロジェクトを復元しました。','Project restored.')
      : text('タブ内に復元しましたが、自動保存を確認できません。','Restored in this tab; autosave was not confirmed.'));
  }
  catch(error){toast(formatProjectError(error, i18nLang()));}
}
async function exportDeltaFromProduct(app) {
  if (guardFileLoading(app)) return;
  if (typeof app.exportDeltaJson !== 'function') { toast(text('このファイルでは変更を書き出せません。', 'Changes cannot be exported for this file.')); return; }
  try {
    const data = await app.exportDeltaJson();
    const filename = (data && typeof data === 'object' && typeof data.filename === 'string' && data.filename)
      ? data.filename
      : ((app.store.get('fileInfo')?.name || 'analysis') + '.hexdelta.json');
    const body = data instanceof Blob ? data : (data && typeof data === 'object' && typeof data.json === 'string' ? data.json : (typeof data === 'string' ? data : JSON.stringify(data, null, 2)));
    const blob = body instanceof Blob ? body : new Blob([body], { type: 'application/json' });
    downloadBlob(blob, filename);
    exportReceipt(text('変更を書き出しました。', 'Changes exported.'), filename, blob);
  } catch (error) {
    toast(formatProjectError(error, i18nLang()));
  }
}
function confirmActionDialog(title, message, confirmLabel, cancelLabel) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => { if (settled) return; settled = true; resolve(value); };
    try {
      alertDialog(title, message, {
        confirmLabel,
        cancelLabel,
        onConfirm: () => done(true),
        onCancel: () => done(false),
      });
    } catch {
      done(typeof globalThis.confirm === 'function' ? globalThis.confirm(message) : false);
    }
  });
}

function temporaryImportMessage() {
  return text('このタブ内に復元しました。作業内容は端末には保存されません。', 'Restored in this tab only. Your work will not be saved to this device.');
}

function confirmDeltaReplacement({ added, overwritten, deleted, fields, unverifiedTarget }) {
  const warning = unverifiedTarget ? text(
    'この差分が現在のファイルとスライスのものか確認できません。\n\n',
    'Cannot verify that these changes belong to the current file and slice.\n\n',
  ) : '';
  const labels = {
    names: text('名前', 'Names'), comments: text('メモ', 'Notes'),
    bookmarks: text('ブックマーク', 'Bookmarks'), patches: text('書き換え', 'Patches'),
    vars: text('変数名', 'Variables'), types: text('型', 'Types'),
    structs: text('構造体', 'Structures'), projectAnnotations: text('注釈', 'Annotations'),
  };
  const affected = [...new Set(fields.map(field => labels[field] || text('表示・手動解析の設定', 'Display and analysis settings')))];
  return confirmActionDialog(
    text('現在の作業を置き換えますか？', 'Replace current work?'),
    warning + text(`追加 ${added} 件、上書き ${overwritten} 件、削除 ${deleted} 件\n${affected.join('、')}\n\n読み込むと元に戻せません。`,
      `Add ${added}, overwrite ${overwritten}, delete ${deleted}\n${affected.join(', ')}\n\nThis cannot be undone.`),
    text('置き換える', 'Replace'), text('キャンセル', 'Cancel'),
  );
}

async function importDeltaFromProduct(app, router = null) {
  if (guardFileLoading(app)) return false;
  if (typeof app.importDeltaJson !== 'function') { toast(text('差分セッション機能は利用できません。', 'Delta session import is unavailable.')); return false; }
  const epoch = app.backend.gen;
  const slice = app.store.get('sliceIndex');
  const assertCurrent = () => {
    if (app.backend.gen !== epoch || app.store.get('sliceIndex') !== slice || app.store.get('fileLoading')) {
      throw new Error('HEX_WORKSPACE_STALE');
    }
  };
  const file = await pickOneFile('.json,application/json');
  if (!file) return false;
  try {
    const raw = await file.text();
    assertCurrent();
    const options = { confirmReplace: confirmDeltaReplacement };
    let res = await app.importDeltaJson(raw, options);
    // REG-DELTA-LATE-SAVE (wave5-app-panels-provenance.test.mjs): a
    // completed import for A must not show success or rerender B.
    assertCurrent();
    if (res?.hashMismatch) {
      const importedName = String(res?.record?.fingerprint?.name || file.name || text('不明', 'unknown'));
      const importedHash = String(res?.record?.fingerprint?.sha256 || '').slice(0, 12) || '—';
      const currentName = String(app.store?.get?.('fileInfo')?.name || text('現在', 'current'));
      const currentHash = String(app._currentDeltaFingerprint?.()?.sha256 || app.store?.get?.('fileInfo')?.sha256 || '').slice(0, 12) || '—';
      const msg = text(
        `この差分は別のバイナリで作成されています。強制的に読み込みますか？\n\n差分: ${importedName}（${importedHash}）\n現在: ${currentName}（${currentHash}）`,
        `This delta was created for a different binary. Import anyway?\n\nDelta: ${importedName} (${importedHash})\nCurrent: ${currentName} (${currentHash})`,
      );
      const proceed = await confirmActionDialog(
        text('別のバイナリの差分です', 'Binary hash mismatch'),
        msg,
        text('強制的に読み込む', 'Import anyway'),
        text('キャンセル', 'Cancel'),
      );
      if (!proceed) {
        toast(text('差分の読み込みをキャンセルしました。', 'Delta import cancelled.'));
        return false;
      }
      assertCurrent();
      res = await app.importDeltaJson(raw, { ...options, allowMismatch: true });
      assertCurrent();
    }
    if (res?.cancelled) {
      toast(text('差分の読み込みをキャンセルしました。', 'Delta import cancelled.'));
      return false;
    }
    if (!res?.ok) {
      toast(formatProjectError(res?.error || { code: 'HEX_PROJECT_INVALID' }, i18nLang()));
      return false;
    }
    toast(app.notes?.memoryOnly ? temporaryImportMessage() : text('差分を読み込みました。', 'Delta imported.'));
    const activeRouter = router || window.__hexUi?.router || null;
    if (activeRouter?.current?.fullPath) {
      if (activeRouter.current.route?.id === 'code') app.viewer?.render?.();
      else activeRouter._render(activeRouter.current.fullPath, { replace: true, restoredState: null });
    }
    return true;
  } catch (error) {
    toast(formatProjectError(error, i18nLang()));
    return false;
  }
}
async function resetDeltaFromProduct(app) {
  if (guardFileLoading(app)) return false;
  if (typeof app.resetDeltaSession !== 'function') { toast(text('このファイルでは変更をリセットできません。', 'Changes cannot be reset for this file.')); return false; }
  const targetInfo = app.store.get('fileInfo'), targetNotes = app.notes;
  const targetEpoch = app.backend?.gen, targetSlice = app.store.get('sliceIndex');
  const targetWorkspace = app.workspace;
  const targetRevision = targetWorkspace?.bindingRevision, targetSequence = targetWorkspace?.bindSequence;
  const confirmed = await confirmActionDialog(
    text('変更をリセットしますか？', 'Reset your changes?'),
    text('このファイルのブックマーク・名前・メモ・書き換えを削除します。元には戻せません。', 'This deletes the bookmarks, names, comments and patches for this file. It cannot be undone.'),
    text('リセット', 'Reset'),
    text('キャンセル', 'Cancel'),
  );
  if (!confirmed) {
    return false;
  }
  try {
    if (app.store.get('fileLoading') || app.store.get('fileInfo') !== targetInfo || app.notes !== targetNotes
        || app.backend?.gen !== targetEpoch || app.store.get('sliceIndex') !== targetSlice
        || app.workspace !== targetWorkspace || targetWorkspace?.bindingRevision !== targetRevision
        || targetWorkspace?.bindSequence !== targetSequence) {
      throw new Error('HEX_WORKSPACE_STALE');
    }
    if (!await app.resetDeltaSession()) {
      toast(text('リセットできませんでした。変更はそのまま残っています。',
        'Could not reset. Your changes are still here.'));
      return false;
    }
    toast(text('変更をリセットしました。', 'Changes reset.'));
    return true;
  } catch (error) {
    toast(formatProjectError(error, i18nLang()));
    return false;
  }
}

function renderDiff(app,router,routeContext = {}) {
  const s=screen(text('バイナリ差分','Binary Diff'),{id:'diff'});
  const host=h('div','ui-stack');s.body.append(host);
  const fallbackRouteController=routeContext.signal?null:new AbortController();
  const routeSignal=routeContext.signal||fallbackRouteController.signal;
  const compareScope=createChildTaskScope(routeSignal);
  let virtual = null;
  const disposeVirtual = () => { virtual?.dispose(); virtual = null; };
  const renderContent=()=>{
    disposeVirtual();
    host.replaceChildren();
    if(!app.store.get('fileInfo')){host.append(noFileState(app));return;}
    const state=app.getBinaryDiff?.(); const baseline=app.workspace?.baseline;
    const controls=h('div','ui-actions');
    const compare = async (file) => {
      const signal=compareScope.spawn('diff-baseline-replaced');
      disposeVirtual();
      host.replaceChildren(loadingState(text('比較元を解析しています…','Analysing baseline…')));
      try{
        await app.workspace.loadBaseline(file,{signal});
        await app.workspace.diff({signal});
        if(!signal.aborted&&!routeSignal.aborted)renderContent();
      } catch(error){if(!signal.aborted&&!routeSignal.aborted)host.replaceChildren(controls,errorState(text('比較できませんでした','Could not compare'),String(error?.message||error),uiButton(text('やり直す','Try again'),{cls:'ui-secondary-action',onClick:renderContent})));}
    };
    controls.append(uiButton(baseline?text('比較元を変更','Change baseline'):text('前のバージョンを選ぶ','Choose previous version'),{cls:'ui-primary-action',onClick:async()=>{
      if (guardFileLoading(app)) return;
      // REG-DIFF-PAIR (design-refresh.browser.mjs): the picker and confirmation
      // may outlive the current file. Never compare a pair the user didn't see.
      const current = app.store.get('fileInfo');
      const file = await pickOneFile();
      if (!file || routeSignal.aborted || current !== app.store.get('fileInfo')) return;
      alertDialog(text('この2つのファイルを比較しますか？', 'Compare these files?'),
        text(`旧版: ${file.name}\n新版: ${current.name}`, `Previous: ${file.name}\nCurrent: ${current.name}`), {
          signal: routeSignal,
          confirmLabel: text('比較する', 'Compare'),
          cancelLabel: text('キャンセル', 'Cancel'),
          onConfirm: () => {
            if (current === app.store.get('fileInfo') && !guardFileLoading(app)) void compare(file);
          },
        });
    }}));
    if(baseline)controls.append(uiButton(text('再比較','Compare again'),{cls:'ui-secondary-action',onClick:async()=>{
      const signal=compareScope.spawn('diff-rerun-replaced');
      disposeVirtual();
      host.replaceChildren(loadingState(text('比較しています…','Comparing…')));
      try{await app.workspace.diff({signal});if(!signal.aborted&&!routeSignal.aborted)renderContent();}
      catch(error){if(!signal.aborted&&!routeSignal.aborted)host.replaceChildren(controls,errorState(text('比較できませんでした','Could not compare'),String(error?.message||error),uiButton(text('やり直す','Try again'),{cls:'ui-secondary-action',onClick:renderContent})));}
    }}));
    if (!state) {
      const file = app.store.get('fileInfo');
      const arch = app.store.get('architecture');
      const requirement = arch && arch !== 'unknown'
        ? text(`比較元のCPU：${arch}`, `Baseline CPU: ${arch}`)
        : text('同じCPUのファイルのみ比較できます。', 'Both files must target the same CPU.');
      host.append(emptyState(file.name || text('比較するファイル', 'Comparison file'),
        requirement,
        controls, { icon: 'exchange' }));
      return;
    }
    host.append(controls);
    const labels = {
      changed: text('変更', 'Changed'), rewritten: text('書き直し', 'Rewritten'),
      moved: text('移動', 'Moved'), new: text('新規', 'Added'), deleted: text('削除', 'Deleted'),
      unresolved: text('未確定', 'Unresolved'),
    };
    const groups = new Map(Object.keys(labels).map((key) => [key, []]));
    for (const change of state.changes || []) groups.get(change.changeType)?.push(change);
    const unresolved = groups.get('unresolved');
    const summary = card(text('比較結果', 'Diff summary'));
    const totals = [...groups].filter(([, entries]) => entries.length)
      .map(([key, entries]) => labels[key] + ' ' + entries.length);
    const empty = state.completeness?.complete ? text('差分なし', 'No differences')
      : text('確認した範囲では差分はありません。', 'No differences found in the compared functions.');
    summary.body.append(h('p', 'ui-body', totals.join(' · ') || empty));
    if (state.completeness?.complete) {
      summary.body.append(h('p', 'ui-sub', text('すべての関数を比較しました。', 'Function sets and matching are complete.')));
    } else {
      const v6State = app?.v6Workbench?.getAutoAnalysisState?.() ?? null;
      const autoComplete = Boolean(
        (v6State?.status === 'done' || v6State?.staged?.status === 'done')
        && app?.store?.get?.('symbolsReady') !== false
      );
      const rawReasons = Array.isArray(state.completeness?.reasons) ? state.completeness.reasons : [];
      const reasons = autoComplete
        ? rawReasons.filter((r) => !String(r).includes('function-discovery-incomplete') && r !== 'functions-partial')
        : (rawReasons.length ? rawReasons : ['function-discovery-incomplete']);
      if (reasons.length) {
        summary.body.append(statusNotice(reasons));
      } else if (!autoComplete) {
        summary.body.append(statusNotice(['function-discovery-incomplete']));
      }
    }
    host.append(summary.root);
    const address = (side) => side?.address != null ? addressText(side.address) : '—';
    const renderChange = (c) => {
      const rangesDiffer = observedRangeBytesDiffer(c);
      const line = h('button', 'ui-diff-line');
      line.type = 'button';
      const name = c.after?.name || c.before?.name;
      line.title = name || address(c.after || c.before);
      line.append(h('strong', 'ui-diff-name', prettyName(name) || name || address(c.after || c.before)),
        h('span', 'ui-diff-kind', c.changeType === 'unresolved'
          ? rangesDiffer ? text('同じ範囲のバイト列に差あり', 'Bytes differ at this range')
          : c.before && c.after ? text('同名', 'Same name') : c.before ? text('旧版', 'Previous') : text('新版', 'Current')
          : labels[c.changeType]),
        h('span', 'ui-diff-address', address(c.before) + ' → ' + address(c.after)));
      line.addEventListener('click', () => {
        const sheet = new Sheet(labels[c.changeType]);
        const row = sheet.body;
        const pair = h('div', 'ui-diff-pair');
        for (const [label, side] of [[text('旧版', 'Previous'), c.before], [text('新版', 'Current'), c.after]]) {
          const column = h('div');
          column.append(h('strong', '', label), h('code', '', address(side)));
          if (side?.name) column.append(h('code', '', side.name));
          if (side?.size != null) column.append(h('span', '', side.size + ' B'));
          pair.append(column);
        }
        row.append(pair);
        if (rangesDiffer) row.append(h('p', 'ui-sub', text(
          'このアドレス範囲のバイト列は異なります。同じ関数かどうかは未確定です。',
          'The bytes at this address range differ. Function identity is unconfirmed.')));
        if (c.before && c.after && c.changeType !== 'unresolved' && Number.isFinite(c.confidence)) {
          row.append(h('p', 'ui-sub', text('対応の確度 ', 'Match confidence ') + Math.round(c.confidence * 100) + '%'));
        }
        const tags = c.semanticChange?.tags;
        if (tags?.length) row.append(h('p', 'ui-sub', tags.join(' · ')));
        if (c.after?.address != null) row.append(uiButton(text('新版の関数を開く', 'Open current function'), {
          cls: 'ui-secondary-action', onClick: () => { sheet.close(); router.navigate('/function/' + BigInt(c.after.address) + '/overview'); },
        }));
      });
      return line;
    };
    const addList = (parent, entries) => {
      if (!entries.length) return;
      if (entries.length > 100 && !virtual) {
        virtual = new VirtualList({ items: entries, rowHeight: 68, ariaLabel: text('比較した関数', 'Compared functions'), renderRow: renderChange });
        virtual.root.classList.add('ui-diff-list');
        parent.append(virtual.root);
        return;
      }
      // A second, collapsed group only grows when explicitly requested.
      const list = h('div', 'ui-list ui-diff-list');
      let offset = 0;
      const more = uiButton(text('続きを読み込む', 'Load more'), {
        cls: 'ui-secondary-action', onClick: () => appendPage(true),
      });
      function appendPage(focus) {
        const nodes = entries.slice(offset, offset + 50).map(renderChange);
        offset += nodes.length;
        list.append(...nodes);
        more.hidden = offset >= entries.length;
        if (focus) nodes[0]?.focus();
      }
      parent.append(list, more);
      appendPage(false);
    };
    groups.delete('unresolved');
    addList(host, [...groups.values()].flat());
    if (unresolved.length) {
      const section = h('details', 'ui-diff-unresolved');
      section.append(h('summary', '', text(`対応を確認できない関数（${unresolved.length}件）`, `Unmatched functions (${unresolved.length})`)));
      section.addEventListener('toggle', () => {
        if (!section.open || section.childElementCount > 1) return;
        // Presentation only. Do not match by demangled name, generated label or position.
        const byName = new Map();
        for (const c of unresolved) {
          const name = (c.before || c.after)?.name;
          if (!name || /^(?:sub_|fun_|loc_|0x)[0-9a-f]+$/i.test(name)) continue;
          if (!byName.has(name)) byName.set(name, []);
          byName.get(name).push(c);
        }
        const entries = [];
        for (const c of unresolved) {
          const pair = byName.get((c.before || c.after)?.name);
          if (pair?.length === 2 && pair.every((v) => Boolean(v.before) !== Boolean(v.after)) &&
              Boolean(pair[0].before) !== Boolean(pair[1].before)) {
            if (c.before) entries.push({ ...c, after: pair.find((v) => v.after).after });
          } else entries.push(c);
        }
        if (entries.length < unresolved.length) section.append(h('p', 'ui-sub', text(
          `同名の関数をまとめ、${unresolved.length}件を${entries.length}行で表示しています。処理の一致は未確認です。`,
          `${unresolved.length} functions in ${entries.length} rows. A shared name does not confirm a match.`)));
        addList(section, entries);
      });
      host.append(section);
    }
  };
  renderContent();
  return {root:s.root,dispose:()=>{disposeVirtual();compareScope.abort('diff-route-disposed');fallbackRouteController?.abort('diff-route-disposed');}};
}

// REG-SECTION-DETAIL: selecting a region only updates the legacy viewer.
// Advanced is a separate Product screen; open its Code route as well.
export function openProductSection(app, router, region) {
  if (!region || region.zerofill === true || !(region.size > 0n)) return false;
  if (region.id === 'raw' || isUnmappedFileRegion(region)) {
    const offset = region.id === 'raw' ? 0n : safeNonNegativeBigInt(region.fileOffset);
    if (offset == null) return false;
    const raw = app.store?.get?.('fileInfo')?.raw;
    if (!raw || !(offset < raw.size)) return false;
    const opened = router.navigate('/code');
    if (!opened && router.current?.route?.id !== 'code') return false;
    // The Code route is already open. A history-producing App jump would
    // reinterpret this file offset as a VA when the numbers happen to overlap.
    app.goToFileOffset(offset, { history: false });
    return true;
  }
  const address = safeNonNegativeBigInt(region.vmAddr);
  if (!regionHasFileBackedBytesAt(region, address)) return false;
  app.selectRegion(region, { silent: true });
  return router.navigate('/code/' + address.toString());
}

function projectHistoryFromProduct(app, router) {
  if (guardFileLoading(app)) return;
  const route = router.current, info = app.store.get('fileInfo'), epoch = app.backend?.gen;
  return import('./project-history.js').then(({ openProjectHistory }) => {
    // A deliberate navigation cancels the old request; don't interrupt the new screen.
    if (router.current !== route) return;
    if (app.store.get('fileInfo') !== info || app.backend?.gen !== epoch) {
      toast(text('対象のファイルが変わったため、履歴を開きませんでした。', 'The file changed; its history was not opened.'));
      return;
    }
    openProjectHistory(app, text);
  }).catch(error => {
    if (router.current === route) toast(formatProjectError(error, i18nLang()));
  });
}

function renderAdvanced(app, router) {
  const s = screen(text('高度な機能', 'Advanced / Lab'), { id: 'advanced' });
  if (!app.store?.get?.('fileInfo')) {
    s.body.append(noFileState(app));
    return { root: s.root };
  }
  const file = (action) => () => requireFile(app, action);
  const cocos = cocosEntry(app);
  // Names come from the one command list; the project itself (snapshots, .hexproj, reports) is in the ⋯ menu.
  const groups = [
    [text('ファイルを見る', 'Look into the file'), [
      ['info', commandLabel('file-info'), text('形式、CPU、署名、識別子', 'Format, CPU, signature, identifiers'), () => showFileInfo(app)],
      ['sections', commandLabel('sections'), text('範囲と権限', 'Ranges and permissions'), () => showSections(app, { openRegion: (region) => openProductSection(app, router, region) })],
      ['structure', commandLabel('structure'), text('ヘッダーとバイト列', 'Headers and bytes'), () => showStructure(app)],
      ['diff', commandLabel('diff'), text('変わった関数を並べる', 'List the functions that changed'), () => window.__hexUi?.router?.navigate('/diff')],
    ]],
    [text('ツール', 'Tools'), [
      ['tools', commandLabel('tools'), text('パッチ、スクリプト、プラグイン', 'Patching, scripting, plugins'), () => showTools(app)],
      ['goal-item', graphicsLeadsTitle(), text('深度、ボーン、表示判定、カメラ、照準', 'Depth, bones, visibility, camera, aim'), () => showGraphicsLeads(app)],
      cocos && ['sample', cocos.title, cocos.subtitle, cocos.open],
    ]],
    [text('変更点（.json）', 'Changes (.json)'), [
      ['export', commandLabel('changes-export'), text('このファイルへの変更だけ', 'Only the changes to this file'), () => exportDeltaFromProduct(app)],
      ['import', commandLabel('changes-import'), text('現在の変更点をファイルの内容で置き換えます。', 'Replaces current changes with those in the file.'), () => importDeltaFromProduct(app)],
    ]],
  ];
  for (const [title, rows] of groups) {
    s.body.append(rowGroup(title, rows.filter(Boolean).map(([glyph, label, hint, open]) => actionRow(label, file(open), { glyph, hint, opens: true }))));
  }
  s.body.append(rowGroup('', [
    actionRow(commandLabel('changes-reset'), file(() => resetDeltaFromProduct(app)), { glyph: 'trash', destructive: true, cls: 'ui-reset-file' }),
  ]));
  return { root: s.root };
}

/*
 * Which producer made this pseudocode, and whether it is whole. The result
 * already carries both (value.semantic, completeness, warnings); the tab
 * used to show neither, so a fallback or a partial result looked identical
 * to a complete Semantic IR decompilation.
 */
const DECOMPILE_WARNING_TEXT = [
  [/^truncated-input$/, () => ['関数の末尾まで解析できていません。', 'Only part of the function was analysed.']],
  [/^truncated-input:(\d+)\/(\d+)$/, (m) => [`この関数は大きいため、先頭の ${m[1]} 命令だけを疑似Cにしました（全 ${m[2]} 命令）。それより先へのジャンプは、関数呼び出しの形で表示されています。続きはアセンブリで確認してください。`, `This function is large. The pseudo-C covers its first ${m[1]} of ${m[2]} instructions. A jump past them appears as a function call. Read the rest in Assembly.`]],
  [/^Semantic IR is explicitly truncated/, () => ['意味解析の範囲が途中で切れています（関数の後ろのほうは未解析のため部分表示）。', 'The Semantic IR is truncated; later parts of the function may be missing (partial).']],
  [/^Semantic IR covers (\d+)\/(\d+) Basic Blocks; detached exception regions/, (m) => [`意味解析が ${m[1]}/${m[2]} 基本ブロックまで対応しましたが、分離した例外領域を欠損なく保持できなかったため、関数全体を簡易版の逆コンパイラで表示しています。`, `Semantic IR covered ${m[1]}/${m[2]} basic blocks, but detached exception regions could not be preserved losslessly, so the entire function used the fallback decompiler.`]],
  [/^Semantic IR covers (\d+)\/(\d+) Basic Blocks; disconnected or indirect targets/, (m) => [`意味解析が ${m[1]}/${m[2]} 基本ブロックまで対応しましたが、未接続または間接分岐先があるため、関数全体を簡易版の逆コンパイラで出しています。`, `Semantic IR covered ${m[1]}/${m[2]} basic blocks, but disconnected or indirect targets caused the entire function to use the fallback decompiler.`]],
  [/^Semantic IR covers (\d+)\/(\d+) Basic Blocks/, (m) => [`意味解析が ${m[1]}/${m[2]} 基本ブロックしか扱えなかったため、関数全体を簡易版の逆コンパイラで出しています。`, `Semantic IR covered only ${m[1]}/${m[2]} basic blocks, so the entire function used the fallback decompiler.`]],
  [/^(\d+) exception landing-pad Basic Block\(s\)/, (m) => [`通常本体は意味解析で生成し、分離した例外ランディングパッド ${m[1]} ブロックのみ局所的に簡易版／アセンブリで補っています（一部のみ簡易版へ切り替え）。`, `Main body uses Semantic IR; only ${m[1]} isolated exception landing-pad block(s) use local fallback/assembly (partial fallback).`]],
  [/^Semantic IR has (\d+) unsupported instruction\(s\)/, (m) => [`未対応命令が ${m[1]} 個あったため、関数全体を簡易版の逆コンパイラで出しています。`, `Semantic IR encountered ${m[1]} unsupported instruction(s), so the entire function used the fallback decompiler.`]],
  [/^Semantic IR decompiler fallback:\s*(.+)/, (m) => [`意味解析の途中でエラー（${m[1]}）が出たため、関数全体を簡易版の逆コンパイラで出しています。`, `Semantic IR failed (${m[1]}), so the entire function used the fallback decompiler.`]],
  [/^Semantic IR is unavailable/, () => ['この関数は意味解析が利用できないため、関数全体を簡易版の逆コンパイラで出しています。', 'Semantic IR is unavailable, so the entire function used the fallback decompiler.']],
  // The C++ engine reports codes; they reached the reader untranslated.
  [/^unknown-call-arguments$/, () => ['一部の呼び出しで引数が不明か、レジスタから推定されています。', 'Some call arguments are unknown or inferred from registers.']],
  [/^unknown-call-arguments:(0x[0-9A-F]+)$/, (m) => [`${m[1]} の呼び出しなどで、引数が不明か、レジスタから推定されています。`, `Some call arguments are unknown or inferred from registers, including at ${m[1]}.`]],
  [/^ambiguous-return$/, () => ['戻り値が汎用レジスタと浮動小数点レジスタのどちらに入るか判別できません。', 'The return value could be in a general-purpose or floating-point register.']],
  [/^unresolved-post-call-value$/, () => ['呼び出し後のレジスタの値を特定できません。', 'Some register values after a call are uncertain.']],
  [/^unresolved-jump-table$/, () => ['ジャンプテーブルの分岐先を特定できません。', 'Jump table targets could not be resolved.']],
  [/^unsupported-instruction$/, () => ['疑似Cで正確に表せない処理があります。アセンブリも確認してください。', 'Some operations cannot be represented exactly in pseudocode. Check the assembly.']],
  [/^unshown-exception-code:(\d+)$/, (m) => [`例外が起きたときの後片付けのコード（${m[1]} か所、関数の呼び出しを含む）は、疑似Cに出ていません。アセンブリで確認してください。`, `Exception clean-up code (${m[1]} place${m[1] === '1' ? '' : 's'}, with function calls) is not in this pseudocode. See the assembly.`]],
  [/^unresolved-indirect-branch$/, () => ['行き先が分からない間接分岐があり、その先の処理は出ていません。', 'An indirect branch could not be resolved; the code behind it is missing.']],
  [/^unresolved-indirect-call$/, () => ['呼び出し先が分からない間接呼び出しがあります。', 'Some indirect calls have an unknown target.']],
  // REG-10194-TAIL (issue-bainary-L6-prelude-fold): BR x1 can be printed
  // as a call. The IR flag records an unproven forwarded return.
  [/^dropped-tail-call$/, () => ['末尾の呼び出しで、戻り値がどう引き継がれるか確認できません。', 'How the tail call forwards its return value is uncertain.']],
  [/^cfg-incomplete$/, () => ['関数の流れを最後まで追えず、出ていない処理があります。', 'The control flow is incomplete; some code is missing.']],
  [/^wasm-style-skipped:(?:work-budget|arena-limit)$/, () => ['整形の処理上限に達したため、エンジンの出力を表示しています（不要な型変換だけ省いています）。', 'Formatting exceeded its work budget. Showing the original engine output. Only redundant casts are removed.']],
  [/^wasm-style-skipped:engine-error$/, () => ['整形の途中でエンジンが止まったため、整形前の出力を表示しています。', 'The engine stopped while formatting. Showing its output before formatting.']],
  [/^wasm-style-skipped:guarded-scope$/, () => ['ブロックの中の変数宣言を安全に整形できないため、整形前の出力を表示しています。', 'A variable declared inside a block cannot be formatted safely. Showing the output before formatting.']],
  [/^output-truncated$/, () => ['長すぎるため、途中までの表示です。', 'The output was cut off because it is too long.']],
];

/** The worker's style pass declined this body, so the screen shows it as it came. */
const styleDeclined = warnings => Array.isArray(warnings) && warnings.some(w => String(w).startsWith('wasm-style-skipped:'));

/**
 * REG-CUT-CODE-NOTE (tests/ui/large-function-view.browser.mjs): phones hide the
 * toolbar that holds decompileNotice(). The C of YWP 0x100E91048 covers 11,851
 * of 80,488 instructions there and looked like the whole function.
 */
function cutCodeNote(warnings, app, arch, addr, open) {
  const cut = (Array.isArray(warnings) ? warnings : []).map((w) => /^truncated-input:(\d+)\/(\d+)$/.exec(String(w))).find(Boolean);
  if (!cut) return null;
  const [shown, all] = [cut[1], cut[2]].map((n) => Number(n).toLocaleString('en-US'));
  const note = h('p', 'ui-partial-note is-line ui-cut-code-note', text(
    `先頭の ${shown} 命令だけの疑似Cです（全 ${all} 命令）。続きはアセンブリで確認してください。`,
    `Pseudo-C of the first ${shown} of ${all} instructions. Read the rest in Assembly.`));
  note.setAttribute('role', 'note');
  // #10273: the function assembly tab is also a bounded model. Open
  // the file listing at the first omitted word, only for fixed-width code
  // with a valid count and four mapped bytes in the same executable region.
  const count = Number(cut[1]), total = Number(cut[2]);
  if ((arch === 'arm64' || arch === 'aarch64') && Number.isSafeInteger(total)
      && Number.isSafeInteger(count) && count > 0 && count < total) {
    const start = BigInt(addr);
    const next = start + BigInt(count) * 4n;
    const region = fileBackedRegionForAddress(app.store.get('regions') || [], start);
    if (start % 4n === 0n && region?.exec && regionHasFileBackedBytesAt(region, next + 3n)) {
      note.classList.remove('is-line');
      note.append(button(text('続きの命令を開く', 'Open remaining instructions'), 'chip', () => open(next)));
    }
  }
  return note;
}

function decompileNotice(res) {
  const value = res?.value || {};
  const warnings = Array.isArray(value.warnings) ? value.warnings.map(String) : [];
  const partial = res?.completeness && res.completeness !== 'complete';
  // The C++20/WASM engine is the canonical decompiler. Its results carry
  // `semantic: false` (they are not the JS Semantic IR pipeline) but they are
  // not a fallback, so they must not be labelled as one.
  const nativeEngine = value.wasmAccelerated === true;
  const fallback = value.semantic === false && !nativeEngine;
  if (!partial && !fallback && !warnings.length) return null;
  const root = h('div', 'ui-decompile-notice');
  root.setAttribute('role', 'note');
  const lines = [];
  if (fallback) lines.push(text('簡易版の逆コンパイラを使用しました。', 'The fallback decompiler was used.'));
  const reason = res?.status?.reason;
  if (partial && reasonText(reason)) lines.push(reasonText(reason));
  for (const warning of [...new Set([...warnings.filter(w => w.startsWith('wasm-style-skipped:')), ...warnings])].slice(0, 6)) {
    const hit = DECOMPILE_WARNING_TEXT.find(([pattern]) => pattern.test(warning));
    if (hit) {
      const pair = typeof hit[1] === 'function' ? hit[1](warning.match(hit[0])) : hit[1];
      lines.push(text(pair[0], pair[1]));
    }
  }
  // One compact line above the code; the full explanation stays one tap away.
  if (!lines.length) lines.push(text('解析できなかった部分があります。', 'Some code could not be analysed.'));
  const unique = [...new Set(lines)];
  const summaryText = [
    fallback ? text('簡易版の逆コンパイラ', 'Fallback decompiler') : nativeEngine ? text('C++ エンジン', 'C++ engine') : text('意味解析', 'Semantic IR'),
    partial ? text('一部の結果', 'partial') : null,
    warnings.length ? text(`注意 ${warnings.length} 件`, `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`) : null,
  ].filter(Boolean).join(' · ');
  const disclosure = h('details', 'ui-decompile-notice-raw');
  const summary = h('summary', null);
  summary.setAttribute('aria-label', summaryText);
  summary.title = summaryText;
  const brief = warnings.length ? text(`注意 ${warnings.length}件`, `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`)
    : partial ? text('一部の結果', 'Partial result') : text('簡易版', 'Fallback');
  summary.append(h('span', 'ui-decompile-notice-text', brief));
  if (partial || warnings.length || fallback) {
    const compact = h('span', 'ui-notice-compact');
    if (warnings.length) {
      compact.append(text(`注意 ${warnings.length}`, String(warnings.length)));
      if (!ja()) compact.append(h('span', 'ui-notice-word', warnings.length === 1 ? ' warning' : ' warnings'));
    } else compact.textContent = partial ? text('一部', 'Partial') : text('簡易', 'Basic');
    compact.setAttribute('aria-hidden', 'true');
    summary.append(compact);
  }
  disclosure.append(summary, h('p', 'ui-hint', summaryText));
  for (const line of unique) disclosure.append(h('p', null, line));
  if (warnings.length || res?.status?.reason) {
    const info = h('details', 'ui-status-details');
    info.append(h('summary', null, text('コピー用の情報', 'Technical details')));
    const codes = [...new Set([reason, ...warnings].filter(Boolean))];
    info.append(h('pre', 'mono', [`completeness: ${res.completeness ?? '—'}`, ...codes].join('\n')));
    disclosure.append(info);
  }
  root.append(disclosure);
  return root;
}

/**
 * Where to land after opening a file: main (or the sample's _main), then the
 * entry point, then the first discovered function. Returns a function start
 * in an executable region, or null.
 * @param {any} app
 * @param {{ sample?: boolean }} [opts]
 */
export function pickLandingFunction(app, { sample = false } = {}) {
  const sym = app?.symbols;
  if (!sym) return null;
  const names = Array.isArray(sym.names) ? sym.names : [];
  const addrs = sym.addrs || [];
  const execStart = (raw) => {
    const big = toBigIntStrict(raw);
    if (big == null) return null;
    const region = regionContainingAddress(app?.store?.get?.('regions') || [], big);
    if (!region || !region.exec) return null;
    return isFunctionStart(app, big) ? big : null;
  };
  const byName = (wanted) => {
    for (const want of wanted) {
      const i = names.indexOf(want);
      if (i >= 0) {
        const hit = execStart(addrs[i]);
        if (hit != null) return hit;
      }
    }
    return null;
  };
  const main = byName(sample ? ['_main', 'main'] : ['main', '_main']);
  if (main != null) return main;
  const entry = execStart(app?.currentSlice?.()?.info?.entry);
  if (entry != null) return entry;
  const start = byName(['_start', 'start']);
  if (start != null) return start;
  const funcs = sym.funcs;
  if ((Array.isArray(funcs) || ArrayBuffer.isView(funcs)) && funcs.length) return execStart(funcs[0]);
  return null;
}

/*
 * The address bar used to be read-only text. Each part now does what it
 * shows: the address jumps, the section name switches sections, the function
 * name opens that function, and 検索 reaches instruction / byte / number
 * search, which had no entry point once the old toolbar buttons were retired.
 */
const menuIcon = (name) => uiIcon(name, { size: 18, cls: 'menu-icon' });

/** One action has one name, in every menu and in the command search. */
function commandLabel(id) {
  const command = COMMANDS.find((item) => item.id === id);
  if (!command) throw new Error('unknown command: ' + id);
  return text(command.ja, command.en);
}

function byteRegionForJump(app, addr) {
  const current = app.store.get('currentRegion');
  return regionHasFileBackedBytesAt(current, addr) ? current
    : fileBackedRegionForAddress(app.store.get('regions') || [], addr);
}

export function instructionStartForMisalignedJump(app, region, addr, mode) {
  if (mode !== 'asm' || !region?.exec || region.disasm === false) return null;
  const cap = region.capability ?? app.backend?.platformInfo?.capability ?? app.backend?.legacyInfo?.capability;
  const width = cap && Object.hasOwn(cap, 'fixedInstructionSize') ? cap.fixedInstructionSize
    : app.store.get('currentRegion')?.id === region.id ? app.viewer?.fixedInstructionSize?.() : null;
  if (!Number.isSafeInteger(width) || width < 2) return null;
  const offset = addr - BigInt(region.vmAddr);
  if (offset < 0n || offset >= BigInt(region.size)) return null;
  const delta = offset % BigInt(width);
  return delta === 0n ? null : addr - delta;
}
function explainInstructionStart(start) {
  toast(text(`命令の途中です。先頭は ${addressText(start)} です。バイト位置は16進表示で開けます。`,
    `Inside an instruction starting at ${addressText(start)}. Use Hex for the exact byte.`));
}

/*
 * On touch screens the floating AI button covered the last code rows (iPad)
 * and the address chips (iPhone). There it joins the navigation instead: the
 * chrome row on a wide screen, the bottom bar on a phone or in a window that
 * narrow. With a mouse a wide window has room for it at the end of the frame.
 */
function dockLauncherOnTouch(nav) {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !nav) return () => {};
  const launcherEl = document.getElementById('ai-launcher');
  const mq = window.matchMedia?.('(pointer: coarse), (max-width: 899px)');
  if (!launcherEl || !mq) return () => {};
  const home = launcherEl.parentNode;
  const sync = () => {
    // REG-DEVICE-LAUNCHER (tests/ui/pseudocode-layout.browser.mjs): once
    // the native shell owns the sidebar, its own breakpoint places the
    // launcher. A mouse resize through 899px otherwise covers Functions.
    if (nav.closest?.('.nt-source')) return;
    if (mq.matches) {
      if (launcherEl.parentNode !== nav) nav.append(launcherEl);
      launcherEl.classList.add('is-docked');
    } else if (launcherEl.classList.contains('is-docked')) {
      launcherEl.classList.remove('is-docked');
      home?.append?.(launcherEl);
    }
  };
  sync();
  mq.addEventListener?.('change', sync);
  return () => {
    mq.removeEventListener?.('change', sync);
    if (launcherEl.classList.contains('is-docked')) {
      launcherEl.classList.remove('is-docked');
      home?.append?.(launcherEl);
    }
  };
}

function setAttrIfChanged(node, name, value) {
  if (node.getAttribute?.(name) !== value) node.setAttribute(name, value);
}

function installAddressBar(app, router, addrbar, { onFunction = null, hasActiveModalOverlay }) {
  if (!addrbar) return { refreshLanguage() {}, destroy() {} };
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const sigOpts = ac ? { signal: ac.signal } : undefined;
  const detachFns = [];
  const cur = addrbar.querySelector('#addr-cur');
  const regionLabel = addrbar.querySelector('#addr-region');
  const actionable = (node, label, onActivate) => {
    if (!node) return;
    node.classList.add('addr-action');
    node.setAttribute('role', 'button');
    node.tabIndex = 0;
    node.setAttribute('aria-label', label);
    node.title = label;
    const onKeyDown = (event) => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onActivate(event); }
    };
    node.addEventListener('click', onActivate, sigOpts);
    node.addEventListener('keydown', onKeyDown, sigOpts);
    detachFns.push(() => {
      node.removeEventListener?.('click', onActivate);
      node.removeEventListener?.('keydown', onKeyDown);
    });
  };
  actionable(cur, text('アドレスへジャンプ', 'Jump to address'), () => requireFile(app, () => showJump(app)));
  actionable(regionLabel, text('区画を切り替える', 'Switch section'), (event) => requireFile(app, () => {
    const regions = (app.store.get('regions') || []).filter((r) => r.size > 0n);
    const current = app.store.get('currentRegion');
    // Asked for by name on another screen, the label itself is not shown.
    const own = event.currentTarget.getBoundingClientRect();
    const r = own.width > 1 ? own : { left: innerWidth / 2, width: 0, bottom: 60 };
    const items = [...regions].sort((a, b) => Number(!!b.exec) - Number(!!a.exec)).slice(0, 40).map((region) => ({
      literalLabel: true,
      label: (current?.id === region.id ? '✓ ' : '') + region.name + (region.exec ? '' : text('（データ）', ' (data)')),
      action: () => {
        app.selectRegion(region, { silent: true });
        router.navigate('/code/' + region.vmAddr.toString());
      },
    }));
    if (items.length) menu(items, r.left + r.width / 2, r.bottom + 4);
  }));

  const fn = uiButton('', { cls: 'addr-fn addr-action', ariaLabel: text('この関数を開く', 'Open this function') });
  fn.hidden = true;
  cur?.after(fn);
  const star = uiButton('', { cls: 'addr-star addr-action ui-star-btn', ariaLabel: text('ブックマークに追加', 'Bookmark address'), pressed: false });
  star.hidden = true;
  fn.after(star);
  let fnStart = null;
  let curAddr = null;
  const syncAddrStar = () => {
    if (curAddr == null) { star.hidden = true; return; }
    const saved = !!app.bookmarks?.has?.(curAddr);
    const lbl = bookmarkLabel(app, curAddr);
    // The icon is drawn from aria-pressed. Avoid rewriting the DOM on scroll.
    setAttrIfChanged(star, 'aria-pressed', String(saved));
    setAttrIfChanged(star, 'aria-label', saved
      ? text(`${lbl} のブックマークを解除`, `Remove bookmark: ${lbl}`)
      : text(`${lbl} をブックマークに追加`, `Bookmark: ${lbl}`));
    const title = text(`${lbl}（B）`, `${lbl} (B)`);
    if (star.title !== title) star.title = title;
    if (star.hidden) star.hidden = false;
  };
  const onStarClick = () => {
    if (curAddr == null || guardBookmarkRestore(app)) return;
    app.bookmarks?.toggle?.(curAddr, { name: bookmarkLabel(app, curAddr) });
    syncAddrStar();
  };
  star.addEventListener('click', onStarClick, sigOpts);
  detachFns.push(() => star.removeEventListener?.('click', onStarClick));
  const unsubAddrBookmarks = app.bookmarks?.subscribe?.(syncAddrStar) || null;
  const onFnClick = () => { if (fnStart != null) openAddressTarget(app, router, fnStart); };
  fn.addEventListener('click', onFnClick, sigOpts);
  detachFns.push(() => fn.removeEventListener?.('click', onFnClick));

  const openPseudocode = (target, addr) => {
    if (target == null) {
      toast(text('この位置の関数を特定できませんでした。', 'Could not identify a function at this address.'));
      return;
    }
    const targetBig = BigInt(target);
    const query = addr != null && BigInt(addr) !== targetBig ? ('?addr=' + BigInt(addr).toString()) : '';
    if (addr != null) setSyncAddress(app, targetBig, addr);
    router.navigate('/function/' + targetBig.toString() + '/pseudocode' + query);
  };
  const pseudo = uiButton(text('疑似C', 'Pseudo-C'), {
    cls: 'addr-pseudo',
    ariaLabel: text('現在の関数を疑似Cで開く', 'Open current function as pseudocode'),
    onClick: () => requireFile(app, () => openPseudocode(fnStart ?? currentFunctionAddr(app), curAddr)),
  });
  // #10214 (tests/ui/workbench-columns.browser.mjs): Code opened at
  // _main (0x1000004E0) has no next function. Its analysis window also
  // includes the trailing NOP at 0x100000538. Only a complete CFG proof
  // for that exact route can admit the call at 0x1000004FC (#2409).
  let pendingProof = null;
  const openProvenInstruction = async address => {
    const route = router.current;
    const start = route?.route?.id === 'code' ? safeBigInt(route.params?.address) : null;
    const range = start == null ? null : app.validatedFunctionRange?.(start);
    const api = app.analysisQueries;
    if (!api?.function || !range?.ok || range.start !== start || range.reason !== 'function-end-unproven'
        || address <= start || address >= range.end) {
      openPseudocode(null, address);
      return;
    }
    const scope = createChildTaskScope(router.routeController?.signal);
    pendingProof = scope;
    const signal = scope.spawn();
    const epoch = app.backend.gen, slice = app.store.get('sliceIndex');
    const current = () => !signal.aborted && router.current === route && app.analysisQueries === api
      && app.backend.gen === epoch && app.store.get('sliceIndex') === slice && !isFileLoading(app)
      && app.viewer.selectedRow >= 0 && app.viewer.rowAddress(app.viewer.selectedRow) === address
      && !hasActiveModalOverlay();
    try {
      const snapshot = await api.snapshot({ signal });
      if (!current()) return;
      const result = await api.function(snapshot, start, { signal, texts: false });
      if (!current()) return;
      const value = result.value;
      const proof = value?.completeness;
      // #10214 (workbench-columns.browser.mjs): discovery can make
      // 0x1000004FC a new function start without changing the snapshot.
      // A late proof for _main must still fit its current analysis window.
      const live = app.validatedFunctionRange(start);
      if (!live?.ok || live.start !== start || live.region.id !== range.region.id || address >= live.end) return;
      const verified = result.snapshotId === snapshot.snapshotId && result.completeness === 'complete'
        && value?.startAddress === start && proof?.complete === true && proof.regionId === range.region.id
        && address < proof.provenEnd && proof.provenEnd <= range.end && proof.provenEnd <= live.end
        && value.model?.instructions?.some(ins => ins.address === address);
      openPseudocode(verified ? start : null, address);
    } catch (error) {
      if (!current() || error?.name === 'AnalysisSnapshotStaleError') return;
      recordFallback('product-base:inspector-proof');
      openPseudocode(null, address);
    } finally {
      scope.abort();
      if (pendingProof === scope) pendingProof = null;
    }
  };
  // REG-INSPECTOR-ADDRESS (#10182): the pane below the code keeps explaining
  // the selected line after it has scrolled away, while this bar moves on to
  // the top line. Its buttons name their own address: with 0x490 explained
  // and 0x7000 on top, 「書き換え」 must patch 0x490, never 0x7000.
  const onLineAction = (event) => {
    const { action, address } = event.detail || {};
    if (typeof address !== 'bigint') return;
    pendingProof?.abort();
    requireFile(app, () => {
      if (action === 'xrefs') showXrefs(app, address);
      else if (action === 'patch') inlinePatchAddress(app, address);
      else if (action === 'comment') showComment(app, address);
      else if (action === 'detail') {
        const row = app.viewer.rowOfAddress(address);
        if (row != null) app.openRowDetail(row, { now: true });
      } else if (action === 'goto') {
        // REG-ARM64-ADRP-MEM-NAME: .bss has no bytes to show, only its users.
        const place = fileBackedRegionForAddress(app.store.get('regions') || [], address);
        if (place) app.goToAddress(address, { announce: true });
        else showXrefs(app, address);
      } else if (action.startsWith('view:')) {
        const start = app.symbols?.functionAt?.(address)?.start ?? app.symbols?.functionStartAt?.(address) ?? null;
        if (start == null) openPseudocode(null, address);
        else router.navigate(functionTabPath(BigInt(start), action.slice(5)));
      } else if (action === 'flow') onLineAction({ detail: { action: 'view:flow', address } });
      else if (action === 'pseudo') {
        const start = app.symbols?.functionAt?.(address)?.start ?? app.symbols?.functionStartAt?.(address);
        if (start != null) openPseudocode(start, address);
        else void openProvenInstruction(address);
      }
    });
  };
  addrbar.addEventListener('hex:line-action', onLineAction, sigOpts);
  detachFns.push(() => addrbar.removeEventListener?.('hex:line-action', onLineAction));
  pseudo.hidden = true;
  pseudo.title = text('現在の関数を疑似Cで開く（Space）', 'Open current function as pseudocode (Space)');

  const addrXrefs = uiButton(text('参照元', 'Xrefs'), {
    cls: 'addr-xrefs',
    ariaLabel: text('このアドレスへの参照元を見る', 'Show cross-references to this address'),
    onClick: () => requireFile(app, () => {
      if (curAddr == null) {
        toast(text('対象のアドレスが選択されていません。', 'No target address selected.'));
        return;
      }
      showXrefs(app, BigInt(curAddr));
    }),
  });
  addrXrefs.hidden = true;
  addrXrefs.title = text('このアドレスへの参照元を見る（X）', 'Show cross-references to this address (X)');

  const search = uiButton(text('バイト検索', 'Find bytes'), {
    cls: 'addr-search',
    ariaLabel: text('命令・バイト列・数値を検索（コード内）', 'Search instructions, bytes, or numbers in code'),
    // 「バイト検索」 opens on 16進バイト, not on whatever mode was used last.
    onClick: () => requireFile(app, () => showSearchPanel(app, { kind: 'hex' })),
  });
  search.title = text('命令・バイト列・数値を検索（コード内）', 'Search instructions, bytes, or numbers in code');
  /* パッチの入口はここ 1 か所: 「書き換え」でその行を直し、件数ボタンで一覧へ。 */
  const patchHere = uiButton(text('書き換え', 'Patch'), {
    cls: 'addr-patch',
    onClick: () => requireFile(app, () => {
      if (curAddr == null) { toast(text('対象の命令が選択されていません。', 'No instruction selected.')); return; }
      inlinePatchAddress(app, BigInt(curAddr));
    }),
  });
  patchHere.title = text('この行をその場で書き換える（A）', 'Patch this line in place (A)');
  patchHere.setAttribute('aria-label', patchHere.title);
  const patchList = uiButton('', {
    cls: 'addr-patches',
    onClick: () => requireFile(app, () => showPatches(app, curAddr != null ? BigInt(curAddr) : null)),
  });
  const syncPatchButtons = ({ measure = true } = {}) => {
    const arch = String(app.store.get('architecture') || '').toLowerCase();
    const region = app.store.get('currentRegion');
    patchHere.hidden = !(region?.exec && (arch === 'arm64' || arch === 'arm64e'));
    const total = app.patches?.totalSize ?? app.patches?.size ?? 0;
    const on = app.patches?.size ?? 0;
    patchList.hidden = total === 0;
    patchList.textContent = text(`パッチ ${on}${on !== total ? '/' + total : ''}`, `Patches ${on}${on !== total ? '/' + total : ''}`);
    patchList.title = text('パッチの一覧（オン/オフ・保存・書き出し）', 'Patch list (enable/disable, save, export)');
    patchList.setAttribute('aria-label', patchList.title);
    if (measure) syncAddrbarOverflow();
  };
  // REG-UI-ADDRBAR-OVERFLOW: the address bar scrolls sideways on narrow
  // screens (A1-b), but on a 375px phone it simply cut "Find bytes" to
  // "Find by" with no sign that more controls follow. Mark the bar while
  // content is hidden past its right edge so CSS can fade that edge.
  const more = uiButton('•••', {
    cls: 'addr-more', icon: 'more', iconOnly: true, ariaLabel: text('コードの操作', 'Code actions'),
    onClick: () => {
      const rect = more.getBoundingClientRect();
      const entries = [addrXrefs, patchHere, patchList, search]
        .filter(button => !button.hidden && !button.disabled)
        .map(button => ({ label:button.textContent, action:() => button.click() }));
      if (cur) entries.unshift({ label: commandLabel('jump') + '…', action:() => cur.click() });
      if (regionLabel?.textContent) entries.push({
        label:text('区画を切り替える', 'Switch section') + ' · ' + regionLabel.textContent,
        action:() => regionLabel.click(),
      });
      menu(entries, rect.left + rect.width / 2, rect.bottom);
    },
  });
  more.setAttribute('aria-haspopup', 'menu');
  addrbar.append(pseudo, addrXrefs, patchHere, patchList, search, more);
  const { sync: syncAddrbarOverflow, detach: detachAddrbarOverflow, observe: observeAddrbarChild, tracksContent: addrbarOverflowTracksContent } = bindAddrbarOverflow(addrbar);
  detachFns.push(detachAddrbarOverflow);

  const refreshLanguage = () => {
    more.setAttribute('aria-label', text('コードの操作', 'Code actions'));
    const jumpLabel = text('アドレスへジャンプ', 'Jump to address');
    if (cur) { cur.setAttribute('aria-label', jumpLabel); cur.title = jumpLabel; }
    const sectionLabel = text('区画を切り替える', 'Switch section');
    if (regionLabel) { regionLabel.setAttribute('aria-label', sectionLabel); regionLabel.title = sectionLabel; }
    fn.setAttribute('aria-label', text('この関数を開く', 'Open this function'));
    syncAddrStar();
    const pseudoTitle = text('現在の関数を疑似Cで開く（Space）', 'Open current function as pseudocode (Space)');
    pseudo.textContent = text('疑似C', 'Pseudo-C');
    pseudo.setAttribute('aria-label', pseudoTitle);
    pseudo.title = pseudoTitle;
    const xrefTitle = text('このアドレスへの参照元を見る（X）', 'Show cross-references to this address (X)');
    addrXrefs.textContent = text('参照元', 'Xrefs');
    addrXrefs.setAttribute('aria-label', xrefTitle);
    addrXrefs.title = xrefTitle;
    const searchTitle = text('命令・バイト列・数値を検索（コード内）', 'Search instructions, bytes, or numbers in code');
    search.textContent = text('バイト検索', 'Find bytes');
    search.setAttribute('aria-label', searchTitle);
    search.title = searchTitle;
    patchHere.textContent = text('書き換え', 'Patch');
    patchHere.title = text('この行をその場で書き換える（A）', 'Patch this line in place (A)');
    patchHere.setAttribute('aria-label', patchHere.title);
    syncPatchButtons({ measure: false });
    syncAddrbarOverflow();
  };

  let frame = 0;
  const update = () => {
    frame = 0;
    const region = app.store.get('currentRegion');
    const addr = listingAddress(app);
    curAddr = addr;
    if (addr != null && cur) { const addrText = addrHex(addr); if (cur.textContent !== addrText) cur.textContent = addrText; }
    const sym = app.symbols;
    let start = null;
    if (addr != null && region?.exec && getCanonicalCounts(app).functions.discovered > 0) {
      try { start = sym.functionAt?.(addr)?.start ?? sym.functionStartAt?.(addr) ?? null; } catch { start = null; }
    }
    fnStart = start;
    onFunction?.(start);
    syncAddrStar();
    addrXrefs.hidden = curAddr == null;
    // Runs on every scroll frame of the listing. The overflow cue is not
    // re-measured here: reading scrollWidth right after these text writes
    // forced a synchronous layout per frame (32% of scroll CPU on a throttled
    // iPad). The ResizeObserver on the bar and its children already sees a
    // pill that appears, hides or changes width.
    if (start == null) {
      // REG-TITLE-FILE (tests/ui/workbench-columns.browser.mjs): opening
      // second.raw after _apply_damage must also clear the mirrored title.
      if (fn.textContent) fn.textContent = '';
      fn.hidden = true;
      pseudo.hidden = true;
      if (!addrbarOverflowTracksContent) syncAddrbarOverflow();
      return;
    }
    const offset = BigInt(addr) - BigInt(start);
    const fnText = functionName(app, start) + (offset > 0n ? '+0x' + offset.toString(16).toUpperCase() : '');
    if (fn.textContent !== fnText) fn.textContent = fnText;
    fn.hidden = false;
    pseudo.hidden = false;
    if (!addrbarOverflowTracksContent) syncAddrbarOverflow();
  };
  const scheduleUpdate = () => { if (!frame) frame = requestAnimationFrame(update); };
  // REG-LISTING-TARGET: expanding the viewport can reveal 0x100000490
  // without moving the top row. Refresh the bar when that selection returns.
  if (app.viewer?.vp && typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(scheduleUpdate);
    observer.observe(app.viewer.vp);
    detachFns.push(() => observer.disconnect());
  }
  const unsubscribe = app.store.subscribe((_state, patch) => {
    if (pendingProof && patch && ('selectedRow' in patch || 'currentRegion' in patch || 'fileInfo' in patch || 'sliceIndex' in patch)) pendingProof.abort();
    if (patch && ('patches' in patch || 'currentRegion' in patch || 'architecture' in patch || 'fileInfo' in patch)) syncPatchButtons();
    // symbolsGen/symbolsReady: the function name and 疑似C appear for the top
    // line as soon as functions are known, not only after the next click.
    if (!patch || !('currentAddress' in patch || 'selectedRow' in patch || 'currentRegion' in patch || 'fileInfo' in patch || 'symbolsGen' in patch || 'symbolsReady' in patch)) return;
    scheduleUpdate();
  });
  // REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635): placeModes()
  // measures right below; avoid forcing an extra synchronous layout first.
  syncPatchButtons({ measure: false });
  /* On a wide screen the アセンブリ/16進 switch and 解説 used to fill a whole
     row of their own above this bar; they now sit at its end, which gives
     the code that row back. Narrow screens keep the old row. */
  const modeSwitch = typeof document !== 'undefined' ? document.getElementById('mode-switch') : null;
  const explainBtn = typeof document !== 'undefined' ? document.getElementById('btn-explain') : null;
  const modeToolbar = modeSwitch?.parentNode || null;
  const modeHome = explainBtn?.nextSibling || null;
  const modes = h('span', 'addr-modes');
  const wideMq = typeof window !== 'undefined' ? window.matchMedia?.(WIDE_WINDOW) : null;
  const placeModes = () => {
    if (!modeSwitch || !explainBtn || !modeToolbar || !wideMq) return;
    const inBar = !!wideMq.matches;
    let measured = false;
    if (inBar && modeSwitch.parentNode !== modes) {
      modes.append(modeSwitch, explainBtn);
      addrbar.append(modes);
      // Appended after bindAddrbarOverflow: watch it too, or a change of its
      // width (language, 解説 state) would leave the overflow mark stale
      // while update() relies on tracksContent (REG-UI-ADDRBAR-OVERFLOW).
      observeAddrbarChild(modes);
      measured = addrbarOverflowTracksContent;
    } else if (!inBar && modeSwitch.parentNode === modes) {
      modeToolbar.insertBefore(modeSwitch, modeHome);
      modeToolbar.insertBefore(explainBtn, modeHome);
      modes.remove();
    }
    modeToolbar.classList?.toggle?.('ui-modes-moved', inBar);
    if (!measured) syncAddrbarOverflow();
  };
  // REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635): avoid
  // forcing synchronous layout via clientWidth/scrollWidth during boot. Keep
  // the DOM move synchronous to prevent layout shift, and measure on rAF.
  let bootAddrbarFrame = 0;
  if (typeof requestAnimationFrame === 'function') {
    bootMeasureDeferred.add(addrbar);
    try {
      placeModes();
    } finally {
      bootMeasureDeferred.delete(addrbar);
    }
    bootAddrbarFrame = requestAnimationFrame(() => {
      bootAddrbarFrame = 0;
      syncAddrbarOverflow();
    });
  } else {
    placeModes();
  }
  wideMq?.addEventListener?.('change', placeModes);
  detachFns.push(() => {
    if (bootAddrbarFrame && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(bootAddrbarFrame);
      bootAddrbarFrame = 0;
    }
    wideMq?.removeEventListener?.('change', placeModes);
    if (modeSwitch && modeToolbar && modeSwitch.parentNode === modes) {
      modeToolbar.insertBefore(modeSwitch, modeHome);
      modeToolbar.insertBefore(explainBtn, modeHome);
    }
    modeToolbar?.classList?.remove?.('ui-modes-moved');
    modes.remove();
  });
  let unsubAddrNotes = null;
  const bindAddrNotes = () => {
    if (typeof unsubAddrNotes === 'function') { unsubAddrNotes(); unsubAddrNotes = null; }
    unsubAddrNotes = app.notes?.subscribe?.(scheduleUpdate) || null;
  };
  bindAddrNotes();
  const onAddrNotesAttached = () => { bindAddrNotes(); scheduleUpdate(); };
  document.addEventListener('hex:notes-attached', onAddrNotesAttached);
  update();
  const destroy = () => {
    pendingProof?.abort();
    ac?.abort();
    for (const off of detachFns) off();
    unsubscribe();
    document.removeEventListener('hex:notes-attached', onAddrNotesAttached);
    if (typeof unsubAddrNotes === 'function') unsubAddrNotes();
    if (typeof unsubAddrBookmarks === 'function') unsubAddrBookmarks();
    if (frame) cancelAnimationFrame(frame);
    fn.remove();
    star.remove();
    pseudo.remove();
    more.remove();
    addrXrefs.remove();
    patchHere.remove();
    patchList.remove();
    search.remove();
    if (addrbar.dataset) delete addrbar.dataset.overflowEnd;
  };
  return { refreshLanguage, destroy };
}

const bootMeasureDeferred = new WeakSet();

/** REG-UI-ADDRBAR-OVERFLOW: whether a horizontally scrolling bar hides content past its right edge. */
/**
 * @param {any} addrbar
 * @param {{ ResizeObserverImpl?: any, win?: any }} [opts]
 */
export function bindAddrbarOverflow(addrbar, { ResizeObserverImpl = undefined, win = undefined } = {}) {
  const sync = () => {
    if (!addrbar?.dataset || bootMeasureDeferred.has(addrbar)) return;
    const next = addrbarHidesContentAtEnd(addrbar) ? 'true' : 'false';
    if (addrbar.dataset.overflowEnd !== next) addrbar.dataset.overflowEnd = next;
  };
  const cleanups = [];
  // True when a ResizeObserver watches the bar and its children, so a caller
  // that only changes a child's text need not re-measure (see update()). A
  // child appended later must be passed to observe() to keep that true.
  let tracksContent = false;
  let ro = null;
  if (addrbar) {
    addrbar.addEventListener?.('scroll', sync, { passive: true });
    cleanups.push(() => addrbar.removeEventListener?.('scroll', sync));
    const RO = ResizeObserverImpl !== undefined ? ResizeObserverImpl : (typeof ResizeObserver === 'function' ? ResizeObserver : null);
    const targetWin = win !== undefined ? win : (typeof window !== 'undefined' ? window : null);
    if (typeof RO === 'function') {
      ro = new RO(() => sync());
      ro.observe(addrbar);
      // Children too: a pill that appears, hides or changes label alters the
      // scroll width without resizing the bar itself.
      for (const child of Array.from(addrbar.children || [])) ro.observe(child);
      tracksContent = true;
      cleanups.push(() => { ro.disconnect(); ro = null; });
    } else if (targetWin && typeof targetWin.addEventListener === 'function') {
      targetWin.addEventListener('resize', sync);
      cleanups.push(() => targetWin.removeEventListener?.('resize', sync));
    }
  }
  const detach = () => {
    for (const fn of cleanups) fn();
    cleanups.length = 0;
    if (addrbar?.dataset) delete addrbar.dataset.overflowEnd;
  };
  const observe = (child) => {
    if (!ro || !child) return;
    ro.observe(child);
    sync();
  };
  return { sync, detach, observe, tracksContent };
}

export function addrbarHidesContentAtEnd(el) {
  const width = Number(el?.clientWidth) || 0;
  const scrollWidth = Number(el?.scrollWidth) || 0;
  const left = Number(el?.scrollLeft) || 0;
  return width > 0 && left + width < scrollWidth - 1;
}

const symbolLookupCache = new WeakMap();

function getSymbolLookupEntry(sym) {
  const gen = sym.gen ?? 0;
  const renameEntries = sym.renames instanceof Map
    ? [...sym.renames.entries()]
    : (sym.renames && typeof sym.renames === 'object' ? Object.entries(sym.renames) : []);
  const renameSize = renameEntries.length;
  const renameGen = sym.renameGen ?? null;
  let renameFingerprint = '';
  if (renameGen == null && renameSize > 0) {
    let h1 = 2166136261;
    for (let i = 0; i < renameSize; i++) {
      const k = String(renameEntries[i][0] ?? '');
      const v = String(renameEntries[i][1] ?? '');
      for (let j = 0; j < k.length; j++) { h1 ^= k.charCodeAt(j); h1 = Math.imul(h1, 16777619); }
      h1 ^= 58; h1 = Math.imul(h1, 16777619);
      for (let j = 0; j < v.length; j++) { h1 ^= v.charCodeAt(j); h1 = Math.imul(h1, 16777619); }
    }
    renameFingerprint = `${renameSize}:${h1 >>> 0}`;
  }
  const cached = symbolLookupCache.get(sym);
  if (
    cached
    && cached.gen === gen
    && cached.renameSize === renameSize
    && cached.renameGen === renameGen
    && cached.renameFingerprint === renameFingerprint
  ) return cached;

  const map = new Map();
  const exact = new Map();
  const addExact = (lower, addr) => {
    if (!lower || addr == null) return;
    let big;
    try { big = BigInt(addr); } catch { return; }
    let set = exact.get(lower);
    if (!set) { set = new Set(); exact.set(lower, set); }
    set.add(big);
  };
  const addAliases = (rawName, addr, overwrite = false, indexExact = true) => {
    const lower = String(rawName || '').trim().toLowerCase();
    if (!lower) return;
    if (indexExact) addExact(lower, addr);
    if (overwrite || !map.has(lower)) map.set(lower, addr);
    const stripped = lower.replace(/^(?:_|j_|imp_)+/, '');
    if (stripped && stripped !== lower && (overwrite || !map.has(stripped))) {
      map.set(stripped, addr);
    }
  };
  const renamedAddrs = new Set();
  for (const [addrKey, renameVal] of renameEntries) {
    if (!renameVal || !String(renameVal).trim()) continue;
    try { renamedAddrs.add(BigInt(addrKey)); } catch { recordFallback('product-base:catch_L5181'); }
  }
  const names = Array.isArray(sym.names) ? sym.names : [];
  const addrs = (Array.isArray(sym.addrs) || ArrayBuffer.isView(sym.addrs)) ? sym.addrs : [];
  for (let i = 0; i < names.length && i < addrs.length; i++) {
    let isRenamed = false;
    if (renamedAddrs.size && addrs[i] != null) {
      try { isRenamed = renamedAddrs.has(BigInt(addrs[i])); } catch { isRenamed = false; }
    }
    addAliases(names[i], addrs[i], false, !isRenamed);
  }
  for (const [addrKey, renameVal] of renameEntries) {
    if (!renameVal || !String(renameVal).trim()) continue;
    try { addAliases(renameVal, BigInt(addrKey), true, true); } catch { recordFallback('product-base:catch_L5194'); }
  }
  const entry = { gen, renameSize, renameGen, renameFingerprint, map, exact, renamedAddrs };
  symbolLookupCache.set(sym, entry);
  return entry;
}

function getSymbolLookupMap(sym) {
  return getSymbolLookupEntry(sym).map;
}

function isExternalSymbolAddr(app, addr) {
  let big;
  try { big = BigInt(addr); } catch { return false; }
  const sym = app?.symbols;
  const ex = sym?.exact?.(big);
  if (ex && (ex.kind === 1 || ex.kind === 2)) return true;
  const regions = app?.store?.get?.('regions') || [];
  const region = regionContainingAddress(regions, big);
  const sec = String(region?.section || region?.name || '').trim();
  if (/^(?:__stubs|__objc_stubs|__auth_stubs|__got|__la_symbol_ptr|__nl_symbol_ptr|\.plt(?:\.|$)|\.got(?:\.|$))$/i.test(sec)) {
    return true;
  }
  if (Array.isArray(sym?.imports)) {
    for (const imp of sym.imports) {
      const impAddr = imp?.addr ?? imp?.address;
      if (impAddr != null) {
        try { if (BigInt(impAddr) === big) return true; } catch { recordFallback('product-base:catch_L5221'); }
      }
    }
  }
  return false;
}

function resolveUniqueExactSymbol(app, name, { requireFunction = false, excludeExternal = false, functions = null } = {}) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return { addr: null, ambiguous: false };
  const sym = app?.symbols;
  if (!sym) return { addr: null, ambiguous: false };
  const { exact, renamedAddrs } = getSymbolLookupEntry(sym);
  const candidates = wanted.startsWith('_') ? [wanted] : [wanted, '_' + wanted];
  for (const key of candidates) {
    const set = exact.get(key);
    if (!set || !set.size) continue;
    let matches = [...set];
    if (excludeExternal) matches = matches.filter((a) => !isExternalSymbolAddr(app, a));
    if (requireFunction) matches = matches.filter((a) => isFunctionStart(app, a));
    if (!matches.length) continue;
    if (matches.length === 1) return { addr: matches[0], ambiguous: false };
    const fnMatches = requireFunction ? matches : matches.filter((a) => isFunctionStart(app, a));
    if (fnMatches.length === 1) return { addr: fnMatches[0], ambiguous: false };
    return { addr: null, ambiguous: true };
  }
  // REG-DEMANGLED-JUMP (tests/ui/issue-bainary-L3-omnibox.test.mjs).
  // Reuse the cancellable function search. A page may hide an overload,
  // and rebuilding aliases for every symbol here would block typing.
  if (requireFunction && functions?.completeness === 'complete' && functions.queryPage?.total === functions.length) {
    const hits = new Set();
    for (const item of functions) {
      const raw = item?.name;
      if (typeof raw !== 'string' || item.inferred || (!isMangled(raw) && !/^_?_R/.test(raw))) continue;
      if (prettyName(raw).toLowerCase() !== wanted && readableName(raw).toLowerCase() !== wanted) continue;
      const addr = toBigIntStrict(item.addr);
      if (addr == null || renamedAddrs.has(addr) || !isFunctionStart(app, addr)) continue;
      if (excludeExternal && isExternalSymbolAddr(app, addr)) continue;
      hits.add(addr);
      if (hits.size > 1) return { addr: null, ambiguous: true };
    }
    if (hits.size) return { addr: hits.values().next().value, ambiguous: false };
  }
  return { addr: null, ambiguous: false };
}

function symbolAddress(app, name) {
  const wanted = String(name || '').trim().toLowerCase();
  if (!wanted) return null;
  const sym = app?.symbols;
  if (sym) {
    const map = getSymbolLookupMap(sym);
    const hit = map.get(wanted);
    if (hit != null) return hit;
    const stripped = wanted.replace(/^(?:_|j_|imp_)+/, '');
    if (stripped && stripped !== wanted) {
      const strippedHit = map.get(stripped);
      if (strippedHit != null) return strippedHit;
    }
  }
  const sub = /^sub_?([0-9a-f]+)$/i.exec(wanted);
  if (sub) { try { return BigInt('0x' + sub[1]); } catch { recordFallback('product-base:catch_L5265'); } }
  return null;
}

/*
 * A name in pseudo-C that is a global variable or data label (g_counter,
 * unk_200000, off_...). Tapping one used to only highlight it, with no way
 * to see where it lives or who else uses it. Returns its address, or null
 * for locals, parameters and functions.
 */
// Open a global variable where its bytes are (code/hex view at its address).
// Data with no bytes in the file (.bss) falls back to the existing
// data-or-xref routing, which explains or lists its users instead.
export function openGlobalData(app, router, address, label = '') {
  let big;
  try { big = BigInt(address); } catch { return false; }
  try {
    if (typeof app?.goToAddress === 'function' && app.goToAddress(big, { announce: true }) !== false) {
      router?.navigate?.('/code/' + big.toString());
      return true;
    }
  } catch { recordFallback('product-base:open-global-data'); }
  void openDataOrXrefTarget(app, router, big, { label });
  return false;
}

// Address of a C string literal ("…" as the pseudo-C shows it) in the
// string index, or null when the index is not loaded or has no single match.
const stringLiteralIndexCache = new WeakMap();
export function resolveStringLiteralAddress(app, literal) {
  const lit = String(literal ?? '');
  if (lit.length < 2 || lit[0] !== '"') return null;
  const rows = app?.stringIndex || app?.store?.get?.('strings') || app?.strings || null;
  if (!Array.isArray(rows) || !rows.length) return null;
  let index = stringLiteralIndexCache.get(rows);
  if (!index || index.size !== rows.length) {
    const byLiteral = new Map();
    for (const row of rows) {
      if (row?.text == null || row.addr == null) continue;
      let key;
      try { key = cStringLiteral(String(row.text)); } catch { continue; }
      byLiteral.set(key, byLiteral.has(key) ? null : row.addr);
    }
    index = { size: rows.length, byLiteral };
    stringLiteralIndexCache.set(rows, index);
  }
  const hit = index.byLiteral.get(lit);
  if (hit == null) return null;
  try { return BigInt(hit); } catch { return null; }
}

export function resolveGlobalTokenAddress(app, name) {
  const tok = String(name || '').trim();
  if (!tok || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tok)) return null;
  const auto = /^(?:unk|byte|word|dword|qword|off|global|data|stru|asc)_([0-9a-f]+)$/i.exec(tok);
  if (auto) { try { return BigInt('0x' + auto[1]); } catch { return null; } }
  try {
    const hit = (dataItems(app, tok) || []).find((item) => item?.name === tok && item.addr != null);
    if (hit) return BigInt(hit.addr);
  } catch { recordFallback('product-base:global-token-data'); }
  const sa = symbolAddress(app, tok);
  if (sa != null && !isFunctionStart(app, sa)) return sa;
  return null;
}

/*
 * Going back to a view put it back at the top when its content arrives after
 * the restore (pseudo-C is decompiled asynchronously, so the page is still
 * short when the saved position is applied and the browser clamps it to 0).
 * Keep applying the saved position while the content grows, for a short
 * time, and stop as soon as the user scrolls or touches the page themselves.
 */
function restoreRouteScroll(host, target, signal) {
  if (!host) return;
  host.scrollTop = target;
  if (!(target > 0) || Math.abs(host.scrollTop - target) <= 1 || typeof MutationObserver !== 'function') return;
  let done = false;
  let frame = 0;
  const stop = () => {
    if (done) return;
    done = true;
    observer.disconnect();
    signal?.removeEventListener('abort', stop);
    clearTimeout(timer);
    if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
    for (const type of USER_SCROLL_EVENTS) host.removeEventListener(type, stop, true);
  };
  const apply = () => {
    frame = 0;
    if (done || !host.isConnected) { stop(); return; }
    host.scrollTop = target;
    if (Math.abs(host.scrollTop - target) <= 1) stop();
  };
  const observer = new MutationObserver(() => {
    if (done || frame) return;
    frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(apply) : (apply(), 0);
  });
  observer.observe(host, { childList: true, subtree: true });
  const timer = setTimeout(stop, 5000); // clock-ok: stops re-applying the saved scroll after the view settles (UI only)
  signal?.addEventListener('abort', stop, { once:true });
  for (const type of USER_SCROLL_EVENTS) host.addEventListener(type, stop, { capture: true, passive: true });
}
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

/*
 * One omnibox.
 *
 * Search, jump, command palette and "ask the assistant" were four different
 * entry points; they are one field now because the user rarely knows in
 * advance which of the four their question is. The intent is classified as
 * they type (js/ai/interaction/omnibox.js) and shown next to the field, so
 * pressing Enter is never a surprise.
 */
export function installCommandCenter(app, router, actions, host, getAssistant) {
  const form = h('form', 'ui-command-center');
  const input = h('input', 'ui-global-command');
  input.type = 'search';
  // The field is 248px at most (css/native.css): a longer hint is cut mid-word,
  // and a narrow window has room for the first word only.
  const narrow = globalThis.matchMedia?.('(max-width: 1319px)');
  const setPlaceholder = () => {
    input.placeholder = narrow?.matches
      ? text('検索', 'Search')
      : text('検索（> コマンド、? AI）', 'Search (> command, ? AI)');
  };
  setPlaceholder();
  narrow?.addEventListener?.('change', setPlaceholder);
  input.setAttribute('aria-label', text('検索と移動', 'Search and navigate'));
  plainTextInput(input, { enterKeyHint: 'go' });
  const hint = h('span', 'ui-command-hint');
  hint.setAttribute('aria-live', 'polite');
  // The button used to read 実行 (Run) for every input, which a beginner
  // could take for "run the binary", the same word as the function view's
  // 実行 tab. Name what Enter will actually do instead.
  const goLabel = (kind) => {
    switch (kind) {
      case 'address': case 'file-offset': case 'symbol': case 'invalid-address': return text('移動', 'Go');
      case 'command': return text('実行', 'Run');
      case 'ai': return text('質問', 'Ask');
      default: return text('検索', 'Search');
    }
  };
  const go = uiButton(goLabel('empty'), { cls: 'ui-command-go' });
  go.type = 'submit';
  const results = h('ul', 'ui-command-results');
  results.id = 'ui-command-results';
  results.setAttribute('role', 'listbox');
  results.setAttribute('aria-label', text('クイックジャンプ候補', 'Instant jump results'));
  results.hidden = true;
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', results.id);
  input.setAttribute('aria-expanded', 'false');
  // The shortcut stands where the button will be, until there is something to run.
  const keys = h('span', 'ui-command-key');
  keys.setAttribute('aria-hidden', 'true');
  const apple = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform || '');
  keys.append(...(apple ? ['⌘', 'K'] : ['Ctrl', 'K']).map((key) => h('kbd', null, key)));
  const glyph = uiIcon('investigate', { size: 20 });
  if (glyph) form.append(glyph);
  form.append(input, hint, keys, go, results);
  // REG-SEARCH-ICON (tests/ui/search-icon.test.mjs): on a phone the field is a
  // 40px button that hides its overflow. Focusing the text scrolled it by 32px,
  // and the magnifier stayed out of sight until a reload.
  const showGlyph = () => { if (!form.contains(document.activeElement) && form.scrollLeft) form.scrollLeft = 0; };
  form.addEventListener('scroll', showGlyph, { passive: true });
  form.addEventListener('focusout', () => setTimeout(showGlyph, 0));

  let dropdownItems = [];
  let dropdownQuery = '';
  let activeIndex = -1;
  let dropdownTimer = 0;
  let dropdownSerial = 0;
  let dropdownController = null;

  const viewport = window.visualViewport;
  const syncOmniboxTop = () => {
    const rect = input.getBoundingClientRect?.();
    if (!rect) return;
    if (rect.bottom <= 0) {
      hideResults();
      return;
    }
    results.style.setProperty('--ui-omnibox-top', `${Math.ceil(rect.bottom + 4)}px`);
  };
  const onViewportOmniboxSync = () => {
    if (!results.hidden) syncOmniboxTop();
  };
  window.addEventListener('resize', onViewportOmniboxSync, { passive: true });
  window.addEventListener('scroll', onViewportOmniboxSync, { passive: true });
  window.addEventListener('orientationchange', onViewportOmniboxSync, { passive: true });
  viewport?.addEventListener?.('resize', onViewportOmniboxSync, { passive: true });
  viewport?.addEventListener?.('scroll', onViewportOmniboxSync, { passive: true });

  const hideResults = () => {
    clearTimeout(dropdownTimer);
    dropdownSerial++;
    dropdownController?.abort?.('dropdown-closed');
    dropdownController = null;
    dropdownItems = [];
    dropdownQuery = '';
    activeIndex = -1;
    results.hidden = true;
    results.replaceChildren();
    clearResultsStale();
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };

  const resultsAreStale = () => results.dataset.stale === 'true';
  const markResultsStale = () => {
    activeIndex = -1;
    results.dataset.stale = 'true';
    results.setAttribute('aria-busy', 'true');
    for (const row of results.children) {
      if (row.getAttribute('aria-selected') === 'true') row.setAttribute('aria-selected', 'false');
      row.classList.remove('active');
    }
    input.removeAttribute('aria-activedescendant');
  };
  const clearResultsStale = () => {
    if (!resultsAreStale()) return;
    delete results.dataset.stale;
    results.removeAttribute('aria-busy');
  };
  // Whether the user scrolled the list; a rebuilt, unscrolled list already
  // shows its first row, so selecting it needs no scrollIntoView (a layout).
  let resultsScrolled = false;
  results.addEventListener('scroll', () => { resultsScrolled = results.scrollTop > 0; }, { passive: true });
  const setActiveIndex = (next, { reveal = true } = {}) => {
    if (!dropdownItems.length) { activeIndex = -1; input.removeAttribute('aria-activedescendant'); return; }
    activeIndex = ((next % dropdownItems.length) + dropdownItems.length) % dropdownItems.length;
    const rows = results.children;
    for (let i = 0; i < rows.length; i++) {
      const selected = i === activeIndex;
      rows[i].setAttribute('aria-selected', String(selected));
      rows[i].classList.toggle('active', selected);
    }
    const activeRow = rows[activeIndex];
    if (activeRow?.id) input.setAttribute('aria-activedescendant', activeRow.id);
    if (reveal) activeRow?.scrollIntoView?.({ block: 'nearest' });
  };

  const withTarget = (target, act) => {
    if (target != null) act(BigInt(target));
    else toast(text('対象のアドレスが見つかりません。', 'No target address selected.'));
  };
  const openFunctionTab = (target, tab) => {
    if (target != null) router.navigate(functionTabPath(target, tab));
    else toast(text('この位置の関数を特定できませんでした。', 'Could not identify a function at this address.'));
  };
  const runCommand = (intent) => {
    const cmdId = intent.command || (/^(class-?tree|tree|クラスツリー|ツリー)$/i.test(String(intent.value || '').trim()) ? 'classtree' : null);
    switch (cmdId) {
      case 'classtree': requireFile(app, () => openClassTreeFromProduct(app)); return true;
      case 'code': router.navigate('/code'); return true;
      case 'explorer': router.navigate('/explorer/functions'); return true;
      case 'results': router.navigate('/results'); return true;
      case 'settings': router.navigate('/settings'); return true;
      case 'help': router.navigate('/help'); return true;
      case 'learn': router.navigate('/learn'); return true;
      case 'advanced': router.navigate('/advanced'); return true;
      case 'search': requireFile(app, () => showSearchPanel(app)); return true;
      case 'bytes': requireFile(app, () => showSearchPanel(app, { kind: 'hex' })); return true;
      case 'section': requireFile(app, () => document.getElementById('addr-region')?.click()); return true;
      case 'undo': actions.run('edit.undo'); return true;
      case 'redo': actions.run('edit.redo'); return true;
      case 'comment': requireFile(app, () => withTarget(commandLineTarget(app, router.current), (target) => showComment(app, target))); return true;
      case 'bookmark': requireFile(app, () => withTarget(router.current?.route?.id === 'code'
        ? commandLineTarget(app, router.current) : commandFunctionTarget(app, router.current), (target) => toggleBookmark(app, target))); return true;
      case 'bookmark-note': requireFile(app, () => withTarget(commandFunctionTarget(app, router.current) ?? currentAddress(app), (target) => editBookmarkNote(app, target, bookmarkLabel(app, target)))); return true;
      case 'overview': case 'flow': case 'calls': case 'evidence': case 'run':
        requireFile(app, () => openFunctionTab(commandFunctionTarget(app, router.current), cmdId === 'run' ? 'runtime' : cmdId));
        return true;
      case 'report-html': requireFile(app, () => exportReportFromProduct(app, 'html')); return true;
      case 'report-md': requireFile(app, () => exportReportFromProduct(app, 'md')); return true;
      case 'changes-export': requireFile(app, () => exportDeltaFromProduct(app)); return true;
      case 'changes-import': requireFile(app, () => importDeltaFromProduct(app)); return true;
      case 'changes-reset': requireFile(app, () => resetDeltaFromProduct(app)); return true;
      case 'history': requireFile(app, () => projectHistoryFromProduct(app, router)); return true;
      case 'sidebar': if (actions.has('sidebar.toggle')) actions.run('sidebar.toggle'); return true;
      case 'sidebar-edit': if (actions.has('sidebar.edit')) actions.run('sidebar.edit'); return true;
      case 'diagnostics': actions.run('app.diagnostics'); return true;
      case 'file-info': requireFile(app, () => showFileInfo(app)); return true;
      case 'sections': requireFile(app, () => showSections(app, { openRegion: (region) => openProductSection(app, router, region) })); return true;
      case 'structure': requireFile(app, () => showStructure(app)); return true;
      case 'graphics': requireFile(app, () => showGraphicsLeads(app)); return true;
      case 'tools': requireFile(app, () => showTools(app)); return true;
      case 'jump': requireFile(app, () => showJump(app)); return true;
      case 'patch': requireFile(app, () => showPatches(app)); return true;
      case 'export': requireFile(app, () => exportProjectFromProduct(app)); return true;
      case 'import': requireFile(app, () => importProjectFromProduct(app)); return true;
      case 'interop': requireFile(app, () => app.v6?.openExportInteropModal?.()); return true;
      case 'type': requireFile(app, () => app.v6?.openTypeEditPopover?.({ va: commandFunctionTarget(app, router.current) ?? currentAddress(app) })); return true;
      case 'slice': requireFile(app, () => app.v6?.openSlicePanel?.({ va: commandLineTarget(app, router.current) })); return true;
      case 'recover': requireFile(app, () => app.v6?.openManualRecoveryPopover?.({ va: commandFunctionTarget(app, router.current) ?? currentAddress(app) })); return true;
      case 'diff': router.navigate('/diff'); return true;
      case 'pseudocode': requireFile(app, () => openFunctionTab(commandFunctionTarget(app, router.current), 'pseudocode')); return true;
      case 'investigate': router.navigate('/investigate'); return true;
      case 'ai': getAssistant()?.open(); return true;
      case 'agent': getAssistant()?.open({ mode: 'agent' }); return true;
      case 'bookmarks':
        app.setUiResume?.({ explorerFilter: 'saved' });
        // REG-BOOKMARKS-FILTER: the route itself asks for them, so that
        // 「開いたときの表示」 set to "all" cannot take their place.
        router.navigate('/explorer/functions?filter=saved', { forcePush: true });
        return true;
      case 'open': {
        openFilePicker();
        return true;
      }
      case 'sample': app.openSample?.(); return true;
      case 'strings': router.navigate('/explorer/strings'); return true;
      case 'functions': router.navigate('/explorer/functions'); return true;
      case 'rename': requireFile(app, () => {
        const target = commandFunctionTarget(app, router.current);
        if (target != null) showRename(app, target);
        else toast(text('この位置の関数を特定できませんでした。', 'Could not identify a function at this address.'));
      }); return true;
      case 'xrefs': requireFile(app, () => {
        const target = commandLineTarget(app, router.current);
        if (target != null) showXrefs(app, target);
        else toast(text('対象のアドレスが見つかりません。', 'No target address selected.'));
      }); return true;
      default: return false;
    }
  };

  const showNoResultsNextActions = (query) => {
    const q = String(query || '').trim();
    const sheet = new Sheet(text('見つかりませんでした', 'No matches found'));
    sheet.body.append(
      el('div', 'hint', text(
        `「${q}」に一致する関数・文字列・シンボルが見つかりませんでした。代わりに次の方法を選べます：`,
        `No functions, strings, or symbols matched "${q}". You can try one of these next steps:`,
      )),
      button(text('自動解析で探す', 'Auto-investigate'), 'chip', () => {
        sheet.close();
        rememberQuery(q, app);
        runInvestigation(app, q);
      }),
      button(text('AI に聞く', 'Ask AI'), 'chip', () => {
        sheet.close();
        const assistant = getAssistant?.();
        if (assistant) assistant.ask(q);
        else router.navigate('/investigate?q=' + encodeURIComponent(q));
      }),
      button(text('文字列一覧を開く', 'Open Strings Explorer'), 'chip', () => {
        sheet.close();
        router.navigate('/explorer/strings?q=' + encodeURIComponent(q));
      }),
      button(text('関数一覧を開く', 'Open Functions Explorer'), 'chip', () => {
        sheet.close();
        router.navigate('/explorer/functions?q=' + encodeURIComponent(q));
      }),
    );
  };

  const dispatchCtx = {
    app,
    router,
    ja,
    runCommand,
    toast,
    getAssistant,
    rememberQuery,
    showGoalCandidates: (a, goal) => {
      if (typeof a.showCandidates === 'function') a.showCandidates(goal);
      else showCandidates(a, goal);
    },
    runInvestigation,
    openAddressTarget,
    openDataTarget: (a, r, addr, opts) => { void openDataOrXrefTarget(a, r, addr, opts); },
    openCodeSearch: (a, kind, query) => requireFile(a, () => showSearchPanel(a, { kind, query, autorun: true })),
    showNoResultsNextActions,
  };

  // After a jump or search has gone somewhere, empty the field. The old word
  // used to stay in the box on every later screen, which read as if that
  // screen were filtered by it. Errors keep the text so it can be corrected.
  const KEEP_TEXT_KINDS = new Set(['address-error', 'unknown-command']);
  const clearAfterDispatch = (item, ok) => {
    if (!ok || !item || KEEP_TEXT_KINDS.has(item.kind)) return;
    input.value = '';
    refreshHint();
  };
  const openDropdownItem = (item, { toCode = false } = {}) => {
    if (!item || app.store?.get?.('fileLoading')) return;
    hideResults();
    input.blur();
    clearAfterDispatch(item, dispatchOmniboxItem(item, { ...dispatchCtx, toCode }));
  };

  const renderDropdown = (items, { autoSelectFirst = false, query = '' } = {}) => {
    // `>` alone is the whole list of actions; it scrolls.
    dropdownItems = items.length && items.every((item) => item.kind === 'command') ? items.slice() : items.slice(0, 10);
    dropdownQuery = query;
    activeIndex = -1;
    // Measure where the list goes only when it opens (and on resize/scroll,
    // see onViewportOmniboxSync), before any DOM write, so a refresh while it
    // is open does not force a layout right after rebuilding the rows.
    const opening = results.hidden;
    if (opening && dropdownItems.length) syncOmniboxTop();
    clearResultsStale();
    results.replaceChildren();
    if (!dropdownItems.length) {
      results.hidden = true;
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      return;
    }
    dropdownItems.forEach((item, idx) => {
      const li = h('li', 'ui-command-result');
      if (item.kind === 'search-code' && item.mode === 'num') li.classList.add('is-number-search');
      li.id = `ui-cmd-opt-${idx}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', 'false');
      const left = h('span', 'ui-command-result-main');
      if (item.kind === 'command') {
        const glyph = uiIcon(COMMANDS.find((command) => command.id === item.command)?.icon || 'tree');
        if (glyph) left.append(glyph);
      } else if (item.badge) left.append(h('span', 'ui-command-result-badge', item.badge));
      const symbol = ['function', 'external', 'data'].includes(item.kind);
      const title = h('span', 'ui-command-result-title' + (symbol ? ' mono' : ''), symbol ? prettyName(item.title) : item.title);
      if (symbol) {
        title.title = item.title;
        addNameBreaks(title);
      }
      left.append(title);
      if (item.note) left.append(h('span', 'ui-command-result-note', item.note));
      const rightText = (
        item.kind === 'command'
        || item.kind === 'unknown-command'
        || item.kind === 'investigate'
        || item.kind === 'ai-ask'
        || item.kind === 'search-strings'
        || item.kind === 'search-code'
        || item.kind === 'search-all'
        || item.kind === 'no-results-next'
      )
        ? String(item.subtitle || '')
        : (item.addr != null ? addressText(item.addr) : '');
      const right = h('span', 'ui-command-result-addr mono', item.kind === 'command' ? item.shortcut || '' : rightText);
      li.append(left, right);
      li.addEventListener('mousedown', (event) => { event.preventDefault(); });
      li.addEventListener('click', (event) => {
        // A row of the previous query (the box has changed since) would open
        // something the box no longer asks for: bring up the current list.
        if (resultsAreStale()) {
          clearTimeout(dropdownTimer);
          void refreshDropdown();
          return;
        }
        openDropdownItem(item, { toCode: event.shiftKey || item.kind === 'address' });
      });
      results.append(li);
    });
    results.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    if (!results.hidden && autoSelectFirst && dropdownItems.length > 0) setActiveIndex(0, { reveal: resultsScrolled });
  };

  const recentNavEntries = () => {
    const navObj = app.navigation;
    const raw = typeof navObj?.entries === 'function' ? navObj.entries() : navObj?.entries;
    return Array.isArray(raw) ? raw : [];
  };

  const hasVirtualTree = () => {
    try { return Boolean(app.v6Workbench?.getVirtualTree?.()); } catch { return false; }
  };

  const candidateDeps = (signal = null) => ({
    parseAddressInput,
    resolveUniqueExactSymbol,
    isFunctionStart,
    isExternalSymbolAddr,
    symbolAddress,
    bookmarkListOf,
    bookmarkLabel,
    functionName,
    matchingFunctionItems,
    externalItems,
    dataItems,
    // The string scan is cached on app.stringIndex (see App#ensureStrings).
    // Reading only store('strings') / app.strings meant the omnibox never saw
    // any string. Wait for the first, size-bounded scan (shared with a scan
    // already running) so the first query can match too. A partial index is
    // not scanned further here, because that could hold back the function
    // hits of a large file; it is flagged instead, and "Search all" then
    // opens the Strings list, which keeps scanning.
    queryStrings: async (a, q, opts) => {
      let rows = a?.stringIndex || a?.store?.get?.('strings') || a?.strings || null;
      if (!(Array.isArray(rows) && rows.length) && typeof a?.ensureStrings === 'function') {
        rows = await a.ensureStrings();
        if (opts?.signal?.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          throw err;
        }
      }
      if (!Array.isArray(rows)) return [];
      // An empty first scan can still be partial (e.g. the scanned part was
      // zero-filled); keep that flag so a miss is not treated as final.
      const hits = rows.length ? await explorerIndex.queryStrings(rows, q, opts) : [];
      if (rows.complete === false) {
        Object.defineProperty(hits, 'incomplete', { value:true, enumerable:false, configurable:true });
      }
      return hits;
    },
    engineEntry: cocosSearchEntry,
    recentNavEntries,
    hasVirtualTree,
    ja,
    signal,
  });

  const refreshDropdown = async () => {
    if (app.store?.get?.('fileLoading')) { hideResults(); return; }
    const serial = ++dropdownSerial;
    dropdownController?.abort?.('dropdown-superseded');
    dropdownController = null;
    // Focus left the box (iPad keyboard Done, a programmatic blur): the
    // previous query's rows must not stay on screen as if they were live.
    if (document.activeElement !== input) { if (resultsAreStale()) hideResults(); return; }
    const raw = input.value.trim();
    const syncRes = buildOmniboxCandidatesSync(app, input.value, candidateDeps());
    if (syncRes.syncHandled) {
      renderDropdown(syncRes.items, { autoSelectFirst: syncRes.autoSelectFirst, query: raw });
      return;
    }
    const controller = new AbortController();
    dropdownController = controller;
    try {
      const res = await buildOmniboxCandidates(app, input.value, candidateDeps(controller.signal));
      if (serial !== dropdownSerial || controller.signal.aborted) return;
      if (document.activeElement !== input) { if (resultsAreStale()) hideResults(); return; }
      renderDropdown(res.items, { autoSelectFirst: res.autoSelectFirst, query: raw });
    } catch (error) {
      if (error?.name === 'AbortError') return;
      // Do not leave the previous query's (stale) results up.
      if (serial === dropdownSerial && resultsAreStale()) hideResults();
    }
  };

  const scheduleDropdown = () => {
    clearTimeout(dropdownTimer);
    if (!input.value.trim()) { void refreshDropdown(); return; }
    dropdownTimer = setTimeout(() => { void refreshDropdown(); }, 80);
  };

  const refreshHint = () => {
    const intent = classifyOmnibox(input.value);
    const numeric = decimalSearchIsDefault(app, input.value.trim(), parseAddressInput);
    const kind = numeric ? 'numeric-search' : intent.kind;
    hint.textContent = numeric ? text('数値検索', 'Number search') : kind === 'empty' ? '' : intentLabel(kind, ja());
    go.textContent = goLabel(kind);
    form.dataset.intent = kind;
  };
  // REG-OMNIBOX-DISMISS (tests/ui/issue-bainary-L3-omnibox.test.mjs): Escape
  // during IME composition was ignored, and the emptied field then opened the
  // recent places. The list stays closed until that key press is over.
  let escaping = false;
  input.addEventListener('keyup', () => { escaping = false; });
  input.addEventListener('compositionstart', () => { escaping = false; });
  input.addEventListener('input', () => {
    dropdownSerial++;
    dropdownController?.abort?.('dropdown-superseded');
    dropdownController = null;
    if (escaping) { hideResults(); refreshHint(); return; }
    // Keep the previous results on screen (marked stale) until the debounced
    // refresh replaces them: clearing them on every keystroke made the list
    // blink and re-laid it out twice per key. A stale list is not actionable
    // from the keyboard (dropdownQuery no longer matches, see keydown/submit).
    if (!results.hidden && dropdownItems.length) markResultsStale();
    else {
      dropdownItems = [];
      dropdownQuery = '';
      activeIndex = -1;
    }
    refreshHint();
    scheduleDropdown();
  });
  // REG-10194-LIVE-SEARCH: a query typed while the binary opens can
  // initially match just strings. Refresh when the method names arrive.
  const unsubscribeSearch = app.store?.subscribe?.((_state, patch) => {
    // REG-OMNIBOX-LOADING / SWITCH (issue-bainary-L3-omnibox.test.mjs):
    // the old string scan can finish while backend.open is pending.
    if (patch && (patch.fileLoading === true || 'file' in patch)) {
      cancelPendingSubmit();
      hideResults();
      if (!('file' in patch)) return; // keep the query if opening fails
      input.value = '';
      refreshHint();
      return;
    }
    if (document.activeElement !== input || !input.value.trim() || results.hidden || activeIndex > 0) return;
    if (patch && ('symbolsGen' in patch || 'symbolsReady' in patch)) scheduleDropdown();
  });
  // Coming back to the window restores the focus, not the wish for the list.
  let leftWindow = false;
  input.addEventListener('focus', () => {
    escaping = false;
    if (leftWindow) { leftWindow = false; return; }
    scheduleDropdown();
  });
  input.addEventListener('click', () => { if (results.hidden) scheduleDropdown(); });
  // Keep the selected row until submit, just as option clicks keep focus.
  // Any other blur (including iPad Done) must clear even a fresh list.
  go.addEventListener('mousedown', (event) => { event.preventDefault(); });
  input.addEventListener('blur', hideResults);
  input.addEventListener('blur', () => { leftWindow = document.hasFocus?.() === false; });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) {
      // The key also cancels the composition: leave that to the browser.
      if (event.key === 'Escape' || event.code === 'Escape') { hideResults(); escaping = true; }
      return;
    }
    escaping = false;
    if (event.key === 'Escape') {
      const editing = !results.hidden && input.value.trim();
      if (!results.hidden) { event.preventDefault(); hideResults(); }
      // On a phone the focused field covers the title. With nothing typed
      // there is nothing to go on editing, so one press gives it back.
      if (!editing) input.blur();
      return;
    }
    if (event.key === 'Tab') {
      if (!results.hidden) hideResults();
      return;
    }
    if (results.hidden || !dropdownItems.length || resultsAreStale()) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(activeIndex < 0 ? 0 : activeIndex + 1); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(activeIndex < 0 ? dropdownItems.length - 1 : activeIndex - 1); return; }
    if (event.key === 'Enter' && activeIndex >= 0 && dropdownItems[activeIndex]) {
      event.preventDefault();
      const chosen = dropdownItems[activeIndex];
      openDropdownItem(chosen, { toCode: event.shiftKey || chosen.kind === 'address' });
    }
  });
  const onDocPointerDown = (event) => {
    if (form.contains(event.target)) return;
    hideResults();
    // iOS keeps the focus in a field when plain text is tapped, and with it
    // the field over the title.
    if (document.activeElement === input) input.blur();
  };
  // Capture: a surface that stops the event is outside all the same.
  document.addEventListener('pointerdown', onDocPointerDown, true);

  let submitSerial = 0;
  let submitController = null;
  const cancelPendingSubmit = () => {
    submitSerial++;
    submitController?.abort?.('submit-superseded');
    submitController = null;
  };
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    cancelPendingSubmit();
    if (app.store?.get?.('fileLoading')) { hideResults(); return; }
    const mySerial = submitSerial;
    const rawValue = input.value;
    const rawTrimmed = rawValue.trim();
    // The 検索 button on an empty box: put the cursor there (the box then
    // lists bookmarks and recent places) instead of doing nothing.
    if (!rawTrimmed) { hideResults(); input.focus(); return; }
    const activeItem = !results.hidden && dropdownQuery === rawTrimmed && dropdownItems.length
      ? dropdownItems[activeIndex >= 0 ? activeIndex : 0]
      : null;
    hideResults();
    input.blur();
    if (activeItem) {
      clearAfterDispatch(activeItem, dispatchOmniboxItem(activeItem, { ...dispatchCtx, toCode: activeItem.kind === 'address' }));
      return;
    }
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    submitController = controller;
    let res;
    try {
      res = await buildOmniboxCandidates(app, rawValue, candidateDeps(controller?.signal));
    } catch (error) {
      if (controller?.signal.aborted) return;
      throw error;
    }
    if (mySerial !== submitSerial || controller?.signal?.aborted) return;
    submitController = null;
    const top = res?.items?.[0];
    if (!top) return;
    clearAfterDispatch(top, dispatchOmniboxItem(top, { ...dispatchCtx, toCode: top.kind === 'address' }));
  });
  host.append(form);
  actions.register('command.focus', () => { input.focus(); input.select(); });
  actions.register('command.run', (id) => runCommand({ kind: 'command', command: id, value: id }));
  const refreshLanguage = () => {
    setPlaceholder();
    input.setAttribute('aria-label', text('検索と移動', 'Search and navigate'));
    results.setAttribute('aria-label', text('クイックジャンプ候補', 'Instant jump results'));
    refreshHint(); // also sets the button label for the current input
    if (!results.hidden) void refreshDropdown();
  };
  const destroy = () => {
    cancelPendingSubmit();
    unsubscribeSearch?.();
    hideResults();
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    window.removeEventListener('resize', onViewportOmniboxSync);
    window.removeEventListener('scroll', onViewportOmniboxSync);
    window.removeEventListener('orientationchange', onViewportOmniboxSync);
    viewport?.removeEventListener?.('resize', onViewportOmniboxSync);
    viewport?.removeEventListener?.('scroll', onViewportOmniboxSync);
    narrow?.removeEventListener?.('change', setPlaceholder);
    form.remove();
  };
  // REG-OMNIBOX-DISMISS: Back or a link to Code left the list over the new
  // screen (Code takes no focus), and an Enter still being resolved could
  // move the reader away from the screen they had chosen meanwhile.
  const dismiss = () => {
    cancelPendingSubmit();
    hideResults();
    if (document.activeElement === input) input.blur();
  };
  return { input, refreshLanguage, dismiss, destroy };
}

/**
 * @param {any} app
 * @param {{ beforeStart?: (installed: { router: any, actions: any }) => void }} [options]
 *   beforeStart lets route overrides (product-hardened.js,
 *   product-evidence-hardened.js) wrap router.onRoute before the first route
 *   renders, so a deep link or a restored tab is drawn once instead of being
 *   drawn by the base renderer and then thrown away and drawn again.
 */
export function installProductUI(app, { beforeStart } = {}) {
  if (!app || uiRoot()?.classList.contains('product-ui-ready')) return null;
  const appRoot = document.getElementById('app');
  if (!appRoot) return null;
  const actions = createActionRegistry();
  app._pseudocodeCache = new LRU(200);
  app._livePropagationEpoch = 0;
  app._livePropagationActive = true;
  const livePropagation = createLivePropagationController({
    getCallers: (va, limit) => getCallersForApp(app, va, limit),
    invalidateDecompileCache: (va) => {
      invalidateAnalysisCacheAt(va);
      app._pseudocodeCache?.delete?.('0x' + va.toString(16));
    },
    clearAllCaches: () => {
      clearAnalysisCache();
      app._pseudocodeCache?.clear?.();
    },
    invalidateScoped: () => {
      try { invalidateScopedAnalysis(app, null); } catch { recordFallback('product-base:catch_L5662'); }
    },
    onFlushed: (epoch) => {
      app._livePropagationEpoch = epoch;
    },
    dispatchEvent: (ev) => {
      document.dispatchEvent(ev);
    },
  });
  app._livePropagation = livePropagation;
  const onAppSymbolRenamed = (e) => livePropagation.notifySymbolRenamed(e?.detail || {});
  const onAppTypeChanged = (e) => livePropagation.notifyTypeChanged(e?.detail || {});
  const onAppSessionRestored = () => livePropagation.notifySessionRestored();
  document.addEventListener('hex:symbol-renamed', onAppSymbolRenamed);
  document.addEventListener('hex:type-changed', onAppTypeChanged);
  document.addEventListener('hex:session-restored', onAppSessionRestored);

  let unsubAppNotes = null;
  const onAppNotesChange = (ev) => {
    if (!ev) return;
    const rawVal = ev.value !== undefined ? ev.value : ev.detail?.value;
    if (ev.kind === 'name') {
      const va = parseNoteEventAddr(ev);
      if (va == null) return;
      const nextName = rawVal ?? null;
      const curName = app.symbols?.nameAt?.(va) ?? null;
      if (nextName !== curName) {
        try { app.symbols?.rename?.(va, nextName); } catch { recordFallback('product-base:catch_L5689'); }
        try { app.viewer?.setSymbols?.(app.symbols); } catch { recordFallback('product-base:catch_L5690'); }
      }
      livePropagation.notifySymbolRenamed({ addr: va, newName: nextName });
      return;
    }
    if (ev.kind === 'type') {
      const va = parseNoteEventAddr(ev);
      if (va == null) return;
      livePropagation.notifyTypeChanged({ addr: va, action: 'commit', afterType: rawVal ?? null });
      return;
    }
    if (ev.remote || ev.kind === 'remote-sync') {
      livePropagation.notifyBulk('bulk');
    }
  };
  const bindAppNotesSub = () => {
    if (typeof unsubAppNotes === 'function') { unsubAppNotes(); unsubAppNotes = null; }
    unsubAppNotes = app.notes?.subscribe?.(onAppNotesChange) || null;
  };
  bindAppNotesSub();
  const onAppNotesAttached = () => bindAppNotesSub();
  document.addEventListener('hex:notes-attached', onAppNotesAttached);

  const routeHost = h('main', 'ui-route-host');
  routeHost.id = 'ui-route-host'; routeHost.tabIndex = -1;
  const chrome = h('div', 'ui-product-chrome');
  const nav = h('nav', 'ui-bottom-nav');
  nav.setAttribute('aria-label', text('主要ナビゲーション', 'Primary navigation'));
  const titlebar = appRoot.querySelector('.titlebar');
  titlebar?.after(chrome);
  const addrbar = appRoot.querySelector('.addrbar');
  if (addrbar) appRoot.insertBefore(routeHost, addrbar); else appRoot.append(routeHost);
  let listedFunction = null;
  const shownFunction = () => {
    const shown = routeFunctionAddress(router.current);
    return shown != null ? safeBigInt(shown) : listedFunction;
  };
  // Reading goes on in the same view: the listing stays the listing, a tab stays that tab.
  const openListedFunction = (address) => {
    const current = router.current;
    router.navigate(current?.route?.id === 'function'
      ? functionTabPath(address, current.params?.tab || 'overview')
      : '/code/' + address.toString());
  };
  const functionSidebar = createFunctionSidebar({
    app, text,
    query: async (q, { signal, limit, showLibraries }) => {
      // REG-FILTER-LIBRARY-MATCHES: classify the matching addresses only.
      // Restored tables must first recover missing Objective-C owner data.
      if (q && !app.symbols?.restoredWithoutObjcOwners) {
        return matchingFunctionItems(app, q, { signal, limit,
          excludeMatch: showLibraries ? null : addr => isFoldable(libraryInfoAt(app, addr)),
        });
      }
      let library = null;
      try { library = await libraryIndexFor(app, { signal }); } catch (err) { if (err?.name === 'AbortError') throw err; library = null; }
      return matchingFunctionItems(app, q, { signal, limit, ...libraryQueryFilter(q, showLibraries ? null : library?.folded) });
    },
    labelOf: (item) => prettyName(item.name) || item.name,
    currentFunction: shownFunction,
    open: openListedFunction,
    isBusy: () => app.store?.get?.('symbolsReady') === false || app.store?.get?.('fileLoading') === true || Boolean(app.functionsBusy),
    mount: (root) => {
      const section = appRoot.querySelector('.nt-source-functions'); // js/ui/source-list.js
      if (section) section.append(root); else routeHost.before(root);
    },
  });
  const fileMap = createFileMap({
    starts: () => app.symbols?.funcs || null,
    region: () => app.codeRegion?.() || null,
    nameAt: (address) => { try { return app.symbols?.nameAt?.(address) || null; } catch { return null; } },
    currentFunction: shownFunction,
    bookmarks: () => bookmarkListOf(app).map((mark) => safeBigInt(mark?.addr)).filter((address) => address != null),
    open: openListedFunction,
  });
  chrome.after(fileMap.root);
  const syncFunctionSidebar = () => {
    const id = router?.current?.route?.id;
    const visible = !!app.store?.get?.('fileInfo') && (id === 'code' || id === 'function');
    // On a phone the list slides in with the navigation, from any screen.
    // It stays until the drawer has slid out again.
    const drawer = document.getElementById('app')?.classList;
    const slidIn = drawer?.contains('nt-side-open') === true || drawer?.contains('nt-side-closing') === true;
    functionSidebar.setVisible(visible || (slidIn && !!app.store?.get?.('fileInfo')), slidIn);
    fileMap.setVisible(visible);
    fileMap.markCurrent();
  };
  const onFunctionsChanged = () => { functionSidebar.invalidate(); fileMap.invalidate(); };
  document.addEventListener('hex:symbol-renamed', onFunctionsChanged);
  // The inferred names come with this event, after the list was drawn.
  const onInferredNames = () => functionSidebar.invalidate();
  document.addEventListener('hex:wasm-analysis-updated', onInferredNames);
  document.addEventListener('hex:source-list', syncFunctionSidebar);
  document.addEventListener('hex:notes-attached', onFunctionsChanged);
  const unsubMapBookmarks = app.bookmarks?.subscribe?.(() => fileMap.invalidate()) || null;
  const unsubFunctionSidebar = app.store?.subscribe?.((_state, patch) => {
    if (!patch) return;
    if ('backendGeneration' in patch) fileMap.resetFile();
    if ('fileInfo' in patch) syncFunctionSidebar();
    if ('symbolsGen' in patch || 'symbolsReady' in patch || 'fileLoading' in patch) onFunctionsChanged();
  });
  /*
   * The destinations live in the chrome row, not in a rail down the left edge.
   * On a wide screen they are compact tabs beside the omnibox, which returns
   * 76px of width to the disassembly; below 900px the same element is pinned
   * to the bottom of the viewport where a thumb can reach it. `position:
   * fixed` still resolves against the viewport here because the chrome uses a
   * plain background — a backdrop-filter on the parent would have trapped it.
   */
  const navCanBack = () => !!(app.navigation?.canBack ?? app.navigation?.snapshot?.()?.canBack);
  const navCanForward = () => !!(app.navigation?.canForward ?? app.navigation?.snapshot?.()?.canForward);
  const canGoBack = () => router.canBack() || (router.current?.route?.id === 'code' && navCanBack());
  const canGoForward = () => router.canForward() || (router.current?.route?.id === 'code' && navCanForward());
  const goBack = () => {
    if (router.canBack()) return router.back();
    if (router.current?.route?.id === 'code' && navCanBack()) {
      const ok = !!app.navigation?.back?.();
      syncNavButtons();
      return ok;
    }
    return false;
  };
  const goForward = () => {
    if (router.canForward()) return router.forward();
    if (router.current?.route?.id === 'code' && navCanForward()) {
      const ok = !!app.navigation?.forward?.();
      syncNavButtons();
      return ok;
    }
    return false;
  };
  const openHistoryMenu = (event, direction) => {
    const raw = router.historyEntries?.();
    const entries = Array.isArray(raw)
      ? raw
      : (direction < 0 ? raw?.back : raw?.forward);
    if (!Array.isArray(entries) || !entries.length) return;
    event.preventDefault();
    const curDepth = Number.isSafeInteger(router.depth) ? router.depth : 0;
    const normalized = entries.map((e) => {
      const delta = Number.isSafeInteger(e?.delta)
        ? e.delta
        : (Number.isSafeInteger(e?.depth) ? e.depth - curDepth : 0);
      return { delta, label: e?.label || e?.path || String(delta) };
    }).filter((e) => (direction < 0 ? e.delta < 0 : e.delta > 0));
    if (!normalized.length) return;
    normalized.sort((a, b) => (direction < 0 ? b.delta - a.delta : a.delta - b.delta));
    const r = event.currentTarget.getBoundingClientRect();
    menu(normalized.slice(0, 15).map((e) => ({
      label: e.label, literalLabel: true,
      action: () => { router.capture?.(); history.go(e.delta); },
    })), r.left + r.width / 2, r.bottom + 4);
    return true;
  };

  const historyMenuAc = typeof AbortController === 'function' ? new AbortController() : null;
  const bindHistoryMenuTriggers = (btn, direction) => {
    const LONG_PRESS_MS = 500;
    const MOVE_TOLERANCE = 10;
    let timer = 0;
    let pointerId = null;
    let pointerType = '';
    let startX = 0;
    let startY = 0;
    let longFired = false;
    let pendingNativeContext = null;
    let swallowNextClick = false;
    const clear = () => {
      if (timer) { clearTimeout(timer); timer = 0; }
      pointerId = null;
    };
    const clearGestureTail = () => {
      clear();
      pendingNativeContext = null;
      swallowNextClick = false;
      longFired = false;
    };
    const comesFrom = (event, gesture) => {
      if (!gesture || event.pointerId === -1) return false; // keyboard context menu
      if (event.pointerType && Number.isInteger(event.pointerId)) {
        return event.pointerId === gesture.id && event.pointerType === gesture.type;
      }
      // Compatibility MouseEvents can carry explicit touch provenance even
      // when they do not expose a pointer identity. Otherwise don't guess.
      return gesture.type === 'touch' && event.sourceCapabilities?.firesTouchEvents === true;
    };
    const docDownOpts = historyMenuAc ? { capture: true, passive: true, signal: historyMenuAc.signal } : { capture: true, passive: true };
    const docClickOpts = historyMenuAc ? { capture: true, signal: historyMenuAc.signal } : { capture: true };
    document.addEventListener('pointerdown', clearGestureTail, docDownOpts);
    document.addEventListener('keydown', clearGestureTail, docDownOpts);
    document.addEventListener('click', (e) => {
      if (!swallowNextClick) return;
      swallowNextClick = false;
      longFired = false;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation?.();
    }, docClickOpts);
    btn.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.isPrimary === false) return;
      clear();
      pointerId = e.pointerId;
      pointerType = e.pointerType;
      startX = e.clientX;
      startY = e.clientY;
      longFired = false;
      timer = setTimeout(() => { // clock-ok: long-press gesture timer for the history menu (UI input only)
        timer = 0;
        if (!btn.isConnected || historyMenuAc?.signal.aborted) return;
        if (openHistoryMenu({ preventDefault: () => {}, currentTarget: btn }, direction)) {
          longFired = true;
          swallowNextClick = true;
          pendingNativeContext = { id: pointerId, type: pointerType };
        }
      }, LONG_PRESS_MS);
    }, { passive: true });
    btn.addEventListener('pointermove', (e) => {
      if (pointerId !== e.pointerId || !timer) return;
      if (Math.abs(e.clientX - startX) >= MOVE_TOLERANCE || Math.abs(e.clientY - startY) >= MOVE_TOLERANCE) {
        clear();
      }
    }, { passive: true });
    btn.addEventListener('pointerup', (e) => {
      if (e.pointerId === pointerId) clear();
    }, { passive: true });
    btn.addEventListener('pointercancel', (e) => {
      if (e.pointerId === pointerId) clearGestureTail();
    }, { passive: true });
    btn.addEventListener('click', (e) => {
      if (!longFired) return;
      longFired = false;
      e.preventDefault();
      e.stopImmediatePropagation?.();
    }, true);
    btn.addEventListener('contextmenu', (e) => {
      const paired = comesFrom(e, pendingNativeContext);
      pendingNativeContext = null;
      if (paired) {
        e.preventDefault();
        return;
      }
      const nativeFirst = timer && comesFrom(e, { id: pointerId, type: pointerType });
      if (nativeFirst) clear();
      if (openHistoryMenu(e, direction) && nativeFirst) {
        longFired = true;
        swallowNextClick = true;
      }
    });
  };

  const backBtn = uiButton('←', {
    icon: 'back', iconOnly: true,
    cls: 'ui-chrome-back',
    ariaLabel: text('前の画面へ戻る', 'Go back'),
    onClick: () => goBack(),
  });
  backBtn.title = text('前の画面へ戻る（Alt+← / ⌘[）', 'Go back (Alt+Left / Cmd+[)');
  backBtn.hidden = true;
  bindHistoryMenuTriggers(backBtn, -1);
  const forwardBtn = uiButton('→', {
    icon: 'forward', iconOnly: true,
    cls: 'ui-chrome-forward',
    ariaLabel: text('次の画面へ進む', 'Go forward'),
    onClick: () => goForward(),
  });
  forwardBtn.title = text('次の画面へ進む（Alt+→）', 'Go forward (Alt+Right)');
  forwardBtn.disabled = true;
  bindHistoryMenuTriggers(forwardBtn, 1);
  const undoBtn = uiButton('↶', {
    icon: 'undo', iconOnly: true,
    cls: 'ui-chrome-undo',
    ariaLabel: text('元に戻す（Ctrl+Z）', 'Undo (Ctrl+Z)'),
    onClick: () => actions.run('edit.undo'),
  });
  undoBtn.title = text('元に戻す（Ctrl+Z）', 'Undo (Ctrl+Z)');
  undoBtn.setAttribute('data-action', 'undo');
  const redoBtn = uiButton('↷', {
    icon: 'redo', iconOnly: true,
    cls: 'ui-chrome-redo',
    ariaLabel: text('やり直す（Ctrl+Y）', 'Redo (Ctrl+Y)'),
    onClick: () => actions.run('edit.redo'),
  });
  redoBtn.title = text('やり直す（Ctrl+Y）', 'Redo (Ctrl+Y)');
  redoBtn.setAttribute('data-action', 'redo');
  const syncUndoRedoButtons = () => {
    const canUndo = typeof app?.canUndoEdit === 'function'
      ? app.canUndoEdit()
      : Boolean(app?.v6?.typeTx?.canUndo?.() || app?._undoStack?.length > 0);
    const canRedo = typeof app?.canRedoEdit === 'function'
      ? app.canRedoEdit()
      : Boolean(app?.v6?.typeTx?.canRedo?.() || app?._redoStack?.length > 0);
    undoBtn.disabled = !canUndo;
    redoBtn.disabled = !canRedo;
  };
  actions.register('edit.undo', () => {
    if (typeof app.undoEdit === 'function') app.undoEdit();
    else if (shouldUseTypeUndo(app)) app.v6?.undoTypeEdit?.call(app.v6);
    syncUndoRedoButtons();
  });
  actions.register('edit.redo', () => {
    if (typeof app.redoEdit === 'function') app.redoEdit();
    else if (shouldUseTypeRedo(app)) app.v6?.redoTypeEdit?.call(app.v6);
    syncUndoRedoButtons();
  });
  syncUndoRedoButtons();
  const onUndoStateChanged = () => syncUndoRedoButtons();
  document.addEventListener('hex:undo-state-changed', onUndoStateChanged);
  document.addEventListener('hex:var-renamed', onUndoStateChanged);
  chrome.append(backBtn, forwardBtn, undoBtn, redoBtn, nav);

  const syncNavButtons = () => {
    backBtn.hidden = !canGoBack();
    forwardBtn.disabled = !canGoForward();
    const backDest = router.backLabel?.() || '';
    const fwdDest = router.forwardLabel?.() || '';
    backBtn.title = backDest
      ? text(`戻る: ${backDest}（Alt+← / ⌘[）`, `Back: ${backDest} (Alt+Left / Cmd+[)`)
      : text('前の画面へ戻る（Alt+← / ⌘[）', 'Go back (Alt+Left / Cmd+[)');
    forwardBtn.title = fwdDest
      ? text(`進む: ${fwdDest}（Alt+→）`, `Forward: ${fwdDest} (Alt+Right)`)
      : text('次の画面へ進む（Alt+→）', 'Go forward (Alt+Right)');
  };

  const DELTA_STRIP_AUTO_DISMISS_MS = 6000;
  const deltaStrip = h('div', 'ui-delta-strip');
  deltaStrip.setAttribute('role', 'status');
  deltaStrip.setAttribute('aria-live', 'polite');
  deltaStrip.hidden = true;
  const deltaText = h('span', 'ui-delta-strip-text');
  const deltaActions = h('div', 'ui-delta-strip-actions');
  let deltaDismissed = false;
  let deltaDismissTimer = 0;
  let deltaStripHovered = false;
  let deltaStripFocused = false;
  let lastDeltaToken = null;
  let appliedDeltaRouteToken = null;
  const clearDeltaDismissTimer = () => {
    if (deltaDismissTimer) {
      clearTimeout(deltaDismissTimer);
      deltaDismissTimer = 0;
    }
  };
  const dismissDeltaStrip = () => {
    clearDeltaDismissTimer();
    deltaDismissed = true;
    deltaStrip.hidden = true;
  };
  const scheduleDeltaAutoDismiss = () => {
    // Refreshing the same restore token must not restart its display window.
    if (deltaDismissTimer || deltaDismissed || deltaStrip.hidden || deltaStripHovered || deltaStripFocused) return;
    deltaDismissTimer = setTimeout(() => { // clock-ok: auto-dismisses non-blocking session restore toast (UI only)
      deltaDismissTimer = 0;
      dismissDeltaStrip();
    }, DELTA_STRIP_AUTO_DISMISS_MS);
    deltaDismissTimer?.unref?.();
  };
  deltaStrip.addEventListener('pointerenter', () => { deltaStripHovered = true; clearDeltaDismissTimer(); });
  deltaStrip.addEventListener('pointerleave', () => { deltaStripHovered = false; scheduleDeltaAutoDismiss(); });
  deltaStrip.addEventListener('focusin', () => { deltaStripFocused = true; clearDeltaDismissTimer(); });
  deltaStrip.addEventListener('focusout', () => { deltaStripFocused = false; scheduleDeltaAutoDismiss(); });
  const deltaExportBtn = uiButton(text('書き出す', 'Export'), { cls: 'ui-secondary-action ui-delta-btn', onClick: () => requireFile(app, () => exportDeltaFromProduct(app)) });
  const deltaImportBtn = uiButton(text('読み込む', 'Import'), { cls: 'ui-secondary-action ui-delta-btn', onClick: () => requireFile(app, () => importDeltaFromProduct(app, router)) });
  const deltaResetBtn = uiButton(text('リセット', 'Reset'), { cls: 'ui-secondary-action ui-delta-btn', onClick: async () => { const ok = await resetDeltaFromProduct(app); if (ok) dismissDeltaStrip(); } });
  const deltaDismissBtn = uiButton('×', { icon: 'close', iconOnly: true, cls: 'ui-icon-action ui-delta-dismiss', ariaLabel: text('閉じる', 'Dismiss'), onClick: () => dismissDeltaStrip() });
  deltaActions.append(deltaExportBtn, deltaImportBtn, deltaResetBtn, deltaDismissBtn);
  deltaStrip.append(deltaText, deltaActions);
  chrome.after(deltaStrip);
  const landingHost = h('div', 'ui-quickstart-host');
  landingHost.hidden = true;
  deltaStrip.after(landingHost);
  let landingDismissed = false;
  let userNavigatedSinceFileOpen = false;
  let lastFocusBeforeOverlay = null;
  const overlaysRoot = () => document.getElementById('overlays');
  const hasActiveModalOverlay = () => Boolean(
    overlaysRoot()?.querySelector?.('.sheet:not(.parked), .dialog')
    || document.querySelector?.('.dialog, .hex-modal:not([data-open="false"])'),
  );
  const isFocusableVisible = (node) => Boolean(
    node
    && node.isConnected !== false
    && !node.disabled
    && !node.hidden
    && typeof node.focus === 'function'
    && !node.closest?.('[hidden], [inert], .parked'),
  );
  const restoreFocusIfMissing = (preferred = null) => {
    const active = document.activeElement;
    const overlaysEl = overlaysRoot();
    const insideOverlay = Boolean(active && overlaysEl && typeof overlaysEl.contains === 'function' && overlaysEl.contains(active));
    const missing = !active || active === document.body || active === document.documentElement || active.isConnected === false || insideOverlay;
    if (!missing) return;
    const hasFile = !!app.store?.get?.('fileInfo');
    const candidates = [
      preferred,
      lastFocusBeforeOverlay,
      ...(hasFile
        ? [
            !landingHost.hidden ? landingHost.querySelector?.('.ui-quickstart-dismiss') : null,
            !routeHost.hidden ? routeHost : null,
            document.getElementById('btn-open'),
          ]
        : [
            document.getElementById('empty-sample'),
            document.getElementById('empty-open'),
            document.getElementById('btn-open'),
          ]),
    ];
    for (const candidate of candidates) {
      if (isFocusableVisible(candidate) && !(overlaysEl && typeof overlaysEl.contains === 'function' && overlaysEl.contains(candidate))) {
        try { candidate.focus({ preventScroll: true }); return; } catch { recordFallback('product-base:catch_L5864'); }
      }
    }
  };
  const scheduleFocusRestore = (preferred = null) => {
    const run = () => {
      if (!hasActiveModalOverlay()) restoreFocusIfMissing(preferred);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else queueMicrotask(run);
  };
  const clearLandingHost = () => {
    landingHost.firstElementChild?._cleanupMission?.();
    landingHost.replaceChildren();
  };
  const syncLandingCard = () => {
    /* Code route owns #viewport and screen routes own .ui-route-host, so keep
       .ui-quickstart-host hidden and cleared instead of displacing #viewport. */
    landingHost.hidden = true;
    clearLandingHost();
  };
  let hadModalOverlay = hasActiveModalOverlay();
  const syncModalCoordination = () => {
    const overlaysEl = overlaysRoot();
    if (overlaysEl && typeof overlaysEl.querySelectorAll === 'function') {
      const activeSheets = [...overlaysEl.querySelectorAll('.sheet:not(.parked)')];
      if (activeSheets.length > 1) {
        for (let i = 0; i < activeSheets.length - 1; i++) {
          const older = activeSheets[i];
          older.classList?.add?.('parked');
          older.setAttribute?.('inert', '');
          older.setAttribute?.('aria-hidden', 'true');
        }
      }
    }
    const nowHasModal = hasActiveModalOverlay();
    if (nowHasModal && !hadModalOverlay) {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement
          && !(overlaysEl && typeof overlaysEl.contains === 'function' && overlaysEl.contains(active))) {
        lastFocusBeforeOverlay = active;
      }
      if (!landingHost.hidden) {
        landingHost.hidden = true;
        clearLandingHost();
      }
    } else if (!nowHasModal && hadModalOverlay) {
      syncLandingCard();
      scheduleFocusRestore();
    }
    hadModalOverlay = nowHasModal;
  };
  let overlayObserver = null;
  if (typeof MutationObserver === 'function' && overlaysRoot()) {
    overlayObserver = new MutationObserver(() => syncModalCoordination());
    overlayObserver.observe(overlaysRoot(), { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  }
  const resolveRestoredRoutePath = (rawPath) => {
    const path = String(rawPath || '').trim();
    if (!path || !path.startsWith('/')) return null;
    const fnMatch = /^\/function\/([^/?#]+)(?:\/([^/?#]+))?/.exec(path);
    if (fnMatch) {
      let big;
      try { big = BigInt(fnMatch[1]); } catch { return null; }
      const verified = app.validatedFunctionRange?.(big);
      if (!isFunctionStart(app, big) || (verified && !verified.ok)) {
        return '/code/' + big.toString();
      }
    }
    return path;
  };
  const deltaTokenOf = (info, count) => {
    if (!info || typeof info !== 'object') return null;
    const gen = app.backend?.gen ?? '';
    const key = info.deltaKey ?? info.key ?? info.fingerprint?.sha256 ?? '';
    const stamp = info.updatedAt ?? info.restoredAt ?? '';
    return `${String(gen)}:${String(key)}:${String(stamp)}:${String(count)}`;
  };
  let screenRestore = null;
  const syncDeltaStrip = () => {
    const info = app.lastDeltaRestore ?? app.store?.get?.('deltaRestored') ?? null;
    if (!info) {
      clearDeltaDismissTimer();
      lastDeltaToken = null;
      appliedDeltaRouteToken = null;
      deltaDismissed = false;
      deltaStrip.hidden = true;
      return;
    }
    const count = deltaCountOf(info);
    // REG-DELTA-TOAST-DEDUPE: key dismissal by stable restore token instead of
    // object identity so repeated chrome/store updates never resurrect the toast.
    const token = deltaTokenOf(info, count);
    if (token !== lastDeltaToken) {
      clearDeltaDismissTimer();
      lastDeltaToken = token;
      deltaDismissed = false;
    }
    if (info.restoredRoutePath && !screenRestore?.ownsRoute && token !== appliedDeltaRouteToken && !userNavigatedSinceFileOpen && router?.started) {
      appliedDeltaRouteToken = token;
      const targetPath = resolveRestoredRoutePath(info.restoredRoutePath);
      if (targetPath && router.current?.fullPath !== targetPath) {
        router.navigate(targetPath, { replace: true });
      }
    }
    syncNavButtons();
    if (deltaDismissed) { clearDeltaDismissTimer(); deltaStrip.hidden = true; return; }
    if (count <= 0) { clearDeltaDismissTimer(); deltaStrip.hidden = true; return; }
    deltaText.textContent = text(`変更 ${count} 件を復元`, `Restored ${count} changes`);
    deltaStrip.hidden = false;
    scheduleDeltaAutoDismiss();
  };

  let lastRouteId = null;
  let autoHexForData = false;
  let autoAsmForRoute = false;
  let routingCodeAddress = false;
  const router = new ProductRouter(ROUTES, {
    /*
     * Code first, including before a file exists: the landing state is the
     * workbench with its compact open/sample card, not a question screen that
     * has nothing to answer questions about yet.
     */
    defaultPath: '/code',
    /*
     * Moving to another screen closes what floated over the old one. A sheet
     * opened on Code (an instruction's detail, say) used to stay on top of
     * Explorer or Investigate after Back or a screen change and swallowed
     * every tap there. Same-screen changes (/code → /code/:address, one
     * function tab to another) keep their sheets; sheets opened after the
     * change (the sample guide) are not affected.
     */
    onState: ({ current }) => {
      const id = current?.route?.id || null;
      if (lastRouteId != null && id !== lastRouteId) {
        closeMenu();
        // REG-RESULT-BACK: a result list that Back brought back is kept (js/ui/kept-sheet.js).
        document.dispatchEvent(new CustomEvent('hex:screen-leaving'));
        closeAllSheets();
      }
      lastRouteId = id;
      if (assistant?.isOpen()) assistant.refresh();
      syncNavButtons();
      syncFunctionSidebar();
      document.dispatchEvent(new CustomEvent('hex:route-shown'));
      screenRestore?.save();
      // The saved session names the route too: a new tab has no screen note.
      if (screenRestore) app.scheduleDeltaSave?.();
    },
    onRoute: (route, routeContext = {}) => {
      if (!routeContext.replace && !routeContext.historyNavigation && route.fullPath !== '/code') {
        userNavigatedSinceFileOpen = true;
        if (!deltaStrip.hidden) dismissDeltaStrip();
      }
      appRoot.classList.toggle('ui-code-route', route.route.id === 'code');
      appRoot.classList.toggle('ui-screen-route', route.route.id !== 'code');
      const activeNavId = primaryNavOwner(route.route.id);
      for (const b of nav.querySelectorAll('[data-route-id]')) b.setAttribute('aria-current', b.dataset.routeId === activeNavId ? 'page' : 'false');
      if (route.route.id === 'code') {
        updateScreenTitle(null);
        const raw = route.params.address;
        if (raw && !app.store?.get?.('fileInfo')) {
          landingHost.hidden = true;
          clearLandingHost();
          routeHost.hidden = false;
          const s = screen(text('コード', 'Code'), { id: 'code', subtitle: addressText(raw) });
          s.body.append(renderBinaryUnboundCard(app));
          routeHost.replaceChildren(s.root);
          syncRouteNavigation(app, router, route, routeContext);
          return { root: s.root };
        }
        routeHost.hidden = true;
        if (raw) {
          userNavigatedSinceFileOpen = true;
          routingCodeAddress = true;
          try {
            const target = safeNonNegativeBigInt(raw);
            if (target == null) throw new RangeError('Invalid code address');
            const region = regionContainingAddress(app.store.get('regions') || [], target);
            /* Data (a string, a constant) is not code: show its bytes in Hex
               instead of disassembling it into meaningless instructions. */
            if (region && !region.exec) {
              if (app.store.get('currentRegion')?.id !== region.id) app.selectRegion(region, { silent: true });
              if (app.store.get('displayMode') !== 'hex') {
                app.setMode?.('hex', { remember: false });
                if (autoAsmForRoute) autoAsmForRoute = false;
                else autoHexForData = true;
              }
              app.goToAddress(target, { announce: true, history: false });
            } else {
              // An explicit Assembly tab names a view, unlike a generic code address.
              const wantsAsm = route.query?.get?.('mode') === 'asm';
              if (region?.exec && wantsAsm) {
                if (app.store.get('displayMode') !== 'asm') {
                  app.setMode?.('asm', { remember: false });
                  if (autoHexForData) autoHexForData = false;
                  else autoAsmForRoute = true;
                }
              } else if (region?.exec) {
                if (autoHexForData) {
                  if (app.store.get('displayMode') !== 'asm' && app.preferredMode !== 'hex') {
                    app.setMode?.('asm', { remember: false });
                  }
                  autoHexForData = false;
                } else if (autoAsmForRoute) {
                  if (app.store.get('displayMode') !== 'hex' && app.preferredMode !== 'asm') {
                    app.setMode?.('hex', { remember: false });
                  }
                  autoAsmForRoute = false;
                }
              }
              if (app.goToAddress(target, { announce: false, history: false })) {
                // Select the requested line so the address bar and the next
                // action refer to it, not to whatever is at the top.
                app.viewer?.selectAddressWhenReady?.(target, {
                  onApplied: (row) => app.store.set({ selectedRow: row }),
                });
              } else {
                const start = instructionStartForMisalignedJump(app, region, target, app.viewer?.mode);
                if (start != null) explainInstructionStart(start);
              }
            }
          } catch { recordFallback('product-base:catch_L6042'); } finally { routingCodeAddress = false; }
        }
        syncRouteNavigation(app, router, route, routeContext);
        syncLandingCard();
        // The previous screen is disposed by the router and rebuilt (from the
        // decompile cache) when the reader comes back, so its hidden DOM is
        // dead weight here; a pseudo-C view alone can be tens of thousands
        // of nodes. Its scroll and selection were captured before leaving.
        if (routeHost.firstChild) routeHost.replaceChildren();
        return codeViewState(app);
      }
      landingHost.hidden = true;
      clearLandingHost();
      routeHost.hidden = false;
      routeHost.replaceChildren();
      routeHost.scrollTop = 0;
      let view;
      if (route.route.id === 'investigate') view = renderInvestigate(app, router, route, routeContext);
      else if (route.route.id === 'explorer') view = renderExplorer(app, router, route, routeContext);
      else if (route.route.id === 'function') view = renderFunctionWorkspace(app, router, route, routeContext);
      else if (route.route.id === 'results' || route.route.id === 'finding') view = renderResults(app, router, route);
      else if (route.route.id === 'diff') view = renderDiff(app, router, routeContext);
      else if (route.route.id === 'advanced') view = renderAdvanced(app, router);
      else view = renderSecondaryRoute(app, router, route, routeContext);
      routeHost.append(view.root);
      updateScreenTitle(view.root);
      syncRouteNavigation(app, router, route, routeContext);
      focusRouteHostSoon(routeHost);
      return wrapRouteView(view, routeHost, (offset) => restoreRouteScroll(routeHost, offset, routeContext?.signal));
    },
  });
  router._onUserNavigation = () => { userNavigatedSinceFileOpen = true; };
  // Assigned after the router starts; the first screen has nothing to dismiss.
  let commandCenter = null;
  router._onScreenChange = () => commandCenter?.dismiss();
  const saveErrorBadge = h('span', 'ui-chrome-save-error status-save-error');
  saveErrorBadge.setAttribute('role', 'status');
  saveErrorBadge.setAttribute('aria-live', 'polite');
  saveErrorBadge.hidden = true;
  const syncSaveErrorBadge = () => {
    const err = app.store?.get?.('saveError');
    if (err) {
      const msg = typeof err === 'string'
        ? err
        : (typeof err?.message === 'string' && err.message ? err.message : text('自動保存に失敗しました', 'Autosave failed'));
      saveErrorBadge.textContent = app.store?.get?.('saveErrorRecoveryOnly') === true
        ? text('メモの復旧', 'Memo recovery') : text('保存失敗', 'Save failed');
      saveErrorBadge.title = msg;
      saveErrorBadge.hidden = false;
    } else {
      saveErrorBadge.textContent = '';
      saveErrorBadge.title = '';
      saveErrorBadge.hidden = true;
    }
  };
  const unsubDeltaStore = app.store?.subscribe?.((_state, patch) => {
    if (!patch || 'deltaRestored' in patch || 'fileInfo' in patch) syncDeltaStrip();
    if (!patch || 'fileInfo' in patch || 'symbolsReady' in patch || 'symbolsGen' in patch) syncLandingCard();
    if (!patch || 'saveError' in patch || 'saveErrorRecoveryOnly' in patch) syncSaveErrorBadge();
  }) || null;
  syncDeltaStrip();
  syncSaveErrorBadge();

  let assistant = null;
  const originalSelectSlice = typeof app.selectSlice === 'function' ? app.selectSlice.bind(app) : null;
  if (originalSelectSlice) {
    app.selectSlice = async (...args) => {
      const beforeEpoch = app.backend?.gen;
      const result = await originalSelectSlice(...args);
      if (app.backend?.gen !== beforeEpoch) {
        app._pseudocodeCache?.clear?.();
        userNavigatedSinceFileOpen = false;
        landingDismissed = false;
        appliedDeltaRouteToken = null;
        router.navigate('/code', { replace: true });
        assistant?.refresh();
        assistant?.collapse();
      }
      return result;
    };
  }
  /*
   * A user-requested jump (goToAddress with announce, which goToFunction and
   * the sheets' "go there" rows use) moves the code view. When it came from a
   * sheet opened on another screen, the move happened behind that screen and
   * looked like nothing happened. Bring Code forward after such a jump.
   */
  // The older sheet behind the tools list ranks candidates by itself.
  const originalOpenInvestigate = app.openInvestigate;
  app.openInvestigate = () => { router.navigate('/investigate'); };
  const originalGoToAddress = typeof app.goToAddress === 'function' ? app.goToAddress : null;
  if (originalGoToAddress) {
    app.goToAddress = function goToAddressAndShowCode(addr, options = {}) {
      // Route user-requested jumps through ProductRouter even when already on /code
      // so browser Back/Forward and App.navigation stay unified.
      const region = options?.history !== false && !routingCodeAddress && router.current && byteRegionForJump(app, addr);
      if (region) {
        try {
          const targetBig = BigInt(addr);
          const sameRegion = app.store.get('currentRegion')?.id === region.id;
          // Generic /code jumps restore the saved mode after a forced Assembly tab
          // or automatic Hex data landing. Validate the view the router will open.
          const mode = sameRegion && !autoAsmForRoute && !autoHexForData ? app.viewer?.mode : app.preferredMode;
          const start = !options?.preferPseudocode && instructionStartForMisalignedJump(app, region, targetBig, mode);
          if (typeof start === 'bigint') { explainInstructionStart(start); return false; }
          if (options?.preferPseudocode) {
            if (openAddressInPseudocode(app, router, targetBig, { functionStart: options.functionStart ?? null })) {
              if (options?.announce) this.flash?.(targetBig);
              return true;
            }
          }
          if (router.navigate('/code/' + targetBig.toString(), { forcePush: true })) {
            if (options?.announce) this.flash?.(targetBig);
            return true;
          }
        } catch { recordFallback('product-base:catch_L6142'); }
      }
      return originalGoToAddress.call(this, addr, options);
    };
  }
  commandCenter = installCommandCenter(app, router, actions, chrome, () => assistant);
  actions.register('app.diagnostics', () => {
    const current = router.current;
    void import('./app-diagnostics.js').then(({ showDiagnostics }) => {
      if (chrome.isConnected && current === router.current) showDiagnostics(app, routeHost);
    }).catch(() => toast(text('エラー一覧を開けませんでした。', 'Could not open the diagnostics list.')));
  });
  /*
   * The menu of the window: the file as a whole, and the app. What belongs to
   * the open function is in the ⋯ beside its name, what belongs to a line in
   * the menu of that line (docs/ui-information-architecture.md). Every entry
   * is a command, so the command search finds it under the same name.
   */
  const commandItem = (id) => ({
    icon: menuIcon(COMMANDS.find((command) => command.id === id)?.icon), label: commandLabel(id), action: () => actions.run('command.run', id),
  });
  const more = uiButton('•••', { icon: 'more', iconOnly: true, cls: 'ui-more-button', ariaLabel: text('その他', 'More'), onClick: (event) => {
    const r = event.currentTarget.getBoundingClientRect();
    /* File actions need a file: without one they are left out, so the menu is
       only what works now (settings, learning, help). */
    const hasFile = !!app.store.get('fileInfo');
    // The toolbar shows Undo and Redo where there is room for them. Elsewhere
    // they stand first here, once there is something to undo.
    const editing = hasFile && !undoBtn.offsetWidth && !(undoBtn.disabled && redoBtn.disabled);
    menu([
      ...(editing ? [
        { ...commandItem('undo'), disabled: undoBtn.disabled },
        { ...commandItem('redo'), disabled: redoBtn.disabled },
      ] : []),
      { header: text('ファイル', 'File'), section: true },
      commandItem('open'),
      ...(hasFile ? [
        commandItem('import'), commandItem('export'), commandItem('report-html'), commandItem('report-md'),
        ...(app.v6 ? [commandItem('interop')] : []),
        commandItem('history'), commandItem('diff'),
      ] : [commandItem('sample')]),
      { header: text('アプリ', 'App'), section: true },
      commandItem('sidebar-edit'), commandItem('settings'), commandItem('advanced'), commandItem('diagnostics'), commandItem('learn'), commandItem('help'),
    ], r.left + r.width / 2, r.bottom + 4);
  } });
  chrome.append(saveErrorBadge, more);

  for (const item of PRIMARY_NAV) {
    const navLabel = !ja() && item.labelEn ? item.labelEn : item.label;
    const b = uiButton(null, { cls: 'ui-nav-item', onClick: () => router.navigate(item.route) });
    const glyph = uiIcon(item.routeId, { size: 20, cls: 'ui-nav-icon' });
    if (glyph) b.append(glyph);
    else b.append(h('span', 'ui-nav-icon', item.icon));
    b.append(h('span', 'ui-nav-label', navLabel));
    b.dataset.routeId = item.routeId;
    nav.append(b);
  }
  actions.register('navigate.investigate', () => router.navigate('/investigate'));
  actions.register('navigate.code', () => router.navigate('/code/' + (currentAddress(app)?.toString() || '')));
  actions.register('navigate.explorer', () => router.navigate('/explorer/functions'));
  actions.register('navigate.results', () => router.navigate('/results'));
  actions.register('function.label', (addr) => functionName(app, BigInt(addr)));
  actions.register('function.open', (addr, tab) => openAddressTarget(app, router, addr, { preferTab: tab }));
  actions.register('function.visible-target', (owner) => {
    const route = router.current;
    if (owner !== app || (route?.route?.id !== 'function' && route?.route?.id !== 'code')) return undefined;
    return commandFunctionTarget(app, route);
  });

  const cleanupViewport = installViewportBridge();
  const addressBar = installAddressBar(app, router, appRoot.querySelector('.addrbar'), {
    hasActiveModalOverlay,
    // The bar and the function list always name the same function.
    onFunction: (start) => { listedFunction = safeBigInt(start); functionSidebar.markCurrent(); fileMap.markCurrent(); },
  });
  const prevJumpTarget = app.viewer ? app.viewer.onJumpTarget : null;
  if (app.viewer) {
    app.viewer.onJumpTarget = (targetAddr) => {
      const addr = safeBigInt(targetAddr);
      if (addr == null) return;
      if (!router.navigate('/code/' + addr.toString())) {
        app.goToAddress(addr, { announce: true });
      }
    };
  }
  const shortcut = (event) => {
    if (isFileLoading(app)) return;
    if (event.isComposing || event.keyCode === 229) return;
    const target = event.target;
    const tag = target?.tagName || '';
    const typing = !!(target && (/^(INPUT|TEXTAREA|SELECT)$/.test(tag) || target.isContentEditable));
    const key = String(event.key || '').toLowerCase();
    if ((event.metaKey || event.ctrlKey) && (key === 'k' || key === 'g')) { event.preventDefault(); actions.run('command.focus'); return; }
    if ((event.metaKey || event.ctrlKey) && key === 'f') {
      const curRoute = router.current;
      if (curRoute?.route?.id === 'function' && curRoute?.params?.tab === 'pseudocode') {
        const screenRoot = routeHost.querySelector('[data-screen="function"]');
        if (typeof screenRoot?._openPseudocodeFind === 'function') {
          event.preventDefault();
          screenRoot._openPseudocodeFind();
          return;
        }
      }
    }
    const activeSheetEl = overlaysRoot()?.querySelector?.('.sheet:not(.parked)') || null;
    if (event.key === 'Escape' && activeSheetEl && !event.metaKey && !event.ctrlKey && !event.altKey) {
      // REG-NARROW-TOOLS: a menu over the inspector owns the first Escape.
      if (event.defaultPrevented) return;
      if (closeMenu()) { event.preventDefault(); return; }
      // A confirmation owns Escape even before its deferred focus runs.
      // Its document key handler will dismiss it; never close the sheet behind it.
      if (overlaysRoot()?.querySelector?.('.dialog')) return;
      if (closeTopSheet()) {
        event.preventDefault();
        scheduleFocusRestore();
        return;
      }
    }
    if (typing) return;
    const hasOverlay = !!Boolean(document.getElementById('overlays')?.querySelector('.sheet:not(.parked), .menu, .dialog') || document.querySelector('.menu, .dialog, .hex-popover:not([data-open="false"]), .hex-drawer:not([data-open="false"]), .hex-modal:not([data-open="false"])'));
    if (!hasOverlay && (event.metaKey || event.ctrlKey) && !event.altKey) {
      if (key === 'z') {
        if (event.shiftKey) {
          if (shouldUseTypeRedo(app)) {
            event.preventDefault(); app.v6.redoTypeEdit(); return;
          }
          if (typeof app.redoEdit === 'function') { event.preventDefault(); app.redoEdit(); return; }
        } else {
          if (shouldUseTypeUndo(app)) {
            event.preventDefault(); app.v6.undoTypeEdit(); return;
          }
          if (typeof app.undoEdit === 'function') { event.preventDefault(); app.undoEdit(); return; }
        }
      } else if (event.ctrlKey && !event.metaKey && key === 'y') {
        if (shouldUseTypeRedo(app)) {
          event.preventDefault(); app.v6.redoTypeEdit(); return;
        }
        if (typeof app.redoEdit === 'function') { event.preventDefault(); app.redoEdit(); return; }
      }
    }
    if (!hasOverlay && ((event.altKey && event.key === 'ArrowLeft') || (event.metaKey && event.key === '['))) { event.preventDefault(); goBack(); return; }
    if (!hasOverlay && ((event.altKey && event.key === 'ArrowRight') || (event.metaKey && event.key === ']'))) { event.preventDefault(); goForward(); return; }
    const hudDismissibleTarget = !!target?.closest?.('.auto-hud:not([hidden])[data-state="done"], .auto-hud:not([hidden])[data-state="cancelled"]');
    if (hudDismissibleTarget && !hasOverlay && !event.metaKey && !event.ctrlKey && !event.altKey
        && (event.key === 'Escape' || event.key === ' ' || event.key === 'Enter')) return;
    if (event.key === 'Escape' && !hasOverlay && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const openFindBar = document.querySelector('.ui-pseudocode-find:not([hidden])');
      if (openFindBar) {
        openFindBar.querySelector('.ui-find-close')?.click();
        event.preventDefault();
        return;
      }
      if (!landingHost.hidden) {
        landingDismissed = true;
        landingHost.hidden = true;
        clearLandingHost();
        event.preventDefault();
        restoreFocusIfMissing();
        return;
      }
      // Esc no longer goes Back: a second Esc after closing a menu used to
      // change screen silently. Back stays on Alt+← / ⌘[ and the ← button.
      return;
    }
    if (hasOverlay || event.metaKey || event.ctrlKey || event.altKey) return;
    const interactiveControl = !!(target && (
      /^(BUTTON|A|SUMMARY)$/.test(tag)
      || (target.closest?.('button, a, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="listbox"]')
        && !target.closest?.('.ui-pseudocode-line'))
      // REG-DEVICE-WARNING: Space scrolls focused diagnostics, even on a code route.
      || target.closest?.('.integrity-banner-body')
      || target.closest?.('.tok-fn-link, .tok-addr-link')
    ));
    if (key === 'y' && !event.shiftKey && target?.closest?.('.tok-fn-link, .tok-addr-link, [data-entity-kind]') && app?.v6) {
      event.preventDefault();
      const tokEl = target.closest('.tok-fn-link, .tok-addr-link, [data-entity-kind]');
      const tokName = tokEl.getAttribute('data-tok') || tokEl.textContent?.trim() || '';
      const tokAddr = symbolAddress(app, tokName) ?? commandFunctionTarget(app, router.current) ?? currentAddress(app);
      app.v6.openTypeEditPopover({ va: tokAddr, name: tokName, kind: tokEl.getAttribute('data-entity-kind') || 'function' });
      return;
    }
    const navigation = navigationKey(event, app.prefs?.navigationKeys);
    if (navigation) {
      if (interactiveControl || target?.closest?.('[role="textbox"], [role="combobox"], [role="tree"], [role="grid"], [role="slider"], [role="spinbutton"]')) return;
      event.preventDefault();
      if (navigation === 'search') actions.run('command.focus');
      else router.navigate('/' + navigation);
      return;
    }
    // A pointer click on the Flow/Pseudocode tab leaves that tab focused.
    // B still bookmarks this function; retain native text and control keys elsewhere.
    const bookmarkFromTab = key === 'b' && !event.shiftKey
      && target?.closest?.('[data-screen="function"] [role="tab"]');
    if (interactiveControl && !bookmarkFromTab) return;
    const curRoute = router.current;
    const routeId = curRoute?.route?.id;
    if (routeId !== 'code' && routeId !== 'function') return;
    const activeFnAddr = () => commandFunctionTarget(app, curRoute) ?? currentAddress(app);
    const activeLineAddr = () => commandLineTarget(app, curRoute);
    if (key === 'y' && app?.v6) {
      event.preventDefault();
      requireFile(app, () => {
        const a = activeFnAddr();
        if (event.shiftKey) {
          app.v6.openManualRecoveryPopover({ va: a });
          return;
        }
        const tokTarget = routeId === 'function' ? resolvePseudocodeTokenTarget(app, a) : null;
        if (tokTarget && (tokTarget.kind === 'local' || tokTarget.kind === 'param')) {
          app.v6.openTypeEditPopover({
            va: a,
            kind: tokTarget.kind,
            varKey: tokTarget.varKey,
            name: tokTarget.displayName,
            notesKey: tokTarget.notesKey,
          });
        } else if (tokTarget && tokTarget.kind === 'function' && tokTarget.va != null) {
          app.v6.openTypeEditPopover({ va: tokTarget.va, kind: 'function', name: tokTarget.name });
        } else {
          app.v6.openTypeEditPopover({ va: a });
        }
      });
      return;
    }
    if (key === 's' && event.shiftKey && app?.v6) {
      event.preventDefault();
      requireFile(app, () => {
        app.v6.openSlicePanel({ va: activeLineAddr() });
      });
      return;
    }
    if (key === 'e' && event.shiftKey && app?.v6) {
      event.preventDefault();
      requireFile(app, () => {
        app.v6.openExportInteropModal();
      });
      return;
    }
    if (key === 'n' && !event.shiftKey) {
      event.preventDefault();
      requireFile(app, () => {
        const fnAddr = activeFnAddr();
        const tokTarget = routeId === 'function' ? resolvePseudocodeTokenTarget(app, fnAddr) : null;
        if (tokTarget && (tokTarget.kind === 'local' || tokTarget.kind === 'param')) {
          showVarRename(app, tokTarget.va, tokTarget.varKey, tokTarget);
          return;
        }
        let calleeAddr = tokTarget?.kind === 'function' ? tokTarget.va : null;
        if (calleeAddr == null) {
          const focusedCallee = document.activeElement?.closest?.('.tok-fn-link')
            || document.querySelector('.ui-pseudocode .tok-hit[data-tok]');
          if (focusedCallee) {
            const tok = focusedCallee.getAttribute('data-tok') || focusedCallee.textContent?.trim();
            if (tok) calleeAddr = symbolAddress(app, tok);
          }
        }
        const a = calleeAddr ?? fnAddr;
        if (a != null) showRename(app, a);
        else toast(text('対象の関数またはアドレスが見つかりません。', 'No target function or address selected.'));
      });
      return;
    }
    if (event.key === ';') {
      event.preventDefault();
      requireFile(app, () => {
        const a = activeLineAddr();
        if (a != null) showComment(app, a);
        else toast(text('対象の行または関数が見つかりません。', 'No target line or function selected.'));
      });
      return;
    }
    // Patching on the listing: A = assemble / patch editor, Shift+I = invert
    // branch, Shift+N = nop (never branch / skip call). ⌘Z / Ctrl+Z undoes.
    if (routeId === 'code' && ((key === 'a' && !event.shiftKey) || (event.shiftKey && (key === 'i' || key === 'n')))) {
      event.preventDefault();
      requireFile(app, () => {
        const lineAddr = activeLineAddr();
        if (lineAddr == null) { toast(text('対象の命令が見つかりません。', 'No instruction selected.')); return; }
        if (key === 'a') inlinePatchAddress(app, BigInt(lineAddr));
        else quickPatchAt(app, lineAddr, key === 'i' ? 'invert' : 'nop');
      });
      return;
    }
    if (key === 'x' && !event.shiftKey) {
      event.preventDefault();
      requireFile(app, () => {
        if (routeId === 'code') {
          const lineAddr = activeLineAddr();
          if (lineAddr != null) {
            const regions = app.store?.get?.('regions') || [];
            const region = regionContainingAddress(regions, lineAddr);
            const fnAtLine = region?.exec ? commandFunctionTarget(app, curRoute) : null;
            if ((region && !region.exec) || fnAtLine == null) {
              showXrefs(app, lineAddr);
              return;
            }
          }
        }
        const a = activeFnAddr();
        if (a != null) router.navigate('/function/' + BigInt(a).toString() + '/calls');
        else toast(text('対象の関数が見つかりません。', 'No target function selected.'));
      });
      return;
    }
    if (event.key === ' ' && !event.shiftKey) {
      event.preventDefault();
      requireFile(app, () => {
        const a = activeFnAddr();
        if (a == null) {
          toast(text('対象の関数が見つかりません。', 'No target function selected.'));
          return;
        }
        if (routeId === 'function' && curRoute?.params?.tab === 'pseudocode') {
          const screenRoot = routeHost.querySelector('[data-screen="function"]');
          const jumpAddr = safeBigInt(
            typeof screenRoot?._selectedCodeAddress === 'function'
              ? (screenRoot._selectedCodeAddress() ?? a)
              : a,
          );
          if (jumpAddr != null) router.navigate(functionTabPath(jumpAddr, 'assembly'));
        } else {
          const lineAddr = safeBigInt(activeLineAddr());
          const fnBig = safeBigInt(a);
          if (fnBig != null) {
            const query = lineAddr != null && lineAddr !== fnBig ? ('?addr=' + lineAddr.toString()) : '';
            if (lineAddr != null) setSyncAddress(app, fnBig, lineAddr);
            router.navigate('/function/' + fnBig.toString() + '/pseudocode' + query);
          }
        }
      });
      return;
    }
    if (key === 'b' && !event.shiftKey) {
      event.preventDefault();
      requireFile(app, () => {
        const targetAddr = routeId === 'code' ? activeLineAddr() : activeFnAddr();
        if (targetAddr == null) {
          toast(text('対象のアドレスが見つかりません。', 'No target address selected.'));
          return;
        }
        toggleBookmark(app, targetAddr);
      });
    }
  };
  const captureShortcut = (event) => {
    if (isFileLoading(app)) return;
    shortcut(event);
  };
  document.addEventListener('keydown', captureShortcut, true);

  uiRoot()?.classList.add('product-ui-ready');
  document.querySelector('#empty .empty-privacy')?.append(noteButton([
    text('ファイルは外部に送信しません。', 'The file is never uploaded.'),
    text('AI に質問したときだけ、答えるのに必要な部分の情報を送信します。', 'Only when you ask the AI, the details needed for the answer are sent.'),
  ], { label: text('プライバシーについて', 'About privacy') }));
  const restore = createScreenRestore(app, router, {
    routeHost, noteHost:deltaStrip, text,
    resolvePath:resolveRestoredRoutePath,
    currentSheet:openSheetTag,
    openPicker:() => actions.run('file.open'),
    openSheet:(sheet) => reopenClassSheet(app, sheet),
    didNavigate:() => userNavigatedSinceFileOpen,
    onSettled:() => queueMicrotask(() => { syncDeltaStrip(); tryLandOnFirstFunction(); }),
  });
  if (typeof beforeStart === 'function') beforeStart({ router, actions });
  router.start();
  screenRestore = restore;
  restore.begin();

  /*
   * Code first. Opening a file used to land on the question screen (or behind
   * an overview sheet); the workbench now goes straight to the disassembly,
   * and the assistant is the thing you call when you have a question about it.
   */
  /*
   * Land somewhere worth reading. Opening a file used to show the first line
   * of .text (often a libc stub) with no function name and no 疑似C button.
   * Once the symbols are in, move the listing to main → the entry point →
   * the first function, select its first line, and make it the start of the
   * navigation history, unless the reader has already moved, a previous
   * session was restored, or the file is the sample (which opens _main's
   * pseudo-C instead).
   */
  let pendingLanding = null;
  const tryLandOnFirstFunction = () => {
    const pending = pendingLanding;
    if (!pending) return;
    if (pending.epoch !== app.backend?.gen || !app.store?.get?.('fileInfo')) { pendingLanding = null; return; }
    if (app.store.get('symbolsReady') !== true) return;
    pendingLanding = null;
    const target = pickLandingFunction(app, { sample: pending.sample });
    if (target == null) return;
    // REG-DEVICE-LANDING (workbench-columns.browser): a mode change, a
    // restored position or an explicit jump wins over delayed symbols.
    if (userNavigatedSinceFileOpen || router.current?.fullPath !== '/code') return;
    if (app.lastDeltaRestore || app.store.get('deltaRestored')) return;
    if (app.store.get('displayMode') !== pending.mode || app.store.get('currentRegion') !== pending.region) return;
    const selected = app.store.get('selectedRow');
    if (selected != null && selected >= 0) return;
    const top = safeBigInt(app.store.get('currentAddress'));
    if (top != null && pending.region?.vmAddr != null && top !== BigInt(pending.region.vmAddr)) return;
    if (pending.sample) {
      functionSidebar.setLanding(target);
      router.navigate('/function/' + target.toString() + '/pseudocode', { replace: true });
      return;
    }
    if (!originalGoToAddress?.call(app, target, { history: false })) return;
    functionSidebar.setLanding(target);
    // Variable-width rows may arrive after the navigation request.
    app.viewer?.selectAddressWhenReady?.(target, {
      onApplied: (row) => app.store.set({ selectedRow: row, currentAddress: target }),
    });
    const entry = app.navigationEntry?.(target, functionName(app, target));
    if (entry) app.navigation?.reset?.(entry);
  };
  const unsubLandingStore = app.store?.subscribe?.((_state, patch) => {
    if (pendingLanding && patch && ('symbolsReady' in patch || 'symbolsGen' in patch)) tryLandOnFirstFunction();
  }) || null;
  let openedFile = null;
  const onFileOpened = (event) => {
    const file = app.store.get('file');
    const switched = file !== openedFile;
    openedFile = file;
    closeAllSheets();
    autoHexForData = false;
    autoAsmForRoute = false;
    listedFunction = null;
    functionSidebar.reset();
    fileMap.resetFile();
    app._pseudocodeCache?.clear?.();
    userNavigatedSinceFileOpen = false;
    landingDismissed = false;
    appliedDeltaRouteToken = null;
    if (!screenRestore?.fileOpened({ sample:Boolean(event?.detail?.sample) })) {
      if (switched) router.resetFileHistory('/code');
      else router.navigate('/code');
    }
    pendingLanding = {
      epoch: app.backend?.gen, sample: Boolean(event?.detail?.sample),
      mode: app.store.get('displayMode'), region: app.store.get('currentRegion'),
    };
    tryLandOnFirstFunction();
    // Uncover the workbench when it shows its first lines, not its empty rows.
    app.holdOpening?.(() => router.current?.route?.id !== 'code'
      || (!pendingLanding && !document.querySelector('#rows .row.pending')));
    syncLandingCard();
    assistant?.refresh();
    /* On a phone or a narrow split the panel covers the code it is about to
       be asked about; step aside and leave the launcher. */
    assistant?.collapse();
  };
  document.addEventListener('hex:file-opened', onFileOpened);

  const onLanguageChanged = () => {
    nav.setAttribute('aria-label', text('主要ナビゲーション', 'Primary navigation'));
    backBtn.setAttribute('aria-label', text('前の画面へ戻る', 'Go back'));
    forwardBtn.setAttribute('aria-label', text('次の画面へ進む', 'Go forward'));
    syncNavButtons();
    deltaExportBtn.textContent = text('差分を書き出し（.json）', 'Export delta (.json)');
    deltaImportBtn.textContent = text('差分を読み込み（.json）', 'Import delta (.json)');
    deltaResetBtn.textContent = text('リセット', 'Reset');
    deltaDismissBtn.setAttribute('aria-label', text('閉じる', 'Dismiss'));
    syncDeltaStrip();
    syncSaveErrorBadge();
    more.setAttribute('aria-label', text('その他', 'More'));
    for (const item of PRIMARY_NAV) {
      // REG-NAV-ICON-LANGUAGE: setting the text of the button removed its icon.
      const label = nav.querySelector(`[data-route-id="${item.routeId}"] > .ui-nav-label`);
      if (label) label.textContent = !ja() && item.labelEn ? item.labelEn : item.label;
    }
    commandCenter.refreshLanguage();
    addressBar.refreshLanguage();
    functionSidebar.refreshLanguage();
    const isUnboundCodeDeepLink = router.current?.route?.id === 'code' && Boolean(router.current?.params?.address) && !app.store?.get?.('fileInfo');
    if (router.current?.route?.id === 'code' && !isUnboundCodeDeepLink) { updateScreenTitle(null); syncLandingCard(); }
    else if (router.current?.fullPath) router._render(router.current.fullPath, { replace: true, restoredState: null });
  };
  document.addEventListener('hex:language-changed', onLanguageChanged);

  const onPageHide = () => {
    // The empty screen of an unfinished restore must not replace the saved one.
    if (!screenRestore?.pending) router.capture();
    screenRestore?.save();
    app.saveWorkspace?.();
  };
  window.addEventListener('pagehide', onPageHide, { passive: true });
  // A phone may discard a hidden tab without another event.
  const onHidden = () => { if (document.hidden) onPageHide(); };
  document.addEventListener('visibilitychange', onHidden, { passive: true });

  // The assistant (and its ~60 modules) loads right after the product shell
  // is up instead of before it: the shell does not wait for code it does not
  // show yet. 'ai.open' / 'ai.ask' wait for it when used early.
  // app.aiRuntimeReady lets the project restore wait for app.aiRuntime.
  let destroyed = false;
  // #10172: reserve the final navigation slot immediately. WebKit can
  // still be loading the assistant when the first tap arrives.
  const launcher = !document.getElementById('ai-launcher') && typeof document.createElementNS === 'function'
    ? createLauncher({ onToggle() {
      if (assistant) { assistant.toggle(); return; }
      launcher.setState('running');
      void assistantReady.then((ai) => {
        if (destroyed) return;
        launcher.setState('idle');
        if (ai) ai.open();
        else toast(text('アシスタントを読み込めませんでした。', 'Could not load the assistant.'));
      });
    } }) : null;
  if (launcher) {
    const root = uiRoot();
    (root === document.documentElement ? document.body : root).append(launcher.root);
  }
  let undockLauncher = dockLauncherOnTouch(nav);
  // Never rejects: a failed import or install (installAssistant,
  // dockLauncherOnTouch) resolves to null, so the project restore and the
  // ai.* actions that wait for it go on without the assistant.
  const assistantReady = import('../ai/ui/assistant.js').then((module) => {
    if (destroyed) return null;
    assistant = module.installAssistant(app, { router, actions, launcher });
    if (!launcher) undockLauncher = dockLauncherOnTouch(nav);
    return assistant;
  }).catch((error) => {
    recordFallback('product-base:assistant-import');
    undockLauncher();
    launcher?.destroy();
    console.error(error);
    return null;
  });
  app.aiRuntimeReady = assistantReady;
  actions.register('ai.open', () => assistantReady.then((ai) => ai?.open()));
  actions.register('ai.ask', (question, options) => assistantReady.then((ai) => ai?.ask(question, options)));

  const destroy = () => {
    clearDeltaDismissTimer();
    overlayObserver?.disconnect?.();
    overlayObserver = null;
    historyMenuAc?.abort?.(); router.stop(); cleanupViewport(); addressBar.destroy(); commandCenter.destroy();
    undockLauncher();
    document.removeEventListener('keydown', captureShortcut, true);
    app?.v6?.closeActivePopover?.();
    livePropagation.dispose();
    app._livePropagationActive = false;
    app._pseudocodeCache?.clear?.();
    document.removeEventListener('hex:undo-state-changed', onUndoStateChanged);
    document.removeEventListener('hex:var-renamed', onUndoStateChanged);
    document.removeEventListener('hex:symbol-renamed', onAppSymbolRenamed);
    document.removeEventListener('hex:type-changed', onAppTypeChanged);
    document.removeEventListener('hex:session-restored', onAppSessionRestored);
    document.removeEventListener('hex:notes-attached', onAppNotesAttached);
    if (typeof unsubAppNotes === 'function') { unsubAppNotes(); unsubAppNotes = null; }
    document.removeEventListener('hex:file-opened', onFileOpened);
    document.removeEventListener('hex:language-changed', onLanguageChanged);
    window.removeEventListener('pagehide', onPageHide);
    document.removeEventListener('visibilitychange', onHidden);
    screenRestore?.dispose();
    destroyed = true;
    if (assistant) assistant.destroy();
    else launcher?.destroy();
    if (typeof unsubDeltaStore === 'function') unsubDeltaStore();
    if (typeof unsubLandingStore === 'function') unsubLandingStore();
    if (app.viewer) app.viewer.onJumpTarget = prevJumpTarget;
    if (originalSelectSlice) app.selectSlice = originalSelectSlice;
    if (originalGoToAddress) app.goToAddress = originalGoToAddress;
    app.openInvestigate = originalOpenInvestigate;
    document.removeEventListener('hex:symbol-renamed', onFunctionsChanged);
    document.removeEventListener('hex:wasm-analysis-updated', onInferredNames);
    document.removeEventListener('hex:notes-attached', onFunctionsChanged);
    if (typeof unsubFunctionSidebar === 'function') unsubFunctionSidebar();
    document.removeEventListener('hex:source-list', syncFunctionSidebar);
    functionSidebar.destroy();
    if (typeof unsubMapBookmarks === 'function') unsubMapBookmarks();
    fileMap.destroy();
    clearLandingHost();
    landingHost.remove(); deltaStrip.remove(); chrome.remove(); nav.remove(); routeHost.remove();
    uiRoot()?.classList.remove('product-ui-ready');
  };
  (/** @type {any} */ (window)).__hexUi = { router, actions, destroy, routes: ROUTES, get assistant() { return assistant; }, assistantReady };
  return (/** @type {any} */ (window)).__hexUi;
}
