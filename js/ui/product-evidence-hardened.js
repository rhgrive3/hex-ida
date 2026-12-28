import { FUNCTION_TABS, primaryNavOwner, functionTabPath } from './registry.js';
import { syncRouteNavigation, isBinaryUnboundError, renderBinaryUnboundCard, safeNonNegativeBigInt, functionActionMenuItems, makeStarButton } from './product-base.js';
import { h, uiButton, screen, card, emptyState, statusCodeDetails, loadingState, errorState, evidenceBadge, tabs, tabPanel, updateScreenTitle, listRow, placeWorkspaceTabs, focusRouteHostSoon } from './primitives.js';
import { addrHex } from '../format.js';
import { menu } from '../ui.js';
import { uiRoot } from '../ui-root.js';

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
};

function addressText(value) {
  try { return addrHex(typeof value === 'bigint' ? value : BigInt(value)); }
  catch { return String(value ?? '—'); }
}

function badgeVerdict(verdict) {
  switch (typeof verdict === 'string' ? verdict.toLowerCase() : '') {
    case 'confirmed': return 'confirmed';
    case 'contradicted': return 'contradicted';
    case 'supported':
    case 'likely': return 'likely';
    default: return 'unverified';
  }
}

function rowTitle(item, index) {
  const evidence = item?.evidence ?? null;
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
  const bits = [];
  const address = evidenceAddress(item);
  if (address != null) bits.push(addressText(address));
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

function staleSnapshot(error) {
  return error?.name === 'AnalysisSnapshotStaleError' || error?.code === 'ANALYSIS_SNAPSHOT_STALE';
}

function currentAnalysisEpoch(app, snapshot) {
  const candidates = [
    app?.analysisEpoch,
    app?.backend?.gen,
    app?.backend?.analysisEpoch,
    snapshot?.analysisEpoch,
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

  const metaBits = [];
  if (entry.query) metaBits.push(text(`検索: 「${entry.query}」`, `Query: "${entry.query}"`));
  if (Number.isFinite(entry.rank)) metaBits.push(text(`順位 #${entry.rank}`, `Rank #${entry.rank}`));
  if (Number.isFinite(entry.score)) metaBits.push(text(`スコア ${entry.score}`, `Score ${entry.score}`));

  const section = card(
    text('目的検索の採点理由（推定）', 'Goal search scoring reasons (inferred)'),
    /** @type {any} */ ({
      className: 'ui-pinpoint-evidence-card',
      subtitle: metaBits.join(' · ') || text('目的検索の候補ランキング根拠（未確認）', 'Candidate ranking reasons from goal search (unverified).'),
    }),
  );
  section.root.classList.add('ui-pinpoint-evidence-section');

  const nowEpoch = currentAnalysisEpoch(app, snapshot);
  const entryEpoch = entry.epoch;
  if (nowEpoch != null && typeof entryEpoch === 'number' && Number.isFinite(entryEpoch) && entryEpoch < nowEpoch) {
    section.body.append(h(
      'p',
      'ui-partial-note ui-pinpoint-stale-note',
      text(
        '古い検索結果です（解析が進んだため、目的検索を再実行すると最新の根拠に更新されます）。',
        'Stale search result (analysis has advanced; re-run goal search for current results).',
      ),
    ));
  }

  const stack = h('div', 'ui-evidence-stack ui-pinpoint-reason-list');
  reasons.forEach((reason, index) => {
    const kindRaw = String(reason?.kind ?? '');
    const hopNum = Number.isFinite(reason?.hop) ? Math.max(0, Math.trunc(reason.hop)) : 0;
    const hopLabel = hopNum === 0
      ? text('直接（hop 0）', 'direct (hop 0)')
      : text(`呼び出し元 ${hopNum} 段（hop ${hopNum}）`, `caller hop ${hopNum}`);
    const srcAddr = safeNonNegativeBigInt(reason?.sourceAddress);
    const kindText = pinpointKindLabel(kindRaw);
    const titleText = reason?.text
      ? `${kindText}: ${reason.text}`
      : (kindText || text(`採点理由 ${index + 1}`, `Scoring reason ${index + 1}`));
    const subtitleParts = [
      kindRaw && kindRaw !== kindText ? kindRaw : null,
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
      meta: `hop ${hopNum}`,
      badge: evidenceBadge('unverified'),
      action: actionBtn,
      onClick: navigateToSource,
    });
    reasonRow.classList.add('ui-pinpoint-reason');
    reasonRow.setAttribute('data-pinpoint-reason', 'true');
    stack.append(reasonRow);
  });

  section.body.append(stack);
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

function wrapRouteView(view, routeHost) {
  const originalGet = view.getState;
  return {
    ...view,
    getState: () => ({ ...(originalGet ? originalGet() : {}), routeScroll:routeHost.scrollTop }),
    restoreState: (state) => {
      view.restoreState?.(state);
      routeHost.scrollTop = Number(state?.routeScroll) || 0;
    },
  };
}

async function loadEvidencePages(app, address, rows, signal) {
  const snapshot = await app.analysisQueries.snapshot({ signal });
  let offset = 0;
  let pages = 0;
  let finalResult = null;
  while (rows.length < MAX_RENDERED_EVIDENCE && pages < MAX_EVIDENCE_PAGES) {
    pages += 1;
    const result = await app.analysisQueries.evidence(
      snapshot,
      { functionId:address },
      { offset, limit:PAGE_SIZE },
      { signal },
    );
    finalResult = result;
    if (signal?.aborted) return { finalResult, snapshot };
    const pageRows = Array.isArray(result.value) ? result.value : [];
    rows.push(...pageRows);
    const next = result.page?.next;
    if (!Number.isSafeInteger(next) || next <= offset || pageRows.length === 0) break;
    offset = next;
  }
  return { finalResult, snapshot };
}

function renderCanonicalEvidence(app, router, route, meta, actions) {
  const address = safeNonNegativeBigInt(route.params.address);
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
  const content = tabPanel(tabbar, 'ui-workspace-content');
  content.append(loadingState(text('根拠を集めています…', 'Collecting evidence…')));
  s.body.append(content);
  let disposed = false;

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
      const pinpointSection = buildPinpointEvidenceSection(app, router, pinpointEntry, snapshot);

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
      const nameOrigin = app.symbols?.nameEvidence?.(address);
      const isSigEstimate = ['hexsig', 'hexsig-masked', 'hexsig-struct'].includes(nameOrigin?.source)
        && nameOrigin.confirmed !== true;
      if (!rows.length && !pinpointSection && !isSigEstimate) {
        const reason = finalResult?.status?.reason || null;
        const actions = h('div', 'ui-actions');
        actions.append(investigate(), uiButton(text('コードで命令を読む', 'Read instructions in Code'), {
          cls:'ui-secondary-action ui-evidence-code', onClick:() => router.navigate(`/code/${address.toString()}`),
        }));
        const empty = emptyState(text('この関数の根拠はまだありません', 'No evidence yet for this function'),
          reason && reason !== 'evidence-store-unavailable' ? String(reason) : null);
        empty.append(h('p', 'ui-state-text', guidance), actions);
        if (reason === 'evidence-store-unavailable') empty.append(statusCodeDetails(reason));
        content.replaceChildren(empty);
        return;
      }

      const nodes = [];
      const isProjectedName = (item) => item?.kind === 'function-name' && item.source === nameOrigin?.source;
      if (isSigEstimate && !rows.some(isProjectedName)) {
        const method = nameOrigin.source;
        nodes.push(listRow({
          title: text('関数名はシグネチャ照合による推定です', 'Function name inferred by signature matching'),
          subtitle: [method, nameOrigin.libName].filter(Boolean).join(' · '),
          badge: evidenceBadge('unverified'),
        }));
      }
      if (rows.length) {
        const stack = h('div', 'ui-evidence-stack');
        rows.slice(0, MAX_RENDERED_EVIDENCE).forEach((item, index) => {
          const verdict = typeof item?.verdict === 'string' ? item.verdict.toLowerCase() : 'unverified';
          const rowAddr = safeNonNegativeBigInt(evidenceAddress(item));
          stack.append(listRow({
            title:isSigEstimate && isProjectedName(item)
              ? text('関数名はシグネチャ照合による推定です', 'Function name inferred by signature matching') : rowTitle(item, index),
            subtitle:[rowSubtitle(item), isSigEstimate && isProjectedName(item) && nameOrigin.libName].filter(Boolean).join(' · '),
            meta:verdict,
            badge:evidenceBadge(badgeVerdict(verdict)),
            ...(rowAddr != null ? { onClick:() => router.navigate(`/code/${rowAddr.toString()}`) } : {}),
          }));
        });

        if (finalResult?.completeness !== 'complete' || finalResult?.page?.next != null || rows.length > MAX_RENDERED_EVIDENCE) {
          nodes.push(h('p', 'ui-partial-note', text(
            '一部の根拠だけを表示しています。',
            'Only part of the evidence is shown.',
          )));
        }
        nodes.push(stack);
      }

      if (pinpointSection) {
        nodes.push(pinpointSection);
      } else {
        const guide = card(text('目的検索の根拠', 'Goal search evidence'), { subtitle: guidance });
        guide.body.append(investigate());
        nodes.push(guide.root);
      }

      content.replaceChildren(...nodes);
    } catch (error) {
      if (!disposed && !meta.signal?.aborted) {
        if (isBinaryUnboundError(error) || !app.store?.get?.('fileInfo')) content.replaceChildren(renderBinaryUnboundCard(app));
        else content.replaceChildren(errorState(text('根拠を表示できませんでした', 'Could not show evidence'), String(error?.message || error)));
      }
    }
  })();

  return { root:s.root, dispose:() => { disposed = true; if (typeof unsubBookmarks === 'function') unsubBookmarks(); tabbar.disposeScrollStrip?.(); } };
}

export function installCanonicalProductEvidence(app, installed) {
  const router = installed?.router;
  if (!router || !app?.analysisQueries) return installed;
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
