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
import { h, uiButton, noteButton, bindIndexSearch, plainTextInput, screen, card, emptyState, loadingState, errorState, tabs, tabPanel, updateScreenTitle, listRow, VirtualList, scrollStrip, statusNotice, tabRail, placeWorkspaceTabs, focusRouteHostSoon, wrapRouteView, visibleStringText } from './primitives.js';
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

/** The texts this function's own instructions refer to, each once, in code order. */
export function stringsUsedIn(app, range, limit = 512) {
  const index = app.stringIndex;
  if (!Array.isArray(index) || !index.length || range?.start == null || range?.end == null) return [];
  const wanted = new Map();
  for (const ref of app.program?.refsFrom?.(range.start, range.end, limit) || []) {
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

export async function loadCanonicalClaims(queries, snapshot, detailId = null, options = {}) {
  if (detailId != null) {
    return queries.claims(snapshot, { claimId:detailId }, { offset:0, limit:1 }, options);
  }
  const value = [];
  let offset = 0;
  let pages = 0;
  let completeness = 'complete';
  while (true) {
    if (pages >= MAX_CANONICAL_PAGES || value.length >= MAX_CANONICAL_ITEMS) {
      return { value: value.slice(0, MAX_CANONICAL_ITEMS), completeness: 'partial' };
    }
    pages += 1;
    const result = await queries.claims(snapshot, {}, { offset, limit:CLAIM_PAGE_SIZE }, options);
    const rows = Array.isArray(result?.value) ? result.value : [];
    value.push(...rows);
    if (result?.completeness !== 'complete') completeness = 'partial';
    if (options.signal?.aborted) return { value, completeness:'partial' };
    const page = result?.page;
    if (!page || !Object.hasOwn(page, 'next')) {
      return { value, completeness:'partial' };
    }
    const next = page.next;
    if (next === null) {
      const { notes, coverageGaps, coverage } = result.status ?? {};
      return { value, completeness, hasReport:result.status?.hasReport === true, unexamined:result.status?.unexamined ?? 0,
        ...(notes?.length ? { notes } : null), ...(coverageGaps ? { coverageGaps } : null), ...(coverage ? { coverage } : null) };
    }
    const expectedNext = offset + rows.length;
    if (!Number.isSafeInteger(next) || next <= offset || next !== expectedNext) {
      return { value, completeness:'partial' };
    }
    offset = next;
  }
}

export async function loadCanonicalStrings(queries, snapshot, filter = {}, options = {}, resumeCursor = null, onProgress = null) {
  const value = [];
  let offset = 0;
  let pages = 0;
  let completeness = 'complete';
  let status = null;
  let lastPage = null;
  while (true) {
    if (pages >= MAX_CANONICAL_PAGES || value.length >= MAX_CANONICAL_ITEMS) {
      return { value: value.slice(0, MAX_CANONICAL_ITEMS), completeness: 'partial', status, page:lastPage, displayLimited:completeness === 'complete' };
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
    const rows = Array.isArray(result?.value) ? result.value : null;
    if (!rows) return { value, completeness:'partial', status:result?.status || status };
    value.push(...rows);
    status = result?.status || status;
    if (options.signal?.aborted) return { value, completeness:'partial', status };
    const page = result?.page;
    if (!page || !Object.hasOwn(page, 'next')) {
      return { value, completeness:'partial', status };
    }
    const expectedNext = offset + rows.length;
    const total = page.total;
    const totalValid = total === null || (Number.isSafeInteger(total) && total >= expectedNext);
    if (page.offset !== offset || page.limit !== STRING_PAGE_SIZE || page.returned !== rows.length || !totalValid) {
      return { value, completeness:'partial', status };
    }
    const next = page.next;
    if (next === null) {
      if (result.completeness === 'complete' && total !== null && total !== expectedNext) {
        return { value, completeness:'partial', status };
      }
    } else if (!Number.isSafeInteger(next) || next <= offset || next !== expectedNext || (total !== null && next >= total)) {
      return { value, completeness:'partial', status };
    }

    // REG-STRINGS-DRAIN (tests/fe-sweep-r1-track-03.test.mjs): one click
    // stopped at 3/15. Even a zero-hit 64 MiB region advances by prefix.
    // Refresh only page zero until the cursor stops, then page the final
    // table once. Scan batches must not consume the display page budget.
    if (offset === 0 && options.continueScan && resumeCursor && result.completeness === 'partial') {
      const cursor = status?.cursor;
      const advanced = cursor && (cursor.regionIndex > resumeCursor.regionIndex
        || (cursor.regionIndex === resumeCursor.regionIndex && (cursor.byteOffset > resumeCursor.byteOffset
          || cursor.acceptedInRegion > resumeCursor.acceptedInRegion)));
      if (advanced && status.canContinue === true && !status.epochReset) {
        resumeCursor = cursor;
        onProgress?.(status);
        await new Promise(resolve => setTimeout(resolve, 0)); // clock-ok: yield to cancellation and rendering
        if (options.signal?.aborted) return { value, completeness:'partial', status };
        value.length = 0;
        continue;
      }
    }
    pages += 1;
    lastPage = page;
    if (result.completeness !== 'complete') completeness = 'partial';
    if (next === null) return { value, completeness, status, page };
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
    if (strings.length) section(' ui-related-strings', text('使っている文字列', 'Strings used'), strings.slice(0, most).map(item => listRow({
      title:visibleStringText(clipAround(item.text, 80)).text, subtitle:addressText(item.site), mono:true,
      onClick:() => router.navigate(`/code/${item.site.toString()}`),
    })), strings.length > most ? h('span', 'ui-overview-more', text(`ほかに ${strings.length - most} 件`, `${strings.length - most} more`)) : null);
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
      const partialNotice = () => {
        const notice = h('p', 'ui-partial-note', partialNote + text('総件数は不明です。', ' Total: Unknown.'));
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
      const stored = [storedValueNote(result.notes, result.coverageGaps?.storedValues), ...supportingGapNotes(result.coverageGaps)].filter(Boolean);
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
      if (partial) host.append(partialNotice());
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
      virtual?.dispose(); virtual = null;
      host.replaceChildren(scanStatus(loadingState(text('文字列を検索しています…', 'Searching string artifact…'))));
    }
    try {
      const loadOpts = continueFrom ? { signal, continueScan:true } : { signal };
      const result = await withCurrentSnapshot(queries, signal, (snapshot) => loadCanonicalStrings(queries, snapshot, filter, loadOpts, continueFrom?.cursor, onProgress));
      if (disposed || signal.aborted) return;
      if (virtual) {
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
      const goesOn = !continueFrom && result.completeness !== 'complete' && result.status?.canContinue !== false && engineRequired(app);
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
          ...(hasMoreRegions && result.status?.canContinue !== false ? {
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
      if (!items.length) {
        if (goesOn) { void run(result.status); return; } // still searching: the loading row stays
        if (result.completeness === 'complete') {
          host.replaceChildren(emptyState(text('見つかりません', 'Nothing found'), text('完全走査済みです。', 'The relevant scope was completely scanned.')));
        } else {
          host.replaceChildren(
            buildPartialNotice(),
            emptyState(
              text('見つかりません', 'Nothing found'),
              result.status?.canContinue === false
                ? text('確認できた範囲に一致する文字列はありません。', 'No matches in the regions checked.')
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

export { unmappedStringFileOffset };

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
