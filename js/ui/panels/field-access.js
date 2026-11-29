import { Sheet, el, list, kvRow, tapRow, noteBox, button } from '../../ui.js';
import { addrHex } from '../../format.js';
import { pick } from '../../i18n.js';
import { fieldAccessAcrossExecutableRegions } from '../../analysis/field-access-artifact.js';

const FIELD_ACCESS_PAGE_SIZE = 60;

function fieldName(name) {
  return String(name || '?').replace(/^_+/, '');
}

function offsetHex(value) {
  if (value == null) return '?';
  try {
    const n = typeof value === 'bigint' ? value : BigInt(value);
    return (n < 0n ? '-0x' + (-n).toString(16).toUpperCase() : '+0x' + n.toString(16).toUpperCase());
  } catch {
    return '?';
  }
}

// Field types arrive as a descriptor ({ kind:'int', bytes:4, signed:true });
// String() of it printed "[object Object]".
function typeText(type, seen = new Set(), depth = 0) {
  if (type == null) return '';
  if (typeof type !== 'object') return String(type);
  if (depth > 16 || seen.has(type)) return '...';
  seen.add(type);
  try {
    const bits = Number.isFinite(Number(type.bytes)) ? Number(type.bytes) * 8 : null;
    if (type.kind === 'int' && bits) return `${type.signed === false ? 'uint' : 'int'}${bits}`;
    if (type.kind === 'float' && bits) return bits === 32 ? 'float' : bits === 64 ? 'double' : `float${bits}`;
    if (type.kind === 'bool') return 'bool';
    if (type.kind === 'pointer' || type.kind === 'ptr') return pick('ポインタ', 'pointer') + (type.target ? ` (${typeText(type.target, seen, depth + 1)})` : '');
    if (typeof type.name === 'string' && type.name) return type.name;
    return typeof type.kind === 'string' ? type.kind + (bits ? ` (${bits} bit)` : '') : '';
  } finally {
    seen.delete(type);
  }
}

function functionLabel(app, address) {
  return app?.symbols?.nameAt?.(address) || app?.symbols?.label?.(address) || `sub_${BigInt(address).toString(16).toUpperCase()}`;
}

function groupSites(app, className, sites, program) {
  const byFunction = new Map();
  for (const site of sites || []) {
    if (!site || site.addr == null) continue;
    let address;
    try { address = typeof site.addr === 'bigint' ? site.addr : BigInt(site.addr); } catch { continue; }
    const functionAddress = program?.functionStartOf?.(address) ?? null;
    const key = functionAddress != null ? functionAddress.toString() : `site:${address}`;
    if (!byFunction.has(key)) {
      const owner = functionAddress != null ? app?.fields?.ownerOf?.(functionAddress) ?? null : null;
      byFunction.set(key, {
        addr:functionAddress,
        owner,
        first:address,
        loads:0,
        stores:0,
        sameClass:Boolean(owner && owner.className === className),
      });
    }
    const row = byFunction.get(key);
    if (site.kind === 'load') row.loads++;
    else row.stores++;
  }
  return Array.from(byFunction.values()).sort((a, b) =>
    Number(b.sameClass) - Number(a.sameClass)
    || b.stores - a.stores
    || b.loads - a.loads
    || (a.first < b.first ? -1 : a.first > b.first ? 1 : 0));
}

function renderResults(app, sheet, host, className, field, aggregate, program, pagingState = null) {
  host.replaceChildren();
  const sites = aggregate?.results || [];
  const complete = aggregate?.complete === true;
  const unscanned = aggregate?.unscannedRegionIds || [];

  if (!complete) {
    host.append(noteBox(pick(
      `解析途中です。確認済み region: ${(aggregate?.scannedRegionIds || []).length}、未確認: ${unscanned.length}。未確認範囲を「アクセスなし」とは扱いません。`,
      `Analysis is partial. Scanned regions: ${(aggregate?.scannedRegionIds || []).length}; unscanned: ${unscanned.length}. Unscanned code is not treated as evidence of absence.`)));
  }

  if (!sites.length) {
    host.append(el('div', 'hint', complete
      ? pick('コード全体を確認しましたが、この位置への直接アクセスは見つかりませんでした。', 'The executable regions were checked and no direct access to this offset was found.')
      : pick('確認済み範囲では直接アクセスはまだ見つかっていません。', 'No direct access has been found in the scanned regions yet.')));
    return;
  }

  const grouped = groupSites(app, className, sites, program);
  const totalWrites = grouped.reduce((sum, row) => sum + row.stores, 0);
  host.append(el('div', 'hint', pick(
    `${sites.length} か所を検出。書き込み ${totalWrites} か所。${complete ? '対象 executable region の走査は完了しています。' : '残り region を続けて確認しています。'}`,
    `${sites.length} accesses found, including ${totalWrites} writes. ${complete ? 'Relevant executable regions are complete.' : 'Remaining regions are still being checked.'}`)));

  const rows = list();
  const targetInitial = Math.max(FIELD_ACCESS_PAGE_SIZE, pagingState?.shownGroups ?? FIELD_ACCESS_PAGE_SIZE);
  let shownGroups = 0;
  const paging = el('div', 'sub');
  const renderTo = (limit) => {
    const end = Math.min(limit, grouped.length);
    for (const row of grouped.slice(shownGroups, end)) {
      const parts = [];
      if (row.stores) parts.push(pick(`書き込み ${row.stores} か所`, `${row.stores} writes`));
      if (row.loads) parts.push(pick(`読み出し ${row.loads} か所`, `${row.loads} reads`));
      rows.append(tapRow(
        row.owner
          ? `${row.owner.kind || '-'}[${row.owner.className} ${row.owner.sel || '?'}]`
          : (row.addr != null ? functionLabel(app, row.addr) : addrHex(row.first)),
        {
          sub:`${parts.join('  ·  ')}  ·  ${addrHex(row.first)}`,
          tag:row.sameClass ? pick('このクラス', 'this class') : (row.owner ? pick('別のクラス', 'another class') : pick('クラス不明', 'unknown class')),
          tagClass:row.sameClass ? 'tag-fact' : 'tag-infer',
          right:row.stores ? '✎' : '',
          onTap:() => {
            sheet.close();
            if (row.addr != null && typeof app.openFunctionReport === 'function') app.openFunctionReport(row.addr);
            else app.goToAddress(row.first, { announce:true });
          },
        }));
    }
    shownGroups = end;
    if (pagingState) pagingState.shownGroups = Math.max(pagingState.shownGroups, shownGroups);
    paging.replaceChildren();
    if (shownGroups < grouped.length) {
      paging.append(button(
        pick(
          `さらに表示（${shownGroups}/${grouped.length} 関数）`,
          `Show more (${shownGroups}/${grouped.length} functions)`),
        'tb-btn',
        () => renderTo(shownGroups + FIELD_ACCESS_PAGE_SIZE)));
    } else if (grouped.length > FIELD_ACCESS_PAGE_SIZE) {
      paging.append(el('span', null, pick(
        `${grouped.length} 関数をすべて表示しています。`,
        `Showing all ${grouped.length} functions.`)));
    }
  };
  renderTo(targetInitial);
  host.append(rows);
  if (grouped.length > FIELD_ACCESS_PAGE_SIZE) host.append(paging);
  host.append(el('div', 'sub', pick(
    `同じ offset（${offsetHex(field.offset)}）を触る命令を全 executable region から集めています。別クラスの同一offsetは区別して表示します。`,
    `Instructions touching offset ${offsetHex(field.offset)} are collected across executable regions; same-offset accesses from other classes are labelled separately.`)));
}

export function showField(app, className, field) {
  const controller = new AbortController();
  const sheet = new Sheet(`${className}.${fieldName(field.name)}`, {
    onClose:() => controller.abort('field-access-sheet-closed'),
  });
  const body = sheet.body;

  body.append(el('div', 'bigval', fieldName(field.name)));
  const facts = list();
  facts.append(kvRow(pick('持ち主', 'Belongs to'), className));
  const type = typeText(field.type);
  if (type) facts.append(kvRow(pick('種類', 'Type'), type));
  facts.append(kvRow(pick('置かれている位置', 'Position'), `${offsetHex(field.offset)} ${pick('（オブジェクトの先頭から）', 'from object start')}`));
  if (field.size) facts.append(kvRow(pick('大きさ', 'Size'), `${field.size} ${pick('バイト', 'bytes')}`));
  body.append(facts);

  body.append(el('div', 'hint', pick(
    '現在のregionを先に確認し、その後ほかの executable region を最大2本ずつ確認します。未走査範囲は明示します。',
    'The current region is checked first, then other executable regions are scanned with bounded concurrency. Unscanned scope remains explicit.')));
  const status = el('div', 'hint', pick('アクセスを探しています…', 'Searching for accesses…'));
  const results = el('div');
  body.append(status, results);

  const initialGen = app?.backend?.gen;
  const initialFile = app?.store?.get?.('fileInfo');
  const isCurrentBinary = () => app?.backend?.gen === initialGen && app?.store?.get?.('fileInfo') === initialFile;
  let latest = { results:[], complete:false, scannedRegionIds:[], unscannedRegionIds:[] };
  const pagingState = { shownGroups: FIELD_ACCESS_PAGE_SIZE };
  const render = (aggregate) => {
    latest = aggregate;
    if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
    // Function ownership enrichment is optional. Never start a whole-program
    // ProgramIndex just to render field-access partials; use it only when another
    // consumer has already produced it.
    renderResults(app, sheet, results, className, field, aggregate, app.program ?? null, pagingState);
  };

  fieldAccessAcrossExecutableRegions(app, field.offset, field.size || 0, {
    signal:controller.signal,
    concurrency:2,
    onPartial:(aggregate) => { render(aggregate); },
  }).then((aggregate) => {
    if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
    status.textContent = aggregate.complete
      ? pick('コード全体の確認が完了しました。', 'Executable-region scan complete.')
      : pick(`一部の解析が不完全です（${aggregate.reason || 'unknown'}）。`, `Some analysis remains incomplete (${aggregate.reason || 'unknown'}).`);
    render(aggregate);
  }).catch((error) => {
    if (error?.name === 'AbortError' || controller.signal.aborted || !isCurrentBinary()) return;
    status.textContent = pick('アクセス解析を完了できませんでした。', 'Field-access analysis could not complete.');
    render({ ...latest, complete:false, reason:error?.message || 'field-access-failed' });
  });

  return sheet;
}
