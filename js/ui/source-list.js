// @ts-check
/*
 * The source list: one column that holds the open file, the places, and the
 * sections that belong to them. The parts are the elements the product shell
 * already made (js/ui/product-base.js); here they stand in one flow, so a
 * place or a section can be added, moved or hidden without anybody computing
 * an offset.
 *
 *  - wide windows: a column beside the content. It can be hidden and made
 *    wider, and both are remembered (js/ui/source-list-layout.js)
 *  - narrow windows: the same column is a drawer over the content
 */
import { pick } from '../i18n.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { toBigIntAddress } from '../core/address.js';
import { menu, toast } from '../ui.js';
import { attachTouchLongPress, h, uiButton } from './primitives.js';
import { icon } from './icons.js';
import { EXPLORER_SCOPES, functionTabPath } from './registry.js';
import { bookmarkLabel } from './product-base.js';
import {
  PLACES, SECTIONS, WIDTH_MAX, WIDTH_MIN, defaultSourceList, readSourceList, reconcileSourceListPending, resetSourceList, retrySourceList,
} from './source-list-layout.js';

/** As long as the transition in css/screens/shell.css. */
const MOVE_MS = 220;
/**
 * REG-SOURCE-LIST-NO-STORAGE (tests/ui/source-list-layout.test.mjs): a browser that blocks
 * storage throws on the property itself, before any call. The column then
 * works with its first arrangement for this visit.
 * @returns {Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>}
 */
export function storageOf() {
  const none = { getItem: () => null, setItem() { throw new Error('storage-unavailable'); }, removeItem() { /* nothing was kept */ } };
  try { return globalThis.localStorage ?? none; } catch { return none; }
}
/** Rows a short section shows; the rest is one tap away. */
const ROWS = 5;
const RECENT_LIMIT = 8;

/**
 * ⌃⌘S as in every Mac app; Ctrl+Alt+S where there is no ⌘ key.
 * @param {KeyboardEvent} event
 */
export function isSourceListShortcut(event) {
  if (event.code !== 'KeyS' || !event.ctrlKey || event.shiftKey || event.repeat || event.isComposing) return false;
  if (event.metaKey) return !event.altKey;
  // REG-SOURCE-LIST-ALTGR (tests/ui/source-list-layout.test.mjs): on a Polish
  // keyboard AltGr+S types ś and arrives as Ctrl+Alt+S. It must stay a letter.
  return event.altKey && !event.getModifierState?.('AltGraph');
}

/**
 * @param {{ app: any, ui: any, shell: HTMLElement, chrome: HTMLElement, nav: HTMLElement, wide: MediaQueryList, signal: AbortSignal, root: HTMLElement }} parts
 */
export function installSourceList({ app, ui, shell, chrome, nav, wide, signal, root }) {
  const { router, actions } = ui;
  const storage = storageOf();
  /** @type {import('./source-list-layout.js').SourceList} */
  let list = defaultSourceList();
  let unreadable = false;
  // REG-JAN01-R08 (general-settings-reliability.browser): a failed map
  // write stays in this visit and is retried together with the next change,
  // not overwritten by the older stored map. Merge only locally dirty
  // fields into the latest validated storage. Never replace unreadable data.
  let pending = {};
  let pendingBasis = {};
  let conflicted = false;
  const read = () => {
    try {
      const latest = readSourceList(storage);
      // REG-JAN01-REV03: convergence on a validated peer read retires
      // only satisfied/withdrawn pending fields; a real conflict survives.
      const reconciled = reconcileSourceListPending(latest, pending, pendingBasis);
      pending = reconciled.change;
      for (const key of Object.keys(pendingBasis)) {
        if (!Object.hasOwn(pending, key)) delete pendingBasis[key];
      }
      conflicted = reconciled.blocked.length > 0;
      list = { ...latest, ...pending };
      unreadable = false;
    } catch { unreadable = true; }
  };
  read();
  const save = (change) => {
    const retries = { ...pendingBasis };
    for (const key of Object.keys(change)) {
      if (!Object.hasOwn(pending, key)) pendingBasis[key] = list[key];
    }
    pending = { ...pending, ...change };
    list = { ...list, ...change };
    try {
      const { list: saved, blocked } = retrySourceList(storage, pending, retries);
      for (const key of Object.keys(pending)) {
        if (!blocked.includes(key)) { delete pending[key]; delete pendingBasis[key]; }
      }
      list = { ...saved, ...pending };
      unreadable = false;
      conflicted = blocked.length > 0;
      return !conflicted;
    } catch {
      // REG-SIDEBAR-WITHDRAW (#10298): a failed independent write must
      // not pin a withdrawn collection over the peer's confirmed value.
      read();
      return false;
    }
  };
  const warnNotSaved = () => toast(pick(
    'サイドバーの設定を保存できませんでした。変更は今回の表示にのみ適用しました。',
    'Could not save the sidebar settings. Changes apply for this visit only.'));


  /* ── one column ─────────────────────────────────────────────────────── */
  const side = h('div', 'nt-source');
  side.id = 'source-list';
  const body = h('div', 'nt-source-body');
  const sectionNodes = {
    scopes: h('nav', 'nt-source-section nt-source-scopes'),
    bookmarks: h('section', 'nt-source-section nt-source-bookmarks'),
    recent: h('section', 'nt-source-section nt-source-recent'),
    functions: h('div', 'nt-source-functions'),
  };
  for (const id of ['scopes', 'bookmarks', 'recent']) sectionNodes[id].hidden = true;
  const edit = uiButton('', { cls: 'nt-source-edit', onClick: () => openEditor() });
  const foot = h('div', 'nt-source-foot');
  foot.append(edit);
  const edge = h('div', 'nt-source-edge');
  edge.tabIndex = 0;
  edge.setAttribute('role', 'separator');
  edge.setAttribute('aria-orientation', 'vertical');
  edge.setAttribute('aria-controls', side.id);
  edge.setAttribute('aria-valuemin', String(WIDTH_MIN));
  edge.setAttribute('aria-valuemax', String(WIDTH_MAX));
  const file = shell.querySelector(':scope > .titlebar');
  if (file) side.append(file);
  body.append(nav);
  side.append(body, foot, edge);
  shell.prepend(side);
  const listed = shell.querySelector(':scope > .ui-function-list');
  if (listed) sectionNodes.functions.append(listed);

  /* ── places ─────────────────────────────────────────────────────────── */
  const extra = new Map();
  const placeButton = (place) => {
    if (place.primary) return /** @type {HTMLElement | null} */ (nav.querySelector(`[data-route-id="${place.id}"]`));
    let button = extra.get(place.id);
    if (!button) {
      button = uiButton(null, { cls: 'ui-nav-item', onClick: () => (place.route ? router.navigate(place.route) : actions.run('command.run', place.command)) });
      button.append(icon(place.icon, { size: 20, cls: 'ui-nav-icon' }) || '', h('span', 'ui-nav-label'));
      button.dataset.place = place.id;
      extra.set(place.id, button);
    }
    button.querySelector('.ui-nav-label').textContent = pick(place.ja, place.en);
    return button;
  };
  const arrange = () => {
    const before = nav.querySelector('.ai-launcher');
    for (const { id, on } of list.places) {
      const place = PLACES.find((item) => item.id === id);
      if (!place) continue;
      if (!on && !place.primary) { extra.get(id)?.remove(); continue; }
      const button = placeButton(place);
      if (!button) continue;
      button.hidden = !on;
      nav.insertBefore(button, before);
    }
    nav.hidden = !wide.matches ? false : !list.places.some(({ on }) => on);
    for (const { id } of list.sections) body.append(sectionNodes[id]);
    // Its rows are only collected while they are on the page (function-sidebar.js).
    sectionNodes.functions.hidden = !isOn('functions');
  };

  /* ── sections ───────────────────────────────────────────────────────── */
  const isOn = (id) => list.sections.find((section) => section.id === id)?.on === true;
  const row = (label, { mono = false, onClick }) => {
    const button = uiButton(null, { cls: `nt-source-row${mono ? ' mono' : ''}`, onClick });
    button.append(h('span', null, label));
    button.title = label;
    return button;
  };
  const heading = (id) => {
    const section = SECTIONS.find((item) => item.id === id);
    return h('h2', 'nt-source-title', section ? pick(section.ja, section.en) : '');
  };
  const openAddress = (address) => {
    const current = router.current;
    const start = app.symbols?.functionAt?.(address)?.start;
    if (current?.route?.id === 'function' && start != null && BigInt(start) === address) {
      router.navigate(functionTabPath(address, current.params?.tab || 'overview'));
    } else router.navigate('/code/' + address);
  };
  const drawn = new Map();
  /** Rebuild a section only when what it says changed. */
  const draw = (id, key, build) => {
    const node = sectionNodes[id];
    const hidden = key == null;
    if (node.hidden !== hidden) node.hidden = hidden;
    if (drawn.get(id) === key) return;
    drawn.set(id, key);
    node.replaceChildren(...(hidden ? [] : [heading(id), ...build()]));
    node.setAttribute('aria-label', node.firstElementChild?.textContent || '');
  };
  // REG-SOURCE-LIST-REFRESH (tests/ui/source-list.browser.mjs): writing the
  // same attribute still notifies observers. A scope switch changes two rows.
  const markCurrent = (button, active) => {
    const value = active ? 'page' : 'false';
    if (button.getAttribute('aria-current') !== value) button.setAttribute('aria-current', value);
  };
  const scopesShown = () => wide.matches && list.open && isOn('scopes');
  const syncScopes = () => {
    const current = router.current;
    const inside = current?.route?.id === 'explorer';
    const listedHere = scopesShown();
    // Hidden or switched off, the screen brings its own tabs back.
    root.classList.toggle('nt-scopes-listed', listedHere);
    draw('scopes', inside && listedHere ? pick('ja', 'en') : null, () => EXPLORER_SCOPES.map((scope) => {
      const button = row(pick(scope.label, scope.labelEn), { onClick: () => router.navigate('/explorer/' + scope.id) });
      button.dataset.scope = scope.id;
      return button;
    }));
    if (!inside || !listedHere) return;
    const known = EXPLORER_SCOPES.some((scope) => scope.id === current.params?.scope);
    for (const button of /** @type {NodeListOf<HTMLElement>} */ (sectionNodes.scopes.querySelectorAll('[data-scope]'))) {
      const active = button.dataset.scope === (known ? current.params.scope : 'functions');
      markCurrent(button, active);
    }
  };
  const syncBookmarks = () => {
    const hasFile = !!app.store?.get?.('fileInfo');
    const marks = hasFile && isOn('bookmarks') ? (app.bookmarks?.list?.() || []) : [];
    // REG-SOURCE-LIST-MALFORMED-ROWS (#10280): one invalid address must not hide valid bookmarks.
    const valid = marks.flatMap((mark) => {
      const address = toBigIntAddress(mark?.addr);
      return address == null ? [] : [{ address, mark }];
    });
    const shown = valid.slice(-ROWS).reverse().map(({ address, mark }) => ({ address, label: mark.name || bookmarkLabel(app, address) }));
    const rest = valid.length - shown.length;
    draw('bookmarks', shown.length ? [pick('ja', 'en'), rest, ...shown.map(({ address, label }) => `${address} ${label}`)].join('\n') : null, () => [
      ...shown.map(({ address, label }) => row(label, { mono: true, onClick: () => openAddress(address) })),
      ...(rest > 0 ? [row(pick(`ほか ${rest.toLocaleString()} 件`, `${rest.toLocaleString()} more`), { onClick: () => actions.run('command.run', 'bookmarks') })] : []),
    ]);
  };
  /** @type {bigint[]} newest first; of this file and this visit */
  let recent = [];
  const noteRecent = () => {
    const id = router.current?.route?.id;
    if (id !== 'function' && id !== 'code') return;
    let start = null;
    try { start = app.symbols?.functionAt?.(BigInt(router.current.params?.address))?.start ?? null; } catch { return; }
    if (start == null) return;
    const address = BigInt(start);
    if (recent[0] !== address) recent = [address, ...recent.filter((item) => item !== address)].slice(0, RECENT_LIMIT);
  };
  const syncRecent = () => {
    const shown = isOn('recent') ? recent.slice(0, ROWS).map((address) => ({ address, label: bookmarkLabel(app, address) })) : [];
    // REG-RECENT-SAME-NAME: two functions of one name kept each other's place.
    draw('recent', shown.length ? [pick('ja', 'en'), ...shown.map(({ address, label }) => `${address} ${label}`)].join('\n') : null,
      () => shown.map(({ address, label }) => row(label, { mono: true, onClick: () => openAddress(address) })));
  };
  const syncPlaces = () => {
    const path = router.current?.route?.id;
    for (const [id, button] of extra) markCurrent(button, id === path);
  };
  const sync = () => {
    if (signal.aborted) return;
    noteRecent();
    syncPlaces();
    syncScopes();
    syncBookmarks();
    syncRecent();
  };

  /* ── shown or hidden, beside the content ────────────────────────────── */
  const toggle = uiButton('', { cls: 'nt-side-toggle', icon: 'sidebar', iconOnly: true, onClick: () => setShown(!list.open) });
  toggle.setAttribute('aria-controls', side.id);
  chrome.prepend(toggle);
  let settle = 0;
  /** @type {(() => void) | null} */
  let finish = null;
  const reduced = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
  /**
   * REG-SOURCE-LIST-MOTION (tests/ui/source-list.browser.mjs): the column
   * closes frame by frame, and with it the width of the content. The listing
   * and the screens get the larger of the two widths for as long as it moves,
   * so they are laid out once, not once a frame.
   */
  const holdContent = (delta) => {
    const held = [];
    for (const node of /** @type {NodeListOf<HTMLElement>} */ (shell.querySelectorAll(':scope > :is(.viewwrap, .ui-route-host, .nt-inspector)'))) {
      const width = node.offsetWidth;
      if (width) held.push([node, width + Math.max(0, delta)]);
    }
    for (const [node, width] of held) node.style.width = width + 'px';
    return () => { for (const [node] of held) node.style.width = ''; };
  };
  // REG-JAN01-R43 (general-settings-reliability.browser): a saved desired
  // width can exceed the viewport's current adjustable maximum. Clamp the
  // rendered width, not the preference, and announce the actual width.
  // REG-DRAWER-WIDTH (source-list.browser): reusing a desktop width
  // left only 40px of a phone uncovered. Reserve a quarter for dismissal.
  const widthLimit = () => Math.max(WIDTH_MIN, Math.min(WIDTH_MAX, Math.floor(innerWidth * (wide.matches ? .45 : .75))));
  const clampWidth = width => Math.max(WIDTH_MIN, Math.min(widthLimit(), Math.round(width)));
  const apply = () => {
    const shown = list.open || !wide.matches;
    root.classList.toggle('nt-side-hidden', !shown);
    if (wide.matches) { side.hidden = !shown; side.inert = !shown; }
    const width = list.width ?? (wide.matches ? null : Math.min(300, innerWidth - 56));
    if (width == null) root.style.removeProperty('--nt-side-user');
    else root.style.setProperty('--nt-side-user', clampWidth(width) + 'px');
    root.classList.toggle('nt-map-off', !list.map);
    toggle.setAttribute('aria-expanded', String(list.open));
    toggle.title = (list.open ? pick('サイドバーを隠す', 'Hide sidebar') : pick('サイドバーを表示', 'Show sidebar')) + (/Mac|iP(ad|hone)/.test(navigator.platform) ? '（⌃⌘S）' : '（Ctrl+Alt+S）');
    toggle.setAttribute('aria-label', list.open ? pick('サイドバーを隠す', 'Hide sidebar') : pick('サイドバーを表示', 'Show sidebar'));
    edge.setAttribute('aria-valuemax', String(widthLimit()));
    edge.setAttribute('aria-valuenow', String(side.offsetWidth || clampWidth(width ?? WIDTH_MIN)));
  };
  const setShown = (open, { animate = true } = {}) => {
    if (!wide.matches) return;
    if (open === list.open && !finish) return;
    finish?.();
    const hadFocus = side.contains(document.activeElement);
    side.hidden = false;
    const width = side.offsetWidth;
    const wasOpen = list.open;
    if (!save({ open })) warnNotSaved();
    // REG-SIDEBAR-OPEN-RETRY (#10298): a withdrawn toggle can adopt the
    // stored value. Visibility, focus and aria-expanded must agree.
    open = list.open;
    const moving = open !== wasOpen && animate && !reduced?.matches && width > 0;
    const release = moving ? holdContent(open ? 0 : width) : () => {};
    side.inert = !open;
    if (moving) {
      root.classList.add('nt-side-moving');
      void side.offsetWidth; // the hidden column needs a start to move from
    }
    root.classList.toggle('nt-side-hidden', !open);
    // The categories change places now, not in a second step when it stands.
    if (open) syncScopes(); else root.classList.remove('nt-scopes-listed');
    if (hadFocus && !open) toggle.focus({ preventScroll: true });
    finish = () => {
      clearTimeout(settle);
      finish = null;
      root.classList.remove('nt-side-moving');
      release();
      apply();
      sync();
    };
    if (moving) settle = setTimeout(() => finish?.(), MOVE_MS + 20); // clock-ok: end of the transition (UI only)
    else finish();
    toggle.setAttribute('aria-expanded', String(open));
  };

  /* ── its width ──────────────────────────────────────────────────────── */
  const setWidth = (width, { keep = true } = {}) => {
    const next = clampWidth(width);
    root.style.setProperty('--nt-side-user', next + 'px');
    edge.setAttribute('aria-valuenow', String(next));
    if (keep) {
      if (!save({ width: next })) warnNotSaved();
      apply();
    }
    return next;
  };
  let stopResize = null;
  // REG-SOURCE-LIST-RESIZE-ABORT (general-settings-reliability.browser):
  // an owner abort during native pointer capture must cancel the dynamic
  // listeners/frame and restore the saved (or automatic) width, not wait
  // for a later pointer event or imply that the drag preview was saved.
  const abortResize = () => {
    if (!stopResize) return;
    stopResize();
    apply();
  };
  signal.addEventListener('abort', abortResize, { once: true });
  edge.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || stopResize || !side.offsetWidth) return;
    // REG-SOURCE-LIST-POINTER-LIFETIME (#10280): synthetic/lost pointers cannot own a resize.
    try { edge.setPointerCapture(event.pointerId); }
    catch {
      recordFallback('ui:source-list:set-pointer-capture-failed', { isWasmTrap: false });
      return;
    }
    event.preventDefault();
    const original = side.offsetWidth;
    const startX = event.clientX;
    let frame = 0;
    let width = original;
    root.classList.add('nt-side-resizing');
    const move = (next) => {
      if (next.pointerId !== event.pointerId) return;
      width = original + next.clientX - startX;
      frame ||= requestAnimationFrame(() => { frame = 0; if (!signal.aborted) setWidth(width, { keep: false }); });
    };
    const end = (next) => {
      if (next.pointerId !== event.pointerId) return;
      stopResize?.();
      if (signal.aborted) return;
      // A click or a cancelled drag does not turn the auto width into a
      // stored pixel value (or shrink a remembered wider preference).
      if (next.type === 'pointerup' && clampWidth(width) !== original) setWidth(width);
      else apply();
    };
    stopResize = () => {
      cancelAnimationFrame(frame);
      edge.removeEventListener('pointermove', move);
      edge.removeEventListener('pointerup', end);
      edge.removeEventListener('pointercancel', end);
      edge.removeEventListener('lostpointercapture', end);
      root.classList.remove('nt-side-resizing');
      stopResize = null;
      try { if (edge.hasPointerCapture(event.pointerId)) edge.releasePointerCapture(event.pointerId); } catch { recordFallback('ui:source-list:release-pointer-capture-failed', { isWasmTrap: false }); }
    };
    edge.addEventListener('pointermove', move);
    edge.addEventListener('pointerup', end);
    edge.addEventListener('pointercancel', end);
    edge.addEventListener('lostpointercapture', end);
  }, { signal });
  edge.addEventListener('dblclick', () => { if (!save({ width: null })) warnNotSaved(); apply(); }, { signal });
  edge.addEventListener('keydown', (event) => {
    const by = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
    if (!by) return;
    event.preventDefault();
    event.stopPropagation();
    // A held key must not run straight to the width limit.
    if (event.repeat || stopResize) return;
    const current = side.offsetWidth;
    if (current > 0 && clampWidth(current + by) !== current) setWidth(current + by);
  }, { signal });
  window.addEventListener('resize', () => {
    stopResize?.();
    apply();
  }, { signal, passive: true });

  /* ── the same column as a drawer ────────────────────────────────────── */
  const sideButton = h('button', 'nt-side-button');
  sideButton.type = 'button';
  sideButton.append(icon('sidebar', { size: 21 }) || '');
  sideButton.setAttribute('aria-expanded', 'false');
  chrome.prepend(sideButton);
  const scrim = h('div', 'nt-side-scrim');
  scrim.hidden = true;
  shell.append(scrim);
  let drawerOpen = false;
  let drawerTimer = 0;
  const drawerClosed = () => {
    clearTimeout(drawerTimer);
    drawerTimer = 0;
    if (drawerOpen || !shell.classList.contains('nt-side-closing')) return;
    shell.classList.remove('nt-side-closing');
    side.style.translate = '';
    scrim.hidden = true;
    document.dispatchEvent(new CustomEvent('hex:source-list')); // the functions leave after it has gone
  };
  const setDrawer = (open, { focus = true, animate = true } = {}) => {
    if (open === drawerOpen) return;
    drawerOpen = open;
    shell.classList.toggle('nt-side-open', open);
    shell.classList.toggle('nt-side-closing', !open);
    sideButton.setAttribute('aria-expanded', String(open));
    if (open) {
      clearTimeout(drawerTimer);
      side.style.translate = '';
      scrim.hidden = false;
      document.dispatchEvent(new CustomEvent('hex:source-list')); // the function list joins
      syncBookmarks();
      syncRecent();
    }
    for (const node of /** @type {Iterable<HTMLElement>} */ (/** @type {unknown} */ (shell.children))) node.inert = open && node !== side && node !== scrim;
    if (!open && focus) sideButton.focus({ preventScroll: true });
    if (open && focus) /** @type {HTMLElement | null} */ (nav.querySelector('[aria-current="page"], .ui-nav-item:not([hidden])'))?.focus({ preventScroll: true });
    if (open) return;
    // Sliding out it takes no more taps.
    if (animate && !reduced?.matches) drawerTimer = setTimeout(drawerClosed, MOVE_MS + 20); // clock-ok: end of the transition (UI only)
    else drawerClosed();
  };
  sideButton.addEventListener('click', () => setDrawer(true), { signal });
  scrim.addEventListener('click', () => setDrawer(false), { signal });
  // Pushed to the left it goes with the finger (REG-DRAWER-SWIPE). There is no
  // swipe from the edge to open it: that one is the browser's own way back.
  /** @type {{ id: number, x: number, y: number, at: number, by: number, held: boolean } | null} */
  let push = null;
  const letGo = (/** @type {PointerEvent} */ event) => {
    if (!push || event.pointerId !== push.id) return;
    const { by, held, at } = push;
    push = null;
    if (!held || !drawerOpen) return;
    const quick = by < -30 && -by / Math.max(1, event.timeStamp - at) > .4; // px per ms
    if (event.type === 'pointerup' && (quick || -by > side.offsetWidth / 3)) { setDrawer(false); return; }
    side.style.translate = '';
    if (!reduced?.matches) side.animate([{ translate: `${by}px` }, { translate: '0px' }], { duration: 180, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  };
  for (const node of [side, scrim]) {
    node.addEventListener('pointerdown', (event) => {
      if (event.target !== edge && drawerOpen && event.isPrimary && event.pointerType !== 'mouse') push = { id: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp, by: 0, held: false };
    }, { signal });
    node.addEventListener('pointermove', (event) => {
      if (!push || event.pointerId !== push.id || !drawerOpen) return;
      const by = event.clientX - push.x;
      if (!push.held && (by > -10 || Math.abs(event.clientY - push.y) > -by)) return;
      push.held = true;
      push.by = Math.min(0, by);
      side.style.translate = `${push.by}px`;
    }, { signal });
    for (const type of ['pointerup', 'pointercancel']) node.addEventListener(type, /** @type {EventListener} */ (letGo), { signal });
  }
  side.addEventListener('click', (event) => {
    // Choosing something in the list closes it; its own controls do not.
    if (drawerOpen && /** @type {Element | null} */ (event.target)?.closest?.('.ui-nav-item, .ai-launcher, .ui-function-list-row, .nt-source-row, .titlebar button')) setDrawer(false, { focus: false });
  }, { signal });
  document.addEventListener('keydown', (event) => {
    if (isSourceListShortcut(event)) {
      // Ctrl+Alt+letter can be typing on some layouts; ⌃⌘S never is.
      if (!event.metaKey && event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return;
      if (document.querySelector('.sheet:not(.parked), .dialog, .hex-modal')) return;
      event.preventDefault();
      event.stopPropagation();
      toggleSide();
      return;
    }
    if (!drawerOpen || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    if (document.querySelector('.menu, .sheet:not(.parked), .dialog, [aria-modal="true"][data-open="true"]')) return;
    if (event.target instanceof HTMLInputElement && event.target.value) return;
    event.preventDefault();
    event.stopPropagation();
    setDrawer(false);
  }, { signal, capture: true });
  window.addEventListener('hashchange', () => setDrawer(false, { focus: false }), { signal });

  const toggleSide = () => { if (wide.matches) setShown(!list.open); else setDrawer(!drawerOpen); };

  // With the keyboard up the places shrink to one row (css/screens/shell.css):
  // it is the row of the place that is open.
  globalThis.visualViewport?.addEventListener('resize', () => requestAnimationFrame(() => {
    if (signal.aborted || !nav.isConnected) return;
    if (!root.classList.contains('ui-keyboard-open')) { nav.scrollTop = 0; return; }
    const open = /** @type {HTMLElement | null} */ (nav.querySelector('[aria-current="page"]'));
    if (open && nav.scrollHeight > nav.clientHeight + 1) nav.scrollTop = open.offsetTop - nav.offsetTop - 4;
  }), { signal, passive: true });

  /* ── editing it ─────────────────────────────────────────────────────── */
  let editor = null;
  let editorRequest = 0;
  const openEditor = () => {
    if (editor?.root.isConnected && !editor.root.classList.contains('parked')) return;
    setDrawer(false, { focus: false });
    setShown(true); // the column itself is the preview
    const request = ++editorRequest;
    const source = router.current;
    const generation = router.renderGeneration;
    const current = () => !signal.aborted && request === editorRequest
      && router.current === source && router.renderGeneration === generation;
    // REG-JAN01-R09 (general-settings-reliability.browser): a lazy editor
    // from Settings must not cover Help after navigation. An actual current
    // load error is visible and a later click may retry.
    void import('./source-list-editor.js').then(({ openSourceListEditor }) => {
      if (!current()) return;
      const opened = openSourceListEditor({
        onClose: () => { if (editor === opened) editor = null; },
        read: () => ({ ...list, unreadable, pending: Object.keys(pending).length > 0, conflicted }),
        change(next) { const ok = save(next); arrange(); apply(); sync(); return ok; },
        reset() {
          try { list = resetSourceList(storage); pending = {}; pendingBasis = {}; conflicted = false; unreadable = false; }
          catch { return false; }
          arrange(); apply(); sync();
          return true;
        },
      });
      editor = opened;
    }).catch(() => {
      if (current()) toast(pick('サイドバーの編集を開けませんでした。もう一度お試しください。', 'Could not open the sidebar editor. Try again.'));
    });
  };
  const contextMenu = (x, y) => menu([
    { icon: icon('sidebar', { size: 18 }), label: pick('サイドバーを編集…', 'Edit sidebar…'), action: openEditor },
    ...(wide.matches ? [{ label: pick('サイドバーを隠す', 'Hide sidebar'), action: () => setShown(false) }] : []),
  ], x, y);
  for (const area of [nav, foot]) area.addEventListener('contextmenu', (event) => { event.preventDefault(); contextMenu(event.clientX, event.clientY); }, { signal });
  // REG-SOURCE-LIST-POINTER-LIFETIME (#10280): cancel a touch already waiting when the shell is removed.
  const detachLongPress = attachTouchLongPress(nav, ({ clientX, clientY }) => contextMenu(clientX, clientY));

  const label = () => {
    side.setAttribute('aria-label', pick('サイドバー', 'Sidebar'));
    edit.textContent = pick('サイドバーを編集', 'Edit sidebar');
    edge.setAttribute('aria-label', pick('サイドバーの幅', 'Sidebar width'));
    edge.title = pick('ドラッグか左右キーで幅を変更。ダブルクリックで自動幅に戻す',
      'Drag or use the arrow keys to resize. Double-click for automatic width.');
    edge.setAttribute('aria-description', edge.title);
    const open = pick('一覧を開く', 'Show the source list');
    sideButton.setAttribute('aria-label', open);
    sideButton.title = open;
    arrange();
    apply();
    sync();
  };
  side.setAttribute('role', 'region');
  label();

  actions.register('sidebar.toggle', toggleSide);
  actions.register('sidebar.edit', openEditor);
  document.addEventListener('hex:language-changed', label, { signal });
  // 設定 has a row for it (js/ui/secondary.js).
  document.addEventListener('hex:edit-sidebar', openEditor, { signal });
  document.addEventListener('hex:route-shown', sync, { signal });
  document.addEventListener('hex:file-opened', () => { recent = []; sync(); }, { signal });
  document.addEventListener('hex:symbol-renamed', sync, { signal });
  document.addEventListener('hex:notes-attached', sync, { signal });
  const unsubscribe = app.bookmarks?.subscribe?.(() => syncBookmarks());
  // Another window changed it.
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key.startsWith('hexviewer.source-list')) {
      read(); arrange(); apply(); sync();
      // REG-JAN01-R15 (general-settings-reliability.browser): the open
      // editor must reflect the same state as the actual sidebar.
      if (editor?.root.isConnected) editor.refresh();
    }
  }, { signal });

  return {
    side, sideButton,
    get drawerOpen() { return drawerOpen; },
    get shown() { return list.open; },
    setDrawer, setShown, openEditor, sync,
    /** The window became wide or narrow. */
    place() {
      if (!wide.matches) stopResize?.();
      if (wide.matches) setDrawer(false, { focus: false, animate: false });
      finish?.();
      if (!wide.matches) { side.hidden = false; side.inert = false; }
      arrange();
      apply();
      sync();
    },
    destroy() {
      detachLongPress();
      signal.removeEventListener('abort', abortResize);
      stopResize?.();
      finish?.();
      clearTimeout(drawerTimer);
      setDrawer(false, { focus: false, animate: false });
      unsubscribe?.();
      for (const name of ['nt-side-hidden', 'nt-side-moving', 'nt-scopes-listed', 'nt-map-off']) root.classList.remove(name);
      root.style.removeProperty('--nt-side-user');
      if (file) shell.prepend(file);
      sideButton.remove();
      toggle.remove();
      scrim.remove();
      side.remove();
    },
  };
}
