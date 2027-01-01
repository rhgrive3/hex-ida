// @ts-check
import { capturePanelFile } from './binary-snapshot.js';
import { Sheet, el, list, tapRow, noteBox, para, codeBlock, button, copyText } from '../../ui.js';
import { pick } from '../../i18n.js';
import { parseMetadataFileInWorker } from '../../il2cpp-runtime.js';
import { engineTypes, unityRegistration, unityLayout } from '../../metadata/engine-layouts.js';

const title = () => pick('フィールド・型レイアウト', 'Fields and type layouts');

// REG-PDB-VECTOR-UI (tests/audit-track-r2-05-ui-panels.test.mjs): float[4][3]
// and three padded float vectors share a PDB record. Keep both interpretations.
function fieldLine(f) {
  const offset = f.offset == null ? '?' : '+0x' + f.offset.toString(16);
  const size = f.size && f.size + ' B';
  const candidates = f.ambiguity?.reason === 'padded-vector' ? f.ambiguity.candidates : [];
  const vector = candidates.find(c => c.vectorLength != null);
  if (!vector) return [offset, f.storage, f.type, f.name, size, f.isBitfield && 'bitfield'].filter(Boolean).join('  ');

  const array = candidates.some(c => c.vectorLength == null);
  const element = f.type.split('[', 1)[0];
  const dims = vector.dims.map(dim => `[${dim}]`).join('');
  return [
    [offset, f.storage, f.name, size, pick('型未確定', 'Ambiguous type')].filter(Boolean).join('  '),
    '  ' + (array ? pick('配列', 'Array') : pick('要素数不明', 'Unknown bound')) + '  ' + f.type,
    '  ' + pick('パディング付きベクトル配列', 'Padded vector array') + dims,
    `    ${element} × ${vector.vectorLength}  ·  ${vector.vectorBytes} B` + pick('/ベクトル', ' per vector'),
  ].join('\n');
}

export function layoutButton(app, source) {
  const slice = app.currentSlice();
  const { file, isCurrentFile: current } = capturePanelFile(app, slice);
  return button(title(), 'chip', () => {
    if (!current()) return;
    const controller = new AbortController();
    const sheet = new Sheet(title(), { onClose: () => controller.abort() });
    const active = () => current() && !controller.signal.aborted;
    const symbols = app.symbols;
    const tables = source.meta && slice.info?.endian !== 'big' && slice.info?.is64 !== false && unityRegistration(symbols);
    let types = engineTypes(source, source.nativeNames ? symbols.engineDwarfTypes ?? symbols.dwarfTypes : symbols.dwarfTypes);
    const input = el('input'), field = el('div', 'field'), rows = list(), status = para('');
    input.type = 'search';
    input.placeholder = pick('型名・フィールド名で検索', 'Search types or fields');
    input.setAttribute('aria-label', input.placeholder);
    field.append(input);
    sheet.body.append(noteBox(pick(
      '位置は型の先頭からのバイト数です。宣言とネイティブの配置を分けて表示します。デバッグ情報や対応する表がない項目は未確定です。',
      'Offsets are in bytes. Declarations and native layouts are shown separately. Missing debug or table data leaves fields unresolved.')));
    if (app.store.get('fileInfo')?.formatId === 'pe') {
      const load = button(pick('対応する PDB を読み込む', 'Load matching PDB'), 'chip', () => {
        const picker = el('input');
        picker.type = 'file';
        picker.accept = '.pdb';
        picker.onchange = async () => {
          const pdb = picker.files?.[0];
          if (!pdb || !active()) return;
          load.disabled = true;
          status.textContent = pick('照合中…', 'Checking…');
          try {
            const wanted = new Set(source.meta ? source.meta.classes.map(c => c.name) : types.map(t => t.name));
            const layouts = await parseMetadataFileInWorker({ binary: file, pdb, wanted }, {
              signal: controller.signal,
              workerFactory: () => new Worker(new URL('../../metadata/engine-pdb-worker.js', import.meta.url), { type: 'module' }),
            });
            if (!active()) return;
            types = engineTypes(source, layouts);
            status.textContent = pick('GUID と age が一致しました。読み取れた部分のみ表示します。',
              'GUID and age match. Showing available records only.');
            render();
          } catch (error) {
            if (active()) status.textContent = pick('PDB を読み込めません。', 'Cannot load PDB. ') + error.message;
          } finally { load.disabled = false; }
        };
        picker.click();
      });
      sheet.body.append(load);
    }
    sheet.body.append(status, field, rows);
    function render(start = 0) {
      rows.replaceChildren();
      const query = input.value.trim().toLowerCase();
      const match = text => text.toLowerCase().includes(query);
      const hits = types.filter(t => !query || match(t.name) || t.fields.some(f => match(f.name)) ||
        t.layouts.some(d => match(d.name) || d.fields.some(f => match(f.name))));
      rows.append(el('li', 'sub', pick(`型 ${hits.length} 件`, `${hits.length} types`)));
      if (start) rows.append(tapRow(pick('前のページ', 'Previous page'), { onTap: () => render(start - 100) }));
      for (const entry of hits.slice(start, start + 100)) {
        rows.append(tapRow(entry.name, {
          sub: [pick(`宣言 ${entry.fields.length} 件`, `${entry.fields.length} declarations`),
            ...entry.layouts.map(d => d.source + ' · ' + d.byteSize + ' B')].join(' · '),
          onTap: async () => {
            if (!active()) return;
            const detail = new AbortController();
            const view = new Sheet(entry.name, { onClose: () => detail.abort() });
            const layouts = [...entry.layouts];
            const output = el('div');
            view.body.append(button(pick('JSON をコピー', 'Copy JSON'), 'chip',
              () => copyText(JSON.stringify({ ...entry, layouts }, null, 2), entry.name)), output);
            if (entry.fields.length) view.body.append(para(pick('宣言', 'Declarations')), codeBlock(entry.fields.map(f =>
              [f.name, f.type ?? (f.typeIndex != null ? '#' + f.typeIndex : ''), f.token && '0x' + f.token.toString(16)].filter(Boolean).join(' · '))));
            const draw = () => {
              output.replaceChildren();
              if (!layouts.length) output.append(para(pick('サイズ・位置は未確定です。', 'Size and offsets unresolved.')));
              for (const layout of layouts) {
                output.append(para([layout.source, layout.name, layout.byteSize + ' B',
                  layout.staticSize != null && 'static ' + layout.staticSize + ' B'].filter(Boolean).join(' · ')),
                codeBlock(layout.fields.map(fieldLine)));
              }
            };
            draw();
            if (!tables) return;
            try {
              const layout = await unityLayout(entry, source.meta, tables, app.store.get('regions') ?? [],
                async (addr, size) => {
                  if (!active()) return null;
                  const result = await app.backend.readAt(addr, size);
                  return result?.found ? result.bytes : null;
                }, detail.signal);
              if (layout && active() && !detail.signal.aborted) { layouts.unshift(layout); draw(); }
            } catch (error) {
              if (active() && !detail.signal.aborted) output.append(para(error.message));
            }
          },
        }));
      }
      if (start + 100 < hits.length) rows.append(tapRow(pick('次のページ', 'Next page'), { onTap: () => render(start + 100) }));
      sheet.body.scrollTop = 0;
    }
    input.oninput = () => render();
    render();
  });
}
