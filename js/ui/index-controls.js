// @ts-check
// The parts every index screen shares around its table: the filter, the button
// for the view, and the one line under the rows.
import { h, uiButton } from './primitives.js';
import { toast } from '../ui.js';
import { pick } from '../i18n.js';

/**
 * One choice out of a few, as one control.
 * @param {string} label
 * @param {{ id: string, cls: string, onSelect: () => void }[]} options
 */
export function filterSegments(label, options) {
  const root = h('div', 'ui-segmented ui-index-filter');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', label);
  const buttons = new Map();
  for (const { id, cls, onSelect } of options) {
    const button = uiButton('', { cls: `ui-seg ui-explorer-filter-chip ${cls}`.trim(), pressed: false, onClick: onSelect });
    buttons.set(id, button);
    root.append(button);
  }
  /** @param {string} id @param {string} text @param {number} count @param {boolean} on */
  const set = (id, text, count, on) => {
    const button = buttons.get(id);
    button.replaceChildren(h('span', null, text), ...(count ? [h('span', 'ui-seg-count', count.toLocaleString())] : []));
    button.setAttribute('aria-pressed', String(on));
  };
  return { root, set };
}

/** 「表示」: the columns, their order and the row height. Loaded when pressed. */
export function indexViewButton(app, scope, options = {}) {
  // The press that closes the panel must not open it again.
  let wasOpen = false;
  const button = uiButton(pick('表示', 'View'), {
    cls: 'ui-secondary-action ui-index-view-button', icon: 'columns',
    onClick: async () => {
      if (wasOpen) { wasOpen = false; return; }
      try {
        const { toggleIndexView } = await import('./index-view-options.js');
        if (button.isConnected) toggleIndexView(app, button, { scope, ...options });
      } catch { toast(pick('表示の設定を開けませんでした。', 'Could not open the view options.')); }
    },
  });
  button.addEventListener('pointerdown', () => { wasOpen = button.getAttribute('aria-expanded') === 'true'; });
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-label', pick('一覧の表示', 'List view'));
  return button;
}

/**
 * The one line under the rows: what is listed on the left, the page on the right.
 * REG-INDEX-FOOT (tests/ui/index-table.browser.mjs): two wide buttons, a number
 * field and a fourth button stood on the edge of the window and were cut off.
 */
export function indexFoot() {
  const root = h('div', 'ui-index-foot');
  const words = h('div', 'ui-index-foot-words');
  root.append(words);
  return { root, words };
}

/**
 * ‹ [2] / 53 ›
 * @param {{ page: { offset: number, next?: number | null, total?: number | null }, size: number, go: (offset: number) => void }} options
 */
export function indexPager({ page, size, go }) {
  const root = h('form', 'ui-explorer-pagination');
  root.setAttribute('aria-label', pick('索引のページ移動', 'Explorer pagination'));
  const more = Number.isSafeInteger(page.next) && Number(page.next) > page.offset;
  const step = (icon, label, offset, on) => {
    const button = uiButton(null, { cls: 'ui-icon-action ui-page-step', icon, iconOnly: true, ariaLabel: label, onClick: () => go(offset) });
    button.title = label;
    button.disabled = !on;
    return button;
  };
  const current = Math.floor(page.offset / size) + 1;
  const number = h('input', 'ui-explorer-page');
  number.type = 'number'; number.min = '1'; number.step = '1'; number.inputMode = 'numeric';
  number.setAttribute('aria-label', pick('ページ番号', 'Page number'));
  number.value = String(current);
  const last = Number.isSafeInteger(page.total) && Number(page.total) >= 0 ? Math.max(1, Math.ceil(Number(page.total) / size)) : null;
  if (last != null) number.max = String(last);
  const jump = () => {
    if (!number.reportValidity()) return;
    const target = Number(number.value);
    if (Number.isSafeInteger(target) && target >= 1 && target !== current) go((target - 1) * size);
  };
  // The number pad of a phone has no return key: leaving the field counts too.
  number.addEventListener('change', jump);
  root.addEventListener('submit', event => { event.preventDefault(); jump(); });
  root.append(
    step('back', pick('前のページ', 'Previous page'), Math.max(0, page.offset - size), page.offset > 0),
    number, ...(last != null ? [h('span', 'ui-page-of', '/ ' + last.toLocaleString())] : []),
    step('forward', pick('次のページ', 'Next page'), Math.min(Number(page.next), page.offset + size), more),
  );
  return root;
}
