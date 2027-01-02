import { isStaleSnapshot as staleSnapshot } from './panels/binary-snapshot.js';
import { FUNCTION_TABS, primaryNavOwner, functionTabPath } from './registry.js';
import { syncRouteNavigation, isBinaryUnboundError, renderBinaryUnboundCard, functionActionMenuItems, makeStarButton } from './product-base.js';
import { h, uiButton, screen, card, emptyState, statusCodeDetails, loadingState, errorState, tabs, tabPanel, updateScreenTitle, listRow, placeWorkspaceTabs, focusRouteHostSoon, wrapRouteView } from './primitives.js';
import { onResultSourceChange, resultAddress, unknownResult } from './unknown-result-display.js';
import { resultBadge } from './evidence-model.js';
import { addrHex, evidenceExcerpt } from '../format.js';
import { menu } from '../ui.js';
import { uiRoot } from '../ui-root.js';
import { mountInferredLabel } from './inferred-label.js';

const ja = () => (uiRoot()?.lang || globalThis.navigator?.language || 'ja').toLowerCase().startsWith('ja');
const text = (j, e) => ja() ? j : e;
const PAGE_SIZE = 100;
const MAX_RENDERED_EVIDENCE = 5_000;
const MAX_EVIDENCE_PAGES = 100;

const PINPOINT_REASON_KIND_LABELS = {
  'string-ref': ['文字列参照', 'string-ref'],
  store: ['書き込み（store）', 'store'],
  rmw: ['読み書き更新（RMW）', 'rmw'],
  'caller-hop': ['呼び出し元経由', 'caller-hop'],
  'indirect-caller': ['間接呼び出し元', 'indirect-caller'],
  'field-name': ['フィールド名', 'field-name'],
  'type-fit': ['型の一致', 'type-fit'],
  // REG-EVIDENCE-RAW-CODES (tests/ui/issue-bainary-L5-evidence-tab.test.mjs)
  'calls-match': ['呼び出し先', 'Callee'],
  'called-by-match': ['呼び出し元', 'Caller'],
  'callee-name': ['呼び出し先の名前', 'Callee name'],
  'caller-name': ['呼び出し元の名前', 'Caller name'],
  'name-match': ['名前', 'Name'],
  'class-owner': ['クラス名', 'Class name'],
  'state-key': ['保存される値', 'Saved value'],
  'field-label': ['項目の名前', 'Field label'],
  'value-form': ['値の書き換え方', 'How the value changes'],
  'virtual-update': ['値の書き換え方', 'How the value changes'],
  countdown: ['値の書き換え方', 'How the value changes'],
  numeric: ['数値の計算', 'Arithmetic'],
  'partial-numeric': ['数値の計算', 'Arithmetic'],
  compare: ['値の比較', 'Comparison'],
  popular: ['呼ばれる回数', 'Times called'],
  'size-penalty': ['関数の大きさ', 'Function size'],
  vendor: ['外部ライブラリ', 'Third-party library'],
  'crypto-const': ['暗号の定数', 'Crypto constant'],
};

function addressText(value) {
  const address = resultAddress(value);
  return address == null ? unknownResult(text) : addrHex(address);
}

/** What the automatic analysis read in this function: { why, updates, strings, … } (js/auto.js). */
const isAutoFinding = item => item?.why === 'goal' || item?.why === 'notable';

function autoFindingFacts(item) {
  const count = value => Array.isArray(value) ? value.length : 0;
  // js/auto.js keeps the first four of each, so four means "at least four".
  const places = n => n >= 4 ? [`${n} か所以上`, `${n}+`] : [`${n} か所`, `${n}`];
  const quoted = (Array.isArray(item.strings) ? item.strings : [])
    .map(s => typeof s === 'string' ? evidenceExcerpt(s, 32) : evidenceExcerpt(s?.text, 32, s?.term))
    .filter(Boolean).slice(0, 2).map(s => text(`「${s}」`, `“${s}”`));
  return [
    count(item.updates) && text(`値を書き換える所 ${places(count(item.updates))[0]}`, `Value updates: ${places(count(item.updates))[1]}`),
    count(item.compares) && text(`値を比べる所 ${places(count(item.compares))[0]}`, `Comparisons: ${places(count(item.compares))[1]}`),
    quoted.length && text(`使う文字列 ${quoted.join('')}`, `Uses ${quoted.join(', ')}`),
  ].filter(Boolean);
}

function rowTitle(item, index) {
  const evidence = item?.evidence ?? null;
  // REG-EVIDENCE-AUTO-ROW (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
  // these rows have no title, so the tab opened with a bare "根拠 1 不明".
  if (isAutoFinding(item)) {
    const goal = item.goalLabel;
    return goal ? text(`自動解析が「${goal}」の候補として読んだ関数`, `Read by the automatic analysis as a candidate for “${goal}”`)
      : text('自動解析が目立つ関数として読んだもの', 'Read by the automatic analysis as a notable function');
  }
  return String(
    item?.title
      ?? item?.kind
      ?? evidence?.title
      ?? evidence?.reason
      ?? evidence?.kind
      ?? evidence?.type
      ?? evidence?.source
      ?? text(`根拠 ${index + 1}`, `Evidence ${index + 1}`),
  );
}

function summarizeEvidenceField(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object') {
    const candidate = value.summary ?? value.label ?? value.text ?? value.name ?? value.reason ?? value.kind ?? value.type ?? value.id ?? null;
    if (candidate != null && candidate !== '' && typeof candidate !== 'object') return String(candidate);
    return '';
  }
  return '';
}

function evidenceAddress(item) {
  const evidence = item?.evidence ?? null;
  return item?.address ?? evidence?.address ?? evidence?.addr ?? evidence?.target ?? evidence?.functionAddress ?? null;
}

function rowSubtitle(item) {
  const evidence = item?.evidence ?? null;
  if (isAutoFinding(item)) return autoFindingFacts(item).join(' · ');
  const bits = [];
  const address = evidenceAddress(item);
  if (address != null || item?.kind === 'function-boundary') bits.push(addressText(address));
  const detailText = summarizeEvidenceField(item?.detail ?? evidence?.detail ?? null);
  if (detailText) bits.push(detailText);
  const sourceText = summarizeEvidenceField(item?.source ?? evidence?.source ?? null);
  if (sourceText && sourceText !== detailText) bits.push(sourceText);
  return bits.join(' · ');
}

// The display name comes from the shell's shared label action, so this route
// never reads a symbol authority itself.
function functionTitle(actions, address) {
  const label = actions?.has?.('function.label') ? actions.run('function.label', address) : null;
  return label || `sub_${BigInt(address).toString(16).toUpperCase()}`;
}

function currentAnalysisEpoch(app, snapshot) {
  const candidates = [
    snapshot?.analysisEpoch,
    app?.backend?.gen,
    app?.analysisEpoch,
    app?.backend?.analysisEpoch,
    snapshot?.epoch,
    snapshot?.gen,
  ];
  for (const val of candidates) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return val;
  }
  return null;
}

function pinpointKindLabel(kind) {
  const raw = String(kind ?? '').trim();
  if (!raw) return text('推定理由', 'inferred reason');
  const pair = Object.hasOwn(PINPOINT_REASON_KIND_LABELS, raw) ? PINPOINT_REASON_KIND_LABELS[raw] : null;
  return pair ? text(pair[0], pair[1]) : raw;
}

function buildPinpointEvidenceSection(app, router, entry, snapshot) {
  const reasons = Array.isArray(entry?.reasons) ? entry.reasons : [];
  if (!entry || reasons.length === 0) return null;

  const binaryId = snapshot?.binaryId ?? app.backend?.binaryId ?? app.store?.get?.('fileInfo')?.binaryId;
  const sliceIndex = app.store?.get?.('sliceIndex');
  // REG-RESULT-GENERATION (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
  // Two binaries can share an epoch and address. An unbound cache entry
  // must never publish its query, reasons or links under the current file.
  if (typeof binaryId !== 'string' || !binaryId.trim() || entry.binaryId !== binaryId
      || !Number.isSafeInteger(sliceIndex) || sliceIndex < 0 || entry.sliceIndex !== sliceIndex) return null;

  const epoch = currentAnalysisEpoch(app, snapshot);
  if (epoch == null || entry.epoch !== epoch || (app.backend?.gen != null && entry.epoch !== app.backend.gen)) {
    const stale = h('p', 'ui-partial-note ui-pinpoint-stale-note', text(
      '古い検索結果です。現在の根拠は不明です。目的検索を再実行してください。',
      'Stale search result. Current evidence: Unknown. Run goal search again.',
    ));
    stale.dataset.certainty = 'unknown';
    return stale;
  }

  const metaBits = [];
  if (entry.query) metaBits.push(text(`検索: 「${entry.query}」`, `Query: "${entry.query}"`));
  if (Number.isFinite(entry.rank)) metaBits.push(text(`順位 #${entry.rank}`, `Rank #${entry.rank}`));
  if (Number.isFinite(entry.score)) {
    // REG-EVIDENCE-RAW-CODES: 37.849999999999994 is a rounding artifact.
    const score = Math.round(entry.score * 10) / 10;
    metaBits.push(text(`スコア ${score}`, `Score ${score}`));
  }

  const section = card(
    text('目的検索の採点理由（推定）', 'Goal search scoring reasons (inferred)'),
    /** @type {any} */ ({
      className: 'ui-pinpoint-evidence-card',
      subtitle: metaBits.join(' · ') || text('目的検索の候補ランキング根拠（未確認）', 'Candidate ranking reasons from goal search (unverified).'),
    }),
  );
  section.root.classList.add('ui-pinpoint-evidence-section');

  reasons.forEach((reason, index) => {
    const kindRaw = String(reason?.kind ?? '');
    // REG-RESULT-GAPS: absence of distance does not establish a direct hop.
    const hopNum = Number.isSafeInteger(reason?.hop) && reason.hop >= 0 ? reason.hop : null;
    // An unknown distance stays unsaid: the badge already reads 不明.
    const hopLabel = hopNum == null ? null : hopNum === 0
      ? text('直接（hop 0）', 'direct (hop 0)')
      : text(`呼び出し元 ${hopNum} 段（hop ${hopNum}）`, `caller hop ${hopNum}`);
    const srcAddr = resultAddress(reason?.sourceAddress);
    const kindText = pinpointKindLabel(kindRaw);
    const titleText = reason?.text
      ? `${kindText}: ${reason.text}`
      : (kindText || text(`採点理由 ${index + 1}`, `Scoring reason ${index + 1}`));
    const subtitleParts = [
      hopLabel,
      srcAddr != null ? addressText(srcAddr) : null,
    ].filter(Boolean);

    const navigateToSource = srcAddr != null
      ? () => router.navigate(`/code/${srcAddr.toString()}`)
      : null;

    const actionBtn = srcAddr != null
      ? uiButton(addressText(srcAddr), /** @type {any} */ ({
          cls: 'ui-secondary-action ui-pinpoint-source-addr',
          ariaLabel: text(`参照元アドレス ${addressText(srcAddr)} へ移動`, `Go to source address ${addressText(srcAddr)}`),
          onClick: (event) => {
            event?.stopPropagation?.();
            navigateToSource();
          },
        }))
      : null;

    const reasonRow = listRow({
      title: titleText,
      subtitle: subtitleParts.join(' · '),
      badge: resultBadge('unverified', text, true),
      action: actionBtn,
      onClick: navigateToSource,
    });
    reasonRow.classList.add('ui-pinpoint-reason');
    reasonRow.setAttribute('data-pinpoint-reason', 'true');
    section.body.append(reasonRow);
  });

  return section.root;
}

function prepareRouteShell(appRoot, routeHost, route) {
  appRoot.classList.toggle('ui-code-route', route.route.id === 'code');
  appRoot.classList.toggle('ui-screen-route', route.route.id !== 'code');
  for (const button of appRoot.querySelectorAll('.ui-bottom-nav [data-route-id]')) {
    button.setAttribute('aria-current', button.dataset.routeId === primaryNavOwner(route.route.id) ? 'page' : 'false');
  }
  const landingHost = appRoot.querySelector('.ui-quickstart-host');
  if (landingHost) {
    landingHost.firstElementChild?._cleanupMission?.();
    landingHost.replaceChildren();
    landingHost.hidden = true;
  }
  routeHost.hidden = false;
  routeHost.replaceChildren();
  routeHost.scrollTop = 0;
}

async function loadEvidencePages(app, address, rows, signal) {
  const snapshot = await app.analysisQueries.snapshot({ signal });
  let offset = 0;
  let pages = 0;
  let finalResult = null;
  let partial = false;
  while (rows.length < MAX_RENDERED_EVIDENCE && pages < MAX_EVIDENCE_PAGES) {
    pages += 1;
    const result = await app.analysisQueries.evidence(
      snapshot,
      { functionId:address },
      { offset, limit:PAGE_SIZE },
      { signal },
    );
    // REG-RESULT-GAPS: a complete final page cannot repair missing
    // evidence on a previous one. A stale retry starts over with new rows.
    if (snapshot?.snapshotId && result?.snapshotId && result.snapshotId !== snapshot.snapshotId) {
      const error = new Error('analysis-product-snapshot-stale');
      error.name = 'AnalysisSnapshotStaleError';
      throw error;
    }
    // #10239: the adapter also marks a complete source partial while
    // pagination is pending. Only an uninterrupted continuation clears it.
    const pagination = result?.completeness === 'partial' && result.status?.reason === 'upstream-evidence-pagination'
      && Array.isArray(result.value) && result.value.length > 0 && result.page?.next === offset + result.value.length;
    partial ||= !pagination && (result?.completeness !== 'complete' || !Array.isArray(result.value));
    finalResult = partial ? { ...result, completeness:'partial' } : result;
    if (signal?.aborted) return { finalResult, snapshot };
    if (!result || result.completeness === 'unsupported') break;
    const pageRows = Array.isArray(result.value) ? result.value : [];
    rows.push(...pageRows);
    const next = result.page?.next;
    if (!Number.isSafeInteger(next) || next !== offset + pageRows.length || pageRows.length === 0) break;
    offset = next;
  }
  return { finalResult, snapshot };
}

function renderCanonicalEvidence(app, router, route, meta, actions) {
  const address = resultAddress(route.params.address);
  if (address == null) {
    const invalid = screen(text('根拠', 'Evidence'), { id:'function' });
    invalid.body.append(errorState(text('関数アドレスが不正です', 'Invalid function address'), String(route.params.address || '')));
    return { root:invalid.root };
  }
  if (!app.store?.get?.('fileInfo')) {
    const unbound = screen(text('根拠', 'Evidence'), { id:'function', subtitle:addressText(address) });
    unbound.body.append(renderBinaryUnboundCard(app));
    return { root:unbound.root };
  }

  // Same heading as the other function tabs: the function, not the tab name.
  // REG-UI-DESIGN-EVIDENCE-HEAD: and the same actions. Without them this head
  // had room for the tabs beside the title, so on phones the two overlapped.
  const headActions = h('div', 'ui-screen-actions');
  const starBtn = makeStarButton(app, address, functionTitle(actions, address));
  const unsubBookmarks = app.bookmarks?.subscribe?.(() => starBtn._syncStar?.()) || null;
  headActions.append(starBtn, uiButton('•••', {
    icon:'more', iconOnly:true,
    cls:'ui-icon-action',
    ariaLabel:text('関数の操作', 'Function actions'),
    onClick:(event) => {
      const r = event.currentTarget.getBoundingClientRect();
      const anchor = { x:r.left + r.width / 2, y:r.bottom + 4 };
      menu(functionActionMenuItems(app, address, { assistant:window.__hexAi, anchor }), anchor.x, anchor.y);
    },
  }));
  const s = screen(functionTitle(actions, address), {
    id:'function',
    subtitle:addressText(address),
    actions:headActions,
  });
  const tabbar = tabs(FUNCTION_TABS, 'evidence', (next) => router.navigate(functionTabPath(address, next), { replace: next !== 'assembly' }), { panelId:'ui-function-panel', label:text('関数の表示', 'Function views') });
  placeWorkspaceTabs(s, tabbar);
  const inferredLabel = mountInferredLabel(app, s, address);
  const content = tabPanel(tabbar, 'ui-workspace-content');
  content.append(loadingState(text('根拠を集めています…', 'Collecting evidence…')));
  s.body.append(content);
  let disposed = false;
  const unsubscribe = onResultSourceChange(app, () => {
    if (disposed || meta.signal?.aborted) return;
    disposed = true;
    const state = errorState(text('根拠は不明です', 'Evidence: Unknown'),
      text('解析が更新されました。関数を選び直してください。', 'Analysis changed. Select a function again.'));
    state.dataset.certainty = 'unknown';
    s.root.replaceChildren(state);
  });

  (async () => {
    try {
      const rows = [];
      let finalResult = null;
      let snapshot = null;
      // Background discovery may advance the snapshot while pages load; start
      // over on the new snapshot instead of ending on a stale-snapshot error.
      for (let attempt = 1; ; attempt++) {
        rows.length = 0;
        finalResult = null;
        snapshot = null;
        try {
          const loaded = await loadEvidencePages(app, address, rows, meta.signal);
          finalResult = loaded?.finalResult ?? null;
          snapshot = loaded?.snapshot ?? null;
          break;
        } catch (error) {
          if (!staleSnapshot(error) || attempt >= 3 || meta.signal?.aborted) throw error;
        }
      }
      if (disposed || meta.signal?.aborted) return;

      const pinpointEntry = app.pinpointEvidence?.get?.(address.toString()) ?? null;
      const pinpointSection = pinpointEntry?.address != null && resultAddress(pinpointEntry.address) !== address
        ? null : buildPinpointEvidenceSection(app, router, pinpointEntry, snapshot);

      // REG-DEVICE-EVIDENCE-11 (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
      // opening main directly can return evidence-store-unavailable or only
      // a boundary row. Explain how to see goal-specific reasons in either case.
      const guidance = text(
        '「調べる」で目的を入力し、候補からこの関数を開いてください。「根拠」に、この関数が候補になった理由が表示されます。',
        'Enter a goal in Investigate. If this function appears as a candidate, open it and return to Evidence to see why it matched.',
      );
      const investigate = () => uiButton(text('「調べる」を開く', 'Open Investigate'), {
        cls:'ui-primary-action ui-evidence-investigate', onClick:() => router.navigate('/investigate'),
      });
      const partial = finalResult?.completeness !== 'complete' || finalResult?.page?.next != null || rows.length > MAX_RENDERED_EVIDENCE;
      const notice = () => {
        const note = h('p', 'ui-partial-note', text('根拠は一部のみです。総件数は不明です。', 'Only part of the evidence is shown. Total: Unknown.'));
        note.dataset.certainty = 'unknown';
        return note;
      };
      if (!rows.length && !pinpointSection) {
        const reason = finalResult?.status?.reason || null;
        const actions = h('div', 'ui-actions');
        actions.append(investigate(), uiButton(text('コードで命令を読む', 'Read instructions in Code'), {
          cls:'ui-secondary-action ui-evidence-code', onClick:() => router.navigate(`/code/${address.toString()}`),
        }));
        const empty = emptyState(partial ? text('この関数の根拠は不明です', 'Evidence for this function: Unknown')
          : text('この関数の根拠はまだありません', 'No evidence yet for this function'),
          reason && reason !== 'evidence-store-unavailable' ? String(reason) : null);
        if (partial) empty.dataset.certainty = 'unknown';
        empty.append(h('p', 'ui-state-text', guidance), actions);
        if (reason === 'evidence-store-unavailable') empty.append(statusCodeDetails(reason));
        content.replaceChildren(empty);
        return;
      }

      const nodes = partial ? [notice()] : [];
      if (rows.length) {
        const found = card(text('この関数を読んで分かったこと', 'Found in this function'));
        rows.slice(0, MAX_RENDERED_EVIDENCE).forEach((item, index) => {
          const verdict = typeof item?.verdict === 'string' ? item.verdict.toLowerCase() : 'unverified';
          const rowAddr = resultAddress(evidenceAddress(item));
          const nameInference = item?.kind === 'function-name' && item?.nameInference?.method === 'signature-match'
            ? item.nameInference : null;
          found.body.append(listRow({
            title:nameInference
              ? text('関数名はシグネチャ照合による推定です', 'Function name inferred by signature matching') : rowTitle(item, index),
            subtitle:[rowSubtitle(item), nameInference?.libraryName].filter(Boolean).join(' · '),
            badge:resultBadge(verdict, text, !!nameInference),
            ...(rowAddr != null ? { onClick:() => router.navigate(`/code/${rowAddr.toString()}`) } : {}),
          }));
        });

        nodes.push(found.root);
      }

      if (pinpointSection) {
        nodes.push(pinpointSection);
      } else {
        const guide = card(text('目的検索の根拠', 'Goal search evidence'), { subtitle: guidance });
        guide.body.append(investigate());
        nodes.push(guide.root);
      }

      // REG-EVIDENCE-LAYOUT (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
      // only a stack or grid gets the tab's margins. The cards stood outside
      // it, flush with the window edge.
      const stack = h('div', 'ui-stack');
      stack.append(...nodes);
      content.replaceChildren(stack);
    } catch (error) {
      if (!disposed && !meta.signal?.aborted) {
        if (isBinaryUnboundError(error) || !app.store?.get?.('fileInfo')) content.replaceChildren(renderBinaryUnboundCard(app));
        else content.replaceChildren(errorState(text('根拠を表示できませんでした。結果は不明です', 'Could not show evidence. Result: Unknown'), String(error?.message || error)));
      }
    }
  })();

  return { root:s.root, dispose:() => { disposed = true; unsubscribe?.(); if (typeof unsubBookmarks === 'function') unsubBookmarks(); tabbar.disposeScrollStrip?.(); inferredLabel.dispose(); } };
}

export function installCanonicalProductEvidence(app, installed) {
  const router = installed?.router;
  if (!router || !app?.analysisQueries) return installed;
  app.pinpointEvidence?.bindSource?.(() => {
    const fileInfo = app.store?.get?.('fileInfo');
    return {
      file:app.store?.get?.('file') ?? fileInfo,
      binaryId:app.backend?.binaryId ?? fileInfo?.binaryId,
      sliceIndex:app.store?.get?.('sliceIndex'),
      generation:app.backend?.gen ?? app.analysisEpoch,
    };
  });
  const previousOnRoute = router.onRoute.bind(router);
  const appRoot = document.getElementById('app');
  const routeHost = document.getElementById('ui-route-host');
  if (!appRoot || !routeHost) return installed;

  router.onRoute = (route, meta = {}) => {
    const targetEvidence = route.route.id === 'function' && route.params.tab === 'evidence';
    if (!targetEvidence) return previousOnRoute(route, meta);
    prepareRouteShell(appRoot, routeHost, route);
    const view = renderCanonicalEvidence(app, router, route, meta, installed.actions);
    routeHost.append(view.root);
    updateScreenTitle(view.root);
    syncRouteNavigation(app, router, route, meta);
    focusRouteHostSoon(routeHost);
    return wrapRouteView(view, routeHost);
  };

  const current = router.current;
  if (current?.route?.id === 'function' && current.params?.tab === 'evidence') {
    router._render(current.fullPath, { replace:true, restoredState:null });
  }
  return installed;
}
