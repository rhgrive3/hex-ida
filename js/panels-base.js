/*
 * Design philosophy: 「証拠の地図帳」。結果の根拠・関係・次の行動を
 * 一画面の中で接続し、同じ機能への入口を重複させない。
 *
 * シート（下から出てくる画面）とダイアログ。
 *
 *   ファイル情報 / セクション / 構造 / 関数 / 文字列 / ジャンプ / 検索 /
 *   命令の詳細 / 関数の要約 / 参照元 / 設定 / ヘルプ / 学習 / 用語集
 *
 * どれも store を読んで app を呼び返すだけで、worker や Capstone には触らない。
 */
import { capturePanelSliceIndex } from './ui/panels/binary-snapshot.js';
import { icon } from './ui/icons.js';
import { observeNavigationAnalysis } from './ui/function-analysis-presentation.js';
import { recordFallback } from './core/wasm-telemetry.js';
import { lruGet, lruSet } from './cache/lru.js';
import { MAX_BOOKMARK_NOTE_UNITS } from './cache/delta-session.js';
import { guardBookmarkMutation } from './ui/bookmark-admission.js';
import { attachTouchLongPress } from './ui/primitives.js';
import { regionContainingAddress, isUnmappedFileRegion, fileBackedRegionForAddress, regionHasFileBackedBytesAt } from './binary/region-lookup.js';
import {
  Sheet, tagOpenSheet, el, button, list, groupRow, kvRow, tapRow, toast, reportAppearanceSave, copyText, alertDialog, menu,
  heading, para, codeBlock, noteBox, bullets, termChips, block, bigValue, disclosure, userError,
} from './ui.js';
import { addrHex, addrText, sizeText, parseAddress, parseHexPattern, evidenceExcerpt } from './format.js';
import { rangeCopyMenu } from './rangecopy.js';
import { askAiMenuItem, instructionAiItems, stringAiItems } from './ai/interaction/contextual.js';
import { t, isJa, pick } from './i18n.js';
import { explain, operandNotes, categoryLabel, isBranch, isCall } from './arm64.js';
import { supportsBeginnerInstructionNotes, variableInstructionNote } from './viewer/architecture-presentation.js';
import { GLOSSARY, searchGlossary } from './glossary.js';
import { CHAPTERS, codeLines, loadProgress } from './learn.js';
import { persistLessonProgress } from './ui/lesson-progress.js';
import { analyzeFunctionCached, describeFunction, supportsArm64SemanticAnalysis } from './analyze.js';
import { canVerifyPinpointWithWasm, makePinpointAnalyzer, makePinpointAccessScanner } from './ui/pinpoint-runtime.js';
import { cxxMemberIndexForApp, recoverCxxMembersForQuery } from './analysis/query/app-adapter.js';
import { cxxRecoveryMadeProgress } from './analysis/cxx/query-recovery.js';
import { appendJevAlternativeAction } from './ui/jev-advisory.js';
import { showXrefs } from './ui/panels/navigation.js';
import { showField } from './ui/panels/field-access.js';
export { showXrefs, showField };
import { levelOf } from './blocks.js';
import {
  functionStory, blockTitle, blockHeading, blockSummary, roleTag, buildOverlay,
  confidenceText, evidenceText, describeValue,
} from './narrate.js';
import { classifyFeaturesAndEngineAsync, featureLabelOf } from './features.js';
import { createFeatureScanner } from './analysis/auto-summary-wasm.js';
import { engineRequired, getEngineMode } from './core/hex-engine-bridge.js';
import { SAMPLE_GUIDE } from './sample.js';
import { GOALS, goalFromPreset, parseGoal, goalLabel } from './goals.js';
import { rankCandidates, breakdown, reasonKind } from './rank.js';
import { vendorsOf, vendorOf } from './vendors.js';
import { buildFunctionReport } from './report.js';
import { outline } from './cfg.js';
import { traceForward, regKeyOf, findValueUpdates } from './dataflow.js';
import { irFor, readModifyWrite, OP as IR_OP } from './ir.js';
import { causalChain } from './slice.js';
import { flowStepText, flowElidedText } from './narrate.js';
import { compileGoal, describeQuery } from './goalc.js';
import {
  starsText, reasonText, certaintyWord, factText, inferenceText, unknownText,
  nextStepText, updateLines, useText, shapeText, roleLabel,
  findingTitle, findingWhy, notableReasonText, autoStepText,
  typeWord, placeName, oneLiner, whatItDoes, changeVerb,
  verdictText, verdictLead, missingText, proofText, factorText, probabilityText,
  fnRoleTitle, fnRoleShort, fnRoleLead, fnRoleTargetLine, fnRoleAlternative, fnRoleTopicLine,
  roleProofText, roleMissingText,
} from './narrate.js';
import { autoAnalyze, autoNextSteps } from './auto.js';
import { buildWasmAnalysisInputs } from './analysis/wasm-input-builder.js';
import { plainFieldName, ivarDisplayName } from './fields.js';
import { cxxVirtualMethods, methodCodeAddress, objcClassMethods, swiftTypeMethods } from './class-methods.js';
import { findCxxClasses, shortName, readableName, demangleSwiftObjcBridgeName, cxxAbiFunctionIdentity } from './rtti.js';
import { pinpointField, pinpointLocation, pinpointFunction, pinpointWorkerStartup } from './pinpoint.js';
import { columnToOffset } from './schema.js';
import { VERDICT, pickWithFunction, pinStrength, verdictRank } from './evidence.js';
import { roleFromReport, sketchRole, changesValue, stringLookup } from './role.js';
import { describePurpose } from './purpose.js';
import {
  showTools, showDecompiler, showCfg, showCallGraphPanel, showTypes, showDebugger,
  showRename, showComment, showPatchEditor, showStructRecover, prettyName,
  quickPatchAt, revertPatchAt,
} from './tools.js';
import { inlinePatchRow } from './ui/inline-patch-entry.js';
import { virtualSlotWords } from './ui/inferred-name.js';
import { purposeText, changeText } from './narrate.js';
import { comprehensionHeadline, stepNote, sinkText } from './narrate.js';
import { stepText } from './comprehend.js';
import { render as renderExpr } from './expr.js';
import { callGraph, graphLegend, renderGraph } from './graphview.js';
import { functionViews, openFunctionView } from './ui/next-views.js';
import { buildGeminiPayload, streamGemini } from './gemini.js';
import { productDescriptor } from './platform/product-descriptor.js';

import { showFileInfo, showSections, showStructure } from './ui/panels/file.js';
export { showFileInfo, showSections, showStructure };
export { showJump, showSearch } from './ui/panels/navigation.js';

/* ── 関数の一覧 ──────────────────────────────────────────── */

export function showFunctions(app) {
  const region = app.store.get('currentRegion');
  if (!region) { toast(t('err.openFirst')); return; }
  let activeRequest = null;
  let closed = false;
  const sheet = new Sheet(t('functions.title'), {
    onClose: () => {
      closed = true;
      if (activeRequest?.requestId != null) app.backend.cancelSearch(activeRequest);
      activeRequest = null;
      app.backend.onScanProgress = null;
    },
  });

  const status = el('div', 'hint', '');
  const bar = el('div', 'progress');
  const fill = el('i');
  bar.append(fill);
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = t('functions.search');
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.spellcheck = false;
  field.append(input);
  const results = list();
  sheet.body.append(field, bar, status, results);

  let all = [];
  let nameLower = [];
  let addrHexLower = [];
  const setAll = (listData) => {
    all = listData;
    const len = all.length;
    nameLower = new Array(len);
    addrHexLower = new Array(len);
    for (let i = 0; i < len; i++) {
      const f = all[i];
      nameLower[i] = (f.name || '').toLowerCase();
      addrHexLower[i] = f.addr.toString(16);
    }
  };

  const render = () => {
    const q = input.value.trim().toLowerCase();
    let items = all;
    if (q) {
      const qHex = q.startsWith('0x') ? q.slice(2) : q;
      items = [];
      for (let i = 0; i < all.length; i++) {
        if (nameLower[i].includes(q) || addrHexLower[i].includes(qHex)) items.push(all[i]);
      }
    }
    results.replaceChildren();
    let shown = 0;
    const PAGE = 120;
    const more = tapRow(t('search.more'), { onTap: () => page() });
    const page = () => {
      more.remove();
      const frag = document.createDocumentFragment();
      const end = Math.min(items.length, shown + PAGE);
      for (; shown < end; shown++) {
        const f = items[shown];
        const sub = [addrHex(f.addr)];
        if (f.size != null && f.size > 0n) {
          sub.push(Number(f.size / 4n).toLocaleString() + pick(' 命令', ' instructions'));
        }
        frag.append(tapRow(f.name || t('functions.unnamed'), {
          sub: sub.join('  ·  '),
          onTap: () => { sheet.close(); app.goToFunction(f.addr); },
        }));
      }
      results.append(frag);
      if (shown < items.length) {
        more.replaceChildren();
        more.append(el('div', null, t('search.showMore', { n: Math.min(PAGE, items.length - shown) })));
        results.append(more);
      }
    };
    if (items.length) page();
    else results.append(tapRow(t('functions.none'), { disabled: true }));
  };

  input.addEventListener('input', render);

  const start = async () => {
    const sym = app.symbols;
    if (sym.functionCount > 0) {
      setAll(sym.functionList(region));
      fill.style.width = '100%';
      // REG-FUNCTION-COUNT-LABEL (tests/class-method-counts.test.mjs): this
      // list holds one section and at most 50,000 rows. Without the words, its
      // length read as the function count of the file.
      const inRegion = Math.max(all.length, Number(sym.functionCountIn?.(region)) || 0);
      const scope = pick(`「${region.name || addrHex(region.vmAddr)}」の関数 ${inRegion.toLocaleString()} 個`, `${inRegion.toLocaleString()} functions in ${region.name || addrHex(region.vmAddr)}`)
        + (inRegion > all.length ? pick(`（先頭 ${all.length.toLocaleString()} 個を表示）`, ` (first ${all.length.toLocaleString()} listed)`) : '');
      status.textContent = scope + pick('。', '. ') + (sym.guessed ? t('functions.hintNoSymbols') : t('functions.hintSymbols'));
      render();
      return;
    }
    // LC_FUNCTION_STARTS がない → 命令の並びから推測する（推測は app 側に一本化）
    status.textContent = t('functions.analyzing');
    try {
      const req = app.ensureFunctions(region, (p) => {
        if (closed || sheet.root.isConnected === false) return;
        updateScanProgress(fill, p);
      });
      activeRequest = req;
      const guessed = await req;
      if (activeRequest === req) activeRequest = null;
      if (closed || sheet.root.isConnected === false) return;
      fill.style.width = '100%';
      setAll(guessed.functionList(region));
      status.textContent = all.length ? t('functions.hintNoSymbols') : t('functions.none');
      render();
    } catch (err) {
      if (closed || sheet.root.isConnected === false || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return;
      status.textContent = '';
      alertDialog(t('search.failed'), userError(err));
    }
  };
  start();
}

/* ── 関数の要約 ──────────────────────────────────────────── */

export function showFunctionSummary(app, row) {
  const region = app.store.get('currentRegion');
  if (!region) return;
  const sym = app.symbols;
  const addr = app.viewer?.rowAddress?.(row) ?? (region.vmAddr + BigInt(row) * 4n);
  const architecture = String(
    app.store.get('architecture')
      ?? app.store.get('capability')?.architecture
      ?? ''
  ).trim().toLowerCase();
  const isVariable = app.viewer?.isVariableAsm?.() ?? false;
  if (isVariable || !supportsBeginnerInstructionNotes(architecture)) {
    if (app.router?.navigate) {
      app.router.navigate(`/function/${addr}/overview`);
      return;
    }
  }

  let startRow = row, endRow = row;
  let name = null;
  const fn = sym.functionCount ? sym.functionAt(addr) : null;
  if (fn && fn.start >= region.vmAddr) {
    startRow = Number((BigInt(fn.start) - BigInt(region.vmAddr)) / 4n);
    endRow = fn.end != null
      ? Math.min(app.viewer.totalRows - 1, Number((BigInt(fn.end) - BigInt(region.vmAddr)) / 4n) - 1)
      : app.viewer.totalRows - 1;
    name = sym.nameAt(fn.start);
  } else {
    // 関数の情報がないときは、前後の ret を目印に、ゆるく範囲を決める
    endRow = Math.min(app.viewer.totalRows - 1, row + 512);
  }

  const controller = new AbortController();
  const sheet = new Sheet(t('functions.summaryTitle'), {
    onClose: () => controller.abort('function-summary-closed'),
  });
  const box = progressBox(sheet.body, t('functions.analyzing'));

  const epoch = app.backend.gen;
  const sliceIndex = app.store?.get?.('sliceIndex');
  const isCurrent = () => sheet.root.isConnected !== false && epoch === app.backend.gen && sliceIndex === app.store?.get?.('sliceIndex');
  analyzeFunctionCached(app.backend, region, startRow, endRow, sym,
    (p) => {
      if (controller.signal.aborted || !isCurrent()) return;
      box.set({ done:p, all:1 });
    }, { architecture, signal: controller.signal })
    .then((res) => {
      if (controller.signal.aborted || !isCurrent()) return;
      box.done();
      applySemantic(app, region, res);
      renderFunctionSummary(app, sheet, res, name, region);
    })
    .catch((err) => {
      if (controller.signal.aborted || err?.name === 'AbortError' || !isCurrent()) return;
      box.done();
      alertDialog(t('search.failed'), userError(err));
    });
}

/**
 * 解析済みモデルをビューアの表示（帯と見出し）に反映する。
 * ビューアは表を引くだけで、解析は一切しない。
 */
export function applySemantic(app, region, res) {
  if (!res || !res.model) return;
  app.semantic = { regionId: region.id, model: res.model, result: res };
  app.viewer.setBlockOverlay(region.id, buildOverlay(res.model), res.model);
}

/** いま表示している行に対応する Semantic Block（なければ null）。 */
function semanticBlockAt(app, row) {
  const s = app.semantic;
  const region = app.store.get('currentRegion');
  if (!s || !region || s.regionId !== region.id) return null;
  return s.model.blockOfRow(row);
}

/* ── 関数を開いたら、まず日本語。次に処理。最後に ARM64。 ── */

function renderFunctionSummary(app, sheet, res, name, region) {
  const body = sheet.body;
  const model = res.model;

  const head = el('div', 'fn-head');
  head.append(el('div', 'fn-name', name || t('functions.unnamed')));
  head.append(el('div', 'fn-range mono',
    addrHex(res.startAddr) + ' – ' + addrHex(res.endAddr)));
  body.append(head);

  /*
   * 0. この関数の名前。`sub_100A3C0` のままでは何も分からないので、
   *    アプリの言葉で名指しし直す（役割）。ここだけ読めば用が足りるように。
   */
  try {
    const report = buildFunctionReport({
      model, region, symbols: app.symbols, name,
      fields: app.fields, owner: app.ownerOf(res.startAddr),
    });
    const role = roleFromReport(report, { apis: model.facts.apis });
    if (role) body.append(roleSection(app, role, sheet, region));
  } catch { recordFallback('panels-base:catch_L312'); }

  /* 1. 日本語 — 命令を一切見せずに「何をしているか」 */
  body.append(storySection(app, model, name, sheet));

  /* 2. 処理のまとまり */
  body.append(disclosure(pick('詳細を見る（処理のまとまり）', 'Show the steps in detail'), {
    build: (into) => into.append(blockListSection(app, model, sheet, region)),
  }));

  /* 3. ARM64 と数字 */
  body.append(disclosure(pick('ARM64 を見る（命令と数字）', 'Show the ARM64 details'), {
    build: (into) => into.append(rawSection(app, sheet, res, name, region)),
  }));

  const views = nextViewsRow(app, res.startAddr, { sheet, exclude: ['report'], primary: 'pseudocode' });
  if (views) body.append(views);

  const actions = el('div', 'detail-actions');
  actions.append(button(pick('この関数を呼んでいる場所', 'Find who calls this'), 'chip', () => {
    sheet.close();
    showXrefs(app, res.startAddr);
  }));
  body.append(actions);
}

/** 「この処理では、A → B → C しています」。最初に見せるのはこれ。 */
function storySection(app, model, name, sheet) {
  const wrap = el('div', 'story');
  const story = functionStory(model, name);

  wrap.append(el('div', 'story-head', story.headline));

  const lead = el('p', 'doc-p');
  lead.textContent = pick('この処理では、次のことをしています。', 'This routine does the following.');
  wrap.append(lead);

  const ol = el('ul', 'story-steps');
  story.steps.forEach((s, i) => {
    const li = el('li');
    li.append(el('i', null, String(i + 1) + '.'));
    li.append(el('span', null, s));
    ol.append(li);
  });
  wrap.append(ol);

  for (const line of story.purpose) wrap.append(para(line));

  const conf = el('span', 'conf lv-' + levelOf(story.confidence), confidenceText(story.confidence));
  wrap.append(conf);

  if (story.evidence.length) {
    wrap.append(el('div', 'blk-title', pick('この判断の根拠', 'What this is based on')));
    wrap.append(bullets(story.evidence));
  }
  wrap.append(para(pick(
    '※ ここに書いてあるのは、命令の並びから読み取れた範囲のことだけです。' +
    '根拠のない決めつけはしていません。分からないものは「分かりません」と書いています。',
    'Everything above comes from the instructions themselves. Nothing is asserted without evidence.'), 'sub'));
  void sheet;
  void app;
  return wrap;
}

/** 処理のまとまり一覧。タップでその行へ飛べる（処理 → ARM64 の道筋）。 */
function blockListSection(app, model, sheet, region) {
  const ul = list();
  if (!model.semantic.length) {
    ul.append(tapRow(pick('処理のまとまりを取り出せませんでした。', 'No steps could be extracted.'),
      { disabled: true }));
    return ul;
  }
  ul.append(groupRow(pick('処理のまとまり（' + model.semantic.length + '）',
    'Steps  (' + model.semantic.length + ')')));
  for (const b of model.semantic) {
    const lines = blockSummary(b, model);
    const rowEl = tapRow(blockHeading(b), {
      sub: (lines[0] || '') + '\n' +
        addrHex(region.vmAddr + BigInt(b.startRow) * 4n) +
        '  ·  ' + pick(b.instructions.length + ' 命令', b.instructions.length + ' instructions'),
      onTap: () => { sheet.close(); showBlockDetail(app, model, b, region); },
    });
    ul.append(rowEl);
  }
  if (model.truncated) {
    ul.append(tapRow(pick('※ 大きすぎるため、途中までを解析しています。',
      'Note: too large — only the first part was analysed.'), { disabled: true }));
  }
  return ul;
}

function jumpToRegionRow(app, region, row, { select = true } = {}) {
  if (region && app.store?.get?.('currentRegion') !== region) {
    app.selectRegion?.(region, { silent: true });
  }
  app.viewer.goToRow(row, 'third');
  if (select) app.viewer.select(row, false);
  app.viewer.mark(row);
}

/** ひとつの「処理」の詳細。ここで初めて ARM64 が出てくる。 */
export function showBlockDetail(app, model, b, region) {
  const sheet = new Sheet(blockTitle(b));
  const body = sheet.body;
  const addrOf = (row) => region.vmAddr + BigInt(row) * 4n;

  const head = el('div', 'det-head');
  head.append(el('div', 'det-addr mono', addrHex(addrOf(b.startRow)) + ' – ' + addrHex(addrOf(b.endRow))));
  head.append(el('div', 'sb-role', roleTag(b.role)));
  body.append(head);

  const what = block(t('detail.what'));
  what.append(el('div', 'det-title', blockTitle(b)));
  for (const line of blockSummary(b, model)) what.append(para(line));
  what.append(el('span', 'conf lv-' + b.level, confidenceText(b.confidence)));
  body.append(what);

  /* この処理が受け取っている値（Phase 6: レジスタの意味） */
  const known = (b.inputs || []).filter((i) => i.value && i.value.kind !== 'unknown');
  if (known.length) {
    const bi = block(pick('この処理が使っている値', 'Values this step uses'));
    const ul = list();
    for (const i of known.slice(0, 6)) ul.append(kvRow(i.reg, '', describeValue(i.value)));
    bi.append(ul);
    body.append(bi);
  }

  /* 根拠 */
  const evs = [];
  for (const e of b.evidence) {
    const text = evidenceText(e);
    if (text && !evs.includes(text)) evs.push(text);
  }
  if (evs.length) {
    const be = block(pick('根拠', 'Evidence'));
    be.append(bullets(evs.slice(0, 8)));
    body.append(be);
  }

  /* 呼び出し先へ辿る */
  if (b.calls.length) {
    const bc = list();
    bc.append(groupRow(pick('この中で呼んでいる処理', 'What it calls here')));
    for (const c of b.calls) {
      bc.append(tapRow(c.name || (c.target != null ? addrHex(c.target) : pick('行き先は実行時に決まります', 'resolved at run time')), {
        sub: c.target != null ? addrHex(c.target) : '',
        disabled: c.target == null,
        onTap: () => { sheet.close(); app.goToAddress(c.target, { announce: true }); },
      }));
    }
    body.append(bc);
  }

  /* 最後に ARM64 */
  body.append(disclosure(pick('ARM64 を見る', 'Show the ARM64'), {
    build: (into) => {
      const lines = b.instructions.map((i) =>
        addrText(addrOf(i.row)) + '  ' + i.mnemonic + (i.operands ? ' ' + i.operands : ''));
      into.append(codeBlock(lines));
    },
  }));

  const actions = el('div', 'detail-actions');
  actions.append(button(pick('この処理の先頭へ移動', 'Go to this step'), 'chip', () => {
    sheet.close();
    jumpToRegionRow(app, region, b.startRow);
  }));
  body.append(actions);
}

/** 既存の数字・呼び出し・ループ・文字列。いちばん奥に置く。 */
function rawSection(app, sheet, res, name, region) {
  const wrap = el('div');

  const story = block(t('fn.story'));
  for (const line of describeFunction(res, name)) story.append(para(line));
  wrap.append(story);

  /* 数字 */
  const ul = list();
  ul.append(kvRow(t('fn.instructions'), res.instructions.toLocaleString()));
  ul.append(kvRow(t('fn.size'), sizeText(Number(res.endAddr - res.startAddr) + 4)));
  ul.append(kvRow(t('fn.frame'), res.frameBytes > 0
    ? res.frameBytes + pick(' バイト', ' bytes') : t('fn.frameNone')));
  ul.append(kvRow(t('fn.memory'), t('fn.memoryN', { load: res.loads, store: res.stores })));
  ul.append(kvRow(t('fn.branches'), res.condBranches
    ? t('fn.branchesN', { n: res.condBranches }) : pick('なし', 'none')));
  ul.append(kvRow(t('fn.loops'), res.loops.length
    ? t('fn.loopsN', { n: res.loops.length }) : t('fn.loopsNone')));
  ul.append(kvRow(t('fn.returns'), String(res.returns)));
  wrap.append(ul);

  /* 呼び出している関数 */
  if (res.calls.length) {
    const seen = new Map();
    for (const c of res.calls) {
      const key = c.name || (c.target != null ? addrHex(c.target) : '?');
      if (!seen.has(key)) seen.set(key, { ...c, count: 0 });
      seen.get(key).count++;
    }
    const cul = list();
    cul.append(groupRow(t('fn.calls') + '  (' + seen.size + ')'));
    for (const [key, c] of seen) {
      cul.append(tapRow(key, {
        sub: c.target != null ? addrHex(c.target) : '',
        right: c.count > 1 ? '× ' + c.count : '',
        onTap: () => {
          if (c.target == null) return;
          sheet.close();
          app.goToAddress(c.target, { announce: true });
        },
      }));
    }
    wrap.append(cul);
  }

  /* ループの位置 */
  if (res.loops.length) {
    const lul = list();
    lul.append(groupRow(t('fn.loops')));
    for (const l of res.loops.slice(0, 20)) {
      lul.append(tapRow(addrHex(l.to) + ' ← ' + addrHex(l.from), {
        sub: pick('ここへ戻って繰り返しています', 'jumps back here to repeat'),
        onTap: () => { sheet.close(); app.goToAddress(l.to, { announce: true }); },
      }));
    }
    wrap.append(lul);
  }

  /* 指している文字列 */
  if (res.stringRefs.length) {
    const sul = list();
    sul.append(groupRow(pick('この関数が指しているデータ', 'Data this function points at')));
    wrap.append(sul);
    const seen = new Set();
    let shown = 0;
    for (const r of res.stringRefs) {
      if (shown >= 24) break;
      const key = r.addr.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      shown++;
      const rowEl = tapRow(addrHex(r.addr), {
        sub: pick('読み込み中…', 'loading…'),
        onTap: () => { sheet.close(); app.goToAddress(r.addr, { announce: true }); },
      });
      sul.append(rowEl);
      app.backend.readAt(r.addr, 120, true).then((got) => {
        const subEl = rowEl.querySelector('.sub');
        if (!subEl) return;
        if (got.found && got.text) subEl.textContent = '"' + got.text + '"';
        else if (got.found) subEl.textContent = got.region;
        else subEl.textContent = pick('（このファイルの外）', '(outside the file)');
      }).catch(() => {});
    }
  }

  void region;
  return wrap;
}

/* ── 機能から探す ────────────────────────────────────────────
   関数が 1 万個あるファイルで「この関数は何をしているか」だけ分かっても、
   ゲームのどこの処理かは分からない。逆から辿るための入口をここに置く。

     機能 → その機能の言葉（文字列）→ 使っている場所 → 関数 → 意味 */

function updateScanProgress(fill, progress) {
  if (!progress.all) return;
  fill.style.width = Math.min(100, Math.round((progress.done / progress.all) * 100)) + '%';
}

function featureCount(group) {
  const n = group.items.length;
  return pick(n + ' 件表示 / ' + group.matched + ' 件', n + ' shown / ' + group.matched + ' matched');
}

export function showFeatures(app) {
  const info = app.store.get('fileInfo');
  if (!info) { toast(t('err.openFirst')); return; }
  const isCurrentSlice = capturePanelSliceIndex(app);
  const controller = new AbortController();
  let activeRequest = null;
  const sheet = new Sheet(pick('機能から探す', 'Find by feature'), {
    onClose: () => {
      controller.abort('features-sheet-closed');
      if (activeRequest?.requestId != null) app.backend.cancelSearch(activeRequest);
      activeRequest = null;
      app.backend.onScanProgress = null;
    },
  });

  const status = el('div', 'hint', pick(
    'アプリ内の文字列を集計し、機能ごとに分類します。少々お待ちください。',
    'Collecting the words inside the app and grouping them by feature…'));
  const bar = el('div', 'progress');
  const fill = el('i');
  bar.append(fill);
  const body = el('div');
  sheet.body.append(bar, status, body);

  const render = (index) => {
    bar.remove();
    body.replaceChildren();

    // REG-ENGINE-MONO: a cached engine guess is not a category definition.
    // Keep this list about the scanned strings and label it in the current language.
    status.textContent = pick(
      '知りたい機能を選ぶと、その機能に関係のありそうな言葉が並びます。' +
      '言葉を選ぶと、それを使っている場所＝その機能を担当している関数にたどり着けます。',
      'Pick a feature, then a word, then the code that uses it.');

    const ul = list();
    status.textContent += ' ' + pick(index.count + ' 件の文字列を走査しました。同じ文字列が複数の分類に入るため、分類の合計は走査件数と異なることがあります。各分類は最大 200 件表示します。',
      index.count + ' strings scanned. Groups can overlap, so their counts may not add up to the scan total. Up to 200 shown per group.');
    if (Number.isSafeInteger(index.classified)) {
      const {count, classified, overlaps, metadataCount} = index;
      body.append(para(pick(
        `全 ${count + metadataCount} 件 ＝ 分類あり ${classified} 件 ＋ 分類なし ${count - classified} 件 ＋ メタデータ ${metadataCount} 件。分類別の合計には重複分 ${overlaps} 件を含みます。`,
        `${count + metadataCount} total = ${classified} classified + ${count - classified} unclassified + ${metadataCount} metadata. Group counts include ${overlaps} extra matches.`), 'feature-totals'));
    }
    if (index.partial) status.textContent += pick(' 走査途中の集計です。', ' Partial scan.');
    if (!index.features.length && !index.metadata.length) {
      ul.append(tapRow(pick(
        '手がかりになる言葉が見つかりませんでした。文字列が暗号化・難読化されているか、' +
        'ゲームの中身が別のファイル（il2cpp など）にある可能性があります。',
        'No usable words were found — the strings may be obfuscated, or the game logic may live in another file.'),
        { disabled: true }));
    }
    for (const f of [...index.features, ...index.metadata]) {
      if (f === index.metadata[0]) ul.append(groupRow(pick('メタデータ（別集計）', 'Metadata (separate)')));
      const row = tapRow(f.id ? featureLabelOf(f.id) : f.label, {
        sub: featureCount(f),
        onTap: () => { sheet.close(); showFeatureWords(app, f); },
      });
      const samples = f.items.slice(0, 2).map(i => '「' + trimText(i.text, 28) + '」').join('  ');
      row.firstElementChild.append(el('span', 'sub', samples));
      ul.append(row);
    }
    body.append(ul);
    body.append(para(pick(
      '※ 言葉が近くにあるからといって、その関数がその機能そのものだとは限りません。' +
      'あくまで「探し始める場所」として使ってください。',
      'A nearby word does not prove what the function is for — treat this as a place to start looking.'), 'sub'));
  };

  if (app.featureIndex && app.featureIndex.source === app.stringIndex && app.featureIndex.methodSource === app.fields && !app.featureIndex.partial) {
    render(app.featureIndex);
    return;
  }

  const progress = p => updateScanProgress(fill, p);
  const isCurrent = () => (
    !controller.signal.aborted
    && sheet.root.isConnected
    && isCurrentSlice()
  );
  const req = collectStrings(app, progress);
  activeRequest = req;
  req.then(async (strings) => {
    if (activeRequest === req) activeRequest = null;
    if (!isCurrent()) return;
    // A section name describes storage, not the purpose of every literal.
    // Match exact selector spellings from the file's decoded method table.
    const methodSource = app.fields;
    const methodNames = new Set();
    for (const owners of methodSource?.methodOwner?.values?.() || []) {
      for (const owner of owners) if (owner.sel) methodNames.add(owner.sel);
    }
    const index = await classifyFeaturesAndEngineAsync(strings, { methodNames,
      scanner: getEngineMode() === 'js' ? null : createFeatureScanner(),
      signal: controller.signal,
      onProgress: (done, all) => {
        if (all && isCurrent()) fill.style.width = Math.min(100, Math.round((done / all) * 100)) + '%';
      },
    });
    if (!isCurrent()) return;
    index.partial = strings?.complete === false || !!strings?.truncated;
    if (strings === app.stringIndex) app.featureIndex = { ...index, source: strings, methodSource };
    render(index);
  }).catch((err) => {
    if (!isCurrent() || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return;
    bar.remove();
    status.textContent = '';
    alertDialog(t('search.failed'), userError(err));
  });
}

/** 文字列を集める。収集とキャッシュは app 側に置いてある（何度も走査しないため）。 */
function collectStrings(app, onProgress) { return app.ensureStrings(onProgress); }

/** ある機能に属する言葉の一覧。 */
function showFeatureWords(app, feature) {
  const sheet = new Sheet(feature.id ? featureLabelOf(feature.id) : feature.label);
  if (feature.matched != null) sheet.body.append(el('div', 'hint', featureCount(feature)));
  if (feature.id?.startsWith('__objc_')) sheet.body.append(para(feature.id === '__objc_methname_unverified' ? '__objc_methname' : feature.id));
  else sheet.body.append(el('div', 'hint', pick(
    'この機能に関係のありそうな言葉です。上にあるものほど手がかりとして濃いものです。\n' +
    '言葉を選ぶと、それを使っている場所を探します。',
    'Words that look related to this feature, strongest first. Pick one to find the code that uses it.')));
  const ul = list();
  for (const item of feature.items) {
    ul.append(tapRow(trimText(item.text, 60), {
      sub: addrHex(item.addr),
      right: item.score == null ? '' : item.score >= 0.75 ? '●' : item.score >= 0.5 ? '◐' : '○',
      onTap: () => { sheet.close(); showXrefs(app, item.addr); },
    }));
  }
  sheet.body.append(ul);
}

function trimText(s, n) {
  const text = String(s || '').replace(/\s+/g, ' ');
  if (text.length <= n) return text;
  let end = Math.max(0, n);
  if (end > 0) {
    const c = text.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
  }
  return text.slice(0, end) + '…';
}

/* ── 文字列の一覧 ────────────────────────────────────────── */

export function showStrings(app) {
  const info = app.store.get('fileInfo');
  if (!info) { toast(t('err.openFirst')); return; }
  let activeRequest = null;
  let scanToken = 0;
  const sheet = new Sheet(t('strings.title'), {
    onClose: () => {
      scanToken++;
      if (activeRequest) {
        app.backend.cancelSearch(activeRequest);
        activeRequest = null;
      }
      app.backend.onScanProgress = null;
    },
  });

  /* 文字列は __cstring などにまとまっている。なければ今のセクションを見る。 */
  const regions = app.store.get('regions') || [];
  const candidates = regions.filter((r) => r.size > 0n && !r.stringMetadata &&
    (r.cstrings || /string|cstring|objc_method|objc_class|__const/i.test(r.section || '')));
  const current = app.store.get('currentRegion');
  const targets = candidates.length ? candidates : (current && !current.stringMetadata ? [current] : []);

  const chips = el('div', 'chips');
  const status = el('div', 'hint', t('strings.hint'));
  const bar = el('div', 'progress');
  const fill = el('i');
  bar.append(fill);
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = t('strings.filter');
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.spellcheck = false;
  field.append(input);
  const results = list();
  sheet.body.append(chips, field, bar, status, results);

  let all = [];
  let textLower = [];
  let active = targets[0] || null;

  const render = () => {
    const q = input.value.trim().toLowerCase();
    let items = all;
    if (q) {
      items = [];
      for (let i = 0; i < all.length; i++) {
        if (textLower[i].includes(q)) items.push(all[i]);
      }
    }
    results.replaceChildren();
    let shown = 0;
    const PAGE = 120;
    const more = tapRow(t('search.more'), { onTap: () => page() });
    const page = () => {
      more.remove();
      const frag = document.createDocumentFragment();
      const end = Math.min(items.length, shown + PAGE);
      for (; shown < end; shown++) {
        const s = items[shown];
        const row = tapRow(s.text, {
          sub: addrHex(s.addr),
          onTap: () => { sheet.close(); app.goToStringAddress(active, s.addr); },
        });
        /* 長押しで「この文字列を使っているのはどこか」を AI に回せる。
           一覧の見た目は変えない。 */
        const openStringMenu = (event) => {
          const assistant = typeof window !== 'undefined' ? window.__hexAi : null;
          if (!assistant) return;
          event.preventDefault();
          menu(stringAiItems(assistant, { text: s.text, address: s.addr }), event.clientX, event.clientY);
        };
        row.addEventListener('contextmenu', openStringMenu);
        // iPad Safari sends no contextmenu for a long press.
        attachTouchLongPress(row, openStringMenu);
        frag.append(row);
      }
      results.append(frag);
      if (shown < items.length) {
        more.replaceChildren();
        more.append(el('div', null, t('search.showMore', { n: Math.min(PAGE, items.length - shown) })));
        results.append(more);
      }
    };
    if (items.length) page();
    else results.append(tapRow(t('strings.none'), { disabled: true }));
  };
  input.addEventListener('input', render);

  const scan = async (region) => {
    const token = ++scanToken;
    if (activeRequest) {
      app.backend.cancelSearch(activeRequest);
      activeRequest = null;
    }
    active = region;
    for (const c of chips.children) c.setAttribute('aria-pressed', String(c._region === region));
    results.replaceChildren();
    all = [];
    textLower = [];
    status.textContent = t('strings.scanning');
    fill.style.width = '0%';
    const progress = (p) => {
      if (token !== scanToken || active !== region || !sheet.root.isConnected) return;
      updateScanProgress(fill, p);
    };
    const request = app.backend.strings({ regionId: region.id, min: 4 }, progress);
    activeRequest = request;
    try {
      const res = await request;
      if (activeRequest === request) activeRequest = null;
      if (token !== scanToken || active !== region || !sheet.root.isConnected) return;
      fill.style.width = '100%';
      all = res.results;
      textLower = new Array(all.length);
      for (let i = 0; i < all.length; i++) textLower[i] = all[i].text.toLowerCase();
      status.textContent = t('strings.count', { n: all.length.toLocaleString() }) +
        (res.capped ? t('strings.capped', { n: all.length.toLocaleString() }) : '') +
        '\n' + t('strings.hint');
      render();
    } catch (err) {
      if (activeRequest === request) activeRequest = null;
      if (token !== scanToken || active !== region || !sheet.root.isConnected) return;
      status.textContent = '';
      alertDialog(t('search.failed'), userError(err));
    }
  };

  for (const r of targets) {
    const c = button(r.section || r.name, 'chip', () => scan(r));
    c._region = r;
    chips.append(c);
  }
  if (active) scan(active);
  else status.textContent = t('strings.none');
}

/* ── 参照元（ここを使っている場所） ──────────────────────── */

function showXrefsLegacy(app, target) {
  const region = app.store.get('currentRegion');
  if (!region) return;
  const codeRegion = pickCodeRegion(app) || region;
  const isCurrentSlice = capturePanelSliceIndex(app);
  let closed = false;
  let request = null;
  const sheet = new Sheet(t('xref.title'), {
    onClose: () => {
      closed = true;
      if (request) app.backend.cancelSearch(request);
      request = null;
      app.backend.onScanProgress = null;
    },
  });
  const isCurrent = () => !closed && sheet.root.isConnected !== false && isCurrentSlice();

  sheet.body.append(el('div', 'hint',
    addrHex(target) + '\n' + t('xref.hint') + '\n' + pick(
      'ここに表示される関数がこの文字列を参照しており、関連処理を担当している候補です。',
      'The functions listed here are the ones that touch this — your candidates for the feature.')));
  const bar = el('div', 'progress');
  const fill = el('i');
  bar.append(fill);
  const status = el('div', 'hint', t('xref.scanning'));
  const results = list();
  sheet.body.append(bar, status, results);

  const progress = p => updateScanProgress(fill, p);

  request = app.backend.xrefs({ regionId: codeRegion.id, target }, progress);
  request.then((res) => {
    if (!isCurrent()) return;
    fill.style.width = '100%';
    if (!res.results.length) { status.textContent = t('xref.none'); return; }
    status.textContent = t('xref.count', { n: res.results.length });
    const sym = app.symbols;
    for (const r of res.results.slice(0, 400)) {
      const found = sym.functionCount ? sym.functionAt(r.addr) : null;
      // Mid-function references still belong to their containing function.
      const containing = found ? null : (sym.functionCount ? sym.functionStartAt?.(r.addr) : null);
      const fn = found || (containing != null ? { start: containing } : null);
      const owner = fn ? (sym.nameAt(fn.start) || addrHex(fn.start)) : null;
      results.append(tapRow(owner || addrHex(r.addr), {
        sub: (owner ? addrHex(r.addr) + '  ·  ' : '') + xrefKind(r.kind) +
          (fn ? pick('\nタップすると、この参照を含む関数を直接開きます。',
            '\nTap to open the function containing this reference') : ''),
        onTap: () => {
          if (fn && openFunctionSurface(app, fn.start, 'report')) {
            sheet.close();
            return;
          }
          sheet.close();
          if (codeRegion !== region) app.selectRegion(codeRegion, { silent: true });
          app.viewer.goToRow(r.row, 'third');
          app.viewer.mark(r.row);
          app.viewer.select(r.row, false);
          // 関数境界が不明な参照だけ、従来どおり現在地から解析する。
          observeNavigationAnalysis(app.analyzeFunctionAt(app.viewer.rowAddress(r.row)));
        },
      }));
    }
  }).catch((err) => {
    if (!isCurrent() || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return;
    status.textContent = '';
    alertDialog(t('search.failed'), userError(err));
  });
}

function xrefKind(k) {
  if (k === 'branch') return pick('ここへの分岐', 'branches here');
  if (k === 'load') return pick('データ読み取り', 'loads from here');
  return pick('アドレス生成', 'builds this address');
}

function pickCodeRegion(app) {
  if (typeof app?.codeRegion === 'function') {
    const chosen = app.codeRegion();
    if (chosen) return chosen;
  }
  const regions = app.store.get('regions') || [];
  const text = regions.find((r) => (r.section === '__text' || r.section === '.text' || r.name === '.text') && r.size > 0n);
  if (text) return text;
  const execs = regions.filter((r) => r.exec && r.size > 0n);
  if (!execs.length) return null;
  return execs.reduce((a, b) => (BigInt(b.size) > BigInt(a.size) ? b : a));
}

/* ── 命令の詳細（このアプリの主役） ──────────────────────── */

export function showDetail(app, row) {
  let refreshHandler = null;
  const sheet = new Sheet(t('detail.title'), {
    onClose: () => { if (app.detailRefresh === refreshHandler) app.detailRefresh = null; },
  });
  const body = sheet.body;
  const region = app.store.get('currentRegion');

  sheet.root.classList.add('sheet-inspector');
  const container = el('div', 'detail');
  body.append(container);

  const refresh = () => {
    const d = app.viewer.rowData(row);
    if (!d) return null;
    container.replaceChildren();
    renderDetail(app, sheet, container, d, row, region);
    return d;
  };
  refresh();
  // チャンクが遅れて届いたら、命令名が埋まった時点で描き直す
  refreshHandler = () => {
    const d = app.viewer.rowData(row);
    if (d && d.mnemonic != null && !container.dataset.filled) refresh();
  };
  app.detailRefresh = refreshHandler;
}

function renderDetail(app, sheet, root, d, row, region) {
  const canAsm = app.store.get('canDisassemble') && app.store.get('displayMode') === 'asm';
  const mn = d.mnemonic;
  const ops = d.operands || '';
  const sym = app.symbols;
  const architecture = String(
    app.store.get('architecture')
      ?? app.store.get('capability')?.architecture
      ?? ''
  ).trim().toLowerCase();
  const canExplain = canAsm && supportsBeginnerInstructionNotes(architecture);

  if (mn == null) {
    root.append(para(t('detail.notLoaded')));
    return;
  }
  root.dataset.filled = '1';

  const activeSlice = app.currentSlice?.() || null;
  const sliceRelocs = activeSlice?.info?.relocations || null;
  const isRelocatableObject = activeSlice?.info?.filetype === 1 || app.viewer?._isRelocatableObject === true;
  const ctx = {
    symbolFor: (a) => { const name = sym.nameAt(a); return name ? prettyName(name) : name; },
    gen: sym.gen,
    prev: prevRow(app, row),
    next: null,
    isRelocatableObject,
    isBranchTarget: (a) => {
      if (a == null) return false;
      const b = typeof a === 'bigint' ? a : (Number.isSafeInteger(a) && a >= 0 ? BigInt(a) : null);
      if (b == null) return false;
      return Boolean(
        sym?.nameAt?.(b)
        || sym?.isFunctionStart?.(b)
        || app.viewer?._isBranchTarget?.(b)
        || (app.program?.callersOf?.(b, 1)?.length > 0)
        || (app.program?.refSitesTo?.(b, 1n, 1)?.length > 0),
      );
    },
    relocationFor: (a) => {
      if (a == null) return null;
      let key;
      try { key = BigInt(a).toString(); } catch { return null; }
      const relocMap = app.viewer?._relocMap;
      if (relocMap) {
        const hit = relocMap.get?.(key) || null;
        return hit && !hit.isAddend ? hit : null;
      }
      if (Array.isArray(sliceRelocs)) {
        const priorityOf = (item) => {
          if (!item || item.isAddend) return -1;
          return item.symbol != null ? (item.extern ? 3 : 2) : 1;
        };
        let best = null;
        let bestPri = -1;
        let addend = 0;
        for (const r of sliceRelocs) {
          if (r?.address != null) {
            try {
              if (BigInt(r.address).toString() === key) {
                if (r.isAddend) {
                  const val = Number(r.addend);
                  if (Number.isFinite(val) && val !== 0) addend = val;
                  continue;
                }
                const pri = priorityOf(r);
                if (pri > bestPri) { best = r; bestPri = pri; }
              }
            } catch { recordFallback('panels-base:catch_L1019'); }
          }
        }
        if (best) {
          return addend !== 0 && (best.addend == null || best.addend === 0)
            ? { ...best, addend }
            : best;
        }
      }
      return null;
    },
  };
  const caption = canAsm && !d.patched ? variableInstructionNote(architecture, d.decoded) : '';
  const e = canExplain ? explain(mn, ops, d.address, ctx) : caption ? { title:caption } : null;

  /*
   * REG-DETAIL-ORDER (tests/ui/line-inspector.browser.mjs): one thing after the
   * other. What the line says, where it leads, what can be done with it. The
   * reference part (operands, terms, bits, file offset) waits in two closed
   * sections: open, they used to push every action below the first screen.
   */
  const head = el('div', 'det-head');
  const insn = el('div', 'det-insn mono');
  insn.append(el('b', null, mn));
  if (ops) insn.append(document.createTextNode(' ' + ops));
  head.append(insn);
  if (e) {
    head.append(el('p', 'det-title', e.title));
    if (e.summary && e.summary !== e.title) head.append(el('p', 'det-summary', e.summary));
    if (e.pseudo) head.append(el('div', 'det-pseudo mono', e.pseudo));
  }
  const label = sym.functionCount ? prettyName(sym.label(d.address)) : null;
  const at = el('div', 'det-at');
  at.append(el('span', 'mono', addrHex(d.address)));
  if (label) at.append(el('span', 'det-fn', label));
  head.append(at);
  root.append(head);

  const memo = app.notes ? app.notes.comment(d.address) : null;
  if (memo) {
    const mb = block(pick('あなたのメモ', 'Your note'));
    mb.append(para(memo));
    root.append(mb);
  }

  /* 飛び先・指し先 */
  const resolveNavigableRegion = (targetAddr) => {
    const regions = app.store?.get?.('regions') || [];
    const fromRegions = fileBackedRegionForAddress(regions, targetAddr);
    if (fromRegions) return fromRegions;
    if (typeof app.regionForAddress === 'function') {
      const reg = app.regionForAddress(targetAddr);
      if (regionHasFileBackedBytesAt(reg, targetAddr)) return reg;
    }
    return null;
  };
  const targetBlock = (title, target, reachable) => {
    const part = block(title);
    part.classList.add('det-target');
    const name = sym.nameAt(target);
    const ul = list();
    ul.append(tapRow(name ? prettyName(name) : addrHex(target), {
      sub: name ? addrHex(target) : null,
      right: reachable ? null : pick('参照元を見る', 'Show xrefs'),
      onTap: () => {
        sheet.close();
        if (reachable) app.goToAddress(target, { announce: true });
        else showXrefs(app, target);
      },
    }));
    part.append(ul);
    root.append(part);
    return part;
  };
  if (e?.target != null) {
    const isControlFlow = isBranch(mn) || isCall(mn);
    const regions = app.store?.get?.('regions') || [];
    const isZerofillOrUnmapped = !isControlFlow && regions.length > 0 && !resolveNavigableRegion(e.target);
    const part = targetBlock(isControlFlow ? t('detail.target') : pick('指しているアドレス', 'Address built'), e.target, !isZerofillOrUnmapped);
    // その先に文字列があれば見せる（初心者にいちばん効く）
    if (!isControlFlow && !isZerofillOrUnmapped) {
      app.backend.readAt(e.target, 160, true).then((got) => {
        if (!got.found || !got.text) return;
        const text = block(t('detail.string'));
        text.append(el('div', 'det-string', '"' + got.text + '"'));
        root.insertBefore(text, part.nextSibling);
      }).catch(() => {});
    }
  } else if (e?.dataTarget != null) {
    // REG-ARM64-ADRP-MEM-NAME (PR #10074 U18): adrp+ldr/str resolved the accessed
    // global; navigate only when target lies within a mapped region's file-backed
    // bytes, otherwise fall back to xrefs (covers .bss and zerofill tails).
    targetBlock(pick('読み書きしている場所', 'Memory accessed'), e.dataTarget, !!resolveNavigableRegion(e.dataTarget));
  }

  /* この行を直す */
  const edit = block(pick('この行', 'This line'));
  const editRows = list();
  editRows.append(tapRow(memo ? pick('メモを書き直す', 'Edit note') : pick('メモを書く', 'Add a note'), {
    onTap: () => showComment(app, d.address),
  }));
  editRows.append(tapRow(d.patched ? pick('書き換えを直す', 'Re-edit this patch') : pick('命令を書き換える', 'Patch this instruction'), {
    sub: pick('元のファイルは変わりません', 'The original file is never modified'),
    onTap: () => {
      if (canAsm && (architecture === 'arm64' || architecture === 'arm64e')) { sheet.close(); inlinePatchRow(app, row); return; }
      showPatchEditor(app, d.address, { mnemonic: mn, operands: ops, address: d.address });
    },
  }));
  if (canAsm && (architecture === 'arm64' || architecture === 'arm64e') && !d.patched) {
    const insnObj = { mnemonic: mn, operands: ops, address: d.address };
    const mnLow = String(mn || '').toLowerCase();
    const isCond = /^b\.\w+$/.test(mnLow) || mnLow === 'cbz' || mnLow === 'cbnz' || mnLow === 'tbz' || mnLow === 'tbnz';
    if (isCond) {
      editRows.append(tapRow(pick('分岐条件を反対にする', 'Branch: invert'), {
        shortcut: 'Shift+I',
        onTap: () => { sheet.close(); quickPatchAt(app, d.address, 'invert', insnObj); },
      }));
    }
    editRows.append(tapRow(pick('この命令を無効化（nop）', 'Convert to nop'), {
      shortcut: 'Shift+N',
      onTap: () => { sheet.close(); quickPatchAt(app, d.address, 'nop', insnObj); },
    }));
  }
  if (app.bookmarks) {
    const hasBm = !!app.bookmarks.has?.(d.address);
    editRows.append(tapRow(
      hasBm ? pick('ブックマークを解除', 'Remove bookmark') : pick('このアドレスをブックマーク', 'Bookmark this address'),
      {
        shortcut: 'B',
        onTap: () => {
          if (guardBookmarkMutation(app, d.address, hasBm)) return;
          const bmName = app.symbols?.nameAt?.(d.address) || addrHex(d.address);
          const added = app.bookmarks.toggle?.(d.address, { name: bmName });
          app.updateChrome?.();
          toast(added ? pick('ブックマークに追加しました', 'Bookmark added') : pick('ブックマークを解除しました', 'Bookmark removed'));
          sheet.close();
        },
      },
    ));
  }
  editRows.append(tapRow(t('detail.selectRows'), { onTap: () => { sheet.close(); app.startSelection(row); } }));
  edit.append(editRows);
  root.append(edit);

  /* 調べる: この行 → 処理 → 関数。解析済みのものだけを出し、ここで解析は始めない。 */
  const study = block(pick('調べる', 'Look further'));
  const studyRows = list();
  studyRows.append(tapRow(t('detail.findRefs'), { shortcut: 'X', onTap: () => { sheet.close(); showXrefs(app, d.address); } }));
  const sb = (region && canExplain) ? semanticBlockAt(app, row) : null;
  if (sb) {
    studyRows.append(tapRow(pick('この行が属する処理', 'The step this line belongs to'), {
      sub: [blockHeading(sb), blockSummary(sb, app.semantic.model)[0]].filter(Boolean).join('\n'),
      onTap: () => { sheet.close(); showBlockDetail(app, app.semantic.model, sb, region); },
    }));
  }
  if (canAsm) {
    // 解析済みの関数の中の行なら、その値がこのあとどこへ行くかまで辿れる
    if (canExplain && app.semantic && app.semantic.regionId === (region && region.id) &&
        app.semantic.model?.blockOfRow?.(row)) {
      studyRows.append(tapRow(pick('この値の行き先を追う', 'Follow this value'), {
        onTap: () => { sheet.close(); showValueFlow(app, app.semantic.model, row, region); },
      }));
    }
    studyRows.append(tapRow(t('detail.showFunction'), { onTap: () => { sheet.close(); showFunctionSummary(app, row); } }));
    studyRows.append(tapRow(pick('この関数を調べる', 'Investigate this function'), {
      onTap: () => { sheet.close(); showFunctionReport(app, functionStartOf(app, d.address), app.lastGoal); },
    }));
  }
  studyRows.append(tapRow(pick('関数に名前を付ける', 'Rename function'), {
    shortcut: 'N',
    onTap: () => { sheet.close(); showRename(app, functionStartOf(app, d.address)); },
  }));
  study.append(studyRows);
  root.append(study);

  /* コピー */
  const copy = block(pick('コピー', 'Copy'));
  const copies = el('div', 'det-copies');
  const asmText = ((mn || '') + ' ' + (ops || '')).trim();
  const copyButton = (name, value, done) => copies.append(button(name, 'ui-secondary-action', () => copyText(value, done)));
  copyButton(pick('アドレス', 'Address'), addrHex(d.address), t('toast.copyAddress'));
  if (d.bytes) copyButton(pick('バイト', 'Bytes'), d.bytes, t('toast.copyHex'));
  copyButton(pick('命令', 'Instruction'), asmText, t('toast.copyAsm'));
  if (e) {
    copyButton(pick('説明', 'Explanation'), [addrHex(d.address), asmText, e.title, e.summary, e.pseudo, ...(e.detail || [])]
      .filter(Boolean).join('\n'), t('toast.copyExplain'));
  }
  copy.append(copies);
  root.append(copy);

  /* 読みたい人だけが開く部分 */
  const section = (title, ...parts) => {
    const box = el('details', 'det-more');
    box.append(el('summary', null, title), ...parts);
    root.append(box);
  };
  const notes = canExplain ? operandNotes(mn, ops).filter((n) => n.text) : [];
  const terms = [...new Set(e?.terms || [])].filter((id) => GLOSSARY[id]);
  const reading = [];
  for (const line of e?.detail || []) reading.push(para(line));
  if (notes.length) {
    const b4 = block(t('detail.operands'));
    const ul = list();
    for (const n of notes) ul.append(kvRow(n.name, '', n.text));
    b4.append(ul);
    reading.push(b4);
  }
  if (terms.length) {
    const b = block(t('detail.terms'));
    const chips = termChips(terms, (id) => GLOSSARY[id].term, (id) => showTerm(app, id));
    if (chips) b.append(chips);
    reading.push(b);
  }
  if (reading.length) section(pick('くわしい説明', 'Full explanation'), ...reading);

  const facts = [];
  if (d.bytes) {
    facts.push(bigValue(d.bytes, () => copyText(d.bytes, t('toast.copyHex'))));
    const word = canExplain ? wordValue(d.bytes) : null;
    if (word != null) {
      facts.push(para(t('detail.bytesHelp', {
        stored: d.bytes,
        value: '0x' + word.toString(16).toUpperCase().padStart(8, '0'),
      })));
      const bits = block(t('detail.binary'));
      bits.append(codeBlock(word.toString(2).padStart(32, '0').replace(/(.{8})(?=.)/g, '$1 ')));
      bits.append(para(pick(
        '命令の種類、使うレジスタ、数値が、この 32 桁に区切って入っています。',
        'These 32 bits encode the operation, the registers and the immediate value.')));
      facts.push(bits);
    }
  }
  if (region) {
    const where = block(t('detail.where'));
    where.append(para(t('detail.whereText', {
      region: region.name,
      offset: addrHex(region.fileOffset + (d.address - region.vmAddr)),
      row: (row + 1).toLocaleString(),
    })));
    facts.push(where);
  }
  const mapping = list();
  mapping.append(tapRow(pick('アドレスの対応', 'Address mapping'), { onTap: () => showAddressInfo(app, d.address) }));
  facts.push(mapping);
  section(pick('バイトと場所', 'Bytes and location'), ...facts);
}

function prevRow(app, row) {
  if (row <= 0) return null;
  const d = app.viewer.rowData(row - 1);
  if (!d || d.mnemonic == null) return null;
  return { mn: d.mnemonic, ops: d.operands || '', address: d.address ?? null };
}

/** "FD 7B BF A9" → CPU から見た 1 個の 32 ビット値。 */
function wordValue(hex) {
  const clean = String(hex ?? '').replace(/\s+/g, '');
  if (!/^[0-9a-fA-F]{8}$/.test(clean)) return null;
  let v = 0;
  for (let i = 3; i >= 0; i--) v = (v * 256) + parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return v >>> 0;
}

function instructionJumpTarget(d) {
  if (!d) return null;
  if (d.target != null) {
    try { return BigInt(d.target); } catch { recordFallback('panels-base:catch_L1260'); }
  }
  const mn = String(d.mnemonic || '').trim().toLowerCase();
  const ops = String(d.operands || '').trim();
  if (!mn || !ops) return null;
  const branchOrCall = isBranch(mn) || isCall(mn) || /^(?:call|jmp|j[a-z]{1,4})$/.test(mn);
  if (!branchOrCall) return null;
  const lastOp = (ops.split(',').pop() || '').trim();
  if (!lastOp || lastOp.includes('[')) return null;
  const m = /^#?(0x[0-9a-fA-F]+)$/.exec(lastOp);
  if (!m) return null;
  try { return BigInt(m[1]); } catch { return null; }
}

export function editInstructionBookmarkNote(app, addr) {
  if (addr == null || !app.bookmarks) return;
  if (app.canEditBookmarks?.() === false) {
    toast(pick('ブックマークの復元中です。完了を待つか、ファイルを開き直してください。',
      'Bookmarks are still being restored. Wait for completion or reopen the file.'));
    return;
  }
  const file=app.store?.get?.('fileInfo'), generation=app.backend?.gen, slice=app.store?.get?.('sliceIndex');
  const bookmarkStore=app.bookmarks;
  const readBookmark=()=>app.bookmarks?.get?.(addr)
    ?? (app.bookmarks?.list?.() || []).find((b) => { try { return BigInt(b.addr) === BigInt(addr); } catch { return false; } });
  const existing=readBookmark(), bookmarkWitness=existing?{...existing}:null;
  const sheet = new Sheet(pick('ブックマークメモを編集', 'Edit bookmark note'));
  const field = el('div', 'field');
  // REG-BOOKMARK-ALTERNATE-EDITOR (ordinary-project-reliability.browser):
  // preserve imported interior LF/CRLF/CR, just as the ordinary bookmark
  // editor does. A textarea normalizes CR on read; preserve the exact
  // original if the user saves the unchanged displayed text.
  const original=String(existing?.note || '');
  const multiline=/[\r\n]/.test(original);
  const input=el(multiline?'textarea':'input');
  if (!multiline) input.type='text';
  else { input.rows=3; input.style.flex='1'; input.style.minWidth='0'; }
  input.value=original;
  const displayedOriginal=input.value;
  input.placeholder = pick('メモを入力…', 'Enter note…');
  const name = existing?.name || app.symbols?.nameAt?.(addr) || addrHex(addr);
  const warning = el('div', 'hint warn bookmark-note-warning');
  warning.setAttribute('role', 'alert');
  const save = () => {
    if (file!==app.store?.get?.('fileInfo') || generation!==app.backend?.gen || slice!==app.store?.get?.('sliceIndex')) {
      warning.textContent=pick('ファイルが変わりました。入力は保持しています。','The file changed. Your draft is still here.');
      return;
    }
    if (app.canEditBookmarks?.() === false) {
      warning.textContent=pick('ブックマークの復元が完了するまでお待ちください。入力は保持しています。',
        'Wait for bookmark restoration to finish. Your draft is still here.');
      return;
    }
    // REG-BOOKMARK-ALTERNATE-WITNESS: a restore or import can replace this
    // particular entry without changing file identity/readiness. Preserve
    // the draft rather than overwrite or resurrect a bookmark unseen here.
    const currentBookmark=readBookmark();
    const sameBookmark=bookmarkWitness&&currentBookmark
      ? ['addr','name','note','tag','folder','createdAt'].every(key=>bookmarkWitness[key]===currentBookmark[key])
      : !bookmarkWitness&&!currentBookmark;
    if(app.bookmarks!==bookmarkStore||!sameBookmark){
      warning.textContent=pick('ブックマークが変更されました。入力は保持しています。必要ならコピーして、編集を開き直して確認してください。',
        'The bookmark changed. Your draft is still here. Copy it if needed, then reopen the editor to review the current bookmark.');
      input.focus();
      return;
    }
    const note=(input.value===displayedOriginal?original:input.value).trim();
    if (note.length > MAX_BOOKMARK_NOTE_UNITS) {
      warning.textContent = pick(
        `メモが長すぎます（${note.length} / ${MAX_BOOKMARK_NOTE_UNITS} UTF-16単位）。短くしてから保存してください。`,
        `Note too long (${note.length} / ${MAX_BOOKMARK_NOTE_UNITS} UTF-16 units). Shorten it before saving.`);
      input.setAttribute('aria-invalid', 'true');
      input.focus();
      return;
    }
    // setNote creates a missing bookmark atomically in the live store. Do
    // not publish an empty placeholder or claim durable autosave on edit.
    let updated=false;
    if (typeof app.bookmarks?.setNote === 'function') {
      const result=app.bookmarks.setNote(addr, { note, name });
      updated=result!==null && app.bookmarks.get?.(addr)?.note===note;
    }
    if (!updated) {
      warning.textContent=pick('ブックマークメモを更新できませんでした。入力したメモを残しています。もう一度お試しください。',
        'Could not update the bookmark note. Your draft is still here. Try again.');
      input.focus();
      return;
    }
    sheet.close();
    toast(app._isEphemeralMode?.()
      ? pick('ブックマークメモをこのタブ内だけで更新しました。端末には保存されません。', 'Bookmark note updated in this tab only. It will not be saved to this device.')
      : pick('ブックマークメモを更新しました。自動保存はまだ確認できていません。', 'Bookmark note updated. Automatic save has not yet been confirmed.'));
  };
  input.addEventListener('input', () => { warning.textContent = ''; input.removeAttribute('aria-invalid'); });
  field.append(input, button(pick('保存', 'Save'), 'chip', save));
  sheet.body.append(field, warning);
  input.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && (!multiline || e.ctrlKey || e.metaKey)) { e.preventDefault?.(); save(); }
  });
  // REG-BOOKMARK-EARLY-INPUT (#10298, ordinary-project-reliability.browser):
  // never select a new draft after typing has already put the caret in it.
  const initialFocus = setTimeout(() => {
    if (!input.isConnected) return;
    input.focus();
    input.select?.();
  }, 50);
  input.addEventListener('input', () => clearTimeout(initialFocus), { once: true });
}

/**
 * Patch entries for the instruction menu, grouped in one place: the editor
 * plus the one-tap edits that fit this instruction (Never / Always / Invert
 * branch, skip call, nop), or Edit / Revert when the row is already patched.
 */
function patchMenuItems(app, d, hasAddr, row = null) {
  const arch = String(app?.store?.get?.('architecture') || '').toLowerCase();
  if (!hasAddr || (arch !== 'arm64' && arch !== 'arm64e')) {
    return [{ label: pick('この命令を書き換える（パッチ）', 'Patch this instruction'), disabled: !hasAddr,
      action: () => { if (hasAddr) showPatchEditor(app, d.address, { mnemonic: d.mnemonic, operands: d.operands, address: d.address }); } }];
  }
  const orig = d.patched && d.original ? d.original : d;
  const insn = { mnemonic: orig.mnemonic, operands: orig.operands, address: d.address };
  if (d.patched) {
    return [
      '-',
      { label: pick('ここで書き直す（A）', 'Re-edit here (A)'), action: () => (row != null ? inlinePatchRow(app, row) : showPatchEditor(app, d.address, null)) },
      { label: pick('パッチを元に戻す', 'Revert patch'), action: () => revertPatchAt(app, d.address) },
      { label: pick('詳しい編集画面…', 'Full patch editor…'), action: () => showPatchEditor(app, d.address, null) },
    ];
  }
  const mn = String(orig.mnemonic || '').toLowerCase();
  const cond = /^b\.\w+$/.test(mn) || mn === 'cbz' || mn === 'cbnz' || mn === 'tbz' || mn === 'tbnz';
  const call = mn === 'bl' || mn === 'blr' || /^blra/.test(mn);
  const quick = (id, label) => ({ label, action: () => quickPatchAt(app, d.address, id, insn) });
  return [
    '-',
    { label: pick('ここで書き換える（A）', 'Assemble here (A)'), action: () => (row != null ? inlinePatchRow(app, row) : showPatchEditor(app, d.address, insn)) },
    ...(cond ? [
      quick('invert', pick('分岐: 条件を反転する（Shift+I）', 'Branch: invert (Shift+I)')),
      quick('always', pick('分岐: いつも飛ぶ', 'Branch: always')),
      quick('nop', pick('分岐: 常に通過しない（Shift+N）', 'Branch: never (Shift+N)')),
    ] : call ? [
      quick('nop', pick('呼び出しをスキップ（nop）（Shift+N）', 'Skip call (nop) (Shift+N)')),
      quick('ret0', pick('呼び出しをやめて 0 を返す', 'Skip call, result 0')),
      quick('ret1', pick('呼び出しをやめて 1 を返す', 'Skip call, result 1')),
    ] : [
      quick('nop', pick('nop に置き換える（Shift+N）', 'Convert to nop (Shift+N)')),
    ]),
    { label: pick('詳しい編集画面…', 'Full patch editor…'), action: () => showPatchEditor(app, d.address, insn) },
  ];
}

export function instructionMenu(app, row, x, y) {
  const sel = app.viewer.rangeMode ? app.viewer.selectionRange() : null;
  if (sel) { rangeCopyMenu(app, x, y); return; }

  const raw = app.viewer.rowData(row) || {};
  const resolvedAddress = raw.address ?? app.viewer.rowAddress?.(row) ?? null;
  const d = resolvedAddress != null && raw.address == null ? { ...raw, address: resolvedAddress } : raw;
  const hasAddr = d.address != null;
  const asm = ((d.mnemonic || '') + ' ' + (d.operands || '')).trim();
  const sb = semanticBlockAt(app, row);
  const jumpTarget = instructionJumpTarget(d);
  const jumpLabel = jumpTarget != null
    ? (() => {
        const targetSym = app.symbols?.nameAt?.(jumpTarget);
        return targetSym ? prettyName(targetSym) : addrHex(jumpTarget);
      })()
    : null;
  const hasBookmark = hasAddr && !!app.bookmarks?.has?.(d.address);
  /* AI は 1 行だけ足す。動詞は「AI に聞く…」の下に置いて、このメニューを太らせない。 */
  const assistant = typeof window !== 'undefined' ? window.__hexAi : null;
  const header = hasAddr ? [{ header: addrHex(d.address), sub: asm || null }] : [];
  const v6 = app?.v6 || null;
  const fnStart = hasAddr ? functionStartOf(app, d.address) : null;
  /* Everything that is not an everyday action lives one tap away under
     「その他…」, so the first menu fits a phone screen without scrolling. */
  const viewItems = [
    ...header,
    { label: pick('関数の概要を開く', 'Open function overview'), disabled: !hasAddr,
      action: () => { if (hasAddr) openFunctionSurfaceOrToast(app, d.address, 'report'); } },
    ...(sb ? [{
      label: pick('この処理を見る', 'Show this step') + '（' + blockTitle(sb) + '）',
      action: () => showBlockDetail(app, app.semantic.model, sb, app.store.get('currentRegion')),
    }] : []),
    ...(sb ? [{
      label: pick('この値の行き先を追う', 'Follow this value'),
      action: () => showValueFlow(app, app.semantic.model, row, app.store.get('currentRegion')),
    }] : []),
    ...(v6 && hasAddr ? [{
      label: pick('データの流れをたどる（Shift+S）', 'Data slice (Shift+S)'),
      action: () => v6.openSlicePanel({ va: d.address }),
    }] : []),
    { label: pick('フローを見る', 'Show flow'), disabled: !hasAddr,
      action: () => { if (hasAddr) openFunctionSurfaceOrToast(app, d.address, 'flow'); } },
    { label: pick('呼び出しを見る', 'Show calls'), disabled: !hasAddr,
      action: () => { if (hasAddr) openFunctionSurfaceOrToast(app, d.address, 'calls'); } },
    { label: pick('引数と戻り値を調べる', 'Show arguments and return value'), disabled: !hasAddr,
      action: () => { if (hasAddr) showTypes(app, fnStart); } },
    { label: pick('アドレスの対応を見る', 'Show address mapping'), disabled: !hasAddr, action: () => { if (hasAddr) showAddressInfo(app, d.address); } },
  ];
  const editItems = [
    ...header,
    { label: pick('メモを書く（;）', 'Comment (;)'), disabled: !hasAddr,
      action: () => { if (hasAddr) showComment(app, d.address); } },
    ...(hasBookmark ? [{
      label: pick('ブックマークメモを編集', 'Edit bookmark note'),
      action: () => editInstructionBookmarkNote(app, d.address),
    }] : []),
    '-',
    ...(v6 && hasAddr ? [{
      label: pick('手動で復元する（Shift+Y）', 'Manual recovery (Shift+Y)'),
      action: () => v6.openManualRecoveryPopover({ va: fnStart }),
    }] : []),
    ...(v6?.openTypeEditPopover && hasAddr ? [{
      label: pick('型・署名を編集（Y）', 'Edit type / signature (Y)'),
      action: () => v6.openTypeEditPopover({ va: fnStart }),
    }] : []),
    '-',
    ...patchMenuItems(app, d, hasAddr, row),
  ];
  const moreItems = [
    ...header,
    { label: pick('コードを見る…', 'Inspect code…'), action: () => menu(viewItems, x, y) },
    { label: pick('編集…', 'Edit…'), action: () => menu(editItems, x, y) },
    { label: pick('ここから実行', 'Run from here'), disabled: !hasAddr,
      action: () => { if (hasAddr) showDebugger(app, fnStart); } },
    '-',
    { label: t('detail.selectRows'), action: () => app.startSelection(row) },
  ];
  const copyItems = [
    ...header,
    { label: t('detail.copyAddress'), disabled: !hasAddr, action: () => { if (hasAddr) copyText(addrHex(d.address), t('toast.copyAddress')); } },
    { label: t('detail.copyHex'), action: () => copyText(d.bytes || '', t('toast.copyHex')) },
    { label: t('detail.copyAsm'), action: () => copyText(asm, t('toast.copyAsm')) },
  ];
  menu([
    ...header,
    ...(jumpTarget != null ? [{
      label: pick(`${jumpLabel} へジャンプ`, `Jump to ${jumpLabel}`),
      action: () => app.goToAddress(jumpTarget, { announce: true }),
    }] : []),
    { label: t('detail.title') + pick('… (Enter)', '… (Enter)'), action: () => showDetail(app, row) },
    { label: pick('疑似Cを開く（Space）', 'Open Pseudo-C (Space)'), disabled: !hasAddr,
      action: () => { if (hasAddr) openFunctionSurfaceOrToast(app, d.address, 'pseudocode'); } },
    { label: pick('参照元', 'Xrefs'), disabled: !hasAddr,
      action: () => { if (hasAddr) showXrefs(app, d.address); } },
    { label: pick('名前を付ける（N）', 'Rename (N)'), disabled: !hasAddr,
      action: () => { if (hasAddr) showRename(app, fnStart); } },
    ...(hasAddr && app.bookmarks ? [{
      label: hasBookmark
        ? pick('ブックマークを解除（B）', 'Remove bookmark (B)')
        : pick('このアドレスをブックマーク（B）', 'Bookmark this address (B)'),
      action: () => {
        if (guardBookmarkMutation(app, d.address, hasBookmark)) return;
        const name = app.symbols?.nameAt?.(d.address) || addrHex(d.address);
        const added = app.bookmarks.toggle?.(d.address, { name });
        app.updateChrome?.();
        toast(added
          ? pick('ブックマークに追加しました', 'Bookmark added')
          : pick('ブックマークを解除しました', 'Bookmark removed'));
      },
    }] : []),
    { label: pick('コピー…', 'Copy…'), action: () => menu(copyItems, x, y) },
    ...(assistant ? [askAiMenuItem(assistant, instructionAiItems(assistant, { address: d.address, text: asm }), { x, y })] : []),
    { label: pick('その他…', 'More…'), action: () => menu(moreItems, x, y) },
  ], x, y);
}

/* ────────────────────────────────────────────────────────────
   目的から探す — このツールの入口
   ────────────────────────────────────────────────────────────

   初心者は関数名を知らない。知っているのは「攻撃力を増やしたい」だけ。
   だからここは「何を調べたいですか？」から始めて、

     目的 → 文字列 → その文字列を参照している命令 → 関数 → 呼び出し関係
          → 根拠つきの候補 → 関数レポート → 処理 → 命令 → アドレス → バイト

   まで一本の道でつなぐ。途中で「なぜそう言えるのか」を必ず出す。   */

/** そのアドレスを含む関数の先頭。分からなければそのアドレス自身。 */
function functionStartOf(app, addr) {
  const sym = app.symbols;
  const fn = sym && sym.functionCount ? sym.functionAt(addr) : null;
  if (fn) return fn.start;
  /* functionAt only answers mid-function addresses when the end is proven
     (#2409). The containing start is still safe to name, and without it
     "逆コンパイル" / "関数の概要" from a middle row opened a function that
     does not exist at that row's address. */
  const start = sym && sym.functionCount ? sym.functionStartAt?.(addr) : null;
  return start ?? addr;
}

/** 関数の見出し。名前がなければアドレスで。 */
function fnLabel(app, addr) {
  if (addr == null) return t('functions.unnamed');
  const name = app.symbols ? app.symbols.nameAt(addr) : null;
  // C++ / Swift のマングル名は、読める形に直して見せる（元の名前は詳細画面に出す）
  return name ? prettyName(name) : 'sub_' + addr.toString(16).toUpperCase();
}

/** ずらし幅は短い 16 進で。アドレスと違って桁をそろえない（読みにくいので）。 */
function offsetHex(v) {
  const n = v < 0n ? -v : v;
  return (v < 0n ? '-0x' : '0x') + n.toString(16).toUpperCase();
}

/* ── 次に見る形 ────────────────────────────────────────────
   解析の結果は「どの関数か」までは言う。そこから先の「疑似Cで読む」
   「流れを図で見る」へ、結果の画面から直接行けるようにする。以前は
   関数一覧まで戻って、いま見せられたアドレスを自分で探し直す必要が
   あった。行き先は正規の作業画面（/function/:address/:tab）で、
   router が無いときだけ従来のシートに落とす。
   ──────────────────────────────────────────────────────── */

function productRouter(app = null) {
  return (typeof window !== 'undefined' && window.__hexUi && window.__hexUi.router) || app?.router || null;
}

function legacyViewOpeners(app, goal) {
  const big = (addr) => BigInt(addr);
  return {
    report: (addr) => showFunctionReport(app, big(addr), goal),
    decompiler: (addr) => showDecompiler(app, big(addr)),
    cfg: (addr) => showCfg(app, big(addr)),
    callGraph: (addr) => showCallGraphPanel(app, big(addr)),
    code: (addr) => app.goToFunction(big(addr)),
  };
}

function openFunctionSurface(app, address, view = 'report', goal = app.lastGoal) {
  if (address == null) return false;
  const addrBig = BigInt(address);
  const start = functionStartOf(app, addrBig);
  const router = productRouter(app);
  if (view === 'pseudocode' && router && addrBig !== start) {
    router.navigate(`/function/${start.toString()}/pseudocode?addr=${addrBig.toString()}`);
    return true;
  }
  const [target] = functionViews({ address: start, include: [view], ja: isJa() });
  return !!target && openFunctionView(target, {
    router,
    legacy: legacyViewOpeners(app, goal),
  });
}

function openFunctionSurfaceOrToast(app, address, view = 'report', goal = app.lastGoal) {
  const opened = openFunctionSurface(app, address, view, goal);
  if (!opened) toast(pick('この形では開けませんでした。', 'That view could not be opened.'));
  return opened;
}

/**
 * 結果の画面に置く「次に見る形」の一段。
 *
 * ボタンには短い説明を添える。「フロー」「CFG」だけでは、押す前に何が
 * 出るのか分からないため。出せないものは消さずに、押せない理由を書く。
 */
/**
 * @param {object} app
 * @param {bigint | number | null | undefined} addr
 * @param {{ sheet?: { close: () => void } | null, goal?: unknown, exclude?: string[], primary?: string, title?: string }} [opts]
 */
function nextViewsRow(app, addr, { sheet, goal = null, exclude = [], primary = 'report', title } = {}) {
  /* 関数が特定できていない結果に、押せないボタンの列を出しても仕方がない。 */
  if (addr == null) return null;
  const views = functionViews({
    address: addr,
    capability: { canDisassemble: app.store ? app.store.get('canDisassemble') !== false : true },
    exclude, primary, ja: isJa(),
  });
  if (!views.length) return null;
  const root = el('section', 'next-views');
  root.append(el('h4', 'sec-title', title || pick('この関数を別の形で見る', 'See this routine another way')));
  const bar = el('div', 'action-bar');
  for (const view of views) {
    const b = button('', 'action-btn' + (view.primary ? ' strong' : ''), () => {
      const opened = openFunctionView(view, { router: productRouter(), legacy: legacyViewOpeners(app, goal) });
      if (opened) { if (sheet) sheet.close(); }
      else toast(pick('この形では開けませんでした。', 'That view could not be opened.'));
    });
    b.replaceChildren(el('span', 'action-label', view.label), el('span', 'action-hint', view.hint));
    if (!view.available) {
      b.disabled = true;
      b.classList.add('is-disabled');
      b.title = view.reason;
      b.querySelector('.action-hint').textContent = view.reason;
    }
    bar.append(b);
  }
  root.append(bar);
  return root;
}

/** 進み具合の表示。走査は worker で走るので、UI は止まらない。
 *  割合が届くまでは流れる帯（不確定）を出し、届いたら % を右に出す。 */
function progressBox(parent, text) {
  const bar = el('div', 'progress is-indeterminate');
  const fill = el('i');
  bar.append(fill);
  const meta = el('div', 'progress-meta');
  const status = el('div', 'hint', text || '');
  const pct = el('span', 'progress-pct', '');
  pct.setAttribute('aria-hidden', 'true');
  meta.append(status, pct);
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  if (text) bar.setAttribute('aria-label', text);
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  parent.append(bar, meta);
  let best = -1;
  return {
    bar, status, fill,
    set(p) {
      if (!p || !p.all) return;
      const raw = Math.max(0, Math.min(100, Math.round((p.done / p.all) * 100)));
      if (!Number.isFinite(raw)) return;
      const value = Math.max(best, raw);
      best = value;
      bar.classList.remove('is-indeterminate');
      fill.style.width = value + '%';
      bar.setAttribute('aria-valuenow', String(value));
      pct.textContent = value + '%';
    },
    say(s) { status.textContent = s; if (s) bar.setAttribute('aria-label', s); },
    done() { bar.remove(); meta.remove(); },
  };
}

/**
 * @param {HTMLElement} parent
 * @param {unknown} err
 * @param {{ actionLabel?: string, onAction?: (() => void) | null }} [opts]
 */
function beginnerFailure(parent, err, { actionLabel, onAction } = {}) {
  console.error('[hex] analysis view failed', err);
  const box = el('div', 'beginner-empty');
  box.append(el('h4', null, pick('解析結果を表示できませんでした。再試行するか、別の表示タブで確認してください。', 'The analysis result could not be shown')));
  box.append(para(pick(
    'ファイルは開いたままです。別の表示から中身を確認できます。',
    'The file is still open. You can inspect it with another view.')));
  if (onAction) box.append(button(actionLabel || pick('逆アセンブリを見る', 'Show disassembly'), 'chip', onAction));
  parent.append(box);
  return box;
}

/**
 * @param {HTMLElement} parent
 * @param {string} title
 * @param {string} text
 * @param {{ actionLabel?: string, onAction?: (() => void) | null }} [opts]
 */
function beginnerEmpty(parent, title, text, { actionLabel, onAction } = {}) {
  const box = el('div', 'beginner-empty');
  box.append(el('h4', null, title), para(text));
  if (onAction) box.append(button(actionLabel, 'chip', onAction));
  parent.append(box);
  return box;
}

/**
 * 解析の材料（文字列とプログラム索引）をそろえる。
 * どちらも 1 ファイルにつき 1 回で済み、2 回目からはすぐ返る。
 */
async function prepare(app, box, autoWasm = false, signal = null) {
  if (autoWasm) {
    const { assertAutoEngine } = await import('./analysis/auto-control-wasm.js');
    assertAutoEngine();
  }
  // クラスとフィールドの名前がいちばん効くので、まずこれを読む
  if (box) box.say(pick('クラスと、その中の値の名前を読んでいます…', 'Reading classes and their fields…'));
  try {
    await (app.ensureObjcIndex?.() ?? app.ensureObjc?.(app.store?.get?.('sliceIndex')));
  } catch { recordFallback('panels-base:catch_L1616'); }
  try {
    await app.ensureSwift?.();
  } catch { recordFallback('panels-base:catch_L1619'); }
  const scanOptions = onProgress => autoWasm ? { autoWasm, signal, onProgress } : onProgress;
  const strings = await app.ensureStrings(scanOptions((p) => {
    if (box) { box.set(p); box.say(pick('アプリの中の言葉を集めています…', 'Collecting text…')); }
  }));
  const program = await app.ensureProgram(scanOptions((p) => {
    if (box) {
      box.set(p);
      box.say(p.phase === 'functions'
        ? pick('関数の切れ目を調べています…', 'Finding function boundaries…')
        : pick('呼び出し関係とデータ参照を調べています…', 'Mapping calls and data references…'));
    }
  }));
  /*
   * 値のふるまい。名前も文字列も残っていないアプリ（ゲーム本体が C++ のもの）では、
   * ここだけが「その値がその目的のものだ」と言える手がかりになる。
   */
  const ensureShapes = autoWasm ? app.ensureAutoShapes : app.ensureShapes;
  const shapes = await ensureShapes.call(app, (p) => {
    if (box) {
      box.set(p);
      box.say(pick('値の増減のしかたを調べています…', 'Watching how values change…'));
    }
  });
  const cryptoScan = typeof app.ensureCryptoScan === 'function'
    ? await app.ensureCryptoScan(autoWasm).catch(error => {
      if (autoWasm) throw error;
      return null;
    })
    : null;
  return { strings, program, shapes, cryptoScan };
}

/** 目的を選ぶボタンの並び。概要画面と「調べる」画面の両方で使う。 */
function goalChips(app, onPick, { recommended = false } = {}) {
  const wrap = el('div', 'goalchips');
  const shown = recommended
    ? GOALS.filter((g) => ['hp', 'money', 'gacha', 'level', 'network', 'anticheat'].includes(g.id))
    : GOALS;
  for (const g of shown) {
    const b = button(pick(g.ja, g.en), 'goalchip', () => {
      onPick(goalFromPreset(g.id));
    });
    wrap.append(b);
  }
  return wrap;
}

/* 足りない材料を、言い直せる言葉にする。 */
function queryMissingText(what) {
  switch (what) {
    case 'entity':
      return pick('何について知りたいのか（コイン・HP・経験値など）が読み取れませんでした',
        'What to look for (coins, HP, experience…) could not be read from this');
    case 'action':
      return pick('どうなる場所を探すのか（増える・減る・決まる など）が書かれていません',
        'What should happen (increases, decreases, is decided…) is not stated');
    case 'text':
      return pick('調べたいことを、もう少し書いてください', 'Please write a little more');
    default:
      return '';
  }
}

/**
 * 自由入力。「敵にダメージを与える処理」のような文でも受け取る。
 *
 * ここは Goal Compiler の入口。打ち込まれた文を
 *
 *     実体 / できごと / 動き / 期待されるデータフロー / 文脈 / 行き先
 *
 * に分解してから探しにいく。分解の結果はそのまま画面に出す。
 * 「そう受け取りました」を見せないと、外したときに利用者が言い直せない。
 */
function goalInput(app, onPick) {
  const wrap = el('div', 'goal-input');
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = pick('例: 戦闘終了時に経験値が増える場所 / コインの増減 / ガチャでレア度を決めているところ',
    'e.g. where experience increases after a battle, coin balance, where gacha rarity is decided');
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.spellcheck = false;
  const reading = el('div', 'goal-reading');
  reading.hidden = true;

  const showReading = (query) => {
    reading.replaceChildren();
    if (!query || !query.text) { reading.hidden = true; return; }
    reading.hidden = false;
    reading.append(el('b', null, pick('こう受け取りました', 'Understood as')));
    reading.append(el('span', null, describeQuery(query)));
    const bits = [];
    if (query.entity.terms.length) {
      bits.push(pick('探す言葉: ', 'Terms: ') + query.entity.terms.slice(0, 6).join(' / '));
    }
    if (query.dataflow.steps.length) {
      bits.push(pick('期待する形: ', 'Expected shape: ') + query.dataflow.steps.join(' → '));
    }
    if (bits.length) reading.append(el('span', 'goal-reading-detail', bits.join('　·　')));
    for (const m of query.missing) {
      const text = queryMissingText(m);
      if (text) reading.append(el('span', 'goal-reading-missing', '• ' + text));
    }
  };

  const go = () => {
    const query = compileGoal(input.value);
    const goal = query.goal;
    if (!goal) { toast(pick('調べたいことを入力してください。', 'Type what you want to look for.')); return; }
    showReading(query);
    /* 分解した結果を目的に添えて渡す。探索側はこれを使って形まで確かめられる。 */
    onPick(Object.assign({}, goal, { query }));
  };
  input.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') go(); });
  input.addEventListener('input', () => {
    if (!input.value.trim()) { reading.hidden = true; return; }
    showReading(compileGoal(input.value));
  });
  field.append(input, button(pick('探す', 'Search'), 'chip', go));
  wrap.append(field, reading);
  return wrap;
}

/* ── 概要（ファイルを開いて最初に出る画面） ─────────────── */

export function showOverview(app) {
  const info = app.store.get('fileInfo');
  if (!info) { toast(t('err.openFirst')); return; }
  const sheet = new Sheet(pick('このアプリを解析しました', 'This app has been analysed'), {
    onClose: () => { app.backend.onScanProgress = null; },
  });
  const body = sheet.body;

  const openGoal = (goal) => { sheet.close(); showCandidates(app, goal); };
  const hero = el('section', 'purpose-hero');
  hero.append(el('p', 'purpose-kicker', pick('このアプリを解析しました', 'This app has been analysed')));
  hero.append(el('h2', 'purpose-question', pick('何を知りたいですか？', 'What do you want to know?')));
  hero.append(goalInput(app, openGoal));
  body.append(hero, el('div', 'purpose-recommended', pick('おすすめ', 'Recommended')),
    goalChips(app, openGoal, { recommended: true }));

  /* ファイルの専門情報は残すが、目的より先には見せない。 */
  const head = list();
  const slice = app.currentSlice();
  head.append(kvRow(pick('形式', 'Format'), info.format +
    (app.store.get('architecture') ? ' · ' + app.store.get('architecture') : '')));
  head.append(kvRow(pick('大きさ', 'Size'), sizeText(info.size)));
  if (slice && slice.info) {
    head.append(kvRow(pick('種類', 'Type'), slice.info.filetypeName));
    if (slice.info.encrypted) {
      head.append(kvRow(pick('暗号化', 'Encrypted'), pick('されています（読めません）', 'yes — cannot be read')));
    }
  }
  const region = app.codeRegion();
  if (region) head.append(kvRow(pick('コードの区画', 'Code section'), region.name + ' · ' + sizeText(region.size)));
  body.append(disclosure(pick('ファイルの基本情報', 'Basic file information'), {
    build: (into) => into.append(head),
  }));

  /* 裏で走査し、結果は要求されたときに開ける。 */
  const findings = disclosure(pick('このアプリについて分かったこと', 'What was found in this app'));
  const later = el('div');
  findings.body.append(later);
  body.append(findings);

  const expert = disclosure(pick('専門家向けツール', 'Expert tools'), {
    build: (into) => {
      const tools = list();
      tools.append(tapRow(pick('関数・逆コンパイル・CFG', 'Functions, decompiler, and CFG'), {
        sub: pick('ARM64 や制御フローを直接確認します', 'Inspect ARM64 and control flow directly'),
        right: '›',
        onTap: () => { sheet.close(); showTools(app); },
      }));
      tools.append(tapRow(pick('関数の一覧', 'Function list'), {
        right: '›', onTap: () => { sheet.close(); showFunctions(app); },
      }));
      tools.append(tapRow(pick('文字列・セクション・構造', 'Strings, sections, and structure'), {
        right: '›', onTap: () => { sheet.close(); showStructure(app); },
      }));
      into.append(tools);
    },
  });
  expert.classList.add('expert-entry');
  body.append(expert);

  /*
   * 走査はセクション 1 周ぶん。ふつうの大きさなら一瞬だが、
   * 数十 MB のコードでは待たせることになるので、そのときは自分で始めてもらう。
   */
  const BIG = 24 * 1024 * 1024;
  if (region && region.size > BigInt(BIG) && !app.program) {
    const ul = list();
    ul.append(tapRow(pick('このファイルを詳しく調べる', 'Analyse this file in depth'), {
      sub: pick('コードが ' + sizeText(region.size) + ' あります。' +
        '呼び出し関係とデータ参照を索引するので、少し時間がかかります。',
      'The code is ' + sizeText(region.size) + '; indexing calls and references will take a moment.'),
      onTap: () => { ul.remove(); run(); },
    }));
    later.append(ul);
  } else {
    run();
  }

  function run() {
    // 一度出した結果は取っておく。開き直すたびに走らせ直さない。
    const cached = app.autoReport;
    const publishedCxx = cxxMemberIndexForApp(app);
    if (cached && region && cached.key === region.id && cached.gen === app.symbols.gen &&
        (cached.cxxFields || null) === publishedCxx && (cached.cxxRevision || 0) === (publishedCxx?.revision || 0)) {
      app._syncAutoReportWasmAnalysis?.(cached.report);
      renderAutoReport(app, sheet, later, cached.report, region);
      return;
    }
    const box = progressBox(later, pick('中身を調べています…', 'Looking inside…'));
    let cancelled = false;
    const runEpoch = app.backend?.gen;
    const runSlice = app.sliceIndex;
    const isStale = () => cancelled || !sheet.root.isConnected || app.backend?.gen !== runEpoch || app.sliceIndex !== runSlice;
    const runController = new AbortController();
    sheet.onClose = () => {
      cancelled = true;
      if (!runController.signal.aborted) runController.abort('analysis-sheet-closed');
      app.backend.onScanProgress = null;
    };

    prepare(app, box, true, runController.signal).then(async ({ strings, program, shapes, cryptoScan }) => {
      if (isStale()) return;
      let recognition=null;
      try {
        recognition = await app.ensureRecognition?.({autoWasm:true, maxFunctions:350000, knowledgeLimit:512});
      } catch (error) {
        if (error?.code === 'AUTO_WASM_REQUIRED') throw error;
        recordFallback('auto:recognition-input', error);
      }
      if (isStale()) return;
      const cxxFields = cxxMemberIndexForApp(app);
      const cxxRevision = cxxFields?.revision || 0;
      const sliceInfo = app.currentSlice?.()?.info || null;
      const wasmInputs = await buildWasmAnalysisInputs(app, {
        autoWasm: true,
        region,
        program,
        symbols: app.symbols,
        signal: runController.signal,
      });
      if (isStale()) return;
      const analyze = makeAnalyzer(app, region, runController.signal, true);
      let report;
      try {
        if (analyze?.prepareWorker) pinpointWorkerStartup.set(analyze, analyze.prepareWorker);
        report = await autoAnalyze({
          cxxFields,
          strings, program, symbols: app.symbols, region, fields: app.fields,
          shapes, cryptoScan, recognition,
          image: wasmInputs.image ?? app.image ?? app.backend?.image ?? null,
          dataSections: wasmInputs.dataSections ?? (Array.isArray(app.dataSections) ? app.dataSections : null),
          objcModel: app.objcModel ?? null,
          swiftModel: app.swiftModel ?? null,
          codeBytes: wasmInputs.codeBytes ?? app.codeBytes ?? null,
          dataBytes: app.dataBytes ?? null,
          textConstBytes: app.textConstBytes ?? null,
          textConstVa: app.textConstVa ?? null,
          dataVa: app.dataVa ?? null,
          imageBase: wasmInputs.imageBase ?? app.imageBase ?? app.image?.imageBase ?? sliceInfo?.textVM ?? null,
          textVa: wasmInputs.textVa ?? undefined,
          textLo: wasmInputs.textLo ?? undefined,
          textHi: wasmInputs.textHi ?? undefined,
          apisByFunc: wasmInputs.apisByFunc ?? undefined,
          pointerFormat: wasmInputs?.pointerFormat ?? undefined,
          architecture: wasmInputs.architecture || app.store?.get?.('architecture') || app.currentSlice?.()?.capability?.architecture || sliceInfo?.architecture || null,
          analyze,
          scanAccess: makePinpointAccessScanner(app, region, runController.signal, true),
          isCancelled: () => isStale(),
          onProgress: (p) => {
            box.set({ done: p.done, all: p.all });
            /*
             * 何個目まで進んだかを文にも出す。目的 16 個を 1 つずつ絞る間は
             * 10 秒ほど同じ文言のままになるので、棒だけだと止まったように見える。
             */
            box.say(autoPhaseText(p.phase) +
              (p.all > 1 ? pick('（' + (p.done + 1) + ' / ' + p.all + '）',
                ' (' + (p.done + 1) + ' / ' + p.all + ')') : ''));
          },
        });
      } finally {
        analyze?.dispose?.();
      }
      box.done();
      if (isStale()) return;
      app.autoReport = { report, key: region ? region.id : null, gen: app.symbols.gen, cxxFields, cxxRevision };
      app._syncAutoReportWasmAnalysis?.(report);
      void app.persistAnalysisSession?.(['autoReport', 'lastGoal']);
      renderAutoReport(app, sheet, later, report, region);
    }).catch((err) => {
      box.done();
      if (!cancelled && sheet.root.isConnected) {
        beginnerFailure(later, err, {
          actionLabel: pick('関数の一覧を見る', 'Show the function list'),
          onAction: () => { sheet.close(); showFunctions(app); },
        });
      }
    });
  }
}

function autoPhaseText(phase) {
  switch (phase) {
    case 'features': return pick('言葉を機能ごとに分けています…', 'Sorting the text by feature…');
    case 'map': return pick('アプリを部品に分けています…', 'Splitting the app into parts…');
    case 'goals': return pick('目的ごとに、関係のありそうな関数を採点しています…', 'Scoring candidates for every goal…');
    case 'pinpoint': return pick('値を 1 つに絞り込んでいます…', 'Narrowing each goal down to one value…');
    case 'verify': return pick('候補を逆アセンブルして、対象の値かどうかを確認しています…',
      'Disassembling the candidates to confirm…');
    case 'pinpoint-fn': return pick('その値を書き換えている処理を確かめています…',
      'Confirming which routine changes it…');
    case 'notable': return pick('よく使われている処理を選んでいます…', 'Picking the routines that matter…');
    case 'deep': return pick('有力な関数の中身を読んでいます…', 'Reading the strongest candidates…');
    default: return pick('まとめています…', 'Wrapping up…');
  }
}

/**
 * 自動解析の特定用。位置をまとめて渡して、1 回の走査で全部の読み書きを取る。
 * 候補ごとにセクションを舐め直すと、数十 MB × 候補数になってしまうため。
 */
function makeAccessScanner(app, region, signal = null) {
  return makePinpointAccessScanner(app, region, signal);
}

/**
 * その目的の「これです」を用意する。
 *
 * 自動解析ですでに決着していればそれを使い、なければその場で決めにいく。
 * 同じ目的を開き直すたびに逆アセンブルし直さないよう、結果は取っておく。
 */
const PINNED_CACHE_MAX_ENTRIES = 128;
const ROLE_CACHE_MAX_ENTRIES = 4096;

async function pinnedFor(app, goal, ctx) {
  if (!goal) return null;
  const cxxFields = cxxMemberIndexForApp(app);
  const report = app.autoReport && app.autoReport.report ? app.autoReport.report : null;
  const fromAuto = report && report.pinned
    ? report.pinned.find((p) => p.goal && p.goal.id === goal.id && p.goal.text === goal.text)
    : null;
  if (fromAuto && (app.autoReport.cxxFields || null) === cxxFields &&
      (app.autoReport.cxxRevision || 0) === (cxxFields?.revision || 0)) return fromAuto;

  if (!app.pinnedCache) app.pinnedCache = new Map();
  const region = ctx.region;
  const autoVerify = canVerifyPinpointWithWasm(app);
  const key = JSON.stringify([
    goal.id, goal.text, autoVerify, app.backend?.gen ?? 0, app.sliceIndex ?? 0, region?.id ?? null,
    app.symbols.gen, cxxFields?.snapshotId, cxxFields?.revision,
  ]);
  let entry = lruGet(app.pinnedCache, key);
  if (!entry) {
    if (ctx.box) ctx.box.say(pick('値を 1 つに絞り込んでいます…', 'Narrowing down to one value…'));
    const sharedController = new AbortController();
    const analyze = makeAnalyzer(app, region, sharedController.signal, autoVerify);
    const common = {
      goal,
      fields: app.fields,
      cxxFields,
      wasmAnalysis: app.v6Workbench?.getWasmAnalysis?.() ?? report?.wasmAnalysis ?? null,
      cxxRtti: app.v6Workbench?.getCxxRtti?.() ?? report?.wasmAnalysis?.cxxRtti ?? null,
      shapes: ctx.shapes || app.shapes || null,
      program: ctx.program,
      symbols: app.symbols,
      strings: ctx.strings || [],
      region,
      map: report ? report.map : null,
      textAt: stringLookup(ctx.strings || []),
      signal: sharedController.signal,
      analyze,
      scanAccess: makeAccessScanner(app, region, sharedController.signal),
      budget: { left: 48 },
      limit: 12,
      onProgress: (x) => { if (ctx.box) ctx.box.set(x); },
    };
    let retryableFailure = false;
    const attempt = async (operation) => {
      try { return await operation(); }
      catch (error) {
        if (sharedController.signal.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' ||
            error?.code === 'pinpoint-analysis-timeout' || error?.code === 'pinpoint-access-timeout') {
          retryableFailure = true;
        }
        return null;
      }
    };
    const promise = (async () => {
      try {
        let pin = null;
        if (app.fields?.classCount || cxxFields?.fieldCount) {
          pin = await attempt(() => pinpointField(common));
        }
        const field = pin;
        const undecided = (p) => !p || !p.top ||
          verdictRank(p.verdict) <= verdictRank(VERDICT.AMBIGUOUS);
        if (undecided(pin) && ((ctx.ranked && ctx.ranked.length) || (common.shapes && common.shapes.size))) {
          const loc = await attempt(() => pinpointLocation(Object.assign({}, common, { ranked: ctx.ranked || [] })));
          if (beats(loc, pin)) pin = loc;
        }
        if (undecided(pin) && ((ctx.ranked && ctx.ranked.length) || common.cxxRtti?.classes?.length)) {
          const fn = await attempt(() => pinpointFunction(Object.assign({}, common, { ranked: ctx.ranked })));
          pin = pickWithFunction(beats, fn, field, pin);
        }
        return pin;
      } finally {
        analyze?.dispose?.();
      }
    })();
    entry = { promise, controller: sharedController, waiters: 0, settled: false };
    lruSet(app.pinnedCache, key, entry, PINNED_CACHE_MAX_ENTRIES, (e) => e.settled && e.waiters === 0);
    promise.then(() => {
      entry.settled = true;
      if ((sharedController.signal.aborted || retryableFailure) && app.pinnedCache.get(key) === entry) {
        app.pinnedCache.delete(key);
      }
    }, () => {
      entry.settled = true;
      if (app.pinnedCache.get(key) === entry) app.pinnedCache.delete(key);
    });
  }
  const callerSignal = ctx.signal || null;
  if (callerSignal?.aborted) return null;
  entry.waiters += 1;
  let released = false;
  const release = (aborted) => {
    if (released) return;
    released = true;
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (aborted && !entry.settled && entry.waiters === 0) {
      if (!entry.controller.signal.aborted) entry.controller.abort('pinned-waiters-aborted');
      if (app.pinnedCache.get(key) === entry) app.pinnedCache.delete(key);
    }
  };
  if (!callerSignal) {
    try { return await entry.promise; }
    finally { release(false); }
  }
  return await new Promise((resolve, reject) => {
    const onAbort = () => {
      release(true);
      resolve(null);
    };
    callerSignal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => { callerSignal.removeEventListener('abort', onAbort); release(false); resolve(res); },
      (err) => { callerSignal.removeEventListener('abort', onAbort); release(false); reject(err); },
    );
  });
}

/**
 * 3 通りの決め方（値の名前・場所・処理）のうち、どちらの答えを採るか。
 *
 * 判定（確定 > ほぼ確実 > 絞りきれていません）が先。**同じ判定なら確からしさで比べる**。
 * ここを判定だけで比べていたころ、「絞りきれていません 52%」の場所が
 * 「絞りきれていません 99.9%」の処理を押しのけて見出しに出ていた。
 * どちらも決着していないときこそ、材料の多いほうを見せないと意味がない。
 */
function beats(next, cur) {
  if (!next || !next.top) return false;
  if (!cur || !cur.top) return true;
  const rank = verdictRank(next.verdict) - verdictRank(cur.verdict);
  if (rank !== 0) return rank > 0;
  return pinStrength(next) > pinStrength(cur);
}

/*
 * 一覧に並んだ処理を、実際に開いて「何をしているか」に書き換える。
 *
 * ここが無かったころ、一覧はこう出ていた:
 *
 *     sub_100036588
 *     0x100036588
 *     中で数値の計算をしている（45 回の掛け算）
 *
 * 掛け算をしている関数は 10 万個ある。読む人は結局、自分で開いて
 * 1339 命令を読むしかない。それでは半分手作業のままになる。
 *
 * 開くのは重い（1 個で数百ミリ秒かかることもある）ので、一覧を出したあとに
 * 走らせて、言えたものから順に差し替える。シートが閉じたらそこでやめる。
 */
const PURPOSE_ROWS = 10;

/** 答えに選ばれた処理 1 個ぶんの「何をしているか」を、見出しの下に足す。 */
async function describeAnswer(app, region, program, strings, addr, into, signal = null) {
  const analyze = makeAnalyzer(app, region, signal);
  if (!analyze || !into) { analyze?.dispose?.(); return; }
  const range = program ? program.functionRange(addr) : null;
  let model = null;
  try {
    try { model = await analyze(addr, range ? range.end : null); } catch { model = null; }
  } finally {
    analyze?.dispose?.();
  }
  if (signal?.aborted || !model || !into.isConnected) return;
  let text = '';
  try {
    text = purposeText(describePurpose({
      model, addr, fields: app.fields,
      owner: app.fields ? app.fields.ownerOf(addr) : null,
      textAt: stringLookup(strings || []),
    }));
  } catch { text = ''; }
  if (text) into.append(para(pick('この処理がしていること: ' + text,
    'What this routine does: ' + text), 'sub'));
}

async function fillPurpose(app, region, program, strings, rows, signal = null) {
  const analyze = makeAnalyzer(app, region, signal);
  if (!analyze || !rows || !rows.length) { analyze?.dispose?.(); return; }
  try {
    const lookup = stringLookup(strings || []);
    const targets = rows.slice(0, PURPOSE_ROWS);
    let cursor = 0;
    const worker = async () => {
      while (cursor < targets.length) {
        const r = targets[cursor++];
        if (signal?.aborted || !r.row.isConnected) return; // 閉じられた。追いかけない。
        const range = program ? program.functionRange(r.addr) : null;
        let model = null;
        try { model = await analyze(r.addr, range ? range.end : null); } catch { model = null; }
        if (signal?.aborted || !model || !r.row.isConnected) continue;
        let text = '';
        try {
          const owner = app.fields ? app.fields.ownerOf(r.addr) : null;
          text = purposeText(describePurpose({
            model, addr: r.addr, fields: app.fields, owner, textAt: lookup,
          }));
        } catch { text = ''; }
        if (!text) continue;
        const sub = r.row.querySelector('.sub');
        if (!sub) continue;
        /*
         * 「たぶん 🎒 アイテムに関わる処理（判定）」のような下見は、ここで消す。
         * 命令から確かめた文と、名前から当てた推測を並べると、読む人は
         * どちらを信じればいいのか分からなくなる。確かめたほうだけを残す。
         */
        sub.textContent = text + '\n' + r.rest;
      }
    };
    const concurrency = Math.min(3, targets.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    analyze?.dispose?.();
  }
}

/** 自動解析の深掘り用。関数 1 つを解析してモデルだけ返す。 */
function makeAnalyzer(app, region, signal = null, autoVerify = false) {
  return makePinpointAnalyzer(app, region, signal, undefined, { autoVerify });
}

/* ────────────────────────────────────────────────────────────
   アプリの地図 — 上から降りていくための画面
   ────────────────────────────────────────────────────────────

   部品 → クラス → 値（フィールド）→ 触っている場所 → 命令。
   1 画面に出るのは常に十数個までにする。数万の関数を一覧にしない。 */

/** 地図の 1 行（部品）。 */
function subsystemRow(app, sub, onTap) {
  const parts = [];
  if (sub.classCount) parts.push(pick(sub.classCount + ' クラス', sub.classCount + ' classes'));
  if (sub.methods) parts.push(pick(sub.methods + ' メソッド', sub.methods + ' methods'));
  if (sub.fields) parts.push(pick(sub.fields + ' 個の値', sub.fields + ' fields'));
  const sample = (sub.classes || []).slice(0, 3).map((c) => c.name).join('、') ||
    (sub.functions || []).slice(0, 2).map((f) => f.name || fnLabel(app, f.addr)).join('、');
  const row = tapRow(sub.label, {
    sub: parts.join('  ·  ') + (sample ? '\n' + trimText(sample, 60) : ''),
    right: '›',
    onTap,
  });
  const glyph = icon(({ battle: 'goal-attack', network: 'network', settings: 'settings', item: 'goal-item',
    purchase: 'goal-purchase', ads: 'goal-ads', ranking: 'goal-medal', tutorial: 'learn', save: 'export',
    system: 'tools', anticheat: 'results' })[sub.id] || 'structure');
  if (glyph) row.prepend(glyph);
  return row;
}

export function showAppMap(app, map) {
  const m = map || (app.autoReport && app.autoReport.report ? app.autoReport.report.map : null);
  if (!m || !m.subsystems.length) {
    toast(pick('地図を作れませんでした。', 'No map could be built.'));
    return;
  }
  const sheet = new Sheet(pick('アプリの地図', 'Map of this app'));
  const body = sheet.body;

  body.append(para(m.byStrings
    ? pick('このファイルには Objective-C のクラス表がないため、' +
      '参照している文字列のみで大まかに分類した簡易マップです。',
    'This binary has no Objective-C class table, so the grouping is based on text alone — a rough map.')
    : pick('このアプリを、担当ごとの部品に分けました。' +
      'まず部品を選び、次にクラス、そのクラスが持っている値、と降りていけます。',
    'The app grouped into parts. Pick a part, then a class, then the values it holds.')));

  const ul = list();
  for (const sub of m.subsystems) {
    ul.append(subsystemRow(app, sub, () => { sheet.close(); showSubsystem(app, sub); }));
  }
  body.append(ul);

  if (m.unclassified) {
    const rest = list();
    rest.append(tapRow(pick('分類できなかったクラス', 'Classes that could not be grouped'), {
      right: String(m.unclassified),
      sub: pick('名前からも、使っている言葉からも、担当が読み取れなかったものです',
        'Nothing in the name, text or calls said what these are for'),
      onTap: () => {
        sheet.close();
        showSubsystem(app, {
          id: 'unknown', icon: '❓',
          label: pick('分類できなかったクラス', 'Unclassified'),
          classes: m.unclassifiedClasses || [], classCount: m.unclassified,
        });
      },
    }));
    body.append(rest);
  }

  body.append(para(pick(
    '※ 部品の分け方は、クラス名・参照している文字列・呼んでいる API の 3 つを足して決めています。' +
    'どれも実際にバイナリにあるものですが、分類そのものは推測です。',
    'Grouping combines class names, referenced text and called APIs. All are real, but the grouping itself is a guess.'), 'sub'));
}

/** 部品 1 つの中身（クラスの一覧）。 */
export function showSubsystem(app, sub) {
  const sheet = new Sheet(sub.label);
  const body = sheet.body;
  const classes = sub.classes || [];

  if (classes.length) {
    body.append(para(pick(
      'この部品を担当しているクラスです。上にあるものほど、担当がはっきりしていて、よく使われています。',
      'The classes in this part, clearest and most-used first.')));
    const ul = list();
    for (const c of classes.slice(0, 60)) {
      const parts = [];
      if (c.methods) parts.push(pick(c.methods + ' メソッド', c.methods + ' methods'));
      if (c.fields) parts.push(pick(c.fields + ' 個の値', c.fields + ' fields'));
      if (c.calls) parts.push(pick('呼ばれた回数 ' + c.calls, 'called ' + c.calls + '×'));
      if (c.superName) parts.push(pick(c.superName + ' の仲間', 'extends ' + c.superName));
      ul.append(tapRow(c.name, {
        sub: parts.join('  ·  '),
        right: '›',
        onTap: () => { sheet.close(); showClass(app, c.name); },
      }));
    }
    body.append(ul);
    if (classes.length > 60) {
      body.append(para(pick('※ 上位 60 クラスだけ出しています。', 'Showing the top 60 classes only.'), 'sub'));
    }
  }

  // クラスがないファイルでは、関数を直接並べる
  if (sub.functions && sub.functions.length) {
    body.append(para(pick(
      'この部品に関係する言葉を使っている関数です。',
      'Functions that use text belonging to this part.')));
    const ul = list();
    for (const f of sub.functions.slice(0, 40)) {
      ul.append(tapRow(f.name || fnLabel(app, f.addr), {
        sub: addrHex(f.addr) + (f.samples && f.samples.length
          ? '\n' + f.samples.map((s) => '「' + trimText(s, 22) + '」').join(' ') : ''),
        onTap: () => { sheet.close(); showFunctionReport(app, f.addr); },
      }));
    }
    body.append(ul);
  }

  if (!classes.length && !(sub.functions || []).length) {
    body.append(para(pick('中身を取り出せませんでした。', 'Nothing could be listed here.')));
  }
}

function toBigIntAddr(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      const b = BigInt(trimmed);
      return b >= 0n ? b : null;
    } catch { return null; }
  }
  return null;
}

function navigateToClassMethod(app, sheet, addr) {
  const fnBig = toBigIntAddr(addr);
  if (fnBig == null) return;
  sheet.close();
  if (!openFunctionSurface(app, fnBig, 'pseudocode')) {
    showFunctionReport(app, fnBig);
  }
}

function resolveObjcClassInfo(app, className) {
  if (!app?.fields) return null;
  const direct = app.fields.classInfo(className);
  if (direct) return direct;
  if (app.fields.classes instanceof Map) {
    for (const [rawName, entry] of app.fields.classes.entries()) {
      const demangled = demangleSwiftObjcBridgeName(rawName);
      if (demangled && (demangled === className || demangled.split('.').at(-1) === className)) {
        return entry;
      }
    }
  }
  return null;
}

function findSwiftTypeInfo(app, className) {
  const runtime = app?.swiftRuntime || null;
  const model = app?.swiftModel || runtime?.model || null;
  const types = Array.isArray(model?.types) ? model.types : (Array.isArray(runtime?.types) ? runtime.types : []);
  if (!types.length) return null;
  const bridged = demangleSwiftObjcBridgeName(className);
  const candidates = [className, bridged, bridged?.split('.').at(-1)].filter(Boolean);
  for (const key of candidates) {
    const byMap = runtime?.typesByName?.get?.(key);
    if (byMap) return byMap;
  }
  for (const t of types) {
    if (!t) continue;
    const qn = t.qualifiedName || t.fullName || (t.moduleName && t.name ? `${t.moduleName}.${t.name}` : null);
    for (const key of candidates) {
      if (qn === key || t.name === key || t.typeName === key) return t;
    }
  }
  return null;
}

function findCxxSymbolMethods(app, resolvedName, existingAddrs) {
  const syms = app?.symbols;
  if (!syms?.names || !syms?.addrs || !resolvedName) return [];
  const out = [];
  const prefix = resolvedName + '::';
  for (let i = 0; i < syms.names.length && out.length < 160; i++) {
    const raw = syms.names[i];
    if (!raw || /^_?_Z(TV|TI|TS|GV|TT)/.test(raw)) continue;
    const fnBig = toBigIntAddr(syms.addrs[i]);
    if (fnBig == null || existingAddrs.has(fnBig.toString())) continue;
    const id = cxxAbiFunctionIdentity(raw);
    let matched = !!(id && id.owner === resolvedName);
    let fullReadable = null;
    if (!matched) {
      fullReadable = readableName(raw);
      if (fullReadable && fullReadable !== raw && fullReadable.startsWith(prefix)) matched = true;
    }
    if (!matched) continue;
    existingAddrs.add(fnBig.toString());
    out.push({
      addr: fnBig,
      raw,
      title: shortName(raw, { keepNamespace: true }),
      readable: fullReadable || readableName(raw),
    });
  }
  return out;
}

function renderSwiftTypeSheet(app, swiftType, bridgeInfo) {
  const swiftName = swiftType.qualifiedName || swiftType.fullName
    || (swiftType.moduleName && swiftType.name ? `${swiftType.moduleName}.${swiftType.name}` : (swiftType.name || swiftType.typeName || 'Swift Type'));
  const sheet = new Sheet(swiftName);
  const body = sheet.body;

  const head = el('div', 'fn-head');
  head.append(el('div', 'fn-name', swiftName));
  const kindLabel = swiftType.kind === 'struct'
    ? pick('Swift 構造体', 'Swift Struct')
    : swiftType.kind === 'enum'
      ? pick('Swift 列挙型', 'Swift Enum')
      : (bridgeInfo ? pick('Swift クラス（ObjC ブリッジ）', 'Swift Class (ObjC Bridge)') : pick('Swift クラス', 'Swift Class'));
  const meta = [kindLabel];
  if (swiftType.moduleName) meta.push(pick('モジュール: ' + swiftType.moduleName, 'Module: ' + swiftType.moduleName));
  if (swiftType.generic) meta.push(pick('ジェネリック', 'Generic'));

  const runtime = app?.swiftRuntime || null;
  const model = app?.swiftModel || runtime?.model || null;
  let superName = swiftType.superclassName || bridgeInfo?.superName || null;
  if (!superName && swiftType.superclassType != null && runtime?.typesByAddress) {
    const sup = runtime.typesByAddress.get(String(swiftType.superclassType));
    if (sup) superName = sup.qualifiedName || sup.fullName || sup.name || null;
  }
  if (!superName && Array.isArray(swiftType.overrides) && swiftType.overrides.length) {
    superName = swiftType.overrides.find((ov) => ov?.baseClassName)?.baseClassName || null;
  }
  if (superName) meta.push(pick(superName + ' を継承', 'extends ' + superName));

  const complete = model?.complete === true && !(swiftType.warnings?.length);
  meta.push(complete
    ? pick('確定度: 完全（メタデータ確認済み）', 'Certainty: Complete (metadata verified)')
    : pick('確定度: 部分的（メタデータ不完全）', 'Certainty: Partial (incomplete metadata)'));
  head.append(el('div', 'fn-range', meta.join('  ·  ')));
  body.append(head);

  // Addresses
  const addrRows = [];
  const descAddr = toBigIntAddr(swiftType.address ?? swiftType.addr);
  if (descAddr != null) addrRows.push([pick('型記述子', 'Type descriptor'), addrHex(descAddr)]);
  const metaAcc = toBigIntAddr(swiftType.metadataAccessor);
  if (metaAcc != null) addrRows.push([pick('メタデータアクセサ', 'Metadata accessor'), addrHex(metaAcc)]);
  const fieldDesc = toBigIntAddr(swiftType.fieldDescriptor);
  if (fieldDesc != null) addrRows.push([pick('フィールド記述子', 'Field descriptor'), addrHex(fieldDesc)]);
  const destroyAddr = toBigIntAddr(swiftType.destroy);
  if (destroyAddr != null) addrRows.push(['destroy', addrHex(destroyAddr)]);
  if (bridgeInfo?.addr != null) {
    const bAddr = toBigIntAddr(bridgeInfo.addr);
    if (bAddr != null) addrRows.push([pick('ObjC クラス構造体', 'ObjC class struct'), addrHex(bAddr)]);
  }
  if (addrRows.length) {
    body.append(el('div', 'sec-title', pick('アドレス・メタデータ', 'Addresses & Metadata')));
    const ul = list();
    for (const [k, v] of addrRows) ul.append(kvRow(k, v));
    body.append(ul);
  }

  // Conformances / Protocols
  const confs = [];
  const seenProto = new Set();
  const typeKey = descAddr != null ? `type@${descAddr.toString()}` : null;
  if (typeKey && runtime?.conformancesByType?.get(typeKey)) {
    for (const c of runtime.conformancesByType.get(typeKey)) {
      const pName = c?.protocolName || (c?.protocol != null ? addrHex(c.protocol) : null);
      if (pName && !seenProto.has(pName)) { seenProto.add(pName); confs.push(pName); }
    }
  } else if (Array.isArray(model?.conformances) && descAddr != null) {
    for (const c of model.conformances) {
      if (c && toBigIntAddr(c.typeRef) === descAddr) {
        const pObj = c.protocol != null ? runtime?.protocolsByAddress?.get(String(c.protocol)) : null;
        const pName = pObj?.qualifiedName || pObj?.name || c.protocolName || (c.protocol != null ? addrHex(c.protocol) : null);
        if (pName && !seenProto.has(pName)) { seenProto.add(pName); confs.push(pName); }
      }
    }
  }
  for (const p of bridgeInfo?.protocols || []) {
    const pName = typeof p === 'string' ? p : (p?.name || null);
    if (pName && !seenProto.has(pName)) { seenProto.add(pName); confs.push(pName); }
  }
  if (confs.length) {
    body.append(el('div', 'sec-title', pick('適合プロトコル（' + confs.length + '）', 'Protocol conformances  (' + confs.length + ')')));
    const ul = list();
    for (const pName of confs.slice(0, 60)) ul.append(kvRow(pick('プロトコル', 'Protocol'), pName));
    body.append(ul);
  }

  // Fields / Enum cases
  const fields = Array.isArray(swiftType.fields) ? swiftType.fields : [];
  if (fields.length) {
    const secTitle = swiftType.kind === 'enum'
      ? pick('列挙ケース（' + fields.length + '）', 'Enum cases  (' + fields.length + ')')
      : pick('メンバー / フィールド（' + fields.length + '）', 'Members / Fields  (' + fields.length + ')');
    body.append(el('div', 'sec-title', secTitle));
    const ul = list();
    for (const f of fields.slice(0, 100)) {
      const fName = f?.name || '?';
      const parts = [];
      if (swiftType.kind === 'enum') {
        parts.push(f?.indirect ? 'indirect case' : 'case');
      } else {
        parts.push(f?.isVar ? 'var' : 'let');
      }
      const typeText = f?.typeName || f?.type?.name || f?.mangledTypeEncoding?.readable || f?.mangledTypeEncoding?.mangled || '';
      if (typeText) parts.push(String(typeText));
      ul.append(kvRow(fName, parts.join('  ·  ')));
    }
    body.append(ul);
  } else if (bridgeInfo?.ivars?.length) {
    body.append(el('div', 'sec-title', pick('メンバー / フィールド（' + bridgeInfo.ivars.length + '）', 'Members / Fields  (' + bridgeInfo.ivars.length + ')')));
    const ul = list();
    for (const iv of bridgeInfo.ivars) {
      const hasOffset = iv.offset != null;
      const type = typeWord(iv.type);
      ul.append(tapRow(ivarDisplayName(bridgeInfo.ivars, iv), {
        sub: (type ? type + '  ·  ' : '') + (hasOffset ? pick('先頭から ' + offsetHex(BigInt(iv.offset)), 'at ' + offsetHex(BigInt(iv.offset))) : pick('オフセット不明', 'offset unknown')),
        right: hasOffset ? '›' : '',
        disabled: !hasOffset,
        onTap: hasOffset ? () => { sheet.close(); showField(app, bridgeInfo.name, iv); } : undefined,
      }));
    }
    body.append(ul);
  } else {
    body.append(para(pick('この型のフィールド情報は取得できませんでした。', 'No field metadata was recovered for this type.')));
  }

  appendClassMethodSection(app, sheet, swiftName, pick('メソッド / vtable', 'Methods / VTable'), swiftTypeMethods(swiftType, bridgeInfo));
}

const CLASS_METHOD_PAGE = 80;

/** One section of class methods. The title is the count the class list shows;
 * rows whose code was not found stay in it and say so. */
function appendClassMethodSection(app, sheet, ownerName, title, methods) {
  if (!methods.length) return;
  const body = sheet.body;
  const count = methods.length.toLocaleString();
  body.append(el('div', 'sec-title', pick(`${title}（${count}）`, `${title}  (${count})`)));
  const missing = methods.reduce((sum, m) => sum + (m.addr == null ? 1 : 0), 0);
  if (missing) {
    body.append(para(pick(
      `このうち ${missing.toLocaleString()} 件は、処理のコードがファイルから読み取れませんでした。`,
      `The code of ${missing.toLocaleString()} of these could not be read from the file.`), 'sub'));
  }
  const ul = list();
  body.append(ul);
  let shown = 0;
  const showMore = () => {
    for (const m of methods.slice(shown, shown + CLASS_METHOD_PAGE)) ul.append(classMethodRow(app, sheet, ownerName, m));
    shown = Math.min(methods.length, shown + CLASS_METHOD_PAGE);
    if (shown >= methods.length) return;
    const left = (methods.length - shown).toLocaleString();
    const more = tapRow(pick(`続きを表示（残り ${left} 件）`, `Show more (${left} left)`), { onTap:() => { more.remove(); showMore(); } });
    ul.append(more);
  };
  showMore();
}

function classMethodRow(app, sheet, ownerName, m) {
  const known = m.kind === 'objc' ? null : (m.name || (m.addr == null ? null : app.symbols?.nameAt?.(m.addr)));
  // REG-VSLOT-NAME (tests/ui/virtual-slot-names.test.mjs)
  const virtual = m.kind === 'virtual' ? virtualSlotWords(app, { addr:m.addr, slot:m.slot, name:known }, ownerName) : null;
  const symName = virtual ? virtual.real : known;
  const slot = virtual ? virtual.number : m.slot == null ? 'method' : `vtable[${m.slot}]`;
  const title = m.kind === 'objc' ? m.name
    : symName ? shortName(symName, { keepNamespace:true })
      : virtual ? slot : `${ownerName}.${slot}`;
  const parts = m.kind === 'objc' || title === slot ? [] : [slot];
  if (virtual) parts.push(...virtual.details);
  if (m.addr != null) parts.push(addrHex(m.addr));
  else parts.push(m.pure ? pick('純粋仮想（コードなし）', 'pure virtual (no code)') : pick('コード不明', 'code not found'));
  if (m.async) parts.push('async');
  if (m.throws) parts.push('throws');
  const full = m.kind === 'virtual' && symName ? readableName(symName) : null;
  if (full && full !== title && full !== symName) parts.push(full);
  return tapRow(title, {
    sub:parts.join('  ·  '),
    right:m.addr == null ? '' : '›',
    disabled:m.addr == null,
    onTap:m.addr == null ? undefined : () => navigateToClassMethod(app, sheet, m.addr),
  });
}

/** クラス 1 つ。ここが「どれがどの処理か」のいちばん分かりやすい単位。 */
export function showClass(app, className, kind = null, sourceClass = null) {
  if (openClassSheet(app, className, kind, sourceClass) !== false) tagOpenSheet({ kind:'class', name:className, type:kind });
}

function openClassSheet(app, className, kind, sourceClass) {
  const def = kind === 'dwarf' ? app.symbols?.dwarfTypeByName?.(className) : null;
  if (def) {
    const sheet = new Sheet(className);
    const rows = list();
    rows.append(groupRow(`DWARF · ${def.kind} ${className} · ${sizeText(def.byteSize)}`));
    for (const f of def.fields) {
      const size = f.isBitfield ? pick('ビットフィールド', 'Bit field') : sizeText(f.size);
      rows.append(kvRow(f.name, f.type, `+0x${f.offset.toString(16)} · ${size}`));
    }
    let uses = 0;
    for (const [addr, fn] of app.symbols.functionDwarfTypes) {
      const vars = (fn.stackVars || []).filter(v => v.structName === def.name);
      const params = Object.values(fn.params || {}).filter(p => p.structName === def.name && !vars.some(v => v.name === p.name));
      if (!vars.length && !params.length) continue;
      if (!uses++) rows.append(groupRow(pick('変数と引数', 'Variables and parameters')));
      const name = app.symbols.nameAt(BigInt(addr)) || addrHex(BigInt(addr));
      rows.append(kvRow(name, [...params, ...vars].map(v => v.name).join(', ')));
    }
    sheet.body.append(rows);
    return;
  }
  // REG-DROP-CLASS-LABELS (investigation-candidate-presentation): query
  // RTTI may precede the workbench. Use the selected class even if another
  // language has a class of the same name.
  const selected = kind === 'cxx' && (sourceClass?.className || sourceClass?.name) === className ? sourceClass : null;
  const info = selected ? null : resolveObjcClassInfo(app, className);
  const swiftType = selected ? null : findSwiftTypeInfo(app, className);

  if (swiftType && (!info || demangleSwiftObjcBridgeName(info.name))) {
    renderSwiftTypeSheet(app, swiftType, info);
    return;
  }

  if (!info) {
    const cxxRtti = app.v6Workbench?.getCxxRtti?.() ?? app.autoReport?.report?.wasmAnalysis?.cxxRtti ?? null;
    const cxxSymList = app.symbols ? findCxxClasses(app.symbols) : [];
    const cxxSymClass = cxxSymList.find((c) => c && c.name === className) || null;
    const rttiClasses = Array.isArray(cxxRtti?.classes) ? cxxRtti.classes : [];
    // The short name is only a guess for a name no list row has: with the
    // symbol class `Foo` open, the slots of `Ns::Foo` are another class's.
    const cxxClass = selected || rttiClasses.find((c) => c && (c.className || c.name) === className)
      || (cxxSymClass ? null : rttiClasses.find((c) => c && c.shortClassName === className)) || null;
    const resolvedName = cxxClass?.className || cxxSymClass?.name || className;
    const classLayout = app.v6Workbench?.getClassFields?.(resolvedName)
      ?? (resolvedName !== className ? app.v6Workbench?.getClassFields?.(className) : null)
      ?? null;

    if (!cxxClass && !cxxSymClass && !classLayout) {
      const unified = app.v6Workbench?.getUnifiedMetadata?.() ?? null;
      const unifiedPools = unified ? [unified.classes, unified.types, unified.objcClasses, unified.cxxClasses, unified.swiftTypes] : [];
      let unifiedEntry = null;
      for (const pool of unifiedPools) {
        const arr = Array.isArray(pool) ? pool : (pool instanceof Map ? [...pool.values()] : []);
        unifiedEntry = arr.find((e) => e && (e.className === className || e.name === className || e.fullName === className)) || null;
        if (unifiedEntry) break;
      }
      if (!unifiedEntry) {
        toast(pick('このクラスの情報がありません。', 'No information for this class.'));
        return false;
      }
      const sheet = new Sheet(resolvedName);
      const body = sheet.body;
      const head = el('div', 'fn-head');
      head.append(el('div', 'fn-name', resolvedName));
      head.append(el('div', 'fn-range', String(unifiedEntry.language || unifiedEntry.kind || 'Type')));
      body.append(head);
      const uAddr = toBigIntAddr(unifiedEntry.addr ?? unifiedEntry.address ?? unifiedEntry.vtableVa ?? unifiedEntry.vtable);
      if (uAddr != null) body.append(list().append(kvRow(pick('アドレス', 'Address'), addrHex(uAddr))));
      // The class list counts these, so the page has to show them.
      appendClassMethodSection(app, sheet, resolvedName, pick('メソッド', 'Methods'), (unifiedEntry.methods || []).filter(Boolean).map((m) => ({
        addr:methodCodeAddress(m), slot:Number.isSafeInteger(m.slotIndex) ? m.slotIndex : null, name:m.methodName || m.name || null, kind:'method',
      })));
      return;
    }

    const sheet = new Sheet(resolvedName);
    const body = sheet.body;

    const head = el('div', 'fn-head');
    head.append(el('div', 'fn-name', resolvedName));
    const typeLabel = cxxClass
      ? pick('C++ クラス（RTTI / vtable）', 'C++ Class (RTTI/vtable)')
      : cxxSymClass
        ? pick('C++ クラス（シンボル）', 'C++ Class (Symbols)')
        : pick('C++ クラス（推定レイアウト）', 'C++ Class (Inferred Layout)');
    const meta = [typeLabel];
    if (Array.isArray(cxxClass?.baseClassNames) && cxxClass.baseClassNames.length) {
      meta.push(pick(cxxClass.baseClassNames.join(', ') + ' を継承', 'extends ' + cxxClass.baseClassNames.join(', ')));
    }
    const certainty = (cxxClass && cxxSymClass) || cxxClass
      ? pick('確定度: 高（RTTI / vtable 確認済み）', 'Certainty: High (RTTI/vtable verified)')
      : cxxSymClass
        ? pick('確定度: 中（シンボル検出）', 'Certainty: Medium (symbol-detected)')
        : pick('確定度: 推定（アクセス解析）', 'Certainty: Inferred (access analysis)');
    meta.push(certainty);
    head.append(el('div', 'fn-range', meta.join('  ·  ')));
    body.append(head);

    // Addresses (vtable, typeinfo, typeinfo name)
    const addrRows = [];
    const vtableAddr = toBigIntAddr(cxxSymClass?.vtable ?? cxxClass?.vtableVas?.[0]?.va ?? cxxClass?.vtableVa ?? cxxClass?.vtable);
    const typeinfoAddr = toBigIntAddr(cxxSymClass?.typeinfo ?? cxxClass?.rttiVa ?? cxxClass?.typeinfoVa ?? cxxClass?.typeinfo);
    const typeNameAddr = toBigIntAddr(cxxSymClass?.typeName);
    if (vtableAddr != null) addrRows.push(['vtable', addrHex(vtableAddr)]);
    if (typeinfoAddr != null) addrRows.push(['typeinfo', addrHex(typeinfoAddr)]);
    if (typeNameAddr != null) addrRows.push(['typeinfo name', addrHex(typeNameAddr)]);
    if (addrRows.length) {
      body.append(el('div', 'sec-title', pick('RTTI / アドレス', 'RTTI & Addresses')));
      const ul = list();
      for (const [k, v] of addrRows) ul.append(kvRow(k, v));
      body.append(ul);
    }

    const inferredFields = Array.isArray(classLayout?.fields) ? classLayout.fields : [];
    if (inferredFields.length) {
      body.append(el('div', 'sec-title', pick('推定フィールド一覧（' + inferredFields.length + '）', 'Inferred fields  (' + inferredFields.length + ')')));
      const ul = list();
      for (const f of inferredFields) {
        const hasOffset = Number.isSafeInteger(f?.offset) && f.offset >= 0;
        const fieldName = f?.name || (hasOffset ? 'field_' + offsetHex(BigInt(f.offset)) : '?');
        const parts = [];
        if (f?.typeHint) parts.push(String(f.typeHint));
        if (f?.width) parts.push(f.width + 'B');
        if (hasOffset) parts.push(pick('先頭から ' + offsetHex(BigInt(f.offset)), 'at ' + offsetHex(BigInt(f.offset))));
        const rw = [];
        if (Number(f?.reads) > 0) rw.push('R:' + f.reads);
        if (Number(f?.writes) > 0) rw.push('W:' + f.writes);
        if (rw.length) parts.push(rw.join('/'));
        ul.append(tapRow(fieldName, {
          sub: parts.join('  ·  '),
          right: hasOffset ? '›' : '',
          disabled: !hasOffset,
          onTap: hasOffset ? () => {
            sheet.close();
            showField(app, resolvedName, {
              name: fieldName,
              offset: f.offset,
              size: f.width || 0,
              type: f.typeHint || '',
            });
          } : undefined,
        }));
      }
      body.append(ul);
    } else {
      body.append(para(pick(
        'このクラスの推定フィールドはまだ見つかっていません。',
        'No inferred fields have been recovered for this class yet.')));
    }

    const virtuals = cxxVirtualMethods(cxxClass);
    const seenAddrs = new Set(virtuals.filter((m) => m.addr != null).map((m) => m.addr.toString()));
    appendClassMethodSection(app, sheet, resolvedName, pick('仮想関数', 'Virtual functions'), virtuals);
    // Found by name, not in the vtable: a second section, so the first keeps the count of the class list.
    const symMethods = findCxxSymbolMethods(app, resolvedName, seenAddrs);
    if (symMethods.length) {
      body.append(el('div', 'sec-title', pick(`名前から見つけたメソッド（${symMethods.length}）`, `Methods found by name  (${symMethods.length})`)));
      const ul = list();
      for (const sm of symMethods) {
        const subParts = [addrHex(sm.addr)];
        if (sm.readable && sm.readable !== sm.title && sm.readable !== sm.raw) subParts.push(sm.readable);
        ul.append(tapRow(sm.title, { sub:subParts.join('  ·  '), right:'›', onTap:() => navigateToClassMethod(app, sheet, sm.addr) }));
      }
      body.append(ul);
    }
    return;
  }

  const displayTitle = info.name || className;
  const swiftBridge = demangleSwiftObjcBridgeName(displayTitle);
  const sheet = new Sheet(swiftBridge || displayTitle);
  const body = sheet.body;

  const head = el('div', 'fn-head');
  head.append(el('div', 'fn-name', swiftBridge ? `${swiftBridge} (${displayTitle})` : displayTitle));
  const meta = [swiftBridge
    ? pick('Swift クラス（ObjC ブリッジ）', 'Swift Class (ObjC Bridge)')
    : pick('Objective-C クラス', 'Objective-C Class')];
  if (info.superName) meta.push(pick(info.superName + ' を継承', 'extends ' + info.superName));
  if (info.instanceSize) meta.push(pick('1 個あたり ' + info.instanceSize + ' バイト', info.instanceSize + ' bytes each'));
  const infoAddr = toBigIntAddr(info.addr);
  if (infoAddr != null) meta.push(addrHex(infoAddr));
  const objcComplete = app.objcModel?.runtimeCompleteness?.complete;
  if (typeof objcComplete === 'boolean') {
    meta.push(objcComplete
      ? pick('確定度: 完全（メタデータ確認済み）', 'Certainty: Complete (metadata verified)')
      : pick('確定度: 部分的（メタデータ不完全）', 'Certainty: Partial (incomplete metadata)'));
  }
  head.append(el('div', 'fn-range', meta.join('  ·  ')));
  body.append(head);

  /* 0. 適合プロトコル（ObjC メタデータ） */
  const rawProtocols = (Array.isArray(info.protocols) && info.protocols.length)
    ? info.protocols
    : (app.objcModel?.classes?.find?.((c) => c && c.name === displayTitle)?.protocols || []);
  const protocols = rawProtocols.map((p) => (typeof p === 'string' ? p : (p?.name || ''))).filter(Boolean);
  if (protocols.length) {
    body.append(el('div', 'sec-title', pick('適合プロトコル（' + protocols.length + '）', 'Protocols  (' + protocols.length + ')')));
    const ul = list();
    for (const pName of protocols.slice(0, 60)) {
      ul.append(kvRow(pick('プロトコル', 'Protocol'), pName));
    }
    body.append(ul);
  }

  /* 1. このクラスが持っている値 — 改造したい人が本当に見たいのはここ */
  if (info.ivars.length) {
    body.append(el('div', 'sec-title', pick('このクラスが持っている値', 'The values this class holds')));
    body.append(para(pick(
      'クラス内のメンバー変数です。名前・型は元の定義のまま残っています。選択すると読み書き箇所を検索できます。',
      'The variables inside this class — names and types as written by the developers. Pick one to find where it is read and written.')));
    const ul = list();
    for (const iv of info.ivars) {
      const type = typeWord(iv.type);
      const hasOffset = iv.offset != null;
      ul.append(tapRow(ivarDisplayName(info.ivars, iv), {
        sub: (type ? type + '  ·  ' : '') + (hasOffset
          ? pick('先頭から ' + offsetHex(BigInt(iv.offset)) + ' の位置', 'at ' + offsetHex(BigInt(iv.offset)))
          : pick('オフセット不明', 'offset unknown')),
        right: hasOffset ? '›' : '',
        disabled: !hasOffset,
        onTap: hasOffset ? () => { sheet.close(); showField(app, displayTitle, iv); } : undefined,
      }));
    }
    body.append(ul);
  } else {
    body.append(para(pick(
      'このクラスにはメンバー変数がないか、メタデータから読み取れませんでした。',
      'This class holds no fields, or they could not be read.')));
  }

  /* 2. メソッド */
  appendClassMethodSection(app, sheet, displayTitle, pick('このクラスのメソッド', 'Methods'), objcClassMethods(info));

  /* 3. カテゴリ（ObjC 拡張メタデータ） */
  const allCategories = Array.isArray(app.objcModel?.categories) ? app.objcModel.categories : [];
  const classCategories = allCategories.filter((cat) => cat && (cat.className === displayTitle || cat.targetClass === displayTitle));
  if (classCategories.length) {
    body.append(el('div', 'sec-title', pick('カテゴリ（' + classCategories.length + '）', 'Categories  (' + classCategories.length + ')')));
    for (const cat of classCategories.slice(0, 20)) {
      const catName = cat.name ? `(${cat.name})` : '(unnamed)';
      const catProtocols = Array.isArray(cat.protocols) ? cat.protocols.map((p) => typeof p === 'string' ? p : p?.name).filter(Boolean) : [];
      const catHeader = catProtocols.length ? `${displayTitle}${catName}  ·  <${catProtocols.join(', ')}>` : `${displayTitle}${catName}`;
      body.append(para(catHeader, 'sub'));
      const catMethods = [
        ...(cat.instanceMethods || cat.methods || []).map((m) => ({ ...m, kind: m?.kind || '-' })),
        ...(cat.classMethods || []).map((m) => ({ ...m, kind: m?.kind || '+' })),
      ];
      if (catMethods.length) {
        const ul = list();
        for (const cm of catMethods.slice(0, 40)) {
          const mAddr = cm.imp ?? cm.addr;
          const mBig = toBigIntAddr(mAddr);
          ul.append(tapRow(`${cm.kind} ${cm.selector || cm.sel || '?'}`, {
            sub: mBig != null ? addrHex(mBig) : pick('アドレス不明', 'address unknown'),
            right: mBig != null ? '›' : '',
            disabled: mBig == null,
            onTap: mBig != null ? () => navigateToClassMethod(app, sheet, mBig) : undefined,
          }));
        }
        body.append(ul);
      }
    }
  }
}

function showFieldLegacy(app, className, field) {
  const isCurrentSlice = capturePanelSliceIndex(app);
  let closed = false;
  let fieldRequest = null;
  const fieldLabel = ivarDisplayName(app.fields?.classInfo?.(className)?.ivars, field) || plainFieldName(field.name);
  const sheet = new Sheet(className + '.' + fieldLabel, {
    onClose: () => {
      closed = true;
      if (fieldRequest) app.backend.cancelSearch(fieldRequest);
      fieldRequest = null;
      app.backend.onScanProgress = null;
    },
  });
  const isCurrent = () => !closed && sheet.root.isConnected !== false && isCurrentSlice();
  const body = sheet.body;

  const type = typeWord(field.type);
  body.append(bigValue(fieldLabel));
  const ul = list();
  ul.append(kvRow(pick('持ち主', 'Belongs to'), className));
  if (type) ul.append(kvRow(pick('種類', 'Type'), type));
  ul.append(kvRow(pick('置かれている位置', 'Position'),
    offsetHex(BigInt(field.offset)) + pick('（オブジェクトの先頭から）', ' from the start of the object')));
  if (field.size) ul.append(kvRow(pick('大きさ', 'Size'), field.size + pick(' バイト', ' bytes')));
  body.append(ul);

  body.append(para(pick(
    'この変数を読み書きしている命令をコード全体から検索します。書き込み箇所が値を変更している処理です。',
    'Searching the whole binary for instructions that read or write this value. The writes are where it changes.')));

  const box = progressBox(body, pick('探しています…', 'Searching…'));
  const results = el('div');
  body.append(results);

  fieldRequest = app.backend.fieldAccess({
    regionId: (app.codeRegion() || {}).id,
    offset: field.offset,
    size: field.size || 0,
    ...(engineRequired(app) ? { autoWasm: true } : {}),
  });
  Promise.all([
    app.ensureProgram(),
    fieldRequest,
  ]).then(([program, res]) => {
    fieldRequest = null;
    box.done();
    if (!isCurrent()) return;

    const sites = res.results || [];
    if (!sites.length) {
      results.append(para(pick(
        '直接読み書きしている命令は見つかりませんでした。プロパティ（setter / getter）経由でのみ参照されている可能性があります。',
        'No instruction reads or writes this position directly; it may only be used through accessors.')));
      return;
    }

    /* 関数ごとにまとめる。同じクラスのメソッドの中にあるものが本命。 */
    const byFunc = new Map();
    for (const s of sites) {
      const fn = program ? program.functionStartOf(s.addr) : null;
      const key = fn != null ? fn.toString() : 's' + s.addr.toString();
      if (!byFunc.has(key)) {
        const owner = fn != null && app.fields ? app.fields.ownerOf(fn) : null;
        byFunc.set(key, {
          addr: fn, owner, loads: 0, stores: 0, first: s.addr,
          sameClass: !!(owner && owner.className === className),
        });
      }
      const e = byFunc.get(key);
      if (s.kind === 'load') e.loads++; else e.stores++;
    }
    const list2 = Array.from(byFunc.values());
    // 同じクラスの中で、書き込んでいるものを先頭に
    list2.sort((a, b) => (b.sameClass - a.sameClass) || (b.stores - a.stores) || (b.loads - a.loads));

    const writes = list2.filter((e) => e.stores).length;
    const sure = list2.filter((e) => e.sameClass).length;
    results.append(para(pick(
      sites.length + ' か所で使われていました。うち書き込みは ' +
        list2.reduce((n, e) => n + e.stores, 0) + ' か所です。',
      'Used in ' + sites.length + ' places; ' +
        list2.reduce((n, e) => n + e.stores, 0) + ' of them write to it.')));
    if (sure) {
      results.append(para(pick(
        'このうち ' + sure + ' か所は ' + className + ' 自身のメソッドの中なので、' +
        'この値のことでほぼ間違いありません。',
        sure + ' of them are inside ' + className + '’s own methods, so those are almost certainly this value.'), 'sub'));
    }

    const ul2 = list();
    for (const e of list2.slice(0, 60)) {
      const what = [];
      if (e.stores) what.push(pick('書き込み ' + e.stores + ' か所', e.stores + ' writes'));
      if (e.loads) what.push(pick('読み出し ' + e.loads + ' か所', e.loads + ' reads'));
      ul2.append(tapRow(
        e.owner ? e.owner.kind + '[' + e.owner.className + ' ' + e.owner.sel + ']'
          : (e.addr != null ? fnLabel(app, e.addr) : addrHex(e.first)),
        {
          sub: what.join('  ·  ') + '  ·  ' + addrHex(e.first),
          tag: e.sameClass ? pick('このクラス', 'this class')
            : (e.owner ? pick('別のクラス', 'another class') : pick('クラス不明', 'unknown class')),
          tagClass: e.sameClass ? 'tag-fact' : 'tag-infer',
          right: e.stores ? pick('書き込み', 'Write') : '',
          onTap: () => {
            sheet.close();
            if (e.addr != null) showFunctionReport(app, e.addr);
            else app.goToAddress(e.first, { announce: true });
          },
        }));
    }
    results.append(ul2);
    results.append(para(pick(
      '※ 同じオフセット（' + offsetHex(BigInt(field.offset)) + '）を参照する命令をすべて抽出しているため、別クラスの変数が混ざる場合があります。「このクラス」表示の項目が確実です。',
      'Every instruction touching this offset is listed. Other classes may use the same offset for something else — the ones tagged as this class are the certain ones.'), 'sub'));
    void writes;
  }).catch((err) => {
    box.done();
    if (!isCurrent() || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return;
    results.append(para(userError(err, pick(
      'この値を使っている場所を表示できませんでした。別の処理から確認できます。',
      'The uses of this value could not be shown. Try opening another routine.'))));
  });
}

/* ────────────────────────────────────────────────────────────
   「これです」— 目的 1 つに対する、決着した答え
   ────────────────────────────────────────────────────────────

   このツールで、いちばん見せたい画面。
   候補を並べるのではなく、1 個を出して、なぜそれで確定なのかを全部見せる。
   確定できなかったときは、確定できなかったと言って、何が足りないかを書く。 */

/** 決着の見出し（確定 / ほぼ確実 / 絞りきれていません）。 */
function verdictBadge(verdict, lead) {
  const box = el('div', 'verdict verdict-' + verdict);
  box.append(el('div', 'verdict-word', verdictText(verdict)));
  box.append(el('div', 'verdict-lead', lead || verdictLead(verdict)));
  return box;
}

/*
 * 「絞りきれていません」の説明は 2 通り要る。
 * 決め手が無くて並んでいるのか、担当している処理が本当に複数あるのか。
 * 後者に「決めつけるより両方を見てもらった方が確実です」と書くと、
 * 出せた答えを引っ込めたように読める。
 */
function verdictLeadFor(pin) {
  if (pin && pin.verdict === VERDICT.AMBIGUOUS && pin.tiedVerified >= 2) {
    return pick('この目的を担当している処理は ' + pin.tiedVerified + ' 件あります。すべて命令レベルで確認済みです。絞り込めなかったのではなく、アプリ側で処理が分割されています。',
    'This goal is handled by ' + pin.tiedVerified + ' routines, each confirmed at the ' +
      'instruction level. The work really is split up in this app.');
  }
  return null;
}

/**
 * 特定したものの名前。
 * クラス表があれば `BattleManager.hp`、無ければ `オブジェクトの +0x20 の値`。
 * 名前が無いことを、名前があるかのように見せない。
 */
function pinnedName(c, app) {
  if (!c) return '';
  if (c.kind === 'function') {
    return (app ? fnLabel(app, c.addr) : null) || c.name || addrHex(c.addr);
  }
  if (c.kind === 'location') {
    return pick('オブジェクトの ' + offsetHex(BigInt(c.offset)) + ' にある値',
      'the value at ' + offsetHex(BigInt(c.offset)));
  }
  return c.className + '.' + c.plain;
}

/** 特定した答え 1 個ぶんの見出し行。値のことも、処理のこともある。 */
function pinnedHeadline(pin, app, { technical = false } = {}) {
  const c = pin.top;
  const box = el('div', 'pinned-head');
  box.append(el('div', 'pinned-name', pinnedName(c, app)));
  const bits = [];
  /*
   * 答えが「処理」のときは、位置や大きさが無い。
   * 値の見出しをそのまま使うと `undefined バイト` が出るので、別に組む。
   */
  if (c.kind === 'function') {
    bits.push(technical ? addrHex(c.addr) : pick('目的に関係する処理', 'routine related to this goal'));
    if (technical && c.instructions) bits.push(c.instructions.toLocaleString() + pick(' 命令', ' instructions'));
    box.append(el('div', 'pinned-sub', bits.join('  ·  ')));
    return box;
  }
  if (technical) {
    const type = typeWord(c.type);
    if (type) bits.push(type);
    bits.push(pick('オブジェクトの先頭から ' + offsetHex(BigInt(c.offset)),
      'at ' + offsetHex(BigInt(c.offset))));
    if (c.size) bits.push(c.size + pick(' バイト', ' bytes'));
  } else {
    bits.push(c.kind === 'field'
      ? pick('名前が残っている値', 'named value')
      : pick('命令から見つけた値', 'value found from instructions'));
  }
  box.append(el('div', 'pinned-sub', bits.join('  ·  ')));
  return box;
}

function pinnedPlainSummary(pin) {
  const c = pin.top;
  const updates = c.updates || [];
  if (updates.some((u) => u.kind === 'read-modify-write')) {
    return pick(
      'この値を読み、計算し、同じ場所へ書き戻している処理が見つかりました。',
      'A routine reads this value, calculates with it, and writes it back to the same place.');
  }
  const sites = (pin.changeSites || []).filter((s) => s.stores);
  if (sites.length) {
    return pick('この値へ実際に書き込んでいる処理が見つかりました。',
      'A routine that writes to this value was found.');
  }
  if (c.kind === 'function') {
    return pick('目的に関係する言葉と処理のつながりを持つ関数を、命令まで読んで確認しました。',
      'This routine has goal-related text and call relationships, and its instructions were checked.');
  }
  return pick('名前・型・使われ方を組み合わせて、この値を選びました。',
    'This value was selected from its name, type, and how it is used.');
}

function valueFlowView(update) {
  const wrap = el('div', 'flow-view');
  wrap.tabIndex = -1;
  const lines = updateLines(update);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const split = line.indexOf(': ');
    const node = el('div', 'flow-node');
    if (split >= 0) node.append(el('b', null, line.slice(0, split)), document.createTextNode(line.slice(split + 2)));
    else node.textContent = line;
    wrap.append(node);
    if (i < lines.length - 1) wrap.append(el('div', 'flow-arrow', '↓'));
  }
  return wrap;
}

/* ── 数の流れ（IR / SSA から作る） ────────────────────────────
 *
 * updateLines() は「更新 1 件」を 4 行に要約する。読みやすいが、
 * 「上限で 999,999 に丸めている」「途中で別の処理を呼んでいる」といった、
 * 初心者がいちばん知りたい途中経過が落ちる。
 *
 * こちらは SSA と Memory SSA でつないだ因果の道を、そのまま段にする。
 * 段の数は 8 までに畳み、畳んだ数は必ず画面に出す（黙って消さない）。
 */

const FLOW_KIND_ICON = {
  arg: '→', const: '#', read: '↑', call: '⤴', compute: '＋',
  clamp: '⊓', choose: '⑂', merge: '⋔', write: '↓', unknown: '?',
};

function irFlowView(ir, seed, opts) {
  const chain = causalChain(ir, seed, { limit: (opts && opts.limit) || 8 });
  if (!chain.steps.length) return null;
  const wrap = el('div', 'flow-view flow-rail');
  wrap.tabIndex = -1;
  const written = new Set();
  chain.steps.forEach((step, i) => {
    const text = flowStepText(step);
    if (!text) return;
    const node = el('div', 'flow-node flow-' + text.kind);
    const mark = el('span', 'flow-mark', FLOW_KIND_ICON[text.kind] || '·');
    mark.setAttribute('aria-hidden', 'true');
    const bodyEl = el('div', 'flow-body');
    bodyEl.append(el('b', null, text.label), el('span', null, text.text));
    node.append(mark, bodyEl);
    if (step.address != null && !written.has(step.address)) {
      written.add(step.address);
      node.append(el('span', 'flow-addr mono', addrHex(step.address)));
    }
    wrap.append(node);
    if (i < chain.steps.length - 1) wrap.append(el('div', 'flow-arrow', '↓'));
  });
  if (chain.elided) {
    const note = el('div', 'flow-elided', flowElidedText(chain.elided));
    wrap.append(note);
  }
  if (chain.truncated) {
    wrap.append(el('div', 'flow-elided', pick(
      'この関数は大きいため、途中までしかたどれていません。',
      'This routine is large, so the trail was cut short.')));
  }
  return wrap;
}

/** その場所へ書き込んでいる store のうち、目的の値にいちばん近いものを選ぶ。 */
function pickFlowSeed(ir, offset) {
  const stores = ir.instructions.filter((i) => i.op === IR_OP.STORE && i.loc);
  if (!stores.length) return null;
  if (offset != null) {
    const want = BigInt(offset);
    const exact = stores.find((s) => s.loc.kind === 'field' && s.loc.disp === want);
    if (exact) return exact;
  }
  const rmw = readModifyWrite(ir);
  if (offset != null) {
    const want = BigInt(offset);
    const hit = rmw.find((r) => r.location.kind === 'field' && r.location.disp === want);
    if (hit) return hit.store;
  }
  if (rmw.length) return rmw[0].store;
  return stores.find((s) => s.loc.kind === 'field') || stores[stores.length - 1];
}

/**
 * 答えの画面に「数の流れ」を後から差し込む。
 *
 * 解析は非同期なので、まず今まで通りの表示を出し、IR が組めたら置き換える。
 * 組めなければ何もしない（＝今までの表示のまま）。壊れても画面は壊さない。
 */
/**
 * 「数の流れ」の一区画を、そのまま親へ足す。
 *
 * 答えの画面（目的から入ったとき）と、根拠の画面の両方で同じものを出す。
 * どちらか一方にしか無いと、「さっき見えていた図がどこへ行った」になる。
 */
function appendNumberFlow(app, parent, addr, offset, fallback, { signal = null } = {}) {
  parent.append(el('div', 'sec-title', pick('数の流れ', 'How the number moves')));
  const host = el('div', 'flow-host');
  host.tabIndex = -1;
  if (fallback) host.append(fallback);
  else {
    host.append(el('div', 'flow-pending', pick(
      '値の流れを組み立てています…', 'Reconstructing the value flow…')));
  }
  parent.append(host);
  const isCurrent = captureFlowHost(app, host, signal);
  attachIrFlow(app, host, addr, offset, signal)
    .catch(() => { /* 画面は壊さない */ })
    .finally(() => {
      if (!isCurrent() || !host.querySelector('.flow-pending')) return;
      host.replaceChildren();
      beginnerEmpty(host, pick('数の流れ', 'How the number moves'), pick(
        'この関数では値の流れを十分に復元できませんでした。推測で補わず、確認できた情報だけを表示しています。',
        'The value flow could not be reconstructed well enough in this routine. Nothing has been guessed.'));
    });
  return host;
}

function captureFlowHost(app, host, signal) {
  const isCurrentSlice = capturePanelSliceIndex(app);
  return () => !signal?.aborted && host.isConnected !== false && isCurrentSlice();
}

async function attachIrFlow(app, host, addr, offset, signal = null) {
  if (!host || addr == null || !app.store.get('canDisassemble') || signal?.aborted) return;
  const isCurrent = captureFlowHost(app, host, signal);
  const window = functionAnalysisWindow(app, addr);
  if (!window) return;
  const { region, start, end } = window;
  const analyze = makeAnalyzer(app, region, signal);
  if (!analyze) return;
  let model = null;
  try {
    model = await analyze(start, end);
  } catch { return; } finally {
    analyze?.dispose?.();
  }
  if (!model || !isCurrent()) return;
  const rowOfAddress = (a) => {
    const rel = BigInt(a) - region.vmAddr;
    if (rel < 0n || rel >= region.size) return null;
    return Number(rel / 4n);
  };
  const ir = irFor(model, { rowOfAddress });
  if (!ir) return;
  const seed = pickFlowSeed(ir, offset);
  if (!seed) return;
  let view = null;
  try { view = irFlowView(ir, seed); } catch { view = null; }
  if (!view || !isCurrent()) return;
  host.replaceChildren(view);
}

/**
 * REG-NAMED-VALUE-FIRST: an answer chosen for a value next to its name, or changed
 * by a call beside it (REG-MEMBER-JOINT), has no share of its own. Its rivals' shares count texts, so none is shown either.
 */
function pinConfidenceText(pin) {
  return pin.namedValue ? pick('推定（目的の言葉との近さと、値の変え方から）', 'inferred from words about it and the way the value changes') : probabilityText(pinStrength(pin));
}

export function showPinned(app, pin) {
  if (!pin || !pin.top) return;
  const goal = pin.goal;
  const controller = new AbortController();
  const sheet = new Sheet(goalLabel(goal), {
    onClose: () => {
      if (!controller.signal.aborted) controller.abort('pinned-sheet-closed');
    },
  });
  const body = sheet.body;
  const c = pin.top;

  body.append(verdictBadge(pin.verdict, verdictLeadFor(pin)));
  body.append(pinnedHeadline(pin, app));
  body.append(el('div', 'answer-confidence', pick('確からしさ ', 'Confidence ') +
    pinConfidenceText(pin)));
  const summary = el('section', 'answer-summary');
  summary.append(el('h4', null, pick('何をしている？', 'What does it do?')),
    para(pinnedPlainSummary(pin)));
  body.append(summary);

  body.append(el('div', 'sec-title', pick('なぜ分かる？', 'Why do we know?')));
  const beginnerWhy = el('ul', 'answer-evidence');
  for (const w of c.why.slice(0, 5)) {
    const text = proofText(w);
    if (!text) continue;
    const li = el('li');
    li.append(el('i', null, w.kind === 'inference' ? '•' : '✓'), el('span', null, text));
    beginnerWhy.append(li);
  }
  body.append(beginnerWhy);

  /* 3. 確定でないなら、何が足りないのかを必ず書く。 */
  if (pin.verdict !== VERDICT.CONFIRMED && pin.missing.length) {
    const nb = block(pick('確定と言えない理由', 'Why this is not confirmed'));
    const ol = el('ul', 'story-steps');
    for (const m of pin.missing) {
      const text = missingText(m);
      if (!text) continue;
      const li = el('li');
      li.append(el('i', null, '•'));
      li.append(el('span', null, text));
      ol.append(li);
    }
    nb.append(ol);
    body.append(nb);
  }

  const sites = (pin.changeSites && pin.changeSites.length) ? pin.changeSites : c.sites;
  const actions = el('div', 'detail-actions answer-primary-actions');
  const process = c.kind === 'function' ? c.addr
    : (sites || []).find((s) => s.stores && s.addr != null)?.addr
      || (c.functions && c.functions[0] ? c.functions[0].addr : null);
  if (process != null) {
    const primaryRoute = el('div', 'detail-actions answer-primary-route-actions');
    primaryRoute.append(button(pick('この関数を開く', 'Open this function'),
      'chip strong answer-primary-route', () => {
        if (openFunctionSurface(app, process, 'report', goal)) sheet.close();
        else toast(pick('この関数を開けませんでした。', 'This function could not be opened.'));
      }));
    body.append(primaryRoute);
  }
  const update = c.updates && c.updates[0];
  let flow = null;
  let flowHost = null;
  /*
   * 「数の流れ」は、更新が見つかっていなくても IR から組めることがある。
   * ボタンを update があるときだけ出していたころ、いちばん見せたい画面へ
   * 行く道が、材料の有無で消えていた。
   */
  actions.append(button(pick('数の流れを見る', 'Show the number flow'), 'chip', () => {
    const target = (flow && flow.isConnected) ? flow : flowHost;
    if (!target) return;
    target.scrollIntoView({ block: 'center' });
    if (typeof target.focus === 'function') target.focus({ preventScroll: true });
  }));
  actions.append(button(pick('根拠を開く', 'Open the evidence'), 'chip', () => {
    const details = body.querySelector('.answer-expert');
    if (details) { details.open = true; details.scrollIntoView({ block: 'start' }); }
  }));

  /*
   * 行き先は 2 種類あり、混ぜると読めなくなる。
   *   ・別の画面へ行く（疑似C・図・アセンブリ）
   *   ・この画面の中で下へ動く（数の流れ・根拠）
   * 先に別画面への一段を置き、そのあとに画面内の移動を小さく置く。
   */
  const views = nextViewsRow(app, process, { sheet, goal, exclude: ['report'], primary: 'pseudocode' });
  if (views) body.append(views);
  const inSheet = el('section', 'in-sheet-actions');
  inSheet.append(el('h4', 'sec-title', pick('この画面の中で確かめる', 'Check inside this result')));
  inSheet.append(actions);
  body.append(inSheet);

  /*
   * 値の流れ。
   *
   * まず今まで通り dataflow.js の要約を出し、そのうしろで IR / SSA を組む。
   * 組めたら、途中の丸めや呼び出しまで入った段に置き換える。
   * 組めなければ今までの表示のまま — 待たせないし、推測でも埋めない。
   */
  if (update) flow = valueFlowView(update);
  flowHost = appendNumberFlow(app, body, process,
    c.kind === 'field' || c.kind === 'location' ? c.offset : null, flow, { signal: controller.signal });

  const expert = disclosure(pick('専門家向け詳細', 'Expert details'), {
    build: (into) => {
      into.append(pinnedHeadline(pin, app, { technical: true }));
      const ul = list();
      ul.append(kvRow(pick('確からしさ', 'Confidence'), pinConfidenceText(pin)));
      ul.append(kvRow(pick('調べた値の数', 'Values considered'), pin.universe.toLocaleString()));
      if (pin.runnerUp) {
        if (!pin.namedValue) ul.append(kvRow(pick('2番目との差', 'Lead over runner-up'), Number.isFinite(pin.marginRatio)
          ? Math.round(pin.marginRatio).toLocaleString() + pick(' 倍', '×')
          : pick('比較対象なし', 'nothing to compare')));
        ul.append(kvRow(pick('2番目の候補', 'Runner-up'), pinnedName(pin.runnerUp, app)));
      }
      if (pin.checked) ul.append(kvRow(pick('実際に読んだ処理', 'Routines disassembled'), String(pin.checked)));
      into.append(ul, el('div', 'sec-title', pick('根拠の内訳', 'Evidence breakdown')));
      const wl = list();
      for (const w of c.why) {
        const text = proofText(w);
        if (!text) continue;
        wl.append(tapRow(text, {
          right: factorText(w.factor),
          tag: w.kind === 'inference' ? pick('推測', 'inference') : pick('検証済', 'verified'),
          tagClass: w.kind === 'inference' ? 'tag-infer' : 'tag-fact',
        }));
      }
      into.append(wl);
      if (c.verifications && c.verifications.length) {
        into.append(el('div', 'sec-title', pick('検証した処理', 'Checked routines')));
        const vl = list();
        for (const v of c.verifications) {
          if (!v.sel) continue;
          const r = v.result || {};
          const ok = (v.what === 'getter' && r.getter) || (v.what === 'setter' && r.setter);
          vl.append(tapRow('-[' + c.className + ' ' + v.sel + ']', {
            sub: addrHex(v.addr),
            tag: ok ? pick('一致', 'match') : pick('不一致', 'no match'),
            tagClass: ok ? 'tag-fact' : 'tag-infer',
            onTap: () => { sheet.close(); showFunctionReport(app, v.addr, goal); },
          }));
        }
        into.append(vl);
      }
      if (sites && sites.length) {
        into.append(el('div', 'sec-title', pick('読み書きしている場所', 'Read and write sites')));
        const sl = list();
        for (const s of sites.slice(0, 20)) {
          const addr = s.first != null ? s.first : s.addr;
          sl.append(tapRow(s.addr != null ? fnLabel(app, s.addr) : addrHex(addr), {
            sub: [s.stores ? pick('書き込み ' + s.stores, s.stores + ' writes') : '',
              s.loads ? pick('読み出し ' + s.loads, s.loads + ' reads') : '', addrHex(addr)].filter(Boolean).join('  ·  '),
            onTap: () => { sheet.close(); s.addr != null ? showFunctionReport(app, s.addr, goal) : app.goToAddress(addr, { announce: true }); },
          }));
        }
        into.append(sl);
      }
      if (pin.candidates.length > 1) {
        into.append(el('div', 'sec-title', pick('ほかの候補', 'Other candidates')));
        const ol = list();
        for (const other of pin.candidates.slice(1)) {
          ol.append(tapRow(pinnedName(other, app), {
            right: pin.namedValue ? '' : probabilityText(other.probability),
            onTap: () => {
              sheet.close();
              if (other.kind === 'function') showFunctionReport(app, other.addr, goal);
              else if (other.kind === 'field') showField(app, other.className, other.field);
              else if (other.updates && other.updates[0]) app.goToAddress(other.updates[0].store.address, { announce: true });
            },
          }));
        }
        into.append(ol);
      }
    },
  });
  expert.classList.add('answer-expert');
  body.append(expert);

  const extraActions = el('div', 'detail-actions');
  if (c.kind === 'function') {
    if (pin.value && pin.value.top) {
      extraActions.append(button(pick('対応する値の候補を見る', 'See the related value candidate'), 'chip', () => {
        sheet.close();
        showPinned(app, pin.value);
      }));
    }
  } else if (c.kind === 'field') {
    extraActions.append(button(pick('この値の使われ方をすべて見る', 'See every use of this value'), 'chip', () => {
      sheet.close();
      showField(app, c.className, c.field);
    }));
    extraActions.append(button(pick('このクラスを開く', 'Open this class'), 'chip', () => {
      sheet.close();
      showClass(app, c.className);
    }));
  } else if (c.functions && c.functions.length) {
    extraActions.append(button(pick('この値を扱っている処理を開く', 'Open the routine that uses it'), 'chip', () => {
      sheet.close();
      showFunctionReport(app, c.functions[0].addr, goal);
    }));
    const at = c.updates && c.updates[0] ? c.updates[0].store.address : null;
    if (at != null) {
      extraActions.append(button(pick('書き換えている命令へ移動', 'Go to the writing instruction'), 'chip', () => {
        sheet.close();
        app.goToAddress(at, { announce: true });
      }));
    }
  }
  if (extraActions.childElementCount) body.append(extraActions);

  body.append(para(pick(
    '※ 静的解析なので、実際に動かして確かめるまでが一手です。' +
    '値を書き換えたら、狙ったところが変わるかどうかを必ず確認してください。',
    'This is static analysis — always confirm at runtime.'), 'sub'));
}

/**
 * その答えは、アプリ自身のものか、組み込んだ SDK のものか。
 *
 * 広告・課金・分析の SDK は Objective-C で書かれているので、C++ のゲームでも
 * その部分だけは名前が残る。結果として「所持金を探したら Adjust の値が出る」。
 * 判定としては間違っていないが、探している人の答えではない。必ずそう言う。
 */
function vendorNoteFor(app, pin) {
  const c = pin && pin.top;
  const cls = c && c.className;
  if (!cls) return null;
  const v = vendorOf(cls, app.fields ? vendorsOf(app.fields) : null);
  if (!v) return null;
  return v.vendor || v.name || null;
}

/** 決着した目的を 1 行で。地図と同じ調子で並べられる形にする。 */
function pinnedRow(app, pin, onTap) {
  const c = pin.top;
  const icon = pin.goal.icon ? pin.goal.icon + ' ' : '';
  const vendor = vendorNoteFor(app, pin);
  const sub = c.kind === 'function'
    ? addrHex(c.addr) + '\n' + (proofText(c.why[0]) || '')
    : (typeWord(c.type) || '') + '  ·  ' + offsetHex(BigInt(c.offset)) +
      (vendor ? '\n' + pick('これは ' + vendor + ' の中の値です（アプリ自身のものではありません）',
        'this lives inside ' + vendor + ', not the app itself') : '') +
      '\n' + (proofText(c.why[0]) || '');
  return tapRow(icon + pin.goal.text + ' → ' + pinnedName(c, app), {
    sub,
    right: pin.verdict === VERDICT.CONFIRMED ? pick('確定', 'confirmed')
      : pin.resolution === 'multiple' ? pick('複数確定', 'multiple')
        : pinConfidenceText(pin),
    tag: vendor ? 'SDK' : (pin.verdict === VERDICT.CONFIRMED ? pick('検証済', 'verified')
      : pin.resolution === 'multiple' ? pick('複数検証済', 'multiple verified') : null),
    tagClass: vendor ? 'tag-infer' : 'tag-fact',
    onTap,
  });
}

/**
 * 自動解析の総括。いちばん上に置く 1 かたまり。
 *
 * 「16 個中いくつ決まったか」「決まらなかったのはなぜか」を先に言う。
 * これが無いと、下に並ぶ候補の一覧が答えのように読まれてしまう。
 */
/** Every function start of the file, as the status bar counts them. */
const functionTotal = (app, report) => Number(app?.symbols?.functionCount ?? report?.stats?.functions) || 0;

function autoSummary(app, report) {
  const wrap = el('div', 'autosum');
  const settled = report.settled || report.confirmed || [];
  const all = (report.goals || []).length || 16;
  const vendorOnly = settled.length > 0 && settled.every((p) => vendorNoteFor(app, p));

  const head = settled.length
    ? pick(all + ' 個の目的のうち、' + settled.length + ' 個が決まりました',
      settled.length + ' of ' + all + ' goals settled')
    : pick(all + ' 個の目的を調べましたが、答えと呼べるものは 1 つも決まりませんでした',
      'None of the ' + all + ' goals could be settled');
  wrap.append(el('div', 'autosum-head', head));

  const why = [];
  if (!report.stats.classes) {
    why.push(pick(
      'このアプリには Objective-C のクラス表がありません。値に名前が残っていないので、' +
      '名前から探す方法は使えません。',
      'There is no Objective-C class table here, so values have no names to search by.'));
  } else if (vendorOnly || !settled.length) {
    why.push(pick(
      '名前が読めるのは組み込まれた他社 SDK（広告・課金・分析）のみでした。本体が C++ や Unity の場合、本体側の値には名前が残りません。数値の振る舞い（増える・減る・0 で止まる）から探してください。',
      'Only the bundled SDKs keep their names. If the game itself is C++ or Unity, its own ' +
      'values have none — they have to be found by how they behave.'));
  }
  if ((report.unexamined || []).length) {
    why.push(pick(
      '逆アセンブルの上限回数に達したため、' + report.unexamined.length +
      ' 個の目的は命令レベルまで確認できていません。',
      report.unexamined.length + ' goals were not checked down to the instructions.'));
  }
  for (const line of why) wrap.append(el('div', 'autosum-why', line));

  const stats = report.stats || {};
  wrap.append(el('div', 'autosum-stats', [
    pick('関数 ' + functionTotal(app, report).toLocaleString() + ' 本',
      functionTotal(app, report).toLocaleString() + ' functions'),
    pick('文字列 ' + (stats.strings || 0).toLocaleString() + ' 本',
      (stats.strings || 0).toLocaleString() + ' strings'),
    stats.classes ? pick('Objective-C のクラス ' + stats.classes.toLocaleString() + ' 個',
      stats.classes.toLocaleString() + ' Objective-C classes') : null,
    stats.pinpointUsed != null ? pick('中身を読んだ関数 ' + stats.pinpointUsed + ' 本',
      stats.pinpointUsed + ' functions read') : null,
  ].filter(Boolean).join('  ·  ')));

  const chips = el('div', 'chips');
  chips.append(button(pick('この結果はどこまで信用できるか', 'How far can this be trusted'), 'chip',
    () => showAccuracyNotes(app, report)));
  wrap.append(chips);
  return wrap;
}

/* ────────────────────────────────────────────────────────────
   この道具は、どこまで信用できるのか
   ────────────────────────────────────────────────────────────

   解析の部品が増えるほど、「どれが事実で、どれが当てずっぽうか」が
   利用者から見えなくなる。ここに 1 枚にまとめて置く。

   段階は 3 つだけにする:

     事実  … バイナリに書いてあることを、そのまま読んだもの。
             読み違いが無ければ必ず正しい（Mach-O の区画、命令、呼び出し先）。
     推定  … 事実から組み立てた解釈。根拠と確からしさが必ず付く。
     参考  … 順番を決めるためだけの点数。当たっている保証はない。
   ──────────────────────────────────────────────────────────── */

export const RELIABILITY = {
  FACT: 'fact',
  INFERRED: 'inferred',
  HINT: 'hint',
};

export function reliabilityWord(level) {
  switch (level) {
    case RELIABILITY.FACT: return pick('事実', 'fact');
    case RELIABILITY.INFERRED: return pick('推定', 'inferred');
    default: return pick('参考', 'hint');
  }
}

export function reliabilityClass(level) {
  return level === RELIABILITY.FACT ? 'tag-fact'
    : level === RELIABILITY.INFERRED ? 'tag-infer' : 'tag-hint';
}

/* 実測してある機能は、その数字をそのまま書く（tests/accuracy.mjs の結果）。 */
const ACCURACY_NOTES = [
  { level: RELIABILITY.FACT, name: 'Mach-O の区画を読む', nameEn: 'Reading Mach-O sections', measured: '100%',
    note: 'ヘッダに書いてあるとおりに読んでいます。',
    noteEn: 'Read directly from the binary headers.' },
  { level: RELIABILITY.FACT, name: '命令を逆アセンブルする', nameEn: 'Disassembling instructions', measured: '100%',
    note: 'Capstone（IDA と同系統の逆アセンブラ）を使用しています。',
    noteEn: 'Decoded with Capstone (the same disassembly engine family used by IDA).' },
  { level: RELIABILITY.FACT, name: '呼び出し関係をたどる', nameEn: 'Tracing call relationships', measured: '100%',
    note: 'bl 命令の飛び先をそのまま集めています。',
    noteEn: 'Collected directly from bl branch targets.' },
  { level: RELIABILITY.FACT, name: '外部 API の名前を出す', nameEn: 'Listing external API names', measured: '100%',
    note: 'リンカが残した表を読んでいます。',
    noteEn: 'Read directly from the linker import tables.' },
  { level: RELIABILITY.FACT, name: 'クラスとフィールドの表を読む', nameEn: 'Reading class and field tables', measured: '99.2%',
    note: 'この実行ファイルに Objective-C のメタデータがある場合に限ります。',
    noteEn: 'Only available when the binary contains Objective-C metadata.' },
  { level: RELIABILITY.FACT, name: 'データの参照先を解く', nameEn: 'Resolving data references', measured: '99.1%',
    note: 'adrp + add の組を追っています。',
    noteEn: 'Resolved from adrp + add instruction pairs.' },
  { level: RELIABILITY.FACT, name: '関数の切れ目を見つける', nameEn: 'Finding function boundaries', measured: '100%',
    note: 'シンボル表がある場合。無い場合は推測になり、関数境界の再現率は参考値で約 83.9% まで低下します。',
    noteEn: 'With a symbol table; without one it falls back to heuristics (~83.9% recall).' },
  { level: RELIABILITY.INFERRED, name: '関数が何をしているかを言う', nameEn: 'Describing what a function does', measured: '91.3%',
    note: '命令の並びから読み取っています。名前が残っていない関数では、当たりにくくなります。',
    noteEn: 'Inferred from instruction patterns; accuracy drops when symbol names are stripped.' },
  { level: RELIABILITY.INFERRED, name: '引数・戻り値・変数の型', nameEn: 'Argument, return, and variable types', measured: null,
    note: '使われ方からの推定です。「4 バイトで比較されている」以上のことは言えません。',
    noteEn: 'Inferred from usage; cannot prove more than width and comparison patterns.' },
  { level: RELIABILITY.INFERRED, name: '構造体を推定', nameEn: 'Recovering struct layouts', measured: null,
    note: '触っている位置から並びを起こしています。触られていない場所は空白のままです。',
    noteEn: 'Reconstructed from accessed offsets; unaccessed gaps remain unknown.' },
  { level: RELIABILITY.INFERRED, name: '逆コンパイル', nameEn: 'Decompilation', measured: null,
    note: '訳であって、元のソースではありません。訳せない命令は __asm や goto のまま残します。',
    noteEn: 'A translation, not original source. Unliftable instructions remain as __asm or goto.' },
  { level: RELIABILITY.INFERRED, name: '目的から値を 1 個に決める', nameEn: 'Pinpointing a single value by goal', measured: null,
    note: '名前・型・命令の 3 方向で確認し、一致したもののみ「確定」としています。クラス表のないアプリでは確定しません。',
    noteEn: 'Marked Confirmed only when name, type, and instructions agree. Cannot settle without class metadata.' },
  { level: RELIABILITY.HINT, name: '目的ごとの候補と ★', nameEn: 'Per-goal candidates and stars', measured: null,
    note: '「まずどこから確認すべきか」の順序です。★ 4 個でも該当しない場合があります。',
    noteEn: 'A ranking of where to look first. Even 4-star candidates can still be misses.' },
  { level: RELIABILITY.HINT, name: 'アプリの地図・注目すべき処理', nameEn: 'App map and notable routines', measured: null,
    note: '呼ばれた回数や言葉の集まりで分けたものです。分け方に正解はありません。',
    noteEn: 'Grouped by call counts and string clusters; there is no single ground-truth grouping.' },
];

export function showAccuracyNotes(app, report) {
  const sheet = new Sheet(pick('この結果はどこまで信用できるか', 'How far can this be trusted'));
  const body = sheet.body;

  body.append(para(pick(
    'このツールには性質の異なる解析結果が混在します。バイナリの記述をそのまま読んだ事実と、そこから組み立てた推測では信頼度が大きく異なるため、3 段階に分けて表示しています。',
    'Different kinds of analysis live in here. Reading what the binary states is not the same ' +
    'as inferring from it. Three levels.')));

  const legend = list();
  legend.append(groupRow(pick('3 つの段階', 'The three levels')));
  legend.append(tapRow(pick('事実', 'Fact'), {
    sub: pick('バイナリの記述をそのまま読み取った情報。読み取り誤りがない限り確実です。',
      'Read straight out of the binary.'),
    tag: reliabilityWord(RELIABILITY.FACT), tagClass: 'tag-fact',
  }));
  legend.append(tapRow(pick('推定', 'Inferred'), {
    sub: pick('事実から組み立てた解釈。必ず根拠と確からしさが併記されます。外れる場合があります。',
      'Built on top of facts. Always carries its evidence and a probability.'),
    tag: reliabilityWord(RELIABILITY.INFERRED), tagClass: 'tag-infer',
  }));
  legend.append(tapRow(pick('参考', 'Hint'), {
    sub: pick('確認する優先順位を決める指標（★）。正解を保証するものではありません。',
      'A ranking score. No guarantee at all.'),
    tag: reliabilityWord(RELIABILITY.HINT), tagClass: 'tag-hint',
  }));
  body.append(legend);

  body.append(el('div', 'sec-title', pick('機能ごとの段階と、測った精度',
    'Level and measured accuracy, feature by feature')));
  body.append(para(pick(
    '数値は検証済みの実アプリ 1 本で計測した参考値です。他のアプリで同じ精度が出るとは限りません。',
    'Measured against one real app with known answers. Other apps will differ.'), 'sub'));

  let current = null;
  const ul = list();
  for (const item of ACCURACY_NOTES) {
    if (item.level !== current) {
      current = item.level;
      ul.append(groupRow(reliabilityWord(item.level)));
    }
    ul.append(tapRow(pick(item.name, item.nameEn), {
      sub: pick(item.note, item.noteEn),
      right: item.measured || '',
      tag: reliabilityWord(item.level),
      tagClass: reliabilityClass(item.level),
    }));
  }
  body.append(ul);

  /* いま開いているファイルで、実際にどうだったか。 */
  if (report) {
    body.append(el('div', 'sec-title', pick('いま開いているファイルでは', 'On the file you have open')));
    const stats = report.stats || {};
    const settled = report.settled || report.confirmed || [];
    const sl = list();
    sl.append(kvRow(pick('決まった目的', 'Goals settled'),
      settled.length + ' / ' + ((report.goals || []).length || 16)));
    sl.append(kvRow(pick('名前の読める値', 'Values with names'),
      stats.classes
        ? pick((stats.fields || 0).toLocaleString() + ' 個（Objective-C のクラス ' + stats.classes.toLocaleString() + ' 個）',
          (stats.fields || 0).toLocaleString() + ' fields')
        : pick('0 個（クラス表がありません）', 'none — no class table')));
    sl.append(kvRow(pick('中身まで読んだ関数', 'Functions read in full'),
      String(stats.pinpointUsed || 0)));
    body.append(sl);
    if (!stats.classes) {
      body.append(noteBox(pick(
        'このファイルには Objective-C のクラス表がないため、「名前から探す」機能は機能しません。値の振る舞い（増える・減る・0 で止まる）から探す手順を使ってください。',
        'No class table here, so anything name-based will not work on this file.')));
    }
  }

  body.append(para(pick(
    '※ 静的解析なので、最後は実際に動かして確かめてください。' +
    'ここで「確定」と出たものも、動かして初めて確かめられます。',
    'This is static analysis. Confirm at runtime.'), 'sub'));
}

/* ── 自動解析の結果を並べる ─────────────────────────────── */

function renderAutoReport(app, sheet, body, report, region) {
  const openGoal = (goal) => { sheet.close(); showCandidates(app, goal); };

  /*
   * 0. まず、決着が付いたもの。
   *    「候補が 40 個あります」ではなく「HP は BattleManager.hp です」から始める。
   *    これが出せたときは、利用者はもう何も探さなくていい。
   */
  /* 0. まず、この解析でどこまで言えたのかを 1 行で言う。
   *    ここを出さずに一覧だけ並べていたころ、決着 0 件でも画面は
   *    「絞れました」から始まり、15% の広告 SDK の値が答えに見えていた。 */
  const pinned = report.pinned || [];
  const settled = report.settled || (report.confirmed || []);
  const unsettled = report.unsettled ||
    pinned.filter((p) => p.verdict !== VERDICT.CONFIRMED && p.top);
  body.append(autoSummary(app, report));

  /* 0.1 決着が付いたもの。ここに出せたなら、利用者はもう何も探さなくていい。 */
  if (settled.length) {
    body.append(el('div', 'sec-title', pick('決まりました', 'Settled')));
    body.append(para(pick(
      '名前・型・持ち主のクラスに加えて、実際に逆アセンブルして命令まで確かめた結果です。' +
      '選ぶだけで、そのまま書き換える場所まで開けます。',
      'Confirmed by disassembling the accessors and checking the instructions themselves.')));
    const ul = list();
    for (const p of settled.slice(0, 8)) {
      ul.append(pinnedRow(app, p, () => { sheet.close(); showPinned(app, p); }));
    }
    body.append(ul);
    if (settled.some((p) => vendorNoteFor(app, p))) {
      body.append(para(pick(
        '※「SDK」と付いたものは、アプリが組み込んでいる他社の部品（広告・課金・分析）の中の値です。' +
        'ゲーム本体の数値ではありません。',
        'Rows marked “SDK” live inside a bundled third-party component, not the app’s own code.'), 'sub'));
    }
  }

  /*
   * 0.2 決まらなかったもの。
   *
   * ここを「ここまで絞れました」として上に並べていたのが、
   * 15% の値が 4 件並ぶ画面の正体だった。畳んでおいて、
   * 開いた人にだけ「何が足りないのか」と一緒に見せる。
   */
  if (unsettled.length) {
    body.append(disclosure(pick(
      '決められなかった目的（' + unsettled.length + ' 件）を見る',
      'See the ' + unsettled.length + ' goals that did not settle'), {
      build: (host) => {
        host.append(para(pick(
          '候補は見つかりましたが、断定できる水準までは絞り込めていません。名前が似ているだけの値が上位に含まれる場合があるためご注意ください。',
          'Candidates exist but none is an answer — usually just a similar-looking name.')));
        const ul = list();
        for (const p of unsettled.slice(0, 8)) {
          ul.append(pinnedRow(app, p, () => { sheet.close(); showPinned(app, p); }));
        }
        host.append(ul);
      },
    }));
  }

  /*
   * 1. 次に地図。「このアプリはこういう部品でできている」。
   *    決着が付かなかった目的は、ここから自分で降りていくことになる。
   *    数万の関数をいきなり見せない、というのがこの部分の役目。
   */
  const map = report.map;
  if (map && map.subsystems.length) {
    body.append(el('div', 'sec-title', pick('このアプリは、こういう部品でできています',
      'What this app is made of')));
    const ul = list();
    for (const sub of map.subsystems.slice(0, 6)) {
      ul.append(subsystemRow(app, sub, () => { sheet.close(); showSubsystem(app, sub); }));
    }
    if (map.subsystems.length > 6) {
      ul.append(tapRow(pick('部品をすべて見る（' + map.subsystems.length + ' 個）',
        'See all ' + map.subsystems.length + ' parts'), {
        onTap: () => { sheet.close(); showAppMap(app, map); },
      }));
    }
    body.append(ul);
    if (map.byStrings) {
      body.append(para(pick(
        '※ Objective-C のクラス表がないため、使っている言葉だけで分けた粗い地図です。',
        'No class table here, so this grouping comes from text alone — a rough map.'), 'sub'));
    } else {
      body.append(para(pick(
        'Objective-C のクラス ' + (report.stats.classes || 0).toLocaleString() + ' 個、' +
        'その中の値 ' + (report.stats.fields || 0).toLocaleString() + ' 個の名前が読めました。' +
        'クラスを開くと、そのクラスが持っている値（HP や所持数）まで名前で分かります。',
        (report.stats.classes || 0).toLocaleString() + ' Objective-C classes and ' +
        (report.stats.fields || 0).toLocaleString() + ' of their fields have readable names.'), 'sub'));
    }
  }

  /* 2. 値を書き換えている場所。目的が決まっていない人には、ここがいちばん効く。 */
  const withUpdates = report.deep.filter((d) => d.updates.length);
  if (withUpdates.length) {
    body.append(el('div', 'sec-title', pick('値を書き換えている場所（自動で見つけたもの）',
      'Places that change a value (found automatically)')));
    body.append(para(pick(
      '値を読み込み → 計算 → 同じ場所へ書き戻している処理です。' +
      'ゲームの数値を増やす／減らす処理は、この形をしています。',
      'These read a value, change it and write it back — the shape a game value change takes.')));
    const ul = list();
    for (const d of withUpdates.slice(0, 8)) {
      const u = d.updates[0];
      const where = placeName(u.field, u.location.base, u.location.disp);
      const verb = changeVerb(u.steps && u.steps.length ? u.steps[u.steps.length - 1] : null);
      /*
       * 見出しは「x0 + 0x20 を 1 増やす」ではなく「アイテムを 1 増やす処理」。
       * どこを触っているかは、その下に事実として残す（消さない）。
       */
      const title = d.role && d.role.action !== 'unknown'
        ? fnRoleTitle(d.role) : (where + ' を' + verb);
      ul.append(tapRow(title, {
        sub: [
          where + ' を' + verb,
          (d.owner ? d.owner.kind + '[' + d.owner.className + ' ' + d.owner.sel + ']'
            : (d.name || fnLabel(app, d.addr))) + '  ·  ' + addrHex(u.store.address),
          d.goalLabel ? pick('「' + d.goalLabel + '」の候補として見つかりました',
            'found while looking for “' + d.goalLabel + '”') : null,
        ].filter(Boolean).join('\n'),
        right: d.role ? verdictText(d.role.verdict) : '',
        tag: pick('事実', 'fact'), tagClass: 'tag-fact',
        onTap: () => { sheet.close(); showFunctionReport(app, d.addr); },
      }));
    }
    body.append(ul);
    body.append(para(pick(
      '※ 太字は「アプリ内のどの処理か」の推定名です。下の 1 行が実際にアクセスしている場所（命令から直接読めた事実）です。根拠は開いた先で 1 件ずつ確認できます。',
      'The heading names what the routine is for; the line under it is the location it really touches.'), 'sub'));
  }

  /* 3. 目的ごとの最有力候補（決着まで行かなかったもの） */
  if (report.goals.length) {
    body.append(el('div', 'sec-title', pick('目的ごとの最有力候補', 'Strongest candidate per goal')));
    body.append(para(pick(
      '16 個の目的すべてを自動で採点しました。★ が多いものほど根拠がそろっています。',
      'All 16 goals were scored automatically; more stars means more evidence.')));
    const ul = list();
    for (const g of report.goals) {
      const tag = roleTagline(app, g.best.addr);
      ul.append(tapRow((g.goal.icon ? g.goal.icon + ' ' : '') + g.goal.text, {
        sub: fnLabel(app, g.best.addr) + '  ·  ' + addrHex(g.best.addr) + '\n' +
          (tag ? tag + '\n' : '') + (reasonText(g.best.reasons[0]) || ''),
        right: starsText(g.best.stars),
        onTap: () => openGoal(g.goal),
      }));
    }
    body.append(ul);
  }

  /* 4. 気づいたこと（通信先・反解析・暗号…） */
  if (report.findings.length) {
    body.append(el('div', 'sec-title', pick('気づいたこと', 'What stood out')));
    const byId = new Map();
    for (const f of report.findings) {
      if (!byId.has(f.id)) byId.set(f.id, []);
      byId.get(f.id).push(f);
    }
    for (const [id, items] of byId) {
      const ul = list();
      ul.append(groupRow(findingTitle(id) + '  (' + items.length + ')'));
      const why = findingWhy(id);
      for (const f of items.slice(0, 6)) {
        const users = f.users.filter((u) => u.addr != null);
        ul.append(tapRow(trimText(f.text, 56), {
          sub: addrHex(f.addr) + (users.length
            ? '  ·  ' + pick(users.length + ' か所から使われています', 'used from ' + users.length + ' places')
            : '  ·  ' + pick('使っている場所は見つかりませんでした', 'no user found')),
          right: users.length ? '›' : '',
          onTap: users.length
            ? () => { sheet.close(); showFunctionReport(app, users[0].addr); }
            : () => { sheet.close(); showXrefs(app, f.addr); },
        }));
      }
      body.append(ul);
      if (why) body.append(para(why, 'sub'));
    }
  }

  /* 5. 目的とは無関係に「よく効く」関数 */
  if (report.notable.length) {
    body.append(el('div', 'sec-title', pick('注目すべき処理（回数と命令から）',
      'Routines worth a look (by counts, not names)')));
    const ul = list();
    for (const n of report.notable.slice(0, 8)) {
      const tag = roleTagline(app, n.addr);
      ul.append(tapRow(n.name || fnLabel(app, n.addr), {
        sub: (tag ? tag + '\n' : '') + addrHex(n.addr) + '\n' +
          n.reasons.slice(0, 2).map(notableReasonText).filter(Boolean).join('  ·  '),
        right: String(Math.round(n.score)),
        onTap: () => { sheet.close(); showFunctionReport(app, n.addr); },
      }));
    }
    body.append(ul);
  }

  /* 6. 言葉から分かった機能 */
  if (report.engine) body.append(noteBox(report.engine.note));
  if (report.features.length) {
    body.append(el('div', 'sec-title', pick('見つかった手がかり（言葉から）', 'Clues found (from text)')));
    const ul = list();
    for (const f of report.features.slice(0, 8)) {
      ul.append(tapRow(f.id ? featureLabelOf(f.id) : f.label, {
        right: String(f.items.length),
        sub: f.items.slice(0, 2).map((i) => '「' + trimText(i.text, 24) + '」').join('  '),
        onTap: () => { sheet.close(); showFeatureWords(app, f); },
      }));
    }
    body.append(ul);
  }

  /* 7. 目的から探す（ここまで見て、まだ見つからない人向け） */
  body.append(el('div', 'sec-title', pick('目的から探す', 'Search by goal')));
  body.append(goalChips(app, openGoal));
  body.append(goalInput(app, openGoal));

  /* 8. 次の一手 */
  const steps = autoNextSteps(report);
  if (steps.length) {
    const nb = block(pick('次にすること', 'What to do next'));
    const ol = el('ul', 'story-steps');
    steps.forEach((s, i) => {
      const text = autoStepText(s);
      if (!text) return;
      const li = el('li');
      li.append(el('i', null, String(i + 1) + '.'));
      li.append(el('span', null, text));
      ol.append(li);
    });
    nb.append(ol);
    body.append(nb);
  }

  /* 9. 何をどれだけ見たか（自動解析の範囲を隠さない） */
  body.append(para(pick(
    '自動解析の範囲: 文字列 ' + report.stats.strings.toLocaleString() + ' 本、' +
    '呼び出しの辺 ' + report.stats.calls.toLocaleString() + ' 本、' +
    'データ参照 ' + report.stats.refs.toLocaleString() + ' 件、' +
    '関数 ' + functionTotal(app, report).toLocaleString() + ' 個。' +
    (report.stats.pinpointUsed != null ? '候補を絞るために ' + report.stats.pinpointUsed.toLocaleString() + ' 個の中身を読み、' : 'このうち ') + report.deep.length + ' 個は値の流れまで調べています。' +
    (report.stats.statsComplete ? '' : ' ※ セクションが大きいため、命令の統計は一部だけです。') +
    (report.stats.capped ? ' ※ 索引が上限に達したため、後半の呼び出し・参照は入っていません。' : ''),
    'Scope: ' + report.stats.strings.toLocaleString() + ' strings, ' +
    report.stats.calls.toLocaleString() + ' call edges, ' +
    report.stats.refs.toLocaleString() + ' data references, ' +
    functionTotal(app, report).toLocaleString() + ' functions; ' +
    (report.stats.pinpointUsed != null ? report.stats.pinpointUsed.toLocaleString() + ' were read to narrow the candidates, and ' : '') + report.deep.length + ' were followed value by value.'), 'sub'));
  body.append(para(pick(
    '※ ここに出ているのは候補です。★ や点数は「関連度」であって、正解の証明ではありません。' +
    'それぞれを開けば、なぜそう言えるのかを 1 点ずつ確認できます。',
    'These are candidates. Stars are relevance, not proof — open each one to see the evidence.'), 'sub'));
  void region;
}

/* ── 「何を調べたいですか？」 ───────────────────────────── */

export function showInvestigate(app) {
  const info = app.store.get('fileInfo');
  if (!info) { toast(t('err.openFirst')); return; }
  const sheet = new Sheet(pick('何を調べたいですか？', 'What do you want to find?'));
  const body = sheet.body;

  body.append(para(pick(
    'アセンブリの知識は不要です。調べたい項目を選ぶか、自然な言葉で入力してください。',
    'No assembly knowledge needed. Pick something, or just describe it in your own words.')));

  const openGoal = (goal) => { sheet.close(); showCandidates(app, goal); };
  body.append(goalInput(app, openGoal));
  body.append(goalChips(app, openGoal));

  /*
   * ゲームの数値は、たいていアプリの中ではなく CSV や JSON に入っている。
   * その場合、名前で探しても当たらない代わりに「何列目か」から確実に降りられる。
   * 目的から探して駄目だったときの逃げ道ではなく、むしろ本道なので上に置く。
   */
  const tables = list();
  tables.append(groupRow(pick('数値の出どころから探す', 'Start from where the numbers come from')));
  tables.append(tapRow(pick('データの表（CSV・JSON）を見る', 'Look at the data tables (CSV / JSON)'), {
    sub: pick('「攻撃力は CSV の 4 列目」から、メモリ上の位置を出す',
      'turn “attack is the 4th column” into an offset'),
    right: '›',
    onTap: () => { sheet.close(); showDataTables(app); },
  }));
  body.append(tables);

  if (app.lastGoal) {
    const ul = list();
    ul.append(groupRow(pick('前回の続き', 'Where you left off')));
    ul.append(tapRow(goalLabel(app.lastGoal), {
      sub: pick('もう一度この目的で探す', 'search for this again'),
      onTap: () => openGoal(app.lastGoal),
    }));
    body.append(ul);
  }

  body.append(para(pick(
    '※ 見つかるのは「候補」です。言葉が一致しただけのものは上位に来ないよう、' +
    '実際の参照関係・呼び出し関係・命令の中身を合わせて点を付けています。',
    'These are candidates. Text matches alone do not rank highly — real references, call edges and instructions are weighed too.'), 'sub'));
}

/* ────────────────────────────────────────────────────────────
   データの表 — 「攻撃力は CSV の何列目か」から答えに降りる
   ────────────────────────────────────────────────────────────

   現代のモバイルゲームは、数値をコードに書かない。CSV や JSON に持っていて
   起動時に読む。だからバイナリの中に「攻撃力」という言葉は 1 つも無い。
   名前で探すやり方は、そこで行き止まりになる。

   ところが **何列目がどこに入るか** は、読み込みの命令にはっきり書いてある。

       str w0, [x28, x21, lsl #2]   ← i 列目を +i*4 に置く
       cmp x21, #0x75               ← 117 列

   ここまで読めれば、あとは手元の CSV を開いて「4 列目が攻撃力」と分かるだけで
   答えが出る。推測が 1 つも要らないので、このツールでいちばん確かな道になる。 */

export function showDataTables(app) {
  const info = app.store.get('fileInfo');
  if (!info) { toast(t('err.openFirst')); return; }
  const sheet = new Sheet(pick('データの表', 'Data tables'));
  const body = sheet.body;

  body.append(para(pick(
    'ゲームの数値がアプリ外の CSV や JSON に保存されている場合、読み込み処理を解析して列と格納先の対応を取り出しています。',
    'Game numbers live in CSV/JSON files, not in the code. ' +
    'These tables were recovered by reading the loader instructions.')));

  const box = progressBox(body, pick('読み込み処理を調べています…', 'Reading the loaders…'));
  const out = el('div');
  body.append(out);

  const isCurrentSlice = capturePanelSliceIndex(app);
  const isSchemaCurrent = () => sheet.root.isConnected !== false && isCurrentSlice();
  app.ensureSchemas((p) => { if (isSchemaCurrent()) box.set(p); }).then((schemas) => {
    box.done();
    if (!isSchemaCurrent()) return;
    if (!schemas || !schemas.length) {
      out.append(para(pick(
        'データファイルを読み込んでいるところが見つかりませんでした。',
        'No data-file loader was found.'), 'sub'));
      return;
    }
    /*
     * つじつまの合った表を先に出す。
     * 「列数 × 1 列の大きさ ＝ 1 レコードの大きさ」が合っているものは、
     * 読み違いがまず無い。合っていないものも隠さないが、後ろに置く。
     */
    const sure = schemas.filter((s) => s.best.consistent === true);
    const rest = schemas.filter((s) => s.best.consistent !== true);

    if (sure.length) {
      const ul = list();
      ul.append(groupRow(pick('形まで確かめられた表', 'Tables whose shape checks out')));
      for (const s of sure) ul.append(schemaRow(app, sheet, s));
      out.append(ul);
    }
    if (rest.length) {
      out.append(disclosure(pick(
        '確証が得られなかった表（' + rest.length + ' 件）',
        rest.length + ' tables that could not be fully checked'), {
        build: (holder) => {
          const ul = list();
          for (const s of rest.slice(0, 60)) ul.append(schemaRow(app, sheet, s));
          holder.append(ul);
        },
      }));
    }
  }).catch((err) => {
    box.done();
    if (!isSchemaCurrent() || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return;
    out.append(para(userError(err, pick(
      'データの表を解析できませんでした。文字列や関数の一覧は引き続き利用できます。',
      'The data tables could not be analysed. Strings and functions are still available.'))));
  });
}

function schemaShapeText(b) {
  const parts = [];
  if (b.columns != null) parts.push(pick(b.columns + ' 列', b.columns + ' columns'));
  if (b.columnStride) parts.push(pick('1 列 ' + b.columnStride + ' バイト', b.columnStride + ' bytes each'));
  if (b.recordStride != null) {
    parts.push(pick('1 件 ' + addrHex(BigInt(b.recordStride)) + ' バイト',
      addrHex(BigInt(b.recordStride)) + ' per record'));
  }
  if (b.records != null) parts.push(pick(b.records + ' 件', b.records + ' records'));
  return parts.join('  ·  ');
}

function schemaRow(app, sheet, s) {
  const files = s.files.slice(0, 3).join(', ') + (s.files.length > 3 ? ' …' : '');
  return tapRow(files, {
    sub: schemaShapeText(s.best),
    right: '›',
    onTap: () => { sheet.close(); showDataTable(app, s); },
  });
}

/** 表 1 つぶん。ここで「何列目 → どのずらし幅」を引く。 */
export function showDataTable(app, schema) {
  const b = schema.best;
  const sheet = new Sheet(schema.files[0] || pick('データの表', 'Data table'));
  const body = sheet.body;
  body.dataset.focus = 'start';

  if (schema.files.length > 1) {
    body.append(para(pick(
      'この処理は ' + schema.files.length + ' 個のファイルを読み込んでいます: ',
      'This loader reads ' + schema.files.length + ' files: ') + schema.files.join(', '), 'sub'));
  }

  const facts = list();
  facts.append(groupRow(pick('表の形', 'Shape of the table')));
  if (b.columns != null) facts.append(kvRow(pick('列の数', 'Columns'), String(b.columns)));
  if (b.columnStride) {
    facts.append(kvRow(pick('1 列の大きさ', 'Bytes per column'), b.columnStride + pick(' バイト', ' bytes')));
  }
  if (b.recordStride != null) {
    const strideText = (typeof b.recordStride === 'bigint' || Number.isSafeInteger(b.recordStride))
      ? addrHex(BigInt(b.recordStride))
      : String(b.recordStride);
    facts.append(kvRow(pick('1 件の大きさ', 'Bytes per record'), strideText));
  }
  if (b.records != null) facts.append(kvRow(pick('件数', 'Records'), String(b.records)));
  if (b.storeAddr != null) {
    facts.append(tapRow(pick('格納先アドレスを決める命令', 'The instruction that places each column'), {
      sub: addrHex(b.storeAddr),
      right: '›',
      onTap: () => { sheet.close(); app.goToAddress(b.storeAddr, { announce: true }); },
    }));
  }
  if (schema.loader != null) {
    facts.append(tapRow(pick('読み込み処理', 'The loader'), {
      sub: addrHex(schema.loader),
      right: '›',
      onTap: () => { sheet.close(); showFunctionReport(app, schema.loader, app.lastGoal || null); },
    }));
  }
  body.append(facts);

  if (b.consistent === true) {
    body.append(noteBox(pick(
      '列数 × 1 列のサイズが 1 レコードのサイズと一致しています。読み取り結果は高い確度で正しいと考えられます。',
      'columns × bytes-per-column exactly equals the record size, so this reading is sound.')));
  } else if (b.consistent === false) {
    body.append(noteBox(pick(
      '列数と 1 レコードのサイズが一致していません。いずれかを誤認識している可能性があります。',
      'The column count and the record size do not agree — one of them may be misread.')));
  }

  if (b.scaled && b.scaled.length) {
    body.append(para(pick(
      '読み込み後に ' + b.scaled.map((x) => '×' + x.factor).join('・') +
      ' の倍率が適用される列があります（割合を整数で保持する際によく使われる形式です）。',
      'Some columns are multiplied by ' + b.scaled.map((x) => '×' + x.factor).join(', ') +
      ' after loading — the usual way of keeping a percentage as an integer.'), 'sub'));
  }

  /* ── 列 ↔ ずらし幅 ─────────────────────────────────────
     ここがこの画面の本体。手元の CSV を開いて数えた列番号を入れると、
     メモリ上のずらし幅が出る。逆も引ける。 */
  body.append(heading(pick('何列目が、どこにあるか', 'Which column sits where')));
  body.append(para(pick(
    '手元の ' + (schema.files[0] || 'CSV') + ' を開き、目的の数値が左から何列目か確認してください。',
    'Open your copy of ' + (schema.files[0] || 'the CSV') +
    ' and count which column holds the number you want.'), 'sub'));

  const answer = el('div', 'hint');
  const field = el('div', 'field table-lookup');
  const input = el('input');
  input.type = 'number';
  input.min = '1';
  input.setAttribute('aria-label', pick('列番号', 'Column number'));
  input.placeholder = pick('例: 4', 'e.g. 4');
  const go = () => {
    const nth = Number(input.value);
    if (!Number.isSafeInteger(nth) || nth < 1) {
      answer.textContent = pick('1 以上の整数を入力してください。', 'Enter a whole number of 1 or more.');
      return;
    }
    const off = columnToOffset(schema, nth - 1);
    if (off == null || !Number.isSafeInteger(off)) {
      answer.textContent = pick(
        'この表は ' + (b.columns != null ? b.columns + ' 列までです。' : '列の数が読み取れていません。'),
        b.columns != null ? 'This table only has ' + b.columns + ' columns.' : 'The column count could not be read.');
      return;
    }
    answer.textContent = pick(
      nth + ' 列目は、レコード先頭から +' + addrHex(BigInt(off)) + ' の位置にあります。',
      'Column ' + nth + ' sits at +' + addrHex(BigInt(off)) + ' from the start of a record.');
  };
  input.addEventListener('keydown', (e) => { if (e.isComposing || e.keyCode === 229) return; if (e.key === 'Enter') go(); });
  field.append(input, button(pick('どこにあるか', 'Where is it'), 'chip', go));
  body.append(field, answer);

  /* 先頭の何列かは、そのまま並べて見せる（入力しなくても分かるように） */
  if (b.columns != null) {
    const ul = list();
    ul.append(groupRow(pick('はじめの方の列', 'The first few columns')));
    for (let i = 0; i < Math.min(12, b.columns); i++) {
      const off = columnToOffset(schema, i);
      if (off == null) continue;
      ul.append(kvRow(pick((i + 1) + ' 列目', 'Column ' + (i + 1)), '+' + addrHex(BigInt(off))));
    }
    body.append(ul);
  }

  body.append(noteBox(pick(
    '表示されるのは「レコード先頭からの相対オフセット」です。表自体のアドレスは読み込み処理内で確保されます。',
    'These are offsets from the start of one record. ' +
    'Where the table itself lives is set up inside the loader.')));
}

/* ── 候補のランキング ───────────────────────────────────── */

export function showCandidates(app, goal) {
  if (!goal) return;
  app.lastGoal = goal;
  const controller = new AbortController();
  const sheet = new Sheet(goalLabel(goal), {
    onClose: () => {
      if (!controller.signal.aborted) controller.abort('candidate-sheet-closed');
      app.backend.onScanProgress = null;
    },
  });
  const body = sheet.body;
  const box = progressBox(body, pick('調べています…', 'Working…'));
  const results = el('div');
  body.append(results);

  const candEpoch = app.backend?.gen;
  const candSlice = app.sliceIndex;
  const isCandStale = () => !sheet.root.isConnected || app.backend?.gen !== candEpoch || app.sliceIndex !== candSlice;
  prepare(app, box).then(async ({ strings, program, shapes, cryptoScan }) => {
    if (isCandStale()) { box.done(); return; }
    const region = app.codeRegion();

    /*
     * まず「これです」を出しにいく。候補一覧はその下。
     * 選んだ人がやりたいのは候補を吟味することではなく、値を見つけることなので。
     * 候補一覧は、クラス表のないバイナリで「場所」を決めるときの材料にもなるので先に作る。
     */
    const ranked = rankCandidates({
      goal, strings, program, symbols: app.symbols, region, limit: 40,
      vendors: vendorsOf(app.fields),
      cryptoConstants: cryptoScan?.constants || null,
    });
    const pin = await pinnedFor(app, goal, {
      strings, program, shapes, region, box, ranked: ranked.candidates,
      signal: controller.signal,
    });
    box.done();
    if (isCandStale()) return;
    if ((!pin?.top || verdictRank(pin.verdict)<=verdictRank(VERDICT.AMBIGUOUS))
        && supportsArm64SemanticAnalysis(app.store?.get?.('architecture')??app.store?.get?.('capability')?.architecture)
        && app.symbols?.names?.some(name=>typeof name==='string'&&/^_?_Z/.test(name))) {
      const recoveryActions=list();let recovering=false;
      recoveryActions.append(tapRow(pick('関連する処理から値の候補を探す','Find member candidates in related routines'),{
        sub:pick('質問に関係する処理を追加で読みます。少し時間がかかることがあります。',
          'Read more routines related to your question. This may take a moment.'),
        onTap:async()=>{
          if(recovering)return;recovering=true;
          const recoveryBox=progressBox(results,pick('関連する処理を読んでいます…','Reading related routines…'));
          try {
            const recovered=await recoverCxxMembersForQuery(app,goal.text,{enabled:true,maxFunctions:8,
              signal:controller.signal,onProgress:p=>recoveryBox.set(p)});
            recoveryBox.done();
            if(!sheet.root.isConnected)return;
            if(!recovered.attempted.length){toast(pick('関連するC++処理を特定できませんでした。','No related C++ routines could be identified.'));return;}
            if(!cxxRecoveryMadeProgress(recovered)){toast(pick('追加のメンバー変数の証拠は見つかりませんでした。','No additional member evidence was found.'));return;}
            sheet.close();showCandidates(app,goal);
          } catch(error) {
            recoveryBox.done();if(!controller.signal.aborted)toast(userError(error));
          } finally {recovering=false;}
        },
      }));results.append(recoveryActions);
    }
    /*
     * 「見つかりませんでした」と言いながら、その下に値の名前を大きく出してはいけない。
     * 読む人は見出しではなく名前を答えだと受け取る（`ISBaseAdUnitManager.
     * waterfallLifeCycleHolder` を「確からしさ 0%」付きで HP として出していた）。
     * 決着していないときは、名前を出さずに理由だけ言って、下の候補一覧に譲る。
     */
    const decided = pin && pin.top && pin.verdict !== VERDICT.NONE;
    appendJevAlternativeAction(app, goal, pin, results, controller.signal);
    let candidateHost = results;
    if (pin && pin.top && !decided) {
      results.append(verdictBadge(pin.verdict));
      results.append(para(pick(
        'クラス表にはこの目的に結びつく値がありませんでした。本体が C++ の場合、名前が残るのは組み込み SDK のみです。下の「関連する可能性のある処理」から命令レベルで確認してください。',
        'Nothing in the class table ties to this goal — if the game itself is written in C++, ' +
        'only the bundled SDKs keep their names. Start from the routines listed below instead.')));
    }
    if (decided) {
      results.append(verdictBadge(pin.verdict, verdictLeadFor(pin)));
      results.append(pinnedHeadline(pin, app));
      results.append(el('div', 'answer-confidence', pick('確からしさ ', 'Confidence ') +
        pinConfidenceText(pin)));
      const answerSummary = el('section', 'answer-summary');
      answerSummary.append(el('h4', null, pick('何をしている？', 'What does it do?')),
        para(pinnedPlainSummary(pin)));
      results.append(answerSummary);
      const isFn = pin.top.kind === 'function';
      /*
       * 答えが「処理」のときは、その処理が何をしているかも一緒に言う。
       *
       * 「⚔️ 攻撃力 → sub_100036588（99.9%）」だけを出していたころ、
       * その関数は実は **攻撃力の説明文を組み立てる処理** だった。
       * 判定としては正しい（攻撃力の計算式を書いた文言を、この関数だけが
       * 参照している）が、計算そのものを探しに来た人はそこで必ず迷う。
       * 何をしている処理なのかは命令から言えるのだから、隠さずに出す。
       */
      const answerNote = el('div', 'pinned-work');
      if (isFn) {
        results.append(answerNote);
        describeAnswer(app, region, program, strings, pin.top.addr, answerNote, controller.signal);
      }
      const top = list();
      top.append(tapRow(pick('なぜこれだと言えるのか、根拠をすべて見る',
        'See every piece of evidence'), {
        sub: pick('検証した根拠を平易な説明から順に表示します',
          'Shows checked evidence before technical details'),
        right: '›',
        onTap: () => { sheet.close(); showPinned(app, pin); },
      }));
      if (isFn) {
        top.append(tapRow(pick('処理を見る', 'Show the routine'), {
          sub: pick('何をしている処理か、値の変更、呼び出し元を見る',
            'See what it does, what it changes, and who calls it'),
          right: '›',
          onTap: () => {
            if (openFunctionSurface(app, pin.top.addr, 'report', goal)) sheet.close();
            else toast(pick('この関数を開けませんでした。', 'This function could not be opened.'));
          },
        }));
      }
      const write = (pin.changeSites || []).find((s) => s.stores);
      if (write) {
        top.append(tapRow(pick('この値を書き換えている場所を開く', 'Open the place that changes it'), {
          sub: pick('値を読んで計算し、書き戻す流れを確認します',
            'Check how the value is read, calculated, and written back'),
          right: '›',
          onTap: () => {
            sheet.close();
            if (write.addr != null) showFunctionReport(app, write.addr, goal);
            else app.goToAddress(write.first, { announce: true });
          },
        }));
      }
      results.append(top);

      /*
       * 数の流れ。
       *
       * ここが目的から入った人の着地点なので、命令へ降りる前にこれを見せる。
       * アセンブリを 1 行も読まずに「どこから来た数が、どう変わって、どこへ入るか」
       * だけを追えるようにするのが、このツールがいちばん強くあるべきところ。
       */
      const flowAddr = isFn ? pin.top.addr
        : (write && write.addr != null ? write.addr : null);
      /*
       * 読む相手の処理が無いときも、区画ごと黙って消さない。
       * 消していたころ、目的によって出たり出なかったりする理由が
       * 利用者からはまったく分からなかった。無いなら無いと書く。
       */
      let flowFallback = null;
      if (flowAddr == null) {
        flowFallback = el('div', 'flow-note', pick(
          'この値を書き換えている処理が見つかっていないため、数の流れをたどれません。'
          + '下の候補から処理を開くと、そこでの流れを見られます。',
          'No routine that changes this value was found, so the number flow cannot be traced. '
          + 'Open one of the routines below to see the flow there.'));
      }
      appendNumberFlow(app, results, flowAddr,
        pin.top.kind === 'field' || pin.top.kind === 'location' ? pin.top.offset : null,
        flowFallback, { signal: controller.signal });

      /*
       * 実際に開いて確かめた命令。
       *
       * 名前の 1 つも残っていないアプリでは、答えは「+0x30 の 4 バイト」という
       * 住所でしかない。それだけ出されても、読む人には確かめようがない。
       * 「0x10003E318 を開けば、そこでこの値を減らしています」まで出して初めて、
       * 自分の目で見て納得できる。ここがこのツールの答えの終点になる。
       */
      const proof = (pin.top.proof || []).slice(0, 3);
      if (proof.length) {
        results.append(disclosure(pick('詳しく見る（確認した命令）', 'Details (checked instructions)'), {
          build: (into) => {
            const pl = list();
            for (const p of proof) {
              pl.append(tapRow(changeText(p.change), {
                sub: addrHex(p.change.address) + '  ·  ' + fnLabel(app, p.fn),
                right: '›',
                onTap: () => { sheet.close(); showFunctionReport(app, p.fn, goal); },
              }));
            }
            into.append(pl);
          },
        }));
      }
      const more = disclosure(pick('ほかの候補を見る', 'See other candidates'));
      results.append(more);
      candidateHost = more.body;
    }

    if (!ranked.candidates.length) {
      if (decided) return;   // 値は特定できている。処理が無いだけ。
      results.append(para(pick(
        '手がかりが見つかりませんでした。', 'Nothing was found.')));
      const why = [];
      if (!ranked.matchedStrings.length) {
        why.push(pick('この目的に関係のある文字列が 1 つもありませんでした。',
          'No text in this binary matches what you are looking for.'));
      } else if (ranked.notes.includes('strings-unreferenced')) {
        why.push(pick('関係のありそうな文字列は ' + ranked.matchedStrings.length +
          ' 本ありましたが、それを参照している命令が見つかりませんでした。' +
          '別の実行ファイルから参照されている可能性があります。',
        'Matching text exists but nothing in this section references it — the code may live in another binary.'));
      }
      if (ranked.notes.includes('no-program-index')) {
        why.push(pick('呼び出し関係の索引が作れていないため、参照からは探せていません。',
          'The call/reference index could not be built, so references were not used.'));
      }
      for (const line of why) results.append(para(line, 'sub'));
      if (ranked.matchedStrings.length) {
        const ul = list();
        ul.append(groupRow(pick('一致した言葉（参照元は不明）', 'Matching text (no references found)')));
        for (const s of ranked.matchedStrings.slice(0, 30)) {
          ul.append(tapRow(evidenceExcerpt(s.text, 48, s.term), {
            sub: addrHex(s.addr),
            onTap: () => { sheet.close(); showXrefs(app, s.addr); },
          }));
        }
        results.append(ul);
      }
      return;
    }

    candidateHost.append(para(pick(
      ranked.total + ' 個の候補が見つかりました。上から順に、根拠の強いものです。',
      'Found ' + ranked.total + ' candidates, strongest evidence first.')));
    /*
     * ここには確率を出さない。
     *
     * 以前は点数を 1 - exp(-点/45) で 0〜100% に写して「81%」と出していたが、
     * これは確率ではなく、点数の付け替えでしかなかった。同じ候補を開くと、
     * 命令まで確かめる本物の計算が「確からしさ 0%」と出す。同じ画面の中で
     * 81% と 0% が並ぶことになり、どちらも信じられなくなる。
     *
     * 順番を示すものは順番として出す（★ = 見る順）。確からしさを名乗るのは、
     * 根拠を積み上げて計算した所（evidence.js）だけにする。
     */
    candidateHost.append(para(pick(
      '★ は「今見るべき順」であって、当たっている確からしさではありません。' +
      '確からしさは、開いて命令まで確かめたときに初めて出せます。',
      'Stars mean “look here first” — not a probability. Confidence only exists once ' +
      'the instructions have been checked.'), 'sub'));

    const ul = list();
    const rows = [];
    for (const c of ranked.candidates) {
      const top = c.reasons.slice(0, 2).map(reasonText).filter(Boolean);
      // 名前だけでは何の処理か分からないので、役割の下見を 1 行目に置く
      const tag = roleTagline(app, c.addr);
      const rest = addrHex(c.addr) + '\n' + top.join('\n');
      const row = tapRow(fnLabel(app, c.addr), {
        sub: (tag ? tag + '\n' : '') + rest,
        right: starsText(c.stars),
        onTap: () => { sheet.close(); showCandidateWhy(app, c, goal); },
      });
      row.classList.add('cand');
      ul.append(row);
      rows.push({ addr: c.addr, row, rest });
    }
    candidateHost.append(ul);
    candidateHost.append(para(pick(
      '※ この点数は「関連度」であって、正解であることの証明ではありません。' +
      'それぞれの候補で「なぜこの点になったか」を必ず確認してください。',
      'The score is relevance, not proof. Always check why each candidate scored what it did.'), 'sub'));

    /*
     * ここから先が、一覧を「候補の羅列」から「何をしている処理か」に変える所。
     *
     * 上の行に出ているのは名前・住所・当たった文字列で、どれも
     * 「関係あるかもしれない」までしか言っていない。読む人が本当に知りたい
     * 「で、これは何をしているの？」は、実際に逆アセンブルしないと言えない。
     * 一覧を出したあとに 1 個ずつ開いて、言えたものから差し替えていく
     * （待たせないために、描画のあとで走らせる）。
     */
    fillPurpose(app, region, program, strings, rows, controller.signal);
  }).catch((err) => {
    box.done();
    if (sheet.root.isConnected) {
      const codeRegion = app.codeRegion();
      beginnerFailure(results, err, codeRegion && codeRegion.vmAddr != null ? {
        actionLabel: pick('逆アセンブル結果を見る', 'Show disassembly'),
        onAction: () => {
          sheet.close();
          const targetRegion = app.codeRegion();
          if (targetRegion && targetRegion.vmAddr != null) {
            app.goToAddress(targetRegion.vmAddr, { announce: true });
          }
        },
      } : {});
    }
  });
}

/** 「なぜこの候補なのか」— 点数の内訳をそのまま見せる。 */
export function showCandidateWhy(app, cand, goal) {
  const sheet = new Sheet(fnLabel(app, cand.addr));
  const body = sheet.body;

  const head = el('div', 'fn-head');
  head.append(el('div', 'fn-name', fnLabel(app, cand.addr)));
  head.append(el('div', 'fn-range mono', addrHex(cand.addr)));
  body.append(head);

  const score = el('div', 'scorebox');
  score.append(el('div', 'score-stars', starsText(cand.stars)));
  /*
   * ここは「見る順」を決めるための点数で、確からしさではない。
   * % に直して出すと確率に見えてしまうので、点数のまま出す。
   */
  score.append(el('div', 'score-pct', pick('合計 ' + Math.round(cand.score) + ' 点',
    Math.round(cand.score) + ' points')));
  score.append(el('div', 'score-sub', pick('確認する優先順位を決める点数です（確からしさではありません）',
    'a ranking score — not a probability')));
  body.append(score);

  body.append(el('div', 'sec-title', pick('この点数の内訳', 'How this score was built')));
  const ul = list();
  for (const r of breakdown(cand)) {
    const text = reasonText(r);
    if (!text) continue;
    const row = tapRow(text, {
      right: (r.points >= 0 ? '+' : '') + Math.round(r.points),
      tag: certaintyWord(reasonKind(r.code)),
      tagClass: reasonKind(r.code) === 'fact' ? 'tag-fact' : 'tag-infer',
      sub: r.count > 1 ? pick(r.count + ' 件', r.count + ' items') : null,
    });
    ul.append(row);
  }
  body.append(ul);
  body.append(para(pick(
    '「事実」はバイナリから直接読めたこと、「推測」はそこから組み立てた解釈です。' +
    '事実だけを根拠に、推測は分けて表示しています。',
    '“Fact” means read directly from the binary; “inference” is what was built on top of it.'), 'sub'));

  /* 参照している、目的に関係する文字列 */
  if (cand.strings && cand.strings.length) {
    body.append(el('div', 'sec-title', pick('この関数が参照している言葉', 'Text this function references')));
    const sul = list();
    for (const s of cand.strings.slice(0, 10)) {
      sul.append(tapRow(evidenceExcerpt(s.text, 48, s.term), {
        sub: pick('文字列 ' + addrHex(s.addr) + ' を、' + addrHex(s.site) + ' の命令が参照',
          'text at ' + addrHex(s.addr) + ', referenced by the instruction at ' + addrHex(s.site)),
        onTap: () => {
          sheet.close();
          app.goToAddress(s.site, { announce: true });
          observeNavigationAnalysis(app.analyzeFunctionAt(s.site));
        },
      }));
    }
    body.append(sul);
  }

  const views = nextViewsRow(app, cand.addr, { sheet, goal, primary: 'report' });
  if (views) body.append(views);
}

/* ────────────────────────────────────────────────────────────
   関数の役割 — 「sub_100A3C0」に、アプリの言葉で名前を付ける
   ────────────────────────────────────────────────────────────

   `sub_100A3C0` と出た瞬間に読む人は止まる。命令の説明をいくら足しても
   「で、これは何の処理なの？」には答えていないため。関数を出すところには
   必ずこの 1 行を添える。言い切れないところは言い切らない（role.js）。   */

/**
 * 一覧に添える役割の下見。逆アセンブルしないので、行が何十個あっても重くならない。
 * 索引ができていなければ静かに諦める（一覧が出ないより、札が無い方がまし）。
 */
function roleSketchFor(app, addr) {
  const program = app.program;
  if (!program || addr == null) return null;
  if (!program.roleCache) program.roleCache = new Map();
  const key = addr.toString();
  if (program.roleCache.has(key)) return lruGet(program.roleCache, key);
  let role = null;
  try {
    role = sketchRole({
      start: addr, program, symbols: app.symbols,
      fields: app.fields, strings: app.stringIndex || [],
    });
  } catch { role = null; }        // 下見でつまずいても、一覧そのものは出す
  lruSet(program.roleCache, key, role, ROLE_CACHE_MAX_ENTRIES);
  return role;
}

/**
 * 一覧の行に出す役割の 1 行。名指しできなければ空文字を返す（埋めない）。
 *
 * 下見には必ず「たぶん」を付ける。下見は値の書き換えまで見えていないので、
 * 開いたときの結論と食い違うことがある（一覧では「判定」、開くと「HP を減らす」）。
 * このとき一覧の方が自信ありげに見えるのが、いちばん困る。だから
 * 中身を読んでいない札は、必ず中身を読んだ札より弱く見えるようにしておく。
 */
function roleTagline(app, addr) {
  const role = roleSketchFor(app, addr);
  if (!role || role.action === 'unknown') return '';
  /*
   * 中身の無い札は出さない。
   *
   * 機能が決まらず、触っている値も見えていないと、残るのは命令の形だけ
   * （「しきい値と比べて判定する処理」）。それは、どの関数にも当てはまる。
   * 一覧の全行に同じ文が並ぶだけで、読む人の手がかりは 1 つも増えない。
   * 言うことが無いときは黙る。
   */
  const hasTopic = role.topic && role.topicSettled !== false;
  const hasSubject = role.subject && role.subject.kind !== 'none';
  if (!hasTopic && !hasSubject) return '';
  const title = fnRoleTitle(role);
  if (!title) return '';
  return role.depth === 'sketch' || role.verdict === VERDICT.AMBIGUOUS ||
    role.verdict === VERDICT.NONE
    ? pick(`${title} の可能性`, 'probably ' + title)
    : title;
}

/**
 * 関数の画面のいちばん上に置く見出し。
 * 「何の処理か」→「どれくらい確かか」→「変えているのはどの値か」の順。
 * 読む人がいちばん最初に知りたい順に並べてある。
 */
function roleHeadline(app, role, sheet, region) {
  const wrap = el('div', 'rolebox verdict-' + role.verdict);
  if (role.verdict === VERDICT.NONE) {
    wrap.append(el('div', 'role-title', pick('何の処理かは分かりませんでした', 'Function purpose unknown')));
    if (role.subject?.kind === 'computed') {
      wrap.append(el('div', 'role-lead', pick('考えられる処理　', 'Possible interpretation · ') + fnRoleTitle(role, { icon: false })));
    }
    return wrap;
  }
  wrap.append(el('div', 'role-title', fnRoleTitle(role, { icon: false })));

  const badge = el('div', 'role-verdict');
  badge.append(el('span', 'role-word', verdictText(role.verdict)));
  /*
   * 数字を出すのは、見出しと同じことを言えるときだけ。
   *
   * 「見つかりませんでした」の横に「確からしさ 4%」を出していたころ、
   * これが自動解析の一覧に出ていた「確定」と並んで読まれて、
   * 「確定と言ったのに 4% とはどういうことだ」になっていた。
   * 決着していない見立ての確率は、見出しの裏づけにならないので出さない。
   * （出すのは、下の「なぜそう言えるのか」の中だけ。）
   */
  if (role.probability > 0 && verdictRank(role.verdict) >= verdictRank(VERDICT.AMBIGUOUS)) {
    badge.append(el('span', 'role-pct',
      role.verdict === VERDICT.AMBIGUOUS
        ? pick('いちばん有力なもので ' + probabilityText(role.probability),
          'best candidate at ' + probabilityText(role.probability))
        : pick('この見立ての確からしさ ' + probabilityText(role.probability),
          probabilityText(role.probability) + ' confident')));
  }
  wrap.append(badge);
  wrap.append(el('div', 'role-lead', fnRoleLead(role)));

  const target = fnRoleTargetLine(role);
  if (target) wrap.append(el('div', 'role-target', target));

  const topicLine = fnRoleTopicLine(role);
  if (topicLine) wrap.append(el('div', 'role-topic', topicLine));

  const alt = fnRoleAlternative(role);
  if (alt) wrap.append(el('div', 'role-alt', alt));

  /* 値を書き換えている処理なら、その命令まで 1 タップで降りられるようにする。 */
  if (changesValue(role.action) && role.row != null && region) {
    wrap.append(button(pick('書き換えている命令へ移動', 'Go to the instruction that changes it'),
      'chip', () => {
        if (sheet) sheet.close();
        jumpToRegionRow(app, region, role.row);
      }));
  }
  return wrap;
}

/**
 * 「なぜ、この名前だと言えるのか」。
 * 倍率つきの証拠と、言い切れない理由を、隠さずに並べる。
 */
function roleWhySection(role) {
  const wrap = el('div');
  wrap.append(el('div', 'sec-title', pick('なぜ、この処理だと言えるのか',
    'Why it can be named this')));
  wrap.append(para(pick(
    '下の 1 行ずつが独立した根拠です。右の数字は「その根拠があると、確からしさが' +
    '何倍になるか」です。「検証済」は、実際に命令を読んで確かめたものです。',
    'Each line is an independent piece of evidence; the number is how much it multiplies the odds.')));

  const wl = list();
  let shown = 0;
  for (const e of role.evidence) {
    const text = roleProofText(e);
    if (!text) continue;
    shown++;
    const kind = e.kind === 'verified' ? pick('検証済', 'verified')
      : e.kind === 'fact' ? pick('事実', 'fact') : pick('推測', 'inference');
    wl.append(tapRow(text, {
      right: factorText(e.factor),
      tag: kind,
      tagClass: e.kind === 'inference' ? 'tag-infer' : 'tag-fact',
      sub: e.count > 1 ? pick(e.count + ' 件', e.count + ' items') : null,
    }));
  }
  if (!shown) {
    wl.append(tapRow(pick('根拠になるものが見つかりませんでした。', 'No evidence was found.'),
      { disabled: true }));
  }
  wrap.append(wl);

  if (role.verdict !== VERDICT.CONFIRMED && role.missing.length) {
    const nb = block(pick('言い切れない理由', 'Why this is not confirmed'));
    const ol = el('ul', 'story-steps');
    for (const m of role.missing) {
      const text = roleMissingText(m);
      if (!text) continue;
      const li = el('li');
      li.append(el('i', null, '•'));
      li.append(el('span', null, text));
      ol.append(li);
    }
    nb.append(ol);
    wrap.append(nb);
  }
  return wrap;
}

/** 役割の見出しと、その根拠。関数を出す画面から使い回す。 */
function roleSection(app, role, sheet, region) {
  const wrap = el('div');
  if (!role) return wrap;
  wrap.append(roleHeadline(app, role, sheet, region));
  wrap.append(disclosure(pick('判断の根拠と不明点', 'Evidence and limitations'), { build: (into) => into.append(roleWhySection(role)) }));
  return wrap;
}

/* ────────────────────────────────────────────────────────────
   復元した計算を出す
   ────────────────────────────────────────────────────────────

   ここは「情報を増やして見せる」場所ではない。逆で、1339 命令のうち
   **意味のある 19 行だけ**を残して、あとは全部たたむ場所になる。

   1 行 1 行は式そのもの（`result = result * (x + 100) / 100;`）で、
   その左に開発者が書き残した文言、右にアドレス。押せばその命令へ飛ぶ。
   読む人がやることは、上から順に 19 行を読むことだけ。 */

function comprehensionSection(app, c, sheet, region) {
  if (!c || (!c.steps.length && !c.ret)) return null;
  const wrap = block(pick('この関数が組み立てている計算', 'The calculation this function builds'));

  const head = comprehensionHeadline(c);
  if (head) wrap.append(para(head));

  const symbolFor = (a) => (app.symbols ? app.symbols.nameAt(a) : null);
  /* 置き場の呼び名は、逆コンパイル画面と同じものを使う。
     ここを別々にしていたころ、片方は `&var_88`、もう片方は `sp - 264` と出ていた。 */
  const opts = Object.assign({ symbolFor, maxLen: 200 }, c.naming || {});

  /* 出発点 */
  if (c.seed) {
    const seed = el('div', 'calc-seed');
    seed.append(el('div', 'sub', pick('出発点', 'starts from')));
    seed.append(el('code', 'mono', 'result = ' + renderExpr(c.seed.expr, opts) + ';'));
    wrap.append(seed);
  }

  /* 工程 */
  if (c.steps.length) {
    const ul = list();
    // Fold consecutive duplicates without dropping their jump targets.
    const groups = [];
    for (const step of c.steps) {
      const line = stepText(step, opts);
      const sub = [step.label ? '「' + step.label.text + '」' : null, stepNote(step)].filter(Boolean).join('\n');
      const last = groups[groups.length - 1];
      if (last && last.line === line && last.sub === sub) last.steps.push(step);
      else groups.push({ line, sub, steps: [step] });
    }
    for (const { line, sub, steps } of groups) {
      const jump = (step) => {
        sheet.close();
        jumpToRegionRow(app, region, Number((BigInt(step.address) - BigInt(region.vmAddr)) / 4n));
      };
      if (steps.length === 1) {
        ul.append(tapRow(line, { sub, right: addrHex(steps[0].address), mono: true, onTap: () => jump(steps[0]) }));
      } else {
        const row = el('li', 'repeated-calculation');
        row.append(disclosure(line + ' ×' + steps.length, { build: (into) => {
          const locations = list();
          for (const step of steps) locations.append(tapRow(addrHex(step.address), { mono: true, onTap: () => jump(step) }));
          into.append(locations);
        } }));
        if (sub) row.append(el('span', 'sub', sub));
        ul.append(row);
      }
    }
    wrap.append(ul);
  }

  /* 行き先 */
  const sink = sinkText(c.sink);
  if (sink) wrap.append(para(sink, 'sub'));

  /*
   * 文言との突き合わせ。ここがこのツールの「確定」の中身なので、
   * 何と何が一致したのかを 1 件ずつ出して、読む人が自分で確かめられるようにする。
   */
  if (c.formula && c.formula.distinct >= 2) {
    wrap.append(disclosure(pick(
      '開発者が書いた計算式との一致を見る（' + c.formula.distinct + ' 種類）',
      'Show the agreement with the developer’s own formulas (' + c.formula.distinct + ')'), {
      build: (into) => {
        into.append(para(pick(
          '左が開発者の書き残した文言、右がその数を実際に使っている命令の場所です。' +
          '出どころがまったく違う 2 つが一致しているので、ここがその計算をしていることは' +
          '推測ではありません。',
          'On the left is what the developer wrote; on the right is where that number is actually used.')));
        const ful = list();
        for (const h of c.formula.hits) {
          ful.append(tapRow(h.op + ' ' + h.value.toString(), {
            sub: '「' + h.text + '」',
            right: addrHex(h.address),
            onTap: () => {
              sheet.close();
              const row = Number((BigInt(h.address) - BigInt(region.vmAddr)) / 4n);
              jumpToRegionRow(app, region, row);
            },
          }));
        }
        into.append(ful);
      },
    }));
  }

  /* 戻り値の式（積算値と別に出す） */
  if (c.ret && c.ret.expr) {
    const r = el('div', 'calc-seed');
    r.append(el('div', 'sub', pick('返している値', 'returns')));
    r.append(el('code', 'mono', 'return ' + renderExpr(c.ret.expr, opts) + ';'));
    wrap.append(r);
  }
  return wrap;
}

/* ── 関数レポート（事実 / 推測 / 不明を分けて出す） ─────── */

function functionAnalysisWindow(app, addr) {
  const target = BigInt(addr);
  const architecture = app?.store?.get?.('architecture')
    ?? app?.store?.get?.('capability')?.architecture
    ?? null;
  const fixed = app?.store?.get?.('capability')?.fixedInstructionSize ?? null;
  if (architecture && !supportsArm64SemanticAnalysis(architecture)) return null;
  if (fixed != null && Number(fixed) !== 4) return null;

  const sym = app.symbols;
  const validated = typeof app.validatedFunctionRange === 'function'
    ? app.validatedFunctionRange(target) : null;
  if (validated?.ok && validated.region) {
    const region = validated.region;
    const totalRows = Number(region.size / 4n);
    const start = BigInt(validated.start);
    const end = BigInt(validated.end);
    const startRow = Number((start - region.vmAddr) / 4n);
    const endRow = Math.min(totalRows - 1, Number((end - region.vmAddr) / 4n) - 1);
    if (!(startRow >= 0) || startRow >= totalRows || endRow < startRow) return null;
    return { region, start, end, startRow, endRow, function: validated.function || null };
  }
  // A known function that failed canonical range validation remains failed.
  if (validated?.function) return null;
  const fn = sym?.functionCount ? sym.functionAt(target) : null;
  if (fn) return null;
  const region = typeof app.executableRegionFor === 'function'
    ? app.executableRegionFor(target) : null;
  if (!region) return null;
  const totalRows = Number(region.size / 4n);
  const start = target;
  const startRow = Number((start - region.vmAddr) / 4n);
  if (!(startRow >= 0) || startRow >= totalRows) return null;
  const regionEnd = region.vmAddr + region.size;
  let end = sym?.functionWindowBound?.(start) ?? null;
  if (end != null) end = BigInt(end);
  if (end != null && end > regionEnd) end = regionEnd;
  if (end != null && end <= start) return null;
  const endRow = end != null
    ? Math.min(totalRows - 1, Number((BigInt(end) - BigInt(region.vmAddr)) / 4n) - 1)
    : Math.min(totalRows - 1, startRow + 2048);
  if (endRow < startRow) return null;
  return { region, start, end, startRow, endRow, function: null };
}

export function showFunctionReport(app, addr, goal) {
  const window = functionAnalysisWindow(app, addr);
  if (!window) {
    toast(pick('この場所は関数として読めませんでした。', 'This place could not be read as a function.'));
    return;
  }
  const { region, start, startRow, endRow } = window;
  const architecture = app?.store?.get?.('architecture') ?? app?.store?.get?.('capability')?.architecture ?? null;
  const sym = app.symbols;
  const name = sym.nameAt(start);
  const controller = new AbortController();
  const sheet = new Sheet(pick('この関数について', 'About this function'), { size:'wide', onClose:() => controller.abort('function-report-closed') });
  sheet.root.classList.add('function-report-sheet');
  const body = sheet.body;
  const box = progressBox(body, t('functions.analyzing'));
  const later = el('div');
  body.append(later);

  const isCurrentSlice = capturePanelSliceIndex(app);
  const isReportCurrent = () => !controller.signal.aborted && sheet.root.isConnected !== false && isCurrentSlice();
  analyzeFunctionCached(app.backend, region, startRow, endRow, sym, (p) => { if (isReportCurrent()) box.set({ done:p, all:1 }); }, { architecture, signal: controller.signal })
  .then((res) => {
    box.done();
    if (!isReportCurrent()) return;
    applySemantic(app, region, res);
    let loadingNote = null;
    let currentReport = null;
    let callBlkRef = null;
    let nextStepsBlkRef = null;
    const getReport = () => currentReport;
    const renderInitial = () => {
      if (!isReportCurrent()) return;
      const report = buildFunctionReport({
        model:res.model, region, symbols:sym, program:null, goal, name,
        fields:app.fields, owner:app.ownerOf(start),
      });
      report.role = roleFromReport(report, { apis:res.model.facts.apis });
      currentReport = report;
      later.replaceChildren();
      const refs = renderFunctionReport(app, sheet, later, getReport, res, region, goal, controller.signal);
      callBlkRef = refs.callBlk;
      nextStepsBlkRef = refs.nextStepsBlk;
      loadingNote = para(pick(
        '呼び出し関係は別に取得中です。ここまでの内容はこの関数自身の命令から得た結果です。',
        'Call relationships are loading separately; the report shown now comes from this function itself.'), 'sub');
      later.prepend(loadingNote);
    };
    // First useful paint is function-local and cannot be failed by global graph work.
    renderInitial();
    Promise.resolve().then(() => {
      if (!isReportCurrent()) return null;
      return app.ensureProgram();
    }).then((program) => {
      if (!program || !isReportCurrent()) return;
      if (loadingNote && loadingNote.parentNode) loadingNote.remove();
      const updated = buildFunctionReport({
        model:res.model, region, symbols:sym, program, goal, name,
        fields:app.fields, owner:app.ownerOf(start),
      });
      updated.role = currentReport?.role ?? roleFromReport(updated, { apis:res.model.facts.apis });
      currentReport = updated;
      const nextCallBlk = buildCallRelationshipsBlock(app, sheet, updated, goal);
      if (callBlkRef && callBlkRef.parentNode) {
        callBlkRef.replaceWith(nextCallBlk);
        callBlkRef = nextCallBlk;
      }
      const nextSteps = buildNextStepsBlock(updated);
      if (nextStepsBlkRef && nextStepsBlkRef.parentNode) {
        nextStepsBlkRef.replaceWith(nextSteps);
        nextStepsBlkRef = nextSteps;
      }
    }).catch(() => { /* relationship enrichment is optional */ })
      .finally(() => { if (loadingNote && loadingNote.parentNode) loadingNote.remove(); });
  }).catch((err) => {
    box.done();
    if (controller.signal.aborted || err?.name === 'AbortError') return;
    if (sheet.root.isConnected) {
      beginnerFailure(later, err, {
        actionLabel: pick('逆アセンブリを見る', 'Show disassembly'),
        onAction: () => { sheet.close(); app.goToAddress(start, { announce: true }); },
      });
    }
  });
}

function renderFunctionReport(app, sheet, body, reportOrGetter, res, region, goal, signal = null) {
  const getReport = typeof reportOrGetter === 'function' ? reportOrGetter : () => reportOrGetter;
  const report = getReport();
  const id = report.identity;

  const head = el('div', 'fn-head');
  head.append(el('div', 'fn-name', prettyName(id.name) || fnLabel(app, id.startAddr)));
  head.append(el('div', 'fn-range mono', addrHex(id.startAddr) + ' – ' + addrHex(id.endAddr)));
  body.append(head);

  /*
   * 説明は 3 段。既定で見えるのは 1 段目と 2 段目だけにする。
   *
   *   1. ひとこと      … 「BattleManager の hp を 10 減らす処理です」
   *   2. どういうこと  … 受け取る値 / 変えるもの / 返すもの / 呼ばれ方（4 行まで）
   *   3. 詳しく        … 事実・推測・分からないこと（畳んでおく）
   *
   * 説明は具体的すぎると、かえって「で、何がしたい処理なの？」が消えてしまう。
   * だから詳細は、降りたい人だけが降りられる場所に置く。
   */
  if (report.owner) {
    body.append(el('div', 'owner-line', pick(
      report.owner.className + ' のメソッド', 'a method of ' + report.owner.className)));
  }
  /*
   * 0 段目 — この関数の名前。`sub_100A3C0` のままでは何も分からないので、
   * アプリの言葉で名指しし直す。命令の説明より先に、ここを読んでもらう。
   */
  if (report.role) body.append(roleSection(app, report.role, sheet, region));
  /*
   * 1 段目 — 復元した計算そのもの。
   *
   * 大きな関数について、これまでいちばん多かった不満は
   * 「数え上げは読んだが、結局この関数が何を計算しているのか分からない」だった。
   * 命令をまたいで式に戻したものは、数え上げとはまるで別の情報量を持つので、
   * 事実・推測より **先に** 出す。
   */
  /* 1 段目 — まずは C やアセンブリを知らなくても読める 1 文要約と箇条書き */
  if (report.role?.verdict !== VERDICT.NONE) body.append(el('div', 'lead', oneLiner(report, prettyName(id.name))));
  const what = whatItDoes(report);
  if (what.length) {
    const ul0 = el('ul', 'story-steps');
    for (const line of what) {
      const li = el('li');
      li.append(el('i', null, '・'));
      li.append(el('span', null, line));
      ul0.append(li);
    }
    body.append(ul0);
  }
  /* 2 段目 — 復元した計算式（必要な人向けの詳細） */
  if (report.comprehension) {
    const cs = comprehensionSection(app, report.comprehension, sheet, region);
    if (cs) body.append(cs);
  }

  body.append(geminiAnalysisSection(getReport, res, signal));

  /* 3. 詳しく — 事実 / 推測 / 分からないこと。既定では畳んでおく。 */
  body.append(disclosure(pick('詳しく見る（事実・推測・分からないこと）',
    'Show the detail (facts, inferences, unknowns)'), {
    build: (into) => {
      const latestReport = getReport();
      into.append(storySection(app, res.model, id.name, sheet));

      const factBlk = block(pick('確かなこと（バイナリから直接読めたこと）',
        'Facts — read directly from the binary'));
      const ful = list();
      let shown = 0;
      for (const f of latestReport.facts) {
        const text = factText(f);
        if (!text) continue;
        shown++;
        ful.append(tapRow(text, {
          tag: certaintyWord('fact'), tagClass: 'tag-fact',
          sub: f.row >= 0 ? addrHex(region.vmAddr + BigInt(f.row) * 4n) : null,
          disabled: f.row < 0,
          onTap: f.row >= 0 ? () => {
          sheet.close();
          app.goToAddress(region.vmAddr + BigInt(f.row) * 4n, { announce: true });
        } : null,
        }));
      }
      if (!shown) {
        ful.append(tapRow(pick('数えられる事実がありませんでした。', 'Nothing countable was found.'),
          { disabled: true }));
      }
      factBlk.append(ful);
      into.append(factBlk);

      const infBlk = block(pick('ここから推測できること', 'What can be inferred from that'));
      const iul = list();
      let inferred = 0;
      for (const i of latestReport.inferences) {
        const text = inferenceText(i);
        if (!text) continue;
        inferred++;
        iul.append(tapRow(text, {
          tag: certaintyWord('inference'), tagClass: 'tag-infer',
          right: Math.round(i.confidence * 100) + '%',
          sub: pick('根拠 ' + i.evidence.length + ' 件', i.evidence.length + ' pieces of evidence'),
          onTap: () => showEvidence(app, text, i),
        }));
      }
      if (!inferred) {
        iul.append(tapRow(pick('推測できることはありませんでした（手がかり不足）。',
          'Nothing could be inferred — not enough clues.'), { disabled: true }));
      }
      infBlk.append(iul);
      into.append(infBlk);

      const unkBlk = block(pick('このツールでは分からないこと', 'What this tool cannot tell you'));
      const uul = list();
      for (const u of latestReport.unknowns) {
        const text = unknownText(u);
        if (text) {
          uul.append(tapRow(text, {
            tag: certaintyWord('unknown'), tagClass: 'tag-unknown', disabled: true,
          }));
        }
      }
      unkBlk.append(uul);
      into.append(unkBlk);
    },
  }));

  /* 5. 変更候補 — このツールの目的地のひとつ */
  if (report.editTargets.length) {
    const eb = block(pick('値を書き換えている場所（変更候補）', 'Where a value is changed'));
    eb.append(para(pick(
      'ここで値を読んで、計算して、同じ場所へ書き戻しています。' +
      '「その値を増やしたい」なら、まずここを見てください。',
      'Here a value is read, changed and written back — the first place to look if you want to change it.')));
    const eul = list();
    for (const e of report.editTargets) {
      const lines = updateLines(e);
      const primaryTitle = lines[0] || pick('値の書き換え箇所', 'Value write location');
      const subParts = lines.slice(1);
      subParts.push(addrHex(e.address));
      eul.append(tapRow(primaryTitle, {
        sub: subParts.join('\n'),
        tag: certaintyWord(e.level === 'confirmed' ? 'fact' : 'inference'),
        tagClass: e.level === 'confirmed' ? 'tag-fact' : 'tag-infer',
        onTap: () => { sheet.close(); showValueFlow(app, res.model, e.row, region); },
      }));
    }
    eb.append(eul);
    eb.append(noteBox(pick(
      'ただし、この解析だけでは「ここを変えれば狙った値が変わる」ことまでは保証できません。' +
      'その場所が実行時に何を表しているかは、動かして確かめる必要があります。',
      'This analysis cannot prove that changing this will change what you want. Only running the app can confirm that.')));
    body.append(eb);
  }

  /* 6. 呼び出し関係 */
  const callBlk = buildCallRelationshipsBlock(app, sheet, report, goal);
  body.append(callBlk);

  /* 7. 処理の流れ（制御フロー） */
  body.append(disclosure(pick('処理の流れを見る（条件分岐とループ）', 'Show the flow (branches and loops)'), {
    build: (into) => into.append(cfgSection(app, report, region, sheet)),
  }));

  /* 8. 処理のまとまり → ARM64（従来の道筋をそのまま残す） */
  body.append(disclosure(pick('処理のまとまりを見る', 'Show the steps'), {
    build: (into) => into.append(blockListSection(app, res.model, sheet, region)),
  }));
  body.append(disclosure(pick('ARM64 を見る（命令と数字）', 'Show the ARM64 details'), {
    build: (into) => into.append(rawSection(app, sheet, res, id.name, region)),
  }));

  /* 9. 次に何をすればいいか */
  const nextStepsBlk = buildNextStepsBlock(report);
  body.append(nextStepsBlk);

  /* 10. どこからでも降りられるようにする */
  const views = nextViewsRow(app, id.startAddr, { sheet, goal, exclude: ['report'], primary: 'pseudocode' });
  if (views) body.append(views);

  const actions = el('div', 'detail-actions');
  actions.append(button(pick('アドレスの対応を見る', 'Show address mapping'), 'chip', () => {
    showAddressInfo(app, id.startAddr);
  }));
  actions.append(button(pick('16 進で見る', 'Show the raw bytes'), 'chip', () => {
    sheet.close();
    app.goToAddress(id.startAddr, { announce: true });
    app.setMode('hex');
  }));
  actions.append(button(pick('レポートをコピー', 'Copy report'), 'chip', () => {
    copyText(body.innerText, pick('関数レポート', 'function report'));
  }));
  body.append(actions);
  return { callBlk, nextStepsBlk };
}

function buildNextStepsBlock(report) {
  const nb = block(pick('次に確認すること', 'What to check next'));
  const nl = el('ul', 'story-steps');
  report.nextSteps.forEach((s, i) => {
    const text = nextStepText(s);
    if (!text) return;
    const li = el('li');
    li.append(el('i', null, String(i + 1) + '.'));
    li.append(el('span', null, text));
    nl.append(li);
  });
  nb.append(nl);
  return nb;
}

function buildCallRelationshipsBlock(app, sheet, report, goal) {
  const id = report.identity;
  const callBlk = block(pick('呼び出し関係', 'Call relationships'));
  const cul = list();
  cul.append(groupRow(pick('この関数を呼んでいる（' + report.callers.length + '）',
    'Callers (' + report.callers.length + ')')));
  if (!report.callers.length) {
    cul.append(tapRow(pick('見つかりませんでした。実行時に呼ばれる形かもしれません。',
      'None found — it may only be reached at run time.'), { disabled: true }));
  }
  for (const c of report.callers.slice(0, 12)) {
    const cRole = c.addr != null ? roleTagline(app, c.addr) : '';
    cul.append(tapRow(c.name || (c.addr != null ? 'sub_' + c.addr.toString(16).toUpperCase() : addrHex(c.site)), {
      sub: (cRole ? cRole + '\n' : '') + addrHex(c.site) + pick(' から呼び出し', ' calls here'),
      right: c.count > 1 ? '× ' + c.count : '',
      onTap: () => { sheet.close(); showFunctionReport(app, c.addr != null ? c.addr : c.site, goal); },
    }));
  }
  cul.append(groupRow(pick('この関数が呼んでいる（' + report.callees.length + '）',
    'Callees (' + report.callees.length + ')')));
  if (!report.callees.length) {
    cul.append(tapRow(pick('ほかの処理は呼んでいません。', 'It calls nothing else.'), { disabled: true }));
  }
  for (const c of report.callees.slice(0, 12)) {
    const eRole = roleTagline(app, c.addr);
    cul.append(tapRow(c.name || 'sub_' + c.addr.toString(16).toUpperCase(), {
      sub: (eRole ? eRole + '\n' : '') + addrHex(c.addr),
      right: c.count > 1 ? '× ' + c.count : '',
      onTap: () => { sheet.close(); showFunctionReport(app, c.addr, goal); },
    }));
  }
  callBlk.append(cul);
  callBlk.append(para(pick(
    '※ 各行の 1 行目は「その関数が何の処理か」です。「たぶん」と書いてあるものは、' +
    '索引だけで見た下見です。その関数を開くと、命令まで降りて言い直します。',
    'The first line of each row says what that function is for. Lines marked “probably” are index-only previews.'), 'sub'));
  callBlk.append(button(pick('呼び出しの流れを図で見る', 'Show the call graph'), 'chip', () => {
    sheet.close();
    showCallGraph(app, id.startAddr);
  }));
  return callBlk;
}

/** GeminiのMarkdownを、HTML文字列を使わず安全なDOMとして組み立てる。 */
function appendGeminiInline(parent, text) {
  const src = String(text || '');
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let last = 0;
  for (const match of src.matchAll(re)) {
    if (match.index > last) parent.append(document.createTextNode(src.slice(last, match.index)));
    const token = match[0];
    if (token.startsWith('`')) {
      parent.append(el('code', 'mono', token.slice(1, -1)));
    } else if (token.startsWith('**')) {
      parent.append(el('strong', null, token.slice(2, -2)));
    } else {
      parent.append(el('em', null, token.slice(1, -1)));
    }
    last = match.index + token.length;
  }
  if (last < src.length) parent.append(document.createTextNode(src.slice(last)));
}

function renderGeminiMarkdown(target, source) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  target.replaceChildren();
  let listNode = null;
  let listKind = '';
  let paragraph = [];
  let inCode = false;
  let codeLines = [];

  const closeList = () => { listNode = null; listKind = ''; };
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = el('p');
    paragraph.forEach((line, i) => {
      if (i) p.append(document.createElement('br'));
      appendGeminiInline(p, line);
    });
    target.append(p);
    paragraph = [];
  };
  const flushCode = () => {
    const pre = el('pre', 'gemini-code');
    const code = el('code', 'mono');
    code.textContent = codeLines.join('\n');
    pre.append(code);
    target.append(pre);
    codeLines = [];
    inCode = false;
  };
  const appendListItem = (kind, value) => {
    flushParagraph();
    if (!listNode || listKind !== kind) {
      listNode = document.createElement(kind);
      listNode.className = 'gemini-list';
      target.append(listNode);
      listKind = kind;
    }
    const li = document.createElement('li');
    appendGeminiInline(li, value);
    listNode.append(li);
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^```/.test(trimmed)) {
      flushParagraph();
      closeList();
      if (inCode) flushCode();
      else inCode = true;
      continue;
    }
    if (inCode) { codeLines.push(raw); continue; }
    if (!trimmed) { flushParagraph(); closeList(); continue; }

    const heading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushParagraph(); closeList();
      const h = document.createElement('h' + heading[1].length);
      appendGeminiInline(h, heading[2]);
      target.append(h);
      continue;
    }
    if (/^([-*_])(?:\s*\1){2,}$/.test(trimmed)) {
      flushParagraph(); closeList();
      target.append(document.createElement('hr'));
      continue;
    }
    const unordered = trimmed.match(/^[-+*]\s+(.+)$/);
    if (unordered) { appendListItem('ul', unordered[1]); continue; }
    const ordered = trimmed.match(/^\d+[.)]\s+(.+)$/);
    if (ordered) { appendListItem('ol', ordered[1]); continue; }
    const quote = trimmed.match(/^>\s?(.*)$/);
    if (quote) {
      flushParagraph(); closeList();
      const q = document.createElement('blockquote');
      appendGeminiInline(q, quote[1]);
      target.append(q);
      continue;
    }
    closeList();
    paragraph.push(trimmed);
  }
  flushParagraph();
  closeList();
  if (inCode) flushCode();
}

let geminiQuestionSeq = 0;

/** Geminiへ送るのは、この関数に関係する上限付きの根拠だけにする。 */
function geminiAnalysisSection(reportOrGetter, res, parentSignal = null) {
  const getReport = typeof reportOrGetter === 'function' ? reportOrGetter : () => reportOrGetter;
  const initialReport = getReport();
  const section = block(pick('AI にこの関数を聞く', 'Ask AI about this function'));
  section.classList.add('gemini-analysis');
  section.append(para(pick(
    'この関数の命令・参照・呼び出し関係のみを送信し、根拠付きの説明を生成します（バイナリ本体は送信しません）。AI の回答は誤りを含む場合があるため、重要な判断の前に根拠と命令を確認してください。',
    'Only this function’s instructions, references, and call relationships are sent. The full file is not uploaded.'), 'sub'));

  const label = el('label', 'gemini-question-label', pick('質問', 'Question'));
  const question = document.createElement('textarea');
  question.className = 'gemini-question';
  question.rows = 3;
  question.maxLength = 6000;
  question.placeholder = pick(
    '例: この関数の役割と、値が書き込まれる経路を根拠付きで説明してください。',
    'Example: Explain this function’s role and the evidence for how a value is written.');
  question.value = pick(
    'この関数の役割と、値が書き込まれる経路を、根拠となる ARM64 命令とともに説明してください。',
    'Explain this function’s role and the path by which it writes values, citing the relevant ARM64 instructions.');
  label.htmlFor = 'gemini-question-' + String(initialReport.identity.startAddr) + '-' + (++geminiQuestionSeq);
  question.id = label.htmlFor;
  section.append(label, question);

  const controls = el('div', 'gemini-controls');
  const thinkingLabel = el('label', 'gemini-thinking-label', pick('推論の深さ', 'Thinking level'));
  const thinking = document.createElement('select');
  thinking.className = 'gemini-thinking';
  thinking.setAttribute('aria-label', pick('推論の深さ', 'Thinking level'));
  for (const level of ['minimal', 'low', 'medium', 'high']) {
    const option = document.createElement('option');
    option.value = level;
    option.textContent = level;
    option.selected = level === 'high';
    thinking.append(option);
  }
  thinkingLabel.append(thinking);
  const send = button(pick('解析する', 'Analyze'), 'chip strong');
  const cancel = button(pick('キャンセル', 'Cancel'), 'chip');
  const copy = button(pick('回答をコピー', 'Copy answer'), 'chip', () => {
    if (markdownText) copyText(markdownText, pick('AI の回答', 'Gemini answer'));
  });
  cancel.disabled = true;
  copy.disabled = true;
  controls.append(thinkingLabel, send, cancel, copy);
  section.append(controls);

  const status = el('p', 'gemini-status sub', '');
  status.setAttribute('aria-live', 'polite');
  const output = el('div', 'gemini-output');
  output.hidden = true;
  output.setAttribute('aria-live', 'polite');
  output.setAttribute('role', 'document');
  section.append(status, output);

  const MAX_GEMINI_MARKDOWN_CHARS = 512 * 1024;
  const GEMINI_RENDER_THROTTLE_MS = 64;
  let controller = null;
  let markdownText = '';
  let renderFrame = 0;
  let lastRenderAt = 0;
  const renderOutput = () => {
    renderFrame = 0;
    lastRenderAt = Date.now();
    const follow = output.scrollHeight - output.scrollTop - output.clientHeight < 72;
    renderGeminiMarkdown(output, markdownText);
    if (follow) output.scrollTop = output.scrollHeight;
  };
  const scheduleRender = () => {
    if (renderFrame) return;
    if (Date.now() - lastRenderAt < GEMINI_RENDER_THROTTLE_MS) {
      renderFrame = requestAnimationFrame(() => {
        if (Date.now() - lastRenderAt < GEMINI_RENDER_THROTTLE_MS) {
          renderFrame = requestAnimationFrame(renderOutput);
        } else {
          renderOutput();
        }
      });
      return;
    }
    renderFrame = requestAnimationFrame(renderOutput);
  };
  const flushRender = () => {
    if (renderFrame) cancelAnimationFrame(renderFrame);
    renderFrame = 0;
    renderOutput();
  };
  const setRunning = (running) => {
    send.disabled = running;
    cancel.disabled = !running;
    thinking.disabled = running;
    question.disabled = running;
  };

  send.addEventListener('click', async () => {
    const text = question.value.trim();
    if (!text) {
      status.textContent = pick('質問を入力してください。', 'Enter a question first.');
      question.focus();
      return;
    }
    let payload;
    try {
      payload = buildGeminiPayload(getReport(), res.model, text, thinking.value);
    } catch (err) {
      console.error('[hex] could not prepare Gemini context', err);
      status.textContent = pick('解析対象を準備できませんでした。逆コンパイル結果は引き続き確認できます。',
        'Could not prepare the analysis context. The decompiled result is still available.');
      return;
    }

    controller = new AbortController();
    markdownText = '';
    if (renderFrame) cancelAnimationFrame(renderFrame);
    renderFrame = 0;
    output.hidden = false;
    output.replaceChildren();
    copy.disabled = true;
    status.textContent = pick('解析中です… 回答を受信し次第、ここに表示します。', 'Analyzing… the response will appear here as it arrives.');
    setRunning(true);
    try {
      await streamGemini(payload, {
        onText: (chunk) => {
          if (markdownText.length < MAX_GEMINI_MARKDOWN_CHARS) {
            markdownText += String(chunk).slice(0, MAX_GEMINI_MARKDOWN_CHARS - markdownText.length);
          }
          copy.disabled = !markdownText;
          scheduleRender();
        },
      }, controller.signal);
      flushRender();
      if (controller && !controller.signal.aborted) {
        status.textContent = markdownText
          ? pick('解析が完了しました。', 'Analysis complete.')
          : pick('回答本文を受信できませんでした。もう一度お試しください。', 'No response text was received. Please try again.');
      }
    } catch (err) {
      if (markdownText) flushRender();
      if (err && err.name === 'AbortError') {
        status.textContent = pick('解析をキャンセルしました。', 'Analysis cancelled.');
      } else {
        console.error('[hex] Gemini request failed', err);
        status.textContent = pick(
          'AI 解析を完了できませんでした。設定を確認するか、下のローカル解析結果を利用してください。',
          'AI analysis could not be completed. Check settings or use the local analysis below.');
      }
    } finally {
      controller = null;
      setRunning(false);
    }
  });

  cancel.addEventListener('click', () => {
    if (controller) controller.abort();
  });
  if (parentSignal) {
    const onParentAbort = () => {
      if (renderFrame) { cancelAnimationFrame(renderFrame); renderFrame = 0; }
      if (controller) controller.abort();
    };
    if (parentSignal.aborted) onParentAbort();
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  return section;
}

/** 推測 1 つぶんの根拠を並べる。 */
function showEvidence(app, title, inf) {
  const sheet = new Sheet(pick('この推測の根拠', 'Evidence for this'));
  sheet.body.append(para(title));
  sheet.body.append(el('span', 'conf lv-' + levelOf(inf.confidence), confidenceText(inf.confidence)));
  const ul = list();
  for (const e of inf.evidence) {
    const text = evidenceText(e) || factText({ code: e.code, detail: e.detail });
    ul.append(tapRow(text || e.code, { disabled: true, tag: certaintyWord('fact'), tagClass: 'tag-fact' }));
  }
  sheet.body.append(ul);
  sheet.body.append(para(pick(
    '根拠はすべてバイナリから読み取った事実です。そこから先の解釈は、この確度つきで示しています。',
    'Every item above is a fact read from the binary; the interpretation carries the confidence shown.'), 'sub'));
  void app;
}

/** 制御フローを、初心者に読める形の道順で出す。 */
function cfgSection(app, report, region, sheet) {
  const wrap = el('div');
  const cfg = report.cfg;
  if (!cfg || !cfg.nodes.length) {
    wrap.append(para(pick('処理の流れを取り出せませんでした。', 'The flow could not be extracted.')));
    return wrap;
  }
  const shapes = cfg.shapes || [];
  if (shapes.length) {
    const sul = list();
    sul.append(groupRow(pick('この関数の形', 'The shape of this routine')));
    const seen = new Set();
    for (const s of shapes) {
      const text = shapeText(s);
      if (!text || seen.has(text + s.at)) continue;
      seen.add(text + s.at);
      const node = cfg.nodes[s.at != null ? s.at : s.header];
      sul.append(tapRow(text, {
        sub: node ? addrHex(region.vmAddr + BigInt(node.startRow) * 4n) : null,
        onTap: node ? () => {
          sheet.close();
          jumpToRegionRow(app, region, node.startRow, { select: false });
        } : null,
      }));
    }
    wrap.append(sul);
  } else {
    wrap.append(para(pick('分岐のない、上から下へ直列に実行される関数です。',
      'A straight-line routine: no branches at all.')));
  }

  const lines = [];
  for (const o of outline(cfg)) {
    const indent = '  '.repeat(o.depth);
    const addr = addrHex(region.vmAddr + BigInt(o.startRow) * 4n);
    const label = o.role ? roleLabel(o.role) : pick('処理', 'block');
    const mark = o.marker === 'loop-start' ? pick('↻ 繰り返しの入口', '↻ loop starts')
      : o.marker === 'loop-end' ? pick('↺ ここで戻る', '↺ jumps back')
        : o.marker === 'if' || o.marker === 'if-else' ? pick('◆ 条件で分かれる', '◆ branches')
          : o.marker === 'early-return' ? pick('⤴ 条件によっては、ここで帰る', '⤴ may return here')
            : o.marker === 'exit' ? pick('■ 終わり', '■ end')
              : o.marker === 'join' ? pick('▼ 合流', '▼ join') : '';
    lines.push(indent + addr + '  ' + label + (mark ? '   ' + mark : ''));
    if (lines.length >= 60) { lines.push('  …'); break; }
  }
  wrap.append(codeBlock(lines));
  wrap.append(para(pick(
    '上から順に流れます。字下げは分岐やループの中に入ったことを表しています。',
    'Read top to bottom; indentation means you are inside a branch or a loop.'), 'sub'));
  return wrap;
}

/* ── 呼び出しグラフ（上へも下へも辿れる） ───────────────── */

export function showCallGraph(app, addr) {
  const isCurrentSlice = capturePanelSliceIndex(app);
  let graphWrap = null;
  const sheet = new Sheet(pick('呼び出しの流れ', 'Call graph'), {
    size: 'wide',
    onClose: () => {
      graphWrap?.dispose?.();
      graphWrap = null;
    },
  });
  const isCurrent = () => sheet.root.isConnected !== false && isCurrentSlice();
  const body = sheet.body;
  const box = progressBox(body, pick('呼び出し関係を調べています…', 'Mapping calls…'));

  app.ensureProgram((p) => { if (isCurrent()) box.set(p); }).then((program) => {
    box.done();
    if (!isCurrent()) return;
    if (!program) {
      body.append(para(pick('呼び出し関係を取り出せませんでした。', 'No call relationships could be extracted.')));
      return;
    }

    const { nodes, edges } = callGraph(program, app.symbols, addr, {
      depth: 2,
      limit: 6,
      label: (a) => fnLabel(app, a),
      onNode: (a) => { sheet.close(); showFunctionReport(app, a); },
    });
    const head = el('div', 'graph-head');
    head.append(el('span', null, pick(
      '上が呼び出し元、中央がこの関数、下が呼び出し先です。ノードを押すと詳細を開けます。',
      'Callers are above, this routine is in the middle, and callees are below. Select a box for details.')));
    head.append(button(pick('広げて見る', 'Expand'), 'chip', () => {
      sheet.close(); showCallGraphPanel(app, addr);
    }));
    body.append(el('div', 'sec-title', pick('この処理のつながり', 'Relationship map')), head);

    if (!edges.length) {
      body.append(para(pick('静的に確認できる呼び出しは見つかりませんでした。',
        'No statically resolvable calls were found.'), 'hint'));
    } else {
      graphWrap = renderGraph(nodes, edges, {});
      body.append(graphWrap, graphLegend('call'));
    }

    body.append(para(pick(
      'この図は bl 命令（直接呼び出し）の遷移先を集計した事実に基づくものです。実行時に飛び先が決まる間接呼び出し（メソッド呼び出しなど）は含まれません。',
      'This graph is built from real call instructions. Calls resolved at run time do not appear here.'), 'sub'));
  }).catch((err) => {
    box.done();
    if (!isCurrent() || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return;
    body.append(para(pick('呼び出し関係を調べられませんでした。', 'The call graph could not be built.')));
  });
}

function treeRow(app, addr, depth, arrow, onTap) {
  const row = tapRow('　'.repeat(depth) + arrow + ' ' + fnLabel(app, addr), {
    sub: addrHex(addr),
    onTap,
  });
  return row;
}

/* ── 値の流れ（この値は次にどこで使われるか） ───────────── */

export function showValueFlow(app, model, row, region) {
  const insn = (model.instructions || []).find((i) => i.row === row);
  if (!insn) {
    const sheet = new Sheet(pick('値の流れ', 'Value flow'));
    beginnerEmpty(sheet.body, pick('値の流れを復元できませんでした', 'The value flow could not be reconstructed'), pick(
      'この関数では十分な解析結果がありません。推測で流れを作ることはしていません。',
      'There is not enough analysis data in this routine. No flow has been guessed.'));
    return;
  }
  const sheet = new Sheet(pick('値の流れ', 'Value flow'));
  const body = sheet.body;
  const addrOf = (r) => region.vmAddr + BigInt(r) * 4n;

  let update = null;
  try {
    const updates = findValueUpdates(model);
    update = updates.find((u) => u.store.row === row || (u.from && u.from.row === row) ||
      (u.steps || []).some((s) => s.row === row)) || null;
  } catch (err) {
    console.error('[hex] value flow failed', err);
  }
  if (update) {
    body.append(para(pick(
      '確認できた命令だけを、上から下へ並べています。',
      'Only confirmed instructions are shown, from top to bottom.')));
    body.append(valueFlowView(update));
  }

  const reg = insn.writes && insn.writes.length ? insn.writes[0] : regKeyOf(insn.ops[0]);
  if (!reg) {
    if (!update) beginnerEmpty(body, pick('この先の流れは分かりませんでした', 'The later flow is unknown'), pick(
      'この命令が作る値を特定できなかったため、ここで追跡を止めました。',
      'The value produced by this instruction could not be identified, so tracking stops here.'));
    return;
  }
  const uses = traceForward(model, row, reg, 24);
  if (!update && !uses.length) {
    beginnerEmpty(body, pick('この先の流れは分かりませんでした', 'The later flow is unknown'), pick(
      'この先で使われている場所を確認できませんでした。別の経路を推測して補うことはしていません。',
      'No later use could be confirmed. Other paths have not been guessed.'));
  }
  const technical = disclosure(pick('専門家向け（命令とアドレス）', 'Expert details (instructions and addresses)'), {
    build: (into) => {
      into.append(codeBlock([addrHex(insn.address) + '  ' + insn.mnemonic +
        (insn.operands ? ' ' + insn.operands : '')]));
      const ul = list();
      if (!uses.length) ul.append(tapRow(pick('この先の使用箇所なし', 'No later use found'), { disabled: true }));
      for (const u of uses) {
        ul.append(tapRow(useText(u), {
          sub: addrHex(addrOf(u.row)),
          onTap: () => {
            sheet.close();
            jumpToRegionRow(app, region, u.row);
          },
        }));
      }
      into.append(ul);
    },
  });
  body.append(technical);
  const next = block(pick('次に見るなら', 'What to look at next'));
  next.append(para(pick(
    '書き戻し先を選び、その命令を含む処理全体と、呼び出している場所を確認してください。',
    'Open the write-back location, then inspect its routine and callers.')));
  body.append(next);
  body.append(para(pick(
    '追跡は、その値が別の値で上書きされたところか、別の場所から飛んでくる合流点で終わります。' +
    'そこから先は前提が保てないため、推測で続けません。',
    'Tracking stops when the value is overwritten, or at a point that can be reached from elsewhere.'), 'sub'));
}

/* ── アドレスの対応（初心者がいちばん混乱するところ） ───── */

export function showAddressInfo(app, addr) {
  const sheet = new Sheet(pick('このアドレスについて', 'About this address'));
  const body = sheet.body;
  const regions = app.store.get('regions') || [];
  const info = app.store.get('fileInfo');
  const hit = regionContainingAddress(regions, addr);

  body.append(bigValue(addrHex(addr), () => copyText(addrHex(addr), t('toast.copyAddress'))));
  const ul = list();
  ul.append(kvRow(pick('メモリ上のアドレス（仮想メモリアドレス）', 'VM address'), addrHex(addr),
    pick('アプリが動いているときに、この処理が置かれる場所', 'where this sits while the app runs')));
  const hasFileBacking = Boolean(hit && !hit.zerofill && hit.fileOffset != null);
  if (hit) {
    if (hasFileBacking) {
      const off = hit.fileOffset + (addr - hit.vmAddr);
      ul.append(kvRow(pick('ファイル内の位置（ファイルオフセット）', 'File offset'), addrHex(off),
        pick('このファイルの先頭から数えた位置', 'counted from the start of this file')));
    } else {
      ul.append(kvRow(pick('ファイル内の位置（ファイルオフセット）', 'File offset'),
        pick('ファイル内に実体なし（ゼロ初期化）', 'Not stored in file (zero-filled)'),
        pick('実行時にゼロで初期化される領域です', 'Zero-filled in memory at load time')));
    }
    ul.append(kvRow(pick('区画（section）', 'Section'), hit.name));
    ul.append(kvRow(pick('区画の先頭からの差', 'Offset inside the section'),
      addrHex(addr - hit.vmAddr)));
    ul.append(kvRow(pick('区画の範囲', 'Section range'),
      addrHex(hit.vmAddr) + ' – ' + addrHex(hit.vmAddr + hit.size)));
  } else {
    ul.append(kvRow(pick('区画（section）', 'Section'),
      pick('このファイルの中には見つかりませんでした', 'not found in this file')));
  }
  if (info) ul.append(kvRow(pick('ファイルの大きさ', 'File size'), sizeText(info.size)));
  body.append(ul);

  body.append(para(pick(
    'iOS では、アプリを起動するたびに全体が同じ幅だけずらして置かれます（ASLR）。' +
    'そのため実機で見えるアドレスは、ここに出ている値に「ずれ幅」を足したものになります。' +
    'ファイルの中の位置は、いつでも変わりません。',
    'On iOS the whole image is shifted by a random amount at launch (ASLR), so addresses seen on a device are these values plus that slide. File offsets never change.')));

  const actions = el('div', 'detail-actions');
  actions.append(button(pick('この場所へ移動', 'Go there'), 'chip', () => {
    sheet.close();
    app.goToAddress(addr, { announce: true });
  }));
  if (hasFileBacking) {
    actions.append(button(pick('16 進で見る', 'Show the bytes'), 'chip', () => {
      sheet.close();
      app.goToFileOffset(hit.fileOffset + (addr - hit.vmAddr));
    }));
  }
  body.append(actions);
}

/* ── ヘルプ ──────────────────────────────────────────────── */

export function showHelp(app) {
  const sheet = new Sheet(t('help.title'));
  const ul = list();

  ul.append(tapRow(t('help.learn'), {
    sub: t('help.learnSub'),
    onTap: () => { sheet.close(); showLearn(app); },
  }));
  ul.append(tapRow(t('help.glossary'), {
    sub: t('help.glossarySub'),
    onTap: () => { sheet.close(); showGlossary(app); },
  }));
  ul.append(tapRow(t('help.sample'), {
    sub: t('help.sampleSub'),
    onTap: () => { sheet.close(); app.openSample(); },
  }));
  ul.append(tapRow(t('help.tour'), {
    onTap: () => { sheet.close(); showWelcome(app, true); },
  }));
  sheet.body.append(ul);

  const faq = el('div', 'doc');
  faq.append(heading(t('help.faq')));
  for (const [q, a] of FAQ) {
    faq.append(el('div', 'faq-q', pick(q[0], q[1])));
    faq.append(para(pick(a[0], a[1])));
  }
  sheet.body.append(faq);
}

const FAQ = [
  [['命令欄が「…」のまま表示されません', 'Rows show “…”'],
   ['該当範囲を読み込み中です。少し待つか、スクロールし直してください。',
    'That chunk is still loading. Wait a moment or scroll again.']],
  [['「.byte」のみ並んでいます', 'Everything shows “.byte”'],
   ['命令ではなくデータ領域（文字列・定数・ジャンプテーブル等）です。ファイル全体が「.byte」の場合は、App Store 等で暗号化されているか、ARM64 以外のバイナリの可能性があります。',
    'That area is data, not code. If the whole file looks like this, it may be App Store encrypted.']],
  [['関数の名前が出てきません', 'No function names'],
   ['リリースビルドではアプリ固有の関数名が削除（ストリップ）されています。残っている外部ライブラリ関数名（_printf など）や呼び出し関係から役割を推測できます。',
    'Released apps have their own symbols stripped. Library names survive, so read the calls.']],
  [['どこから解析を始めればよいですか？', 'Where do I start?'],
   ['まず「文字列」一覧から手がかりとなる文字列を探し、「参照元（Xref）」からその文字列を参照している関数を追うのが近道です。',
    'Open Strings, find a meaningful one, then use “find references” to reach the code that uses it.']],
  [['ファイルはどこかに送信されますか？', 'Is my file uploaded?'],
   ['解析はブラウザ内（ローカル）で行い、開いたバイナリ本体は外部へ送信しません。AI に質問したときだけ、その回答に必要な解析情報をプロバイダへ送信します。',
    'No. The file is read in this browser only — never modified, never uploaded.']],
  [['大きいファイルでも開けますか？', 'Can it handle large files?'],
   ['はい。表示に必要な範囲のみを順次読み込むため、数百 MB のファイルでも軽快に閲覧できます。',
    'Yes. Only the visible rows are ever decoded, so hundreds of megabytes scroll smoothly.']],
];

/* ── はじめてのご案内 ────────────────────────────────────── */

const GUIDE_PAGES = [
  {
    title: ['足し算の関数を開く', 'Open the addition function'],
    example: ['練習ガイド: _add', 'Practice → _add'],
    // REG-UI-SAMPLE-NAME: the narrow header uses a book in place of Practice.
    narrow: ['サンプルを開き、画面上部の本のアイコンを押します。', 'Open the sample and tap the book icon at the top.'],
    body: [
      'サンプルを開くと、画面上部に「練習ガイド」があります。',
      'Open the sample to find Practice at the top of the screen.',
    ],
  },
  {
    title: ['関数に渡す値', 'Function inputs'],
    example: '_add(3, 4)',
    body: [
      '_main が _add に渡す引数は、括弧内の 3 と 4 です。',
      '_main passes the two numbers in parentheses, 3 and 4, to _add.',
    ],
  },
  {
    title: ['疑似Cの読み方', 'Reading pseudo-C'],
    example: 'return a1 + a2;',
    body: [
      'a1 は 3、a2 は 4 で、戻り値はその合計（3 + 4 = 7）です。',
      'With a1 set to 3 and a2 to 4, the function returns their sum (3 + 4 = 7).',
    ],
  },
];

export function showWelcome(app, force) {
  if (!force && app.prefs.guideSeen) return;
  let page = 0;
  const sheet = new Sheet(t('guide.title'), {
    onClose: () => { app.prefs.guideSeen = true; app.saveSettings('guideSeen'); },
  });
  sheet.root.classList.add('welcome-sheet');
  sheet.body.tabIndex = 0;
  const holder = el('div', 'guide');
  holder.setAttribute('aria-live', 'polite');
  holder.setAttribute('aria-atomic', 'true');
  sheet.body.append(holder);

  // REG-SAMPLE-FIRST-READ (tests/ui/browser.mjs): keep controls outside the
  // scrolling copy so Next stays reachable even on a 375×667 screen.
  const nav = el('div', 'guide-nav');
  const prev = button(t('btn.prev'), 'chip', () => render(page - 1));
  const next = button(t('btn.next'), 'chip', () => render(page + 1));
  const start = button(t('help.sample'), 'chip strong', () => { sheet.close(); app.openSample(); });
  nav.append(prev, next, start);
  sheet.root.append(nav);

  const render = (index) => {
    page = index;
    const p = GUIDE_PAGES[page];
    const body = p.narrow && globalThis.matchMedia?.('(max-width: 359px)').matches ? p.narrow : p.body;
    const example = Array.isArray(p.example) ? pick(p.example[0], p.example[1]) : p.example;
    holder.replaceChildren(
      el('div', 'guide-step', (page + 1) + ' / ' + GUIDE_PAGES.length),
      el('h3', 'guide-title', pick(p.title[0], p.title[1])),
      el('code', 'guide-example', example),
      para(pick(body[0], body[1])),
    );
    sheet.body.scrollTop = 0;
    if (page === 0 && document.activeElement === prev) next.focus();
    if (page === GUIDE_PAGES.length - 1 && document.activeElement === next) start.focus();
    prev.disabled = page === 0;
    next.disabled = page === GUIDE_PAGES.length - 1;
  };
  render(0);
}

/* ── 学習コース ──────────────────────────────────────────── */

export function showLearn(app) {
  const sheet = new Sheet(t('learn.title'));
  const progress = loadProgress();
  const done = CHAPTERS.filter((c) => progress[c.id]).length;

  sheet.body.append(el('div', 'hint',
    t('learn.progress', { done, total: CHAPTERS.length })));

  const ul = list();
  CHAPTERS.forEach((c, i) => {
    ul.append(tapRow(t('learn.chapter', { n: i + 1 }) + '　' + c.title, {
      sub: c.subtitle,
      right: progress[c.id] ? '✓' : '',
      onTap: () => { sheet.close(); showChapter(app, i); },
    }));
  });
  ul.append(groupRow(''));
  ul.append(tapRow(t('learn.reset'), {
    onTap: () => { if (!persistLessonProgress({})) return; sheet.close(); showLearn(app); },
  }));
  sheet.body.append(ul);
}

export function showChapter(app, index) {
  const c = CHAPTERS[index];
  if (!c) return;
  const sheet = new Sheet(t('learn.chapter', { n: index + 1 }));
  const doc = el('div', 'doc');
  doc.append(el('h3', 'doc-title', c.title));
  if (c.subtitle) doc.append(el('div', 'doc-sub', c.subtitle));

  for (const b of c.blocks) {
    switch (b.t) {
      case 'p': doc.append(para(b.text)); break;
      case 'h': doc.append(heading(b.text)); break;
      case 'code': doc.append(codeLines(codeBlock(''), b.lines)); break;
      case 'note': doc.append(noteBox(b.text)); break;
      case 'list': doc.append(bullets(b.items)); break;
      case 'term': {
        const chips = termChips(b.ids, (id) => GLOSSARY[id] && GLOSSARY[id].term,
          (id) => showTerm(app, id));
        if (chips) doc.append(chips);
        break;
      }
      case 'try': {
        const btn = button(b.text, 'trybtn', () => { sheet.close(); runTryAction(app, b.action); });
        doc.append(btn);
        break;
      }
      default: break;
    }
  }
  sheet.body.append(doc);

  const progress = loadProgress();
  const nav = el('div', 'guide-nav');
  if (index > 0) nav.append(button(t('btn.prev'), 'chip', () => { sheet.close(); showChapter(app, index - 1); }));
  nav.append(button(progress[c.id] ? t('learn.markUnread') : t('learn.markRead'), 'chip', () => {
    const p = loadProgress();
    if (p[c.id]) delete p[c.id]; else p[c.id] = true;
    if (!persistLessonProgress(p)) return;
    sheet.close();
    showChapter(app, index);
  }));
  nav.append(el('div', 'tb-spacer'));
  if (index < CHAPTERS.length - 1) {
    nav.append(button(t('btn.next'), 'chip strong', () => {
      const p = loadProgress();
      p[c.id] = true;
      persistLessonProgress(p, () => {
        sheet.close();
        showChapter(app, index + 1);
      });
    }));
  } else {
    nav.append(button(t('learn.title'), 'chip strong', () => { sheet.close(); showLearn(app); }));
  }
  sheet.body.append(nav);
}

function runTryAction(app, action) {
  switch (action) {
    case 'sample': app.openSample(); break;
    case 'strings': showStrings(app); break;
    case 'functions': showFunctions(app); break;
    case 'sections': showSections(app); break;
    case 'struct': showStructure(app); break;
    case 'explain':
      if (app.setExplain(true) === false) reportAppearanceSave(false);
      else toast(pick('解説の表示をオンにしました。', 'Explanations are on.'));
      break;
    default: break;
  }
}

/* ── 用語集 ──────────────────────────────────────────────── */

export function showGlossary(app, query) {
  const sheet = new Sheet(t('glossary.title'));
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = t('glossary.filter');
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.spellcheck = false;
  if (query) input.value = query;
  field.append(input);
  const results = list();
  sheet.body.append(field, results);

  const render = () => {
    const ids = searchGlossary(input.value);
    results.replaceChildren();
    if (!ids.length) { results.append(tapRow(t('glossary.none'), { disabled: true })); return; }
    for (const id of ids) {
      const e = GLOSSARY[id];
      results.append(tapRow(e.term, {
        sub: e.short,
        onTap: () => { sheet.close(); showTerm(app, id); },
      }));
    }
  };
  input.addEventListener('input', render);
  render();
}

export function showTerm(app, id) {
  const e = GLOSSARY[id];
  if (!e) return;
  const sheet = new Sheet(e.term);
  const doc = el('div', 'doc');
  doc.append(el('h3', 'doc-title', e.term));
  if (e.read && e.read !== e.term) doc.append(el('div', 'doc-sub', e.read));
  doc.append(el('div', 'doc-short', e.short));
  for (const p of e.body.split('\n\n')) {
    if (/^[ 　]*[0-9A-Za-z_]/.test(p) && /\n/.test(p) && /[ 　]{2}|…|→/.test(p)) doc.append(codeBlock(p));
    else doc.append(para(p));
  }
  sheet.body.append(doc);

  if (e.related && e.related.length) {
    const b = block(t('glossary.related'));
    const chips = termChips(e.related, (r) => GLOSSARY[r] && GLOSSARY[r].term,
      (r) => { sheet.close(); showTerm(app, r); });
    if (chips) b.append(chips);
    sheet.body.append(b);
  }
  const nav = el('div', 'guide-nav');
  nav.append(button(t('glossary.title'), 'chip', () => { sheet.close(); showGlossary(app); }));
  sheet.body.append(nav);
}

/* ── サンプルの案内 ──────────────────────────────────────── */

export function showSampleGuide(app) {
  const sheet = new Sheet(pick('練習ガイド', 'Practice'));
  sheet.body.classList.add('sample-guide');
  const doc = el('div', 'doc');
  doc.append(para(pick(
    '_add の足し算は、疑似Cの return の行にあります。',
    'Open _add to see the return line in pseudo-C.')));
  sheet.body.append(doc);

  /* 「読む」は疑似Cで開く。命令一覧（アセンブリ）に落とすと、読み始める前に 1 手増える。 */
  const readFunction = (name) => {
    sheet.close();
    const idx = app.symbols?.names?.indexOf?.(name) ?? -1;
    const addr = idx >= 0 ? app.symbols.addrs[idx] : null;
    if (addr == null || !openFunctionSurface(app, addr, 'pseudocode')) app.goToSymbol(name);
  };
  const ul = list();
  for (const [name, note, noteEn] of SAMPLE_GUIDE.functions) {
    ul.append(tapRow(name, {
      mono: true, sub: pick(note, noteEn), right: '›',
      onTap: () => readFunction(name),
    }));
  }
  sheet.body.append(ul);
}
