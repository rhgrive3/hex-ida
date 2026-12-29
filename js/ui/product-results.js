import {
  h, uiButton, screen, card, emptyState, loadingState, errorState,
  listRow, VirtualList,
} from './primitives.js';
import { onResultSourceChange, resultAddress, unknownResult } from './unknown-result-display.js';
import { resultBadge } from './evidence-model.js';
import { pick } from '../i18n.js';
import { addrHex } from '../format.js';
import { createProductSurfaceQueries } from '../analysis/query/product-surface.js';

const CLAIM_PAGE_SIZE = 80;

function addressText(address) {
  return address == null ? pick('アドレス不明', 'Address: Unknown') : addrHex(address);
}

/** @param {{ completeness: string, reason?: string | null }} status */
function claimReason(status) {
  return status?.reason;
}

function partialNotice(reason) {
  const notice = h('p', 'ui-partial-note', pick(
    '結果は一部です。未解析部分の結果は不明です。',
    'Results are partial. Unexamined findings: Unknown.',
  ) + (reason ? ' (' + reason + ')' : ''));
  notice.dataset.certainty = 'unknown';
  return notice;
}

function claimTitle(claim) {
  return String(claim?.title || pick('解析結果', 'Finding'));
}

function claimVerdict(claim) {
  return typeof claim?.verdict === 'string' && claim.verdict ? claim.verdict : 'unverified';
}

function isStale(error) {
  return error?.code === 'ANALYSIS_SNAPSHOT_STALE' || error?.name === 'AnalysisSnapshotStaleError';
}

function currentQueryError(error) {
  if (isStale(error)) {
    return errorState(
      pick('解析結果が更新されました。現在の結果は不明です', 'Analysis results changed. Current result: Unknown'),
      pick('現在の解析スナップショットと一致しません。結果画面を開き直してください。', 'The active analysis snapshot changed. Reopen Results to query the current snapshot.'),
    );
  }
  return errorState(
    pick('結果を読み込めませんでした。結果は不明です', 'Could not load results. Result: Unknown'),
    String(error?.message || error),
  );
}

function claimRow(claim, router) {
  const address = resultAddress(claim.address);
  return listRow({
    title: claimTitle(claim),
    subtitle: addressText(address),
    badge: resultBadge(claimVerdict(claim)),
    onClick: () => router.navigate('/finding/' + encodeURIComponent(String(claim.claimId))),
  });
}

function renderClaimDetail(app, router, route, routeContext = {}) {
  const s = screen(pick('結果の詳細', 'Finding Detail'), {
    id: 'finding',
    subtitle: pick('現在の解析スナップショットに結び付いた結果を表示します。', 'Shows the finding bound to the current analysis snapshot.'),
  });
  const host = h('div', 'ui-stack');
  host.append(loadingState(pick('結果と根拠を確認しています…', 'Loading finding and evidence…')));
  s.body.append(host);

  const fallbackController = routeContext.signal ? null : new AbortController();
  const signal = routeContext.signal || fallbackController.signal;
  let disposed = false;
  const unsubscribe = onResultSourceChange(app, () => {
    if (disposed || signal.aborted) return;
    disposed = true;
    host.replaceChildren(currentQueryError({ code:'ANALYSIS_SNAPSHOT_STALE' }));
  });

  (async () => {
    try {
      const queries = createProductSurfaceQueries(app);
      const snapshot = await queries.snapshot({ signal });
      const result = await queries.claims(
        snapshot,
        { claimId:String(route?.params?.id ?? '') },
        { offset:0, limit:1 },
        { signal },
      );
      if (disposed || signal.aborted) return;

      if (result?.completeness === 'unsupported') {
        host.replaceChildren(errorState(
          pick('現在の解析結果は不明です', 'Current finding: Unknown'),
          String(claimReason(result?.status) || 'claim-report-snapshot-mismatch'),
        ));
        return;
      }

      const claim = Array.isArray(result?.value) ? result.value[0] : null;
      const partial = result?.completeness !== 'complete';
      if (!claim && partial) {
        host.replaceChildren(partialNotice(claimReason(result?.status)));
        return;
      }
      if (!claim) {
        host.replaceChildren(emptyState(
          pick('結果が見つかりません', 'Finding not found'),
          pick('このIDの結果は現在の解析結果に存在しないか、更新されました。', 'This finding ID is not present in the current analysis results or has expired.'),
          uiButton(pick('結果一覧へ', 'Back to Results'), {
            cls:'ui-primary-action',
            onClick:() => router.navigate('/results'),
          }),
        ));
        return;
      }

      const address = resultAddress(claim.address);
      const detail = card(claimTitle(claim), { subtitle:addressText(address) });
      // REG-RESULT-GAPS: structural leads receive a synthetic zero from
      // the adapter. A recorded confidence of zero is still meaningful.
      const conf = claim.source?.structuralOnly === true ? null : claim.confidence;
      const confidence = Number.isFinite(conf) ? conf.toFixed(2) : unknownResult();
      const verdictRow = listRow({
        title:pick('状態', 'Verdict'),
        meta:pick('信頼度 ', 'Confidence: ') + confidence,
        badge:resultBadge(claimVerdict(claim)),
      });
      verdictRow.querySelector('.ui-list-row-meta')?.setAttribute('data-certainty', Number.isFinite(conf) ? 'confirmed' : 'unknown');
      detail.body.append(verdictRow);
      detail.body.append(listRow({
        title:pick('解析スナップショット', 'Analysis snapshot'),
        meta:String(claim.snapshotId || result.snapshotId || snapshot.snapshotId),
      }));
      if (claim.summary) detail.body.append(h('p', 'ui-lead', String(claim.summary)));
      if (Array.isArray(claim.evidenceIds) && claim.evidenceIds.length) {
        detail.body.append(listRow({
          title:pick('根拠', 'Evidence'),
          meta:pick(`${claim.evidenceIds.length} 件`, `${claim.evidenceIds.length} items`),
          badge:resultBadge(claimVerdict(claim)),
        }));
      }
      if (Array.isArray(claim.contradictions) && claim.contradictions.length) {
        detail.body.append(listRow({
          title:pick('矛盾する根拠', 'Contradictions'),
          meta:String(claim.contradictions.length),
          badge:resultBadge('contradicted'),
        }));
      }
      if (Array.isArray(claim.assumptions) && claim.assumptions.length) {
        detail.body.append(listRow({
          title:pick('前提', 'Assumptions'),
          meta:claim.assumptions.map(String).join(' · '),
          badge:resultBadge('unverified'),
        }));
      }

      const actions = h('div', 'ui-actions');
      if (address != null) {
        actions.append(uiButton(pick('該当関数を開く', 'Open function overview'), {
          cls:'ui-primary-action',
          onClick:() => router.navigate('/function/' + address.toString() + '/overview'),
        }));
        actions.append(uiButton(pick('根拠を確認する', 'Review evidence'), {
          cls:'ui-secondary-action',
          onClick:() => router.navigate('/function/' + address.toString() + '/evidence'),
        }));
      }
      actions.append(uiButton(pick('結果一覧に戻る', 'Back to Results'), {
        cls:'ui-secondary-action',
        onClick:() => router.navigate('/results'),
      }));
      detail.body.append(actions);
      host.replaceChildren(detail.root);
      if (partial) host.append(partialNotice(claimReason(result?.status)));
    } catch (error) {
      if (!disposed && !signal.aborted) host.replaceChildren(currentQueryError(error));
    }
  })();

  return {
    root:s.root,
    dispose:() => {
      disposed = true;
      unsubscribe?.();
      fallbackController?.abort('product-finding-route-disposed');
    },
  };
}

function renderClaimList(app, router, routeContext = {}) {
  const s = screen(pick('結果', 'Results'), {
    id:'results',
    subtitle:pick('確認した答え、根拠、履歴、ピンをここへ集めます。', 'Confirmed answers, evidence, history and pins live here.'),
  });
  const host = h('div', 'ui-stack');
  host.append(loadingState(pick('現在の解析結果を読み込んでいます…', 'Loading current analysis results…')));
  s.body.append(host);

  const fallbackController = routeContext.signal ? null : new AbortController();
  const signal = routeContext.signal || fallbackController.signal;
  let disposed = false;
  let loading = false;
  let snapshot = null;
  let nextOffset = 0;
  let lastCompleteness = 'complete';
  let lastReason = null;
  const claims = [];
  let virtual = null;
  let pendingVirtualState = routeContext?.restoredState?.virtual ?? null;

  const invalidate = (error) => {
    virtual?.dispose();
    virtual = null;
    claims.length = 0;
    nextOffset = null;
    host.replaceChildren(currentQueryError(error));
  };
  const unsubscribe = onResultSourceChange(app, () => {
    if (disposed || signal.aborted) return;
    disposed = true;
    invalidate({ code:'ANALYSIS_SNAPSHOT_STALE' });
  });

  const paint = () => {
    const preservedScrollTop = virtual ? Number(virtual.root?.scrollTop) || 0 : 0;
    virtual?.dispose();
    virtual = null;
    host.replaceChildren();

    if (lastCompleteness !== 'complete') {
      host.append(partialNotice(lastReason));
      if (!claims.length && nextOffset == null) return;
    }
    if (!claims.length && nextOffset == null) {
      host.append(emptyState(
        pick('まだ解析結果がありません', 'No analysis results yet'),
        pick('「調べる」で目的を入力すると、答えと根拠をここから辿れるようになります。', 'Investigate a goal to create results you can revisit.'),
        uiButton(pick('調べるへ', 'Go to Investigate'), {
          cls:'ui-primary-action',
          onClick:() => router.navigate('/investigate'),
        }),
      ));
      return;
    }

    const renderRow = (claim) => claimRow(claim, router);
    if (claims.length > CLAIM_PAGE_SIZE) {
      virtual = new VirtualList({
        items:claims,
        rowHeight:64,
        ariaLabel:pick('解析結果', 'Analysis results'),
        renderRow,
      });
      host.append(virtual.root);
      if (pendingVirtualState) {
        virtual.restoreState(pendingVirtualState);
        pendingVirtualState = null;
      } else if (preservedScrollTop > 0) {
        virtual.restoreState({ scrollTop: preservedScrollTop });
      }
    } else {
      const list = h('div', 'ui-list');
      for (const claim of claims) list.append(renderRow(claim));
      host.append(list);
    }

    if (nextOffset != null) {
      host.append(uiButton(pick('続きを読み込む', 'Load more'), {
        cls:'ui-secondary-action',
        onClick:() => loadNextPage(),
      }));
    }
  };

  const loadNextPage = async () => {
    if (loading || disposed || signal.aborted || nextOffset == null) return;
    loading = true;
    try {
      const queries = createProductSurfaceQueries(app);
      snapshot ||= await queries.snapshot({ signal });
      const result = await queries.claims(
        snapshot,
        {},
        { offset:nextOffset, limit:CLAIM_PAGE_SIZE },
        { signal },
      );
      if (disposed || signal.aborted) return;
      if (result?.completeness === 'unsupported') {
        invalidate({ code:'ANALYSIS_SNAPSHOT_STALE' });
        return;
      }
      const currentOffset = nextOffset;
      const pageClaims = Array.isArray(result?.value) ? result.value : [];
      claims.push(...pageClaims);
      if (result?.completeness !== 'complete') {
        lastCompleteness = 'partial';
        lastReason ||= claimReason(result?.status);
      }
      const rawNext = result?.page?.next;
      nextOffset = Number.isSafeInteger(rawNext) && rawNext > currentOffset ? rawNext : null;
      paint();
    } catch (error) {
      if (!disposed && !signal.aborted) {
        if (isStale(error) || claims.length === 0) {
          invalidate(error);
        } else {
          const prevErr = host.querySelector?.('.ui-page-error');
          prevErr?.remove?.();
          const errEl = currentQueryError(error);
          errEl.classList?.add?.('ui-page-error');
          host.append(errEl);
        }
      }
    } finally {
      loading = false;
    }
  };

  loadNextPage();
  return {
    root:s.root,
    getState:() => ({ loaded:claims.length, virtual:virtual?.getState?.() || null }),
    restoreState:(state) => {
      if (!state) return;
      if (virtual) virtual.restoreState(state.virtual);
      else pendingVirtualState = state.virtual ?? null;
    },
    dispose:() => {
      disposed = true;
      unsubscribe?.();
      virtual?.dispose();
      fallbackController?.abort('product-results-route-disposed');
    },
  };
}

export function renderProductResultsRoute(app, router, route, routeContext = {}) {
  if (route?.route?.id === 'finding' || route?.params?.id != null) {
    return renderClaimDetail(app, router, route, routeContext);
  }
  return renderClaimList(app, router, routeContext);
}
