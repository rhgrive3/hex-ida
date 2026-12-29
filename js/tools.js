import { prettyName } from './rtti.js';
import { installFunctionAnalysisPresentation } from './ui/function-analysis-presentation.js';
import { Sheet, el, button, list, groupRow, tapRow, toast, noteBox } from './ui.js';
import { isMangled, readableName } from './rtti.js';
import { pick } from './i18n.js';

let _toolsBasePromise = null;
function loadToolsBase() {
  if (!_toolsBasePromise) {
    const pending = import('./tools-base.js').catch((err) => {
      if (_toolsBasePromise === pending) _toolsBasePromise = null;
      throw err;
    });
    _toolsBasePromise = pending;
  }
  return _toolsBasePromise;
}


function install(app) {
  installFunctionAnalysisPresentation(app);
}

function isCanonicalPresentation(result) {
  return result?.presentationProjection?.canonical === true
    && result?.presentationProjection?.analysisAuthority === 'AnalysisQueryAPI';
}


function relationAddress(value) {
  const candidate = value?.addr ?? value?.address ?? value?.functionAddress
    ?? value?.caller ?? value?.callee ?? value?.target ?? value;
  if (candidate == null || typeof candidate === 'boolean') return null;
  if (typeof candidate === 'string' && !candidate.trim()) return null;
  try { return BigInt(candidate); } catch { return null; }
}

function labelFor(app, address) {
  return app?.symbols?.nameAt?.(address)
    ?? app?.symbols?.label?.(address)
    ?? `sub_${address.toString(16).toUpperCase()}`;
}

function stale(error) {
  return error?.name === 'AnalysisSnapshotStaleError'
    || error?.code === 'ANALYSIS_SNAPSHOT_STALE';
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error(signal.reason == null ? 'Operation aborted' : String(signal.reason));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  throw error;
}

async function freshSnapshotOperation(app, operation, options = {}) {
  const api = app?.analysisQueries;
  if (!api) throw new Error('AnalysisQueryAPI is unavailable');
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    throwIfAborted(options.signal);
    const snapshot = await api.snapshot(options);
    try {
      const value = await operation(api, snapshot);
      throwIfAborted(options.signal);
      return value;
    }
    catch (error) {
      last = error;
      if (!stale(error) || attempt > 0) throw error;
    }
  }
  throw last ?? new Error('analysis-query-retry-exhausted');
}

function reasonText(result) {
  return result?.status?.reason ? pick(`（${result.status.reason}）`, ` (${result.status.reason})`) : '';
}

function confidenceMark(confidence) {
  const value = Number(confidence ?? 0);
  const count = value >= 0.85 ? 3 : value >= 0.6 ? 2 : value > 0 ? 1 : 0;
  return ['', pick('確度 低', 'Low'), pick('確度 中', 'Medium'), pick('確度 高', 'High')][count];
}

export function currentFunctionAddr(app) {
  const sym = app.symbols;
  const row = app.viewer ? app.viewer.selectedRow : -1;
  const region = app.store.get('currentRegion');
  if (region && row >= 0) {
    const addr = app.viewer?.rowAddress ? app.viewer.rowAddress(row) : null;
    if (addr == null) return null;
    const fn = sym && sym.functionCount ? sym.functionAt(addr) : null;
    if (fn) return fn.start;
    // A middle row of a function whose end is unproven: use the containing start.
    return (sym && sym.functionCount ? sym.functionStartAt?.(addr) : null) ?? addr;
  }
  if (app.semantic && app.semantic.result) return app.semantic.result.startAddr;
  const list2 = sym && sym.functionCount ? sym.functionList(app.codeRegion(), 1) : [];
  return list2.length ? list2[0].addr : null;
}

export async function modelOf(app, addr) {
  const base = await loadToolsBase();
  return base.modelOf(app, addr);
}

export function parseDebuggerArgument(value) {
  const raw = String(value ?? '');
  if (!raw || raw !== raw.trim() || !/^-?(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(raw)) {
    return { ok: false, value: null, error: pick('10 進整数または 0x 付きの 16 進整数を入力してください。', 'Enter a decimal integer or a 0x-prefixed hex integer.') };
  }
  try { return { ok: true, value: /^-0[xX]/.test(raw) ? -BigInt(raw.slice(1)) : BigInt(raw), error: null }; }
  catch { return { ok: false, value: null, error: pick('整数として読み取れません。', 'Could not parse as an integer.') }; }
}

export { prettyName };

export function fullName(name) {
  if (!name) return name;
  return isMangled(name) ? readableName(name) : name;
}

function analysisToolsFunctionAddr(app, { requireVisible = false } = {}) {
  // REG-DEBUGGER-VISIBLE-TARGET (workbench-columns.browser.mjs): a function
  // route can show B while the hidden assembly listing still selects A.
  const registry = globalThis.window?.__hexUi?.actions;
  const target = registry?.has?.('function.visible-target')
    ? registry.run('function.visible-target', app)
    : undefined;
  // REG-DEBUGGER-ROUTE-WITHOUT-TARGET (debugger-scope.browser.mjs):
  // Advanced has no displayed function. Its hidden listing may still name A
  // after the user inspected B; never use it to choose what to step through.
  if (requireVisible && registry?.has?.('function.visible-target')) return target ?? null;
  return target === undefined ? currentFunctionAddr(app) : target;
}

function needFunction(app) {
  const address = analysisToolsFunctionAddr(app);
  if (address == null) {
    toast(pick('先に関数を選択してください（「関数」一覧から選ぶか、命令をタップします）。', 'Select a function first (from Functions or by tapping an instruction).'));
    return null;
  }
  return address;
}

const base = {
  get showTypes() { return (async (...args) => (await loadToolsBase()).showTypes(...args)); },
  get showStructRecover() { return (async (...args) => (await loadToolsBase()).showStructRecover(...args)); },
  get showDecompiler() { return (async (...args) => (await loadToolsBase()).showDecompiler(...args)); },
  get showCfg() { return (async (...args) => (await loadToolsBase()).showCfg(...args)); },
  get showDebugger() { return (async (...args) => (await loadToolsBase()).showDebugger(...args)); },
  get showRename() { return (async (...args) => (await loadToolsBase()).showRename(...args)); },
  get showLinkage() { return (async (...args) => (await loadToolsBase()).showLinkage(...args)); },
  get showGlobals() { return (async (...args) => (await import('./ui/tools/globals.js')).showGlobals(...args)); },
  get showCxxClasses() { return (async (...args) => (await loadToolsBase()).showCxxClasses(...args)); },
  get showIl2cpp() { return (async (...args) => (await loadToolsBase()).showIl2cpp(...args)); },
  get showPatches() { return (async (...args) => (await loadToolsBase()).showPatches(...args)); },
  get showNotes() { return (async (...args) => (await loadToolsBase()).showNotes(...args)); },
  get showStructs() { return (async (...args) => (await loadToolsBase()).showStructs(...args)); },
  get showScript() { return (async (...args) => (await loadToolsBase()).showScript(...args)); },
  get showPlugins() { return (async (...args) => (await loadToolsBase()).showPlugins(...args)); },
  currentFunctionAddr,
};

/*
 * 「解析」: only the tools that have no other home.
 *
 * Automatic analysis is the 結果 screen, goal search is 調べる, and pseudo-C,
 * flow and calls are function tabs; naming is the function ••• menu and N.
 * Listing them here again made a second, differently worded map of the same
 * places, so this sheet keeps the rest, in plain words and without the
 * 事実/推定 badges (those describe results, not menu items).
 */
export function showTools(app) {
  install(app);
  const sheet = new Sheet(pick('解析', 'Analysis Tools'));
  sheet.root.classList.add('sheet-inspector', 'nt-tools');
  const address = analysisToolsFunctionAddr(app);

  const rowIn = (container) => (label, sub, action) => container.append(tapRow(label, {
    sub, right:'›',
    onTap:() => { sheet.close(); action(); },
  }));
  const withFn = (action) => () => {
    const target = needFunction(app);
    if (target != null) action(target);
  };

  const perFunction = list();
  const functionGroup = groupRow(pick('表示中の関数', 'Current function'));
  if (address != null) {
    // The name belongs to the rows it applies to, not to a block of its own above them.
    const symbol = labelFor(app, BigInt(address));
    const name = el('span', 'nt-tools-name mono', prettyName(symbol));
    if (name.textContent !== symbol) name.title = symbol;
    functionGroup.append(' ', name);
  }
  perFunction.append(functionGroup);
  const functionRow = rowIn(perFunction);
  functionRow(pick('引数・戻り値・変数の型', 'Types & variables'), pick('使い方から推定した型の一覧。変数名は疑似Cで対象の変数を右クリックまたは長押しして変更できます。', 'Inferred types. To rename a variable, right-click or long-press its name in Pseudocode.'), withFn((a) => showTypes(app, a)));
  functionRow(pick('構造体を推定', 'Recover struct layout'), pick('メモリの読み書きから中身を推定', 'Rebuild fields from accesses such as [x0, #0x20].'), withFn((a) => showStructRecover(app, a)));
  const debuggerTarget = () => analysisToolsFunctionAddr(app, { requireVisible:true });
  functionRow(pick('デバッガ（ステップ実行）', 'Step through (debugger)'), debuggerTarget() == null
    ? pick('対象の関数を一覧から選択', 'Choose a function from the index first.')
    : pick('1 命令ずつ実行して変化を確認', 'Run it in the browser and watch registers and memory.'), () => {
    const target = debuggerTarget();
    if (target != null) { base.showDebugger(app, target); return; }
    const registry = globalThis.window?.__hexUi?.actions;
    if (registry?.has?.('navigate.explorer')) registry.run('navigate.explorer');
    toast(pick('関数を選び、「実行」タブからデバッガを開いてください。', 'Choose a function, then open the debugger from its Run tab.'));
  });
  sheet.body.append(perFunction);

  const whole = list();
  whole.append(groupRow(pick('ファイル全体', 'Whole binary')));
  const wholeRow = rowIn(whole);
  wholeRow(pick('文字列を機能ごとに見る', 'Strings by feature'), pick('通信や保存などに分類', 'Strings grouped by feature, as starting clues.'), () => app.openFeatures());
  wholeRow(pick('インポートとライブラリ', 'Imports & libraries'), pick('インポート関数と依存ライブラリ', 'Functions and libraries the binary imports.'), () => base.showLinkage(app));
  wholeRow(pick('グローバル変数', 'Global variables'), pick('複数の関数が使う共有データ', 'Shared data used by many functions.'), () => base.showGlobals(app));
  wholeRow(pick('C++ のクラス（RTTI / vtable）', 'C++ classes (RTTI / vtable)'), pick('残っている型情報からクラスを復元', 'Classes recovered from leftover type information.'), () => base.showCxxClasses(app));
  wholeRow(pick('Unity（IL2CPP）の名前を戻す', 'Restore Unity (IL2CPP) names'), pick('global-metadata.dat から復元', 'Recover C# names from global-metadata.dat.'), () => base.showIl2cpp(app));
  sheet.body.append(whole);

  const work = list();
  work.append(groupRow(pick('書き換え・保存・自動化', 'Patch, saved work & automation')));
  const workRow = rowIn(work);
  workRow(pick('パッチの一覧', 'Patches'), pick('変更の確認と新しいファイルへの保存', 'Review edits and save them as a new file.'), () => base.showPatches(app));
  workRow(pick('保存した名前とメモ', 'Saved names & notes'), pick('一覧、書き出し、読み込み', 'View, export and import your names and notes.'), () => base.showNotes(app));
  workRow(pick('定義済み構造体', 'Custom structs'), pick('一覧と C ヘッダ（.h）の書き出し', 'Your structs, and export as a C header.'), () => base.showStructs(app));
  workRow(pick('スクリプト（自動化）', 'Scripting (automation)'), pick('JavaScript で反復作業を自動化', 'Repeat a task with JavaScript.'), () => base.showScript(app));
  workRow(pick('プラグイン', 'Plugins'), pick('JavaScript の追加機能を実行', 'Load and run extensions.'), () => base.showPlugins(app));
  sheet.body.append(work);
}

export async function showDecompiler(app, ...args) {
  install(app);
  return base.showDecompiler(app, ...args);
}

export async function showCfg(app, ...args) {
  install(app);
  return base.showCfg(app, ...args);
}

export function functionAnalysisUiRoute(app) {
  const arch = String(app?.store?.get?.('architecture') || 'unknown').toLowerCase();
  if (arch === 'arm64' || arch === 'arm64e' || arch === 'aarch64') {
    return { route: 'legacy' };
  }
  if (arch === 'x86_64' || arch === 'riscv64') {
    if (typeof app?.backend?.analyzeSemanticFunction === 'function') {
      return { route: 'canonical' };
    }
    return { route: 'unsupported' };
  }
  return { route: 'unsupported' };
}

export async function showTypes(app, addr, ...args) {
  install(app);
  const route = functionAnalysisUiRoute(app);
  if (route.route === 'unsupported') {
    const sheet = new Sheet(pick('引数・戻り値・変数', 'Types & variables'), { size: 'inspector' });
    sheet.body.append(noteBox(pick(
      'このアーキテクチャでは検証可能な型情報にまだ対応していません。ARM64 向けの旧推論を流用した型生成は行いません。',
      'No verified type projection is available for this architecture yet. Legacy ARM64 heuristics are not reused here.',
    )));
    return;
  }
  const result = route.route === 'canonical' ? { presentationProjection: { canonical: true, analysisAuthority: 'AnalysisQueryAPI' } } : null;
  if (!isCanonicalPresentation(result)) return base.showTypes(app, addr, ...args);

  const epoch = app.backend?.gen;
  const sliceIndex = app.store?.get?.('sliceIndex');
  const controller = new AbortController();
  let closed = false;
  const sheet = new Sheet(pick('引数・戻り値・変数', 'Types & variables'), {
    size: 'inspector',
    onClose: () => {
      closed = true;
      controller.abort('types-sheet-closed');
    },
  });
  const isCurrent = () => !closed && !controller.signal.aborted && sheet.root.isConnected !== false
    && epoch === app.backend?.gen && sliceIndex === app.store?.get?.('sliceIndex');
  const status = el('div', 'hint', pick('型情報を同じ解析スナップショットから確認しています…', 'Checking type information from the analysis snapshot…'));
  sheet.body.append(status);
  try {
    const queried = await freshSnapshotOperation(app, (api, snapshot) =>
      api.types(snapshot, { functionId:addr }, { offset:0, limit:600 }, { signal: controller.signal }), { signal: controller.signal });
    if (!isCurrent()) return;
    status.remove();
    if (queried?.completeness === 'unsupported' || queried?.value == null) {
      sheet.body.append(noteBox(pick(
        `このアーキテクチャでは検証可能な型情報にまだ対応していません${reasonText(queried)}。` +
        'ARM64 向けの旧推論を流用した型生成は行いません。',
        `No verified type projection is available for this architecture yet${reasonText(queried)}. Legacy ARM64 heuristics are not reused here.`,
      )));
      return;
    }
    const value = queried.value;
    const argsList = list();
    const functionArgs = Array.isArray(value.args) ? value.args : [];
    if (!functionArgs.length) argsList.append(tapRow(pick('検証できる引数型はありません', 'No verified argument types'), { disabled:true }));
    for (const arg of functionArgs) {
      const type = String(arg.type ?? arg.name ?? 'unknown');
      const index = Number.isSafeInteger(arg.index) ? arg.index + 1 : '?';
      const why = Array.isArray(arg.why) ? arg.why.map((x) => x?.why ?? x).filter(Boolean).join(' / ') : '';
      argsList.append(tapRow(`${type}  a${index}`, {
        sub:[arg.reg ? pick(`レジスタ ${arg.reg}`, `Register ${arg.reg}`) : '', why].filter(Boolean).join(' · '),
        right:confidenceMark(arg.conf ?? arg.confidence), disabled:true,
      }));
    }
    sheet.body.append(el('div', 'sec-title', pick('受け取っているもの（引数）', 'Arguments')), argsList);

    if (value.ret) {
      const ret = list();
      ret.append(tapRow(String(value.ret.type ?? 'unknown'), {
        sub:Array.isArray(value.ret.why) ? value.ret.why.map((x) => x?.why ?? x).filter(Boolean).join(' / ') : '',
        right:confidenceMark(value.ret.conf ?? value.ret.confidence), disabled:true,
      }));
      sheet.body.append(el('div', 'sec-title', pick('戻り値', 'Return value')), ret);
    }
    const locals = Array.isArray(value.locals) ? value.locals : [];
    if (locals.length) {
      const localList = list();
      for (const local of locals.slice(0, 60)) {
        localList.append(tapRow(String(local.type ?? 'unknown'), {
          sub:String(local.slot ?? local.name ?? ''),
          right:confidenceMark(local.conf ?? local.confidence), disabled:true,
        }));
      }
      sheet.body.append(el('div', 'sec-title', pick('ローカル変数', 'Local variables')), localList);
    }
    sheet.body.append(noteBox(pick('ここには根拠が確認された型情報のみを表示しています。', 'Only types backed by AnalysisQueryAPI evidence are shown here.')));
  } catch (error) {
    if (closed || controller.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || !isCurrent()) return;
    status.textContent = pick(`型情報を取得できませんでした: ${error?.message || error}`, `Could not load type information: ${error?.message || error}`);
  }
}

export async function showStructRecover(app, addr, ...args) {
  install(app);
  const route = functionAnalysisUiRoute(app);
  if (route.route === 'unsupported') {
    const sheet = new Sheet(pick('構造体を推定', 'Recover struct layout'), { size: 'inspector' });
    sheet.body.append(noteBox(pick(
      'このアーキテクチャでは、検証可能な構造体復元にまだ対応していません。ARM64 向けの旧モデルによる推測生成は行いません。',
      'Typed query projection for struct recovery is not yet available for this architecture. Legacy ARM64 heuristics are not reused here.',
    )));
    return;
  }
  const result = route.route === 'canonical' ? { presentationProjection: { canonical: true, analysisAuthority: 'AnalysisQueryAPI' } } : null;
  if (!isCanonicalPresentation(result)) return base.showStructRecover(app, addr, ...args);
  const sheet = new Sheet(pick('構造体を推定', 'Recover struct layout'), { size: 'inspector' });
  sheet.body.append(noteBox(pick(
    'この関数は標準の意味解析経路で解析されていますが、構造体復元にまだ対応していません。ARM64 向けの旧モデルによる推測生成は行いません。',
    'This function uses the canonical Semantic-v2 pipeline, but typed query projection for struct recovery is not yet available. Legacy ARM64 heuristics are not reused here.',
  )));
}

export async function buildQueryCallGraph(app, center, depth, options = {}) {
  const signal = options.signal ?? null;
  return freshSnapshotOperation(app, async (api, snapshot) => {
    const limit = depth >= 3 ? 4 : 8;
    const nodes = new Map();
    const edges = new Map();
    const addNode = (address, kind) => {
      const id = address.toString();
      if (!nodes.has(id)) nodes.set(id, {
        id, title:null, lines:[labelFor(app, address)], kind, addr:address,
      });
      return id;
    };
    const addEdge = (from, to) => edges.set(`${from}>${to}`, { from, to, kind:'call' });
    addNode(center, 'entry');

    const walk = async (direction) => {
      let frontier = new Map([[center.toString(), center]]);
      const visited = new Set();
      for (let level = 0; level < depth && frontier.size; level++) {
        throwIfAborted(signal);
        const next = new Map();
        for (const current of frontier.values()) {
          throwIfAborted(signal);
          const key = current.toString();
          if (visited.has(key)) continue;
          visited.add(key);
          const result = direction === 'caller'
            ? await api.callers(snapshot, current, { offset:0, limit }, { signal })
            : await api.callees(snapshot, current, { offset:0, limit }, { signal });
          if (result?.completeness === 'unsupported') continue;
          for (const item of result?.value || []) {
            const address = relationAddress(item);
            if (address == null) continue;
            const addressKey = address.toString();
            addNode(address, direction);
            if (direction === 'caller') addEdge(addressKey, key);
            else addEdge(key, addressKey);
            if (!visited.has(addressKey)) next.set(addressKey, address);
          }
        }
        frontier = next;
      }
    };

    await walk('caller');
    await walk('callee');
    return { nodes:[...nodes.values()], edges:[...edges.values()] };
  }, { signal });
}

export async function showCallGraphPanel(app, addr) {
  const epoch = app.backend?.gen;
  const sliceIndex = app.store?.get?.('sliceIndex');
  let drawController = null;
  let currentGraph = null;
  let closed = false;
  const disposeCurrentGraph = () => {
    currentGraph?.dispose?.();
    currentGraph = null;
  };
  const sheet = new Sheet(pick('コールグラフ', 'Call graph'), {
    size:'full',
    onClose:() => {
      closed = true;
      drawController?.abort('call-graph-sheet-closed');
      disposeCurrentGraph();
    },
  });
  const isCurrent = () => !closed && sheet.root.isConnected !== false
    && epoch === app.backend?.gen && sliceIndex === app.store?.get?.('sliceIndex');
  const status = el('div', 'hint', pick('解析データから呼び出し関係を集計しています…', 'Collecting call relationships from AnalysisQueryAPI…'));
  const host = el('div', 'graph-host');
  // REG-10194-GRAPH-SHEET: a content-sized host left the lower node
  // underneath the zoom overlay despite an empty full-height sheet.
  sheet.body.classList.add('call-graph-body');
  sheet.body.append(status, host);
  let depth = 1;
  let drawSerial = 0;
  const chips = el('div', 'chips inline');
  for (const value of [1, 2, 3]) {
    chips.append(button(pick(`${value} 段`, `${value} hops`), `chip${value === 1 ? ' on' : ''}`, (event) => {
      depth = value;
      for (const child of chips.children) child.classList.remove('on');
      event.currentTarget.classList.add('on');
      void draw();
    }));
  }
  const { renderGraph, graphLegend } = await import('./graphview.js');
  if (closed || !sheet.root.isConnected) return;
  sheet.body.append(chips, graphLegend('call'));

  async function draw() {
    if (closed || !sheet.root.isConnected) return;
    drawController?.abort('call-graph-depth-changed');
    const controller = new AbortController();
    drawController = controller;
    const serial = ++drawSerial;
    status.textContent = pick('解析データから呼び出し関係を集計しています…', 'Collecting call relationships from AnalysisQueryAPI…');
    try {
      const graph = await buildQueryCallGraph(app, BigInt(addr), depth, { signal:controller.signal });
      if (!isCurrent() || controller.signal.aborted || serial !== drawSerial) return;
      status.textContent = pick(`${graph.nodes.length} 関数 · ノードを押すとその関数を開きます`, `${graph.nodes.length} functions · tap a node to open it`);
      for (const node of graph.nodes) {
        node.onTap = () => { sheet.close(); app.openFunctionReport(node.addr); };
      }
      disposeCurrentGraph();
      currentGraph = renderGraph(graph.nodes, graph.edges, {});
      host.replaceChildren(currentGraph);
    } catch (error) {
      if (!isCurrent() || controller.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || serial !== drawSerial) return;
      status.textContent = pick(`呼び出し関係を取得できませんでした: ${error?.message || error}`, `Could not load call relationships: ${error?.message || error}`);
      disposeCurrentGraph();
      host.replaceChildren();
    }
  }
  void draw();
}

export async function showDebugger(app, ...args) {
  install(app);
  const base = await loadToolsBase();
  return base.showDebugger(app, ...args);
}

export async function showRename(app, ...args) {
  const base = await loadToolsBase();
  return base.showRename(app, ...args);
}

export async function showComment(app, ...args) {
  const base = await loadToolsBase();
  return base.showComment(app, ...args);
}

export async function showNotes(app, ...args) {
  const base = await loadToolsBase();
  return base.showNotes(app, ...args);
}

export async function showPatches(app, ...args) {
  const base = await loadToolsBase();
  return base.showPatches(app, ...args);
}

export async function showPatchEditor(app, ...args) {
  const base = await loadToolsBase();
  return base.showPatchEditor(app, ...args);
}

export async function quickPatchAt(app, ...args) {
  const base = await loadToolsBase();
  return base.quickPatchAt(app, ...args);
}

export async function stagePatchText(app, ...args) {
  const base = await loadToolsBase();
  return base.stagePatchText(app, ...args);
}

export async function revertPatchAt(app, ...args) {
  const base = await loadToolsBase();
  return base.revertPatchAt(app, ...args);
}

export async function showStructs(app, ...args) {
  const base = await loadToolsBase();
  return base.showStructs(app, ...args);
}

export async function showCxxClasses(app, ...args) {
  const base = await loadToolsBase();
  return base.showCxxClasses(app, ...args);
}

export async function showLinkage(app, ...args) {
  const base = await loadToolsBase();
  return base.showLinkage(app, ...args);
}

export async function showGlobals(app, ...args) {
  const mod = await import('./ui/tools/globals.js');
  return mod.showGlobals(app, ...args);
}

export async function showScript(app, ...args) {
  const base = await loadToolsBase();
  return base.showScript(app, ...args);
}

export async function showPlugins(app, ...args) {
  const base = await loadToolsBase();
  return base.showPlugins(app, ...args);
}

export async function showIl2cpp(app, ...args) {
  const base = await loadToolsBase();
  return base.showIl2cpp(app, ...args);
}

