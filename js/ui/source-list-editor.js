// @ts-check
/*
 * 「サイドバーを編集」. Loaded when it is opened. Every change is applied and
 * saved at once, so the sidebar itself is the preview; there is nothing to
 * confirm and nothing to lose by closing.
 */
import { pick } from '../i18n.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { Sheet, menu } from '../ui.js';
import { h, uiButton } from './primitives.js';
import { icon } from './icons.js';
import { PLACES, SECTIONS, moveItem } from './source-list-layout.js';

/** A movement up to this many px is still a tap on the handle. */
const SLOP = 5;

/**
 * @param {{
 *   read: () => (import('./source-list-layout.js').SourceList & { unreadable: boolean }),
 *   change: (next: object) => void,
 *   reset: () => void,
 * }} options
 */
export function openSourceListEditor({ read, change, reset }) {
  const pendingDrags = new Set();
  const cancelDrags = () => { for (const cancel of pendingDrags) cancel(); };
  const sheet = new Sheet(pick('サイドバーを編集', 'Edit sidebar'), { size: 'inspector', dim: 'light', onClose: cancelDrags, onPark: cancelDrags });
  sheet.root.classList.add('nt-side-editor');
  sheet.body.dataset.focus = 'start'; // nothing to type here: the dialog itself is focused
  const said = h('p', 'nt-edit-said');
  said.setAttribute('role', 'status');

  const groupTitle = (text) => h('h3', 'nt-edit-title', text);
  const switchRow = ({ ja, en, whereJa = '', whereEn = '', glyph = null, on, onChange }) => {
    const label = h('label', 'nt-edit-label');
    const box = h('input', 'nt-switch');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = on;
    box.addEventListener('change', () => onChange(box.checked));
    const words = h('span', 'nt-edit-words');
    words.append(h('span', null, pick(ja, en)));
    if (whereJa) words.append(h('small', null, pick(whereJa, whereEn)));
    if (glyph) label.append(icon(glyph, { size: 20 }) || '');
    label.append(words, box);
    return label;
  };

  /** One reorderable list. `key` is the field of the stored layout. */
  const group = (key, catalog, title, isOn, setOn) => {
    const items = h('ul', 'nt-edit-list');
    items.setAttribute('aria-label', title);
    const nameOf = (id) => { const item = catalog.find((entry) => entry.id === id); return item ? pick(item.ja, item.en) : id; };
    const move = (id, by) => {
      const next = moveItem(read()[key], id, by);
      if (next === read()[key]) return;
      change({ [key]: next });
      draw();
      const at = next.findIndex((item) => item.id === id) + 1;
      said.textContent = pick(`${nameOf(id)}：${next.length}件中 ${at}番目`, `${nameOf(id)}: ${at} of ${next.length}`);
      /** @type {HTMLElement | null} */ (items.querySelector(`[data-id="${id}"] .nt-edit-handle`))?.focus({ preventScroll: true });
      items.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
    };
    /** @type {(() => void) | null} */
    let activeDrag = null; // A list can own only one reorder gesture.
    const handleFor = (id) => {
      const handle = h('button', 'nt-edit-handle');
      handle.type = 'button';
      handle.append(h('span'), h('span'), h('span'));
      handle.setAttribute('aria-label', pick(`${nameOf(id)}を並べ替え`, `Reorder ${nameOf(id)}`));
      handle.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown');
      handle.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
        event.preventDefault();
        event.stopPropagation();
        move(id, event.key === 'ArrowUp' ? -1 : 1);
      });
      let dragged = false;
      handle.addEventListener('click', () => {
        if (dragged) { dragged = false; return; }
        const at = read()[key].findIndex((item) => item.id === id);
        const last = read()[key].length - 1;
        const box = handle.getBoundingClientRect();
        menu([
          { label: pick('上へ', 'Move up'), disabled: at === 0, action: () => move(id, -1) },
          { label: pick('下へ', 'Move down'), disabled: at === last, action: () => move(id, 1) },
          { label: pick('いちばん上へ', 'Move to top'), disabled: at === 0, action: () => move(id, -at) },
        ], box.left, box.bottom);
      });
      handle.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || activeDrag) return;
        dragged = false;
        const rows = /** @type {HTMLElement[]} */ ([...items.children]);
        const from = rows.findIndex((row) => row.dataset.id === id);
        const own = rows[from];
        // REG-SOURCE-LIST-POINTER-LIFETIME (#10280): a hidden row has no drag geometry,
        // and synthetic/expired pointer IDs cannot be captured.
        const height = own?.offsetHeight || 0;
        if (!height) return;
        try { handle.setPointerCapture(event.pointerId); }
        catch {
          recordFallback('ui:source-list-editor:set-pointer-capture-failed', { isWasmTrap: false });
          return;
        }
        let to = from;
        const onMove = (next) => {
          if (next.pointerId !== event.pointerId) return;
          const by = next.clientY - event.clientY;
          if (!dragged) {
            if (Math.abs(by) < SLOP) return;
            dragged = true;
            items.classList.add('is-moving');
            own.classList.add('is-held');
          }
          const kept = Math.max(-from * height, Math.min((rows.length - 1 - from) * height, by));
          own.style.transform = `translateY(${kept}px)`;
          to = from + Math.round(kept / height);
          rows.forEach((row, index) => {
            if (row === own) return;
            const shift = index > from && index <= to ? -height : index < from && index >= to ? height : 0;
            row.style.transform = shift ? `translateY(${shift}px)` : '';
          });
        };
        const cleanup = () => {
          handle.removeEventListener('pointermove', onMove);
          handle.removeEventListener('pointerup', onEnd);
          handle.removeEventListener('pointercancel', onEnd);
          handle.removeEventListener('lostpointercapture', onEnd);
          pendingDrags.delete(cancel);
          activeDrag = null;
          try { if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId); } catch { recordFallback('ui:source-list-editor:release-pointer-capture-failed', { isWasmTrap: false }); }
          items.classList.remove('is-moving');
          own.classList.remove('is-held');
          for (const row of rows) row.style.transform = '';
        };
        const cancel = () => { cleanup(); dragged = false; };
        const onEnd = (end) => {
          if (end.pointerId !== event.pointerId) return;
          cleanup();
          if (dragged && end.type === 'pointerup' && to !== from) move(id, to - from);
          // The click after this belongs to the drag. A cancelled one sends none.
          if (end.type !== 'pointerup') dragged = false;
        };
        pendingDrags.add(cancel);
        activeDrag = cancel;
        handle.addEventListener('pointermove', onMove);
        handle.addEventListener('pointerup', onEnd);
        handle.addEventListener('pointercancel', onEnd);
        handle.addEventListener('lostpointercapture', onEnd);
      });
      return handle;
    };
    const draw = () => {
      activeDrag?.();
      items.replaceChildren(...read()[key].map(({ id }) => {
        const item = catalog.find((entry) => entry.id === id);
        const node = h('li');
        node.dataset.id = id;
        node.append(switchRow({ ...item, glyph: item.icon, on: isOn(id), onChange: (on) => setOn(id, on) }), handleFor(id));
        return node;
      }));
    };
    draw();
    return [groupTitle(title), items];
  };

  const switched = (key, id, on) => change({ [key]: read()[key].map((item) => (item.id === id ? { id, on } : item)) });
  const stored = (key) => (id) => read()[key].find((item) => item.id === id)?.on === true;

  const draw = (focusReset = false) => {
    cancelDrags();
    const list = read();
    const map = h('ul', 'nt-edit-list');
    const mapRow = h('li');
    mapRow.append(switchRow({
      ja: 'ファイルの地図', en: 'File map', whereJa: 'コードの下に出る、いま読んでいる位置', whereEn: 'Below the code: where in the file you are',
      on: list.map, onChange: (on) => change({ map: on }),
    }));
    map.append(mapRow);
    const again = uiButton(pick('既定に戻す', 'Restore defaults'), { cls: 'ui-secondary-action nt-edit-reset', onClick: () => {
      // REG-SOURCE-LIST-RESET (source-list.browser.mjs): Enter replaces the
      // focused button. Keep keyboard focus without taking it from a pointer user.
      const restoreFocus = again === document.activeElement;
      reset();
      draw(restoreFocus);
      said.textContent = pick('既定に戻しました', 'Defaults restored');
    } });
    sheet.body.replaceChildren(
      ...(list.unreadable ? [h('p', 'nt-edit-warning', pick('保存データを読み取れません。変更は今だけ有効です。「既定に戻す」で新しく保存できます。', 'The saved sidebar could not be read. Changes last until you leave; “Restore defaults” starts a new one.'))] : []),
      ...group('places', PLACES, pick('行き先', 'Places'), stored('places'), (id, on) => switched('places', id, on)),
      ...group('sections', SECTIONS, pick('その下の一覧', 'Lists below'), stored('sections'), (id, on) => switched('sections', id, on)),
      groupTitle(pick('コード画面', 'Code')), map,
      again, said,
    );
    if (focusReset) again.focus({ preventScroll: true });
  };
  draw();
  return sheet;
}
