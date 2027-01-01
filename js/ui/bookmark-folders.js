// @ts-check
import { el, button, menu, Sheet, toast, alertDialog } from '../ui.js';
import { pick } from '../i18n.js';
import { toBigIntAddress } from '../core/address.js';
import { icon } from './icons.js';
import { folderName, MAX_FOLDER_UNITS } from '../cache/bookmark-folders.js';

function option(label, value) {
  const node = el('option', '', label);
  node.value = value;
  return node;
}

const foldersOf = rows => [...new Set(rows.map(row => row.folder).filter(Boolean))].sort();

/**
 * Which folder of bookmarks is listed, and one menu for the folders. The source
 * of truth is the bookmarks (at most 500), not a second folder database: a
 * folder exists while a bookmark is in it.
 */
export function createBookmarkFoldersBar(app, changed) {
  const root = el('div', 'ui-bookmark-folders');
  const select = el('select', 'ui-folder-select');
  select.setAttribute('aria-label', pick('フォルダで絞り込み', 'Filter by folder'));
  const matches = item => !select.value || (item.folder || '') === select.value.slice(1);
  const store = app.bookmarks;
  const currentFile = () => app.store?.get?.('fileInfo');
  const current = () => select.value.slice(1);

  /** A dialog of an earlier file must never change the bookmarks of this one. */
  const sameFile = () => {
    const file = currentFile(), gen = app.backend?.gen;
    return () => app.bookmarks === store && file === currentFile() && gen === app.backend?.gen;
  };
  const restoring = () => pick('ブックマークの復元が完了するまでお待ちください。','Wait until bookmark restoration finishes.');
  const stale = () => pick('ファイルが変わりました。開き直してください。', 'The file changed. Reopen this dialog.');
  const badName = () => pick(`見える文字を含む ${MAX_FOLDER_UNITS} 文字以内の名前にしてください。`, `Use a visible name of up to ${MAX_FOLDER_UNITS} characters.`);
  const finish = (folder) => {
    refresh(store.list());
    // Subscribers of the store may already have refreshed the bar.
    if (folder != null) { select.value = folder ? ':' + folder : ''; changed(); }
  };

  const nameField = (value = '') => {
    const input = el('input', 'ui-input');
    input.type = 'text';
    input.value = value;
    input.maxLength = MAX_FOLDER_UNITS;
    input.placeholder = pick('フォルダ名', 'Folder name');
    input.setAttribute('aria-label', input.placeholder);
    return input;
  };
  /** A sheet with a message line and one action; `run` returns words to stay open. */
  const dialog = (title, action, run) => {
    const isCurrent = sameFile();
    const sheet = new Sheet(title);
    sheet.body.classList.add('ui-folder-sheet');
    const message = el('p', 'hint warn ui-folder-message');
    message.setAttribute('role', 'alert');
    const apply = button(action, 'btn-primary', () => {
      const problem = !isCurrent() ? stale() : app.canEditBookmarks?.()===false ? restoring() : run();
      message.textContent = problem || '';
      if (!problem) sheet.close();
    });
    const close = () => sheet.body.append(message, apply);
    const submitOn = input => input.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); apply.click(); }
    });
    return { sheet, apply, close, submitOn };
  };

  const rename = () => {
    const folder = current();
    const input = nameField(folder);
    const { sheet, close, submitOn } = dialog(pick('フォルダ名を変更', 'Rename folder'), pick('変更', 'Rename'), () => {
      const target = folderName(input.value);
      if (!target) return badName();
      if (target === folder) return '';
      if (!(store.renameFolder(folder, target) > 0)) return pick('同じ名前のフォルダがあります。', 'A folder with that name exists.');
      finish(target);
      return '';
    });
    submitOn(input);
    sheet.body.append(input);
    close();
    setTimeout(() => input.select(), 50);
  };

  /** @param {boolean} fresh ask for the name of a new folder instead of a choice */
  const move = (fresh) => {
    const rows = store.list();
    const listed = rows.filter(matches);
    const names = foldersOf(rows).filter(name => name !== current());
    const chosen = new Set();
    const input = nameField();
    const target = el('select', 'ui-input');
    target.setAttribute('aria-label', pick('移動先', 'Destination'));
    for (const name of names) target.append(option(name, ':' + name));
    // REG-UNFILE-FROM-ALL: "all folders" has no name either. Only the list of
    // the unfiled ones has nothing to gain from this choice.
    if (select.value !== ':' || !names.length) target.append(option(pick('未分類', 'Unfiled'), ':'));
    const { sheet, apply, close, submitOn } = dialog(
      fresh ? pick('新しいフォルダ', 'New folder') : pick('フォルダへ移動', 'Move to folder'), '', () => {
        const folder = fresh ? folderName(input.value) : target.value.slice(1);
        if (folder === null || (fresh && !folder)) return badName();
        if (!chosen.size) return pick('ブックマークを選んでください。', 'Choose at least one bookmark.');
        if (!store.moveAllToFolder([...chosen], folder)) return pick('ブックマークが変わりました。開き直してください。', 'The bookmarks changed. Reopen this dialog.');
        finish(folder || null);
        toast(folder ? pick(`「${folder}」に入れました。`, `Moved to “${folder}”.`) : pick('未分類に戻しました。', 'Moved to Unfiled.'));
        return '';
      });
    const label = () => {
      apply.textContent = chosen.size
        ? (fresh ? pick(`${chosen.size} 件を入れて作成`, `Create with ${chosen.size}`) : pick(`${chosen.size} 件を移動`, `Move ${chosen.size}`))
        : (fresh ? pick('作成', 'Create') : pick('移動', 'Move'));
      apply.disabled = !chosen.size;
    };
    submitOn(input);
    const list = el('div', 'ui-folder-members');
    list.setAttribute('role', 'group');
    list.setAttribute('aria-label', pick('入れるブックマーク', 'Bookmarks to move'));
    for (const row of listed) {
      // REG-SOURCE-LIST-MALFORMED-ROWS (#10280): omit a malformed member rather than abort the sheet.
      const parsed = toBigIntAddress(row?.addr);
      if (parsed == null) continue;
      const member = el('label', 'ui-folder-member');
      const box = el('input');
      box.type = 'checkbox';
      const key = String(parsed);
      box.addEventListener('change', () => { if (box.checked) chosen.add(key); else chosen.delete(key); label(); });
      const address = '0x' + parsed.toString(16).toUpperCase();
      member.append(box, el('span', 'ui-folder-member-name', row.name || address), el('span', 'ui-folder-member-addr', address));
      list.append(member);
    }
    label();
    sheet.body.append(fresh ? input : target, el('h4', 'ui-folder-heading', pick('入れるブックマーク', 'Bookmarks to move')), list);
    close();
    if (fresh) setTimeout(() => input.focus(), 50);
  };

  const dissolve = () => {
    const folder = current();
    const isCurrent = sameFile();
    const count = store.list().filter(matches).length;
    alertDialog(pick(`「${folder}」を削除`, `Delete “${folder}”`),
      pick(`中の ${count} 件は未分類に戻ります。ブックマークとメモは消えません。`, `Its ${count} bookmarks become unfiled. The bookmarks and notes stay.`), {
        confirmLabel: pick('フォルダを削除', 'Delete folder'),
        onConfirm: () => {
          if (!isCurrent()) { toast(stale()); return; }
          if(app.canEditBookmarks?.()===false){toast(restoring());return;}
          if (store.renameFolder(folder, '') > 0) finish('');
        },
      });
  };

  const organise = button('', 'ui-secondary-action ui-folder-menu', () => {
    const box = organise.getBoundingClientRect();
    const named = !!current(), any = store.list().some(matches);
    menu([
      { label: pick('新しいフォルダ…', 'New folder…'), icon: icon('folder', { size: 18 }), disabled: !any, action: () => move(true) },
      { label: pick('フォルダへ移動…', 'Move to folder…'), icon: icon('forward', { size: 18 }), disabled: !any || !(named || foldersOf(store.list()).length), action: () => move(false) },
      ...(named ? ['-',
        { label: pick('名前を変更…', 'Rename…'), icon: icon('type', { size: 18 }), action: rename },
        { label: pick('フォルダを削除…', 'Delete folder…'), icon: icon('trash', { size: 18 }), action: dissolve }] : []),
    ], box.left + box.width / 2, box.bottom - 4, organise);
  });
  organise.append(icon('more', { size: 18 }) || '…');
  organise.setAttribute('aria-label', pick('フォルダの整理', 'Organise folders'));
  organise.setAttribute('aria-haspopup', 'menu');
  organise.title = pick('フォルダの整理', 'Organise folders');
  root.append(select, organise);
  select.addEventListener('change', changed);
  let previous;
  const refresh = rows => {
    const names = foldersOf(rows);
    const key = JSON.stringify(names);
    if (key !== previous) {
      previous = key;
      const old = select.value;
      select.replaceChildren(option(pick('すべてのフォルダ', 'All folders'), ''),
        ...(names.length ? [option(pick('未分類', 'Unfiled'), ':')] : []), ...names.map(name => option(name, ':' + name)));
      if ((old === ':' && names.length) || (old && names.includes(old.slice(1)))) select.value = old;
    }
    // One folder of everything is not a choice.
    select.hidden = !names.length;
    organise.hidden = !rows.length;
  };
  return { root, matches, refresh, filtered: () => select.value !== '' };
}
