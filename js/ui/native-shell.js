// @ts-check
/*
 * Native shell: arranges the existing parts the way a desktop or tablet app
 * does. Nothing is reimplemented here. The navigation, the file name, the
 * assistant button and the actions of the address bar are the same elements
 * (or ask the address bar to act); this file only decides where they stand.
 *
 *  - wide windows: navigation leaves the toolbar for a column of its own, the
 *    toolbar names what is open, and one pane below the code explains the
 *    selected line instead of a sentence at the end of every row
 *  - narrow windows: the same column slides in from the left, the title opens
 *    the views of the function, and the pane below the code ends in one thin
 *    row of actions
 */
import { pick } from '../i18n.js';
import { uiRoot } from '../ui-root.js';
import { bindFlowSelection } from '../graphview.js';
import { nodeIndexForAddress, syncAddressFor } from './view-sync.js';
import { h } from './primitives.js';
import { icon } from './icons.js';
import { WIDE_WINDOW } from './window-size.js';
import { copyText, menu } from '../ui.js';
import { prettyName } from '../rtti.js';
import { functionCountLabel, functionScopeText, getCanonicalCounts, growingNote, onFunctionIndexChange } from './canonical-counts.js';


export function installNativeShell(app, ui) {
  const root = uiRoot();
  const shell = document.getElementById('app');
  const chrome = shell?.querySelector('.ui-product-chrome');
  const nav = chrome?.querySelector('.ui-bottom-nav');
  if (!root || !shell || !chrome || !nav || !app.viewer || typeof MutationObserver !== 'function') return ui;
  const wide = window.matchMedia(WIDE_WINDOW);
  const abort = new AbortController();
  const { signal } = abort;
  if (app.backend?.memoryProfile) {
    app._pseudocodeCache?.resize(app.backend.memoryProfile.pseudocode);
    bindFlowSelection(root, (viewKey, nodes) => {
      // Match the per-function view key used by both Flow render paths.
      const prefix = `flow:${app.backend.gen}:`;
      if (!viewKey?.startsWith(prefix)) return null;
      const address = syncAddressFor(app, viewKey.slice(prefix.length));
      return nodes[nodeIndexForAddress(nodes, address)]?.id;
    }, signal);
    const syncGraphs = (event) => {
      const suspended = document.hidden || event.type === 'pagehide';
      for (const graph of root.querySelectorAll('.graph-pages')) {
        if (suspended) graph.releaseGraph();
        else graph.restoreGraph();
      }
    };
    document.addEventListener('visibilitychange', syncGraphs, { signal });
    window.addEventListener('pagehide', syncGraphs, { signal });
    window.addEventListener('pageshow', syncGraphs, { signal });
  }

  // REG-IPAD-KEYBOARD (tests/ui/mobile-state.mjs): the existing viewport
  // bridge publishes height and bottom inset. Safari also pans the visible
  // origin during keyboard animation. Leave pinch zoom under user control.
  const viewport = window.visualViewport;
  if (viewport) {
    // REG-BOOT-LONGTASK (tests/perf/long-task.spec.mjs, run 52672937635): skip
    // writing --ui-visual-top when unchanged from the CSS 0px default to avoid
    // unnecessary root style invalidation during boot.
    let lastTop = 0;
    const syncOrigin = () => {
      const top = viewport.scale === 1 ? Math.max(0, viewport.offsetTop) : 0;
      if (top === lastTop) return;
      lastTop = top;
      root.style.setProperty('--ui-visual-top', top + 'px');
    };
    const bootOriginFrame = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(() => { if (!signal.aborted) syncOrigin(); })
      : (syncOrigin(), 0);
    for (const type of ['scroll', 'resize']) viewport.addEventListener(type, syncOrigin, { passive: true, signal });
    signal.addEventListener('abort', () => {
      if (bootOriginFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(bootOriginFrame);
      root.style.removeProperty('--ui-visual-top');
    }, { once: true });
  }

  /** @type {(selector: string) => HTMLElement | null} */
  const one = (selector) => shell.querySelector(selector);
  /** @type {(selector: string) => HTMLElement[]} */
  const all = (selector) => [...shell.querySelectorAll(selector)].map((node) => /** @type {HTMLElement} */ (node));

  /* ── what is open, in the toolbar ───────────────────────────────────── */
  const name = h('strong', 'nt-title-name');
  const sub = h('span', 'nt-title-sub');
  const title = h('div', 'nt-title');
  title.setAttribute('aria-hidden', 'true'); // the screens keep their own headings
  title.append(name, sub);
  // REG-PHONE-WRAP (tests/ui/workbench-columns.browser.mjs): on narrow
  // screens the code toolbar is hidden. Expose the same per-file switch
  // without requiring the reader to open the title menu.
  const wrapButton = h('button', 'nt-wrap-toggle');
  wrapButton.type = 'button';
  wrapButton.hidden = true;
  wrapButton.append(icon('wrap', { size:21 }) || '');
  const wrapControl = () => one('.ui-code-toolbar > .ui-quick-wrap');
  wrapButton.addEventListener('click', () => wrapControl()?.click(), { signal });
  chrome.querySelector('.ui-chrome-forward').after(title, wrapButton);

  /* ── the selected line ──────────────────────────────────────────────── */
  const insName = h('div', 'nt-ins-code mono');
  const insNote = h('p', 'nt-ins-note');
  const facts = h('dl', 'nt-ins-facts');
  const actions = h('div', 'nt-ins-actions');
  const insBody = h('div', 'nt-ins-body');
  const inspector = h('aside', 'nt-inspector is-empty');
  insBody.append(insName, insNote, facts, actions);
  inspector.append(insBody);
  shell.append(inspector);

  // The address bar carries these out, for the line explained here: that line
  // may have scrolled away while the bar already names another one.
  const press = (name) => () => {
    if (shell.dataset.at === 'function') { pressFunction(name); return; }
    if (!selected) {
      // Nothing is explained yet: the views still open for the line on top.
      if (name === 'pseudo') one('.addr-pseudo:not([hidden])')?.click();
      return;
    }
    if (name === 'copy') { openCopyMenu(); return; }
    one('.addrbar')?.dispatchEvent(new CustomEvent('hex:line-action', { detail: { action: name, address: BigInt('0x' + selected.addr) } }));
  };
  const action = (glyph, label, name) => {
    const button = h('button', 'nt-ins-action');
    button.type = 'button';
    button.append(icon(glyph, { size: 16 }) || '', h('span', null, label));
    button.setAttribute('aria-label', label);
    button.title = label;
    button.dataset.action = name;
    button.addEventListener('click', press(name));
    return button;
  };
  const nameButton = (button, label) => {
    button.querySelector('span').textContent = label;
    button.setAttribute('aria-label', label);
    button.title = label;
  };
  let selected = null;
  /** @type {(facts: { mnemonic: string, operands: string }) => string} */
  const instructionText = ({ mnemonic, operands }) => `${mnemonic} ${operands}`.trim();
  const openCopyMenu = () => {
    const box = actions.querySelector('[data-action="copy"]').getBoundingClientRect();
    const { addr, bytes, note } = selected;
    const code = instructionText(selected);
    menu([
      ['0x' + addr, pick('アドレス', 'Address'), pick('アドレスをコピーしました', 'Address copied')],
      [bytes, pick('バイト', 'Bytes'), pick('バイトをコピーしました', 'Bytes copied')],
      [code, pick('命令', 'Instruction'), pick('命令をコピーしました', 'Instruction copied')],
      [note, pick('説明', 'Explanation'), pick('説明をコピーしました', 'Explanation copied')],
      [['0x' + addr, bytes, code, note].filter(Boolean).join('  '), pick('この行すべて', 'Whole line'), pick('この行をコピーしました', 'Line copied')],
    ].filter(([value]) => value).map(([value, label, done]) => ({ label, action: () => copyText(value, done) })),
    box.left + box.width / 2, box.top - 4);
  };
  /** One fact: its name, and the value as something to press. */
  const fact = (name, ...values) => {
    const row = h('div', 'nt-ins-fact');
    const value = h('dd', 'mono');
    value.append(...values);
    row.append(h('dt', null, name), value);
    return row;
  };
  const valueButton = (label, title, run) => {
    const button = h('button', 'nt-ins-value', label);
    button.type = 'button';
    button.title = title;
    button.setAttribute('aria-label', `${title}: ${label}`);
    button.addEventListener('click', run);
    return button;
  };
  const addressButton = (address, title) => {
    const own = prettyName(app.symbols?.nameAt?.(address) || '');
    const button = valueButton(own || '0x' + address.toString(16).toUpperCase(), title, () => lineAction('goto', address));
    button.classList.add('is-jump');
    return button;
  };
  const showSelected = () => {
    if (shell.dataset.at === 'function') { showFunction(); return; }
    inspector.classList.remove('is-function');
    for (const button of actions.children) {
      button.hidden = ['assembly', 'flow'].includes(button.dataset.action);
      if (button.dataset.action === 'copy') nameButton(button, pick('コピー', 'Copy')); // the function screen calls it otherwise
    }
    inspector.classList.toggle('is-empty', !selected);
    if (!selected) {
      insName.textContent = '';
      insNote.textContent = pick('命令を選ぶと、意味と移動先をここで確認できます。', 'Select an instruction to see what it does and where it goes.');
      facts.replaceChildren();
      return;
    }
    const { addr, bytes, mnemonic, operands, note, comment, target, sources } = selected;
    const patch = actions.querySelector('[data-action="patch"]');
    if (patch) patch.hidden = !!one('.addr-patch')?.hasAttribute('hidden'); // ARM64 code only
    insName.replaceChildren(h('b', null, mnemonic), ' ', h('span', null, operands));
    insNote.replaceChildren(...[comment && h('span', 'nt-ins-comment', comment), note].filter(Boolean));
    const copy = (value, title, done) => valueButton(value, title, () => copyText(value, done));
    facts.replaceChildren(
      fact(pick('アドレス', 'Address'), copy('0x' + addr, pick('アドレスをコピー', 'Copy address'), pick('アドレスをコピーしました', 'Address copied'))),
      ...(target ? [fact(target.jump ? pick('移動先', 'Goes to') : pick('参照先', 'Refers to'), addressButton(target.address, target.jump ? pick('移動先を開く', 'Open where it goes') : pick('参照先を開く', 'Open what it refers to')))] : []),
      ...(sources.length ? [fact(pick('ここへ来る行', 'Reached from'), ...sources.slice(0, 2).map((address) => addressButton(address, pick('ジャンプ元を開く', 'Open the jump'))),
        ...(sources.length > 2 ? [h('span', null, `+${sources.length - 2}`)] : []))] : []),
      ...(bytes ? [fact(pick('バイト', 'Bytes'), copy(bytes, pick('バイトをコピー', 'Copy bytes'), pick('バイトをコピーしました', 'Bytes copied')))] : []),
    );
  };
  const labelInspector = () => {
    inspector.setAttribute('aria-label', pick('選んだ命令', 'Selected instruction'));
    actions.replaceChildren(
      action('callers', pick('参照元', 'References'), 'xrefs'),
      action('patch', pick('書き換え', 'Patch'), 'patch'),
      action('report', pick('メモ', 'Note'), 'comment'),
      action('code', pick('疑似C', 'Pseudo-C'), 'pseudo'),
      action('copy', pick('コピー', 'Copy'), 'copy'),
      action('sections', pick('アセンブリ', 'Assembly'), 'assembly'),
      action('tree', pick('フロー', 'Flow'), 'flow'),
      action('info', pick('詳細', 'Details'), 'detail'),
    );
    showSelected();
  };
  app.viewer.onInstruction = (row) => {
    // REG-SELECTION-GENERATION (design-refresh.browser.mjs): scrolling
    // may hide the selected row. Only keep its actions for that same address.
    if (!row || !row._mn || row._mn === '…') {
      if (!selected) return;
      const viewer = app.viewer;
      if (viewer.mode === 'asm' && viewer.region === selected.region && viewer.selectedRow >= 0 &&
          viewer.rowAddress(viewer.selectedRow) === BigInt('0x' + selected.addr)) return;
      selected = null;
      showSelected();
      return;
    }
    // This runs on every frame of a scroll. Work out the rest only when the
    // line itself, its note or the known names have changed.
    const next = {
      region: app.viewer.region,
      addr: row._addr || '',
      bytes: row._hex || '',
      mnemonic: row._mn,
      operands: row._ops || '',
      written: row.classList.contains('has-comment') ? row._note || '' : '',
      jumpEntry: row.classList.contains('jump-entry'),
      gen: app.symbols?.gen,
    };
    if (selected && Object.keys(next).every((key) => next[key] === selected[key])) return;
    const line = app.viewer.lineFacts(app.viewer.selectedRow);
    selected = {
      ...next,
      note: line?.note || (next.written ? '' : row._note || ''),
      comment: next.written,
      target: line?.target || null,
      sources: next.jumpEntry ? app.viewer.jumpsInto(app.viewer.selectedRow) : [],
    };
    showSelected();
  };

  /* ── the function screen, on a phone ────────────────────────────────── */
  const TABS = { pseudo: 'pseudocode', assembly: 'assembly', flow: 'flow' };
  const tabButton = (tab) => one(`#ui-function-panel-${tab}-tab`);
  const activeTab = () => one('.ui-workspace-head .ui-tab.active')?.id.replace(/^ui-function-panel-|-tab$/g, '') || '';
  const toolbarButton = (index) => all('.ui-decompiler-provenance > .ui-code-toolbar:not(.ui-provenance-details) > .ui-secondary-action')[index];
  const openedFunction = () => { try { return BigInt(/^#\/function\/(\w+)/.exec(location.hash)?.[1] || ''); } catch { return null; } };
  const lineAction = (name, address) => one('.addrbar')?.dispatchEvent(new CustomEvent('hex:line-action', { detail: { action: name, address } }));
  const pressFunction = (name) => {
    if (TABS[name]) tabButton(TABS[name])?.click();
    else if (name === 'copy') toolbarButton(0)?.click();
    else if (name === 'xrefs') { const start = openedFunction(); if (start != null) lineAction('xrefs', start); }
  };
  const showFunction = () => {
    const tab = activeTab();
    const line = tab === 'pseudocode' ? one('.ui-pseudocode-line.selected') : null;
    const reading = tab === 'pseudocode' ? one('.ui-reading-hint:not([hidden])')?.textContent.trim() : '';
    inspector.classList.add('is-function');
    inspector.classList.toggle('is-empty', !line);
    for (const button of actions.children) {
      const name = button.dataset.action;
      if (name === 'copy') {
        nameButton(button, reading ? pick('Cをコピー', 'Copy C') : pick('コピー', 'Copy'));
      }
      button.hidden = ['patch', 'comment', 'detail'].includes(name) || (name === 'copy' && tab !== 'pseudocode') || TABS[name] === tab;
    }
    insName.textContent = line ? line.textContent.replace(/^\s*\d+(?=\s)/, '').trim() : '';
    insNote.textContent = line ? '' : reading || '';
    const links = line ? all('.ui-provenance-details > button') : [];
    facts.replaceChildren();
    if (!links.length) return;
    const from = h('dd', 'nt-ins-links mono');
    for (const link of links.slice(0, 2)) {
      const jump = h('button', 'nt-ins-link', link.textContent);
      jump.type = 'button';
      jump.addEventListener('click', () => link.click());
      from.append(jump);
    }
    if (links.length > 2) from.append(h('span', null, `+${links.length - 2}`));
    facts.append(h('dt', null, pick('元の命令', 'Instructions')), from);
  };
  const openView = (tab) => {
    if (tabButton(tab)) { tabButton(tab).click(); return; }
    lineAction(`view:${tab}`, selected ? BigInt('0x' + selected.addr) : BigInt(one('.addr-cur')?.textContent || 0));
  };

  /* The title names what is open; on a phone it also opens the other views. */
  const openTitleMenu = () => {
    const at = shell.dataset.at;
    const modes = all('#mode-switch .seg');
    const views = [['pseudocode', pick('疑似C', 'Pseudo-C')], ['flow', pick('フロー', 'Flow')], ['overview', pick('概要', 'Overview')], ['calls', pick('呼び出し', 'Calls')], ['evidence', pick('根拠', 'Evidence')], ['runtime', pick('実行', 'Run')]];
    const entries = [];
    if (at === 'code') {
      for (const seg of modes) entries.push({ label: seg.textContent.trim(), checked: seg.getAttribute('aria-selected') === 'true', action: () => seg.click() });
      if (!one('.addr-pseudo')?.hidden) for (const [tab, label] of views) entries.push({ label, checked: false, action: () => openView(tab) });
      const star = one('.addr-star:not([hidden])');
      const explain = document.getElementById('btn-explain');
      entries.push('-');
      if (star) entries.push({ label: pick('ブックマーク', 'Bookmark'), checked: star.getAttribute('aria-pressed') === 'true', action: () => star.click() });
      if (explain) entries.push({ label: pick('説明を出す', 'Show explanations'), checked: explain.getAttribute('aria-pressed') === 'true', action: () => explain.click() });
      entries.push({ label: pick('コードの操作…', 'Code actions…'), action: () => requestAnimationFrame(() => one('.addr-more')?.click()) });
    } else if (at === 'function') {
      for (const tab of all('.ui-workspace-head .ui-tab')) entries.push({ label: tab.textContent.trim(), checked: tab.classList.contains('active'), action: () => tab.click() });
      entries.push('-');
      if (activeTab() === 'pseudocode') {
        // The toolbar Find button is hidden on compact screens. Return focus
        // to the title that opened this menu, not to the removed menu item.
        const reader = /** @type {(HTMLElement & {_openPseudocodeFind?: (origin: HTMLElement) => void, _readingItems?: () => object[]}) | null} */ (one('[data-screen="function"]'));
        if (reader?._readingItems) entries.push(...reader._readingItems());
        if (toolbarButton(1) && reader?._openPseudocodeFind) entries.push({
          label: pick('関数内を検索', 'Find in function'), action: () => reader._openPseudocodeFind(title),
        });
        const wrap = wrapControl();
        if (wrap) entries.push({ label: pick('折り返し', 'Wrap lines'), checked: wrap.getAttribute('aria-pressed') === 'true', action: () => wrap.click() });
        const fold = one('.ui-code-toolbar > .ui-prelude-fold-bar:not([hidden])');
        if (fold) entries.push({ label: pick('定義を出す', 'Show declarations'), checked: fold.getAttribute('aria-expanded') === 'true', action: () => fold.click() });
      }
      const star = one('.ui-workspace-head .ui-star-btn');
      if (star) entries.push({ label: pick('ブックマーク', 'Bookmark'), checked: star.getAttribute('aria-pressed') === 'true', action: () => star.click() });
      const guide = one('.ui-workspace-head .ui-sample-guide');
      if (guide) entries.push({ label: guide.textContent.trim(), action: () => guide.click() });
      const more = all('.ui-workspace-head .ui-screen-actions > .ui-icon-action:not(.ui-star-btn)').pop();
      if (more) entries.push({ label: pick('関数の操作…', 'Function actions…'), action: () => requestAnimationFrame(() => more.click()) });
    } else return;
    const box = title.getBoundingClientRect();
    menu(entries, box.left + 110, box.bottom - 4);
  };
  title.addEventListener('click', () => { if (!wide.matches) openTitleMenu(); }, { signal });
  title.addEventListener('keydown', (event) => {
    if (wide.matches || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    openTitleMenu();
  }, { signal });

  /* ── the source list, on a phone ────────────────────────────────────── */
  const sideButton = h('button', 'nt-side-button');
  sideButton.type = 'button';
  sideButton.append(icon('sidebar', { size: 21 }) || '');
  chrome.prepend(sideButton);
  const scrim = h('div', 'nt-side-scrim');
  scrim.hidden = true;
  shell.append(scrim);
  const sideParts = () => [one('.titlebar'), nav, one('.ui-function-list'), scrim];
  let sideOpen = false;
  const setSide = (open, { focus = true } = {}) => {
    if (open === sideOpen) return;
    sideOpen = open;
    shell.classList.toggle('nt-side-open', open);
    scrim.hidden = !open;
    sideButton.setAttribute('aria-expanded', String(open));
    document.dispatchEvent(new CustomEvent('hex:source-list')); // the function list joins or leaves
    const parts = sideParts();
    for (const node of /** @type {Iterable<HTMLElement>} */ (/** @type {unknown} */ (shell.children))) node.inert = open && !parts.includes(node);
    if (focus) (open ? nav.querySelector('[aria-current="page"], .ui-nav-item') : sideButton)?.focus({ preventScroll: true });
  };
  const labelSide = () => {
    wrapButton.title = pick('折り返し', 'Wrap lines');
    wrapButton.setAttribute('aria-label', wrapButton.title);
    const label = pick('一覧を開く', 'Show the source list');
    sideButton.setAttribute('aria-label', label);
    sideButton.title = label;
  };
  labelSide();
  sideButton.setAttribute('aria-expanded', 'false');
  sideButton.addEventListener('click', () => setSide(true), { signal });
  scrim.addEventListener('click', () => setSide(false), { signal });
  shell.addEventListener('click', (event) => {
    // Choosing something in the list closes it; its own controls do not.
    if (sideOpen && /** @type {Element | null} */ (event.target)?.closest?.('.ui-nav-item, .ai-launcher, .ui-function-list-row, .titlebar button')) setSide(false, { focus: false });
  }, { signal });
  document.addEventListener('keydown', (event) => {
    if (!sideOpen || event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    if (document.querySelector('.menu, .sheet:not(.parked), .dialog, [aria-modal="true"][data-open="true"]')) return;
    if (event.target instanceof HTMLInputElement && event.target.value) return;
    event.preventDefault();
    event.stopPropagation();
    setSide(false);
  }, { signal, capture: true });
  window.addEventListener('hashchange', () => setSide(false, { focus: false }), { signal });

  labelInspector();
  document.addEventListener('hex:language-changed', labelSide, { signal });
  document.addEventListener('hex:language-changed', labelInspector, { signal });
  document.addEventListener('hex:file-opened', () => { selected = null; showSelected(); }, { signal });

  /* ── arrangement ────────────────────────────────────────────────────── */
  const place = () => {
    if (signal.aborted) return;
    const launcher = document.getElementById('ai-launcher');
    // REG-LAUNCHER-FOCUS (pseudocode-layout.browser): moving the focused
    // button from the open phone list to the iPad toolbar loses focus on
    // append. Restore it after clearing the toolbar's inert state.
    const focused = launcher?.matches(':focus');
    if (wide.matches) {
      if (nav.parentNode !== shell) shell.append(nav);
      if (launcher && launcher.parentNode !== chrome) { launcher.classList.add('is-docked'); chrome.append(launcher); }
      setSide(false, { focus: false });
      if (focused) launcher.focus({ preventScroll: true });
    } else {
      if (nav.parentNode !== shell) shell.append(nav);
      if (launcher && launcher.parentNode !== nav) { launcher.classList.add('is-docked'); nav.append(launcher); }
      if (!sideOpen && (focused || sideParts().some(part => part?.contains(document.activeElement)))) sideButton.focus({ preventScroll: true });
    }
    for (const [key, value] of [['role', 'button'], ['tabindex', '0'], ['aria-haspopup', 'menu']]) {
      if (wide.matches) title.removeAttribute(key); else title.setAttribute(key, value);
    }
    if (wide.matches) title.setAttribute('aria-hidden', 'true'); else title.removeAttribute('aria-hidden');
  };
  wide.addEventListener('change', () => queueMicrotask(place), { signal });
  place();
  ui.assistantReady?.then?.(place);

  // Written only when something changed: the observer below watches the screen, not this pane.
  let shownFunction = '';
  const showFunctionSoon = () => {
    const key = [location.hash, activeTab(), one('.ui-pseudocode-line.selected')?.textContent, one('.ui-provenance-details')?.textContent, one('.ui-reading-hint')?.hidden].join('|');
    if (key === shownFunction && inspector.classList.contains('is-function')) return;
    shownFunction = key;
    showFunction();
  };
  const set = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  // The status bar reports all starts. The sidebar reports the current
  // filter and its hidden libraries, so the two totals can differ.
  const functions = h('span', 'nt-function-count');
  one('#st-left')?.after(functions);
  const countFunctions = () => {
    functions.hidden = !app.store.get('fileInfo') || !app.store.get('canDisassemble');
    if (functions.hidden) return;
    const counts = getCanonicalCounts(app).functions;
    const { discovered, countState } = counts;
    const total = discovered.toLocaleString();
    const label = functionCountLabel(countState, pick);
    set(functions, [discovered || countState !== 'indexing' ? pick(`全関数 ${total} 件`, `${total} functions in all`) + growingNote(countState, pick) : '', label].filter(Boolean).join(' · '));
    functions.title = [pick('ライブラリの関数も含みます', 'Includes library functions'), functionScopeText(counts, pick)].filter(Boolean).join(pick('。', '. '));
  };
  const unsubscribeIndex = onFunctionIndexChange(app, countFunctions);
  const unsubscribeCounts = app.store.subscribe((_state, patch) => {
    if (patch && ['symbolsGen', 'symbolsReady', 'fileInfo', 'fileLoading', 'canDisassemble'].some(key => key in patch)) countFunctions();
  });
  document.addEventListener('hex:language-changed', countFunctions, { signal });
  countFunctions();
  // A page range means little on a phone, where the list simply goes on.
  const totalOf = (screen) => {
    // REG-INDEX-RESULT-COUNT: every tab but Functions named no number here.
    const counted = /** @type {HTMLElement | null} */ (screen.querySelector('.ui-explorer-content > [data-result-count]'));
    if (counted) return `${screen.querySelector('.ui-tab.active')?.textContent.trim() || ''} ${counted.dataset.resultCount}`.trim();
    const status = screen.querySelector('.ui-explorer-content > [role="status"]');
    const line = status?.textContent || '';
    const total = /([\d,]+\+?)\s*件/.exec(line)?.[1] || /of\s+([\d,]+\+?)/.exec(line)?.[1];
    const scope = screen.querySelector('.ui-tab.active')?.textContent.trim() || '';
    const summary = total ? `${scope} ${pick(`${total} 件`, `(${total})`)}` : scope;
    return [status?.dataset.countState, summary].filter(Boolean).join(' · ');
  };
  const sync = () => {
    const wrap = wrapControl();
    wrapButton.hidden = !wrap;
    if (wrap) wrapButton.setAttribute('aria-pressed', wrap.getAttribute('aria-pressed') || 'false');
    const screen = one('.ui-route-host:not([hidden]) > .ui-screen');
    if (screen) {
      const heading = screen.querySelector('.ui-screen-title');
      set(name, (heading?.firstChild?.textContent || '').trim());
      const count = heading?.querySelector('.ui-result-count')?.textContent;
      set(sub, screen.getAttribute('data-screen') === 'function'
        ? (screen.querySelector('.ui-screen-subtitle')?.textContent || '')
        : count || (screen.getAttribute('data-screen') === 'explorer' ? (wide.matches ? screen.querySelector('.ui-explorer-content > [role="status"]:not([data-result-count])')?.textContent || totalOf(screen) : totalOf(screen)) : one('#tb-name')?.textContent || ''));
      shell.dataset.at = screen.getAttribute('data-screen') || '';
      if (shell.dataset.at === 'function') {
        const tab = screen.querySelector('.ui-workspace-head .ui-tab.active')?.textContent.trim();
        if (!wide.matches && tab) set(sub, tab);
        if (!wide.matches) showFunctionSoon();
      }
    } else {
      // REG-UI-CHROME-CONTEXT (tests/ui/design-refresh.browser.mjs): wide
      // windows already have a file sidebar and an interactive address bar.
      const hasFile = !!app.store.get('fileInfo');
      const fileName = wide.matches && !hasFile ? '' : one('#tb-name')?.textContent || '';
      set(name, one('.addr-fn:not([hidden])')?.textContent || fileName);
      const mode = one('#mode-switch .seg[aria-selected="true"]')?.textContent.trim() || '';
      set(sub, !wide.matches && hasFile ? mode : '');
      const cameBack = shell.dataset.at !== 'code';
      shell.dataset.at = 'code';
      if (cameBack) showSelected();
    }
  };
  let queued = false;
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; if (!signal.aborted) sync(); }); } };
  const observer = new MutationObserver(later);
  wide.addEventListener('change', later, { signal });
  const host = document.getElementById('ui-route-host');
  if (host) observer.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'aria-pressed'] });
  const fileTitle = one('#tb-name');
  if (fileTitle) observer.observe(fileTitle, { childList: true, characterData: true, subtree: true });
  const bar = one('.addrbar');
  if (bar) observer.observe(bar, { childList: true, subtree: true, characterData: true });
  const modeSwitch = document.getElementById('mode-switch');
  if (modeSwitch) observer.observe(modeSwitch, { subtree: true, attributes: true, attributeFilter: ['aria-selected'] });
  sync();

  // The selection loses its colour while another window has the keyboard.
  const active = () => root.classList.toggle('nt-inactive', !document.hasFocus());
  window.addEventListener('focus', active, { signal });
  window.addEventListener('blur', active, { signal });

  // A passing message stands above the pane, however many lines the explanation takes.
  const paneSize = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => root.style.setProperty('--nt-pane-h', `${inspector.offsetHeight}px`)) : null;
  paneSize?.observe(inspector);

  const destroy = ui.destroy;
  ui.destroy = (...args) => {
    observer.disconnect();
    unsubscribeIndex?.();
    unsubscribeCounts();
    functions.remove();
    paneSize?.disconnect();
    root.style.removeProperty('--nt-pane-h');
    abort.abort();
    if (app.viewer) app.viewer.onInstruction = null;
    setSide(false, { focus: false });
    sideButton.remove();
    scrim.remove();
    title.remove();
    wrapButton.remove();
    inspector.remove();
    return destroy(...args);
  };
  return ui;
}
