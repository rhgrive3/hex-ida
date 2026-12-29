// @ts-check
import { Sheet, el, list, tapRow, noteBox, para, disclosure } from '../../ui.js';
import { pick } from '../../i18n.js';
import { addrHex } from '../../format.js';
import { collectInvestigationRtti } from '../../analysis/investigation-rtti.js';
import { inferCocos2d, cocosVirtualTargets } from '../../metadata/cocos2d.js';
import { layoutButton } from './engine-layouts.js';
import { virtualSlotWords } from '../inferred-name.js';

/**
 * How the version was found, or why it was not.
 * REG-COCOS-VERSION (tests/metadata-cocos-version.test.mjs).
 */
export function cocosVersionNote(report) {
  const rest = report.stringsLimited && report.versionReason !== 'string'
    ? pick('文字列の走査が途中なので、残りの部分に版がある可能性があります。', ' The string scan is incomplete, so the version may be in the rest.') : '';
  const lists = [report.versions.length && pick('文字列 ', 'strings ') + report.versions.join(', '),
    report.paths.length && pick('ビルドパス ', 'build paths ') + report.paths.join(', ')].filter(Boolean).join(' / ');
  switch (report.versionReason) {
    case 'string': return report.paths.length
      ? pick('版は、エンジンが持つ版の文字列によるものです。ビルドパスとも一致します。', 'The version is from the engine version string and matches the build path.')
      : pick('版は、エンジンが持つ版の文字列によるものです。', 'The version is from the engine version string.');
    case 'path': return pick('版は、残っていたビルドパスによるものです。版の文字列はありません。', 'The version is from a build path. There is no version string.') + rest;
    case 'conflict': return pick(`版が確定しない理由: 異なる版が見つかりました（${lists}）。`, `Version unresolved because different versions were found (${lists}).`) + rest;
    case 'unrecognised': return pick(`版が確定しない理由: 似た文字列はありますが、公式の版の書き方と違います（${report.similar.join(', ')}）。`,
      `Version unresolved because the only similar strings are not in an official form (${report.similar.join(', ')}).`) + rest;
    default: return pick('版が確定しない理由: 版の文字列もビルドパスも見つかりませんでした。2.2.1 など番号だけを記録する版は見分けられません。',
      'Version unresolved because no version string or build path was found. Releases that record only a number, such as 2.2.1, cannot be told apart.') + rest;
  }
}

const TITLE = () => pick('Cocos2d-x の検出とクラス推定', 'Cocos2d-x detection and classes');
const PURPOSE = () => pick('エンジンの版、継承関係、仮想関数を調べる', 'Inspect version, inheritance and virtual methods');

/** @type {WeakMap<object, { strings: any, symbols: any, title: string | null }>} */
const entries = new WeakMap();
const NO_TYPES = {};

/**
 * REG-COCOS-ENTRY (tests/ui/cocos-entry.test.mjs): bainary-test holds
 * "cocos2d-x-2.2.6", but the only way to this panel was one of the last rows of
 * the file information, worded the same for a file without the engine. The tools
 * screen, the search box and the head of the file information ask here. The
 * answer uses only what the analysis has read already, so that a screen never
 * starts a scan, and it is null for a file without evidence of the engine.
 * @returns {{ title: string, subtitle: string, open: () => void } | null}
 */
export function cocosEntry(app) {
  const rtti = app?.v6Workbench?.getCxxRtti?.() ?? app?.autoReport?.report?.wasmAnalysis?.cxxRtti ?? NO_TYPES;
  const strings = Array.isArray(app?.stringIndex) ? app.stringIndex : null, symbols = app?.symbols?.names ?? null;
  let known = rtti === NO_TYPES ? null : entries.get(rtti);
  if (!known || known.strings !== strings || known.symbols !== symbols) {
    if (rtti === NO_TYPES && !strings && !symbols) return null;
    const report = inferCocos2d(rtti.classes ?? [], strings ?? [], symbols ?? []);
    known = { strings, symbols, title:report.detected
      ? report.version ? 'Cocos2d-x ' + report.version : 'Cocos2d-x' : null };
    if (rtti !== NO_TYPES) entries.set(rtti, known);
  }
  return known.title ? { title:known.title, subtitle:PURPOSE(), open:() => { void showCocos(app); } } : null;
}

/** The entry when the text typed in the search box is the engine's name. */
export function cocosSearchEntry(app, raw) {
  const query = String(raw ?? '').trim().toLowerCase();
  if (query.length < 3 || !(/^cocos(?:[ -]?2d(?:[ -]?x)?)?$/.test(query) || 'cocos2d-x'.startsWith(query))) return null;
  return cocosEntry(app);
}

export function cocosRow(app, slice) {
  return tapRow(TITLE(), { sub:PURPOSE(), onTap:() => showCocos(app, slice) });
}

export async function showCocos(app, slice = app.currentSlice()) {
  const file = app.store.get('file'), epoch = app.backend?.gen;
  const controller = new AbortController();
  const sheet = new Sheet(TITLE(), { onClose: () => controller.abort() });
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
      const found = [...report.evidence, ...report.versions.map(v => 'cocos2d-x ' + v), ...report.paths.map(v => 'cocos2d-x-' + v), ...report.similar];
      if (found.length) sheet.body.append(para(pick('見つかった手がかり ', 'Found ') + found.join(' · ')));
      return;
    }
    status.textContent = 'Cocos2d-x ' + (report.version ?? pick('版は未確定', 'version unresolved'));
    sheet.body.append(para(cocosVersionNote(report)));
    // REG-COCOS-VERSION: at 320px the list of fifteen class names pushed the
    // version and its reason out of the sheet as it opened.
    if (report.evidence.length) {
      sheet.body.append(disclosure(pick(`根拠になった SDK の型（${report.evidence.length} 件）`, `SDK types found (${report.evidence.length})`), {
        build: body => body.append(para(report.evidence.join(' · '))),
      }));
    }
    sheet.body.append(noteBox(pick(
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
              const words = virtualSlotWords(app, target, name);
              methods.append(tapRow(words.number + (words.real ? ' · ' + words.real : ''), {
                sub: [...words.details, addrHex(target.addr), target.table != null && 'vtable ' + addrHex(target.table)].filter(Boolean).join(' · '),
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
}
