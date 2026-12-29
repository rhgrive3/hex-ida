import { arm64DisplayOptions } from '../decompile.js';
import { Sheet, copyText } from '../ui.js';
import { pick } from '../i18n.js';
import { engineRequired } from '../core/hex-engine-bridge.js';
import { onResultSourceChange, unknownResult } from './unknown-result-display.js';
import { h, uiButton } from './primitives.js';
import { createDecompilerProvenanceView } from './decompiler-provenance.js';

/** The legacy sheet uses the same query and navigation view as the product
 * tab. No re-decompilation, private source index, or router is required here.
 */
export async function showDecompilerProvenanceSheet(app, address, { SheetClass = Sheet } = {}) {
  const controller = new AbortController();
  let unsubscribe;
  const sheet = new SheetClass(
    pick('疑似Cと命令の対応', 'Pseudocode and instruction provenance'),
    { size:'full', onClose:() => { unsubscribe?.(); controller.abort('provenance-sheet-closed'); } },
  );
  // The shared component also works in a legacy shell without a product router.
  sheet.body.classList.add('product-ui-ready');
  const status = h('p', 'hint', pick(
    '同じ解析スナップショットから対応表を取得しています…',
    'Loading provenance map from the current analysis snapshot…',
  ));
  status.setAttribute('role', 'status');
  sheet.body.append(status);
  const unavailable = (message) => {
    status.setAttribute('data-certainty', 'unknown');
    status.textContent = unknownResult() + ' · ' + message;
  };
  unsubscribe = onResultSourceChange(app, () => {
    controller.abort('provenance-source-changed');
    unavailable(pick('ファイルが変わりました。関数を選び直してください。', 'File changed. Select a function again.'));
    sheet.body.replaceChildren(status);
  });
  const api = app?.analysisQueries;
  const backend = app?.backend;
  const generation = backend?.gen;
  const slice = app?.store?.get('sliceIndex');
  const isCurrent = () => !controller.signal.aborted && sheet.root.isConnected
    && app?.analysisQueries === api && app?.backend === backend
    && backend?.gen === generation && app?.store?.get('sliceIndex') === slice;
  if (typeof api?.snapshot !== 'function' || typeof api?.decompile !== 'function') {
    unavailable(pick(
      '解析クエリが利用できないため、対応表を表示できません。',
      'Analysis queries are unavailable; provenance map cannot be displayed.',
    ));
    return sheet;
  }
  try {
    if (app?.store?.get?.('symbolsReady') === false && app?.analysisBaseSymbolsReady) {
      let onAbort = null;
      try {
        await Promise.race([
          Promise.resolve(app.analysisBaseSymbolsReady),
          new Promise((resolve) => {
            if (controller.signal.aborted) { resolve(); return; }
            onAbort = resolve;
            controller.signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
      } finally {
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
      }
      if (!isCurrent()) return sheet;
    }
    const snapshot = await api.snapshot({ signal:controller.signal });
    if (!isCurrent()) return sheet;
    const query = await api.decompile(snapshot, address, { ...arm64DisplayOptions(app), signal:controller.signal, globalDataDisplay:true });
    if (!isCurrent()) return sheet;
    if (query?.completeness === 'unsupported' || query?.value == null) {
      unavailable(pick(
        'この解析結果には表示できる疑似コードがありません。',
        'No pseudocode is available for this analysis result.',
      ));
      return sheet;
    }
    let stringAt = null;
    let dataSlots = null;
    try {
      const { loadDisplayDataForApp } = await import('../decompiler/data-slots.js');
      ({ stringAt, slots: dataSlots } = await loadDisplayDataForApp(app, query.value?.lines, { signal:controller.signal }));
    } catch { stringAt = null; }
    if (!isCurrent()) return sheet;
    const view = createDecompilerProvenanceView(query, {
      text:(jaText, enText) => pick(jaText, enText ?? jaText),
      signal:controller.signal,
      stringAt,
      dataSlots,
      engineOnly:engineRequired(app),
      symbolFor:(a) => { try { return app.symbols?.nameAt?.(a) ?? null; } catch { return null; } },
      isCurrent,
      currentSnapshot:() => api.snapshot({ signal:controller.signal }),
      onNavigate:target => { sheet.close(); app.goToAddress(target, { announce:true }); },
    });
    const toolbar = h('div', 'ui-code-toolbar');
    let wrap = false;
    toolbar.append(
      uiButton(pick('コピー', 'Copy'), { cls:'ui-secondary-action', onClick:() => copyText(typeof view.getCompilableText === 'function' ? view.getCompilableText() : view.code.textContent, pick('疑似C', 'Pseudocode')) }),
      uiButton(pick('折り返し', 'Wrap'), { cls:'ui-secondary-action', pressed:false, onClick:event => {
        wrap = !wrap;
        view.code.classList.toggle('wrap', wrap);
        event.currentTarget.setAttribute('aria-pressed', String(wrap));
      } }),
    );
    sheet.body.replaceChildren(toolbar, view.root);
    if (view.styleSkipped?.()) view.root.before(h('p', 'hint', pick(
      '整形できない関数のため、エンジンの出力をそのまま表示しています。',
      'This function could not be formatted. Showing the original engine output.',
    )));
  } catch (error) {
    if (isCurrent()) {
      unavailable(pick(
        `対応表を取得できませんでした: ${error?.message ?? String(error)}`,
        `Could not load provenance map: ${error?.message ?? String(error)}`,
      ));
    }
  }
  return sheet;
}
