// @ts-check
import { h, uiButton } from './primitives.js';

export function openFilePicker() {
  const registry = window.__hexUi?.actions;
  if (registry?.has?.('file.open') && typeof registry.run === 'function') registry.run('file.open');
  else document.getElementById('file-input')?.click();
}

export function noFileActions(app, text) {
  const actions = h('div', 'ui-actions');
  actions.append(
    uiButton(text('ファイルを開く', 'Open file'), {
      cls: 'ui-primary-action',
      onClick: openFilePicker,
    }),
    uiButton(text('サンプルで試す', 'Try sample'), {
      cls: 'ui-secondary-action',
      onClick: () => app.openSample?.(),
    }),
  );
  return actions;
}
