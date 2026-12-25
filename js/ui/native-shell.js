// @ts-nocheck
/*
 * Native shell: arranges the existing parts the way a desktop or tablet app
 * does. Nothing is reimplemented here. The navigation, the file name, the
 * assistant button and the actions of the address bar are the same elements
 * (or press the same elements); this file only decides where they stand.
 *
 *  - wide windows: navigation leaves the toolbar for a column of its own, the
 *    toolbar names what is open, and an inspector explains the selected line
 *    instead of a sentence at the end of every row
 *  - narrow windows: the phone arrangement stays, with a title in the bar
 */
import { pick } from '../i18n.js';
import { uiRoot } from '../ui-root.js';
import { h } from './primitives.js';
import { icon } from './icons.js';
import { menu } from '../ui.js';
import { NATIVE } from './native-variant.js';

const WIDE = '(min-width: 920px)';

export function installNativeShell(app, ui) {
  const root = uiRoot();
  const shell = document.getElementById('app');
  const chrome = shell?.querySelector('.ui-product-chrome');
  const nav = chrome?.querySelector('.ui-bottom-nav');
  if (!root || !shell || !chrome || !nav) return ui;
  root.dataset.native = NATIVE.id;
  const wide = window.matchMedia(WIDE);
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
  const press = (selector) => () => shell.querySelector(selector)?.click();
  for (const [glyph, label, run] of [
    ['callers', pick('参照元', 'References'), press('.addr-xrefs')],
    ['patch', pick('書き換え', 'Patch'), press('.addr-patch')],
    ['code', pick('疑似C', 'Pseudo-C'), press('.addr-pseudo')],
  ]) {
    const button = h('button', 'nt-ins-action');
    button.type = 'button';
    button.append(icon(glyph, { size: 16 }) || '', h('span', null, label));
    button.addEventListener('click', run, { signal });
    actions.append(button);
  }
  const inspector = h('aside', 'nt-inspector');
  inspector.setAttribute('aria-label', pick('選んだ命令', 'Selected instruction'));
  inspector.append(h('div', 'nt-pane-head', pick('命令', 'Instruction')), insName, insNote, facts, actions);
  shell.append(inspector);

  let shown = '';
  const fact = (key, value) => value ? [h('dt', null, key), h('dd', 'mono', value)] : [];
  app.viewer.onInstruction = (row) => {
    const ready = row && row._mn && row._mn !== '…';
    const addr = ready ? row.querySelector('.c-addr')?.textContent : '';
    const key = ready ? [addr, row._mn, row._ops, row._note].join('|') : '';
    if (key === shown) return;
    shown = key;
    inspector.classList.toggle('is-empty', !ready);
    if (!ready) return;
    insName.replaceChildren(h('b', null, row._mn), ' ', h('span', null, row._ops || ''));
    insNote.textContent = row._note || '';
    facts.replaceChildren(
      ...fact(pick('アドレス', 'Address'), '0x' + addr),
      ...fact(pick('バイト', 'Bytes'), row.querySelector('.c-hex')?.textContent),
      ...fact(pick('関数', 'Function'), shell.querySelector('.addr-fn')?.textContent),
      ...fact(pick('区画', 'Section'), shell.querySelector('.addr-region')?.textContent),
    );
  };

  /* ── a menu bar, for the direction that has one ─────────────────────── */
  if (NATIVE.menubar) {
    const bar = h('div', 'nt-menubar');
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('aria-label', pick('メニュー', 'Menus'));
    const go = (path) => () => ui.router.navigate(path);
    const more = (label) => () => {
      // One source of truth: the items are the ones of the More menu.
      chrome.querySelector('.ui-more-button').click();
      const opened = [...document.querySelectorAll('.menu')].pop();
      const item = [...(opened?.querySelectorAll('button') || [])].find((b) => b.textContent.trim() === label);
      item?.click();
    };
    const t = pick;
    const menus = [
      [t('ファイル', 'File'), () => [
        { label: t('開く…', 'Open…'), action: () => document.querySelector('#btn-open-2, #btn-open')?.click() },
        { label: t('プロジェクトを読み込む', 'Import project'), action: more(t('プロジェクトを読み込む', 'Import project')) },
        { header: '', section: true },
        { label: t('プロジェクトを書き出す (.hexproj)', 'Export project (.hexproj)'), action: more(t('プロジェクトを書き出す (.hexproj)', 'Export project (.hexproj)')) },
        { label: t('レポートを書き出す (HTML)', 'Export report (HTML)'), action: more(t('レポートを書き出す (HTML)', 'Export report (HTML)')) },
        { label: t('レポートを書き出す (Markdown)', 'Export report (Markdown)'), action: more(t('レポートを書き出す (Markdown)', 'Export report (Markdown)')) },
        { label: t('エクスポート / インポート', 'Export / Import'), action: more(t('エクスポート / インポート', 'Export / Import')) },
      ]],
      [t('編集', 'Edit'), () => [
        { label: t('元に戻す', 'Undo'), disabled: chrome.querySelector('.ui-chrome-undo').disabled, action: () => chrome.querySelector('.ui-chrome-undo').click() },
        { label: t('やり直す', 'Redo'), disabled: chrome.querySelector('.ui-chrome-redo').disabled, action: () => chrome.querySelector('.ui-chrome-redo').click() },
        { header: '', section: true },
        { label: t('この行を書き換える', 'Patch this line'), action: press('.addr-patch') },
        { label: t('型・署名を編集', 'Edit type / signature'), action: more(t('型・署名を編集', 'Edit type / signature')) },
      ]],
      [t('表示', 'View'), () => [
        { label: t('調べる', 'Investigate'), action: go('/investigate') },
        { label: t('コード', 'Code'), action: () => ui.actions.run('navigate.code') },
        { label: t('索引', 'Index'), action: go('/explorer/functions') },
        { label: t('結果', 'Results'), action: go('/results') },
        { header: '', section: true },
        { label: t('命令の解説', 'Explain instructions'), action: () => document.getElementById('btn-explain')?.click() },
      ]],
      [t('解析', 'Analysis'), () => [
        { label: t('クラスツリー', 'Class tree'), action: more(t('クラスツリー', 'Class tree')) },
        { label: t('参照元', 'References'), action: press('.addr-xrefs') },
        { label: t('バイト検索', 'Find bytes'), action: press('.addr-search') },
        { label: t('パッチ（命令の書き換え）', 'Patch instructions'), action: more(t('パッチ（命令の書き換え）', 'Patch instructions')) },
        { header: '', section: true },
        { label: t('高度な機能', 'Advanced / Lab'), action: go('/advanced') },
      ]],
      [t('ヘルプ', 'Help'), () => [
        { label: t('ヘルプ', 'Help'), action: go('/help') },
        { label: t('学ぶ', 'Learn'), action: go('/learn') },
        { label: t('設定', 'Settings'), action: go('/settings') },
      ]],
    ];
    for (const [label, items] of menus) {
      const button = h('button', 'nt-menubar-item', label);
      button.type = 'button';
      button.setAttribute('aria-haspopup', 'menu');
      button.addEventListener('click', () => {
        const r = button.getBoundingClientRect();
        menu(items(), r.left, r.bottom);
        const opened = [...document.querySelectorAll('.menu')].pop();
        if (opened) { opened.classList.add('is-pulldown'); opened.style.left = r.left + 'px'; opened.style.top = r.bottom + 'px'; }
      }, { signal });
      bar.append(button);
    }
    shell.append(bar);
  }

  /* ── arrangement ────────────────────────────────────────────────────── */
  const place = () => {
    const launcher = document.getElementById('ai-launcher');
    if (wide.matches) {
      if (nav.parentNode !== shell) shell.append(nav);
      if (launcher && launcher.parentNode !== chrome) { launcher.classList.add('is-docked'); chrome.append(launcher); }
    } else {
      if (nav.parentNode !== chrome) title.after(nav);
      if (launcher && launcher.parentNode !== nav) { launcher.classList.add('is-docked'); nav.append(launcher); }
    }
  };
  wide.addEventListener('change', () => queueMicrotask(place), { signal });
  place();
  ui.assistantReady?.then?.(place);

  const set = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  const sync = () => {
    const screen = shell.querySelector('.ui-route-host:not([hidden]) > .ui-screen');
    if (screen) {
      const heading = screen.querySelector('.ui-screen-title');
      set(name, (heading?.firstChild?.textContent || '').trim());
      const count = heading?.querySelector('.ui-result-count')?.textContent;
      set(sub, screen.dataset.screen === 'function'
        ? (screen.querySelector('.ui-screen-subtitle')?.textContent || '')
        : count || (screen.dataset.screen === 'explorer' ? (screen.querySelector('.ui-explorer-content > [role="status"]')?.textContent || '') : shell.querySelector('#tb-name')?.textContent || ''));
      shell.dataset.screen = screen.dataset.screen || '';
    } else {
      set(name, shell.querySelector('.addr-fn')?.textContent || shell.querySelector('#tb-name')?.textContent || '');
      set(sub, shell.querySelector('.addr-cur')?.textContent || '');
      shell.dataset.screen = 'code';
    }
  };
  let queued = false;
  const later = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; sync(); }); } };
  const observer = new MutationObserver(later);
  const host = document.getElementById('ui-route-host');
  if (host) observer.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  const bar = shell.querySelector('.addrbar');
  if (bar) observer.observe(bar, { childList: true, subtree: true, characterData: true });
  sync();

  // The selection loses its colour while another window has the keyboard.
  const active = () => root.classList.toggle('nt-inactive', !document.hasFocus());
  window.addEventListener('focus', active, { signal });
  window.addEventListener('blur', active, { signal });

  const destroy = ui.destroy;
  ui.destroy = (...args) => { observer.disconnect(); abort.abort(); return destroy(...args); };
  return ui;
}
