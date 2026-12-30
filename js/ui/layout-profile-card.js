// @ts-check
import { pick } from '../i18n.js';
import { alertDialog, toast } from '../ui.js';
import { h, uiButton } from './primitives.js';
import { currentLayout, deleteLayout, readLayouts, saveLayout } from './layout-profiles.js';

export function layoutProfileCard(app, render, selectedName = '') {
  const root = h('details', 'ui-card ui-layout-profiles');
  const heading = h('summary', 'ui-card-title', pick('画面レイアウト', 'Screen layouts'));
  const body = h('div', 'ui-card-body');
  const hint = h('p', 'ui-hint', pick('関数一覧・横のアセンブリ・テーマ・文字サイズをこのブラウザに保存します。パネルは画面に収まるときに表示されます。',
    'Save the function list, side assembly, theme and text size in this browser. Panels appear where space allows.'));
  const name = h('input', 'ui-input');
  name.type = 'text';
  name.maxLength = 40;
  name.placeholder = pick('レイアウト名', 'Layout name');
  name.setAttribute('aria-label', name.placeholder);
  const select = h('select', 'ui-input');
  select.setAttribute('aria-label', pick('保存済みレイアウト', 'Saved layouts'));
  const message = (error) => {
    const errors = {
      name: pick('名前は1〜40文字で入力してください。', 'Enter a name of 1–40 characters.'),
      duplicate: pick('同じ名前があります。別の名前を使ってください。', 'That name already exists. Choose another name.'),
      limit: pick('12件まで保存できます。不要なものを削除してください。', '12 layouts are saved. Delete one to make room.'),
      stale: pick('選択したレイアウトは変更されました。選び直してください。', 'The selected layout changed. Select it again.'),
      invalid: pick('保存データを読み取れません。上書きはしていません。', 'Saved layouts could not be read. Nothing was overwritten.'),
    };
    return Object.hasOwn(errors, error?.message) ? errors[error.message] : pick('ブラウザの保存領域を利用できません。', 'Browser storage is unavailable.');
  };
  const status = h('p', 'ui-hint'); status.setAttribute('role', 'status');
  const button = (text, click) => uiButton(text, {cls: 'ui-secondary-action', onClick: () => {
    try { click(); } catch (e) { status.textContent = message(e); }
  }});
  let entries = [];
  const refresh = (wanted = '') => {
    entries = readLayouts(globalThis.localStorage);
    select.replaceChildren();
    for (const {name: title} of entries) {
      const option = h('option', '', title); option.value = title; select.append(option);
    }
    if (entries.some(v => v.name === wanted)) select.value = wanted;
    select.disabled = apply.disabled = remove.disabled = !entries.length;
  };
  const selected = () => entries.find(v => v.name === select.value);
  const save = button(pick('現在の設定を保存', 'Save current layout'), () => {
    const title = saveLayout(globalThis.localStorage, name.value, app.prefs);
    refresh(title); name.value = ''; status.textContent = pick('保存しました。', 'Layout saved.');
  });
  const apply = button(pick('適用', 'Apply'), () => {
    const {entry} = currentLayout(globalThis.localStorage, selected());
    if (!app.applyLayoutProfile(entry.layout)) throw new Error('storage');
    render(entry.name); toast(pick('レイアウトを適用しました。', 'Layout applied.'));
  });
  const remove = button(pick('削除', 'Delete'), () => {
    const entry = selected();
    if (!entry) return;
    alertDialog(pick('レイアウトを削除', 'Delete layout'), pick('削除するレイアウト：', 'Layout to delete: ') + entry.name, {
      onConfirm: () => {
        try { deleteLayout(globalThis.localStorage, entry); refresh(); status.textContent = pick('削除しました。', 'Layout deleted.'); }
        catch (e) { status.textContent = message(e); }
      },
    });
  });
  const group = (...nodes) => { const row = h('div', 'ui-actions'); row.append(...nodes); return row; };
  const panelToggle = (key, title) => {
    const label = h('label', 'ui-layout-check');
    const box = h('input'); box.type = 'checkbox'; box.checked = app.prefs[key] !== false;
    box.addEventListener('change', () => {
      if (!app.setLayoutPanel(key, box.checked)) {
        box.checked = app.prefs[key] !== false; status.textContent = message(null);
      }
    });
    label.append(box, document.createTextNode(title)); return label;
  };
  body.append(hint, group(panelToggle('functionList', pick('関数一覧', 'Function list')),
    panelToggle('sideAssembly', pick('横のアセンブリ', 'Side assembly'))), group(name, save), group(select, apply, remove), status);
  root.append(heading, body);
  const load = () => {
    try { refresh(selectedName); } catch (e) { select.disabled = apply.disabled = remove.disabled = true; status.textContent = message(e); }
  };
  root.addEventListener('toggle', () => { if (root.open) load(); });
  if (selectedName) { root.open = true; load(); }
  return root;
}
