// @ts-check
import { bindUnrealMethods } from '../../metadata/unreal-bindings.js';
import { layoutButton } from './engine-layouts.js';
import { Sheet, el, list, tapRow, noteBox, para, codeBlock, button, copyText } from '../../ui.js';
import { pick } from '../../i18n.js';
import { addrHex, sizeText } from '../../format.js';
import { readSliceEntitlements } from '../../apple/read-entitlements.js';
import { UnrealMetadataProvider } from '../../metadata/unreal.js';

export function metadataRow(app, slice, kind) {
  const apple = kind === 'entitlements';
  const title = apple ? pick('Entitlements 抽出', 'Extract entitlements')
    : pick('Unreal メタデータ復元', 'Recover Unreal metadata');
  const file = app.store.get('file');
  const epoch = app.backend?.gen;
  const current = () => app.currentSlice() === slice && app.store.get('file') === file && app.backend?.gen === epoch;
  return tapRow(title, {
    sub: apple ? pick('コード署名内の XML と DER', 'XML and DER in the code signature')
      : pick('シンボルと /Script/ 文字列から型や関数の候補を探す', 'Find candidate types and functions in symbols and /Script/ paths'),
    onTap: async () => {
      const controller = new AbortController();
      const sheet = new Sheet(title, { onClose: () => controller.abort() });
      const status = para(pick('読み込み中…', 'Loading…'));
      sheet.body.append(status);
      const stale = () => {
        if (controller.signal.aborted) return true;
        if (current()) return false;
        status.textContent = pick('対象ファイルまたはスライスが変わりました。', 'The file or slice has changed.');
        return true;
      };
      if (stale()) return;
      try {
        if (apple) {
          const entries = await readSliceEntitlements(file, slice, controller.signal);
          if (!stale()) renderEntitlements(sheet, entries);
        } else {
          const [, strings] = await Promise.all([app.analysisBaseSymbolsReady ?? app.symbolsReady, app.ensureStrings()]);
          if (stale()) return;
          const provider = new UnrealMetadataProvider({
            symbols: app.symbols?.names, symbolAddresses: app.symbols?.addrs,
            symbolsCapped: app.symbols?.capped || app.store.get('symbolsReady') === false,
            strings,
          });
          renderUnreal(sheet, provider, app, stale);
        }
      } catch (error) {
        if (!stale()) status.textContent = pick('読み取れませんでした。', 'Could not read metadata. ') + error.message;
      }
    },
  });
}

function renderEntitlements(sheet, entries) {
  sheet.body.replaceChildren(noteBox(pick(
    '署名に含まれる権限の宣言です。署名の有効性や実際に許可された権限は未確認です。',
    'These are declarations in the signature. Signature validity and effective permissions are unverified.')));
  if (!entries.length) sheet.body.append(para(pick('権限の宣言はありません。', 'No entitlement slots found.')));
  for (const entry of entries) {
    const label = entry.format.toUpperCase();
    sheet.body.append(para([label, addrHex(entry.offset), sizeText(entry.size)].join(' · ')));
    if (entry.status !== 'parsed') {
      sheet.body.append(noteBox(pick('解析できませんでした。', 'Could not decode. ') + entry.reason));
      continue;
    }
    const json = JSON.stringify(entry.values, null, 2);
    sheet.body.append(button(pick('JSON をコピー', 'Copy JSON'), 'chip', () => copyText(json, label)), codeBlock(json));
  }
}

function renderUnreal(sheet, provider, app, stale) {
  const symbols = app.symbols;
  const { records, names, limited } = bindUnrealMethods(provider, symbols);
  if (names.size) {
    app.viewer?.setSymbols(symbols);
    app.syncSymbolsStore?.();
  }
  const { counts: initial, completeness } = provider.probe();
  sheet.body.replaceChildren(noteBox(pick(
    '「本体」をタップすると関数へ移動します。出典の位置は登録名や文字列のアドレスです。',
    'Tap a body to go to the function. Source addresses locate registration names or strings.')));
  if (limited || completeness.capped || completeness.reasons.includes('input-incomplete')) {
    sheet.body.append(noteBox(pick('一部の項目だけを解析しました。', 'Only part of the input was scanned.')));
  }
  if (!completeness.present) {
    sheet.body.append(para(pick('Unreal の登録名やスクリプトパスが見つかりませんでした。', 'No Unreal registration names or script paths found.')));
    return;
  }
  const counts = { ...initial, method: initial.method + records.length - provider.records.length };
  sheet.body.append(para(pick(
    `モジュール ${counts.module} · 型 ${counts.type} · 関数 ${counts.method} · プロパティ ${counts.field}`,
    `Modules ${counts.module} · Types ${counts.type} · Functions ${counts.method} · Properties ${counts.field}`)));
  sheet.body.append(para(pick(`本体へのリンク ${names.size} 件`, `${names.size} linked bodies`)), layoutButton(app, { records }));
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = pick('名前・種類・出典で検索', 'Filter by name, kind or source');
  input.setAttribute('aria-label', input.placeholder);
  field.append(input);
  const rows = list();
  const pageSize = 100;
  let matches = records;
  function render(start) {
    rows.replaceChildren();
    if (start > 0) rows.append(tapRow(pick('前のページ', 'Previous page'), { onTap: () => render(start - pageSize) }));
    if (!matches.length) rows.append(el('li', 'sub', pick('一致なし', 'No matches')));
    for (const { name, descriptor, body } of matches.slice(start, start + pageSize)) {
      if (body != null) {
        rows.append(tapRow(name, {
          sub: [pick('本体 ', 'Body ') + addrHex(body), descriptor.sourceAddress && pick('出典 ', 'Source ') + descriptor.sourceAddress, descriptor.raw].filter(Boolean).join(' · '),
          onTap: () => {
            if (stale() || app.symbols !== symbols || !symbols.isFunctionStart(body)) return;
            sheet.close();
            app.goToAddress(body, { announce: true });
          },
        }));
        continue;
      }
      const row = el('li'), main = el('div');
      main.style.minWidth = '0';
      main.style.overflowWrap = 'anywhere';
      main.append(el('span', 'mono', name), el('span', 'sub',
        [descriptor.category, descriptor.sourceAddress, descriptor.raw].filter(Boolean).join(' · ')));
      row.append(main);
      rows.append(row);
    }
    if (start + pageSize < matches.length) rows.append(tapRow(pick('次のページ', 'Next page'), { onTap: () => render(start + pageSize) }));
    sheet.body.scrollTop = 0;
  }
  input.addEventListener('input', () => {
    const query = input.value.trim().toLowerCase();
    matches = records.filter(({ name, descriptor: d }) =>
      [name, d.category, d.raw, d.sourceAddress].some(s => s?.toLowerCase().includes(query)));
    render(0);
  });
  sheet.body.append(field, rows);
  render(0);
}
