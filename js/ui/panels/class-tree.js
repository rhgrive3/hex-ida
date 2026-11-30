/*
 * Explorer-style Virtual Class / Folder Tree panel.
 *
 * - Strictly lazy DOM expansion via `tree.getChildren(folderId, { offset, limit })`
 * - Search via `tree.search(query, { limit })`
 * - Semantic naming enrichment via `app?.v6Workbench?.getSemanticName?.(addr)`
 * - Safe navigation via `app?.goToAddress?.(addr, { announce: true })`
 * - Zero `innerHTML` usage (XSS-safe for C++ template names containing `<`, `>`, `&`)
 * - Visual styling lives in css/components.css (`.class-tree-*`, app design tokens);
 *   only per-row depth indentation and show/hide are set inline.
 */

import { Sheet, el, button, noteBox } from '../../ui.js';
import { addrText } from '../../format.js';
import { pick } from '../../i18n.js';
import { vendorOf, learnVendors } from '../../vendors.js';

const DEFAULT_PAGE_SIZE = 100;
const DEFAULT_SEARCH_LIMIT = 50;
const MAX_RENDER_DEPTH = 32;
const SEARCH_DEBOUNCE_MS = 140;
const TINY_MAX_BYTES = 16;
const MAX_AUTO_ADVANCE_PAGES = 8;

const SDK_FOLDER_PREFIX_RE = /^_?(?:(?:UADS|USRV|UMON|OMID|FBSDK|FIRCLS|GADM|APMP)(?:[A-Z_]|$)|(?:GAD|GMA|APM|FBL|FIR|ADJ|AL|LPM)[A-Z][a-z])/;
const SDK_FOLDER_NAMES = new Set([
  'spdlog', 'cocos2d', 'absl', 'firebase', 'crashlytics', 'protobuf',
  'boringssl', 'openssl', 'sentry', 'applovin', 'ironsource', 'vungle',
  'unityads', 'admob', 'googlemobileads', 'appsflyer', 'adjust',
  'mintegral', 'pangle', 'chartboost', 'tapjoy', 'inmobi', 'fyber',
  'smaato', 'pubmatic', 'moloco', 'bidmachine', 'ogury', 'criteo',
  'braze', 'onesignal', 'helpshift', 'zendesk', 'amplitude', 'mixpanel',
  'flurry', 'bugsnag', 'alamofire', 'afnetworking', 'realm', 'sdwebimage',
  'boost', 'ffmpeg', 'skia', 'freetype', 'sqlite', 'sqlite3', 'libpng',
  'libcurl', 'grpc', 'flatbuffers', 'rapidjson', 'nlohmann', 'spine',
  'box2d', 'fmt',
]);

const VA_LOCALITY_SOURCES = new Set(['va-locality-class', 'va-locality-ns']);

function collectLearnedVendors(tree, opts) {
  if (opts?.learnedVendors) return opts.learnedVendors;
  if (tree?.nodes && typeof tree.nodes.values === 'function') {
    const names = [];
    for (const node of tree.nodes.values()) {
      if (node && typeof node.label === 'string' && node.label && node.id !== (tree.rootId || 'root')) {
        names.push(node.label);
      }
    }
    if (names.length > 0) {
      try {
        const learned = learnVendors(names);
        if (learned?.prefixes instanceof Map && learned.prefixes.size > 0) {
          const confirmedVendors = new Set();
          for (let i = 0; i < names.length; i++) {
            const direct = vendorOf(names[i]);
            if (direct && direct.confidence !== 'low' && direct.vendor) {
              confirmedVendors.add(direct.vendor);
            }
          }
          for (const [prefix, info] of learned.prefixes) {
            if (!info || info.via === 'cluster' || info.confidence === 'low' || !confirmedVendors.has(info.vendor)) {
              learned.prefixes.delete(prefix);
            }
          }
        }
        return learned;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function isConfidentVendorHit(hit, candidate) {
  if (!hit || hit.via === 'cluster' || hit.confidence === 'low') return false;
  if (hit.via === 'prefix' && typeof hit.prefix === 'string' && typeof candidate === 'string') {
    const stripped = candidate.replace(/^_+/, '');
    if (stripped.startsWith(hit.prefix)) {
      const rest = stripped.slice(hit.prefix.length);
      if (!/^[A-Z][a-z]/.test(rest)) return false;
    }
  }
  return true;
}

function isVendorNameCandidate(candidate, learned, { isRootSegment = false } = {}) {
  if (typeof candidate !== 'string') return false;
  const s = candidate.trim();
  if (!s) return false;
  if (isConfidentVendorHit(vendorOf(s, learned), s)) return true;
  if (isRootSegment && !s.includes('::') && !s.includes('/') && isConfidentVendorHit(vendorOf(`${s}::`, learned), `${s}::`)) {
    return true;
  }
  if (isRootSegment && SDK_FOLDER_NAMES.has(s.toLowerCase())) return true;
  if (SDK_FOLDER_PREFIX_RE.test(s)) return true;
  return false;
}

function isVendorFolder(folderOrMatch, learned) {
  if (!folderOrMatch || typeof folderOrMatch !== 'object') return false;
  const label = typeof folderOrMatch.label === 'string' ? folderOrMatch.label.trim() : '';
  const fullPath = typeof folderOrMatch.fullPath === 'string' ? folderOrMatch.fullPath.trim() : '';

  const segs = fullPath
    ? fullPath.split(/\/|::/).map((p) => p.trim()).filter(Boolean)
    : [];
  const rootSeg = segs.length > 0 ? segs[0] : label;

  if (rootSeg && isVendorNameCandidate(rootSeg, learned, { isRootSegment: true })) {
    return true;
  }

  const candidates = [];
  if (label && label !== rootSeg) candidates.push(label);
  if (fullPath && fullPath !== rootSeg && !candidates.includes(fullPath)) {
    candidates.push(fullPath);
  }
  if (fullPath && fullPath.includes('/')) {
    const nsPath = fullPath.split('/').filter(Boolean).join('::');
    if (nsPath && nsPath !== rootSeg && !candidates.includes(nsPath)) {
      candidates.push(nsPath);
    }
  }
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i];
    if (seg && seg !== rootSeg && !candidates.includes(seg)) {
      candidates.push(seg);
    }
  }

  for (let i = 0; i < candidates.length; i++) {
    if (isVendorNameCandidate(candidates[i], learned, { isRootSegment: false })) return true;
  }
  return false;
}

function extractTinyMap(opts, tree) {
  const raw = opts?.tinyFunctions ?? tree?.tinyFunctions ?? null;
  if (!raw) return null;
  if (raw instanceof Map) return raw;
  if (raw.byAddress instanceof Map) return raw.byAddress;
  if (typeof raw.get === 'function') return raw;
  if (raw.byAddress && typeof raw.byAddress.get === 'function') return raw.byAddress;
  return null;
}

function lookupByAddr(map, addr) {
  if (!map || typeof map.get !== 'function' || addr == null) return null;
  const direct = map.get(addr);
  if (direct !== undefined) return direct;
  if (typeof addr === 'bigint') {
    const hexLower = `0x${addr.toString(16)}`;
    const v1 = map.get(hexLower);
    if (v1 !== undefined) return v1;
    const hexUpper = `0x${addr.toString(16).toUpperCase()}`;
    const v2 = map.get(hexUpper);
    if (v2 !== undefined) return v2;
    const dec = addr.toString();
    const v3 = map.get(dec);
    if (v3 !== undefined) return v3;
    const fmt = formatAddrSafe(addr);
    if (fmt && fmt !== hexLower && fmt !== hexUpper) {
      const v4 = map.get(fmt);
      if (v4 !== undefined) return v4;
    }
  } else {
    const s = String(addr);
    const v = map.get(s);
    if (v !== undefined) return v;
  }
  return null;
}

function resolveTinyInfo(tinyMap, rawEntry, addr) {
  const fromMap = lookupByAddr(tinyMap, addr);
  if (fromMap && typeof fromMap === 'object') {
    return {
      kind: typeof fromMap.kind === 'string' && fromMap.kind.trim() ? fromMap.kind.trim() : 'tiny',
      label: typeof fromMap.label === 'string' && fromMap.label.trim() ? fromMap.label.trim() : null,
      size: fromMap.size != null && Number.isFinite(Number(fromMap.size)) ? Number(fromMap.size) : null,
    };
  }
  if (fromMap === true) {
    return { kind: 'tiny', label: null, size: null };
  }
  if (rawEntry && typeof rawEntry === 'object' && rawEntry.size != null) {
    const sz = Number(rawEntry.size);
    if (Number.isFinite(sz) && sz > 0 && sz <= TINY_MAX_BYTES) {
      return {
        kind: typeof rawEntry.tinyKind === 'string' && rawEntry.tinyKind.trim() ? rawEntry.tinyKind.trim() : 'tiny',
        label: typeof rawEntry.tinyLabel === 'string' && rawEntry.tinyLabel.trim() ? rawEntry.tinyLabel.trim() : null,
        size: sz,
      };
    }
  }
  return null;
}

function tinyBadgeText(tinyInfo) {
  if (!tinyInfo) return '';
  const kind = String(tinyInfo.kind || '').toLowerCase();
  switch (kind) {
    case 'thunk': return 'thunk';
    case 'getter': return 'getter';
    case 'setter': return 'setter';
    case 'ret':
    case 'ret-only':
    case 'nop':
    case 'empty': return 'ret';
    case 'const':
    case 'const-ret':
    case 'constant': return 'const';
    case 'tiny': return tinyInfo.label || 'tiny';
    default: return tinyInfo.label || (kind && kind.length <= 12 ? kind : 'tiny');
  }
}

function resolveVaLocalitySource(tree, rawEntry, addr) {
  if (addr != null && typeof tree?.getFunctionSource === 'function') {
    try {
      const res = tree.getFunctionSource(addr);
      const src = typeof res === 'string' ? res : (res && typeof res === 'object' ? res.source : null);
      if (VA_LOCALITY_SOURCES.has(src)) return src;
    } catch {
      // Ignore lookup failures.
    }
  }
  if (addr != null && tree?.vaLocalityByAddr) {
    const hit = lookupByAddr(tree.vaLocalityByAddr, addr);
    if (typeof hit === 'string' && VA_LOCALITY_SOURCES.has(hit)) return hit;
    if (hit === true) return 'va-locality-class';
    if (hit && typeof hit === 'object') {
      if (typeof hit.source === 'string') {
        if (VA_LOCALITY_SOURCES.has(hit.source)) return hit.source;
      } else {
        return 'va-locality-class';
      }
    }
  }
  if (rawEntry && typeof rawEntry === 'object' && VA_LOCALITY_SOURCES.has(rawEntry.source)) {
    return rawEntry.source;
  }
  return null;
}

function showCodeRoute() {
  const router = typeof window !== 'undefined' ? window.__hexUi?.router : null;
  if (router && router.current?.route?.id !== 'code') {
    router.navigate('/code');
  }
}

// Visual styles live in css/components.css. Only layout state that depends on
// runtime data (tree depth indentation) is applied inline.
const INLINE_STYLE_KEYS = new Set(['padding']);
function setStyles(node, styles) {
  if (!node || !node.style || !styles) return;
  for (const [k, v] of Object.entries(styles)) {
    if (INLINE_STYLE_KEYS.has(k)) node.style[k] = v;
  }
}

function normalizeFuncAddr(entry) {
  if (typeof entry === 'bigint') return entry;
  if (typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0) {
    return BigInt(entry);
  }
  if (typeof entry === 'string') {
    const s = entry.trim();
    if (!s) return null;
    try {
      const b = BigInt(s);
      return b >= 0n ? b : null;
    } catch {
      return null;
    }
  }
  if (entry && typeof entry === 'object') {
    return normalizeFuncAddr(entry.addr ?? entry.fnVa ?? entry.address ?? entry.start);
  }
  return null;
}

function formatAddrSafe(addr) {
  if (addr == null) return '';
  try {
    return addrText(addr);
  } catch {
    return typeof addr === 'bigint' ? `0x${addr.toString(16)}` : String(addr);
  }
}

function resolveSemanticCard(app, addr) {
  if (addr == null || typeof app?.v6Workbench?.getSemanticName !== 'function') {
    return null;
  }
  try {
    return app.v6Workbench.getSemanticName(addr) || null;
  } catch {
    return null;
  }
}

function resolveSymbolName(app, addr) {
  if (addr == null || typeof app?.symbols?.nameAt !== 'function') return null;
  try {
    const name = app.symbols.nameAt(addr);
    return typeof name === 'string' && name.trim() ? name : null;
  } catch {
    return null;
  }
}

function confidenceLabel(confidence) {
  if (confidence === 'high') return pick('高', 'HIGH');
  if (confidence === 'medium') return pick('中', 'MED');
  if (confidence === 'low') return pick('低', 'LOW');
  return '';
}

function sourceLabel(source) {
  switch (source) {
    case 'cxx-rtti': return 'C++';
    case 'objc': return 'ObjC';
    case 'swift': return 'Swift';
    case 'api-role': return pick('役割', 'Role');
    case 'source-path': return pick('ソース', 'Source');
    case 'callgraph': return pick('補助', 'Helper');
    case 'unclassified': return pick('未分類', 'Other');
    default: return '';
  }
}

function createBadge(text, extraClass = '') {
  const badge = el('span', extraClass ? `class-tree-badge ${extraClass}` : 'class-tree-badge', text);
  setStyles(badge, {
    display: 'inline-block',
    marginLeft: '6px',
    fontSize: '11px',
    lineHeight: '1.4',
    border: '1px solid currentColor',
    borderRadius: '0px',
    opacity: '0.82',
    flexShrink: '0',
  });
  return badge;
}

function resolveClassFields(app, folderOrName, fullPath = null) {
  if (typeof app?.v6Workbench?.getClassFields !== 'function') return null;
  const label = (folderOrName && typeof folderOrName === 'object')
    ? folderOrName.label
    : folderOrName;
  const pathCandidate = (typeof fullPath === 'string' && fullPath.trim())
    ? fullPath
    : ((folderOrName && typeof folderOrName === 'object' && typeof folderOrName.fullPath === 'string')
      ? folderOrName.fullPath
      : null);

  const candidates = [];
  if (typeof pathCandidate === 'string' && pathCandidate.trim()) {
    const qualified = pathCandidate.trim().split('/').filter(Boolean).join('::');
    if (qualified) candidates.push(qualified);
  }
  if (typeof label === 'string' && label.trim()) {
    const trimmedLabel = label.trim();
    if (!candidates.includes(trimmedLabel)) candidates.push(trimmedLabel);
  }
  if (!candidates.length) return null;

  for (const key of candidates) {
    try {
      const layout = app.v6Workbench.getClassFields(key);
      if (!layout) continue;
      const fields = Array.isArray(layout) ? layout : (Array.isArray(layout.fields) ? layout.fields : []);
      if (fields.length) return { layout, fields, matchedKey: key };
    } catch {
      // Try next candidate key.
    }
  }
  return null;
}

function formatFieldPreview(field) {
  if (!field || typeof field !== 'object') return '';
  const parts = [];
  if (field.offset != null) {
    try {
      const off = typeof field.offset === 'bigint' ? field.offset : BigInt(field.offset);
      parts.push(`+0x${off.toString(16)}`);
    } catch {
      parts.push(String(field.offset));
    }
  }
  const name = field.name || field.fieldName || '';
  if (name) parts.push(String(name));
  const type = field.type || field.typeName || field.inferredType || field.typeHint || '';
  const byteWidth = field.width ?? field.size;
  if (type) parts.push(`(${type})`);
  else if (byteWidth != null && Number.isFinite(Number(byteWidth)) && Number(byteWidth) > 0) parts.push(`(${Number(byteWidth)}B)`);
  return parts.join(' ').trim();
}

function buildClassFieldsRow(app, className, depth, fullPath = null) {
  const info = resolveClassFields(app, className, fullPath);
  if (!info) return null;
  const { fields } = info;
  const li = el('li', 'class-tree-fields-summary');
  li.setAttribute('role', 'note');
  li.setAttribute('data-class-fields-for', String(info.matchedKey || className));
  setStyles(li, {
    listStyle: 'none',
    padding: `6px 10px 6px ${Math.min(depth, MAX_RENDER_DEPTH) * 16 + 14}px`,
    borderBottom: '1px solid var(--border, #2a2a2a)',
    fontSize: '12px',
    opacity: '0.88',
    borderRadius: '0px',
  });
  const preview = fields.slice(0, 4).map(formatFieldPreview).filter(Boolean).join(', ');
  const moreSuffix = fields.length > 4 ? ` … (+${fields.length - 4})` : '';
  const summaryText = preview
    ? pick(
        `推定フィールド ${fields.length} 件: ${preview}${moreSuffix}`,
        `${fields.length} inferred fields: ${preview}${moreSuffix}`,
      )
    : pick(`推定フィールド ${fields.length} 件`, `${fields.length} inferred fields`);
  li.append(el('span', 'class-tree-fields-text', summaryText));
  return li;
}

function navigateToAddress(app, sheet, addr) {
  if (addr == null) return false;
  sheet?.close?.();
  // A tree entry is a function: open its workspace (last-used tab, else
  // pseudo-C) and keep the code cursor in sync, instead of dropping the user
  // on raw assembly.
  const router = typeof window !== 'undefined' ? window.__hexUi?.router : null;
  if (router && typeof router.navigate === 'function') {
    try { app?.goToAddress?.(addr, { announce: true }); } catch { /* cursor sync only */ }
    let addrStr;
    try { addrStr = BigInt(addr).toString(); } catch { addrStr = String(addr); }
    const last = app?.uiResume?.lastFunctionTab;
    const tab = typeof last === 'string' && /^[a-z]+$/.test(last) ? last : 'pseudocode';
    router.navigate(`/function/${addrStr}/${tab}`);
    return true;
  }
  showCodeRoute();

  let navigated = false;
  if (typeof app?.goToAddress === 'function') {
    navigated = Boolean(app.goToAddress(addr, { announce: true }));
  } else if (typeof app?.viewer?.goToAddress === 'function') {
    navigated = Boolean(app.viewer.goToAddress(addr));
  }

  if (navigated && typeof app?.viewer?.rowOfAddress === 'function') {
    const row = app.viewer.rowOfAddress(addr);
    if (row != null) {
      app.viewer?.mark?.(row);
      app.viewer?.select?.(row, false);
      app.store?.set?.({ selectedRow: row });
    }
  }
  return navigated;
}

/**
 * Show the lazy-expanding Explorer-style Virtual Class / Folder Tree sheet.
 *
 * @param {object} app
 * @param {{ tree?: object|null, pageSize?: number, searchLimit?: number, hideSdk?: boolean, hideTiny?: boolean, tinyFunctions?: Map|object|null, learnedVendors?: object|null }} [opts]
 * @returns {{ sheet: Sheet, rootEl: HTMLElement, searchInput: HTMLInputElement|null, treeContainer: HTMLElement|null, close: () => void, isEmpty: boolean }}
 */
export function showClassTree(app, opts = {}) {
  const tree = opts?.tree ?? app?.v6Workbench?.getVirtualTree?.() ?? null;
  const pageSize = Number.isSafeInteger(opts?.pageSize) && opts.pageSize > 0
    ? Math.min(opts.pageSize, 500)
    : DEFAULT_PAGE_SIZE;
  const searchLimit = Number.isSafeInteger(opts?.searchLimit) && opts.searchLimit > 0
    ? Math.min(opts.searchLimit, 200)
    : DEFAULT_SEARCH_LIMIT;

  let closed = false;
  let searchTimer = null;
  let treeFilterDirty = false;
  let hideSdk = Boolean(opts?.hideSdk);
  let hideTiny = Boolean(opts?.hideTiny);
  const learnedVendors = collectLearnedVendors(tree, opts);
  const tinyFunctionsMap = extractTinyMap(opts, tree);
  const expandedFolders = new Set();
  const folderOffsets = new Map();
  const hiddenSdkByFolder = new Map();
  const hiddenTinyByFolder = new Map();

  const cleanup = () => {
    closed = true;
    if (searchTimer != null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    expandedFolders.clear();
    folderOffsets.clear();
    hiddenSdkByFolder.clear();
    hiddenTinyByFolder.clear();
  };

  const sheet = new Sheet(pick('クラスツリー', 'Class Tree'), {
    size: 'wide',
    onClose: cleanup,
  });

  const rootEl = el('div', 'class-tree-panel');
  setStyles(rootEl, {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
    borderRadius: '0px',
  });

  if (!tree || typeof tree.getChildren !== 'function') {
    const emptyBox = noteBox(
      pick(
        'クラスツリーはまだ利用できません。自動解析を実行して RTTI・クラス情報を復元してください。',
        'Class tree is not available yet. Run auto-analysis to recover RTTI and class metadata.',
      ),
    );
    setStyles(emptyBox, { borderRadius: '0px' });
    rootEl.append(emptyBox);
    sheet.body.append(rootEl);
    return {
      sheet,
      rootEl,
      searchInput: null,
      treeContainer: null,
      close: () => sheet.close(),
      isEmpty: true,
    };
  }

  // Summary / stats header
  const stats = tree.stats || {};
  const summaryBar = el('div', 'class-tree-summary');
  setStyles(summaryBar, {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    border: '1px solid var(--border, #3a3a3a)',
    borderRadius: '0px',
    fontSize: '12px',
  });

  const folderCount = Number.isFinite(stats.totalFolders) ? stats.totalFolders : 0;
  const fnCount = Number.isFinite(stats.totalFunctions) ? stats.totalFunctions : 0;
  summaryBar.append(
    el(
      'span',
      'class-tree-summary-text',
      pick(
        `フォルダ ${folderCount.toLocaleString()} / 関数 ${fnCount.toLocaleString()}`,
        `${folderCount.toLocaleString()} folders / ${fnCount.toLocaleString()} functions`,
      ),
    ),
  );
  if (tree.completeness === 'partial' || tree.truncated) {
    summaryBar.append(createBadge(pick('部分結果', 'Partial'), 'class-tree-badge-partial'));
  }

  // Search bar
  const searchRow = el('div', 'class-tree-search-row');
  setStyles(searchRow, {
    display: 'flex',
    gap: '6px',
    alignItems: 'stretch',
    borderRadius: '0px',
  });

  const searchInput = el('input', 'class-tree-search-input');
  searchInput.type = 'search';
  searchInput.autocomplete = 'off';
  searchInput.autocapitalize = 'off';
  searchInput.spellcheck = false;
  searchInput.placeholder = pick(
    'クラス名・名前空間・関数を検索...',
    'Search classes, namespaces, or functions...',
  );
  searchInput.setAttribute('aria-label', pick('クラスツリーを検索', 'Search class tree'));
  setStyles(searchInput, {
    flex: '1',
    minHeight: '40px',
    borderRadius: '0px',
    touchAction: 'manipulation',
  });

  const clearBtn = button(pick('クリア', 'Clear'), 'chip class-tree-clear-btn', () => {
    if (searchTimer != null) { clearTimeout(searchTimer); searchTimer = null; }
    searchInput.value = '';
    renderTreeMode();
    if (isFocusedFolderView) resetToRootTree();
  });
  setStyles(clearBtn, {
    minHeight: '40px',
    borderRadius: '0px',
    touchAction: 'manipulation',
  });
  clearBtn.style.display = 'none';

  const searchBtn = button(pick('検索', 'Search'), 'chip class-tree-search-btn', () => {
    runSearch();
  });
  setStyles(searchBtn, {
    minHeight: '40px',
    borderRadius: '0px',
    touchAction: 'manipulation',
  });

  searchRow.append(searchInput, clearBtn, searchBtn);

  // Beginner-friendly filter toggles (default OFF unless passed via opts)
  const filterBar = el('div', 'class-tree-filters');
  filterBar.setAttribute('role', 'group');
  filterBar.setAttribute('aria-label', pick('表示フィルタ', 'Display filters'));
  setStyles(filterBar, {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    borderRadius: '0px',
  });

  function syncToggleBtn(btn, active) {
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (active) btn.classList.add('is-active');
    else btn.classList.remove('is-active');
  }

  function applyFilterChange() {
    if (closed) return;
    const q = (searchInput.value || '').trim();
    if (searchResultsEl.style.display !== 'none') {
      treeFilterDirty = true;
      if (q) {
        runSearch();
      } else {
        renderTreeMode();
      }
    } else if (isFocusedFolderView && focusedFolderInfo) {
      treeFilterDirty = false;
      renderFocusedFolder(focusedFolderInfo);
    } else {
      treeFilterDirty = false;
      resetToRootTree();
    }
  }

  const hideSdkBtn = button(
    pick('App本体のみ（SDK非表示）', 'App only (hide SDKs)'),
    'chip class-tree-filter-btn class-tree-filter-sdk',
    () => {
      hideSdk = !hideSdk;
      syncToggleBtn(hideSdkBtn, hideSdk);
      applyFilterChange();
    },
  );
  hideSdkBtn.setAttribute('data-filter', 'hide-sdk');
  syncToggleBtn(hideSdkBtn, hideSdk);

  const hideTinyBtn = button(
    pick('極小ノイズ非表示', 'Hide tiny stubs (<=16B)'),
    'chip class-tree-filter-btn class-tree-filter-tiny',
    () => {
      hideTiny = !hideTiny;
      syncToggleBtn(hideTinyBtn, hideTiny);
      applyFilterChange();
    },
  );
  hideTinyBtn.setAttribute('data-filter', 'hide-tiny');
  syncToggleBtn(hideTinyBtn, hideTiny);

  filterBar.append(hideSdkBtn, hideTinyBtn);

  const statusLine = el('div', 'hint class-tree-status', '');
  const treeContainer = el('div', 'class-tree-view');
  treeContainer.setAttribute('role', 'tree');
  treeContainer.setAttribute('aria-label', pick('クラスツリー', 'Class Tree'));
  setStyles(treeContainer, {
    borderRadius: '0px',
  });

  const searchResultsEl = el('div', 'class-tree-search-results');
  searchResultsEl.style.display = 'none';
  setStyles(searchResultsEl, {
    borderRadius: '0px',
  });

  rootEl.append(summaryBar, searchRow, filterBar, statusLine, treeContainer, searchResultsEl);
  sheet.body.append(rootEl);

  function buildFunctionRow(rawEntry, depth) {
    const addr = normalizeFuncAddr(rawEntry);
    const li = el('li', 'class-tree-func-item');
    li.setAttribute('role', 'treeitem');
    if (addr != null) li.setAttribute('data-func-addr', formatAddrSafe(addr));
    setStyles(li, {
      listStyle: 'none',
      borderRadius: '0px',
    });

    const semanticCard = resolveSemanticCard(app, addr);
    const naming = semanticCard?.naming || null;
    const hasHighOrMedSemantic = Boolean(
      naming && naming.confidence !== 'low' && (naming.labelJa || naming.nameEn),
    );
    const symName = resolveSymbolName(app, addr);
    const addrLabel = formatAddrSafe(addr);

    const primaryText = hasHighOrMedSemantic
      ? pick(naming.labelJa || naming.nameEn, naming.nameEn || naming.labelJa)
      : (symName || addrLabel || pick('不明な関数', 'Unknown function'));

    const subParts = [];
    if (addrLabel && primaryText !== addrLabel) subParts.push(addrLabel);
    if (hasHighOrMedSemantic && symName && symName !== primaryText) subParts.push(symName);
    if (semanticCard?.slotIndex != null) subParts.push(`slot ${semanticCard.slotIndex}`);

    const rowBtn = button('', 'class-tree-row class-tree-func-btn', () => {
      if (addr != null) navigateToAddress(app, sheet, addr);
    });
    setStyles(rowBtn, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      width: '100%',
      minHeight: '40px',
      padding: `6px 12px 6px ${Math.min(depth, MAX_RENDER_DEPTH) * 18 + 36}px`,
      textAlign: 'left',
      border: 'none',
      borderBottom: '1px solid var(--border, #2a2a2a)',
      borderRadius: '0px',
      background: 'transparent',
      cursor: 'pointer',
      touchAction: 'manipulation',
    });

    const leftCol = el('span', 'class-tree-row-main');
    setStyles(leftCol, {
      display: 'flex',
      flexDirection: 'column',
      minWidth: '0',
      flex: '1',
    });

    const titleSpan = el('span', 'class-tree-func-title', primaryText);
    setStyles(titleSpan, {
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    });
    leftCol.append(titleSpan);

    if (subParts.length > 0) {
      const subSpan = el('span', 'class-tree-func-sub', subParts.join(' · '));
      setStyles(subSpan, {
        fontSize: '11px',
        opacity: '0.72',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      });
      leftCol.append(subSpan);
    }

    rowBtn.append(leftCol);
    const tinyInfo = resolveTinyInfo(tinyFunctionsMap, rawEntry, addr);
    if (tinyInfo && !hideTiny) {
      const tText = tinyBadgeText(tinyInfo);
      if (tText) {
        const tinyBadge = createBadge(tText, `class-tree-badge-tiny class-tree-tiny-${String(tinyInfo.kind || 'tiny').toLowerCase()}`);
        tinyBadge.setAttribute('data-tiny-kind', String(tinyInfo.kind || 'tiny'));
        rowBtn.append(tinyBadge);
      }
    }
    const vaLocalitySource = resolveVaLocalitySource(tree, rawEntry, addr);
    if (vaLocalitySource) {
      const vaBadge = createBadge(pick('隣接推定', 'nearby'), 'class-tree-badge-va-locality');
      vaBadge.setAttribute('data-va-locality', vaLocalitySource);
      rowBtn.append(vaBadge);
    }
    if (naming?.confidence) {
      const confText = confidenceLabel(naming.confidence);
      if (confText) {
        rowBtn.append(createBadge(confText, `class-tree-conf-${naming.confidence}`));
      }
    }

    li.append(rowBtn);
    return li;
  }

  function buildFolderRow(folder, depth) {
    const folderId = String(folder.id ?? '');
    const li = el('li', 'class-tree-folder-item');
    li.setAttribute('role', 'treeitem');
    li.setAttribute('aria-expanded', 'false');
    li.setAttribute('data-folder-id', folderId);
    setStyles(li, {
      listStyle: 'none',
      borderRadius: '0px',
    });

    const chevron = el('span', 'class-tree-chevron', '▸');
    setStyles(chevron, {
      display: 'inline-block',
      width: '16px',
      flexShrink: '0',
    });

    const labelSpan = el('span', 'class-tree-folder-label', String(folder.label ?? folderId));
    setStyles(labelSpan, {
      flex: '1',
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    });

    const childList = el('ul', 'class-tree-children');
    childList.setAttribute('role', 'group');
    childList.style.display = 'none';
    setStyles(childList, {
      margin: '0',
      padding: '0',
      listStyle: 'none',
      borderRadius: '0px',
    });

    const toggleFolder = () => {
      if (closed) return;
      const isExpanded = expandedFolders.has(folderId);
      if (isExpanded) {
        expandedFolders.delete(folderId);
        folderOffsets.delete(folderId);
        hiddenSdkByFolder.delete(folderId);
        hiddenTinyByFolder.delete(folderId);
        if (typeof childList.querySelectorAll === 'function') {
          const descendants = childList.querySelectorAll('[data-folder-id]');
          for (let d = 0; d < descendants.length; d++) {
            const descId = descendants[d]?.getAttribute?.('data-folder-id');
            if (descId != null) {
              expandedFolders.delete(descId);
              folderOffsets.delete(descId);
              hiddenSdkByFolder.delete(descId);
              hiddenTinyByFolder.delete(descId);
            }
          }
        }
        li.setAttribute('aria-expanded', 'false');
        chevron.textContent = '▸';
        childList.style.display = 'none';
        childList.replaceChildren();
        updateTreeStatusLine();
      } else {
        expandedFolders.add(folderId);
        li.setAttribute('aria-expanded', 'true');
        chevron.textContent = '▾';
        childList.style.display = '';
        renderFolderPage(folderId, childList, depth + 1, false, folder.label, folder.fullPath || null);
      }
    };

    const rowBtn = button('', 'class-tree-row class-tree-folder-btn', toggleFolder);
    setStyles(rowBtn, {
      display: 'flex',
      alignItems: 'center',
      width: '100%',
      minHeight: '40px',
      padding: `6px 12px 6px ${Math.min(depth, MAX_RENDER_DEPTH) * 18 + 12}px`,
      textAlign: 'left',
      border: 'none',
      borderBottom: '1px solid var(--border, #2a2a2a)',
      borderRadius: '0px',
      background: 'transparent',
      cursor: 'pointer',
      touchAction: 'manipulation',
    });

    rowBtn.append(chevron, labelSpan);

    const srcText = sourceLabel(folder.source);
    if (srcText) rowBtn.append(createBadge(srcText, `class-tree-src-${folder.source}`));

    const fieldInfo = resolveClassFields(app, folder.label, folder.fullPath || null);
    if (fieldInfo) {
      rowBtn.append(createBadge(
        pick(`${fieldInfo.fields.length}F`, `${fieldInfo.fields.length}F`),
        'class-tree-fields-badge',
      ));
    }

    const fnCountVal = Number.isFinite(folder.functionCount) ? folder.functionCount : 0;
    rowBtn.append(createBadge(String(fnCountVal), 'class-tree-count'));

    li.append(rowBtn, childList);
    return li;
  }

  function renderFolderPage(folderId, container, depth, append, folderLabel = null, folderFullPath = null) {
    if (closed || depth > MAX_RENDER_DEPTH) return;
    let offset = append ? (folderOffsets.get(folderId) ?? 0) : 0;
    if (!append) {
      container.replaceChildren();
      folderOffsets.set(folderId, 0);
      if (folderLabel || folderFullPath) {
        const fieldsRow = buildClassFieldsRow(app, folderLabel || folderFullPath, depth, folderFullPath);
        if (fieldsRow) container.append(fieldsRow);
      }
    } else {
      // Remove only this folder's direct load-more row (never a nested child folder's button)
      const kids = Array.isArray(container.children) ? container.children : Array.from(container.children || []);
      for (let k = kids.length - 1; k >= 0; k--) {
        const ch = kids[k];
        if (ch?.getAttribute?.('data-load-more') === 'true' && ch?.getAttribute?.('data-load-more-for') === String(folderId)) {
          if (typeof ch.remove === 'function') ch.remove();
        }
      }
    }

    let sdkHiddenHere = append ? (hiddenSdkByFolder.get(folderId) ?? 0) : 0;
    let tinyHiddenHere = append ? (hiddenTinyByFolder.get(folderId) ?? 0) : 0;
    let visibleAdded = 0;
    let pagesFetched = 0;
    let page = { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
    let returnedCount = 0;

    do {
      try {
        page = tree.getChildren(folderId, { offset, limit: pageSize }) || {};
      } catch {
        page = { folders: [], functions: [], totalFolders: 0, totalFunctions: 0, hasMore: false };
      }

      const folders = Array.isArray(page.folders) ? page.folders : [];
      const functions = Array.isArray(page.functions) ? page.functions : [];
      returnedCount = folders.length + functions.length;
      offset += returnedCount;
      folderOffsets.set(folderId, offset);
      pagesFetched++;

      for (let i = 0; i < folders.length; i++) {
        const folder = folders[i];
        if (!folder || typeof folder !== 'object') continue;
        if (hideSdk && isVendorFolder(folder, learnedVendors)) {
          sdkHiddenHere++;
          continue;
        }
        container.append(buildFolderRow(folder, depth));
        visibleAdded++;
      }

      for (let i = 0; i < functions.length; i++) {
        const fnEntry = functions[i];
        if (hideTiny) {
          const fnAddr = normalizeFuncAddr(fnEntry);
          if (resolveTinyInfo(tinyFunctionsMap, fnEntry, fnAddr)) {
            tinyHiddenHere++;
            continue;
          }
        }
        container.append(buildFunctionRow(fnEntry, depth));
        visibleAdded++;
      }
    } while (visibleAdded === 0 && page.hasMore && returnedCount > 0 && pagesFetched < MAX_AUTO_ADVANCE_PAGES);

    if (sdkHiddenHere > 0) hiddenSdkByFolder.set(folderId, sdkHiddenHere);
    else hiddenSdkByFolder.delete(folderId);
    if (tinyHiddenHere > 0) hiddenTinyByFolder.set(folderId, tinyHiddenHere);
    else hiddenTinyByFolder.delete(folderId);
    updateTreeStatusLine();

    if (page.hasMore && returnedCount > 0) {
      const moreLi = el('li', 'class-tree-load-more-item');
      moreLi.setAttribute('data-load-more', 'true');
      moreLi.setAttribute('data-load-more-for', String(folderId));
      setStyles(moreLi, { listStyle: 'none', borderRadius: '0px' });

      const moreBtn = button(
        pick('さらに表示...', 'Load more...'),
        'chip class-tree-load-more-btn',
        () => renderFolderPage(folderId, container, depth, true),
      );
      setStyles(moreBtn, {
        width: '100%',
        minHeight: '40px',
        margin: '4px 0',
        borderRadius: '0px',
        touchAction: 'manipulation',
      });
      moreLi.append(moreBtn);
      container.append(moreLi);
    }
  }

  let isFocusedFolderView = false;
  let focusedFolderInfo = null;

  function formatFilterSuffix(sdkHidden, tinyHidden) {
    const parts = [];
    if (hideSdk) {
      parts.push(pick(`SDK ${sdkHidden} 件非表示`, `${sdkHidden} SDK hidden`));
    }
    if (hideTiny) {
      parts.push(pick(`極小 ${tinyHidden} 件非表示`, `${tinyHidden} tiny hidden`));
    }
    return parts.join(' / ');
  }

  function sumMapValues(map) {
    let total = 0;
    for (const v of map.values()) total += v;
    return total;
  }

  function updateTreeStatusLine() {
    if (closed || searchResultsEl.style.display !== 'none') return;
    const baseText = isFocusedFolderView && focusedFolderInfo
      ? pick(
          `フォルダ表示中: ${String(focusedFolderInfo.fullPath || focusedFolderInfo.label || focusedFolderInfo.id)}`,
          `Viewing folder: ${String(focusedFolderInfo.fullPath || focusedFolderInfo.label || focusedFolderInfo.id)}`,
        )
      : pick(
          'フォルダを押すと開きます。関数（ƒ）を押すと、その関数の画面を開きます。',
          'Tap a folder to expand it. Tap a function (ƒ) to open it.',
        );
    const suffix = formatFilterSuffix(sumMapValues(hiddenSdkByFolder), sumMapValues(hiddenTinyByFolder));
    statusLine.textContent = suffix ? `${baseText} · ${suffix}` : baseText;
  }

  function renderFocusedFolder(info) {
    focusedFolderInfo = info;
    const backBtn = button(
      pick('← ルートへ戻る', '← Back to Root'),
      'class-tree-back-root-btn',
      () => {
        isFocusedFolderView = false;
        focusedFolderInfo = null;
        resetToRootTree();
      },
    );
    backBtn.setAttribute('data-back-to-root', 'true');
    setStyles(backBtn, {
      minHeight: '36px',
      marginBottom: '6px',
      borderRadius: '0px',
      cursor: 'pointer',
    });
    const folderUl = el('ul', 'class-tree-root-list');
    setStyles(folderUl, { margin: '0', padding: '0', listStyle: 'none', borderRadius: '0px' });
    treeContainer.replaceChildren(backBtn, folderUl);
    isFocusedFolderView = true;
    expandedFolders.clear();
    folderOffsets.clear();
    hiddenSdkByFolder.clear();
    hiddenTinyByFolder.clear();
    expandedFolders.add(String(info.id));
    updateTreeStatusLine();
    renderFolderPage(String(info.id), folderUl, 0, false, info.label || info.fullPath || null, info.fullPath || null);
  }

  function resetToRootTree() {
    isFocusedFolderView = false;
    focusedFolderInfo = null;
    expandedFolders.clear();
    folderOffsets.clear();
    hiddenSdkByFolder.clear();
    hiddenTinyByFolder.clear();
    expandedFolders.add(rootId);
    const freshRootUl = el('ul', 'class-tree-root-list');
    setStyles(freshRootUl, { margin: '0', padding: '0', listStyle: 'none', borderRadius: '0px' });
    treeContainer.replaceChildren(freshRootUl);
    renderTreeMode();
    renderFolderPage(rootId, freshRootUl, 0, false);
  }

  function renderTreeMode() {
    if (closed) return;
    clearBtn.style.display = 'none';
    searchResultsEl.style.display = 'none';
    searchResultsEl.replaceChildren();
    treeContainer.style.display = '';
    if (treeFilterDirty) {
      treeFilterDirty = false;
      if (isFocusedFolderView && focusedFolderInfo) {
        renderFocusedFolder(focusedFolderInfo);
      } else {
        resetToRootTree();
      }
      return;
    }
    updateTreeStatusLine();
  }

  function runSearch() {
    if (closed) return;
    const q = (searchInput.value || '').trim();
    if (!q) {
      renderTreeMode();
      return;
    }

    clearBtn.style.display = '';
    treeContainer.style.display = 'none';
    searchResultsEl.style.display = '';
    searchResultsEl.replaceChildren();

    let matches = [];
    if (typeof tree.search === 'function') {
      try {
        const fetchLimit = (hideSdk || hideTiny) ? Math.min(searchLimit * 4, 400) : searchLimit;
        const res = tree.search(q, { limit: fetchLimit });
        matches = Array.isArray(res?.matches) ? res.matches : [];
      } catch {
        matches = [];
      }
    }

    let searchHiddenSdk = 0;
    let searchHiddenTiny = 0;
    if (hideSdk || hideTiny) {
      const filtered = [];
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (!m || typeof m !== 'object') continue;
        if (hideSdk && isVendorFolder(m, learnedVendors)) {
          searchHiddenSdk++;
          continue;
        }
        if (hideTiny && m.kind === 'function') {
          const mAddr = normalizeFuncAddr(m.addr ?? m);
          if (resolveTinyInfo(tinyFunctionsMap, m, mAddr)) {
            searchHiddenTiny++;
            continue;
          }
        }
        filtered.push(m);
      }
      matches = filtered.slice(0, searchLimit);
    }

    const searchFilterSuffix = formatFilterSuffix(searchHiddenSdk, searchHiddenTiny);
    const searchBaseStatus = pick(
      `「${q}」の検索結果: ${matches.length} 件`,
      `${matches.length} matches for "${q}"`,
    );
    statusLine.textContent = searchFilterSuffix
      ? `${searchBaseStatus} · ${searchFilterSuffix}`
      : searchBaseStatus;

    if (matches.length === 0) {
      const empty = el(
        'div',
        'hint class-tree-search-empty',
        pick('一致するクラス・関数は見つかりませんでした。', 'No matching classes or functions found.'),
      );
      setStyles(empty, { borderRadius: '0px' });
      searchResultsEl.append(empty);
      return;
    }

    const ul = el('ul', 'class-tree-search-list');
    setStyles(ul, { margin: '0', padding: '0', listStyle: 'none', borderRadius: '0px' });

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      if (!m || typeof m !== 'object') continue;
      const li = el('li', 'class-tree-search-item');
      setStyles(li, { listStyle: 'none', borderRadius: '0px' });

      const addr = m.kind === 'function' ? normalizeFuncAddr(m.addr) : null;
      const semanticCard = addr != null ? resolveSemanticCard(app, addr) : null;
      const hasSemantic = Boolean(
        semanticCard?.naming
        && semanticCard.naming.confidence !== 'low'
        && (semanticCard.naming.labelJa || semanticCard.naming.nameEn),
      );
      const labelText = hasSemantic
        ? pick(
            semanticCard.naming.labelJa || semanticCard.naming.nameEn,
            semanticCard.naming.nameEn || semanticCard.naming.labelJa,
          )
        : String(m.label ?? m.fullPath ?? m.nodeId ?? '');

      const subText = m.kind === 'function'
        ? [formatAddrSafe(addr), m.fullPath].filter(Boolean).join(' · ')
        : String(m.fullPath ?? '');

      const rowBtn = button('', 'class-tree-row class-tree-search-hit', () => {
        if (m.kind === 'function' && addr != null) {
          navigateToAddress(app, sheet, addr);
        } else if (m.kind === 'folder' && m.nodeId != null) {
          // Return to tree view and focus matched folder with a Back-to-Root control
          searchInput.value = '';
          renderTreeMode();
          renderFocusedFolder({
            id: String(m.nodeId),
            label: m.label || null,
            fullPath: m.fullPath || null,
          });
        }
      });
      setStyles(rowBtn, {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        width: '100%',
        minHeight: '40px',
        textAlign: 'left',
        border: 'none',
        borderBottom: '1px solid var(--border, #2a2a2a)',
        borderRadius: '0px',
        background: 'transparent',
        cursor: 'pointer',
        touchAction: 'manipulation',
      });

      const leftCol = el('span', 'class-tree-row-main');
      setStyles(leftCol, {
        display: 'flex',
        flexDirection: 'column',
        minWidth: '0',
        flex: '1',
      });
      leftCol.append(el('span', 'class-tree-search-title', labelText));
      if (subText) {
        const sub = el('span', 'class-tree-search-sub', subText);
        setStyles(sub, { fontSize: '11px', opacity: '0.72' });
        leftCol.append(sub);
      }

      rowBtn.append(leftCol);
      if (m.kind === 'function') {
        const tinyInfo = resolveTinyInfo(tinyFunctionsMap, m, addr);
        if (tinyInfo && !hideTiny) {
          const tText = tinyBadgeText(tinyInfo);
          if (tText) {
            const tinyBadge = createBadge(tText, `class-tree-badge-tiny class-tree-tiny-${String(tinyInfo.kind || 'tiny').toLowerCase()}`);
            tinyBadge.setAttribute('data-tiny-kind', String(tinyInfo.kind || 'tiny'));
            rowBtn.append(tinyBadge);
          }
        }
        const vaLocalitySource = resolveVaLocalitySource(tree, m, addr);
        if (vaLocalitySource) {
          const vaBadge = createBadge(pick('隣接推定', 'nearby'), 'class-tree-badge-va-locality');
          vaBadge.setAttribute('data-va-locality', vaLocalitySource);
          rowBtn.append(vaBadge);
        }
      }
      rowBtn.append(
        createBadge(
          m.kind === 'function' ? pick('関数', 'Fn') : pick('フォルダ', 'Dir'),
          `class-tree-kind-${m.kind || 'folder'}`,
        ),
      );
      if (m.confidence) {
        const confText = confidenceLabel(m.confidence);
        if (confText) rowBtn.append(createBadge(confText, `class-tree-conf-${m.confidence}`));
      }

      li.append(rowBtn);
      ul.append(li);
    }

    searchResultsEl.append(ul);
  }

  searchInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      if (searchTimer != null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      runSearch();
    } else if (event.key === 'Escape') {
      const hasActiveFilter = (searchInput.value || '').trim() !== '' || isFocusedFolderView || searchResultsEl.style.display !== 'none';
      if (searchTimer != null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      if (!hasActiveFilter) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      searchInput.value = '';
      renderTreeMode();
      if (isFocusedFolderView) resetToRootTree();
    }
  });

  searchInput.addEventListener('input', (event) => {
    if (closed) return;
    if (event?.isComposing) return;
    if (searchTimer != null) clearTimeout(searchTimer);
    const val = (searchInput.value || '').trim();
    if (!val) {
      renderTreeMode();
      if (isFocusedFolderView) resetToRootTree();
      return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = null;
      runSearch();
    }, SEARCH_DEBOUNCE_MS);
  });
  searchInput.addEventListener('compositionend', () => {
    if (closed) return;
    if (searchTimer != null) clearTimeout(searchTimer);
    const val = (searchInput.value || '').trim();
    if (!val) {
      renderTreeMode();
      if (isFocusedFolderView) resetToRootTree();
      return;
    }
    searchTimer = setTimeout(() => {
      searchTimer = null;
      runSearch();
    }, SEARCH_DEBOUNCE_MS);
  });

  // Initial lazy root render (only immediate children of rootId)
  const rootId = tree.rootId || 'root';
  const rootList = el('ul', 'class-tree-root-list');
  setStyles(rootList, {
    margin: '0',
    padding: '0',
    listStyle: 'none',
    borderRadius: '0px',
  });
  treeContainer.append(rootList);
  expandedFolders.add(rootId);
  renderTreeMode();
  renderFolderPage(rootId, rootList, 0, false);

  return {
    sheet,
    rootEl,
    searchInput,
    treeContainer,
    filters: { hideSdkBtn, hideTinyBtn },
    close: () => sheet.close(),
    isEmpty: false,
  };
}
