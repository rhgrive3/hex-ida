/*
 * Investigation report: one shareable file (HTML or Markdown) with what the
 * user found and changed. Only recorded facts are written; nothing is inferred.
 */
import { getCanonicalCounts } from './canonical-counts.js';
import { unknownResult, verdictCertainty } from './unknown-result-display.js';
import { recordFallback } from '../core/wasm-telemetry.js';
import { cachedProductStrings, canonicalClaimFields, canonicalClaimVerdict, isUnmappedFileRegion, reportHasGaps } from '../analysis/query/product-surface.js';
import { goalLabel } from '../goals.js';
import { savedPlace } from './auto-report-view.js';
import { libraryInfoAt, isFoldable } from '../analysis/library-code.js';

const PIN_VERDICTS = {
  confirmed: ['確認済み', 'Confirmed'],
  likely: ['可能性が高い', 'Likely'],
  ambiguous: ['候補あり', 'Ambiguous'],
};

const VERDICT_TEXT = {
  ...PIN_VERDICTS,
  contradicted: ['矛盾あり', 'Contradicted'],
  supported: ['裏付けあり', 'Supported'],
  inconclusive: ['結論なし', 'Inconclusive'],
  unknown: ['不明', 'Unknown'],
};

// REG-DEVICE-REPORT-12 (tests/investigation-report.test.mjs): limit reads
// before filtering sparse indexes or escaping binary strings. The user's
// own notes and patch bytes have separate tables and do not use these caps.
const FUNCTION_LIMIT = 1024;
const STRING_LIMIT = 256;
const STRING_SAMPLE = 1024;
const FINDING_LIMIT = 100;
const CAPTION_LIMIT = 256;
function caption(value) {
  if (typeof value !== 'string') return '';
  return value.length > CAPTION_LIMIT ? value.slice(0, CAPTION_LIMIT).replace(/[\uD800-\uDBFF]$/, '') + '…' : value;
}
function address(value) {
  if (typeof value === 'string' && (value.length > 32 || !/^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(value.trim()))) return null;
  if (typeof value !== 'string' && typeof value !== 'bigint' && !Number.isSafeInteger(value)) return null;
  const addr = toBig(value);
  return addr != null && addr >= 0n && addr <= 0xFFFFFFFFFFFFFFFFn ? addr : null;
}

function toBig(value) {
  if (typeof value === 'bigint') return value;
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  try { return BigInt(value); } catch { return null; }
}
const hex = (value) => {
  const big = toBig(value);
  return big == null ? '' : '0x' + big.toString(16).toUpperCase();
};
const bytesHex = (bytes) => Array.from(bytes || [], (b) => Number(b).toString(16).padStart(2, '0').toUpperCase()).join(' ');

function nameAt(app, addr, savedName = '', indexRow = null) {
  try {
    const sym = app?.symbols?.nameAt?.(addr);
    if (sym) {
      // REG-RESULT-COUNT: the same signature match shown as a suggestion
      // on Evidence used to become an unqualified symbol in the export.
      const origin = app.symbols.nameEvidence?.(addr);
      if (origin?.confirmed !== true && origin?.manual !== true
          && ['hexsig', 'hexsig-masked', 'hexsig-struct'].includes(origin?.source)) {
        if (indexRow) indexRow.inferred = caption(sym);
        return savedName || `sub_${addr.toString(16).toUpperCase()}`;
      }
      return sym;
    }
    const sem = app?.v6Workbench?.getSemanticName?.(addr);
    // REG-DEVICE-REPORT-15: a low-confidence label describes a missing
    // role. Export an address-based identifier for unnamed functions.
    const semName = sem?.nameEn || sem?.naming?.nameEn
      || (sem?.confidence !== 'low' && sem?.labelJa)
      || (sem?.naming?.confidence !== 'low' && sem?.naming?.labelJa);
    // REG-REPORT-GUESSES (tests/investigation-report.test.mjs): two
    // processData guesses need distinct sub_A / sub_B anchors in the index.
    if (semName && indexRow) indexRow.inferred = caption(semName);
    else if (semName) return semName;
    return savedName || `sub_${addr.toString(16).toUpperCase()}`;
  } catch {
    return savedName || hex(addr);
  }
}

function reasonText(reason) {
  if (reason == null) return '';
  if (typeof reason === 'string') return reason;
  if (typeof reason.label === 'string' && reason.label) return reason.label;
  if (typeof reason.text === 'string' && reason.text) return reason.text;
  if (typeof reason.detail === 'string' && reason.detail) return reason.detail;
  if (reason.detail && typeof reason.detail === 'object') {
    const d = reason.detail;
    const concrete = caption(d.text || d.string || d.name || d.field || d.fromName || d.toName || d.vendor || d.algo);
    const base = caption(reason.code || reason.kind);
    if (concrete && base) return `${base}: ${concrete}`;
    if (concrete) return concrete;
  }
  return caption(reason.kind || reason.code);
}

function targetOf(app, pin) {
  const top = pin?.top || null;
  if (!top) return null;
  if (top.kind === 'field' && top.className && top.field) {
    return { kind: 'field', label: `${caption(top.className)}.${caption(top.field.name).replace(/^_/, '') || '?'}`, addr: null };
  }
  const place = savedPlace(top);
  if (place) return { kind:'location', label:place.label, addr:place.addr };
  const addr = address(top.addr ?? top.function ?? top.address ?? top.functionAddr);
  if (addr == null) return null;
  return { kind: 'function', label: top.name || nameAt(app, addr), addr };
}

// REG-DEVICE-REPORT-12B (tests/investigation-report.test.mjs): the menu can
// open during the first string batch. Never launch or cancel work for export,
// and never finish a delayed download against a different binary or slice.
export async function waitForReportStrings(app, timeoutMs = 1500) {
  const file = app.store.get('fileInfo');
  const slice = app.store.get('sliceIndex');
  const backend = app.backend;
  const gen = backend?.gen;
  let timer;
  try {
    await Promise.race([app.stringsBusy, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  } catch {
    recordFallback('investigation-report:strings-unavailable');
  } finally {
    clearTimeout(timer);
  }
  return !app.store.get('fileLoading') && file === app.store.get('fileInfo')
    && slice === app.store.get('sliceIndex') && backend === app.backend && gen === backend?.gen;
}

function referenced(item) {
  return item?.status === 'referenced' || (Array.isArray(item?.users) && item.users.length > 0);
}

function stringAddress(item) {
  const addr = address(item?.addr ?? item?.address);
  if (item?.address != null && item?.addr != null && addr !== address(item.address)) return null;
  return addr;
}

function collectIndex(app, { recorded, references, partialReferences }) {
  const starts = app?.symbols?.funcs;
  const hasFunctions = Array.isArray(starts) || starts instanceof BigUint64Array;
  const index = app?.stringIndex ?? app?.store?.get?.('strings') ?? app?.strings;
  const complete = index?.complete !== false && !index?.truncated;
  let source = Array.isArray(index) ? { rows: index, total: index.length, complete } : null;
  const cached = cachedProductStrings(app, STRING_SAMPLE, !!source?.total && complete);
  if (cached && (!source?.total || (!complete && (cached.total > source.total || cached.complete)))) source = cached;
  if (!hasFunctions && !source && !recorded.length && !partialReferences) return null;
  const functions = [];
  const strings = [];
  const counts = getCanonicalCounts(app).functions;
  let partialFunctions = counts.certainty === 'unknown' || (hasFunctions && counts.discovered !== starts.length);
  let partialStrings = partialReferences || !source?.complete || (!!cached?.matches.length && !cached.complete);
  for (let i = 0; hasFunctions && i < Math.min(starts.length, FUNCTION_LIMIT); i++) {
    const addr = address(starts[i]);
    if (addr == null) { partialFunctions = true; continue; }
    const row = { addr, text: '' };
    row.text = caption(nameAt(app, addr, '', row));
    functions.push(row);
  }
  // Place already recorded references and Explorer hits before a bounded
  // sample. A function's deep-analysis text carries no string address.
  const seen = new Set();
  const add = (item, allowTextOnly = false) => {
    if (item?.region?.stringMetadata || isUnmappedFileRegion(item?.region)) return;
    const addr = stringAddress(item);
    const textOnly = allowTextOnly && typeof item === 'string';
    const text = caption(textOnly ? item : item?.text);
    if ((addr == null && !textOnly) || !text) { partialStrings = true; return; }
    const key = JSON.stringify([addr?.toString(), text]);
    if (seen.has(key) || seen.size > STRING_LIMIT) return;
    seen.add(key);
    if (strings.length < STRING_LIMIT) strings.push({ addr, text });
  };
  const ordinary = [];
  for (let i = 0; source && i < Math.min(source.rows.length, STRING_SAMPLE); i++) {
    const item = source.rows[i];
    const matched = typeof item?.text === 'string' && item.text.length <= CAPTION_LIMIT
      && references.get(stringAddress(item))?.has(item.text);
    if (referenced(item) || matched) recorded.push(item);
    else ordinary.push(item);
  }
  // REG-DEVICE-REPORT-12C (tests/investigation-report.test.mjs): either
  // source can fill all 256 rows. Share the slots, then use any remaining
  // space for the longer list. Duplicates still consume only one slot.
  const matches = cached?.matches || [];
  // Each source gets one new, valid string per turn. A duplicate or
  // malformed reference must not push later evidence out of the report.
  const take = (rows, i, allowTextOnly) => {
    const before = seen.size;
    while (i < rows.length && seen.size === before) add(rows[i++], allowTextOnly);
    return i;
  };
  let r = 0, m = 0;
  while (r < recorded.length || m < matches.length) {
    r = take(recorded, r, true);
    m = take(matches, m, false);
  }
  const prioritized = strings.length > 0;
  for (const item of ordinary) add(item);
  const total = source?.total ?? (strings.length ? seen.size : null);
  return {
    functions: { rows: functions, total: hasFunctions ? counts.discovered : null, partial: !!partialFunctions, limit: FUNCTION_LIMIT },
    strings: { rows: strings, total, partial: !!partialStrings, limit: STRING_LIMIT,
      prioritized, omitted: seen.size > STRING_LIMIT || source?.total > STRING_SAMPLE },
  };
}

function collectFindings(app) {
  const out = [];
  const pins = [];
  const report = app?.autoReport?.report;
  let partial = reportHasGaps(report);
  // REG-DEVICE-REPORT-12E: keep bounded input reads, but share one
  // output allowance. Two claim IDs can have the same visible caption.
  const append = row => {
    if (out.length >= FINDING_LIMIT) { partial = true; return; }
    out.push(row);
  };
  const valid = item => {
    // REG-DEVICE-REPORT-12C (tests/investigation-report.test.mjs): an
    // address of "garbage" must not turn into an addressless confirmation.
    // A pin's .function can be a nested alternative, not an address (#2528).
    const locations = [item.addr, item.address, item.functionAddr, item.top?.addr,
      item.top?.address, item.top?.functionAddr, item.top?.function];
    if (!item.top || typeof item.function !== 'object') locations.push(item.function);
    if (locations.some(value => value != null && address(value) == null)) {
      partial = true;
      return false;
    }
    // The canonical validator checks each evidence ID. Decline oversized
    // imported lists rather than validate only a prefix and claim success.
    if (item?.evidenceIds?.length > 256 || !canonicalClaimFields(item)) {
      partial = true;
      return false;
    }
    return true;
  };
  const recorded = [];
  const references = new Map();
  let partialReferences = false;
  const remember = strings => {
    // At most 16 entries per bounded input row. collectIndex applies
    // the shared string limit after validation and deduplication.
    if (!Array.isArray(strings)) return;
    if (strings.length > 16) partialReferences = true;
    recorded.push(...strings.slice(0, 16));
  };
  const push = (goal, pin) => {
    // #9993: only recorded verdict categories belong in findings.
    if (!goal || !pin?.top || typeof pin.verdict !== 'string' || !Object.hasOwn(PIN_VERDICTS, pin.verdict)) return;
    const target = targetOf(app, pin);
    if (!target) return;
    // A pin may appear in several lists. Compare its original identifiers
    // before shortening captions. Legacy findings are individual occurrences,
    // even when they have the same category, address and display text.
    remember(pin.top.strings);
    // A free query can be a raw string or a parsed goal. Its shared
    // "free" tag identifies neither the query nor its representation.
    const goalText = typeof goal === 'string' ? goal : goalLabel(goal) || goal.text || goal.id;
    const goalId = goal.id;
    const claimId = (pin.claimId ?? pin.id ?? pin.key)?.trim();
    // For an identified claim the address survives a rename or a new
    // verdict. Legacy pins retain the original displayed-target key.
    const identity = [
      goalId && goalId !== 'free' ? goalId : goalText,
      claimId, target.kind, target.addr, claimId && target.addr != null ? null : caption(target.label),
    ];
    if (pins.some(previous => previous.every((value, i) => value === identity[i]))) return;
    if (out.length < FINDING_LIMIT) pins.push(identity);
    target.label = caption(target.label);
    const label = caption(goalText);
    const reasons = pin.top.reasons || pin.reasons, place = savedPlace(pin.top);
    append({
      goal: label,
      verdict: pin.verdict,
      target,
      reasons: place ? [] : Array.isArray(reasons) ? reasons.slice(0, 12).map(reasonText).map(caption).filter(Boolean).slice(0, 3) : [],
      ...(place && { saved:{ key:caption(pin.top.savedAs), write:place.write, storeCall:place.storeCall } }),
    });
  };
  const ctx = app?.lastGoalContext;
  if (ctx?.goal && ctx?.pinpoint && valid(ctx.pinpoint)) push(ctx.goal, ctx.pinpoint);
  remember(ctx?.candidate?.strings);
  const visit = (rows, add) => {
    if (!Array.isArray(rows)) return;
    if (rows.length > FINDING_LIMIT) {
      partial = true;
      partialReferences = true;
    }
    for (const item of rows.slice(0, FINDING_LIMIT)) if (item && valid(item)) add(item);
  };
  visit(report?.goals, g => {
    if (g.pinned && valid(g.pinned)) push(g.goal, g.pinned);
    remember(g.best?.strings);
  });
  visit(report?.pinned, pin => push(pin.goal, pin));
  visit(report?.confirmed, pin => push(pin.goal, pin));
  visit(report?.findings ?? report?.results, item => {
    const goal = caption(item.title || item.label || item.id);
    const label = caption(item.text || item.name);
    if (!goal && !label) return;
    // REG-DEVICE-REPORT-12D (tests/investigation-report.test.mjs): a
    // referenced constant's text can be a generated description. Only
    // prioritize matching indexed literals, never emit the finding as one.
    // Skip oversized keys so matching never hashes unbounded input.
    const addr = stringAddress(item);
    if (addr != null && referenced(item) && typeof item.text === 'string' && item.text.length <= CAPTION_LIMIT
        && !item.region?.stringMetadata && !isUnmappedFileRegion(item.region)) {
      if (!references.has(addr)) references.set(addr, new Set());
      references.get(addr).add(item.text);
    }
    append({
      goal, verdict: canonicalClaimVerdict(item),
      target: { label, addr: address(item.top?.addr ?? item.top?.address ?? item.top?.functionAddr
        ?? item.top?.function ?? item.addr ?? item.address ?? item.functionAddr ?? item.function) },
      reasons: [item.status, item.summary || item.description || item.detail].map(caption).filter(Boolean),
    });
  });
  if (Array.isArray(report?.deep)) {
    if (report.deep.length > FINDING_LIMIT) partialReferences = true;
    for (const fn of report.deep.slice(0, FINDING_LIMIT)) remember(fn?.strings);
  }
  return { rows: out, partial, recorded, references, partialReferences };
}

function collectFunctions(app) {
  const rows = new Map();
  const row = (addrLike) => {
    const addr = toBig(addrLike);
    if (addr == null) return null;
    const key = addr.toString();
    if (!rows.has(key)) rows.set(key, { addr, userName: null, comment: null, bookmark: null, patched: false });
    return rows.get(key);
  };
  const notes = app?.notes;
  try { for (const entry of notes?.nameEntries?.() || []) { const r = row(entry.addr); if (r) r.userName = entry.name; } } catch { recordFallback('investigation-report:catch_L99'); }
  try { for (const [k, v] of notes?.comments || []) { const r = row(k); if (r && v) r.comment = String(v); } } catch { recordFallback('investigation-report:catch_L100'); }
  try {
    for (const bm of app?.bookmarks?.list?.() || []) {
      const r = row(bm?.addr);
      if (!r) continue;
      // BookmarkStore uses a single tag; imported bookmarks can also carry a list.
      const tags = Array.isArray(bm.tags) ? bm.tags.slice() : [];
      if (bm.tag != null) tags.push(bm.tag);
      r.name = typeof bm.name === 'string' ? bm.name.trim() : '';
      r.bookmark = {
        note: bm.note ? String(bm.note) : '',
        tags: [...new Set(tags.map(value => String(value ?? '').trim()).filter(Boolean))],
      };
    }
  } catch { recordFallback('investigation-report:catch_L106'); }
  try { for (const p of app?.patches?.list?.() || []) { if (!p || typeof p !== 'object') continue; const r = row(p.addr); if (r) r.patched = true; } } catch { recordFallback('investigation-report:catch_L107'); }
  return [...rows.values()]
    .map((r) => {
      const lib = libraryInfoAt(app, r.addr);
      return { ...r, name: r.userName || nameAt(app, r.addr, r.name), library: isFoldable(lib) ? lib.vendor : null };
    })
    .sort((a, b) => (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0));
}

function collectPatches(app) {
  try {
    return (app?.patches?.list?.() || [])
      .filter((p) => p && typeof p === 'object')
      .map((p) => ({
        offset: toBig(p.offset), addr: toBig(p.addr), before: bytesHex(p.before), after: bytesHex(p.after), label: p.label ? String(p.label) : (p.text ? String(p.text) : ''),
      }));
  } catch { return []; }
}

/** @param {any} app @param {any} [opts] */
export function collectReport(app, opts = {}) {
  const { now, includeIndex = true } = (opts && typeof opts === 'object') ? opts : {};
  const safeNow = (now instanceof Date && Number.isFinite(now.getTime())) ? now : new Date();
  const info = app?.store?.get?.('fileInfo') || {};
  const sliceIndex = app?.store?.get?.('sliceIndex');
  const findings = collectFindings(app);
  const slice = Array.isArray(info.slices) ? info.slices[sliceIndex] : null;
  return {
    file: {
      name: String(info.name || info.fileName || ''),
      format: String(info.format || info.formatName || slice?.info?.format || ''),
      architecture: String(app?.store?.get?.('architecture') || slice?.capability?.architecture || ''),
      size: info.size != null && Number.isFinite(Number(info.size)) ? Number(info.size) : null,
    },
    generatedAt: safeNow.toISOString(),
    findings: findings.rows,
    partialFindings: findings.partial,
    index: includeIndex ? collectIndex(app, findings) : null,
    functions: collectFunctions(app),
    patches: collectPatches(app),
  };
}

// Both download formats use the same row counts, limits and coverage notes.
function indexSections(index, ja) {
  if (!index) return [];
  const sections = [];
  const add = (section, title, column, unavailable) => {
    const notes = [];
    const count = section.total == null ? '' : ` (${section.rows.length})`;
    const rows = section.rows.map(row => row.inferred
      ? { ...row, text: row.text + L(`（推定名：${row.inferred}）`, ` (inferred name: ${row.inferred})`, ja) }
      : row);
    sections.push({ heading: title + count, column, notes, rows });
    if (section.partial) notes.push(L('索引は一部のみです。総件数は不明です。', 'Partial index. Total: Unknown.', ja));
    if (section.partial && section.total > section.limit) notes.push(L(
      `取得済みの索引 ${section.total} 件から最大 ${section.limit} 件を掲載しています。`,
      `Showing up to ${section.limit} of ${section.total} recorded index entries.`, ja));
    if (section.total == null) { notes.push(unavailable); return; }
    if (section.prioritized && section.omitted) notes.push(L(
      `記録された文字列と検索結果を優先し、最大 ${section.limit} 件を掲載しています。`,
      `Limited to ${section.limit} strings, with recorded references and search matches first.`, ja));
    else if (!section.partial && section.total > section.limit && section.omitted !== false) notes.push(L(
      `索引 ${section.total} 件のうち先頭 ${section.limit} 件が対象です。`,
      `Limited to the first ${section.limit} of ${section.total} index entries.`, ja));
  };
  add(index.functions, L('関数', 'Functions', ja), L('名前', 'Name', ja),
      L('関数の索引はまだありません。', 'The function index is not available yet.', ja));
  add(index.strings, L('文字列', 'Strings', ja), L('文字列', 'Text', ja),
      L('「索引」の「文字列」を開いてから再度書き出してください。', 'Open Strings in Explorer, then export again.', ja));
  return sections;
}

function L(ja, en, isJa) { return isJa ? ja : en; }
const findingReasons = (f, ja) => !f.saved ? f.reasons : [
  f.saved.key && L(`「${f.saved.key}」として保存される値`, `Saved as "${f.saved.key}"`, ja),
  f.saved.write && L(`書き込む命令: ${f.saved.write}`, `Writing instruction: ${f.saved.write}`, ja),
  f.saved.storeCall && L(`保存する処理を呼ぶ命令: ${f.saved.storeCall}`, `Calls the code that stores it: ${f.saved.storeCall}`, ja)].filter(Boolean);

function reportVerdict(verdict, ja) {
  const label = typeof verdict === 'string' && Object.hasOwn(VERDICT_TEXT, verdict)
    ? L(...VERDICT_TEXT[verdict], ja) : L('未確認', 'Unverified', ja);
  if (verdictCertainty(verdict) !== 'unknown' || verdict === 'unknown' || verdict === 'contradicted' || verdict === 'ambiguous') return label;
  return label + ' · ' + unknownResult((j, e) => L(j, e, ja));
}

// REG-UI-EMPTY-REPORT (found by using the app: Export report on a freshly
// opened ELF wrote only the file header and "Nothing recorded yet.", which read
// as a broken export). The report holds what the user records, by design, so
// an empty one says what fills it.
/** @type {[string, string]} */
const EMPTY_REPORT_TEXT = [
  '記録はまだありません。調査の結論、付けた名前・コメント・ブックマーク、パッチがここに書き出されます。',
  'Nothing recorded yet. Investigation findings, the names, comments and bookmarks you add, and patches are written here.',
];

/** @param {any} model @param {any} [opts] */
export function reportMarkdown(model, opts = {}) {
  const { ja = true } = (opts && typeof opts === 'object') ? opts : {};
  model = (model && typeof model === 'object') ? model : {};
  const file = (model.file && typeof model.file === 'object') ? model.file : {};
  const findings = Array.isArray(model.findings) ? model.findings : [];
  const functions = Array.isArray(model.functions) ? model.functions : [];
  const patches = Array.isArray(model.patches) ? model.patches : [];
  model = { ...model, file, findings, functions, patches, generatedAt: model.generatedAt ?? '' };
  const singleLine = (s) => String(s ?? '').replace(/\r\n|[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ');
  // REG-DEVICE-REPORT-12B: GFM renders ~~state~~ as deleted text and
  // decodes &copy; unless both the delimiter and entity opener are escaped.
  const md = (s) => singleLine(s).replace(/&(?=[#a-zA-Z])/g, '&amp;').replace(/[~\\`*_[\]<>|#()!]/g, (c) => '\\' + c);
  const mdCode = (s) => singleLine(s).replace(/`/g, "'").replace(/\|/g, '\\|');
  const out = [];
  out.push(`# ${md(model.file.name || 'Hex')} — ${L('調査レポート', 'Investigation report', ja)}`);
  out.push('');
  out.push(`- ${L('形式', 'Format', ja)}: ${md([model.file.format, model.file.architecture].filter(Boolean).join(' · ') || L('不明', 'Unknown', ja))}`);
  if (model.file.size != null) out.push(`- ${L('サイズ', 'Size', ja)}: ${model.file.size.toLocaleString()} bytes`);
  out.push(`- ${L('作成', 'Created', ja)}: ${md(model.generatedAt)}`);
  if (model.findings.length || model.index || model.partialFindings) {
    out.push('', `## ${L('調べた結果', 'Findings', ja)}`, '');
    if (!model.findings.length && !model.partialFindings) out.push(L('調査結果はまだ記録されていません。', 'No findings recorded yet.', ja));
    if (model.partialFindings) out.push(L('調査結果は一部のみです。総件数は不明です。', 'Partial findings only. Total: Unknown.', ja), '');
  }
  if (model.findings.length) {
    if (findings.some(f => f.verdict === 'ambiguous')) out.push(L('「候補あり」の場合、答えは不明です。', 'Ambiguous findings have no single answer. Answer: Unknown.', ja), '');
    out.push(`| ${L('目的', 'Goal', ja)} | ${L('答え', 'Answer', ja)} | ${L('判定', 'Verdict', ja)} | ${L('根拠', 'Evidence', ja)} |`, '|---|---|---|---|');
    for (const f of model.findings) {
      const target = f.target.addr != null ? `${md(f.target.label)} (\`${hex(f.target.addr)}\`)` : md(f.target.label);
      out.push(`| ${md(f.goal)} | ${target} | ${reportVerdict(f.verdict, ja)} | ${findingReasons(f, ja).map(md).join(' / ')} |`);
    }
  }
  if (model.functions.length) {
    out.push('', `## ${L('名前とメモ', 'Names and notes', ja)}`, '');
    out.push(`| ${L('アドレス', 'Address', ja)} | ${L('名前', 'Name', ja)} | ${L('メモ', 'Note', ja)} |`, '|---|---|---|');
    for (const f of model.functions) {
      const note = [f.comment, f.bookmark?.note, f.bookmark?.tags?.length ? `#${f.bookmark.tags.join(' #')}` : '', f.patched ? L('パッチあり', 'patched', ja) : '', f.library ? `${L('ライブラリ', 'library', ja)}: ${f.library}` : '']
        .filter(Boolean).map(md).join(' / ');
      out.push(`| \`${hex(f.addr)}\` | ${md(f.name)}${f.bookmark ? ' ★' : ''} | ${note} |`);
    }
  }
  if (model.patches.length) {
    out.push('', `## ${L('パッチ', 'Patches', ja)}`, '');
    out.push(`| ${L('アドレス', 'Address', ja)} | ${L('ファイル位置', 'File offset', ja)} | ${L('元', 'Before', ja)} | ${L('後', 'After', ja)} | ${L('メモ', 'Label', ja)} |`, '|---|---|---|---|---|');
    for (const p of model.patches) out.push(`| \`${hex(p.addr)}\` | \`${hex(p.offset)}\` | \`${mdCode(p.before)}\` | \`${mdCode(p.after)}\` | ${md(p.label)} |`);
  }
  for (const { heading, column, notes, rows } of indexSections(model.index, ja)) {
    out.push('', '## ' + heading, '');
    for (const note of notes) out.push(note, '');
    if (rows.some(row => row.addr == null)) out.push(L('「—」はアドレス不明を示します。', 'A dash (—) means address: Unknown.', ja), '');
    if (!rows.length) continue;
    out.push(`| ${L('アドレス', 'Address', ja)} | ${column} |`, '|---|---|');
    for (const row of rows) {
      const location = row.addr == null ? '—' : '`' + hex(row.addr) + '`';
      out.push(`| ${location} | ${md(row.text)} |`);
    }
  }
  if (!model.index && !model.partialFindings && !model.findings.length && !model.functions.length && !model.patches.length) out.push('', md(L(EMPTY_REPORT_TEXT[0], EMPTY_REPORT_TEXT[1], ja)));
  out.push('');
  return out.join('\n');
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** @param {any} model @param {any} [opts] */
export function reportHtml(model, opts = {}) {
  const { ja = true } = (opts && typeof opts === 'object') ? opts : {};
  model = (model && typeof model === 'object') ? model : {};
  const file = (model.file && typeof model.file === 'object') ? model.file : {};
  const findings = Array.isArray(model.findings) ? model.findings : [];
  const functions = Array.isArray(model.functions) ? model.functions : [];
  const patches = Array.isArray(model.patches) ? model.patches : [];
  model = { ...model, file, findings, functions, patches, generatedAt: model.generatedAt ?? '' };
  const title = `${model.file.name || 'Hex'} — ${L('調査レポート', 'Investigation report', ja)}`;
  const table = (heads, rows) => `<div class="t"><table><thead><tr>${heads.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  const parts = [];
  parts.push(`<h1>${esc(title)}</h1>`);
  parts.push(`<p class="meta">${esc([model.file.format, model.file.architecture].filter(Boolean).join(' · ') || L('不明', 'Unknown', ja))}${model.file.size != null ? ` · ${esc(model.file.size.toLocaleString())} bytes` : ''} · ${esc(model.generatedAt)}</p>`);
  if (model.findings.length || model.partialFindings) {
    parts.push(`<h2>${esc(L('調べた結果', 'Findings', ja))}</h2>`);
    if (model.partialFindings) parts.push(`<p>${L('調査結果は一部のみです。総件数は不明です。', 'Partial findings only. Total: Unknown.', ja)}</p>`);
  }
  if (model.findings.length) {
    if (findings.some(f => f.verdict === 'ambiguous')) parts.push(`<p>${L('「候補あり」の場合、答えは不明です。', 'Ambiguous findings have no single answer. Answer: Unknown.', ja)}</p>`);
    parts.push(table([L('目的', 'Goal', ja), L('答え', 'Answer', ja), L('判定', 'Verdict', ja), L('根拠', 'Evidence', ja)], model.findings.map((f) => {
      return `<tr><td>${esc(f.goal)}</td><td>${esc(f.target.label)}${f.target.addr != null ? ` <code>${esc(hex(f.target.addr))}</code>` : ''}</td><td><span class="v v-${esc(f.verdict)}" data-certainty="${verdictCertainty(f.verdict)}">${esc(reportVerdict(f.verdict, ja))}</span></td><td>${findingReasons(f, ja).map(esc).join('<br>')}</td></tr>`;
    })));
  }
  if (model.functions.length) {
    parts.push(`<h2>${esc(L('名前とメモ', 'Names and notes', ja))}</h2>`);
    parts.push(table([L('アドレス', 'Address', ja), L('名前', 'Name', ja), L('メモ', 'Note', ja)], model.functions.map((f) => {
      const tags = f.bookmark?.tags?.length ? `<span class="tag">#${f.bookmark.tags.map(esc).join(' #')}</span>` : '';
      const extra = [f.patched ? L('パッチあり', 'patched', ja) : '', f.library ? `${L('ライブラリ', 'library', ja)}: ${f.library}` : ''].filter(Boolean).map((x) => `<span class="tag">${esc(x)}</span>`).join(' ');
      const note = [f.comment, f.bookmark?.note].filter(Boolean).map((x) => `<div>${esc(x)}</div>`).join('');
      return `<tr><td><code>${esc(hex(f.addr))}</code></td><td>${esc(f.name)}${f.bookmark ? ' ★' : ''}</td><td>${note}${tags} ${extra}</td></tr>`;
    })));
  }
  if (model.patches.length) {
    parts.push(`<h2>${esc(L('パッチ', 'Patches', ja))}</h2>`);
    parts.push(table([L('アドレス', 'Address', ja), L('ファイル位置', 'File offset', ja), L('元', 'Before', ja), L('後', 'After', ja), L('メモ', 'Label', ja)], model.patches.map((p) => `<tr><td><code>${esc(hex(p.addr))}</code></td><td><code>${esc(hex(p.offset))}</code></td><td><code>${esc(p.before)}</code></td><td><code>${esc(p.after)}</code></td><td>${esc(p.label)}</td></tr>`)));
  }
  for (const { heading, column, notes, rows } of indexSections(model.index, ja)) {
    parts.push(`<h2>${esc(heading)}</h2>`);
    for (const note of notes) parts.push(`<p>${esc(note)}</p>`);
    if (rows.length) parts.push(table([L('アドレス', 'Address', ja), column], rows.map(row => {
      const location = row.addr == null ? L('不明', 'Unknown', ja) : `<code>${esc(hex(row.addr))}</code>`;
      return `<tr><td>${location}</td><td>${esc(row.text)}</td></tr>`;
    })));
  }
  if (!model.index && !model.partialFindings && !model.findings.length && !model.functions.length && !model.patches.length) parts.push(`<p>${esc(L(EMPTY_REPORT_TEXT[0], EMPTY_REPORT_TEXT[1], ja))}</p>`);
  const css = ':root{color-scheme:light dark;--fg:#1c2321;--bg:#f7f5ef;--line:#d9d5ca;--mut:#5f6b67;--acc:#1f6b57}'
    + '@media (prefers-color-scheme:dark){:root{--fg:#e6ece9;--bg:#101918;--line:#2a3633;--mut:#9aa8a3;--acc:#5cc2a3}}'
    + 'body{margin:0 auto;max-width:960px;padding:24px 16px;font:15px/1.6 system-ui,-apple-system,"Hiragino Sans",sans-serif;color:var(--fg);background:var(--bg)}'
    + 'h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:28px 0 8px}.meta{color:var(--mut);margin:0}'
    + '.t{overflow-x:auto}table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid var(--line)}'
    + 'th{font-size:13px;color:var(--mut);font-weight:600}code{font:13px ui-monospace,Menlo,monospace}'
    + '.tag{display:inline-block;font-size:12px;color:var(--mut);margin-right:6px}.v{font-weight:600}.v-confirmed{color:var(--acc)}'
    + '@media print{body{background:#fff;color:#000}}';
  return `<!doctype html>\n<html lang="${ja ? 'ja' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(title)}</title><style>${css}</style></head><body>${parts.join('\n')}</body></html>\n`;
}

export function reportFile(app, format = 'html', opts = {}) {
  const { ja = true, now } = /** @type {any} */ ((opts && typeof opts === 'object') ? opts : {});
  const model = collectReport(app, { now });
  const base = String(model.file.name || 'hex').replace(/[\u0000-\u001F\u007F]/g, '').replace(/[\\/:*?"<>|]+/g, '_').replace(/^\.+/, '').replace(/\.\.+/g, '_').trim() || 'hex';
  if (format === 'md') {
    return { name: `${base}-report.md`, blob: new Blob([reportMarkdown(model, { ja })], { type: 'text/markdown;charset=utf-8' }) };
  }
  return { name: `${base}-report.html`, blob: new Blob([reportHtml(model, { ja })], { type: 'text/html;charset=utf-8' }) };
}
