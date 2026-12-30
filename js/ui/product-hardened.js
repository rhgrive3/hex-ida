import { noFileActions } from './no-file-actions.js';
import { isStaleSnapshot as staleSnapshot } from './panels/binary-snapshot.js';
import { prettyName } from '../rtti.js';
import { resultBadge } from './evidence-model.js';
import { onResultSourceChange, unknownResult, verdictCertainty } from './unknown-result-display.js';
import { findingCodeSite } from './finding-site.js';
import { groupReportRows, partialReasons, reportPreset, reportSections, savedPlace, storedValueNote, structuralReason, supportingGapNotes } from './auto-report-view.js';
import { missingText, proofText, reasonText as candidateReason } from '../narrate.js';
import { regionContainingAddress } from '../binary/region-lookup.js';
import { installProductUI as installBaseProductUI, functionActionMenuItems, makeStarButton, bookmarkLabel, syncRouteNavigation, formatBlockCount, isBinaryUnboundError, renderBinaryUnboundCard, safeNonNegativeBigInt, openDataOrXrefTarget, openAddressInPseudocode, requiresAssemblyView } from './product.js';
import { createProductSurfaceQueries, isUnmappedFileRegion, unmappedStringFileOffset } from '../analysis/query/product-surface.js';
import { FUNCTION_TABS, EXPLORER_SCOPES, primaryNavOwner, functionTabPath } from './registry.js';
import { h, uiButton, bindIndexSearch, plainTextInput, screen, card, emptyState, loadingState, errorState, tabs, tabPanel, updateScreenTitle, listRow, VirtualList, scrollStrip, statusNotice, tabRail, placeWorkspaceTabs, focusRouteHostSoon, wrapRouteView, visibleStringText } from './primitives.js';
import { addrHex, clipAround } from '../format.js';
import { engineRequired } from '../core/hex-engine-bridge.js';
import { menu, toast } from '../ui.js';

import { indexRowHeight } from './dense-rows.js';
import { uiRoot } from '../ui-root.js';
import { isJa as i18nIsJa } from '../i18n.js';
import { functionBreakdown, getCanonicalCounts, onFunctionIndexChange, resultCountText } from './canonical-counts.js';
import { libraryIndexFor, libraryInfoAt, isFoldable, libraryKindLabel } from '../analysis/library-code.js';
import { markMission } from './mission.js';
import { WIDE_WINDOW } from './window-size.js';
import { indexColumns } from './index-columns.js';
import { inferredNameAt, workspaceInferredName, inferredGrounds, inferredText, isUnnamed } from './inferred-name.js';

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
      if (!staleSnapshot(error) || attempt >= attempts || signal?.aborted) throw error;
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
  }).join(' · ');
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
    syncInferredName();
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
  content.append(loadingState(text('分類根拠を統合しています…', 'Combining classification evidence…')));
  s.body.append(content);

  // Use the same annotation visibility policy as the other function views.
  let addressRow = null, inferredRows = [];
  let renderedForRow = null, renderedHint = '';
  const syncInferredName = () => {
    if (overviewDisposed || !addressRow) return;
    const inferred = workspaceInferredName(app, address);
    const groundsText = inferred ? inferredGrounds(inferred) : [];
    const label = text('推定名', 'Inferred name');
    const whyLabel = text('推定名の根拠', 'Why this name');
    const key = inferred ? JSON.stringify([inferred.name, label, whyLabel, groundsText]) : '';
    // Do not collapse the explanation for a note edit that did not change it.
    if (renderedForRow === addressRow && renderedHint === key) return;
    renderedForRow = addressRow;
    renderedHint = key;
    for (const node of inferredRows.splice(0)) node.remove();
    if (!inferred) return;
    const name = listRow({ title:label, meta:inferred.name, mono:true });
    name.classList.add('ui-inferred-fact');
    const grounds = h('details', 'ui-raw-symbol ui-inferred-grounds');
    grounds.append(h('summary', null, whyLabel),
      ...groundsText.map(line => h('p', null, line)));
    inferredRows = [name, grounds];
    addressRow.after(name, grounds);
  };
  bindNotesSub();
  document.addEventListener('hex:notes-attached', onNotesAttached);
  document.addEventListener('hex:symbol-renamed', onSymbolRenamed);
  document.addEventListener('hex:wasm-analysis-updated', syncInferredName);

  const signal = signalOf(meta);
  let overviewController = null;
  const loadOverview = async () => {
    if (overviewDisposed || signal?.aborted) return;
    overviewController?.abort('overview-refreshed');
    const localController = new AbortController();
    overviewController = localController;
    const onParentAbort = () => {
      if (!localController.signal.aborted) localController.abort(signal?.reason || 'route-aborted');
    };
    if (signal) {
      if (signal.aborted) {
        onParentAbort();
        return;
      }
      if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    try {
      const result = await withCurrentSnapshot(
        queries,
        localController.signal,
        (snapshot) => queries.classification(snapshot, address, { signal: localController.signal }),
      );
      if (overviewDisposed || localController.signal.aborted || signal?.aborted) return;
      const value = result.value || {};
      const grid = h('div', 'ui-card-grid ui-overview-grid');
      const facts = card(text('基本情報', 'Basic facts'));
      facts.root.classList.add('ui-facts');
      facts.body.append(listRow({ title:text('命令数', 'Instructions'), meta:String(value.facts?.instructions ?? unknownResult(text)) }));
      facts.body.append(listRow({ title:text('ブロック数', 'Basic blocks'), meta:value.facts?.blocks == null ? unknownResult(text) : formatBlockCount(value.facts.blocks, { instructions: value.facts?.instructions, size: value.facts?.size }) }));
      addressRow = listRow({ title:text('アドレス', 'Address'), meta:addressText(address), mono:true });
      facts.body.append(addressRow);
      syncInferredName();
      // The address is in the heading; the size is what the counts leave open.
      if (value.facts?.size > 0) facts.body.append(listRow({ title:text('サイズ', 'Size'), meta:Number(value.facts.size).toLocaleString() + ' B' }));
      const raw = app.symbols?.nameAt?.(address);
      if (raw && raw !== prettyName(raw)) {
        const symbol = h('details', 'ui-raw-symbol');
        symbol.append(h('summary', null, text('元のシンボル名', 'Original symbol')), h('code', 'mono', raw));
        facts.body.append(symbol);
      }
      const roleClass = value.classification || 'UNKNOWN';
      const unifiedStatus = formatAnalysisStatus(result.completeness, roleClass);
      facts.body.append(listRow({
        title: text('解析の完了度', 'Completeness'),
        badge: unifiedStatus.badge,
      }));
      grid.append(facts.root);

      const identity = card(text('役割の分類', 'Role classification'));
      const role = listRow({
        title: classificationLabel(value.classification),
        badge: resultBadge(roleClass === 'UNKNOWN' ? 'unverified' : 'likely', text),
      });
      role.classList.add('ui-role-summary');
      const reasons = h('div', 'ui-role-reasons', evidenceList(value.evidence) || text('十分な分類根拠がありません', 'Not enough classification evidence'));
      const confidence = value.confidenceCertainty === 'unknown' ? null : confidenceText(value.confidence);
      const score = h('span', null, text('確からしさ ', 'Confidence ') + (confidence ?? unknownResult(text)));
      score.dataset.certainty = confidence == null ? 'unknown' : 'confirmed';
      reasons.append(score);
      identity.body.append(role, reasons);
      if (value.base || value.refinement) {
        const diagnostics = h('details', 'ui-diagnostics-disclosure');
        diagnostics.append(h('summary', null, text('分類の内訳', 'Classification details')));
        const diagList = h('div', 'ui-list');
        if (value.base) {
          diagList.append(listRow({
            title:text('基本の分類', 'Base classification'),
            subtitle:classificationLabel(value.base.classification),
            meta:'',
            badge:resultBadge(baseClassificationBadge(value, result), text),
          }));
        }
        if (value.refinement) {
          diagList.append(listRow({
            title:text('意味解析による確認', 'Semantic refinement'),
            subtitle:[refinementLabel(value.refinementReason), evidenceList(value.refinement.evidence)].filter(Boolean).join(' — '),
            badge:resultBadge(result.completeness === 'complete' ? 'confirmed' : 'likely', text),
          }));
        }
        diagnostics.append(diagList);
        identity.body.append(diagnostics);
      }
      if (roleClass === 'UNKNOWN') {
        const disclosure = h('details', 'ui-role-disclosure');
        disclosure.append(h('summary', '', text('分類の詳細', 'Classification details')), identity.root);
        facts.body.append(disclosure);
      } else grid.append(identity.root);

      const subsystems = card(text('関連サブシステム', 'Subsystems'));
      const rows = value.subsystems || [];
      for (const item of rows.slice(0, 5)) {
        subsystems.body.append(listRow({
          title:item.subsystem,
          subtitle:[evidenceList(item.evidence), text('確からしさ ', 'confidence ') + (confidenceText(item.confidence) ?? unknownResult(text))].filter(Boolean).join(' · '),
          badge:resultBadge(item.confidence >= 0.72 ? 'likely' : 'unverified', text),
        }));
      }
      // Nothing inferred is not a card of its own.
      if (rows.length) grid.append(subsystems.root);

      // Read only the relationships already indexed for this binary.
      const range = app.program?.functionRange?.(address);
      if (range) {
        // A wide window has the height for a table; a phone gets the first few.
        const most = globalThis.matchMedia?.(WIDE_WINDOW)?.matches ? 24 : 4;
        const callers = app.program.callersOf?.(address, most) || [];
        const callees = app.program.calleesOf?.(range.start, range.end, most) || [];
        // REG-OVERVIEW-WALL (tests/ui/overview-facts.test.mjs): in a file without
        // symbols this screen was 48 rows of sub_… with the same address under
        // each. The texts a function uses say what it does; show them first.
        const strings = stringsUsedIn(app, range);
        if (strings.length) {
          const used = card(text('使っている文字列', 'Strings used'));
          used.root.classList.add('ui-related', 'ui-related-strings');
          const stringRow = item => listRow({
            title:visibleStringText(clipAround(item.text, 80)).text, subtitle:addressText(item.site), mono:true,
            onClick:() => router.navigate(`/code/${item.site.toString()}`),
          });
          used.body.append(...strings.slice(0, most).map(stringRow));
          if (strings.length > most) {
            const rest = strings.length - most;
            const more = uiButton(text(`あと${rest}件`, `Show ${rest} more`), { cls:'ui-secondary-action ui-more-strings', onClick:() => {
              const rows = strings.slice(most).map(stringRow);
              more.replaceWith(...rows);
              rows[0]?.focus?.({ preventScroll:true });
            } });
            used.body.append(more);
          }
          grid.append(used.root);
        }
        for (const [label, entries] of [[text('呼び出し元', 'Callers'), callers], [text('呼び出し先', 'Callees'), callees]]) {
          const linked = entries.filter(entry => entry.addr != null);
          if (!linked.length) continue;
          const related = card(label);
          related.root.classList.add('ui-related');
          for (const entry of linked) {
            const row = listRow({
              title:currentFunctionName(app, entry.addr), subtitle:relatedSubtitle(app, entry.addr), mono:true,
              onClick:() => router.navigate(functionTabPath(entry.addr, 'overview')),
            });
            row.classList.toggle('is-unnamed', isUnnamed(currentFunctionName(app, entry.addr)));
            related.body.append(row);
          }
          grid.append(related.root);
        }
      }
      // REG-OVERVIEW-BLANK (tests/ui/overview-facts.test.mjs): sub_100004A54
      // uses no text and has no recorded call, and a wide window was blank.
      if (!grid.querySelector('.ui-related')) {
        const none = card(text('文字列と呼び出し', 'Strings and calls'));
        none.root.classList.add('ui-related', 'ui-related-none');
        none.body.append(
          h('p', 'ui-hint', text('索引には、この関数が使う文字列も、呼び出し元と呼び出し先もありません。', 'The index has no strings, callers or callees for this function.')),
          uiButton(text('疑似Cで読む', 'Read pseudo-C'), { cls:'ui-secondary-action', onClick:() => router.navigate(functionTabPath(address, 'pseudocode')) }),
        );
        grid.append(none.root);
      }
      content.replaceChildren(grid);
    } catch (error) {
      if (!overviewDisposed && !localController.signal.aborted && !signal?.aborted) {
        if (isBinaryUnboundError(error) || !app.store?.get?.('fileInfo')) content.replaceChildren(renderBinaryUnboundCard(app));
        else content.replaceChildren(errorState(text('分類を表示できませんでした', 'Could not render classification'), String(error?.message || error)));
      }
    } finally {
      if (typeof signal?.removeEventListener === 'function') {
        signal.removeEventListener('abort', onParentAbort);
      }
    }
  };
  const onAnalysisPropagated = (e) => {
    if (overviewDisposed || signal?.aborted) return;
    const detail = e?.detail || {};
    const affected = Boolean(detail.bulk)
      || (Array.isArray(detail.affectedAddrs) && detail.affectedAddrs.some((a) => safeNonNegativeBigInt(a) === address));
    if (!affected) return;
    syncLiveName();
    void loadOverview();
  };
  document.addEventListener('hex:analysis-propagated', onAnalysisPropagated);
  void loadOverview();

  return { root:s.root, dispose:() => { overviewDisposed = true; overviewController?.abort('overview-disposed'); document.removeEventListener('hex:analysis-propagated', onAnalysisPropagated); document.removeEventListener('hex:wasm-analysis-updated', syncInferredName); tabbar.disposeScrollStrip?.(); document.removeEventListener('hex:notes-attached', onNotesAttached); document.removeEventListener('hex:symbol-renamed', onSymbolRenamed); if (typeof unsubBookmarks === 'function') unsubBookmarks(); if (typeof unsubNotes === 'function') unsubNotes(); } };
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
      callgraph:text('呼び出し', 'Calls'), goals:text('読み始める関数', 'Starting functions'),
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
    if (staged.overviewRunning && app.classInfoPending?.()) {
      // The results themselves are back; only the class trees are read again.
      rows.push({ title: text('クラスの情報', 'Class information'), meta: text('読み直しています…', 'Reading again…') });
    } else if (staged.overviewFailed && app.autoReport?.fromStorage && !app.autoReport.report?.wasmAnalysis) {
      rows.push({ title: text('クラスの情報', 'Class information'), meta: text('読み直せませんでした（再解析すると戻ります）', 'Could not be read again (run the analysis again)') });
    } else if (staged.overviewRunning) {
      rows.push({ title: text('自動解析', 'Automatic analysis'), meta: text('実行中…', 'Running…') });
    } else if (staged.overviewFailed && !app.autoReport) {
      rows.push({ title: text('全体解析レポート', 'Full-file report'), meta: staged.overviewFailure === 'ANALYSIS_SNAPSHOT_STALE'
        ? text('解析データが更新されたため未生成（再実行できます）', 'Analysis data changed before the report was ready (run again)')
        : staged.overviewFailure === 'AUTO_WASM_REQUIRED' ? text('失敗（必要なWASM処理が動きませんでした。ページを再読み込みしてください）', 'Failed (a required WASM operation did not run; reload the page)')
        : text('失敗（再実行できます）', 'Failed (you can run it again)') });
    }
    const file = app.store?.get?.('fileInfo');
    const architecture = app.store?.get?.('architecture');
    const signature = JSON.stringify([file?.name, file?.format, architecture, rows]);
    if (signature === last) return;
    last = signature;
    // Counts belong to the indexing stages. A later scan can find more
    // strings or functions without changing that snapshot.
    const c = card(file?.name || text('ファイルの索引', 'File index'), {
      subtitle: [text('索引作成時の件数', 'Counts at indexing'), file?.format, architecture].filter(Boolean).join(' · '),
    });
    for (const row of rows) c.body.append(listRow(row));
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

function claimReasons(claim) {
  const item = claim.source;
  const reasons = new Set();
  if (item?.structuralOnly && Array.isArray(item.reasons)) {
    for (const reason of item.reasons) {
      reasons.add(reason?.detail?.delegated ? candidateReason(reason) : structuralReason(reason?.code, text));
    }
  }
  const top = item?.top;
  if (top?.className && top.field?.name) reasons.add(top.className + '.' + top.field.name);
  const place = savedPlace(top);
  if (place) {
    reasons.add(text('場所: ', 'Place: ') + place.label);
    if (place.write) reasons.add(text('書き込む命令: ', 'Writing instruction: ') + place.write);
    if (place.storeCall) reasons.add(text('保存する処理を呼ぶ命令: ', 'Calls the code that stores it: ') + place.storeCall);
    for (const entry of top.reasons || []) reasons.add(candidateReason(entry));
  }
  const why = top?.why?.length ? top.why : top?.evidence;
  if (Array.isArray(why)) {
    for (const entry of why) reasons.add(proofText(entry));
  } else if (Array.isArray(item?.best?.reasons)) {
    for (const entry of item.best.reasons) reasons.add(candidateReason(entry));
  }
  if (Array.isArray(item?.missing)) {
    const gap = item.missing.map(missingText).find(Boolean);
    if (gap) reasons.add(gap);
  }
  if (Array.isArray(item?.users)) {
    const n = item.users.length;
    if (n) reasons.add(text(`参照元 ${n} か所`, `${n} references`));
    else if (item.status === 'unreferenced') reasons.add(text('参照元は見つかりませんでした', 'No references found'));
    if (item.xrefsComplete === false) reasons.add(text('参照の調査は一部のみです', 'Reference search incomplete'));
  }
  return [...reasons].filter(Boolean);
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

function claimPlace(app, claim, site) {
  if (site) {
    const at = site.address === site.functionStart ? text('関数', 'Function') : text('命令', 'Instruction');
    return `${currentFunctionName(app, site.functionStart)} · ${at} ${addressText(site.address)}`;
  }
  return claim.address != null ? addressText(claim.address) : '';
}

function operandSpan(operands) {
  const root = h('span', 'asm-reg');
  for (const part of String(operands || '').split(/(#?-?0x[0-9a-f]+|#-?\d+)/i)) {
    if (part) root.append(/^#|^-?0x/i.test(part) ? h('span', 'asm-num', part) : part);
  }
  return root;
}

// The cached listing can show the actual instructions without launching a
// decompilation per result. Never attach code from a neighbouring function,
// an unverified location or a stale edited instruction to a finding.
function findingExcerpt(app, site, lines) {
  const viewer = app.viewer;
  if (!site || site.address === site.functionStart || viewer?.mode !== 'asm' || !viewer.rowOfAddress || !viewer.rowData) return null;
  const row = viewer.rowOfAddress(site.address);
  if (!Number.isSafeInteger(row) || row < 0) return null;
  const excerpt = h('span', 'ui-finding-excerpt mono');
  for (let i = Math.max(0, row - lines + 1); i <= row; i++) {
    const data = viewer.rowData(i);
    if (!data?.mnemonic || data.patched || data.mnemonic === '???' || data.address < site.functionStart) {
      if (i === row) return null;
      continue;
    }
    if (i === row && data.address !== site.address) return null;
    const line = h('span', 'ui-finding-insn');
    line.append(h('span', 'asm-addr', addressText(data.address)), h('span', 'asm-mn', data.mnemonic), operandSpan(data.operands));
    excerpt.append(line);
  }
  return excerpt;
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
  const starterFunctionsCard = () => {
    const staged = app.getAutoAnalysisState?.()?.staged;
    const raw = Array.isArray(staged?.goalCandidatesSummary) && staged.goalCandidatesSummary.length
      ? staged.goalCandidatesSummary
      : (Array.isArray(app.stagedGoalCandidates) ? app.stagedGoalCandidates : []);
    if (!raw.length) return null;
    const c = card(text('読み始める関数', 'Starting functions'), {
      subtitle: text('索引から選んだ候補', 'Candidates selected from the index'),
    });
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
        subtitle: [addressText(addr), label].filter(Boolean).join(' · '),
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
      // REG-RESULTS-AFTER-EDIT (tests/results-after-edit.test.mjs): one patch
      // used to replace thirteen findings by "No full-file results yet". Keep
      // them, say what they are, and leave a new analysis to the reader.
      const beforeEdit = (result.beforeEdit ?? result.status?.beforeEdit) === true;
      const partialNotice = () => {
        const notice = h('p', 'ui-partial-note', beforeEdit
          ? text('編集する前の解析結果です。編集した内容は反映されていません。', 'Results from before your edits. The edits are not reflected.')
          : partialNote + text('総件数は不明です。', ' Total: Unknown.'));
        notice.dataset.certainty = 'unknown';
        notice.append(uiButton(text('再解析', 'Run again'), {
          cls:'ui-secondary-action', onClick:() => runAutomaticAnalysis(app, router),
        }));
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
        const c = card(claimTitle(claim), { subtitle:claimPlace(app, claim, site) });
        c.root.classList.add('ui-finding-detail');
        const verdict = resultBadge(verdictBadge(claim.verdict), text);
        c.root.prepend(verdict);
        const actions = h('div', 'ui-actions');
        // A claim about data (a string, a table) has no function to open;
        // show its bytes instead of a made-up sub_<address> function.
        const target = safeNonNegativeBigInt(claim.address);
        if (site) {
          actions.append(uiButton(text('コードを開く', 'Open code'), { cls:'ui-primary-action', onClick:() => openClaimCode(app, router, site) }));
        } else if (target != null) {
          actions.append(uiButton(text('この場所を開く', 'Open this location'), { cls:'ui-primary-action', onClick:() => router.navigate(`/code/${target.toString()}`) }));
        }
        // The analysis may name a field without having read the code that uses
        // it; its accesses are then one search away instead of a dead end.
        const top = claim.source?.top;
        if (!site && top?.kind === 'field' && top.className && top.field) {
          actions.append(uiButton(text('使う場所を探す', 'Find where it is used'), {
            cls:'ui-primary-action',
            onClick:() => {
              import('../panels.js').then((panels) => { if (!disposed && !signal?.aborted) panels.showField(app, top.className, top.field); })
                .catch(() => toast(text('使う場所を表示できませんでした。', 'Could not show where it is used.')));
            },
          }));
        }
        const preset = reportPreset(claim.source);
        if (preset) {
          const file = app.store.get('fileInfo');
          const gen = app.backend?.gen;
          const current = () => !disposed && !signal?.aborted && gen === app.backend?.gen
            && file && file === app.store.get('fileInfo');
          const investigate = uiButton(text('個別に調べる', 'Investigate goal'), {
            cls:'ui-secondary-action',
            onClick:async () => {
              investigate.disabled = true;
              try {
                const panels = await import('../panels.js');
                if (current()) panels.showCandidates(app, preset);
              } catch {
                if (current()) toast(text('候補を表示できませんでした。', 'Could not show candidates.'));
              } finally {
                investigate.disabled = false;
              }
            },
          });
          actions.append(investigate);
        }
        if (!s.head.querySelector('.ui-back-results-btn')) {
          s.head.append(uiButton(text('結果一覧へ', 'Back to Results'), { cls:'ui-secondary-action ui-back-results-btn', onClick:() => router.navigate('/results') }));
        }
        const excerpt = findingExcerpt(app, site, 3);
        if (excerpt) c.body.append(excerpt);
        c.body.append(actions);
        if (claim.summary) c.body.append(h('p', 'ui-lead', String(claim.summary)));
        const reasons = claimReasons(claim);
        if (reasons.length) {
          c.body.append(h('h3', 'ui-section-heading', text('判定の根拠', 'Evidence')));
          const why = h('ul', 'ui-reason-list');
          for (const reason of reasons.slice(0, 3)) why.append(h('li', 'ui-lead', reason));
          c.body.append(why);
          if (reasons.length > 3) {
            const more = h('details', 'ui-reason-more');
            const rest = h('ul', 'ui-reason-list');
            for (const reason of reasons.slice(3)) rest.append(h('li', 'ui-lead', reason));
            more.append(h('summary', null, text('残りの根拠 ' + (reasons.length - 3) + '件', 'More evidence (' + (reasons.length - 3) + ')')), rest);
            c.body.append(more);
          }
        }
        if (!reasons.length && !claim.summary && !claim.contradictions?.length) {
          c.body.append(h('p', 'ui-lead', text('判定の理由は記録されていません。', 'No explanation was recorded.')));
        }
        if (claim.contradictions?.length) c.body.append(listRow({ title:text('矛盾する根拠', 'Contradictions'), meta:String(claim.contradictions.length), badge:resultBadge('unverified', text) }));
        // PR #10239 (issue-bainary-L5-evidence-tab.test.mjs): a confirmed
        // finding can coexist with unknown coverage of the overall report.
        if (partial) host.replaceChildren(partialNotice(), c.root);
        else host.replaceChildren(c.root);
        return;
      }
      // REG-STATE-KEY-NOTE: a finished overview closes its sheet, so say it here.
      const stored = [storedValueNote(result.notes, result.coverageGaps?.storedValues), ...supportingGapNotes(result.coverageGaps),
        // The scans read the code of the opened file, so a finding can name an instruction that was replaced.
        result.hasReport && app.patches?.size > 0 && text('書き換えた命令は、この解析に反映されていません。元のファイルのコードの結果です。',
          'Patched instructions are not part of this analysis. It reads the code of the original file.')].filter(Boolean);
      if (!claims.length) {
        resetResults();
        // Inside the empty state: beside it, a third child breaks the two-column grid.
        const withStored = (state) => { for (const line of stored) state.append(h('p', 'ui-hint', line)); return state; };
        const run = uiButton(result.hasReport ? text('再解析', 'Run again') : text('ファイル全体を解析', 'Run automatic analysis'),
          { cls:'ui-primary-action', onClick:() => runAutomaticAnalysis(app, router) });
        const index = indexSummary(app);
        disposables.push(index);
        const starters = !result.hasReport ? starterFunctionsCard() : null;
        if (partial) {
          const state = emptyState(unknownResult(text), partialNote, run);
          state.dataset.certainty = 'unknown';
          host.replaceChildren(index.root, withStored(state));
        } else if (result.hasReport) {
          host.replaceChildren(withStored(emptyState(text('該当する結果はありません', 'No matches'),
            text('別の名前や数値を検索できます。', 'Try a different name or value.'),
            uiButton(text('調べる', 'Investigate'), { cls:'ui-primary-action', onClick:() => router.navigate('/investigate') }))), index.root);
        } else {
          const children = [
            emptyState(text('全体解析の結果はまだありません', 'No full-file results yet'), null, run),
            index.root,
          ];
          if (starters) children.push(starters);
          host.replaceChildren(...children);
        }
        return;
      }
      const renderRow = (claim, featured = false) => {
        const site = claimCodeSite(app, claim);
        const row = listRow({
          title:claimTitle(claim),
          subtitle:[claimPlace(app, claim, site),
            claim.source?.structuralOnly ? claimReasons(claim)[0] : ''].filter(Boolean).join(' · '),
          badge:resultBadge(verdictBadge(claim.verdict), text),
          onClick:() => router.navigate(`/finding/${encodeURIComponent(claim.claimId)}`),
        });
        if (featured === true) {
          const main = row.querySelector('.ui-list-row-main');
          const excerpt = findingExcerpt(app, site, 2);
          const clue = claimReasons(claim)[0];
          if (excerpt) main?.append(excerpt);
          else if (clue && !claim.source?.structuralOnly) main?.append(h('span', 'ui-finding-clue', clue));
        } else if (featured === 'lead') {
          // REG-LEAD-CLUE (tests/ui/workbench-columns.browser.mjs): a bare
          // address gives no reason to open it. BattleCats defense is the
          // function that prints 「波動耐性:%d %d%%」.
          const clue = claimReasons(claim)[0];
          if (clue) row.querySelector('.ui-list-row-main')?.append(h('span', 'ui-finding-clue', clue));
        }
        const wrap = h('div', 'ui-finding-row');
        wrap.nativeDetail = () => findingDetail(claim, site);
        if (!site) {
          if (featured !== true || !globalThis.matchMedia?.(WIDE_WINDOW)?.matches) return row;
          wrap.append(row);
          return wrap;
        }
        // The row explains the finding; the button beside it goes straight to the code.
        wrap.append(row, uiButton(text('コード', 'Code'), {
          cls:'ui-secondary-action ui-finding-code', icon:'code',
          ariaLabel:text(`${claimTitle(claim)}のコードを開く`, `Open code for ${claimTitle(claim)}`),
          onClick:() => openClaimCode(app, router, site),
        }));
        return wrap;
      };
      // Wide windows show the chosen finding beside the list.
      const findingDetail = (claim, site) => {
        selectedFinding = { claimId:claim.claimId, snapshotId:claim.originSnapshotId };
        const pane = h('div', 'nt-detail');
        const head = h('div', 'nt-detail-head');
        head.append(h('h2', 'nt-detail-title', claimTitle(claim)), resultBadge(verdictBadge(claim.verdict), text));
        const facts = h('dl', 'nt-ins-facts');
        const at = claimPlace(app, claim, site);
        if (at) facts.append(h('dt', null, text('場所', 'Location')), h('dd', 'mono', at));
        const reasons = claimReasons(claim);
        const actions = h('div', 'nt-detail-actions');
        const place = safeNonNegativeBigInt(claim.address);
        const top = claim.source?.top;
        // The same first step as on the page of the finding.
        if (site) actions.append(uiButton(text('コードを開く', 'Open code'), { cls:'ui-primary-action', onClick:() => openClaimCode(app, router, site) }));
        else if (place != null) actions.append(uiButton(text('この場所を開く', 'Open this location'), { cls:'ui-primary-action', onClick:() => router.navigate(`/code/${place.toString()}`) }));
        if (!site && top?.kind === 'field' && top.className && top.field) actions.append(uiButton(text('使う場所を探す', 'Find where it is used'), {
          cls:'ui-primary-action',
          onClick:() => import('../panels.js').then((panels) => panels.showField(app, top.className, top.field))
            .catch(() => toast(text('使う場所を表示できませんでした。', 'Could not show where it is used.'))),
        }));
        actions.append(
          uiButton(text('根拠をすべて見る', 'All evidence'), { cls:'ui-secondary-action', onClick:() => router.navigate(`/finding/${encodeURIComponent(claim.claimId)}`) }),
        );
        pane.append(head, facts, actions);
        const excerpt = findingExcerpt(app, site, 9);
        if (excerpt) pane.append(h('h3', 'nt-detail-label', text('命令', 'Instructions')), excerpt);
        if (reasons.length) {
          const list = h('ul', 'nt-detail-reasons');
          for (const reason of reasons) list.append(h('li', null, reason));
          pane.append(h('h3', 'nt-detail-label', text('根拠', 'Evidence')), list);
        }
        return pane;
      };
      const appendRows = (parent, items, featured = false) => {
        if (items.length > 80) {
          const list = new VirtualList({ items, rowHeight:64, ariaLabel:text('解析結果', 'Analysis results'), renderRow });
          disposables.push(list);
          parent.append(list.root);
        } else {
          const rows = h('div', featured === true ? 'ui-list ui-findings' : 'ui-list');
          items.forEach((claim, i) => {
            const entry = renderRow(claim, featured);
            if (featured === true && i < 4) entry.style.setProperty('--delay', (i * 45) + 'ms');
            rows.append(entry);
          });
          if (featured === true && globalThis.matchMedia?.(WIDE_WINDOW)?.matches && rows.firstElementChild?.nativeDetail) {
            const split = h('div', 'nt-split');
            const pane = h('div', 'nt-split-detail');
            const choose = (entry) => {
              for (const other of rows.children) other.classList.toggle('is-chosen', other === entry);
              for (const button of rows.querySelectorAll('.ui-list-row')) button.setAttribute('aria-pressed', String(button.closest('.ui-finding-row') === entry));
              pane.replaceChildren(entry.nativeDetail());
            };
            rows.addEventListener('click', (event) => {
              const entry = event.target.closest('.ui-finding-row');
              if (!entry?.nativeDetail || !event.target.closest('.ui-list-row')) return;
              event.preventDefault(); event.stopPropagation();
              choose(entry);
              router.capture();
            }, true);
            // REG-FINDING-HISTORY (tests/ui/workbench-columns.browser.mjs):
            // HP and Damage both open 0x1000004AC. Back must restore the
            // chosen claim, and another file can reuse the same claim ID.
            const saved = meta?.restoredState?.selectedFinding;
            // The snapshot that produced the report is compared: a reload gives
            // the same stored report a new current one.
            const index = items.findIndex(claim => claim.originSnapshotId && claim.originSnapshotId === saved?.snapshotId &&
              claim.claimId === saved.claimId);
            choose(rows.children[index] || rows.firstElementChild);
            split.append(rows, pane);
            parent.append(split);
            return;
          }
          parent.append(rows);
        }
      };
      const groups = groupReportRows(claims, claim => claim.source);
      const index = indexSummary(app);
      disposables.push(index);
      host.replaceChildren();
      const n = groups.main.length;
      if (n) s.heading.replaceChildren(text('解析結果', 'Findings') + ' ', h('span', 'ui-result-count', text(n + '件', String(n))));
      else s.heading.textContent = text('未確認の候補（判定不明）', 'Unverified leads · Verdict: Unknown');
      // REG-AUTO-TIMEOUT (workbench-columns.browser.mjs): a partial
      // report can still contain usable rows. Keep them and offer the
      // same retry as an empty partial report.
      if (result.displayLimited) {
        const shown = claims.length.toLocaleString('en-US'), total = result.total.toLocaleString('en-US');
        host.append(h('p', 'ui-partial-note', text(total + '件中' + shown + '件を表示', 'Showing ' + shown + ' of ' + total)));
      } else if (partial) host.append(partialNotice());
      for (const line of stored) host.append(h('p', 'ui-partial-note is-line', line));
      const sections = reportSections(text).filter(([key]) => groups[key].length).map(([key, label]) => {
        const items = groups[key];
        const more = h('details', 'auto-secondary');
        const summary = h('summary', '', label + ' (' + items.length + ')');
        more.append(summary);
        const open = () => {
          more.open = true;
          if (more.childElementCount === 1) appendRows(more, items, key === 'candidates' && 'lead');
        };
        more.addEventListener('toggle', () => { if (!disposed && more.open) open(); });
        return { key, label, count:items.length, more, summary, open };
      });
      // REG-RESULT-SECTIONS (tests/ui/workbench-columns.browser.mjs): one
      // BattleCats finding fills a wide window, so its 19 other goals sat
      // below the fold with nothing on screen pointing at them. YWP has no
      // finding, and its page was only a list of closed sections.
      if (n && sections.length) {
        const jump = h('div', 'ui-result-jump');
        for (const part of sections) {
          jump.append(uiButton(part.label + ' ' + part.count, {
            cls:'ui-secondary-action',
            onClick:() => {
              part.open();
              part.summary.focus({ preventScroll:true });
              part.more.scrollIntoView({ block:'start' });
            },
          }));
        }
        host.append(jump);
      }
      if (n) appendRows(host, groups.main, n <= 12);
      host.append(...sections.map(part => part.more), index.root);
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
  controls.append(tabRail(scopes), search);
  s.body.append(controls);
  const host = tabPanel(scopes, 'ui-explorer-content');
  s.body.append(host);
  let disposed = false;
  let queryController = null;
  let virtual = null;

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
          return listRow(formatUnmappedStringRowModel(item));
        }
        const bigAddr = safeNonNegativeBigInt(item.addr);
        let rowAction = null;
        if (bigAddr != null) {
          const wrap = h('span', 'ui-row-actions');
          const xrefBtn = uiButton(text('参照元', 'Xrefs'), /** @type {any} */ ({
            cls: 'ui-secondary-action ui-row-xrefs',
            ariaLabel: text('参照元を見る', 'Show cross-references'),
            onClick: (event) => {
              event.stopPropagation();
              import('../panels.js').then((panels) => panels.showXrefs?.(app, bigAddr));
            },
          }));
          xrefBtn.title = text('参照元を見る', 'Show cross-references');
          const star = makeStarButton(app, bigAddr, bookmarkLabel(app, bigAddr), {
            cls: 'ui-icon-action ui-star-btn ui-row-star',
            stopPropagation: true,
          });
          wrap.append(xrefBtn, star);
          rowAction = wrap;
        }
        const shown = visibleStringText(item.text);
        return listRow({
          title:shown.text,
          subtitle:shown.suspicious ? `${addressText(item.addr)} · ${text('文字化けの可能性', 'May not be text')}` : addressText(item.addr),
          meta:item.region?.section || item.region?.name || '',
          action:rowAction,
          onClick:bigAddr != null ? () => { void openDataOrXrefTarget(app, router, bigAddr, { region: item.region, label: item.text }); } : null,
        });
      };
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
    dispose:() => { disposed = true; indexSearch.cancel(); queryController?.abort('strings-view-disposed'); virtual?.dispose(); scopes.disposeScrollStrip?.(); },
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
