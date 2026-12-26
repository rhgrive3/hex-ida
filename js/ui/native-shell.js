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
import { h } from './primitives.js';
import { icon } from './icons.js';
import { WIDE_WINDOW } from './window-size.js';
import { menu } from '../ui.js';


export function installNativeShell(app, ui) {
  const root = uiRoot();
  const shell = document.getElementById('app');
  const chrome = shell?.querySelector('.ui-product-chrome');
  const nav = chrome?.querySelector('.ui-bottom-nav');
  if (!root || !shell || !chrome || !nav || !app.viewer || typeof MutationObserver !== 'function') return ui;
  const wide = window.matchMedia(WIDE_WINDOW);
  const abort = new AbortController();
  const { signal } = abort;

  /* ── what is open, in the toolbar ───────────────────────────────────── */
  const name = h('strong', 'nt-title-name');
  const sub = h('span', 'nt-title-sub');
  const title = h('div', 'nt-title');
  title.setAttribute('aria-hidden', 'true'); // the screens keep their own headings
  title.append(name, sub);
  chrome.querySelector('.ui-chrome-forward').after(title);

  /* ── the selected line ──────────────────────────────────────────────── */
  const insName = h('div', 'nt-ins-code mono');
  const insNote = h('p', 'nt-ins-note');
  const facts = h('dl', 'nt-ins-facts');
  const actions = h('div', 'nt-ins-actions');
  const inspector = h('aside', 'nt-inspector is-empty');
  inspector.append(insName, insNote, facts, actions);
  shell.append(inspector);

  const text = (selector) => shell.querySelector(selector)?.textContent || '';
  // The address bar carries these out, for the line explained here: that line
  // may have scrolled away while the bar already names another one.
  const press = (name) => () => {
    if (shell.dataset.at === 'function') { pressFunction(name); return; }
    if (!selected) {
      // Nothing is explained yet: the views still open for the line on top.
      if (name === 'pseudo') shell.querySelector('.addr-pseudo:not([hidden])')?.click();
      else if (name === 'flow') openView('flow');
      return;
    }
    shell.querySelector('.addrbar')?.dispatchEvent(new CustomEvent('hex:line-action', { detail: { action: name, address: BigInt('0x' + selected.addr) } }));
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
  let selected = null;
  const showSelected = () => {
    if (shell.dataset.at === 'function') { showFunction(); return; }
    inspector.classList.remove('is-function');
    for (const button of actions.children) button.hidden = ['copy', 'assembly'].includes(button.dataset.action);
    inspector.classList.toggle('is-empty', !selected);
    if (!selected) {
      insName.textContent = '';
      insNote.textContent = pick('行を選ぶと、ここに説明が出ます。', 'Select a line to see what it does.');
      facts.replaceChildren();
      return;
    }
    const { addr, bytes, mnemonic, operands, note } = selected;
    const patch = actions.querySelector('[data-action="patch"]');
    if (patch) patch.hidden = !!shell.querySelector('.addr-patch')?.hasAttribute('hidden'); // ARM64 code only
    insName.replaceChildren(h('b', null, mnemonic), ' ', h('span', null, operands));
    insNote.textContent = note;
    facts.replaceChildren(...[
      [pick('アドレス', 'Address'), '0x' + addr],
      [pick('バイト', 'Bytes'), bytes],
      [pick('区画', 'Section'), [text('.addr-region'), text('.addr-range')].filter(Boolean).join(' ')],
    ].filter(([, value]) => value).flatMap(([key, value]) => [h('dt', null, key), h('dd', 'mono', value)]));
  };
  const labelInspector = () => {
    inspector.setAttribute('aria-label', pick('選んだ命令', 'Selected instruction'));
    actions.replaceChildren(
      action('callers', pick('参照元', 'References'), 'xrefs'),
      action('patch', pick('書き換え', 'Patch'), 'patch'),
      action('copy', pick('コピー', 'Copy'), 'copy'),
      action('code', pick('疑似C', 'Pseudo-C'), 'pseudo'),
      action('sections', pick('アセンブリ', 'Assembly'), 'assembly'),
      action('tree', pick('フロー', 'Flow'), 'flow'),
    );
    showSelected();
  };
  app.viewer.onInstruction = (row) => {
    // Scrolled out of the window or still loading: keep what was explained.
    if (!row || !row._mn || row._mn === '…') return;
    const next = {
      addr: row.querySelector('.c-addr')?.textContent || '',
      bytes: row.querySelector('.c-hex')?.textContent || '',
      mnemonic: row._mn,
      operands: row._ops || '',
      note: row._note || '',
    };
    if (selected && Object.keys(next).every((key) => next[key] === selected[key])) return;
    selected = next;
    showSelected();
  };

  /* ── the function screen, on a phone ────────────────────────────────── */
  const TABS = { pseudo: 'pseudocode', assembly: 'assembly', flow: 'flow' };
  const tabButton = (tab) => shell.querySelector(`#ui-function-panel-${tab}-tab`);
  const activeTab = () => shell.querySelector('.ui-workspace-head .ui-tab.active')?.id.replace(/^ui-function-panel-|-tab$/g, '') || '';
  const toolbarButton = (index) => shell.querySelectorAll('.ui-decompiler-provenance > .ui-code-toolbar:not(.ui-provenance-details) > .ui-secondary-action')[index];
  const openedFunction = () => { try { return BigInt(/^#\/function\/(\w+)/.exec(location.hash)?.[1] || ''); } catch { return null; } };
  const lineAction = (name, address) => shell.querySelector('.addrbar')?.dispatchEvent(new CustomEvent('hex:line-action', { detail: { action: name, address } }));
  const pressFunction = (name) => {
    if (TABS[name]) tabButton(TABS[name])?.click();
    else if (name === 'copy') toolbarButton(0)?.click();
    else if (name === 'xrefs') { const start = openedFunction(); if (start != null) lineAction('xrefs', start); }
  };
  const showFunction = () => {
    const tab = activeTab();
    const line = tab === 'pseudocode' ? shell.querySelector('.ui-pseudocode-line.selected') : null;
    inspector.classList.add('is-function');
    inspector.classList.toggle('is-empty', !line);
    for (const button of actions.children) {
      const name = button.dataset.action;
      button.hidden = name === 'patch' || (name === 'copy' && tab !== 'pseudocode') || TABS[name] === tab;
    }
    insName.textContent = line ? line.textContent.replace(/^\s*\d+(?=\s)/, '').trim() : '';
    const reading = tab === 'pseudocode' ? shell.querySelector('.ui-reading-hint:not([hidden])')?.textContent.trim() : '';
    insNote.textContent = line ? '' : reading || tab !== 'pseudocode' ? reading : pick('行を押すと、元の命令が出ます。', 'Select a line to see its instructions.');
    const links = line ? [...shell.querySelectorAll('.ui-provenance-details > button')] : [];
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
    lineAction(`view:${tab}`, selected ? BigInt('0x' + selected.addr) : BigInt(shell.querySelector('.addr-cur')?.textContent || 0));
  };

  /* The title names what is open; on a phone it also opens the other views. */
  const openTitleMenu = () => {
    const at = shell.dataset.at;
    const modes = [...shell.querySelectorAll('#mode-switch .seg')];
    const views = [['pseudocode', pick('疑似C', 'Pseudo-C')], ['flow', pick('フロー', 'Flow')], ['overview', pick('概要', 'Overview')], ['calls', pick('呼び出し', 'Calls')], ['evidence', pick('根拠', 'Evidence')], ['runtime', pick('実行', 'Run')]];
    const entries = [];
    if (at === 'code') {
      for (const seg of modes) entries.push({ label: seg.textContent.trim(), checked: seg.getAttribute('aria-selected') === 'true', action: () => seg.click() });
      if (!shell.querySelector('.addr-pseudo')?.hidden) for (const [tab, label] of views) entries.push({ label, checked: false, action: () => openView(tab) });
      const star = shell.querySelector('.addr-star:not([hidden])');
      const explain = document.getElementById('btn-explain');
      entries.push('-');
      if (star) entries.push({ label: pick('ブックマーク', 'Bookmark'), checked: star.getAttribute('aria-pressed') === 'true', action: () => star.click() });
      if (explain) entries.push({ label: pick('説明を出す', 'Show explanations'), checked: explain.getAttribute('aria-pressed') === 'true', action: () => explain.click() });
      entries.push({ label: pick('コードの操作…', 'Code actions…'), action: () => requestAnimationFrame(() => shell.querySelector('.addr-more')?.click()) });
    } else if (at === 'function') {
      for (const tab of shell.querySelectorAll('.ui-workspace-head .ui-tab')) entries.push({ label: tab.textContent.trim(), checked: tab.classList.contains('active'), action: () => tab.click() });
      entries.push('-');
      if (activeTab() === 'pseudocode') {
        const find = toolbarButton(1);
        if (find) entries.push({ label: pick('関数内を検索', 'Find in function'), action: () => find.click() });
        const wrap = shell.querySelector('.ui-code-toolbar > .ui-quick-wrap');
        if (wrap) entries.push({ label: pick('折り返し', 'Wrap lines'), checked: wrap.getAttribute('aria-pressed') === 'true', action: () => wrap.click() });
        const fold = shell.querySelector('.ui-code-toolbar > .ui-prelude-fold-bar:not([hidden])');
        if (fold) entries.push({ label: pick('定義を出す', 'Show declarations'), checked: fold.getAttribute('aria-expanded') === 'true', action: () => fold.click() });
      }
      const star = shell.querySelector('.ui-workspace-head .ui-star-btn');
      if (star) entries.push({ label: pick('ブックマーク', 'Bookmark'), checked: star.getAttribute('aria-pressed') === 'true', action: () => star.click() });
      const guide = shell.querySelector('.ui-workspace-head .ui-sample-guide');
      if (guide) entries.push({ label: guide.textContent.trim(), action: () => guide.click() });
      const more = [...shell.querySelectorAll('.ui-workspace-head .ui-screen-actions > .ui-icon-action:not(.ui-star-btn)')].pop();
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
  const sideParts = () => [shell.querySelector('.titlebar'), nav, shell.querySelector('.ui-function-list'), scrim];
  let sideOpen = false;
  const setSide = (open, { focus = true } = {}) => {
    if (open === sideOpen) return;
    sideOpen = open;
    shell.classList.toggle('nt-side-open', open);
    scrim.hidden = !open;
    sideButton.setAttribute('aria-expanded', String(open));
    document.dispatchEvent(new CustomEvent('hex:source-list')); // the function list joins or leaves
    const parts = sideParts();
    for (const node of shell.children) node.inert = open && !parts.includes(node);
    if (focus) (open ? nav.querySelector('[aria-current="page"], .ui-nav-item') : sideButton)?.focus({ preventScroll: true });
  };
  const labelSide = () => {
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
    if (sideOpen && event.target.closest?.('.ui-nav-item, .ai-launcher, .ui-function-list-row, .titlebar button')) setSide(false, { focus: false });
  }, { signal });
  document.addEventListener('keydown', (event) => { if (sideOpen && event.key === 'Escape') { event.stopPropagation(); setSide(false); } }, { signal, capture: true });
  window.addEventListener('hashchange', () => setSide(false, { focus: false }), { signal });

  labelInspector();
  document.addEventListener('hex:language-changed', labelSide, { signal });
  document.addEventListener('hex:language-changed', labelInspector, { signal });
  document.addEventListener('hex:file-opened', () => { selected = null; showSelected(); }, { signal });

  /* ── arrangement ────────────────────────────────────────────────────── */
  const place = () => {
    const launcher = document.getElementById('ai-launcher');
    if (wide.matches) {
      if (nav.parentNode !== shell) shell.append(nav);
      if (launcher && launcher.parentNode !== chrome) { launcher.classList.add('is-docked'); chrome.append(launcher); }
      setSide(false, { focus: false });
    } else {
      if (nav.parentNode !== shell) shell.append(nav);
      if (launcher && launcher.parentNode !== nav) { launcher.classList.add('is-docked'); nav.append(launcher); }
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
    const key = [location.hash, activeTab(), shell.querySelector('.ui-pseudocode-line.selected')?.textContent, shell.querySelector('.ui-provenance-details')?.textContent, shell.querySelector('.ui-reading-hint')?.hidden].join('|');
    if (key === shownFunction && inspector.classList.contains('is-function')) return;
    shownFunction = key;
    showFunction();
  };
  const set = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  // A page range means little on a phone, where the list simply goes on.
  const totalOf = (screen) => {
    const line = screen.querySelector('.ui-explorer-content > [role="status"]')?.textContent || '';
    const total = /([\d,]+\+?)\s*件/.exec(line)?.[1] || /of\s+([\d,]+\+?)/.exec(line)?.[1];
    const scope = screen.querySelector('.ui-tab.active')?.textContent.trim() || '';
    return total ? `${scope} ${pick(`${total} 件`, `(${total})`)}` : scope;
  };
  const sync = () => {
    const screen = shell.querySelector('.ui-route-host:not([hidden]) > .ui-screen');
    if (screen) {
      const heading = screen.querySelector('.ui-screen-title');
      set(name, (heading?.firstChild?.textContent || '').trim());
      const count = heading?.querySelector('.ui-result-count')?.textContent;
      set(sub, screen.getAttribute('data-screen') === 'function'
        ? (screen.querySelector('.ui-screen-subtitle')?.textContent || '')
        : count || (screen.getAttribute('data-screen') === 'explorer' ? (wide.matches ? screen.querySelector('.ui-explorer-content > [role="status"]')?.textContent || '' : totalOf(screen)) : shell.querySelector('#tb-name')?.textContent || ''));
      shell.dataset.at = screen.getAttribute('data-screen') || '';
      if (shell.dataset.at === 'function') {
        const tab = screen.querySelector('.ui-workspace-head .ui-tab.active')?.textContent.trim();
        if (!wide.matches && tab) set(sub, tab);
        if (!wide.matches) showFunctionSoon();
      }
    } else {
      set(name, shell.querySelector('.addr-fn')?.textContent || shell.querySelector('#tb-name')?.textContent || '');
      const mode = shell.querySelector('#mode-switch .seg[aria-selected="true"]')?.textContent.trim() || '';
      set(sub, wide.matches ? (shell.querySelector('.addr-cur')?.textContent || '').replace(/^—$/, '') : mode);
      const cameBack = shell.dataset.at !== 'code';
      shell.dataset.at = 'code';
      if (cameBack) showSelected();
    }
  };
  let queued = false;
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; sync(); }); } };
  const observer = new MutationObserver(later);
  const host = document.getElementById('ui-route-host');
  if (host) observer.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  const bar = shell.querySelector('.addrbar');
  if (bar) observer.observe(bar, { childList: true, subtree: true, characterData: true });
  const modeSwitch = document.getElementById('mode-switch');
  if (modeSwitch) observer.observe(modeSwitch, { subtree: true, attributes: true, attributeFilter: ['aria-selected'] });
  sync();

  // The selection loses its colour while another window has the keyboard.
  const active = () => root.classList.toggle('nt-inactive', !document.hasFocus());
  window.addEventListener('focus', active, { signal });
  window.addEventListener('blur', active, { signal });

  const destroy = ui.destroy;
  ui.destroy = (...args) => {
    observer.disconnect();
    abort.abort();
    if (app.viewer) app.viewer.onInstruction = null;
    setSide(false, { focus: false });
    sideButton.remove();
    scrim.remove();
    title.remove();
    inspector.remove();
    return destroy(...args);
  };
  return ui;
}
