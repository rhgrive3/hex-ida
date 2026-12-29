// @ts-check
import { pick } from '../i18n.js';

/** バナー用の短い言い換え。知っている形だけ訳し、知らないものは原文のまま出す。
 * @param {unknown} message
 */
function translateKnownWarning(message) {
  const m = String(message || '');
  if (/^対応していない実行ファイル形式です/.test(m)) {
    const detail = /（([^）]+)）/.exec(m)?.[1] || '';
    const enDetail = detail.replace(/を判定できませんでした$/, '').trim();
    return pick(
      m,
      enDetail
        ? `Unsupported executable format (could not detect ${enDetail}).`
        : 'Unsupported executable format.',
    );
  }
  return m;
}

/** @param {unknown} message @param {boolean} [summary] */
export function plainWarningText(message, summary = false) {
  const m = String(message || '');
  const sig = /^code signature structure is (\w+); validity remains unknown$/.exec(m);
  if (sig && summary) return pick('署名は未確認', 'Signature unverified');
  if (sig) return pick(`コード署名は一部のみ読み取れました（${sig[1]}）。署名の正当性は未確認ですが、解析は続行できます。`, m);
  if (/^chained-fixups: chained import table is incomplete/.test(m)) {
    if (summary) return pick('外部関数名は一部のみ', 'Partial imports');
    return pick('外部関数の解決テーブル（chained-fixups）が一部欠落しています。一部の外部関数名が正しく表示されない場合がありますが、解析は続行できます。', m);
  }
  // REG-DEVICE-WARNING: macho-dyld marks binding-site coverage incomplete
  // for every chained-fixups failure, including unsupported pointer formats.
  if (/^chained-fixups: /.test(m) || /^segment \d+ uses unsupported pointer format \d+$/.test(m)) {
    if (summary) return pick('ポインタ補正は一部のみ', 'Partial fixups');
    if (/shared metadata budget/.test(m)) {
      return pick('解析上限に達したため、データ内のポインタ一覧（chained-fixups）は一部のみ取得しました。',
        'Analysis limit reached while reading chained-fixups. Some pointers were not processed.');
    }
  }
  const segment = /^(?:chained-fixups: )?segment (\d+) uses unsupported pointer format (\d+)$/.exec(m);
  if (segment && !summary) return pick(`セグメント ${segment[1]} のポインタ形式 ${segment[2]} には対応していません。ポインタ補正は一部のみです。`, m);
  if (m === 'Mach-O symbol table is truncated' && !summary) return pick('Mach-O のシンボル表は末尾が欠けています。', m);
  const partial = /^(?:chained-fixups: )?chained pointer format (\d+) is not supported; binding sites are partial$/.exec(m);
  if (partial) return summary ? pick('ポインタ補正は一部のみ', 'Partial fixups') : pick(`ポインタ形式 ${partial[1]} には対応していません。一部の参照先は未解決です。`, m);
  const missingIndirectSymbol = /^Mach-O indirect symbol index (\d+) has no usable LC_SYMTAB record$/.exec(m);
  if (missingIndirectSymbol && !summary) {
    return pick(`Mach-O の間接シンボル（インデックス ${missingIndirectSymbol[1]}）に対応する有効な LC_SYMTAB エントリがありません。`, m);
  }
  const nameless = /^Mach-O has (\d+) indirect symbol entries without a usable LC_SYMTAB record$/.exec(m);
  if (nameless && !summary) {
    return pick(`Mach-O の間接シンボル ${Number(nameless[1]).toLocaleString()} 件に対応する有効な LC_SYMTAB エントリがありません。`, m);
  }
  if (summary && /^対応していない実行ファイル形式です/.test(m)) return pick('形式不明', 'Unknown format');
  if (summary) return '';
  return translateKnownWarning(m);
}

/** 読み込み時の注意（英語の技術文）を、ふつうの言葉にする。分からないものは原文を残す。
 * @param {unknown} message
 */
export function friendlyWarning(message) {
  const m = String(message || '');
  const sig = /^code signature structure is (\w+); validity remains unknown$/.exec(m);
  if (sig) {
    return pick(
      `コード署名の構造は一部のみ読み取れました（${sig[1]}）。署名の正当性は未確認ですが、解析は続行できます。`,
      `The code signature is only partly readable (${sig[1]}). Its validity was not checked. Analysis continues.`,
    );
  }
  if (!m) return m;
  const localized = plainWarningText(m);
  return pick(`ファイルの一部に注意点があります（解析は続行できます）: ${localized}`, `Note about this file (analysis continues): ${localized}`);
}
