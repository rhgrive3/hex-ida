// @ts-check
/* One on-demand view of already published diagnostics. No log, polling, or analysis. */
import { fileIntegrityDiagnostics } from '../state.js';
import { pick, plainWarningText, t } from '../i18n.js';
import { Sheet, button, el } from '../ui.js';

const PAGE = 32;
const LABELS = {
  file: ['ファイルの読み込み', 'File loading'],
  save: ['変更の保存', 'Saving changes'],
  restore: ['作業の復元（直近の報告）', 'Workspace restore (last report)'],
  view: ['現在の画面の表示', 'Current view'],
  engine: ['実行環境', 'Runtime'],
};

function one(message, original) {
  if (message === undefined) return null;
  if (message == null || message === '') return [];
  const value = typeof message === 'string' ? message : message.message || message.code;
  return value ? [{ message: String(value), original }] : null;
}

export function diagnosticGroups(app, routeHost) {
  const read = key => app.store?.get?.(key);
  const file = read('fileInfo');
  const { warnings, truncated, reported } = fileIntegrityDiagnostics(
    !read('fileLoading') && file, !read('fileLoading') && file?.slices?.[read('sliceIndex')]);
  const engine = read('engineDegraded');
  const save = read('saveError');
  // REG-APP-DIAGNOSTICS (ux-persistence-recovery-interop): undefined means
  // the source has not published; null is an explicit clear, not a failure.
  const rawSave = save && save === app._lastSaveErrorMessage ? app._lastSaveError : null;
  const alerts = routeHost?.isConnected && !routeHost.hidden
    ? Array.from(routeHost.querySelectorAll('.ui-error-state')).filter(row => !row.closest('[hidden]')) : null;
  const group = (key, list, item = value => value) => ({
    key, count: list == null ? null : list.length,
    row: i => item(list[i]),
  });
  return [
    group('file', reported ? (truncated ? [null, ...warnings] : warnings) : null,
      raw => raw === null ? { message: t('err.truncatedBannerDetail') } : { message: plainWarningText(raw), original: raw }),
    group('save', one(save, typeof rawSave === 'string' ? rawSave : rawSave?.message || rawSave?.code)),
    group('restore', one(read('restoreError'), read('restoreErrorOriginal'))),
    group('view', alerts, node => ({
      message: ['.ui-state-title', '.ui-state-text'].map(sel => node.querySelector(sel)?.textContent).filter(Boolean).join('\n'),
      original: node.querySelector('.ui-state-code')?.textContent,
    })),
    group('engine', one(engine === undefined ? undefined : engine ? pick(
      'WASM 高速エンジンの初期化に失敗したため、JS 互換モードで動作します（処理速度が低下する場合があります）。',
      'WASM engine failed to initialize; running in JS compatibility mode') : null)),
  ];
}

function appendRow(list, row) {
  const li = el('li');
  li.append(el('span', 'sub', row.message));
  if (row.original && row.original !== row.message) {
    const detail = el('details', 'sub');
    detail.append(el('summary', '', pick('原文', 'Original message')), el('code', '', row.original));
    li.append(detail);
  }
  list.append(li);
}

export function showDiagnostics(app, routeHost) {
  const sheet = new Sheet(pick('エラー・警告一覧', 'Errors and warnings'));
  const header = el('p', 'sub', pick(
    '一覧を開いた時点のファイル・画面の警告と、保存・復元の報告です。「更新」で読み直せます。過去の全履歴ではありません。',
    'File, view, save and restore reports as of opening. Refresh to read again. This is not a history log.'));
  const body = el('div');
  const render = () => {
    body.replaceChildren();
    for (const group of diagnosticGroups(app, routeHost)) {
      const section = el('section');
      const [ja, en] = LABELS[group.key];
      const label = pick(ja, en);
      section.append(el('h3', '', label + ' · ' + (group.count === null ? pick('未取得', 'Not reported') : group.count.toLocaleString())));
      if (group.count > 0) {
        const list = el('ol', 'plist');
        const nav = el('div', 'ui-actions');
        const pageState = el('span', 'sub');
        pageState.setAttribute('role', 'status');
        let start = 0;
        const prev = button(pick('前へ', 'Previous'), 'tb-btn', () => page(-PAGE));
        const next = button(pick('次へ', 'Next'), 'tb-btn', () => page(PAGE));
        prev.setAttribute('aria-label', label + ': ' + prev.textContent);
        next.setAttribute('aria-label', label + ': ' + next.textContent);
        // REG-APP-DIAGNOSTICS: a file may have thousands of warnings; count
        // them exactly, render only one page, and keep distinct originals.
        function page(delta) {
          start = Math.max(0, Math.min(start + delta, Math.floor((group.count - 1) / PAGE) * PAGE));
          list.replaceChildren();
          list.start = start + 1;
          const end = Math.min(start + PAGE, group.count);
          for (let i = start; i < end; ++i) appendRow(list, group.row(i));
          pageState.textContent = (start + 1) + '–' + end + ' / ' + group.count;
          prev.disabled = !start;
          next.disabled = end === group.count;
        }
        page(0);
        section.append(list);
        if (group.count > PAGE) { nav.append(prev, pageState, next); section.append(nav); }
      }
      body.append(section);
    }
  };
  sheet.body.append(header, button(pick('更新', 'Refresh'), 'tb-btn', render), body);
  render();
  return sheet;
}
