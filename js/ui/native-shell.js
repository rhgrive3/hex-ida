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
 *  - narrow windows: the phone arrangement stays, with a title in the bar
 */
import { pick } from '../i18n.js';
import { uiRoot } from '../ui-root.js';
import { h } from './primitives.js';
import { icon } from './icons.js';
import { WIDE_WINDOW } from './window-size.js';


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
    if (!selected) return;
    shell.querySelector('.addrbar')?.dispatchEvent(new CustomEvent('hex:line-action', { detail: { action: name, address: BigInt('0x' + selected.addr) } }));
  };
  const action = (glyph, label, name) => {
    const button = h('button', 'nt-ins-action');
    button.type = 'button';
    button.append(icon(glyph, { size: 16 }) || '', h('span', null, label));
    button.dataset.action = name;
    button.addEventListener('click', press(name));
    return button;
  };
  let selected = null;
  const showSelected = () => {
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
      action('code', pick('疑似C', 'Pseudo-C'), 'pseudo'),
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
  labelInspector();
  document.addEventListener('hex:language-changed', labelInspector, { signal });
  document.addEventListener('hex:file-opened', () => { selected = null; showSelected(); }, { signal });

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
      set(sub, screen.getAttribute('data-screen') === 'function'
        ? (screen.querySelector('.ui-screen-subtitle')?.textContent || '')
        : count || (screen.getAttribute('data-screen') === 'explorer' ? (screen.querySelector('.ui-explorer-content > [role="status"]')?.textContent || '') : shell.querySelector('#tb-name')?.textContent || ''));
      shell.dataset.at = screen.getAttribute('data-screen') || '';
    } else {
      set(name, shell.querySelector('.addr-fn')?.textContent || shell.querySelector('#tb-name')?.textContent || '');
      set(sub, (shell.querySelector('.addr-cur')?.textContent || '').replace(/^—$/, ''));
      shell.dataset.at = 'code';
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
  ui.destroy = (...args) => {
    observer.disconnect();
    abort.abort();
    if (app.viewer) app.viewer.onInstruction = null;
    title.remove();
    inspector.remove();
    return destroy(...args);
  };
  return ui;
}
