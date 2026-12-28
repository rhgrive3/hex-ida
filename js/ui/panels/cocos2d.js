// @ts-check
import { Sheet, el, list, tapRow, noteBox, para } from '../../ui.js';
import { pick } from '../../i18n.js';
import { addrHex } from '../../format.js';
import { collectInvestigationRtti } from '../../analysis/investigation-rtti.js';
import { inferCocos2d, cocosVirtualTargets } from '../../metadata/cocos2d.js';
import { layoutButton } from './engine-layouts.js';

export function cocosRow(app, slice) {
  const title = pick('Cocos2d-x の検出とクラス推定', 'Cocos2d-x detection and classes');
  const file = app.store.get('file'), epoch = app.backend?.gen;
  return tapRow(title, {
    sub: pick('エンジンの版、継承関係、仮想関数を調べる', 'Inspect version, inheritance and virtual methods'),
    onTap: async () => {
      const controller = new AbortController();
      const sheet = new Sheet(title, { onClose: () => controller.abort() });
      const status = para(pick('型情報を解析中…', 'Reading type information…'));
      sheet.body.append(status);
      const { signal } = controller;
      const current = () => !signal.aborted && app.currentSlice() === slice && app.store.get('file') === file && app.backend?.gen === epoch;
      try {
        const [, strings] = await Promise.all([app.analysisBaseSymbolsReady ?? app.symbolsReady, app.ensureStrings()]);
        if (!current()) return;
        const symbols = app.symbols;
        let rtti = app.v6Workbench?.getCxxRtti?.() ?? app.autoReport?.report?.wasmAnalysis?.cxxRtti;
        let partial = rtti?.truncated || rtti?.completeness === 'partial';
        if (!rtti?.classes?.length && app.backend?.readAt) {
          const result = await collectInvestigationRtti(app, { signal, symbols });
          if (!current()) return;
          rtti = result.rtti;
          partial = result.truncated || result.unavailable;
        }
        const report = inferCocos2d(rtti?.classes, strings, symbols?.names);
        if (partial || report.limited) sheet.body.append(noteBox(pick('解析範囲は一部です。', 'Partial scan.')));
        if (!report.detected) {
          status.textContent = pick('Cocos2d-x と判断できる型やバージョン情報が足りません。', 'Insufficient Cocos2d-x type or version evidence.');
          return;
        }
        status.textContent = 'Cocos2d-x ' + (report.version ?? pick('版は未確定', 'version unresolved'));
        sheet.body.append(para([
          report.versions.length && pick('版の文字列 ', 'Version strings ') + report.versions.join(', '),
          report.paths.length && pick('ビルドパス ', 'Build paths ') + report.paths.join(', '),
          ...report.evidence,
        ].filter(Boolean).join(' · ')), noteBox(pick(
          '役割は C++ の基底クラスから推定しています。仮想関数には継承された実装や中継コードも含まれます。',
          'Roles are inferred from C++ bases. Virtual entries can include inherited implementations and thunks.')));
        if (!report.rows.length) return;
        const field = el('div', 'field'), input = el('input'), rows = list();
        input.type = 'search';
        input.placeholder = pick('クラス・役割で検索', 'Filter by class or role');
        input.setAttribute('aria-label', input.placeholder);
        field.append(input);
        sheet.body.append(layoutButton(app, { nativeNames: report.rows.map(row => row.name) }), field, rows);
        function render(start = 0) {
          const query = input.value.trim().toLowerCase();
          const hits = report.rows.filter(row => [row.name, row.root, row.role].some(s => s?.toLowerCase().includes(query)));
          if (query) hits.sort((a, b) => Number(b.name.toLowerCase() === query) - Number(a.name.toLowerCase() === query));
          rows.replaceChildren(el('li', 'sub', pick(`クラス ${hits.length} 件`, `${hits.length} classes`)));
          if (start) rows.append(tapRow(pick('前のページ', 'Previous page'), { onTap: () => render(start - 100) }));
          for (const { name, root, role, cls } of hits.slice(start, start + 100)) {
            rows.append(tapRow(name, {
              sub: [role, root].filter(Boolean).join(' · ') || 'cocos2d::',
              onTap: () => {
                if (!current() || app.symbols !== symbols) return;
                const detail = new Sheet(name);
                const bases = cls.baseClassNames?.join(', ');
                if (bases) detail.body.append(para(pick('直接の基底クラス ', 'Direct bases ') + bases));
                const targets = cocosVirtualTargets(cls, symbols);
                detail.body.append(para(pick(`仮想関数へのリンク ${targets.length} 件`, `${targets.length} virtual targets`)));
                const methods = list();
                for (const target of targets) {
                  methods.append(tapRow('#' + target.slot + ' · ' + (target.name || addrHex(target.addr)), {
                    sub: [target.table != null && 'vtable ' + addrHex(target.table), addrHex(target.addr)].filter(Boolean).join(' · '),
                    onTap: () => {
                      if (!current() || symbols !== app.symbols || !symbols.isFunctionStart(target.addr)) return;
                      detail.close();
                      app.goToAddress(target.addr, { announce: true });
                    },
                  }));
                }
                detail.body.append(methods);
              },
            }));
          }
          if (start + 100 < hits.length) rows.append(tapRow(pick('次のページ', 'Next page'), { onTap: () => render(start + 100) }));
          sheet.body.scrollTop = 0;
        }
        input.oninput = () => render();
        render();
      } catch (error) {
        if (current()) status.textContent = pick('解析できませんでした。', 'Analysis failed. ') + error.message;
      }
    },
  });
}
