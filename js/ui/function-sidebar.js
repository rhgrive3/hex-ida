// @ts-check
/*
 * The function list beside the code on a wide screen.
 *
 * It belongs to the shell, not to a screen: its filter and scroll position
 * stay while the reader moves from function to function. CSS decides when
 * there is room for it (css/theme.css, a container query that also accounts
 * for the docked assistant); this module builds and refreshes the list only
 * while it is really displayed, so a phone pays nothing for it.
 */
import { h, uiButton, plainTextInput, VirtualList } from './primitives.js';
import { rowHeightFor } from './dense-rows.js';
import { inferredForRow, inferredText } from './inferred-name.js';
import { functionCountLabel, getCanonicalCounts, onFunctionIndexChange } from './canonical-counts.js';

const REFRESH_DELAY = 200;
/** A pause after a key press: short enough to feel immediate, long enough to
 * skip the letters in between while typing. */
const TYPING_DELAY = 120;
const PAGE = 1_000_000;
const OBJC_METHOD = /^([-+]\[\S+ )(.+\])$/;

// Break long identifiers between words without changing the symbol text.
export function addNameBreaks(node) {
  const words = node.textContent.split(/(?<=[a-z])(?=[A-Z])/);
  if (words.length < 2) return;
  node.replaceChildren(words[0]);
  for (const word of words.slice(1)) node.append(h('wbr'), word);
}

/**
 * @param {{
 *   app: any,
 *   text: (ja: string, en: string) => string,
 *   query: (q: string, options: { signal: AbortSignal, limit: number, showLibraries: boolean }) => Promise<any>,
 *   labelOf: (item: any) => string,
 *   currentFunction: () => (bigint | null),
 *   open: (address: bigint) => void,
 *   isBusy: () => boolean,
 *   mount: (root: HTMLElement) => void,
 * }} options
 */
export function createFunctionSidebar({ app, text, query, labelOf, currentFunction, open, isBusy, mount }) {
  const profile = app.backend?.memoryProfile;
  const root = h('aside', 'ui-function-list');
  const head = h('div', 'ui-function-list-head');
  const search = h('input', 'ui-function-filter');
  search.type = 'search';
  plainTextInput(search, { enterKeyHint: 'go' });
  const collapse = uiButton('', { cls: 'ui-icon-action ui-function-list-toggle', icon: 'forward', iconOnly: true, onClick: () => setCollapsed(!collapsed) });
  head.append(search, collapse);
  const body = h('div', 'ui-function-list-body');
  const foot = h('div', 'ui-function-list-foot');
  root.append(head, body, foot);

  let collapsed = app.prefs?.functionList === false;
  let list = null;
  let rows = [];
  let showLibraries = app.uiResume?.explorerHideLibrary === false;
  let displayed = false;
  let stale = true;
  let timer = 0;
  let controller = null;
  let current = null;
  let landing = null;
  let destroyed = false;
  let mounted = false;
  let scrollTop = 0;
  let suspendedView = null;
  /** Where this module last left the list, and whether the reader moved it since. */
  let placedTop = 0;
  let readerMoved = false;
  const placed = () => { placedTop = list?.renderedTop ?? 0; };

  const setLabels = () => {
    root.setAttribute('aria-label', text('関数一覧', 'Functions'));
    search.placeholder = text('関数を絞り込む', 'Filter functions');
    search.setAttribute('aria-label', search.placeholder);
    const label = collapsed ? text('関数一覧を表示', 'Show functions') : text('関数一覧を隠す', 'Hide functions');
    collapse.setAttribute('aria-label', label);
    collapse.setAttribute('aria-expanded', String(!collapsed));
    collapse.title = label;
  };

  // REG-SIDEBAR-BLANK (tests/issue-bainary-L5-canonical-counts.test.mjs): opened
  // right after the file, the list was an empty column for 1.6 s while the
  // library index was built. The body always says what it is waiting for.
  const showLoading = () => {
    const hint = h('p', 'ui-hint', isBusy() ? text('関数を探しています…', 'Finding functions…') : text('関数を読み込んでいます…', 'Loading functions…'));
    hint.setAttribute('role', 'status');
    body.replaceChildren(hint);
  };

  const listRowHeight = () => body.classList.contains('show-method-names') ? Math.max(68, rowHeightFor(4))
    : body.classList.contains('show-inferred-names') ? Math.max(42, rowHeightFor(4)) : rowHeightFor(4);

  const openRow = event => open(BigInt(event.currentTarget.dataset.address));
  const rowFor = (item) => {
    const address = BigInt(item.addr);
    const label = labelOf(item);
    const row = h('button', 'ui-function-list-row mono');
    // REG-SIDEBAR-OBJC-NAMES: thirteen methods of AppController all read
    // "-[AppController applicatio…". The class gives way first, so what is cut
    // off is the part the neighbours share.
    const method = OBJC_METHOD.exec(label);
    const inferred = inferredForRow(app, item);
    const suggestion = inferred && inferredText(inferred);
    if (method) {
      row.classList.add('is-method');
      const owner = h('span', 'ui-fn-class', method[1]);
      const selector = h('span', 'ui-fn-selector', method[2]);
      if (body.classList.contains('show-method-names')) {
        addNameBreaks(owner);
        addNameBreaks(selector);
      }
      row.append(owner, selector);
    } else if (suggestion) row.append(h('span', 'ui-fn-symbol', label));
    else row.textContent = label;
    if (suggestion) {
      row.classList.add('has-inferred');
      row.append(h('span', 'ui-inferred-name', suggestion));
    }
    row.type = 'button';
    row.title = (label ? label + '\n' : '') + (suggestion ? suggestion + '\n' : '') + `0x${address.toString(16).toUpperCase()}`;
    row.dataset.address = address.toString();
    if (/^(sub_|loc_|fun_)[0-9a-f]+$/i.test(label)) row.classList.add('is-unnamed');
    if (address === current) row.setAttribute('aria-current', 'true');
    row.addEventListener('click', openRow);
    return row;
  };

  const updateCurrent = () => {
    const next = currentFunction();
    const changed = next !== current;
    if (changed && current === landing) landing = null;
    current = next;
    if (next == null) {
      if (root.dataset.current) delete root.dataset.current;
    } else if (!root.dataset.current) root.dataset.current = 'true'; // css/screens/shell.css
    return changed;
  };

  const revealCurrent = () => {
    // REG-DEVICE-LANDING (workbench-columns.browser): main can be hundreds
    // of rows down. Highlight the automatic target without moving the list,
    // even when discovery refreshes it or a phone first opens its sidebar.
    if (current == null || current === landing) return;
    const index = indexOf(current);
    // The row the reader just pressed is already in view: do not move the list.
    if (index >= 0) list.scrollToIndex(index);
    // The function just opened is the one to hold from here on.
    placed();
    readerMoved = false;
  };

  const markCurrent = ({ reveal = true } = {}) => {
    // Called for every scroll frame of the listing.
    if (!updateCurrent() || !list) return;
    const address = current?.toString();
    const selector = address == null ? '[aria-current]' : `[aria-current], [data-address="${address}"]`;
    for (const row of list.window.querySelectorAll(selector)) {
      if (address != null && row.dataset.address === address) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
    if (reveal) revealCurrent();
  };

  const showFoot = (total, hidden, partial) => {
    const { countState } = getCanonicalCounts(app).functions;
    const label = functionCountLabel(countState, text, partial);
    const count = h('span', null, total || !isBusy() ? text(`${total.toLocaleString()} 件`, `${total.toLocaleString()} functions`) : '');
    if (label) count.append(h('span', 'ui-count-state', label));
    foot.replaceChildren(count);
    if (hidden > 0 || showLibraries) {
      const libraries = uiButton(showLibraries
        ? text('ライブラリを隠す', 'Hide libraries')
        : text(`＋ライブラリ ${hidden.toLocaleString()}`, `+ ${hidden.toLocaleString()} in libraries`), {
        cls: 'ui-function-list-libraries', pressed: showLibraries,
        onClick: () => {
          showLibraries = !showLibraries;
          app.setUiResume?.({ explorerHideLibrary: !showLibraries });
          void refresh();
        },
      });
      if (label && !showLibraries) libraries.setAttribute('aria-description', label);
      foot.append(libraries);
    }
  };

  /** The address and offset to hold still while the list grows: the first
   * visible row once the reader has scrolled, before that the open function.
   * Null at the untouched top without one. */
  const visibleAnchor = () => {
    if (!list || !rows.length) return null;
    const scrolled = list.root.scrollTop;
    if (Math.abs(scrolled - placedTop) > 1) { readerMoved = scrolled > 0; placedTop = scrolled; }
    const holdCurrent = !readerMoved && current != null;
    if (!scrolled && !holdCurrent) return null;
    const height = list.root.clientHeight;
    if (!height) return null; // laid out nowhere, so no row is in view
    const top = list.root.getBoundingClientRect().top;
    // REG-SIDEBAR-GROW (workbench-columns.browser): 54 named functions became
    // all 10,461 two seconds after opening. The list stood at its top, so
    // nothing was held, and the marked function left the view. It stays where
    // it is; only a list without it in view keeps its top (REG-DEVICE-LANDING).
    if (holdCurrent) {
      for (const row of list.window.querySelectorAll('[aria-current="true"]')) {
        const offset = row.parentElement.getBoundingClientRect().top - top;
        if (offset > -list.rowHeight && offset < height) return { addr: current, top: offset };
      }
    }
    if (scrolled) {
      for (const node of list.window.children) {
        const offset = node.getBoundingClientRect().top - top;
        if (offset >= height) break;
        if (offset > -list.rowHeight) {
          const item = rows[Number(node.dataset.virtualIndex)];
          return { addr: BigInt(item.addr), top: offset };
        }
      }
    }
    return null;
  };
  /** Selection needs an exact match. A scroll anchor can follow a removed row. */
  const indexOf = (addr, allowNext = false) => {
    // REG-SIDEBAR-WORK (tests/ui/workbench-columns.browser.mjs): clearing
    // the filter leaves ranked results on screen until the next query resolves.
    if (body.dataset.query.trim()) {
      const index = rows.findIndex((item) => BigInt(item.addr) === addr);
      return index < 0 && allowNext ? rows.findIndex((item) => BigInt(item.addr) > addr) : index;
    }
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (BigInt(rows[middle].addr) < addr) low = middle + 1; else high = middle;
    }
    return low < rows.length && (allowNext || BigInt(rows[low].addr) === addr) ? low : -1;
  };
  async function refresh({ openFirst = false } = {}) {
    clearTimeout(timer);
    timer = 0;
    if (destroyed) return;
    if (!displayed || collapsed || app.backend?.uiSuspended) { stale = true; return; }
    stale = false;
    if (!list) showLoading();
    controller?.abort('function-list-replaced');
    const own = controller = new AbortController();
    const input = search.value;
    const currentRequest = () => !own.signal.aborted && !destroyed && input === search.value;
    try {
      const filter = input.trim();
      const found = await query(filter, { signal: own.signal, limit: PAGE, showLibraries });
      if (!currentRequest()) return;
      const sameQuery = body.dataset.query === input;
      // REG-SIDEBAR-ANCHOR: discovery inserts functions above the reader's
      // place. Keep the row they are looking at, not the pixel offset: with
      // 40,000 new rows the same offset is a different part of the file.
      // #10239 (mobile-state.mjs): preserve both a zero scroll offset
      // and the row visible before suspension if discovery inserted rows.
      const saved = sameQuery ? suspendedView : null;
      const anchor = sameQuery ? visibleAnchor() ?? saved?.anchor : null;
      suspendedView = null;
      if (!sameQuery) readerMoved = false;
      // The window is rebuilt by position: a focused row would hand its focus
      // to whatever function now stands at its number, and Enter would open that.
      const active = /** @type {HTMLElement | null} */ (document.activeElement);
      const focused = sameQuery && active && list?.window.contains?.(active)
        ? /** @type {HTMLElement | null} */ (active.closest?.('[data-address]'))?.dataset.address : null;
      rows = found || [];
      body.dataset.query = input;
      // REG-10194-NAMES (workbench-columns): the same long selector can
      // occur on different classes. Give filtered matches separate lines,
      // keeping one height throughout the virtual window.
      const visibleRows = filter ? Math.max(1, Math.ceil(body.clientHeight / rowHeightFor(4))) : 0;
      const methods = filter && rows.slice(0, visibleRows).some(item => OBJC_METHOD.test(labelOf(item)));
      body.classList.toggle('show-method-names', Boolean(methods));
      // REG-INFERRED-NAMES (tests/ui/inferred-names.browser.mjs): twenty rows
      // read "推定 getCoinField_Ab…". Matches on an inferred name get a second line.
      body.classList.toggle('show-inferred-names', Boolean(filter && rows.some(item => item.inferred)));
      const rowHeight = listRowHeight();
      if (list && list.rowHeight !== rowHeight) { list.dispose(); list = null; }
      // REG-SIDEBAR-WORK (tests/ui/workbench-columns.browser.mjs): update
      // before building rows, even if the last selected function disappeared.
      updateCurrent();
      if (!rows.length) {
        list?.dispose();
        list = null;
        if (isBusy()) showLoading();
        else body.replaceChildren(h('p', 'ui-hint', filter ? text('該当する関数はありません', 'No matching functions')
          : found?.hiddenCount > 0 ? text('ライブラリ以外の関数はありません', 'Only library functions were found')
            : text('関数は見つかりませんでした', 'No functions were found')));
      } else {
        const index = anchor ? indexOf(anchor.addr, true) : -1;
        if (list) list.setItems(rows, anchor && { index, offset: anchor.top });
        else {
          list = new VirtualList({ items: rows, rowHeight, dense: true, overscan: profile?.sidebarOverscan ?? 12, renderRow: rowFor, ariaLabel: text('関数一覧', 'Functions') });
          body.replaceChildren(list.root);
          if (index >= 0) list.placeRow(index, anchor.top);
        }
        // Names arriving in the background must not throw the reader back to the top.
        const restored = saved != null;
        if (!anchor && restored) { list.root.scrollTop = scrollTop; list.render(); }
        scrollTop = 0;
        placed();
        if (!anchor && !restored) revealCurrent();
        if (focused) (list.window.querySelector(`[data-address="${focused}"]`) ?? list.root).focus({ preventScroll: true });
      }
      showFoot(Number(found?.queryPage?.total ?? rows.length), Number(found?.hiddenCount || 0), found?.completeness === 'partial');
      // REG-SIDEBAR-ENTER-OWNER: only the Enter request whose rows were
      // just published may navigate; a cancelled refresh can still resolve.
      if (openFirst && mounted && displayed && !collapsed && rows.length && currentRequest()) open(BigInt(rows[0].addr));
    } catch (error) {
      if (!currentRequest() || (list && error?.name === 'AbortError')) return;
      list?.dispose();
      list = null;
      rows = [];
      foot.replaceChildren();
      // An abort that is not ours (the library index was replaced) leaves
      // nothing on its way, so waiting text would never go away.
      const failed = h('p', 'ui-hint', text('関数一覧を表示できません', 'Could not list functions'));
      failed.setAttribute('role', 'alert');
      body.replaceChildren(failed, uiButton(text('もう一度読み込む', 'Try again'), { cls: 'ui-secondary-action', onClick: () => void refresh() }));
    }
  }

  const invalidate = () => {
    stale = true;
    if (!displayed || collapsed || destroyed || timer) return;
    // Discovery reports new functions many times a second; a list of a hundred
    // thousand must not spend that time rebuilding itself. The pause follows
    // the number of functions, not a measured time (G-CLOCK).
    // REG-SIDEBAR-FIRST-HIT: on first open the filter can already be
    // present when 153,492 starts arrive. Don't add another 1.5 s while
    // the reader has no result. Coalesce subsequent notifications above.
    const pause = !rows.length && search.value.trim() ? TYPING_DELAY
      : Math.max(REFRESH_DELAY, Math.ceil(Number(app.symbols?.funcs?.length || 0) / 100));
    timer = setTimeout(() => void refresh(), pause); // clock-ok: paces redraws of the list (UI only)
  };

  const unsubscribeIndex = onFunctionIndexChange(app, invalidate);

  // REG-SIDEBAR-TYPING: the pause above is for names arriving in the
  // background. A key press waited it out too: 1.5 s for 154,000 functions.
  const onTyped = () => {
    controller?.abort('function-list-input-changed');
    clearTimeout(timer);
    stale = true;
    timer = setTimeout(() => void refresh(), TYPING_DELAY); // clock-ok: debounces the filter field (UI only)
  };

  function setCollapsed(next, remember = true) {
    collapsed = !!next;
    root.classList.toggle('is-collapsed', collapsed);
    if (remember && app.prefs) { app.prefs.functionList = !collapsed; app.saveSettings?.('functionList'); }
    setLabels();
    if (!collapsed && stale) void refresh();
  }

  search.addEventListener('input', (event) => { if (!event.isComposing) onTyped(); });
  search.addEventListener('compositionend', onTyped);
  search.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (list && rows.length > 0) {
        // A virtual window contains overscan rows above the visible list. Do
        // not jump backward or change the reader's scroll position to focus one.
        const viewport = list.root.getBoundingClientRect();
        const visible = [...list.window.querySelectorAll('button.ui-function-list-row')].find((row) => {
          const bounds = row.getBoundingClientRect();
          return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
        });
        visible?.focus({ preventScroll: true });
      }
    }
    if (event.key === 'Escape' && search.value) { event.preventDefault(); event.stopPropagation(); search.value = ''; onTyped(); }
    if (event.key === 'Enter') {
      event.preventDefault();
      // Enter means the first match of what is typed now, not of the list
      // that is still on screen from the previous letter.
      void refresh({ openFirst:true });
    }
  });
  body.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const row = event.target.closest?.('[data-virtual-index]');
    if (!row || !list) return;
    event.preventDefault();
    const index = Number(row.dataset.virtualIndex) + (event.key === 'ArrowDown' ? 1 : -1);
    if (index < 0) { search.focus(); return; }
    list.scrollToIndex(index, { align: 'nearest' });
    list.window.querySelector(`[data-virtual-index="${index}"] button`)?.focus({ preventScroll: true });
  });

  root.classList.toggle('is-collapsed', collapsed);
  setLabels();
  showLoading();
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    const now = root.offsetWidth > 0;
    if (now === displayed) return;
    displayed = now;
    if (displayed && stale) void refresh();
  }) : null;
  observer?.observe(root);

  const releaseRows = () => {
    if (!profile) return;
    clearTimeout(timer);
    timer = 0;
    controller?.abort('function-list-hidden');
    if (list) {
      scrollTop = list.root.scrollTop;
      suspendedView = { anchor:visibleAnchor() };
    }
    list?.dispose();
    list = null;
    rows = [];
    current = null;
    body.replaceChildren();
    stale = true;
  };
  const resume = () => {
    if (mounted && displayed && stale && !destroyed && !document.hidden) void refresh();
  };
  const visibility = () => document.hidden ? releaseRows() : resume();
  if (profile) {
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', releaseRows);
    window.addEventListener('pageshow', resume);
  }

  const onUiResumeChanged = () => {
    if (destroyed) return;
    const next = app.uiResume?.explorerHideLibrary === false;
    if (next === showLibraries) return;
    showLibraries = next;
    invalidate();
  };
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('hex:ui-resume-changed', onUiResumeChanged);
  }

  return {
    root,
    /** Show the list on screens that show code; `visible` is about the route, CSS decides about room. */
    setVisible(visible, drawerOpen = false) {
      // A compact drawer is explicitly opened; a desktop preset must not
      // hide its rows or overwrite the user's desktop collapse preference.
      const next = !drawerOpen && app.prefs?.functionList === false;
      if (visible && collapsed !== next) setCollapsed(next, false);
      // Off the code screens it leaves the page: a hidden list would still be
      // the first list and the first field there for keyboard and scripts.
      if (visible && !mounted) {
        mount(root);
        if (list) { list.root.scrollTop = scrollTop; list.render(); placed(); }
      } else if (!visible && mounted) {
        scrollTop = list?.root.scrollTop ?? scrollTop;
        releaseRows();
        root.remove();
      }
      mounted = visible;
      if (!visible) return;
      if (profile && !list && stale) resume();
      if (list && list.rowHeight !== listRowHeight()) invalidate();
      markCurrent();
    },
    markCurrent,
    setLanding(address) { landing = address; },
    invalidate,
    /** Another file: nothing typed or scrolled for the old one applies. */
    reset() {
      controller?.abort('function-list-reset');
      list?.dispose();
      list = null;
      rows = [];
      current = null;
      landing = null;
      suspendedView = null;
      scrollTop = 0;
      readerMoved = false;
      search.value = '';
      showLibraries = app.uiResume?.explorerHideLibrary === false;
      delete body.dataset.query;
      showLoading();
      foot.replaceChildren();
      invalidate();
    },
    refreshLanguage() {
      setLabels();
      list?.root.setAttribute('aria-label', text('関数一覧', 'Functions'));
      if (!list) showLoading();
      invalidate();
    },
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      controller?.abort('function-list-destroyed');
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('hex:ui-resume-changed', onUiResumeChanged);
      }
      if (profile) {
        document.removeEventListener('visibilitychange', visibility);
        window.removeEventListener('pagehide', releaseRows);
        window.removeEventListener('pageshow', resume);
      }
      unsubscribeIndex?.();
      observer?.disconnect();
      list?.dispose();
      root.remove();
    },
  };
}
