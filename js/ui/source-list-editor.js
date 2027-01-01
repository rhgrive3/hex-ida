// @ts-check
/*
 * 「サイドバーを編集」. Loaded when it is opened. Every change is applied
 * at once, so the sidebar itself is the preview. Storage failures
 * are reported and the pending local preference remains for this visit.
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
 *   read: () => (import('./source-list-layout.js').SourceList & { unreadable?: boolean, pending?: boolean, conflicted?: boolean }),
 *   change: (next: object) => boolean | void,
 *   reset: () => boolean | void,
 *   onClose?: () => void,
 * }} options
 */
export function openSourceListEditor({ read, change, reset, onClose }) {
  const pendingDrags = new Set();
  const cancelDrags = () => { for (const cancel of pendingDrags) cancel(); };
  /** @type {{control: string, close: () => boolean} | null} */
  let reorderMenu = null;
  const closeReorderMenu = () => {
    const owned = reorderMenu;
    reorderMenu = null;
    return owned?.close() ? owned.control : null;
  };
  const releaseEditor = () => { closeReorderMenu(); cancelDrags(); };
  const sheet = new Sheet(pick('サイドバーを編集', 'Edit sidebar'), { size: 'inspector', dim: 'light', onClose: () => { releaseEditor(); onClose?.(); }, onPark: releaseEditor });
  sheet.root.classList.add('nt-side-editor');
  sheet.body.dataset.focus = 'start'; // nothing to type here: the dialog itself is focused
  const said = h('p', 'nt-edit-said');
  said.setAttribute('role', 'status');
  const failed = () => read().conflicted
    ? pick('別のウィンドウで設定が変わったため、競合した変更は保存していません。今回の表示にのみ適用しました。',
      'Another window changed these settings. Conflicting edits were not saved and apply for this visit only.')
    : pick('保存できませんでした。変更は今回の表示にのみ適用しました。', 'Could not save. Changes apply for this visit only.');
  const resetFailed = () => pick('既定に戻せませんでした。設定は変更していません。', 'Could not restore defaults. Settings have not changed.');
  // The pending-save status describes current unresolved work, unlike a
  // historical reset/reorder receipt. Retire it after a verified peer match.
  let pendingFeedback = false;
  const saveFeedback = (saved, success = '') => {
    pendingFeedback = saved === false;
    said.textContent = pendingFeedback ? failed() : success;
  };

  const groupTitle = (text) => h('h3', 'nt-edit-title', text);
  const switchRow = ({ ja, en, whereJa = '', whereEn = '', glyph = null, on, onChange, control }) => {
    const label = h('label', 'nt-edit-label');
    const box = h('input', 'nt-switch');
    box.type = 'checkbox';
    box.setAttribute('role', 'switch');
    box.checked = on;
    box.dataset.editorControl = control;
    box.addEventListener('change', () => {
      const saved = onChange(box.checked);
      refresh();
      saveFeedback(saved);
    });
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
      const saved = change({ [key]: next });
      refresh();
      const current = read()[key];
      const at = current.findIndex((item) => item.id === id) + 1;
      saveFeedback(saved, pick(`${nameOf(id)}：${current.length}件中 ${at}番目`, `${nameOf(id)}: ${at} of ${current.length}`));
      const handle = findControl(key + ':' + id + ':handle');
      handle?.focus({ preventScroll: true });
      handle?.closest('li')?.scrollIntoView({ block: 'nearest' });
    };
    /** @type {(() => void) | null} */
    let activeDrag = null; // A list can own only one reorder gesture.
    const handleFor = (id) => {
      const handle = h('button', 'nt-edit-handle');
      handle.type = 'button';
      handle.dataset.editorControl = key + ':' + id + ':handle';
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
        const close = menu([
          { label: pick('上へ', 'Move up'), disabled: at === 0, action: () => move(id, -1) },
          { label: pick('下へ', 'Move down'), disabled: at === last, action: () => move(id, 1) },
          { label: pick('いちばん上へ', 'Move to top'), disabled: at === 0, action: () => move(id, -at) },
        ], box.left, box.bottom, handle);
        reorderMenu = { control: key + ':' + id + ':handle', close };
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
        node.append(switchRow({ ...item, glyph: item.icon, on: isOn(id), onChange: (on) => setOn(id, on), control: key + ':' + id }), handleFor(id));
        return node;
      }));
    };
    draw();
    return [groupTitle(title), items];
  };

  const switched = (key, id, on) => change({ [key]: read()[key].map((item) => (item.id === id ? { id, on } : item)) });
  const stored = (key) => (id) => read()[key].find((item) => item.id === id)?.on === true;

  const findControl = key => /** @type {HTMLElement | undefined} */ ([...sheet.body.querySelectorAll('[data-editor-control]')].find(el => el.getAttribute('data-editor-control') === key));
  // REG-JAN01-R15/R16 (general-settings-reliability.browser): external
  // writes and a reset rebuild the editor from the actual current list.
  // Cancel a stale reorder gesture and restore the same control's focus,
  // rather than leaving a removed control (and focus on BODY).
  const refresh = () => {
    // REG-SIDEBAR-PEER-MENU-FOCUS (general-settings-reliability):
    // dismiss our reorder menu while its opener is still connected.
    // A peer storage refresh replaces that opener, so carry its identity
    // to the rebuilt handle. Never close a newer unrelated menu.
    const menuControl = closeReorderMenu();
    const active = document.activeElement;
    const focused = menuControl || (sheet.body.contains(active) ? active?.getAttribute('data-editor-control') : null);
    const scroll = sheet.body.scrollTop;
    cancelDrags();
    const list = read();
    // REG-JAN01-REV03: the warning and live status must agree after a
    // peer confirms or a user withdraws the pending value.
    if (pendingFeedback) {
      if (list.pending || list.unreadable) said.textContent = failed();
      else { pendingFeedback = false; said.textContent = ''; }
    }
    const map = h('ul', 'nt-edit-list');
    const mapRow = h('li');
    mapRow.append(switchRow({
      ja: 'ファイルの地図', en: 'File map', whereJa: 'コードの下に出る、いま読んでいる位置', whereEn: 'Below the code: where in the file you are',
      on: list.map, onChange: (on) => change({ map: on }), control: 'map',
    }));
    map.append(mapRow);
    const again = uiButton(pick('既定に戻す', 'Restore defaults'), { cls: 'ui-secondary-action nt-edit-reset', onClick: () => {
      const saved = reset();
      refresh();
      pendingFeedback = false;
      said.textContent = saved === false ? resetFailed() : pick('既定に戻しました', 'Defaults restored');
    } });
    again.dataset.editorControl = 'reset';
    sheet.body.replaceChildren(
      ...(list.unreadable ? [h('p', 'nt-edit-warning', pick('保存データを読み取れません。変更は今だけ有効です。「既定に戻す」で新しく保存できます。', 'The saved sidebar could not be read. Changes last until you leave; “Restore defaults” starts a new one.'))]
        : list.pending ? [h('p', 'nt-edit-warning', failed())] : []),
      ...group('places', PLACES, pick('行き先', 'Places'), stored('places'), (id, on) => switched('places', id, on)),
      ...group('sections', SECTIONS, pick('その下の一覧', 'Lists below'), stored('sections'), (id, on) => switched('sections', id, on)),
      groupTitle(pick('コード画面', 'Code')), map,
      again, said,
    );
    sheet.body.scrollTop = scroll;
    if (focused) findControl(focused)?.focus({ preventScroll: true });
  };
  refresh();
  return Object.assign(sheet, { refresh });
}
