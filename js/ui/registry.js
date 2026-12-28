/* Canonical product information architecture. Keep this file pure/testable. */

const ROUTE_LIST = [
  { id: 'investigate', pattern: '/investigate', title: '調べる', kind: 'screen', primary: true },
  { id: 'code', pattern: '/code/:address?', title: 'コード', kind: 'screen', primary: true },
  { id: 'explorer', pattern: '/explorer/:scope?', title: '索引', kind: 'screen', primary: true },
  { id: 'results', pattern: '/results', title: '結果', kind: 'screen', primary: true },
  { id: 'diff', pattern: '/diff', title: '差分', kind: 'screen' },
  { id: 'function', pattern: '/function/:address/:tab?', title: '関数', kind: 'workspace' },
  { id: 'finding', pattern: '/finding/:id', title: '結果', kind: 'screen' },
  { id: 'settings', pattern: '/settings', title: '設定', kind: 'screen' },
  { id: 'help', pattern: '/help', title: 'ヘルプ', kind: 'screen' },
  { id: 'learn', pattern: '/learn', title: '学ぶ', kind: 'screen' },
  { id: 'advanced', pattern: '/advanced', title: '高度な機能', kind: 'screen' },
];

// Only the outer array was frozen, so any caller could rewrite a published
// entry process-wide. Freeze every entry too: matchers must live in router
// state, never on these canonical definitions.
for (const route of ROUTE_LIST) Object.freeze(route);
export const ROUTES = Object.freeze(ROUTE_LIST);

export const PRIMARY_NAV = Object.freeze([
  Object.freeze({ route: '/investigate', routeId: 'investigate', label: '調べる', labelEn: 'Investigate', icon: '⌕' }),
  Object.freeze({ route: '/code', routeId: 'code', label: 'コード', labelEn: 'Code', icon: '⌘' }),
  Object.freeze({ route: '/explorer/functions', routeId: 'explorer', label: '索引', labelEn: 'Explorer', icon: '☷' }),
  Object.freeze({ route: '/results', routeId: 'results', label: '結果', labelEn: 'Results', icon: '✓' }),
]);

/* Which persistent destination owns a route. A finding belongs to Results and a
   function workspace is reading code, so their tab stays lit instead of the
   navigation going blank. Secondary screens (settings, help, …) own none. */
const NAV_OWNER = Object.freeze({ finding: 'results', function: 'code' });

export function primaryNavOwner(routeId) {
  if (typeof routeId !== 'string') return null;
  if (PRIMARY_NAV.some((item) => item.routeId === routeId)) return routeId;
  return Object.prototype.hasOwnProperty.call(NAV_OWNER, routeId) ? NAV_OWNER[routeId] : null;
}

export const EXPLORER_SCOPES = Object.freeze([
  Object.freeze({ id: 'functions', label: '関数', labelEn: 'Functions', beginner: true }),
  Object.freeze({ id: 'strings', label: '文字列', labelEn: 'Strings', beginner: true }),
  Object.freeze({ id: 'classes', label: '型 / クラス', labelEn: 'Types / Classes', beginner: true }),
  Object.freeze({ id: 'data', label: 'データ', labelEn: 'Data', beginner: false }),
  Object.freeze({ id: 'external', label: '外部API', labelEn: 'External APIs', beginner: false }),
  Object.freeze({ id: 'sections', label: 'セクション', labelEn: 'Sections', beginner: false }),
]);

export const FUNCTION_TABS = Object.freeze([
  Object.freeze({ id: 'overview', label: '概要', labelEn: 'Overview' }),
  Object.freeze({ id: 'pseudocode', label: '疑似C', labelEn: 'Pseudo-C' }),
  /* The assembly is the code view itself (`/code/:address`), not a second
     listing: the tab opens it at the function (or at the selected line). */
  Object.freeze({ id: 'assembly', label: 'アセンブリ', labelEn: 'Assembly', route: 'code' }),
  Object.freeze({ id: 'flow', label: 'フロー', labelEn: 'Flow' }),
  Object.freeze({ id: 'calls', label: '呼び出し', labelEn: 'Calls' }),
  Object.freeze({ id: 'evidence', label: '根拠', labelEn: 'Evidence' }),
  Object.freeze({ id: 'runtime', label: '実行', labelEn: 'Runtime' }),
]);

/**
 * Where a function tab lives. Every tab is `/function/:address/:tab` except
 * the assembly, which is the code view at the function or, when the reader
 * has a line selected, at that line.
 * @param {bigint|number|string} address function start
 * @param {string} tabId one of FUNCTION_TABS
 * @param {{ lineAddress?: bigint|number|string|null }} [options]
 */
export function functionTabPath(address, tabId, { lineAddress = null } = {}) {
  const fn = BigInt(address).toString();
  const tab = FUNCTION_TABS.find((item) => item.id === tabId);
  if (tab && 'route' in tab && tab.route === 'code') {
    const line = lineAddress == null ? null : BigInt(lineAddress);
    return '/code/' + (line != null && line >= 0n ? line.toString() : fn) + '?mode=asm';
  }
  return '/function/' + fn + '/' + (tab ? tab.id : 'overview');
}

/* Every exported legacy show* entrypoint in panels.js/tools.js has one disposition. */
export const LEGACY_MIGRATION = Object.freeze({
  showFileInfo: 'redirect:/advanced',
  showSections: 'merge:/explorer/sections',
  showStructure: 'merge:/explorer/data + /advanced',
  showFunctions: 'merge:/explorer/functions',
  showFunctionSummary: 'merge:/function/:address/overview',
  showBlockDetail: 'merge:/function/:address/flow + code inspector',
  showFeatures: 'merge:/investigate strategy',
  showStrings: 'merge:/explorer/strings',
  showJump: 'merge:global command',
  showSearch: 'merge:global command + /explorer',
  showXrefs: 'merge:/function/:address/calls + code inspector',
  showDetail: 'merge:code inspector',
  showOverview: 'merge:/investigate',
  showAppMap: 'merge:/results + /explorer/classes',
  showSubsystem: 'merge:/explorer/classes',
  showClass: 'merge:/explorer/classes',
  showField: 'merge:/explorer/data + /function/:address/evidence',
  showPinned: 'merge:/results + /finding/:id',
  showAccuracyNotes: 'merge:/function/:address/evidence + /results',
  showInvestigate: 'merge:/investigate',
  showDataTables: 'merge:/explorer/data',
  showDataTable: 'merge:/explorer/data',
  showCandidates: 'merge:/investigate + /results',
  showCandidateWhy: 'merge:/finding/:id + /function/:address/evidence',
  showFunctionReport: 'merge:/function/:address/overview',
  showCallGraph: 'merge:/function/:address/calls',
  showValueFlow: 'merge:/function/:address/overview + code inspector',
  showAddressInfo: 'merge:global command + code inspector',
  showSettings: 'redirect:/settings',
  showHelp: 'redirect:/help',
  showWelcome: 'merge:/investigate onboarding',
  showLearn: 'redirect:/learn',
  showGlossary: 'merge:/learn',
  showTerm: 'merge:/learn',
  showSampleGuide: 'merge:/learn + /investigate onboarding',

  showTools: 'merge:/advanced + contextual actions',
  showDecompiler: 'merge:/function/:address/pseudocode',
  showCfg: 'merge:/function/:address/flow',
  showCallGraphPanel: 'merge:/function/:address/calls',
  showTypes: 'merge:/function/:address/overview',
  showStructRecover: 'merge:/explorer/data + /function/:address/overview',
  showStructs: 'merge:/explorer/data + /advanced',
  showCxxClasses: 'merge:/explorer/classes',
  showRename: 'merge:function context action',
  showComment: 'merge:function/code context action',
  showNotes: 'merge:/results + /advanced',
  showLinkage: 'merge:/explorer/external',
  showGlobals: 'merge:/explorer/data',
  showPatches: 'merge:/advanced + code context action',
  showPatchEditor: 'merge:code context action',
  showDebugger: 'merge:/function/:address/runtime',
  showScript: 'redirect:/advanced',
  showPlugins: 'redirect:/advanced',
  showIl2cpp: 'merge:/explorer/classes + /advanced',
});

export function createActionRegistry() {
  const actions = new Map();
  return {
    register(id, action) {
      if (!id || typeof action !== 'function') throw new TypeError('action requires id and function');
      if (actions.has(id)) throw new Error('duplicate action: ' + id);
      actions.set(id, action);
      return action;
    },
    run(id, ...args) {
      const action = actions.get(id);
      if (!action) throw new Error('unknown action: ' + id);
      return action(...args);
    },
    has(id) { return actions.has(id); },
    ids() { return Array.from(actions.keys()); },
  };
}
