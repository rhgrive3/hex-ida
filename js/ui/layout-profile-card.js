// @ts-check
import { pick } from '../i18n.js';
import { alertDialog, toast } from '../ui.js';
import { h, uiButton } from './primitives.js';
import { icon } from './icons.js';
import { rowGroup, rowWords, switchRow, actionRow } from './setting-rows.js';
import { currentLayout, deleteLayout, readLayouts, saveLayout, LAYOUT_LIMIT } from './layout-profiles.js';

function message(error) {
  const errors = {
    name: pick('名前は1〜40文字で入力してください。', 'Enter a name of 1–40 characters.'),
    duplicate: pick('同じ名前があります。別の名前を使ってください。', 'That name already exists. Choose another name.'),
    limit: pick(`${LAYOUT_LIMIT}件まで保存できます。不要なものを削除してください。`, `${LAYOUT_LIMIT} layouts are saved. Delete one to make room.`),
    stale: pick('選択したレイアウトは変更されました。選び直してください。', 'The selected layout changed. Select it again.'),
    invalid: pick('保存データを読み取れません。上書きはしていません。', 'Saved layouts could not be read. Nothing was overwritten.'),
  };
  return Object.hasOwn(errors, error?.message) ? errors[error.message] : pick('ブラウザの保存領域を利用できません。', 'Browser storage is unavailable.');
}

/** What a saved layout holds, in the words of the settings above it. */
function summary({ theme, textSize, functionList, sideAssembly }) {
  const themes = { system: pick('自動', 'Auto'), light: pick('ライト', 'Light'), dark: pick('ダーク', 'Dark') };
  return [themes[theme], textSize.toUpperCase(), functionList && pick('関数一覧', 'Function list'), sideAssembly && pick('横のアセンブリ', 'Side assembly')]
    .filter(Boolean).join(pick('、', ', '));
}

/**
 * The panels of the code screen, and named sets of display settings.
 * @param {any} app
 * @param {(chosen?: string) => void} render draws Settings again
 * @param {string} chosen the layout that was just applied
 */
export function layoutProfileGroups(app, render, chosen = '') {
  const panels = h('p', 'ui-rows-note');
  panels.setAttribute('role', 'status');
  const panelRow = (key, title) => switchRow(title, app.prefs[key] !== false, on => {
    if (app.setLayoutPanel(key, on)) { panels.textContent = ''; return true; }
    panels.textContent = message(null);
    return false;
  });
  const layout = rowGroup(pick('レイアウト', 'Layout'), [
    panelRow('functionList', pick('関数一覧', 'Function list')),
    panelRow('sideAssembly', pick('横のアセンブリ', 'Side assembly')),
    actionRow(pick('サイドバーを編集', 'Edit the sidebar'), () => document.dispatchEvent(new CustomEvent('hex:edit-sidebar')), { opens: true, cls: 'ui-edit-sidebar' }),
  ], { note: pick('パネルは画面に収まるときだけ出ます。', 'Panels appear where there is room.') });
  layout.append(panels);

  const status = h('p', 'ui-rows-note'); status.setAttribute('role', 'status');
  const scopeText = scope => scope === 'temporary'
    ? pick('テーマ、文字サイズ、パネルはこのフレーム内だけに保持されます。', 'Keeps the theme, text size and panels in this frame only.')
    : scope === 'persistent'
      ? pick('テーマ、文字サイズ、パネルをこのブラウザに保存します。', 'Keeps the theme, text size and panels in this browser.')
      : pick('ブラウザの保存領域をまだ確認できていません。', 'Browser storage availability has not been confirmed.');
  const storageScope = storage => typeof globalThis.Storage !== 'function' ? 'unknown'
    : storage instanceof globalThis.Storage ? 'persistent' : 'temporary';
  const scopeNote = h('p', 'ui-rows-note', scopeText('unknown'));
  const attempt = (action) => () => {
    try { action(); }
    catch (error) {
      // REG-JAN01-R45 (general-settings-reliability.browser): rejecting a
      // stale preset is correct, but the user must be able to reselect its
      // current value here. Do not execute the rejected action.
      if (error?.message === 'stale') {
        try { refresh(); } catch (readError) { status.textContent = message(readError); return; }
      }
      status.textContent = message(error);
    }
  };
  const saved = h('div', 'ui-layout-rows');
  const refresh = (wanted = '', storage = globalThis.localStorage) => {
    const entries = readLayouts(storage);
    // REG-JAN01-R12-SCOPE-FAULT: describe the storage object actually read
    // successfully. A transient denial must not imply a durable destination.
    scopeNote.textContent = scopeText(storageScope(storage));
    const active = document.activeElement;
    const activeRow = active?.closest('.ui-layout-row');
    const focusedIndex = [...saved.children].indexOf(activeRow);
    const focusedName = activeRow?.getAttribute('data-layout-name');
    const focusedDelete = active?.classList.contains('ui-row-remove');
    saved.replaceChildren(...entries.map(entry => {
      const row = h('div', 'ui-row ui-layout-row');
      row.dataset.layoutName = entry.name;
      if (entry.name === wanted) row.classList.add('is-chosen');
      const apply = uiButton(pick('適用', 'Apply'), {
        cls: 'ui-secondary-action', ariaLabel: pick(`「${entry.name}」を適用`, `Apply “${entry.name}”`),
        onClick: attempt(() => {
          const { entry: current } = currentLayout(globalThis.localStorage, entry);
          if (!app.applyLayoutProfile(current.layout)) throw new Error('storage');
          render(current.name); toast(pick('レイアウトを適用しました。', 'Layout applied.'));
        }),
      });
      const remove = uiButton('', {
        cls: 'ui-row-remove', ariaLabel: pick(`「${entry.name}」を削除`, `Delete “${entry.name}”`),
        onClick: () => alertDialog(pick('レイアウトを削除', 'Delete layout'), pick('削除するレイアウト：', 'Layout to delete: ') + entry.name, {
          confirmLabel: pick('削除', 'Delete'),
          onConfirm: attempt(() => { deleteLayout(globalThis.localStorage, entry); refresh(); status.textContent = pick('削除しました。', 'Layout deleted.'); }),
        }),
      });
      remove.append(icon('trash', { size: 18 }) || '×');
      row.append(rowWords(entry.name, summary(entry.layout)), apply, remove);
      return row;
    }));
    saved.hidden = !entries.length;
    // REG-JAN01-R28 (general-settings-reliability.browser): the confirmed
    // deletion removes the opener. Keep the next useful control focused,
    // not BODY; preserve the matching row on a refresh/stale rejection.
    if (focusedIndex >= 0) {
      const same = [...saved.children].find(row => row.getAttribute('data-layout-name') === focusedName);
      const next = same || saved.children[Math.min(focusedIndex, entries.length - 1)];
      /** @type {HTMLElement | null} */ (next?.querySelector(same && focusedDelete ? '.ui-row-remove' : 'button') || name)?.focus({ preventScroll: true });
    }
  };
  const name = h('input', 'ui-layout-name');
  name.type = 'text';
  name.maxLength = 40;
  name.placeholder = pick('今の表示に名前を付けて保存', 'Name the current settings');
  name.setAttribute('aria-label', pick('レイアウト名', 'Layout name'));
  // REG-JAN01-R12 (general-settings-reliability.browser): the isolated
  // embedded frame may expose only in-memory Storage-like methods. Keep
  // that isolation; report the lifetime of the same object used to save.
  const save = uiButton(pick('保存', 'Save'), { cls: 'ui-secondary-action', ariaLabel: pick('現在の設定を保存', 'Save current layout'), onClick: attempt(() => {
    const storage = globalThis.localStorage;
    const scope = storageScope(storage);
    const title = saveLayout(storage, name.value, app.prefs);
    refresh(title, storage); name.value = ''; status.textContent = scope === 'temporary'
      ? pick('このフレーム内だけに保存しました。閉じると失われます。', 'Layout saved in this frame only. Closing it will discard the layout.')
      : scope === 'persistent'
        ? pick('保存しました。', 'Layout saved.')
        : pick('この表示に保存しましたが、保存期間は確認できていません。', 'Layout saved, but its storage lifetime could not be confirmed.');
  }) });
  name.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); save.click(); }
  });
  const form = h('div', 'ui-row ui-layout-form');
  form.append(name, save);
  const profiles = rowGroup(pick('保存したレイアウト', 'Saved layouts'), [saved, form],
    { cls: 'ui-layout-profiles' });
  profiles.append(scopeNote, status);
  attempt(() => refresh(chosen))();
  return [layout, profiles];
}
