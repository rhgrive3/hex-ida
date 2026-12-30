// @ts-check
import { el, button, Sheet, toast } from '../ui.js';
import { pick } from '../i18n.js';
import { folderName, MAX_FOLDER_UNITS } from '../cache/bookmark-folders.js';

function option(label, value) {
  const node = el('option', '', label);
  node.value = value;
  return node;
}
function labeled(name, input) {
  const label = el('label', 'field', name);
  label.append(input);
  return label;
}

// Source of truth is the user's (at most 500) bookmarks, not a second folder DB.
export function createBookmarkFoldersBar(app, changed) {
  const root = el('div', 'ui-bookmark-folders');
  const select = el('select', 'ui-explorer-sort');
  select.setAttribute('aria-label', pick('フォルダで絞り込み', 'Filter by folder'));
  const matches = item => !select.value || (item.folder || '') === select.value.slice(1);
  const store = app.bookmarks;
  const currentFile = () => app.store?.get?.('fileInfo');
  const menu = action => {
    const file = currentFile(), gen = app.backend?.gen;
    const folder = select.value.slice(1);
    const rename = action === 'rename', dissolve = action === 'dissolve';
    const title = rename ? pick('フォルダ名を変更', 'Rename folder')
      : dissolve ? pick('フォルダを削除', 'Remove folder') : pick('ブックマークを移動', 'Move bookmark');
    const sheet = new Sheet(title);
    const rows = store.list();
    const item = el('select');
    const dest = el('input');
    const message = el('div', 'hint warn');
    message.setAttribute('role', 'alert');
    const existing = [...new Set(rows.map(row => row.folder).filter(Boolean))].sort();
    if (!rename && !dissolve) {
      for (const row of rows.filter(matches)) {
        const address = '0x' + BigInt(row.addr).toString(16);
        item.append(option([row.name, address].filter(Boolean).join(' · '), String(row.addr)));
      }
      sheet.body.append(labeled(pick('ブックマーク', 'Bookmark'), item));
    }
    if (dissolve) {
      sheet.body.append(el('p', '', pick(
        '「' + folder + '」を削除して、中のブックマークをすべて未分類に移します。メモは残ります。',
        'Remove “' + folder + '” and move its bookmarks to Unfiled? Their notes are kept.')));
    } else {
      const existingSelect = el('select');
      existingSelect.append(option(pick('既存のフォルダを選ぶ…', 'Choose an existing folder…'), ''));
      for (const name of existing) existingSelect.append(option(name, name));
      existingSelect.addEventListener('change', () => { dest.value = existingSelect.value; });
      dest.value = rename ? folder : '';
      if (!rename && existing.length) sheet.body.append(labeled(pick('既存の移動先', 'Existing destination'), existingSelect));
      sheet.body.append(labeled(rename ? pick('新しい名前', 'New name')
        : pick('移動先（新規作成可、空欄は未分類）', 'Destination (new name allowed; blank for Unfiled)'), dest));
      sheet.body.append(el('p', 'hint', pick('空になったフォルダは一覧から消えます。', 'Empty folders disappear from the list.')));
    }
    const apply = button(title, 'chip', () => {
      // A stale sheet must never move marks in a newly opened file.
      if (app.bookmarks !== store || file !== currentFile() || gen !== app.backend?.gen) {
        message.textContent = pick('ファイルが変わりました。開き直してください。', 'The file changed. Reopen this dialog.');
        return;
      }
      const target = dissolve ? '' : folderName(dest.value);
      if (target === null || (rename && !target)) {
        message.textContent = pick('空白や不可視文字だけの名前・制御文字を避け、' + MAX_FOLDER_UNITS + ' UTF-16単位以内の名前を入力してください。',
          'Use a visible name of up to ' + MAX_FOLDER_UNITS + ' UTF-16 units without control characters.');
        return;
      }
      const ok = rename || dissolve ? store.renameFolder(folder, target) > 0
        : item.value !== '' && store.moveToFolder(item.value, target);
      if (!ok) {
        message.textContent = pick('変更できません。同名フォルダや対象の変更を確認してください。', 'No change: check for an existing name or a changed bookmark.');
        return;
      }
      refresh(store.list());
      // Synchronous store subscribers may already have refreshed the bar.
      if (rename || dissolve) { select.value = target ? ':' + target : ':'; changed(); }
      sheet.close();
      toast(pick('フォルダを更新しました。', 'Bookmark folders updated.'));
    });
    sheet.body.append(message, apply);
  };
  const move = button(pick('ブックマークを移動', 'Move bookmark'), 'ui-secondary-action', () => menu('move'));
  const rename = button(pick('フォルダ名を変更', 'Rename folder'), 'ui-secondary-action', () => menu('rename'));
  const dissolve = button(pick('フォルダを削除', 'Remove folder'), 'ui-secondary-action', () => menu('dissolve'));
  root.append(select, move, rename, dissolve);
  select.addEventListener('change', changed);
  let previous;
  const refresh = rows => {
    const names = [...new Set(rows.map(row => row.folder).filter(Boolean))].sort();
    const key = JSON.stringify(names);
    if (key !== previous) {
      previous = key;
      const old = select.value;
      select.replaceChildren(option(pick('すべてのフォルダ', 'All folders'), ''),
        option(pick('未分類', 'Unfiled'), ':'), ...names.map(name => option(name, ':' + name)));
      if (old === ':' || (old && names.includes(old.slice(1)))) select.value = old;
    }
    move.disabled = !rows.some(matches);
    rename.hidden = dissolve.hidden = !select.value.slice(1);
  };
  return { root, matches, refresh };
}
