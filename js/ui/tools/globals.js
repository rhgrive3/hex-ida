import { Sheet, el, list, tapRow, noteBox } from '../../ui.js';
import { pick } from '../../i18n.js';
import { addrHex } from '../../format.js';
import { globalSlotLabels } from '../../decompiler/data-slots.js';
import { recordFallback } from '../../core/wasm-telemetry.js';
import { findGlobals } from '../../linkage.js';
import { globalReferenceStats } from '../../analysis/global-ref-stats.js';

function betterGlobal(a, b) {
  return a.refs > b.refs || (a.refs === b.refs && a.addr < b.addr);
}
function worseGlobal(a, b) {
  return a.refs < b.refs || (a.refs === b.refs && a.addr > b.addr);
}
function boundedTopGlobals(limit) {
  const heap = [];
  const swap = (a, b) => { const value = heap[a]; heap[a] = heap[b]; heap[b] = value; };
  const up = (index) => {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!worseGlobal(heap[index], heap[parent])) break;
      swap(index, parent);
      index = parent;
    }
  };
  const down = (index) => {
    for (;;) {
      const left = index * 2 + 1;
      const right = left + 1;
      let worst = index;
      if (left < heap.length && worseGlobal(heap[left], heap[worst])) worst = left;
      if (right < heap.length && worseGlobal(heap[right], heap[worst])) worst = right;
      if (worst === index) break;
      swap(index, worst);
      index = worst;
    }
  };
  return {
    offer(value) {
      if (limit <= 0) return;
      if (heap.length < limit) { heap.push(value); up(heap.length - 1); return; }
      if (!betterGlobal(value, heap[0])) return;
      heap[0] = value;
      down(0);
    },
    values() {
      return heap.sort((a, b) => b.refs - a.refs || (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
    },
  };
}
function namedReferenceCount(stats, address) {
  // Legacy findGlobals() used ProgramIndex.refSitesTo(addr, 8n, 200).length.
  // The producer artifact stores exact target counts, so reproduce that range
  // count without touching ProgramIndex.refTo again.
  if (!stats?.counts) return 0;
  const start = BigInt(address);
  let refs = 0;
  for (let offset = 0n; offset < 8n && refs < 200; offset++) {
    refs += Number(stats.counts.get((start + offset).toString())?.refs || 0);
  }
  return Math.min(200, refs);
}

function exactGlobalAddress(value) {
  if (typeof value !== 'bigint' && typeof value !== 'string' && typeof value !== 'number') return null;
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value === 'string' && !value.trim()) return null;
  try { const address = BigInt(value); return address >= 0n ? address : null; } catch { return null; }
}

export function mergeGlobals(named, stats, limit = 400) {
  const cap = Math.max(0, Math.floor(Number(limit) || 0));
  const namedRows = [];
  const seen = new Set();

  // Preserve legacy membership semantics: named globals occupy the first slots
  // before unnamed hot targets are admitted. Only the expensive unnamed tail is
  // selected with a bounded heap.
  for (const row of (named || [])) {
    if (namedRows.length >= cap) break;
    const addr = exactGlobalAddress(row?.addr);
    if (addr == null) continue;
    const key = addr.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    namedRows.push({ ...row, addr, refs:namedReferenceCount(stats, addr) });
  }

  const hot = boundedTopGlobals(Math.max(0, cap - namedRows.length));
  if (stats?.counts && namedRows.length < cap) {
    for (const hit of stats.counts.values()) {
      const addr = exactGlobalAddress(hit?.addr);
      if (addr == null || !Number.isSafeInteger(hit.refs) || hit.refs < 2) continue;
      const key = addr.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      hot.offer({
        addr,
        name:null,
        readable:'off_' + addr.toString(16).toUpperCase(),
        region:hit.region,
        refs:hit.refs,
        named:false,
      });
    }
  }
  return [...namedRows, ...hot.values()]
    .sort((a, b) => b.refs - a.refs || (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
}

function renderRows(app, sheet, host, rows, { pending = false, complete = true, reason = null, labels = null } = {}) {
  host.replaceChildren();
  host.append(el('div', 'hint', pending
    ? pick(
      '参照数を集計しています。',
      'Counting references…',
    )
    : complete
      ? pick('参照頻度まで確認済みです。', 'Reference counts are complete.')
      : pick('参照数は確認できた範囲のみ表示しています。', 'Reference counts are partial.')));
  if (!pending && !complete && reason) {
    const info = el('details', 'ui-status-details');
    info.append(el('summary', null, pick('コピー用の情報', 'Technical details')), el('pre', 'mono', reason));
    host.append(info);
  }

  if (!rows.length) {
    host.append(noteBox(pending
      ? pick('名前付きグローバルはまだ見つかっていません。', 'No named globals found yet.')
      : pick(
        '解析済みの範囲にグローバル変数はありません。',
        'No globals found (absence is not guaranteed when unanalysed ranges remain).',
      )));
    return;
  }

  const rowsList = list();
  for (const global of rows.slice(0, 300)) {
    const initial = labels?.get(global.addr);
    rowsList.append(tapRow(global.readable || global.name || ('off_' + global.addr.toString(16).toUpperCase()), {
      mono:true,
      sub:addrHex(global.addr) + '  ·  ' + (global.region || '')
        + (initial != null ? pick('  ·  初期値：', '  ·  Initial value: ') + initial
          : pending ? '' : pick('  ·  初期値：不明', '  ·  Initial value: unknown'))
        + (pending
          ? pick('  ·  参照数を集計中', '  ·  counting references')
          : (global.refs != null
            ? pick('  ·  ' + global.refs + ' か所から参照', '  ·  ' + global.refs + ' refs')
            : pick('  ·  参照数未集計', '  ·  refs unavailable'))),
      onTap:() => { sheet.close(); app.goToAddress(global.addr, { announce:true }); },
    }));
  }
  host.append(rowsList);
}

export function showGlobals(app) {
  const controller = new AbortController();
  const sheet = new Sheet(pick('グローバル変数', 'Global variables'), { size: 'inspector', onClose:() => controller.abort('globals-sheet-closed') });
  const host = el('div');
  sheet.body.append(host);
  const regions = app.store.get('regions') || [];

  // Named data is cheap and useful before the shared ProgramIndex is ready.
  const named = findGlobals(app.symbols, null, regions, { limit:400 });
  renderRows(app, sheet, host, named, { pending:true, complete:false });

  const initialGen = app?.backend?.gen;
  const initialFile = app?.store?.get?.('fileInfo');
  const slice = app.store.get('sliceIndex');
  const isCurrentBinary = () => app?.backend?.gen === initialGen && app?.store?.get?.('fileInfo') === initialFile
    && app.store.get('sliceIndex') === slice;
  (async () => {
    try {
      const program = await app.ensureProgram?.({ signal:controller.signal, priority:'user-visible' });
      if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
      const stats = program
        ? await globalReferenceStats(program, regions, { signal:controller.signal })
        : { complete:false, reason:pick('索引がまだ準備されていません。', 'ProgramIndex not ready') };
      if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
      // REG-GLOBAL-INITIAL-ID: file-backed initial contents are independent
      // of reference counts. A missing program must not hide a known value.
      const rows = program ? mergeGlobals(named, stats) : named;
      const labels = await globalSlotLabels(app, rows, controller.signal).catch(error => {
        recordFallback('globals:slot-read', error);
        return null;
      });
      if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
      renderRows(app, sheet, host, rows, { complete:stats.complete, reason:stats.reason, labels });
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted || !isCurrentBinary()) return;
      if (sheet.root.isConnected) renderRows(app, sheet, host, named, { complete:false, reason:error?.message || pick('参照集計に失敗', 'Reference aggregation failed') });
    }
  })();

  return sheet;
}
