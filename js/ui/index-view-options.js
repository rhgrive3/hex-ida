// @ts-check
// 「表示」 of the index: loaded when the reader asks for it.
import { h, uiButton } from './primitives.js';
import { icon } from './icons.js';
import { pick } from '../i18n.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { EXPLORER_SCOPES } from './registry.js';
import { rowGroup, controlRow, switchRow, selectControl } from './setting-rows.js';
import { columnLabel } from './index-columns.js';
import {
  readIndexView, saveIndexView, saveScopeColumns, resetIndexView, scopeColumns, parseIndexView, INDEX_VIEW_KEY,
} from './index-view.js';

/** @type {{ root: HTMLElement, anchor: HTMLElement, close: () => void } | null} */
let open = null;

const SORTS = () => /** @type {[string, string][]} */ ([
  ['address', pick('アドレス順', 'Address')], ['name', pick('名前順', 'Name')], ['size', pick('大きい順', 'Largest first')],
  ['size-asc', pick('小さい順', 'Smallest first')], ['priority', pick('保存・編集を先に', 'Saved and edited first')],
]);

/**
 * @param {any} app
 * @param {HTMLElement} anchor
 * @param {{ scope?: string, chooseScope?: boolean, library?: () => boolean, setLibrary?: (on: boolean) => void,
 *   sort?: () => string, setSort?: (next: string) => void }} [options]
 */
export function toggleIndexView(app, anchor, options = {}) {
  const same = open?.anchor === anchor;
  open?.close();
  if (same) return;
  let scope = options.scope || 'functions';
  const root = h('div', 'ui-view-panel');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', pick('一覧の表示', 'List view'));
  root.tabIndex = -1;
  const status = h('p', 'ui-rows-note ui-view-status');
  status.setAttribute('role', 'status');

  /** @returns {boolean} whether the change was kept */
  const keep = (change) => {
    try { change(); status.textContent = ''; return true; } catch (error) {
      status.textContent = error?.message === 'invalid'
        ? pick('保存された表示設定を読み取れないため、変更していません。「既定に戻す」で新しく始められます。', 'The saved view could not be read, so nothing was changed. “Restore defaults” starts over.')
        : pick('ブラウザの保存領域を利用できません。', 'Browser storage is unavailable.');
      return false;
    }
  };

  const densityRow = () => {
    const group = h('div', 'ui-segment');
    const label = pick('行の高さ', 'Row height');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    const options = [['compact', pick('詰める', 'Compact')], ['standard', pick('標準', 'Standard')], ['roomy', pick('ゆったり', 'Roomy')]];
    const paint = () => {
      const { density } = readIndexView();
      for (const button of group.children) {
        const on = /** @type {HTMLElement} */ (button).dataset.density === density;
        button.setAttribute('aria-checked', String(on));
        /** @type {HTMLElement} */ (button).tabIndex = on ? 0 : -1;
      }
    };
    for (const [id, title] of options) {
      const button = uiButton(title, { cls: 'ui-segment-option', onClick: () => { keep(() => saveIndexView({ density: id })); paint(); } });
      button.setAttribute('role', 'radio');
      button.dataset.density = id;
      group.append(button);
    }
    group.addEventListener('keydown', event => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const buttons = /** @type {HTMLElement[]} */ ([...group.children]);
      const next = buttons[(buttons.indexOf(/** @type {HTMLElement} */ (document.activeElement)) + step + buttons.length) % buttons.length];
      next.click(); next.focus();
    });
    paint();
    return controlRow(label, group);
  };

  /** Every column can be hidden and moved. The name stays first. */
  const columnRows = () => {
    const { order, hidden } = scopeColumns(readIndexView(), scope);
    const list = h('div', 'ui-column-rows');
    const rows = () => /** @type {HTMLElement[]} */ ([...list.children]);
    const save = () => keep(() => saveScopeColumns(scope, {
      order: rows().map(row => row.dataset.columnId),
      hidden: rows().filter(row => row.querySelector('[role="switch"]')?.getAttribute('aria-checked') === 'false').map(row => row.dataset.columnId),
    }));
    // REG-INDEX-DRAG (index-table.browser.mjs): keep a rejected reorder out
    // of the next switch save. Only the capturing pointer can commit a move.
    let dragging = false;
    for (const id of order) {
      const label = columnLabel(id);
      const row = h('div', 'ui-column-row');
      row.dataset.columnId = id;
      const grip = h('button', 'ui-column-grip');
      grip.type = 'button';
      grip.append(icon('grip', { size: 20 }) || '≡');
      grip.setAttribute('aria-label', pick(`${label} を並べ替え`, `Move ${label}`));
      grip.setAttribute('aria-description', pick('上下の矢印キーで動かせます', 'Use the up and down arrow keys'));
      grip.addEventListener('keydown', event => {
        const other = event.key === 'ArrowUp' ? row.previousElementSibling : event.key === 'ArrowDown' ? row.nextElementSibling : null;
        if (!other || dragging) return;
        event.preventDefault();
        const next = row.nextElementSibling;
        if (event.key === 'ArrowUp') other.before(row); else other.after(row);
        if (!save()) list.insertBefore(row, next);
        grip.focus();
      });
      grip.addEventListener('pointerdown', event => {
        if (event.button || dragging) return;
        event.preventDefault();
        try { grip.setPointerCapture(event.pointerId); }
        catch {
          recordFallback('ui:index-view:set-pointer-capture-failed', { isWasmTrap: false });
          return;
        }
        dragging = true;
        row.classList.add('is-moving');
        const next = row.nextElementSibling;
        const move = (at) => {
          if (at.pointerId !== event.pointerId) return;
          for (const other of rows()) {
            if (other === row) continue;
            const box = other.getBoundingClientRect();
            if (at.clientY < box.top || at.clientY > box.bottom) continue;
            // Only when the pointer is past the middle: the rows must not flicker.
            // REG-INDEX-VIEW (tests/ui/index-table.browser.mjs): the other rows
            // walk past the grabbed one. Moving the grabbed one takes it out of
            // the document for a moment, which ends its pointer capture.
            const down = row.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING;
            if (down && at.clientY > box.top + box.height / 2) while (other.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_PRECEDING) row.before(/** @type {Node} */ (row.nextElementSibling));
            else if (!down && at.clientY < box.top + box.height / 2) while (other.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) row.after(/** @type {Node} */ (row.previousElementSibling));
          }
        };
        const end = (at) => {
          if (at.pointerId !== event.pointerId) return;
          dragging = false;
          row.classList.remove('is-moving');
          grip.removeEventListener('pointermove', move);
          grip.removeEventListener('pointerup', end);
          grip.removeEventListener('pointercancel', end);
          grip.removeEventListener('lostpointercapture', end);
          if (row.nextElementSibling !== next && (at.type !== 'pointerup' || !save())) {
            list.insertBefore(row, next);
          }
        };
        grip.addEventListener('pointermove', move);
        grip.addEventListener('pointerup', end);
        grip.addEventListener('pointercancel', end);
        grip.addEventListener('lostpointercapture', end);
      });
      row.append(grip, switchRow(label, !hidden.includes(id), () => !dragging && save()));
      list.append(row);
    }
    return list;
  };

  const render = () => {
    const view = readIndexView();
    const functions = scope === 'functions';
    const body = h('div', 'ui-view-body');
    body.append(rowGroup('', [
      densityRow(),
      options.setSort && controlRow(pick('並び順', 'Order'), selectControl(pick('並び順', 'Order'), SORTS(), options.sort?.() || 'address', value => options.setSort?.(value))),
      options.setLibrary && switchRow(pick('ライブラリの関数を隠す', 'Hide library functions'), options.library?.(), on => options.setLibrary?.(on)),
    ]));
    const columns = rowGroup(pick('列', 'Columns'), [
      options.chooseScope && controlRow(pick('一覧', 'List'), selectControl(pick('一覧', 'List'),
        EXPLORER_SCOPES.map(item => /** @type {[string, string]} */ ([item.id, pick(item.label, item.labelEn)])), scope, value => { scope = value; render(); })),
      columnRows(),
    ], { note: pick('幅が足りない列は自動で隠れます。', 'Columns that do not fit are left out.') });
    body.append(columns);
    if (functions) {
      body.append(rowGroup(pick('名前の横', 'Beside the name'), [
        switchRow(pick('推定名', 'Inferred name'), view.inferred, on => keep(() => saveIndexView({ inferred: on }))),
        switchRow(pick('メモ', 'Notes'), view.memo, on => keep(() => saveIndexView({ memo: on }))),
      ]), rowGroup(pick('索引を開いたとき', 'When the index opens'), [
        controlRow(pick('表示', 'Show'), selectControl(pick('開いたときに表示する関数', 'Functions to show first'), [
          ['last', pick('前回のまま', 'As last time')], ['all', pick('すべて', 'All')], ['saved', pick('保存済み', 'Saved')], ['edited', pick('編集済み', 'Edited')],
        ], view.openFilter, value => { keep(() => saveIndexView({ openFilter: value })); })),
        controlRow(pick('並び順', 'Order'), selectControl(pick('開いたときの並び順', 'First order'), [
          ['last', pick('前回のまま', 'As last time')], ...SORTS(),
        ], view.openSort, value => { keep(() => saveIndexView({ openSort: value })); })),
      ]));
    }
    const reset = uiButton(pick('既定に戻す', 'Restore defaults'), {
      cls: 'ui-link-action ui-view-reset',
      onClick: () => { if (keep(() => resetIndexView())) { render(); status.textContent = pick('既定に戻しました。', 'Defaults restored.'); } },
    });
    body.append(status, reset);
    const top = root.scrollTop;
    root.replaceChildren(body);
    root.scrollTop = top;
  };
  render();
  try { parseIndexView(globalThis.localStorage?.getItem(INDEX_VIEW_KEY) ?? null); } catch { keep(() => { throw new Error('invalid'); }); }

  const layer = typeof root.showPopover === 'function';
  if (layer) root.setAttribute('popover', 'auto');
  (anchor.closest('.app') || document.body).append(root);
  const place = () => {
    const at = anchor.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    if (innerWidth < 744) { root.style.left = ''; root.style.top = ''; return; } // css: along the lower edge
    const below = at.bottom + 4;
    root.style.left = `${Math.round(Math.max(12, Math.min(at.right - box.width, innerWidth - box.width - 12)))}px`;
    root.style.top = `${Math.round(Math.max(12, Math.min(below, innerHeight - box.height - 12)))}px`;
  };
  let outsideTimer = 0;
  const outside = (event) => {
    if (!root.contains(/** @type {Node} */ (event.target)) && !anchor.contains(/** @type {Node} */ (event.target))) close();
  };
  const close = () => {
    if (open?.root !== root) return;
    open = null;
    clearTimeout(outsideTimer);
    document.removeEventListener('pointerdown', outside);
    const focused = root.contains(document.activeElement);
    removeEventListener('resize', close);
    removeEventListener('hashchange', close);
    anchor.setAttribute('aria-expanded', 'false');
    if (layer && root.matches(':popover-open')) root.hidePopover();
    root.remove();
    if (focused && anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  open = { root, anchor, close };
  anchor.setAttribute('aria-expanded', 'true');
  if (layer) {
    root.showPopover();
    root.addEventListener('toggle', event => { if (/** @type {any} */ (event).newState === 'closed') close(); });
  } else {
    root.addEventListener('keydown', event => { if (event.key === 'Escape') close(); });
    // clock-ok: defer the outside listener until the opening pointer event has finished.
    outsideTimer = setTimeout(() => {
      if (open?.root === root) document.addEventListener('pointerdown', outside);
    });
  }
  addEventListener('resize', close);
  addEventListener('hashchange', close);
  place();
  root.focus({ preventScroll: true });
}
