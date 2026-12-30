// @ts-check
/* 行内エディタの入口。A キー・ダブルクリック・メニューから同じ動きで開く。 */
import { openInlinePatch } from './inline-patch.js';
import { showPatchEditor, stagePatchText } from '../tools.js';

/** @param {any} app @param {number|bigint} row */
export function inlinePatchRow(app, row) {
  return openInlinePatch(app, row, {
    fallback: (addr) => showPatchEditor(app, addr, null),
    stage: (a, addr, text, options) => stagePatchText(a, addr, text, options),
    openStudio: (a, addr, seed) => showPatchEditor(a, addr, null, { seedText: seed }),
  });
}

/** アドレスから行を探して開く（見つからなければ詳しい編集画面）。 @param {any} app @param {bigint} addr */
export function inlinePatchAddress(app, addr) {
  const row = app?.viewer?.rowOfAddress?.(addr);
  if (row == null || row < 0) return showPatchEditor(app, addr, null);
  return inlinePatchRow(app, row);
}
