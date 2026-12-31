import { noFileActions } from './no-file-actions.js';
import { isStaleSnapshot as staleSnapshot } from './panels/binary-snapshot.js';
import { prettyName } from '../rtti.js';
import { resultBadge } from './evidence-model.js';
import { onResultSourceChange, unknownResult, verdictCertainty } from './unknown-result-display.js';
import { findingCodeSite } from './finding-site.js';
import { groupReportRows, partialReasons, reportPreset, reportSections, serverDecisionNote, savedPlace, storedValueNote, supportingGapNotes } from './auto-report-view.js';
import { claimConclusion, claimEvidence, claimLine, claimSubject, siteRole } from './result-evidence.js';
import { codePlate, evidenceView, functionEnd, saveButton, technicalDetails, toolButton } from './result-view.js';
import { regionContainingAddress } from '../binary/region-lookup.js';
export { stringsUsedIn };
import { stringsUsedIn, installProductUI as installBaseProductUI, functionActionMenuItems, makeStarButton, bookmarkLabel, syncRouteNavigation, formatBlockCount, isBinaryUnboundError, renderBinaryUnboundCard, safeNonNegativeBigInt, openDataOrXrefTarget, openAddressInPseudocode, requiresAssemblyView } from './product.js';
import { createProductSurfaceQueries, isUnmappedFileRegion, unmappedStringFileOffset } from '../analysis/query/product-surface.js';
import { FUNCTION_TABS, EXPLORER_SCOPES, primaryNavOwner, functionTabPath } from './registry.js';
import { h, uiButton, bindIndexSearch, plainTextInput, screen, card, emptyState, loadingState, errorState, tabs, tabPanel, updateScreenTitle, listRow, VirtualList, scrollStrip, statusNotice, tabRail, placeWorkspaceTabs, focusRouteHostSoon, wrapRouteView, visibleStringText, noteButton } from './primitives.js';
import { addrHex, clipAround, sizeText } from '../format.js';
import { engineRequired } from '../core/hex-engine-bridge.js';
import { menu, toast } from '../ui.js';

import { indexRowHeight } from './dense-rows.js';
import { indexViewButton } from './index-controls.js';
import { readIndexView, applyIndexDensity, INDEX_VIEW_EVENT } from './index-view.js';
import { uiRoot } from '../ui-root.js';
import { isJa as i18nIsJa } from '../i18n.js';
import { functionBreakdown, getCanonicalCounts, onFunctionIndexChange, resultCountText } from './canonical-counts.js';
import { libraryIndexFor, libraryInfoAt, isFoldable, libraryKindLabel } from '../analysis/library-code.js';
import { markMission } from './mission.js';
import { WIDE_WINDOW } from './window-size.js';
import { indexColumns, bindIndexColumns, addressRow, refsButton } from './index-columns.js';
import { inferredNameAt, inferredText, isUnnamed } from './inferred-name.js';
import { mountInferredLabel } from './inferred-label.js';

// Follow the in-app language setting (the UI root's lang), not only the
// browser locale, so these screens switch language with the rest of Hex.
const ja = () => {
  const root = uiRoot();
  const rootLang = root?.getAttribute?.('lang') || root?.lang;
  if (rootLang) return String(rootLang).toLowerCase().startsWith('ja');
  return i18nIsJa();
};
const text = (j, e) => ja() ? j : e;
const CLAIM_PAGE_SIZE = 500;
const STRING_PAGE_SIZE = 200;

function addressText(value) {
  try { return addrHex(typeof value === 'bigint' ? value : BigInt(value)); }
  catch { return String(value ?? '—'); }
}

function currentFunctionName(app, address) {
  return prettyName(app.symbols?.nameAt?.(address)) || `sub_${BigInt(address).toString(16).toUpperCase()}`;
}

/** sub_10044CE34 already is the address; say what the engine read there instead. */
function relatedSubtitle(app, address) {
  if (!isUnnamed(currentFunctionName(app, address))) return addressText(address);
  const inferred = inferredNameAt(app, address);
  return inferred ? inferredText(inferred.name) : null;
}

function verdictBadge(verdict) {
  switch (String(verdict || '').toLowerCase()) {
    case 'confirmed': return 'confirmed';
    case 'supported':
    case 'likely': return 'likely';
    case 'contradicted': return 'contradicted';
    default: return 'unverified';
  }
}

// A matching label is not independent confirmation when the semantic query
// copied the base result into a partial fallback. Only the producer's
// complete, evidence-backed semantic confirmation may promote the base row.
export function baseClassificationBadge(value, result) {
  const base = value?.base;
  const refinement = value?.refinement;
  if (!base || base.classification !== value?.classification) return 'unverified';
  if (result?.completeness !== 'complete') return 'unverified';
  if (value?.refinementReason !== 'semantic-evidence-confirmed-classification') return 'unverified';
  if (!refinement || refinement.classification !== value.classification) return 'unverified';
  if (!Array.isArray(refinement.evidence) || refinement.evidence.length === 0) return 'unverified';
  return 'confirmed';
}

const MAX_CANONICAL_ITEMS = 5000;
const MAX_CANONICAL_PAGES = 100;

// REG-REPORT-PAGES / REG-STRING-PAGES (tests/partial-reason.test.mjs):
// a sparse second page with reason:null must not erase the first page's
// coverage. Keep explicit zero counts and false flags from the producer.
function pageStatus(previous, current) {
  if (!previous || !current) return current ?? previous;
  const merged = { ...previous };
  for (const [key, field] of Object.entries(current)) if (field != null) merged[key] = field;
  return merged;
}

// REG-CLAIM-PREFIX / REG-STRING-PREFIX (tests/partial-reason.test.mjs):
// a continuation cannot reduce a known total from 3 to 2 or replace the
// first page with rows from the wrong offset. Legacy claims omit counts.
// REG-PAGE-IDENTITY (tests/partial-reason.test.mjs): offset 99 cannot
// supply the first row at offset 0. A missing envelope or broken next
// cursor alone still permits standalone observations (#4864 and #5079).
function consistentRows(page, offset, limit, count) {
  if (page == null) return true;
  const matches = (field, expected) => field === undefined || field === expected;
  if (!matches(page.offset, offset) || !matches(page.limit, limit) || !matches(page.returned, count)) return false;
  const end = offset + count;
  return page.total == null || (Number.isSafeInteger(page.total) &&
    (page.next === null ? page.total === end : page.total >= end));
}

function validPage(page, offset, limit, count, previousTotal, legacy = false) {
  if (!page || !Object.hasOwn(page, 'next') || !consistentRows(page, offset, limit, count)) return false;
  if (!legacy && [page.offset, page.limit, page.returned, page.total].includes(undefined)) return false;
  if (previousTotal != null && page.total !== previousTotal) return false;
  const end = offset + count;
  return page.next === null || (count > 0 && page.next === end && (page.total == null || page.total > end));
}

function validRows(rows, limit) {
  if (!Array.isArray(rows) || rows.length > limit) return false;
  for (const row of rows) if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  return true;
}

function validCursor(cursor) {
  return Number.isSafeInteger(cursor?.regionIndex) && cursor.regionIndex >= 0 &&
    [cursor.byteOffset, cursor.acceptedInRegion].every(n => n === undefined || (Number.isSafeInteger(n) && n >= 0));
}

export async function loadCanonicalClaims(queries, snapshot, detailId = null, options = {}) {
  if (detailId != null) {
    return queries.claims(snapshot, { claimId:detailId, beforeEdit:true }, { offset:0, limit:1 }, options);
  }
  const value = [];
  let offset = 0;
  let completeness = 'complete';
  let status = null;
  const finish = (state = 'partial') => {
    const { notes, coverageGaps, coverage } = status ?? {};
    return { value, completeness:state, hasReport:status?.hasReport === true, unexamined:status?.unexamined ?? 0,
      ...(status?.beforeEdit === true ? { beforeEdit:true } : null),
      ...(state === 'partial' && status ? { status } : null),
      ...(notes?.length ? { notes } : null), ...(coverageGaps ? { coverageGaps } : null), ...(coverage ? { coverage } : null) };
  };
  let total = null;
  for (let pages = 0; pages < MAX_CANONICAL_PAGES && value.length < MAX_CANONICAL_ITEMS; pages++) {
    let result;
    try {
      result = await queries.claims(snapshot, { beforeEdit:true }, { offset, limit:CLAIM_PAGE_SIZE }, options);
    } catch (error) {
      if (staleSnapshot(error) || error?.name !== 'AbortError') throw error;
      return finish();
    }
    const rows = result?.value;
    const page = result?.page;
    const usable = validRows(rows, CLAIM_PAGE_SIZE);
    if (!usable || !validPage(page, offset, CLAIM_PAGE_SIZE, rows.length, total, true)) {
      // #4864 (tests/ui/integration-hardening.mjs): first-page observations
      // can stand alone without a cursor. Never extend a verified prefix.
      if (!offset) {
        status = result?.status;
        if (usable && consistentRows(page, offset, CLAIM_PAGE_SIZE, rows.length)) value.push(...rows);
      }
      return finish();
    }
    status = pageStatus(status, result.status);
    total = page.total ?? total;
    value.push(...rows.slice(0, MAX_CANONICAL_ITEMS - value.length));
    if (result.completeness !== 'complete' || result.truncated === true) completeness = 'partial';
    if (options.signal?.aborted) return finish();
    if (page.next === null && offset + rows.length === value.length) return finish(completeness);
    offset = page.next;
  }
  // REG-CLAIM-PREFIX (tests/fe-sweep-r1-track-03.test.mjs): the 5,001st
  // finding is outside the display budget. A repeat scan cannot reveal it.
  return completeness === 'complete' && total > value.length
    ? { ...finish(), displayLimited:true, total } : finish();
}

export async function loadCanonicalStrings(queries, snapshot, filter = {}, options = {}, resumeCursor = null, onProgress = null, previous = null) {
  const value = [];
  let offset = 0;
  let pages = 0;
  let completeness = 'complete';
  let status = null;
  let lastPage = null;
  let epochReset = false;
  // REG-CONTINUE-PREFIX (tests/partial-reason.test.mjs): the first
  // response at the same (0,1,1) must keep the visible verified row.
  const partial = () => previous ?? { value, completeness:'partial', status:status ?? { canContinue:false }, page:lastPage };
  while (true) {
    if (pages >= MAX_CANONICAL_PAGES || value.length >= MAX_CANONICAL_ITEMS) {
      return { ...partial(), displayLimited:completeness === 'complete' };
    }
    const pageOptions = options?.continueScan === true
      ? (offset === 0 ? options : { ...options, continueScan:false })
      : options;
    const requested = offset === 0 && typeof filter?.text === 'string' && filter.text.trim() && !options.continueScan;
    const pageRequest = { offset, limit:STRING_PAGE_SIZE };
    let result;
    try {
      result = await queries.strings(snapshot, filter, pageRequest,
        requested ? { ...pageOptions, completeScan:true } : pageOptions);
    } catch (error) {
      if (lastPage && !staleSnapshot(error) && error?.name === 'AbortError') return partial();
      // #10201: discovery can update symbols while a scan commits its next
      // batch. Read back the committed cursor once before requesting more.
      // Later pages must restart together to avoid mixing snapshots.
      if (!staleSnapshot(error) || offset || !options.continueScan || !resumeCursor ||
          options.signal?.aborted || typeof queries.snapshot !== 'function') throw error;
      snapshot = await queries.snapshot({ signal:options.signal });
      result = await queries.strings(snapshot, filter, pageRequest, { ...pageOptions, continueScan:false });
      const cursor = result?.status?.cursor;
      // If validation failed before the batch ran, let the bounded outer
      // retry deliver the original click. Never resume across a reset.
      if (result?.status?.canContinue && !result.status.epochReset && cursor &&
          cursor.regionIndex === resumeCursor.regionIndex && cursor.byteOffset === resumeCursor.byteOffset &&
          cursor.acceptedInRegion === resumeCursor.acceptedInRegion) throw error;
    }
    const rows = result?.value;
    const page = result?.page;
    // REG-STRING-PREFIX: a refresh replaces rows, count and cursor together.
    // A missing response must leave the old one-row page intact.
    const usable = validRows(rows, STRING_PAGE_SIZE);
    const matched = result?.status?.matchedCount;
    const consistentCount = usable && (matched == null || (Number.isSafeInteger(matched) &&
      matched >= offset + rows.length && (page?.total == null || matched === page.total)));
    if (!consistentCount) return partial();
    const standalone = !validPage(page, offset, STRING_PAGE_SIZE, rows.length, offset ? lastPage?.total : null);
    if (standalone && (lastPage || !consistentRows(page, offset, STRING_PAGE_SIZE, rows.length))) return partial();
    // REG-CURSOR-ORDER (tests/partial-reason.test.mjs): alternating
    // (byte, accepted) = (1,1) and (2,0) must stop before replacing (1,1).
    // Only moving to a new region allows either local coordinate to reset.
    const cursor = result.status?.cursor;
    let advanced = false;
    if (!offset && options.continueScan && validCursor(resumeCursor) && validCursor(cursor) && !result.status.epochReset) {
      const region = cursor.regionIndex - resumeCursor.regionIndex;
      const bytes = (cursor.byteOffset ?? 0) - (resumeCursor.byteOffset ?? 0);
      const accepted = (cursor.acceptedInRegion ?? 0) - (resumeCursor.acceptedInRegion ?? 0);
      if (region < 0 || (!region && (bytes < 0 || accepted < 0))) return partial();
      advanced = region > 0 || bytes > 0 || accepted > 0;
    }
    // REG-CURSOR-STALLED (tests/partial-reason.test.mjs): a repeated
    // (0,1,1) or missing cursor cannot replace a verified continuable batch.
    if (!offset && (previous || lastPage) && !result.status?.epochReset) {
      const terminal = !standalone && (result.completeness === 'complete' ||
        (result.completeness === 'partial' && result.status?.canContinue === false));
      if (!terminal && !advanced) return partial();
    }
    previous = null;
    if (!offset) value.length = 0;
    value.push(...rows.slice(0, MAX_CANONICAL_ITEMS - value.length));
    status = !offset && result.completeness === 'complete' ? result.status ?? null : pageStatus(status, result.status);
    // REG-RESET-NOTICE (tests/partial-reason.test.mjs): true on page
    // one, false on page two still explains why the old cursor was lost.
    epochReset ||= result.status?.epochReset === true;
    if (epochReset) status = {...status, epochReset:true};
    // REG-STANDALONE-STATUS (tests/partial-reason.test.mjs): a missing
    // page still carries 2/5 regions and budget-exhausted. Only a valid
    // scan cursor can enable continuation, independent of page metadata.
    if (standalone) {
      status = {...status, canContinue:status?.canContinue === true && validCursor(cursor)};
      return partial();
    }
    if (result.completeness !== 'complete' && (!status || (status.canContinue && !validCursor(result.status?.cursor)))) {
      status = { ...status, canContinue:false };
    }
    lastPage = page;
    if (options.signal?.aborted) return partial();
    const next = page.next;

    // REG-STRINGS-DRAIN (tests/fe-sweep-r1-track-03.test.mjs): one click
    // stopped at 3/15. Even a zero-hit 64 MiB region advances by prefix.
    // Refresh only page zero until the cursor stops, then page the final
    // table once. Scan batches must not consume the display page budget.
    if (advanced && result.completeness === 'partial' && status.canContinue === true) {
      resumeCursor = cursor;
      onProgress?.(status);
      await new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: yield to cancellation and rendering
      if (options.signal?.aborted) return partial();
      continue;
    }
    pages += 1;
    if (result.completeness !== 'complete') completeness = 'partial';
    if (next === null && offset + rows.length === value.length) return { value, completeness, status, page };
    offset = next;
  }
}

// The claim adapter falls back to the generic "Finding" when its source row
// has no title; a finding row still carries the text it found (a path, a
// string), which says far more.
function claimTitle(claim) {
  if (claim?.source?.structuralOnly) return text('構造候補', 'Structural lead');
  const localized = ja() ? claim?.source?.goal?.ja : claim?.source?.goal?.en;
  if (localized && !claim.source.title && !claim.source.label) return String(localized);
  const title = String(claim?.title ?? '');
  const found = claim?.source?.text;
  return title === 'Finding' && typeof found === 'string' && found.trim() ? found : title;
}

function inCodeRegion(app, address) {
  const region = regionContainingAddress(app.store?.get?.('regions') || [], address);
  return !!region?.exec;
}

/*
 * Background discovery can advance the analysis between taking a snapshot and
 * querying it; opening the first function right after a file loaded used to
 * end on "analysis-product-snapshot-stale". Re-read the snapshot and retry.
 */
async function withCurrentSnapshot(queries, signal, operation, attempts = 3) {
  for (let attempt = 1; ; attempt++) {
    const snapshot = await queries.snapshot({ signal });
    try {
      return await operation(snapshot);
    } catch (error) {
      // REG-OVERVIEW-PAGE: while the file is still being indexed, a file-wide
      // pass ends with RECOGNITION_INPUTS_CHANGED (js/analysis/demand-driven-runtime.js),
      // which is the same news: read it again, a few times.
      const moved = staleSnapshot(error) || error?.code === 'RECOGNITION_INPUTS_CHANGED';
      if (!moved || attempt >= attempts || signal?.aborted) throw error;
    }
  }
}

// Reading a function meets the same moving snapshot, without one of its own.
// The background pass can advance several times in a second.
async function retryStale(operation, signal, attempts = 6) {
  for (let attempt = 1; ; attempt++) {
    try { return await operation(); } catch (error) {
      if (!staleSnapshot(error) || attempt >= attempts || signal?.aborted) throw error;
      await new Promise(resolve => setTimeout(resolve, 60 * attempt)); // clock-ok: let the publication settle
    }
  }
}

const CLASSIFICATION_LABELS = {
  APPLICATION:['アプリ独自のコード', 'Application code'],
  SYSTEM:['OS（システム）のコード', 'System code'],
  RUNTIME:['ランタイムのコード', 'Runtime code'],
  SDK:['SDK のコード', 'SDK code'],
  LIBRARY:['ライブラリのコード', 'Library code'],
  GENERATED:['コンパイラが作ったコード', 'Compiler-generated code'],
  UNKNOWN:['まだ分類できません', 'Not classified yet'],
};
const STARTER_LABELS = {
  entrypoint:['エントリポイント', 'Entry point'],
  crypto:['暗号・ハッシュ処理または定数表参照の候補', 'Possible crypto, hashing or table lookup'],
  obfuscated:['難読化パターン', 'Obfuscation pattern'],
  rmw:['アトミック更新（RMW）', 'Atomic update (RMW)'],
  library:['ライブラリ関数', 'Library function'],
  app_logic:['アプリ固有の処理候補', 'App logic candidate'],
};
const EVIDENCE_LABELS = {
  'custom-objc-type':['独自の Objective-C 型を使う', 'uses an app-defined Objective-C type'],
  'custom-swift-type':['独自の Swift 型を使う', 'uses an app-defined Swift type'],
  'app-specific-string':['アプリ独自の文字列を使う', 'uses an app-specific string'],
  'state-writes':['状態を書き換える', 'writes state'],
  'application-entry-path':['アプリの処理から呼ばれる', 'reached from application code'],
  'not-known-vendor':['既知のライブラリではない', 'not a known vendor library'],
  'uses-runtime-api':['ランタイム API を使う', 'uses runtime APIs'],
  'compiler-generated-name':['コンパイラが付けた名前', 'compiler-generated name'],
  'runtime-symbol-name':['ランタイムの関数名', 'runtime symbol name'],
  'semantic-write-threshold':['しきい値で値を書き換える', 'threshold-guarded write'],
};
const REFINEMENT_LABELS = {
  'semantic-evidence-confirmed-classification':['意味解析でも同じ分類になりました', 'semantic evidence confirmed the classification'],
  'semantic-evidence-refined-classification':['意味解析で分類を修正しました', 'semantic evidence refined the classification'],
  'semantic-evidence-unavailable':['意味解析の根拠はまだありません', 'no semantic evidence yet'],
};

function labelFrom(table, value) {
  const key = String(value ?? '');
  const entry = Object.hasOwn(table, key) ? table[key] : null;
  return entry ? text(entry[0], entry[1]) : key;
}
function classificationLabel(value) { return labelFrom(CLASSIFICATION_LABELS, value || 'UNKNOWN'); }
function refinementLabel(value) { return value ? labelFrom(REFINEMENT_LABELS, value) : ''; }

/**
 * Consolidates completeness + evidence level into a single non-contradictory
 * status badge (avoids conflicting dual labels like "可能性が高い / 一部のみ").
 */
export function formatAnalysisStatus(completeness, classification = null) {
  const key = String(completeness || '').toLowerCase();
  const clsKey = classification != null ? String(classification).trim().toUpperCase() : null;
  let badgeKey = 'unverified';
  let label = text('未確認', 'Unverified');
  if (key === 'complete') {
    if (clsKey === 'UNKNOWN') {
      badgeKey = 'unverified';
      label = text('解析完了・コードの出所は不明です', 'Analysis complete. Code origin unknown.');
    } else {
      badgeKey = 'confirmed';
      label = text('確認済み', 'Confirmed');
    }
  } else if (key === 'partial') {
    badgeKey = 'likely';
    label = clsKey === 'UNKNOWN'
      ? text('一部を解析・コードの出所は不明です', 'Partial analysis. Code origin unknown.')
      : text('一部のみ確認（可能性が高い）', 'Partially verified (likely)');
  } else if (key === 'unsupported') {
    badgeKey = 'unverified';
    label = text('未対応', 'Unsupported');
  }
  const badge = h('span', `evidence-badge evidence-${badgeKey}`, label);
  badge.dataset.evidence = badgeKey;
  badge.dataset.certainty = clsKey === 'UNKNOWN' ? 'unknown' : verdictCertainty(badgeKey);
  badge.setAttribute('aria-label', label);
  return { key: badgeKey, label, badge };
}
function evidenceList(items) {
  return (Array.isArray(items) ? items : []).map((item) => {
    const raw = String(item);
    if (Object.hasOwn(EVIDENCE_LABELS, raw)) return labelFrom(EVIDENCE_LABELS, raw);
    const [kind, ...rest] = raw.split(':');
    const detail = rest.join(':');
    if (kind === 'signature-hint' && detail) return text(`既知の関数に似ている: ${detail}`, `signature hint: ${detail}`);
    if (kind === 'signature' && detail) return text(`既知の関数と一致: ${detail}`, `known signature: ${detail}`);
    if (kind === 'system-library' && detail) return text(`システムライブラリ: ${detail}`, `system library: ${detail}`);
    if (kind === 'vendor' && detail) return text(`ライブラリ: ${detail}`, `library: ${detail}`);
    return raw;
  }).join(text('、', ', '));
}

function confidenceText(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1 ? `${Math.round(value * 100)}%` : null;
}

function prepareRouteShell(appRoot, routeHost, route) {
  appRoot.classList.toggle('ui-code-route', route.route.id === 'code');
  appRoot.classList.toggle('ui-screen-route', route.route.id !== 'code');
  const activeNavId = primaryNavOwner(route.route.id);
  for (const button of appRoot.querySelectorAll('.ui-bottom-nav [data-route-id]')) {
    button.setAttribute('aria-current', button.dataset.routeId === activeNavId ? 'page' : 'false');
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

function renderCanonicalFunctionOverview(app, router, route, meta, queries) {
  const address = safeNonNegativeBigInt(route.params.address);
  if (address == null) {
    const s = screen(text('関数', 'Function'), { id:'function' });
    s.body.append(errorState(text('関数アドレスが不正です', 'Invalid function address'), String(route.params.address || '')));
    return { root:s.root };
  }
  app.setUiResume?.({ lastFunctionTab: 'overview' });
  if (!app.store?.get?.('fileInfo')) {
    const s = screen(text('関数', 'Function'), { id:'function', subtitle:addressText(address) });
    s.body.append(renderBinaryUnboundCard(app));
    return { root:s.root };
  }
  const actions = h('div', 'ui-screen-actions');
  const starBtn = makeStarButton(app, address, currentFunctionName(app, address));
  const unsubBookmarks = app.bookmarks?.subscribe?.(() => starBtn._syncStar?.()) || null;
  actions.append(starBtn, uiButton('•••', {
    icon: 'more', iconOnly: true,
    cls: 'ui-icon-action',
    ariaLabel: text('関数の操作', 'Function actions'),
    onClick: (e) => {
      const r = e.currentTarget.getBoundingClientRect();
      const assistant = window.__hexAi;
      menu(functionActionMenuItems(app, address, { assistant, anchor: { x: r.left + r.width / 2, y: r.bottom + 4 } }), r.left + r.width / 2, r.bottom + 4);
    },
  }));
  const s = screen(currentFunctionName(app, address), { id:'function', subtitle:addressText(address), actions });
  s.heading.title = app.symbols?.nameAt?.(address) || s.heading.textContent;
  markMission(app, 'open-function', address);
  const libInfo = libraryInfoAt(app, address);
  if (isFoldable(libInfo)) {
    s.body.append(h('p', 'ui-hint ui-library-note', text(
      `ライブラリ: ${libInfo.vendor}（${libraryKindLabel(libInfo.kind, true)}）`,
      `Library: ${libInfo.vendor} (${libraryKindLabel(libInfo.kind, false)})`,
    )));
  }
  let unsubNotes = null;
  let overviewDisposed = false;
  const syncLiveName = () => {
    if (overviewDisposed) return;
    const liveName = currentFunctionName(app, address);
    if (s.heading) {
      s.heading.textContent = liveName;
      s.heading.title = app.symbols?.nameAt?.(address) || liveName;
    }
    updateScreenTitle(s.root);
    router.setCurrentLabel?.(liveName);
    inferredLabel.sync();
  };
  const bindNotesSub = () => {
    if (typeof unsubNotes === 'function') { unsubNotes(); unsubNotes = null; }
    unsubNotes = app.notes?.subscribe?.(syncLiveName) || null;
  };
  const onNotesAttached = () => { if (!overviewDisposed) { bindNotesSub(); syncLiveName(); } };
  // Notes can notify before the symbol index has applied the edit. Follow
  // the post-rename event too, including undo/redo and bulk name changes.
  const onSymbolRenamed = (e) => {
    const detail = e?.detail || {};
    if (overviewDisposed || (!detail.bulk && safeNonNegativeBigInt(detail.addr) !== address)) return;
    syncLiveName();
  };
  const tabbar = tabs(FUNCTION_TABS, 'overview', (next) => router.navigate(functionTabPath(address, next), { replace: next !== 'assembly' }), { panelId:'ui-function-panel', label:text('関数の表示', 'Function views') });
  placeWorkspaceTabs(s, tabbar);
  const content = tabPanel(tabbar, 'ui-workspace-content');
  content.append(loadingState(text('関数を読んでいます…', 'Reading the function…')));
  s.body.append(content);

  const inferredLabel = mountInferredLabel(app, s, address);
  bindNotesSub();
  document.addEventListener('hex:notes-attached', onNotesAttached);
  document.addEventListener('hex:symbol-renamed', onSymbolRenamed);

  const signal = signalOf(meta);
  // REG-OVERVIEW-PAGE (tests/ui/function-overview.browser.mjs): the overview
  // waited for the classification, a pass over the whole file, behind a
  // spinner, and then showed five counts in a column beside an empty page.
  // What the function does and its lists come from its own instructions and the
  // index, so they stand at once; the classification fills its row when ready.
  const page = h('div', 'ui-overview');
  const about = h('section', 'ui-overview-about');
  const facts = h('dl', 'ui-overview-facts');
  const origin = h('section', 'ui-overview-origin');
  const relations = h('div', 'ui-overview-relations');
  page.append(about, facts, origin, relations);
  const live = () => !overviewDisposed && !signal?.aborted;

  const drawAbout = (local) => {
    const summary = local?.beginnerSummary;
    const inferred = summary?.technicalDetails?.certainty === 'inferred';
    const headline = String(summary?.headline || text('この関数の役割は不明です。', 'What this function does is unknown.'));
    const title = h('h2', 'ui-overview-headline', headline.replace(/^(?:推定：|Inferred: )/, ''));
    const line = h('div', 'ui-overview-headline-row');
    if (inferred) line.append(h('span', 'ui-inferred-state', text('推定', 'Inferred')));
    else line.dataset.certainty = 'unknown';
    line.append(title);
    if (inferred) line.append(noteButton(text('呼び出す関数、使っている文字列、命令の形から推定した説明です。', 'Worked out from the functions it calls, the texts it uses and the shape of its instructions.'), { label:text('この説明の根拠', 'How this was worked out') }));
    about.replaceChildren(line, ...(Array.isArray(summary?.whatItDoes) ? summary.whatItDoes : []).slice(0, 3).map(words => h('p', null, String(words))));
  };
  const drawFacts = (local, counted) => {
    const range = app.program?.functionRange?.(address);
    const start = local?.startAddress ?? range?.start, end = local?.endAddress ?? range?.end;
    const size = start != null && end != null && end > start ? Number(BigInt(end) - BigInt(start)) : 0;
    const read = local?.model?.facts;
    const instructions = local?.instructions ?? counted?.instructions ?? null;
    const blocks = counted?.blocks ?? local?.model?.basicBlocks?.length ?? null;
    const unknown = unknownResult(text);
    const partial = !!local && (local.truncated === true || local.completeness?.complete === false);
    // A count of the part that was read is not the count of the function.
    const count = value => value == null ? unknown : Number(value).toLocaleString() + (partial ? '+' : '');
    const registers = Array.isArray(local?.argRegs) ? local.argRegs : null;
    const arm64 = local?.architectureId === 'arm64';
    const rows = [
      [text('アドレス', 'Address'), addressText(address), true],
      [text('サイズ', 'Size'), size ? (local?.completeness?.provenEnd === false ? '~' : '') + size.toLocaleString() + ' B' : unknown],
      [text('命令', 'Instructions'), count(instructions)],
      [text('ブロック', 'Blocks'), blocks == null ? unknown : formatBlockCount(blocks, { instructions, size })],
      ...(read ? [
        [text('分岐', 'Branches'), count(read.conditionals)],
        [text('ループ', 'Loops'), count(read.loops)],
      ] : []),
      ...(local?.frameBytes != null ? [[text('スタック', 'Stack'), Number(local.frameBytes).toLocaleString() + ' B']] : []),
      ...(registers ? [[text('引数', 'Arguments'), !registers.length ? text('なし', 'None') : arm64 ? registers.map(n => 'x' + n).join(' ') : String(registers.length), arm64 && registers.length > 0]] : []),
    ];
    facts.replaceChildren(...rows.map(([label, value, mono]) => {
      const fact = h('div');
      const data = h('dd', mono ? 'mono' : null, value);
      if (value === unknown) data.dataset.certainty = 'unknown';
      fact.append(h('dt', null, label), data);
      return fact;
    }));
  };
  const originLine = (label, ...nodes) => {
    const line = h('div', 'ui-overview-line');
    const body = h('div', 'ui-overview-value');
    body.append(...nodes.filter(Boolean));
    line.append(h('h3', null, label), body);
    return line;
  };
  const drawOrigin = (result) => {
    const lines = [];
    const raw = app.symbols?.nameAt?.(address);
    if (raw && raw !== prettyName(raw)) lines.push(originLine(text('元のシンボル名', 'Original symbol'), h('code', 'mono', raw)));
    if (!result) {
      lines.push(originLine(text('役割の分類', 'Role classification'), h('span', 'ui-overview-wait', text('確認しています…', 'Checking…'))));
      origin.replaceChildren(...lines);
      return;
    }
    const value = result.value || {};
    const roleClass = value.classification || 'UNKNOWN';
    const role = listRow({
      title:classificationLabel(value.classification),
      badge:roleClass === 'UNKNOWN' ? null : resultBadge('likely', text),
    });
    role.classList.add('ui-role-summary');
    const reasons = h('div', 'ui-role-reasons', evidenceList(value.evidence) || text('十分な分類根拠がありません', 'Not enough classification evidence'));
    const confidence = value.confidenceCertainty === 'unknown' ? null : confidenceText(value.confidence);
    const score = h('span', null, text('確からしさ ', 'Confidence ') + (confidence ?? unknownResult(text)));
    score.dataset.certainty = confidence == null ? 'unknown' : 'confirmed';
    reasons.append(score);
    // How the two passes agreed is a remark on the class, not a list under it.
    const passes = [];
    if (value.base) passes.push(text('基本の分類: ', 'Base classification: ') + classificationLabel(value.base.classification) + text('（', ' (') + resultBadge(baseClassificationBadge(value, result), text).textContent + text('）', ')'));
    if (value.refinement && value.refinementReason) passes.push(text('意味解析による確認: ', 'Semantic refinement: ') + refinementLabel(value.refinementReason));
    const why = noteButton(passes, { label:text('分類の根拠', 'Why this class') });
    if (roleClass === 'UNKNOWN') why.querySelector('.ui-note-popover')?.prepend(reasons);
    const status = formatAnalysisStatus(result.completeness, roleClass);
    lines.push(roleClass === 'UNKNOWN'
      ? originLine(text('解析の完了度', 'Completeness'), status.badge, why)
      : originLine(text('役割の分類', 'Role classification'), role, why, reasons));
    if (roleClass !== 'UNKNOWN') lines.push(originLine(text('解析の完了度', 'Completeness'), status.badge));
    // Nothing inferred has no line of its own.
    const systems = (value.subsystems || []).slice(0, 5);
    if (systems.length) lines.push(originLine(text('関連サブシステム', 'Subsystems'), ...systems.map(item => {
      const line = h('div', 'ui-overview-system');
      line.append(h('span', null, item.subsystem), h('span', 'ui-overview-more',
        [evidenceList(item.evidence), text('確からしさ ', 'confidence ') + (confidenceText(item.confidence) ?? unknownResult(text))].filter(Boolean).join(text('、', ', '))));
      return line;
    })));
    origin.replaceChildren(...lines);
  };
  let local = null;
  /** The relationships already indexed for this file, and nothing that is not. */
  let related = '';
  const drawRelations = () => {
    const indexed = app.program?.functionRange?.(address);
    // The index knows where _apply_damage starts, not where it ends; reading
    // its instructions found the end.
    const range = indexed && { start:indexed.start, end:indexed.end ?? (local && !local.truncated ? local.endAddress : null) };
    const endProven = indexed?.end != null || local?.completeness?.provenEnd === true;
    if (!range) {
      const ready = app.store?.get?.('programReady') === true || !!app.program;
      relations.replaceChildren(h('p', 'ui-overview-wait', ready ? text('呼び出し関係は不明です。', 'Callers and callees: Unknown.')
        : text('ファイルの索引ができると、呼び出し元と呼び出し先が出ます。', 'Callers and callees appear when the file is indexed.')));
      return;
    }
    // A wide window has the height for a table; a phone gets the first few.
    const most = globalThis.matchMedia?.(WIDE_WINDOW)?.matches ? 24 : 5;
    const sections = [];
    const section = (cls, label, rows, more, note = null) => {
      const box = h('section', 'ui-related' + cls);
      const head = h('div', 'ui-related-head');
      head.append(h('h3', null, label), ...(note ? [h('span', 'ui-overview-more', note[0]), noteButton(note[1], { label:note[0] })] : []), ...(more ? [more] : []));
      box.append(head, ...rows);
      sections.push(box);
    };
    // REG-OVERVIEW-WALL (tests/ui/overview-facts.test.mjs): in a file without
    // symbols this screen was 48 rows of sub_… with the same address under
    // each. The texts a function uses say what it does; show them first.
    const strings = stringsUsedIn(app, range);
    const stringRow = item => listRow({
      title:visibleStringText(clipAround(item.text, 80)).text, subtitle:addressText(item.site), mono:true,
      onClick:() => router.navigate(`/code/${item.site.toString()}`),
    });
    if (strings.length) {
      const more = strings.length > most ? uiButton(text(`あと${strings.length - most}件`, `Show ${strings.length - most} more`), { cls:'ui-secondary-action ui-more-strings', onClick:() => {
        const rows = strings.slice(most).map(stringRow);
        more.replaceWith(...rows);
        rows[0]?.focus?.({ preventScroll:true });
      } }) : null;
      section(' ui-related-strings', text('使っている文字列', 'Strings used'), [...strings.slice(0, most).map(stringRow), ...(more ? [more] : [])]);
    }
    const callers = app.program.callersOf?.(address, most + 1) || [];
    const callees = app.program.calleesOf?.(range.start, range.end, most + 1) || [];
    for (const [label, none, found] of [
      [text('呼び出し元', 'Callers'), text('直接呼び出す関数は見つかっていません', 'No direct caller found'), callers],
      [text('呼び出し先', 'Callees'), text('ほかの関数は呼び出していません', 'Calls no other function'), callees],
    ]) {
      // REG-OVERVIEW-CALLER-SITE (tests/ui/function-overview.browser.mjs): the
      // only caller of _apply_damage in the sample is known by its call,
      // 0x100000528, and not by a function start. It was left out here.
      const linked = found.filter(entry => entry.addr != null || (found === callers && entry.site != null));
      const openEnd = found === callees && (!endProven || found.reason === 'function-end-unproven');
      const partial = openEnd || (found.reason && found.reason !== 'query-limit');
      const rows = linked.slice(0, most).map(entry => {
        if (entry.addr == null) return listRow({ title:bookmarkLabel(app, entry.site), subtitle:addressText(entry.site), mono:true,
          onClick:() => router.navigate(`/code/${entry.site.toString()}`) });
        const row = listRow({
          title:currentFunctionName(app, entry.addr), subtitle:relatedSubtitle(app, entry.addr), mono:true,
          onClick:() => router.navigate(functionTabPath(entry.addr, 'overview')),
        });
        row.classList.toggle('is-unnamed', isUnnamed(currentFunctionName(app, entry.addr)));
        return row;
      });
      const empty = h('p', 'ui-overview-wait', partial ? text('見つかっていません', 'None found') : none);
      if (partial) empty.dataset.certainty = 'unknown';
      section('', label, rows.length ? rows : [empty],
        linked.length > most ? uiButton(text('すべて見る', 'Show all'), { cls:'ui-overview-all', onClick:() => router.navigate(functionTabPath(address, 'calls'), { replace:true }) }) : null,
openEnd ? [text('末尾は未確定', 'End not certain'), text('関数の終わりが確定していないため、呼び出し先が足りない可能性があります。', 'The end of this function is not certain, so callees may be missing.')]
          : partial ? [text('一部のみ', 'Partial'), text('ファイルの一部だけを調べた結果です。ほかにもある可能性があります。', 'Only part of the file was searched. There may be more.')] : null);
    }
    // REG-OVERVIEW-BLANK (tests/ui/overview-facts.test.mjs): sub_100004A54
    // uses no text and has no recorded call. Say so once, and offer the code.
    if (!strings.length && !callers.length && !callees.length) section(' ui-related-none', text('次に見る', 'Next'), [
      h('p', 'ui-overview-wait', text('索引には、この関数が使う文字列も、呼び出し元と呼び出し先もありません。', 'The index has no strings, callers or callees for this function.')),
      uiButton(text('疑似Cで読む', 'Read pseudo-C'), { cls:'ui-secondary-action', onClick:() => router.navigate(functionTabPath(address, 'pseudocode')) }),
    ]);
    // The same lists again must not take the focus or a press away.
    const key = sections.map(box => box.textContent).join('\n');
    if (key === related) return;
    related = key;
    relations.replaceChildren(...sections);
  };

  let overviewController = null;
  let classified = null;
  let standing = false;
  const loadOverview = async () => {
    if (overviewDisposed || signal?.aborted) return;
    overviewController?.abort('overview-refreshed');
    const localController = new AbortController();
    overviewController = localController;
    const current = () => live() && !localController.signal.aborted;
    const onParentAbort = () => {
      if (!localController.signal.aborted) localController.abort(signal?.reason || 'route-aborted');
    };
    signal?.addEventListener?.('abort', onParentAbort, { once: true });
    const show = () => {
      if (!current()) return;
      drawAbout(local);
      drawFacts(local, classified?.value?.facts);
      drawOrigin(classified);
      if (!standing) { standing = true; drawRelations(); content.replaceChildren(page); }
    };
    // The instructions of one function are read in a moment. If they are not,
    // the page stands with what the index knows instead of a spinner.
    const late = setTimeout(show, 600); // clock-ok: first paint of what is known
    const reading = typeof app.analyzeFunctionAt !== 'function' ? Promise.resolve()
      : retryStale(() => app.analyzeFunctionAt(address, { signal:localController.signal }), localController.signal)
        .then(result => { local = result; }, () => { /* the classification reports a function that cannot be read */ });
    try {
      await reading;
      show();
      const result = await withCurrentSnapshot(
        queries,
        localController.signal,
        (snapshot) => queries.classification(snapshot, address, { signal: localController.signal }),
        6,
      );
      if (!current()) return;
      classified = result;
      show();
      drawRelations();
    } catch (error) {
      if (!overviewDisposed && !localController.signal.aborted && !signal?.aborted) {
        if (isBinaryUnboundError(error) || !app.store?.get?.('fileInfo')) { standing = false; content.replaceChildren(renderBinaryUnboundCard(app)); }
        else if (standing && !classified) {
          // The rest of the page stands on its own.
          const failed = h('span', 'ui-overview-wait', text('不明です', 'Unknown'));
          failed.dataset.certainty = 'unknown';
          origin.replaceChildren(originLine(text('役割の分類', 'Role classification'), failed,
            noteButton(text('分類を最後まで確認できませんでした。', 'The classification could not be completed.') + ' ' + String(error?.message || error), { label:text('理由', 'Reason') }),
            uiButton(text('再試行', 'Retry'), { cls:'ui-overview-all', onClick:() => { drawOrigin(null); void loadOverview(); } })));
        } else if (!standing) content.replaceChildren(errorState(text('分類を表示できませんでした', 'Could not render classification'), String(error?.message || error)));
      }
    } finally {
      clearTimeout(late); // clock-ok: paired with the timer above
      signal?.removeEventListener?.('abort', onParentAbort);
    }
  };
  // The index is read after the file opens; its lists join the page then.
  const unsubProgram = app.store?.subscribe?.((_state, patch) => {
    if (live() && patch && ('programReady' in patch || 'stringsReady' in patch) && standing) drawRelations();
  }) || null;
  const onAnalysisPropagated = (e) => {
    if (!live()) return;
    const detail = e?.detail || {};
    const affected = Boolean(detail.bulk)
      || (Array.isArray(detail.affectedAddrs) && detail.affectedAddrs.some((a) => safeNonNegativeBigInt(a) === address));
    if (!affected) return;
    syncLiveName();
    if (standing) drawRelations();
    void loadOverview();
  };
  document.addEventListener('hex:analysis-propagated', onAnalysisPropagated);
  void loadOverview();

  return { root:s.root, dispose:() => { overviewDisposed = true; overviewController?.abort('overview-disposed'); if (typeof unsubProgram === 'function') unsubProgram(); document.removeEventListener('hex:analysis-propagated', onAnalysisPropagated); inferredLabel.dispose(); tabbar.disposeScrollStrip?.(); document.removeEventListener('hex:notes-attached', onNotesAttached); document.removeEventListener('hex:symbol-renamed', onSymbolRenamed); if (typeof unsubBookmarks === 'function') unsubBookmarks(); if (typeof unsubNotes === 'function') unsubNotes(); } };
}

export function indexSummary(app) {
  const root = h('div', 'ui-stack auto-index');
  const breakdown = h('p', 'ui-function-breakdown');
  let controller;
  const refreshCounts = async () => {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    breakdown.hidden = !app.symbols?.funcs?.length;
    if (breakdown.hidden) return;
    breakdown.textContent = functionBreakdown(app, null, text);
    try {
      const library = await libraryIndexFor(app, { signal });
      if (!signal.aborted) breakdown.textContent = functionBreakdown(app, library, text);
    } catch (error) {
      if (!signal.aborted && error?.name !== 'AbortError') {
        breakdown.textContent += text(' · 内訳不明', ' · Breakdown unavailable');
      }
    }
  };
  let last = '';
  const update = (state) => {
    const staged = state?.staged;
    const stages = staged?.stages;
    root.hidden = !stages || staged.status === 'idle';
    const functions = getCanonicalCounts(app).functions;
    if (root.hidden) { last = ''; return; }
    if (staged.status === 'error' || Object.values(stages).some(stage => stage?.status === 'error')) {
      if (last !== 'error') root.replaceChildren(
        h('p', 'ui-partial-note', text('索引を作成できませんでした。コードと関数は閲覧できます。', 'Indexing failed. Code and functions are still available.')),
        uiButton(text('索引を再作成', 'Retry indexing'), {
          cls:'ui-secondary-action',
          onClick:() => app.retryIndexing(),
        }),
      );
      last = 'error';
      return;
    }
    const rows = [];
    const labels = {
      names:text('名前のある関数', 'Named functions'), strings:text('文字列', 'Strings'),
      callgraph:text('呼び出し', 'Calls'), goals:text('まず読む関数', 'Read first'),
    };
    for (const [id, title] of Object.entries(labels)) {
      const stage = stages[id];
      if (!stage) continue;
      const count = id === 'callgraph' ? stage.callCount : stage.completed;
      const progress = {
        error:text('失敗', 'Failed'), skipped:text('省略', 'Skipped'), aborted:text('停止', 'Stopped'),
        running:text('作成中…', 'Indexing…'),
      };
      let meta = progress[stage.status] || text('待機中', 'Waiting');
      if (stage.status === 'done' && Number.isFinite(count)) {
        meta = count.toLocaleString();
        // REG-COUNT-GROWING: no share of a total that is still growing, and
        // no second total beside the one above when functions came later.
        if (id === 'names' && stage.total && !functions.inProgress && (!functions.discovered || functions.discovered === stage.total)) {
          const pct = Math.round((count / stage.total) * 100);
          meta += ` / ${stage.total.toLocaleString()} (${pct}%)`;
        }
        if (stage.partial) meta += text('（一部）', ' (partial)');
      }
      rows.push({ title, meta });
    }
    // One short line about the whole-file analysis; its cause is behind the mark.
    let line = null;
    if (staged.overviewRunning && app.classInfoPending?.()) {
      // The results themselves are back; only the class trees are read again.
      line = [text('クラスの情報を読み直しています…', 'Reading the class information again…')];
    } else if (staged.overviewFailed && app.autoReport?.fromStorage && !app.autoReport.report?.wasmAnalysis) {
      line = [text('クラスの情報は未取得', 'Class information is missing'), text('読み直せませんでした。再解析すると戻ります。', 'It could not be read again. Run the analysis again to restore it.')];
    } else if (staged.overviewRunning) {
      line = [text('ファイル全体を解析しています…', 'Analysing the whole file…')];
    } else if (staged.overviewFailed && !app.autoReport) {
      // REG-RESULTS-OVERFLOW (tests/ui/results-screens.browser.mjs): the cause
      // was the value of a row and ran off the right edge of the window.
      line = [text('前回の全体解析は完了していません', 'The last full-file analysis did not finish'), staged.overviewFailure === 'ANALYSIS_SNAPSHOT_STALE'
        ? text('途中で解析データが更新されました。もう一度実行できます。', 'Analysis data changed before the report was ready. You can run it again.')
        : staged.overviewFailure === 'AUTO_WASM_REQUIRED' ? text('必要なWASM処理が動きませんでした。ページを再読み込みしてから、もう一度実行してください。', 'It failed because a required WASM operation did not run. Reload the page, then run it again.')
          : text('途中で失敗しました。もう一度実行できます。', 'It failed on the way. You can run it again.')];
    }
    const file = app.store?.get?.('fileInfo');
    const architecture = app.store?.get?.('architecture');
    const signature = JSON.stringify([file?.name, file?.format, architecture, rows, line]);
    if (signature === last) return;
    last = signature;
    const c = card(file?.name || text('ファイルの索引', 'File index'), {
      subtitle: [file?.format, architecture].filter(Boolean).join(text('、', ', ')),
    });
    c.root.classList.add('rs-file');
    for (const row of rows) c.body.append(listRow(row));
    // Counts belong to the indexing stages. A later scan can find more
    // strings or functions without changing that snapshot.
    const foot = h('p', 'rs-foot', text('索引作成時の件数', 'Counts at indexing'));
    foot.append(noteButton(text('あとの解析で見つかった関数や文字列は、この数に含まれません。', 'Functions and strings that a later analysis finds are not included.')));
    c.root.append(foot);
    if (line) {
      const state = h('p', 'rs-run-state', line[0]);
      if (line[1]) state.append(noteButton(line[1], { warning:true, label:text('理由', 'Reason') }));
      c.root.append(state);
    }
    root.replaceChildren(breakdown, c.root);
  };
  update(app.getAutoAnalysisState?.());
  void refreshCounts();
  const stopCounts = onFunctionIndexChange(app, refreshCounts);
  const stopUpdates = app.subscribeAutoAnalysis?.(update);
  // REG-COUNT-GROWING: the call graph added 21,206 functions within one stage,
  // and this card said 153,492 for three seconds beside 174,698 elsewhere. The
  // library split is not recomputed for a step that the next one replaces.
  const stopSymbols = app.store?.subscribe?.((_state, patch) => {
    if (!patch || !('symbolsGen' in patch || 'symbolsReady' in patch)) return;
    if (!breakdown.hidden && getCanonicalCounts(app).functions.inProgress) {
      controller?.abort();
      breakdown.textContent = functionBreakdown(app, null, text);
    } else void refreshCounts();
    update(app.getAutoAnalysisState?.());
  });
  return { root, dispose() { controller?.abort(); stopCounts(); stopUpdates?.(); stopSymbols?.(); } };
}

// The code a finding is about, or null for data and for findings that recorded none.
function claimCodeSite(app, claim) {
  const site = findingCodeSite(claim, {
    ownerStart:(address) => {
      try { return safeNonNegativeBigInt(app.symbols?.functionAt?.(address)?.start ?? app.symbols?.functionStartAt?.(address)); }
      catch { return null; }
    },
  });
  return site && inCodeRegion(app, site.address) ? site : null;
}

function openClaimCode(app, router, site) {
  const architecture = String(app.store?.get?.('architecture') || '').toLowerCase();
  if (requiresAssemblyView(architecture)) return router.navigate(`/code/${site.address.toString()}`);
  if (site.address === site.functionStart) return router.navigate(functionTabPath(site.functionStart, 'pseudocode'));
  return openAddressInPseudocode(app, router, site.address, { functionStart:site.functionStart });
}

const claimBadge = (claim) => resultBadge(verdictBadge(claim.verdict), text);

/** Name and value type of a field, for the folded technical part. */
function valueType(type, size) {
  const names = { int:['整数', 'Integer'], float:['小数', 'Decimal number'], bool:['真偽値', 'True or false'] };
  const bytes = type?.bytes ?? size;
  const width = bytes ? text(`${bytes} バイト`, `${bytes} bytes`) : '';
  return [Object.hasOwn(names, type?.kind) ? labelFrom(names, type.kind) : '', width].filter(Boolean).join(text('、', ', '));
}

const useSites = (claim) => (Array.isArray(claim.source?.users) ? claim.source.users : [])
  .map((user) => ({ start:safeNonNegativeBigInt(user?.addr), at:safeNonNegativeBigInt(user?.site ?? user?.addr) }))
  .filter(({ start }) => start != null);

/**
 * Everything there is to say about one result, in the order it is needed: the
 * conclusion, its instruction, what to do with it, why, and the rest folded.
 * The page of a finding and the pane beside the list both show this.
 */
function claimDetail(app, router, claim, site, current) {
  const parts = [];
  const nameOf = (address) => currentFunctionName(app, address);
  const target = safeNonNegativeBigInt(claim.address);
  const top = claim.source?.top;
  const subject = claimSubject(claim, nameOf);
  const functionName = site ? nameOf(site.functionStart) : '';
  const conclusion = claimConclusion(claim, { goal:claimTitle(claim), subject, role:siteRole(claim, site), functionName });
  const evidence = claimEvidence(claim);
  parts.push(h('p', 'ui-lead rs-conclusion', conclusion || (evidence.length ? text('下の手がかりから見つけました。', 'Found from the clues below.')
    : text('判定の理由は記録されていません。', 'No explanation was recorded.'))));
  // #10273: this file cannot show a decision a server makes (draws, purchases).
  const caution = serverDecisionNote(claim.source?.goal);
  if (caution) parts.push(h('p', 'ui-hint', caution));
  const openAssembly = (address) => router.navigate(`/code/${address.toString()}`);
  if (site) parts.push(codePlate(app, site, { name:functionName, onOpen:() => openAssembly(site.address) }));

  const actions = h('div', 'ui-actions rs-actions');
  // A claim about data (a string, a table) has no function to open;
  // show its bytes instead of a made-up sub_<address> function.
  if (site) actions.append(uiButton(text('コードを開く', 'Open code'), { cls:'ui-primary-action', onClick:() => openClaimCode(app, router, site) }));
  else if (target != null) actions.append(uiButton(text('この場所を開く', 'Open this location'), { cls:'ui-primary-action', onClick:() => openAssembly(target) }));
  // The analysis may name a field without having read the code that uses
  // it; its accesses are then one search away instead of a dead end.
  if (!site && top?.kind === 'field' && top.className && top.field) {
    actions.append(uiButton(text('使う場所を探す', 'Find where it is used'), {
      cls:'ui-primary-action',
      onClick:() => {
        import('../panels.js').then((panels) => { if (current()) panels.showField(app, top.className, top.field); })
          .catch(() => { if (current()) toast(text('使う場所を表示できませんでした。', 'Could not show where it is used.')); });
      },
    }));
  }
  const tools = h('div', 'rs-tools');
  const withTools = (failure, use) => {
    import('../tools.js').then((module) => { if (current()) return use(module); })
      .catch(() => { if (current()) toast(failure); });
  };
  if (site) {
    const cannotOpen = text('編集画面を開けませんでした。', 'Could not open the editor.');
    // The start of a function is not the instruction that holds the value.
    if (site.address !== site.functionStart) {
      tools.append(toolButton(text('書き換える', 'Patch'), 'patch', () => withTools(cannotOpen, async ({ showPatchEditor }) => {
        const { patchStart } = await import('./value-producer.js');
        const start = await patchStart(app, site.address);
        if (!current()) return;
        await showPatchEditor(app, start.address, null, { valueSite:site.address });
      })));
    }
    tools.append(
      toolButton(text('名前', 'Rename'), 'type', () => withTools(cannotOpen, ({ showRename }) => showRename(app, site.functionStart)), text(`${functionName} に名前を付ける`, `Rename ${functionName}`)),
      toolButton(text('メモ', 'Note'), 'report', () => withTools(cannotOpen, ({ showComment }) => showComment(app, site.address)), text(`${addressText(site.address)} にメモを書く`, `Write a note at ${addressText(site.address)}`)),
      saveButton(app, site.functionStart, functionName),
    );
  }
  const preset = reportPreset(claim.source);
  let compare = null;
  if (preset) {
    const file = app.store.get('fileInfo');
    const gen = app.backend?.gen;
    const same = () => current() && gen === app.backend?.gen && file && file === app.store.get('fileInfo');
    const investigate = uiButton(text('個別に調べる', 'Investigate goal'), { cls:'ui-secondary-action', onClick:async () => {
      investigate.disabled = true;
      try {
        const panels = await import('../panels.js');
        if (same()) panels.showCandidates(app, preset);
      } catch {
        if (same()) toast(text('候補を表示できませんでした。', 'Could not show candidates.'));
      } finally {
        investigate.disabled = false;
      }
    } });
    // With code to open, comparing the other candidates is the last step.
    if (!site) actions.append(investigate);
    else compare = investigate;
  }
  if (tools.childElementCount) actions.append(tools);
  if (actions.childElementCount) parts.push(actions);

  const uses = useSites(claim);
  if (uses.length) {
    const list = h('div', 'rs-group rs-uses');
    for (const use of uses.slice(0, 8)) {
      list.append(listRow({ title:nameOf(use.start), subtitle:addressText(use.at), onClick:() => openClaimCode(app, router, { address:use.at, functionStart:use.start }) }));
    }
    parts.push(h('h3', 'rs-label', text('使っている場所', 'Where it is used')), list);
    if (uses.length > 8) parts.push(h('p', 'rs-foot', text(`ほか ${uses.length - 8} か所`, `${uses.length - 8} more places`)));
  }
  if (evidence.length) parts.push(evidenceView(evidence, openAssembly));
  const place = savedPlace(top);
  const tech = technicalDetails([
    [text('クラス', 'Class'), top?.kind === 'function' ? top.owner?.className : top?.className],
    [text('値', 'Value'), top?.field?.name],
    [text('クラス内の位置', 'Offset in the class'), top?.kind === 'field' && top.offset != null ? '+0x' + top.offset.toString(16).toUpperCase() : place?.label],
    [text('型', 'Type'), top?.kind === 'field' ? valueType(top.type, top.size) : ''],
    [text('関数', 'Function'), site ? `${functionName} (${addressText(site.functionStart)})` : ''],
    [text('命令', 'Instruction'), site && site.address !== site.functionStart ? addressText(site.address) : ''],
    [text('文字列の場所', 'Address of the text'), !site && target != null ? addressText(target) : ''],
  ]);
  if (tech) parts.push(tech);
  if (compare) {
    const more = h('div', 'rs-compare');
    more.append(h('span', null, text('ほかの候補も見る', 'See other candidates')), compare);
    parts.push(more);
  }
  return parts;
}

function renderCanonicalClaims(app, router, route, meta, queries) {
  const detailId = route.route.id === 'finding' || route.params?.id != null ? String(route.params.id || '') : null;
  const s = screen(detailId ? text('結果の詳細', 'Finding Detail') : text('結果', 'Results'), {
    id:detailId ? 'finding' : 'results',
  });
  const host = h('div', 'ui-stack');
  if (detailId && !app.store?.get?.('fileInfo')) {
    host.append(renderBinaryUnboundCard(app));
    s.body.append(host);
    return { root:s.root };
  }
  if (!detailId && !app.store?.get?.('fileInfo')) {
    host.append(emptyState(
      text('ファイルを開いてください', 'Open a file to start'),
      text('見つかった結果がここに並びます。', 'Findings appear here.'),
      noFileActions(app, text),
      { icon:'results' },
    ));
    s.body.append(host);
    return { root:s.root };
  }
  host.append(loadingState(text('結果を確認しています…', 'Loading results…')));
  s.body.append(host);

  const signal = signalOf(meta);
  let disposed = false;
  let selectedFinding = null;
  let loadSerial = 0;
  let lastHasReport = false;
  const disposables = [];
  const clearDisposables = () => {
    while (disposables.length) {
      const entry = disposables.pop();
      entry?.dispose?.();
    }
  };
  const resetResults = () => {
    clearDisposables();
    selectedFinding = null;
    if (!detailId) s.heading.textContent = text('結果', 'Results');
  };
  const unsubscribe = onResultSourceChange(app, () => {
    if (disposed || signal?.aborted) return;
    disposed = true;
    resetResults();
    const state = emptyState(unknownResult(text), text('解析が更新されました。結果を開き直してください。', 'Analysis changed. Reopen Results.'));
    state.dataset.certainty = 'unknown';
    host.replaceChildren(state);
  });
  // REG-RESULTS-SAME-REASON (tests/ui/results-screens.browser.mjs): every row
  // said "App logic candidate". What tells one from another is read from the
  // index: the text it uses, who calls it and how long it is.
  const starterFacts = (addr, item, label) => {
    const facts = [];
    if (item.goal && item.goal !== 'app_logic') facts.push(label);
    const end = functionEnd(app, addr);
    const used = end != null ? stringsUsedIn(app, { start:addr, end }, 64)[0]?.text : '';
    if (used) facts.push(text(`「${clipAround(visibleStringText(used).text, 28)}」を使う`, `uses “${clipAround(visibleStringText(used).text, 28)}”`));
    const calls = Number(app.program?.callCountOf?.(addr) || 0);
    if (calls > 0) facts.push(text(`${calls.toLocaleString()} か所から呼ばれる`, calls === 1 ? 'called from 1 place' : `called from ${calls.toLocaleString()} places`));
    const own = app.symbols?.functionAt?.(addr);
    if (own?.end != null && facts.length < 2) facts.push(sizeText(Number(own.end - own.start)));
    // With one fact or none two rows could still read alike; the place never does.
    if (!facts.length && label) facts.push(label);
    if (facts.length < 2) facts.push(addressText(addr));
    return facts.join(text('、', ', '));
  };
  const starterFunctionsCard = () => {
    const staged = app.getAutoAnalysisState?.()?.staged;
    const raw = Array.isArray(staged?.goalCandidatesSummary) && staged.goalCandidatesSummary.length
      ? staged.goalCandidatesSummary
      : (Array.isArray(app.stagedGoalCandidates) ? app.stagedGoalCandidates : []);
    if (!raw.length) return null;
    const c = card(text('まず読む関数', 'Functions to read first'));
    c.root.classList.add('rs-starters');
    for (const item of raw.slice(0, 8)) {
      const addr = safeNonNegativeBigInt(item?.vaHex ?? item?.va ?? item?.addr);
      if (addr == null) continue;
      const title = item?.name ? String(item.name) : currentFunctionName(app, addr);
      // REG-RESULTS-STARTERS (tests/fe-sweep-r1-track-03.test.mjs): cached
      // reasons can be in a previous locale. Use the category for the list
      // and retain any unrecognized provider's explanation verbatim.
      const reason = item.reason ? String(item.reason) : '';
      const label = Object.hasOwn(STARTER_LABELS, item.goal) ? labelFrom(STARTER_LABELS, item.goal) : reason;
      const row = listRow({
        title,
        subtitle: starterFacts(addr, item, label),
        onClick: () => router.navigate(functionTabPath(addr, 'pseudocode')),
      });
      if (reason && reason !== label) row.title = reason;
      c.body.append(row);
    }
    return c.body.childElementCount ? c.root : null;
  };
  const load = async () => {
    const mySerial = ++loadSerial;
    const isCurrentLoad = () => !disposed && !signal?.aborted && mySerial === loadSerial;
    try {
      const result = await withCurrentSnapshot(queries, signal, (snapshot) => loadCanonicalClaims(queries, snapshot, detailId, { signal }));
      if (!isCurrentLoad()) return;
      clearDisposables();
      lastHasReport = Boolean(result.hasReport);
      const claims = result.value || [];
      const partial = result.completeness !== 'complete' || result.truncated === true;
      const unexamined = result.unexamined ?? result.status?.unexamined ?? 0;
      const partialNote = [unexamined > 0
        ? text(`未調査の項目が${unexamined}件あります。`, `${unexamined} goals were not examined.`)
        : text('解析結果は一部のみです。', 'These results are partial.'), ...partialReasons(result.coverage ?? result.status?.coverage)].join(' ');
      // REG-STATE-KEY-NOTE: a finished overview closes its sheet, so say it here.
      const stored = [storedValueNote(result.notes, result.coverageGaps?.storedValues), ...supportingGapNotes(result.coverageGaps),
        // The scans read the code of the opened file, so a finding can name an instruction that was replaced.
        result.hasReport && app.patches?.size > 0 && text('書き換えた命令は、この解析に反映されていません。元のファイルのコードの結果です。',
          'Patched instructions are not part of this analysis. It reads the code of the original file.')].filter(Boolean);
      // REG-RESULTS-AFTER-EDIT (tests/results-after-edit.test.mjs): one patch
      // used to replace thirteen findings by "No full-file results yet". Keep
      // them, say what they are, and leave a new analysis to the reader.
      const beforeEdit = (result.beforeEdit ?? result.status?.beforeEdit) === true;
      const partialNotice = () => {
        const notice = h('div', 'ui-partial-note rs-notice');
        notice.dataset.certainty = 'unknown';
        notice.append(h('strong', null, beforeEdit ? text('編集する前の解析結果です。', 'Results from before your edits.') : text('結果は一部のみ', 'Partial results')),
          h('span', null, beforeEdit ? text('編集した内容は反映されていません。', 'The edits are not reflected.') : text('総件数は不明です。', 'Total: Unknown.')),
          noteButton([partialNote, ...stored], { label:text('一部のみの理由', 'Why the results are partial') }),
          uiButton(text('再解析', 'Run again'), { cls:'ui-secondary-action', onClick:() => runAutomaticAnalysis(app, router) }));
        return notice;
      };
      if (detailId) {
        const claim = claims[0];
        if (!claim) {
          // REG-RESULT-HARDENED: only a complete report can rule out a finding.
          const missing = !partial && result.status?.hasReport === true;
          const state = emptyState(missing ? text('結果が見つかりません', 'Finding not found') : unknownResult(text),
            missing ? text('一覧から選び直してください。', 'Choose a finding from the list.')
              : text('現在の解析では、この結果を確認できません。', 'The current analysis cannot verify this finding.'),
            uiButton(text('結果一覧へ', 'Back to Results'), { cls:'ui-secondary-action', onClick:() => router.navigate('/results') }));
          state.dataset.certainty = missing ? 'confirmed' : 'unknown';
          host.replaceChildren(state);
          return;
        }
        const site = claimCodeSite(app, claim);
        const current = () => !disposed && !signal?.aborted;
        const detail = h('article', 'ui-finding-detail rs-detail');
        const show = () => {
          const head = h('div', 'rs-detail-head');
          head.append(h('h2', 'rs-detail-title', claimTitle(claim)), claimBadge(claim));
          detail.replaceChildren(head, ...claimDetail(app, router, claim, site, current));
        };
        show();
        // A name given from here is the name this page shows.
        document.addEventListener('hex:symbol-renamed', show);
        disposables.push({ dispose:() => document.removeEventListener('hex:symbol-renamed', show) });
        if (!s.head.querySelector('.ui-back-results-btn')) {
          s.head.append(uiButton(text('結果一覧へ', 'Back to Results'), { cls:'ui-secondary-action ui-back-results-btn', onClick:() => router.navigate('/results') }));
        }
        // PR #10239 (issue-bainary-L5-evidence-tab.test.mjs): a confirmed
        // finding can coexist with unknown coverage of the overall report.
        if (partial) host.replaceChildren(partialNotice(), detail);
        else host.replaceChildren(detail);
        return;
      }
      if (!claims.length) {
        resetResults();
        const run = uiButton(result.hasReport ? text('再解析', 'Run again') : text('ファイル全体を解析', 'Run automatic analysis'),
          { cls:'ui-primary-action', onClick:() => runAutomaticAnalysis(app, router) });
        const index = indexSummary(app);
        disposables.push(index);
        const page = h('div', 'rs-page');
        if (partial) {
          const state = emptyState(unknownResult(text), partialNote, run);
          state.dataset.certainty = 'unknown';
          if (stored.length) state.querySelector('.ui-state-title')?.append(noteButton(stored));
          page.append(state, index.root);
        } else if (result.hasReport) {
          const state = emptyState(text('該当する結果はありません', 'No matches'),
            text('別の名前や数値を検索できます。', 'Try a different name or value.'),
            uiButton(text('調べる', 'Investigate'), { cls:'ui-primary-action', onClick:() => router.navigate('/investigate') }));
          if (stored.length) state.querySelector('.ui-state-title')?.append(noteButton(stored));
          page.append(state, index.root);
        } else {
          const starters = starterFunctionsCard();
          const state = emptyState(text('全体解析の結果はまだありません', 'No full-file results yet'), null, run);
          state.insertBefore(h('p', 'ui-state-text', text('HP・お金・広告などの処理をまとめて探し、見つかった場所をここに並べます。', 'Looks for the code behind health, money, ads and more, and lists the places it finds here.')), run);
          page.append(state, index.root);
          if (starters) page.append(starters);
        }
        host.replaceChildren(page);
        return;
      }
      const wide = !!globalThis.matchMedia?.(WIDE_WINDOW)?.matches;
      const currentView = () => isCurrentLoad();
      const nameOf = (address) => currentFunctionName(app, address);
      let pane = null;
      let master = null;
      let start = null;
      // Rows of a long list are made again while it scrolls, so the choice is
      // kept by claim and not by element.
      const isChosen = (claim) => claim.claimId === selectedFinding?.claimId && claim.originSnapshotId === selectedFinding?.snapshotId;
      const markRow = (row, claim) => {
        const chosen = isChosen(claim);
        row.classList.toggle('is-chosen', chosen);
        row.setAttribute('aria-pressed', String(chosen));
      };
      const rowClaims = new WeakMap();
      const choose = (claim) => {
        selectedFinding = { claimId:claim.claimId, snapshotId:claim.originSnapshotId };
        for (const row of master.querySelectorAll('.ui-list-row')) {
          const own = rowClaims.get(row);
          if (own) markRow(row, own);
        }
        const site = claimCodeSite(app, claim);
        const detail = h('article', 'nt-detail rs-detail');
        const head = h('div', 'rs-detail-head');
        head.append(h('h2', 'nt-detail-title rs-detail-title', claimTitle(claim)), claimBadge(claim));
        detail.append(head, ...claimDetail(app, router, claim, site, currentView));
        pane.replaceChildren(detail);
        pane.scrollTop = 0;
      };
      // REG-LEAD-CLUE (tests/ui/workbench-columns.browser.mjs): a bare
      // address gives no reason to open it. BattleCats defense is the
      // function that prints 「波動耐性:%d %d%%」.
      const renderRow = (claim, lead = false) => {
        const site = claimCodeSite(app, claim);
        const row = listRow({
          title:claimTitle(claim),
          subtitle:claimLine(claim, nameOf),
          badge:claimBadge(claim),
          onClick:() => {
            if (!pane) { router.navigate(`/finding/${encodeURIComponent(claim.claimId)}`); return; }
            choose(claim);
            router.capture();
          },
        });
        if (lead) {
          const clue = claimEvidence(claim)[0]?.text;
          if (clue && clue !== claimLine(claim, nameOf)) row.querySelector('.ui-list-row-main')?.append(h('span', 'ui-finding-clue', clue));
        }
        rowClaims.set(row, claim);
        if (pane) markRow(row, claim);
        const wrap = h('div', 'ui-finding-row');
        wrap.append(row);
        // On a phone the button beside the row goes straight to the code; a
        // wide window has that button in the pane.
        if (site && !pane) wrap.append(uiButton(text('コード', 'Code'), {
          cls:'ui-secondary-action ui-finding-code', icon:'code', iconOnly:true,
          ariaLabel:text(`${claimTitle(claim)}のコードを開く`, `Open code for ${claimTitle(claim)}`),
          onClick:() => openClaimCode(app, router, site),
        }));
        return wrap;
      };
      const rowList = (items, { main = false, lead = false } = {}) => {
        if (items.length > 80) {
          const list = new VirtualList({ items, rowHeight:64, ariaLabel:text('解析結果', 'Analysis results'), renderRow:(claim) => renderRow(claim, lead) });
          disposables.push(list);
          return list.root;
        }
        const rows = h('div', main ? 'ui-list ui-findings' : 'ui-list');
        for (const claim of items) rows.append(renderRow(claim, lead));
        return rows;
      };
      const groups = groupReportRows(claims, claim => claim.source);
      const index = indexSummary(app);
      disposables.push(index);
      const n = groups.main.length;
      if (n) s.heading.replaceChildren(text('解析結果', 'Findings') + ' ', h('span', 'ui-result-count', text(n + '件', String(n))));
      else s.heading.textContent = text('未確認の候補（判定不明）', 'Unverified leads · Verdict: Unknown');
      if (wide) {
        pane = h('div', 'nt-split-detail');
        // REG-FINDING-HISTORY (tests/ui/workbench-columns.browser.mjs):
        // HP and Damage both open 0x1000004AC. Back must restore the
        // chosen claim, and another file can reuse the same claim ID.
        // The snapshot that produced the report is compared: a reload gives
        // the same stored report a new current one.
        const saved = selectedFinding ?? meta?.restoredState?.selectedFinding;
        const ordered = [...groups.main, ...groups.candidates, ...groups.references, ...groups.secondary];
        start = ordered.find(claim => claim.originSnapshotId && claim.originSnapshotId === saved?.snapshotId && claim.claimId === saved.claimId) || ordered[0];
        selectedFinding = { claimId:start.claimId, snapshotId:start.originSnapshotId };
        master = h('div', 'rs-master');
      }
      const list = master ?? host;
      host.replaceChildren();
      // REG-AUTO-TIMEOUT (workbench-columns.browser.mjs): a partial
      // report can still contain usable rows. Keep them and offer the
      // same retry as an empty partial report.
      if (result.displayLimited) {
        const shown = claims.length.toLocaleString('en-US'), total = result.total.toLocaleString('en-US');
        host.append(h('p', 'ui-partial-note rs-notice', text(total + '件中' + shown + '件を表示', 'Showing ' + shown + ' of ' + total)));
      } else if (partial) host.append(partialNotice());
      const sections = reportSections(text).filter(([key]) => groups[key].length).map(([key, label]) => {
        const items = groups[key];
        const more = h('details', 'auto-secondary');
        const summary = h('summary', '', label);
        summary.append(h('span', 'rs-count', ' ' + items.length.toLocaleString()));
        more.append(summary);
        const open = () => {
          more.open = true;
          if (more.childElementCount === 1) more.append(rowList(items, { lead:key === 'candidates' }));
        };
        more.addEventListener('toggle', () => { if (!disposed && more.open) open(); });
        return { key, label, items, more, summary, open };
      });
      // REG-RESULT-SECTIONS (tests/ui/workbench-columns.browser.mjs): the folded
      // leads follow the findings. When the findings alone fill the window,
      // nothing on it would point at them, so they are named above as well.
      if (n > (wide ? 8 : 5) && sections.length) {
        const jump = h('div', 'ui-result-jump');
        for (const part of sections) {
          jump.append(uiButton(part.label + ' ' + part.items.length.toLocaleString(), {
            cls:'ui-secondary-action',
            onClick:() => {
              part.open();
              part.summary.focus({ preventScroll:true });
              part.more.scrollIntoView({ block:'start' });
            },
          }));
        }
        list.append(jump);
      }
      if (n) list.append(rowList(groups.main, { main:true }));
      list.append(...sections.map(part => part.more), index.root);
      // What the supporting scans left out is a note about the list, not a result.
      if (!partial && stored.length) {
        const note = h('p', 'rs-foot', text('一部の手がかりは調べていません', 'Some clues were not checked'));
        note.append(noteButton(stored));
        list.append(note);
      }
      if (master) {
        const split = h('div', 'nt-split');
        split.append(master, pane);
        host.append(split);
        choose(start);
        const renamed = () => { const own = claims.find(isChosen); if (own) choose(own); };
        document.addEventListener('hex:symbol-renamed', renamed);
        disposables.push({ dispose:() => document.removeEventListener('hex:symbol-renamed', renamed) });
        const holder = sections.find(part => part.items.some(isChosen));
        holder?.open();
      }
      if (!n && sections[0]?.key === 'candidates') sections[0].open();
    } catch (error) {
      if (isCurrentLoad()) {
        resetResults();
        if (isBinaryUnboundError(error) || !app.store?.get?.('fileInfo')) host.replaceChildren(renderBinaryUnboundCard(app));
        else {
          const state = errorState(text('結果を表示できませんでした。結果は不明です', 'Could not show results. Result: Unknown'), String(error?.message || error));
          state.dataset.certainty = 'unknown';
          host.replaceChildren(state);
        }
      }
    }
  };
  const onReportUpdated = () => {
    if (!disposed && !signal?.aborted) void load();
  };
  const onStageComplete = (event) => {
    if (disposed || signal?.aborted || detailId || lastHasReport) return;
    if (event?.detail?.stage === 'goals') void load();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('hex:auto-report-updated', onReportUpdated);
    document.addEventListener('hex:auto-analysis-stage', onStageComplete);
  }
  void load();
  return {
    root:s.root,
    getState:() => ({ selectedFinding }),
    dispose:() => {
      disposed = true;
      unsubscribe?.();
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('hex:auto-report-updated', onReportUpdated);
        document.removeEventListener('hex:auto-analysis-stage', onStageComplete);
      }
      clearDisposables();
    },
  };
}

function signalOf(meta) {
  const signal = meta && typeof meta === 'object' ? meta.signal : null;
  return signal && typeof signal === 'object' ? signal : undefined;
}

function linkedController(parentSignal) {
  const controller = new AbortController();
  const signal = parentSignal && typeof parentSignal === 'object' ? parentSignal : null;
  if (signal?.aborted) {
    controller.abort(signal.reason);
  } else if (typeof signal?.addEventListener === 'function') {
    const onParentAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onParentAbort, { once:true });
    controller.signal.addEventListener('abort', () => {
      if (typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onParentAbort);
      }
    }, { once:true });
  }
  return controller;
}

// Runs the whole-file overview in its sheet. When that sheet closes while the
// user is still on Results, Results re-queries so the new claims appear.
function runAutomaticAnalysis(app, router) {
  const refresh = () => {
    if (router.current?.route?.id === 'results') router.navigate('/results?run=' + Date.now(), { replace:true });
  };
  return app.openOverview({ onReport: refresh, onPartialClose: refresh });
}

function renderCanonicalStrings(app, router, route, meta, queries) {
  const s = screen(text('索引', 'Explorer'), { id:'explorer' });
  s.root.dataset.scope = 'strings';
  const controls = h('div', 'ui-explorer-controls');
  const scopes = tabs(EXPLORER_SCOPES, 'strings', (id) => router.navigate(`/explorer/${id}`), { panelId:'ui-explorer-panel', label:text('索引の種類', 'Explorer categories') });
  scopes.classList.add('ui-scope-tabs');
  scopes.setAttribute('aria-label', text('索引の種類', 'Explorer categories'));
  for (const button of scopes.querySelectorAll('button')) button.classList.add('ui-scope');
  const search = h('input', 'ui-search-field');
  search.type = 'search';
  plainTextInput(search, { enterKeyHint: 'search' });
  search.placeholder = text('文字列を検索', 'Search strings');
  search.setAttribute('aria-label', text('文字列を検索', 'Search strings'));
  search.value = meta?.restoredState?.query ?? route.query.get('q') ?? '';
  let pendingVirtualState = meta?.restoredState?.virtual ?? null;
  const searchRow = h('div', 'ui-explorer-search-row');
  searchRow.append(search, indexViewButton(app, 'strings'));
  controls.append(tabRail(scopes), searchRow);
  s.body.append(controls);
  let view = readIndexView();
  applyIndexDensity(view);
  const columns = bindIndexColumns(s.root, 'strings', () => view);
  const host = tabPanel(scopes, 'ui-explorer-content');
  s.body.append(host);
  let disposed = false;
  let queryController = null;
  let virtual = null;
  let renderedRow = null;

  // REG-STRINGS-DRAIN (tests/fe-sweep-r1-track-03.test.mjs): at 390 px
  // native.css hides direct status children as redundant table counts.
  // Keep scan progress, actions and failures in their own visible row.
  const scanStatus = (notice) => {
    const row = h('div', 'ui-strings-status');
    row.append(notice);
    return row;
  };
  // REG-INDEX-RESULT-COUNT (tests/fe-sweep-r1-track-03.test.mjs): 12/12
  // regions were read, but neither 142,505 strings nor the hits for "Layer"
  // were stated. The filter that fills the page already counts them.
  const countOf = (result, query) => {
    const count = result.page?.total ?? result.status?.matchedCount;
    if (!Number.isSafeInteger(count)) return null;
    const atLeast = result.page?.total == null;
    return { full:resultCountText(count, text, { query, atLeast }), short:resultCountText(count, text, { atLeast }) };
  };

  let partialRow = null;
  let visibleResult = null;
  const run = async (continueFrom = null) => {
    if (disposed || signalOf(meta)?.aborted) return;
    queryController?.abort('query-replaced');
    if (!app.store?.get?.('fileInfo')) {
      virtual?.dispose(); virtual = null;
      host.replaceChildren(emptyState(
        text('ファイルを開いてください', 'Open a file to start'),
        text('ファイルの中の文字列を検索できます。', 'Search the text inside the file.'),
        noFileActions(app, text),
        { icon:'open' },
      ));
      return;
    }
    queryController = linkedController(signalOf(meta));
    const signal = queryController.signal;
    const filter = { text:search.value.trim() };
    // REG-STRINGS-KEEP-ROWS (tests/fe-sweep-r1-track-03.test.mjs): keep the
    // live list only for the same search. Replacement searches must detach it.
    let onProgress = null;
    if (continueFrom) {
      const controller = queryController;
      const row = partialRow = host.querySelector('.ui-strings-status') ?? scanStatus(h('span'));
      const progress = h('span');
      progress.setAttribute('role', 'status');
      let latest = continueFrom;
      onProgress = status => {
        latest = status;
        const count = status.scannedRegions + '/' + status.totalRegions;
        progress.textContent = text('文字列を走査中 · ' + count + ' 領域', 'Scanning strings · ' + count + ' regions');
      };
      onProgress(continueFrom);
      const stop = uiButton(text('中断', 'Stop'), {
        cls:'ui-secondary-action ui-scan-stop',
        onClick:() => {
          if (disposed || signal.aborted || !stop.isConnected) return;
          controller.abort('user-cancelled');
          const retry = statusNotice([], {
            lead:text('走査を中断しました。表示は一部の結果です。', 'Scan stopped. Results are partial.'),
            actionLabel:text('続きを調べる', 'Continue scanning'),
            onAction:() => {
              if (!disposed && retry.isConnected && queryController === controller && search.value.trim() === filter.text) void run(latest);
            },
          });
          row.replaceChildren(retry);
        },
      });
      const bar = h('div', 'ui-strings-progress');
      bar.append(progress, stop);
      row.replaceChildren(bar);
      if (!virtual) host.replaceChildren(row);
    } else {
      visibleResult = null;
      virtual?.dispose(); virtual = null;
      host.replaceChildren(scanStatus(loadingState(text('文字列を検索しています…', 'Searching string artifact…'))));
    }
    try {
      const loadOpts = continueFrom ? { signal, continueScan:true } : { signal };
      const previous = continueFrom ? visibleResult : null;
      const result = await withCurrentSnapshot(queries, signal, (snapshot) =>
        loadCanonicalStrings(queries, snapshot, filter, loadOpts, continueFrom?.cursor, onProgress, previous));
      if (disposed || signal.aborted) return;
      visibleResult = result;
      if (virtual && result !== previous) {
        pendingVirtualState ??= virtual.getState();
        virtual.dispose();
        virtual = null;
      }
      const items = result.value || [];
      const scanned = Number(result.status?.scannedRegions || 0);
      const total = Number(result.status?.totalRegions || 0);
      const epochReset = Boolean(result.status?.epochReset);
      const epochNote = epochReset
        ? text('解析結果が更新されたため、前回の走査位置を破棄して先頭から再走査しました。', 'Analysis generation changed; the previous scan cursor was discarded. ')
        : '';
      // REG-STRINGS-OPEN (tests/fe-sweep-r1-track-03.test.mjs): the list of a
      // 44 MB app stopped at 1/15 regions until a press, and the engine needs
      // one second for the rest. Show the first rows, then finish behind them.
      const counted = countOf(result, filter.text);
      // REG-STRING-PREFIX: run(null) restarts the initial search forever
      // when a producer returns no status or no usable continuation.
      const canResume = result.status?.canContinue === true && validCursor(result.status.cursor);
      const goesOn = !continueFrom && result.completeness !== 'complete' && canResume && engineRequired(app);
      const buildPartialNotice = () => {
        // A press would abort the scan it asks for.
        if (goesOn) return scanStatus(loadingState(text(`残りを調べています…（${scanned}/${total} 領域）`, `Scanning the rest… (${scanned}/${total} regions)`)));
        const lead = epochNote + (counted ? counted.full + text('。', '. ') : '') + text(
          `一部の結果です（${scanned}/${total} 領域を走査済み）。未走査の領域に該当項目が存在しないとは限りません。`,
          `Partial result: scanned ${scanned}/${total} regions; unscanned regions are not treated as negative evidence.`,
        );
        const hasMoreRegions = scanned < total
          || (Array.isArray(result.status?.unscannedRegions) && result.status.unscannedRegions.length > 0)
          || (Array.isArray(result.status?.partiallyScannedRegions) && result.status.partiallyScannedRegions.length > 0);
        return scanStatus(statusNotice(result.status?.reason || 'partial-strings', /** @type {any} */ ({
          lead,
          ...(hasMoreRegions && canResume ? {
            actionLabel: text('続きを調べる', 'Continue scanning'),
            // REG-STRINGS-DRAIN: starting a run synchronously aborts the
            // previous notice's signal, including queued double-clicks.
            onAction: () => {
              if (signal.aborted || disposed) return;
              pendingVirtualState = null;
              void run(result.status);
            },
          } : {}),
        })));
      };
      // REG-CONTINUE-PREFIX: a stalled first click at (0,1,1) needs
      // a live retry action, without disposing the verified table.
      if (virtual && result === previous) {
        const next = buildPartialNotice();
        if (counted) partialRow.dataset.resultCount = counted.short;
        partialRow.replaceChildren(...Array.from(next.children));
        return;
      }
      if (!items.length) {
        if (goesOn) { void run(result.status); return; } // still searching: the loading row stays
        if (result.completeness === 'complete') {
          // REG-EMPTY-RESET (tests/fe-sweep-r1-track-03.test.mjs): when
          // one row becomes zero after a reset, explain its disappearance.
          host.replaceChildren(emptyState(text('見つかりません', 'Nothing found'), epochNote + text('完全走査済みです。', 'The relevant scope was completely scanned.')));
        } else {
          host.replaceChildren(
            buildPartialNotice(),
            emptyState(
              // REG-STRINGS-EMPTY (tests/fe-sweep-r1-track-03.test.mjs):
              // zero hits after 4/5 regions is only a result for those four.
              text('確認できた範囲に一致する文字列はありません。', 'No matches in the regions checked.'),
              !canResume
                ? null
                : text(`未走査の領域が残っています（${scanned}/${total} 領域を走査済み）。「続きを調べる」で残りを走査できます。`, `There are still unscanned regions (${scanned}/${total} scanned). Use Continue scanning to search remaining regions.`),
            ),
          );
        }
        return;
      }
      const renderRow = (item) => {
        // REG-UI-UNMAPPED-STRINGS: strings from a section that is never loaded
        // (.shstrtab, .strtab) have no memory address; show the file offset
        // and offer no address actions instead of "0x00000001".
        if (isUnmappedFileRegion(item.region)) {
          const model = formatUnmappedStringRowModel(item);
          const row = addressRow(listRow(model));
          const off = unmappedStringFileOffset(item);
          const place = row.querySelector('.ui-list-row-subtitle');
          if (place) { place.title = model.subtitle; place.textContent = off != null ? text('ファイル +0x', 'file +0x') + off.toString(16).toUpperCase() : '—'; }
          return row;
        }
        const bigAddr = safeNonNegativeBigInt(item.addr);
        let rowAction = null;
        if (bigAddr != null) {
          const wrap = h('span', 'ui-row-actions');
          const xrefBtn = refsButton('', () => { void import('../panels.js').then((panels) => panels.showXrefs?.(app, bigAddr)); });
          const star = makeStarButton(app, bigAddr, bookmarkLabel(app, bigAddr), {
            cls: 'ui-icon-action ui-star-btn ui-row-star',
            stopPropagation: true,
          });
          wrap.append(xrefBtn, star);
          rowAction = wrap;
        }
        const shown = visibleStringText(item.text);
        return addressRow(listRow({
          title:shown.text,
          subtitle:shown.suspicious ? `${addressText(item.addr)} · ${text('文字化けの可能性', 'May not be text')}` : addressText(item.addr),
          meta:item.region?.section || item.region?.name || '',
          action:rowAction,
          onClick:bigAddr != null ? () => { void openDataOrXrefTarget(app, router, bigAddr, { region: item.region, label: item.text }); } : null,
        }));
      };
      renderedRow = renderRow;
      virtual = new VirtualList({ items, rowHeight:indexRowHeight(), dense:indexRowHeight() < 44, ariaLabel:text('文字列検索結果', 'String search results'), renderRow });
      const nodes = [];
      if (result.completeness !== 'complete' && !result.displayLimited) {
        nodes.push(partialRow = buildPartialNotice());
        if (counted) partialRow.dataset.resultCount = counted.short;
      } else if (total > 0) {
        // A finished scan is not a warning: muted hint, not the amber partial note.
        const doneNote = buildCanonicalStringsCompleteNote(total, epochNote);
        // REG-STRINGS-DRAIN: 15/15 can be covered even when the list is capped.
        const limitNote = result.displayLimited
          ? text(` 最初の ${items.length} 件のみ表示しています。`, ` Showing only the first ${items.length} matches.`)
          : '';
        const note = h('p', doneNote.className, (counted ? counted.full + ' · ' : '') + doneNote.text + limitNote);
        if (counted) note.dataset.resultCount = counted.short;
        nodes.push(note);
      }
      nodes.push(indexColumns('strings'), virtual.root);
      host.replaceChildren(...nodes);
      if (pendingVirtualState) { virtual.restoreState(pendingVirtualState); pendingVirtualState = null; }
      if (goesOn) void run(result.status);
    } catch (error) {
      if (signal.aborted || disposed) return;
      if (continueFrom && !isBinaryUnboundError(error) && app.store?.get?.('fileInfo')) {
        // The rows found so far stay. Say why the rest is missing, with a way on.
        let pressed = false;
        const failed = statusNotice(continueFrom?.reason || 'partial-strings', /** @type {any} */ ({
          lead:text('残りの領域を調べられませんでした: ', 'Could not scan the remaining regions: ') + String(error?.message || error),
          actionLabel:text('続きを調べる', 'Continue scanning'),
          onAction:() => {
            if (disposed || signal.aborted || pressed) return;
            pressed = true;
            partialRow?.replaceChildren(loadingState(text('残りを調べています…', 'Scanning the rest…')));
            void run(continueFrom);
          },
        }));
        if (partialRow?.parentElement === host) partialRow.replaceChildren(failed); else host.replaceChildren(partialRow = scanStatus(failed));
      } else {
        virtual?.dispose(); virtual = null;
        if (isBinaryUnboundError(error) || !app.store?.get?.('fileInfo')) host.replaceChildren(renderBinaryUnboundCard(app));
        else host.replaceChildren(errorState(text('文字列を検索できませんでした', 'Could not search strings'), String(error?.message || error)));
      }
    }
  };

  // Another row height needs a new list, but not a new search.
  const onViewChanged = (event) => {
    if (disposed) return;
    view = /** @type {any} */ (event).detail || readIndexView();
    columns.apply();
    const old = virtual;
    if (!old || !renderedRow || old.rowHeight === indexRowHeight()) return;
    const state = old.getState();
    virtual = new VirtualList({ items:old.items, rowHeight:indexRowHeight(), dense:indexRowHeight() < 44, ariaLabel:text('文字列検索結果', 'String search results'), renderRow:renderedRow });
    old.root.replaceWith(virtual.root);
    old.dispose();
    virtual.restoreState({ ...state, scrollTop:Math.round(state.scrollTop * virtual.rowHeight / old.rowHeight) });
  };
  document.addEventListener(INDEX_VIEW_EVENT, onViewChanged);
  const indexSearch = bindIndexSearch(search, () => {
    pendingVirtualState = null;
    void run();
  }, 120);
  // REG-STRINGS-DRAIN: IME candidates do not schedule a replacement.
  // Cancelling during composition left the user on a loading screen.
  search.addEventListener('input', event => {
    if (!indexSearch.composing && !event.isComposing) queryController?.abort('query-replaced');
  });
  run();
  return {
    root:s.root,
    getState:() => ({ query:search.value, virtual:virtual?.getState?.() || null }),
    restoreState:(state) => {
      if (virtual) virtual.restoreState(state?.virtual);
      else pendingVirtualState = state?.virtual ?? null;
    },
    dispose:() => { disposed = true; document.removeEventListener(INDEX_VIEW_EVENT, onViewChanged); columns.dispose(); indexSearch.cancel(); queryController?.abort('strings-view-disposed'); virtual?.dispose(); scopes.disposeScrollStrip?.(); },
  };
}

export function formatUnmappedStringRowModel(item) {
  const off = unmappedStringFileOffset(item);
  return {
    title: item?.text ?? '',
    subtitle: off != null
      ? text(`ファイル内 0x${off.toString(16).toUpperCase()}（メモリには読み込まれません）`, `File offset 0x${off.toString(16).toUpperCase()} (not loaded into memory)`)
      : text('メモリには読み込まれません', 'Not loaded into memory'),
    meta: item?.region?.section || item?.region?.name || '',
    action: null,
    onClick: null,
  };
}

export function buildCanonicalStringsCompleteNote(total, epochNote = '') {
  return {
    className: 'ui-hint ui-complete-note',
    text: `${epochNote}${text(`すべての領域（${total}/${total} 領域）を調べ終えました。`, `Completed scanning all ${total}/${total} regions.`)}`,
  };
}

export { renderCanonicalStrings, unmappedStringFileOffset };

/**
 * Route the overview, results/finding and strings screens to the canonical
 * renderers. Called before the router starts (see installHardenedProductUI)
 * so the first route is drawn once; called after it started, it re-renders
 * the current route as before.
 */
export function wrapHardenedRoutes(app, installed) {
  const router = installed?.router;
  if (!router) return installed;
  const originalOnRoute = router.onRoute.bind(router);
  const queries = createProductSurfaceQueries(app);
  const appRoot = document.getElementById('app');
  const routeHost = document.getElementById('ui-route-host');
  if (!appRoot || !routeHost) return installed;

  router.onRoute = (route, meta = {}) => {
    const safeMeta = meta && typeof meta === 'object' ? meta : {};
    const targetOverview = route.route.id === 'function' && (!route.params.tab || route.params.tab === 'overview');
    const targetClaims = route.route.id === 'results' || route.route.id === 'finding';
    const targetStrings = route.route.id === 'explorer' && route.params.scope === 'strings' && !!app.store?.get?.('fileInfo');
    if (!targetOverview && !targetClaims && !targetStrings) return originalOnRoute(route, safeMeta);
    prepareRouteShell(appRoot, routeHost, route);
    const view = targetOverview
      ? renderCanonicalFunctionOverview(app, router, route, safeMeta, queries)
      : targetClaims
        ? renderCanonicalClaims(app, router, route, safeMeta, queries)
        : renderCanonicalStrings(app, router, route, safeMeta, queries);
    routeHost.append(view.root);
    updateScreenTitle(view.root);
    syncRouteNavigation(app, router, route, safeMeta);
    focusRouteHostSoon(routeHost);
    return wrapRouteView(view, routeHost);
  };

  const current = router.current;
  if (current) {
    const targetOverview = current.route.id === 'function' && (!current.params.tab || current.params.tab === 'overview');
    const targetClaims = current.route.id === 'results' || current.route.id === 'finding';
    const targetStrings = current.route.id === 'explorer' && current.params.scope === 'strings';
    if (targetOverview || targetClaims || targetStrings) router._render(current.fullPath, { replace:true, restoredState:null });
  }
  return installed;
}

/**
 * @param {any} app
 * @param {{ beforeStart?: (installed: any) => void }} [options] more route
 *   overrides to install before the first render (the evidence tab).
 */
export function installHardenedProductUI(app, { beforeStart } = {}) {
  return installBaseProductUI(app, {
    beforeStart: (installed) => {
      wrapHardenedRoutes(app, installed);
      if (typeof beforeStart === 'function') beforeStart(installed);
    },
  });
}
