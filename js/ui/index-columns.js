// @ts-check
import { h, uiButton } from './primitives.js';
import { icon } from './icons.js';
import { pick } from '../i18n.js';
import { INDEX_COLUMN_IDS, scopeColumns } from './index-view.js';

/*
 * REG-INDEX-COLUMNS (tests/ui/index-view.test.mjs, tests/ui/index-table.browser.mjs)
 * The titles and the cells of an index were two grids whose widths were written
 * down separately for every window size, and they drifted apart. One template
 * now lives on the screen as --index-cols; the title row and every list row use
 * the same named lines, so a cell cannot stand under another title.
 *
 * `keep` decides which column leaves first when the window gets narrow.
 */
const COLUMNS = {
  address: { label: () => pick('アドレス', 'Address'), width: 136, keep: 4, sort: 'address' },
  size: { label: () => pick('大きさ', 'Size'), width: 88, keep: 6, sort: 'size', end: true },
  calls: { label: () => pick('呼び出し元', 'Callers'), width: 84, keep: 1, end: true },
  section: { label: () => pick('セクション', 'Section'), width: 168, keep: 2 },
  kind: { label: () => pick('種類', 'Kind'), width: 200, keep: 5 },
  refs: { label: () => pick('参照元', 'References'), width: 84, keep: 3, end: true },
  pseudocode: { label: () => pick('疑似C', 'Pseudo-C'), width: 68, narrow: 56, keep: 7 },
  // Its title puts the saved and the edited functions first.
  star: { label: () => pick('ブックマーク', 'Bookmark'), width: 52, narrow: 44, keep: 8, sort: 'priority', icon: 'star' },
};
/** Below this the address stands under the name. */
export const STACK_BELOW = 560;
const NAME_MIN = 220;
const NAME_MIN_NARROW = 112;

export const columnLabel = id => COLUMNS[id].label();
export const nameLabel = scope => scope === 'strings' ? pick('文字列', 'Text') : pick('名前', 'Name');

/**
 * The columns that fit, in the reader's order.
 * @param {string} scope @param {any} view @param {number} width px, 0 when unknown
 * @returns {{ shown: string[], stacked: boolean, template: string }}
 */
export function fitColumns(scope, view, width) {
  const { order, hidden } = scopeColumns(view, scope);
  let shown = order.filter(id => !hidden.includes(id));
  const narrow = width > 0 && width < STACK_BELOW;
  const stacked = narrow && shown.includes('address');
  if (stacked) shown = shown.filter(id => id !== 'address');
  // A section can be gigabytes; a function is not.
  const widthOf = id => id === 'size' && scope === 'sections' ? 128 : narrow ? (COLUMNS[id].narrow ?? COLUMNS[id].width) : COLUMNS[id].width;
  if (width > 0) {
    const nameMin = narrow ? NAME_MIN_NARROW : NAME_MIN;
    const room = () => width - shown.reduce((sum, id) => sum + widthOf(id), 0);
    while (shown.length && room() < nameMin) {
      const first = shown.reduce((a, b) => COLUMNS[a].keep <= COLUMNS[b].keep ? a : b);
      shown = shown.filter(id => id !== first);
    }
  }
  return { shown, stacked, template: ['[name] minmax(0, 1fr)', ...shown.map(id => `[${id}] ${widthOf(id)}px`)].join(' ') };
}

/**
 * Column titles of one index. A title that sorts is a button.
 * @param {string} scope
 * @param {{ sort?: string, onSort?: (next: string) => void }} [options]
 */
export function indexColumns(scope, { sort = '', onSort } = {}) {
  if (!INDEX_COLUMN_IDS[scope]) return null;
  const root = h('div', 'nt-columns');
  // Without sorting the titles only repeat what each row says about itself.
  if (!onSort) root.setAttribute('aria-hidden', 'true');
  for (const id of ['name', ...INDEX_COLUMN_IDS[scope]]) {
    const column = id === 'name' ? { label: () => nameLabel(scope), sort: 'name' } : COLUMNS[id];
    const label = column.label();
    let cell;
    if (onSort && column.sort) {
      const selected = sort === column.sort || (id === 'size' && sort === 'size-asc');
      const next = id === 'size' && sort === 'size' ? 'size-asc' : column.sort;
      const priority = column.sort === 'priority';
      cell = uiButton(priority ? '' : label, { cls: 'nt-column', pressed: selected, onClick: () => onSort(next),
        ariaLabel: priority ? pick('優先度順（保存・編集した関数を先に）', 'Sort by priority (saved and edited first)') : undefined });
      if (priority) cell.title = cell.getAttribute('aria-label');
      if (id === 'size' && selected) {
        cell.dataset.direction = sort === 'size' ? 'descending' : 'ascending';
        cell.setAttribute('aria-description', sort === 'size'
          ? pick('降順。押すと昇順', 'Descending. Press for ascending') : pick('昇順。押すと降順', 'Ascending. Press for descending'));
      }
      cell.dataset.column = priority ? 'priority' : id;
    } else {
      // Every row has the words itself: 「疑似C」 is a button there.
      cell = h('span', 'nt-column', column.icon || id === 'pseudocode' ? '' : label);
      cell.dataset.column = id;
    }
    if (column.icon) cell.append(icon(column.icon, { size: 15 }) || '');
    if (column.end) cell.classList.add('is-end');
    cell.dataset.cell = id;
    root.append(cell);
  }
  return root;
}

/**
 * Keeps the template on the screen in step with its width and the saved view.
 * @param {HTMLElement} root the screen
 * @param {string} scope
 * @param {() => any} viewOf
 */
export function bindIndexColumns(root, scope, viewOf) {
  let last = '';
  const apply = () => {
    const { shown, stacked, template } = fitColumns(scope, viewOf(), root.clientWidth || 0);
    const key = template + stacked;
    if (key === last) return;
    last = key;
    root.style?.setProperty?.('--index-cols', template);
    root.dataset.columns = ['name', ...shown].join(' ');
    if (stacked) root.dataset.stacked = ''; else delete root.dataset.stacked;
  };
  apply();
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(apply) : null;
  observer?.observe(root);
  return { apply, dispose: () => observer?.disconnect() };
}

/**
 * Names the cells of a list row, so that the row takes part in the table.
 * @param {HTMLElement} row
 * @param {Record<string, Element | null | undefined>} cells
 */
export function indexRow(row, cells) {
  row.classList.add('ui-index-row');
  // REG-INDEX-CELL-MAPS (tests/ui/index-view.test.mjs): using dataset just
  // to name five cells retains five extra DOMStringMaps per virtual row.
  for (const [id, cell] of Object.entries(cells)) if (cell) cell.setAttribute('data-cell', id);
  return row;
}

/** A row whose address, section, references and bookmark are its cells. */
export function addressRow(row) {
  const at = selector => row.querySelector(selector);
  return indexRow(row, { name: at('.ui-list-row-title'), address: at('.ui-list-row-subtitle'), section: at('.ui-list-row-meta'),
    refs: at('.ui-row-xrefs'), star: at('.ui-row-star') });
}

/** Where it is used: how often if that is known, and the way there. */
export function refsButton(count, open) {
  const label = pick('参照元を見る', 'Show cross-references');
  const button = uiButton(count || null, {
    cls: 'ui-row-xrefs', ariaLabel: [label, count].filter(Boolean).join(' '),
    onClick: event => { event.stopPropagation(); open(); },
  });
  if (!count) button.append(icon('callers', { size: 16 }) || label);
  button.title = label;
  return button;
}

// REG-FUNCTION-WINDOW (tests/ui/index-view.test.mjs): repeating .cxx_destruct
// replaced 32 mounted rows for the same 142 hits. Retain only a terminal
// first page. A continuation has a scroll handler bound to its old pager.
function terminalPage(items) {
  const page = items?.queryPage;
  return items?.length > 0 && page?.offset === 0 && page.next == null;
}

export function functionWindow(app, query, list) {
  if (!query || !terminalPage(list.items)) return null;
  const { symbols, store } = app;
  const file = store?.get?.('file');
  const slice = store?.get?.('sliceIndex');
  const current = () => app.symbols === symbols && app.store === store &&
    store?.get?.('file') === file && store?.get?.('sliceIndex') === slice;
  return {
    available(previous, word) {
      const root = list.root;
      return previous === list && query === word && current() && !root.hidden &&
        list.first === 0 && !root.dataset.activeVirtualIndex && !root.scrollTop &&
        !root.contains(root.ownerDocument?.activeElement ?? null);
    },
    refresh(items, renderRow, rowHeight) {
      const rows = list.window.children;
      if (!current() || !terminalPage(items) || items.length !== list.items.length ||
          list.rowHeight !== rowHeight || list.first !== 0 || !list.last || list.last !== rows.length) return false;
      for (let i = 0; i < list.last; i++) {
        const old = list.items[i], item = items[i];
        // Bookmarks close over the raw name, even for identical pretty
        // names. Include the dynamic cells (notes, stars, calls, etc.).
        if (old.addr !== item.addr || old.name !== item.name) return false;
        const row = renderRow(item, i);
        row.style.height = '100%';
        if (!rows[i].firstElementChild?.isEqualNode(row)) return false;
      }
      // Subsequent scrolls must see the latest offscreen edits and actions.
      list.items = items;
      list.renderRow = renderRow;
      return true;
    },
  };
}
