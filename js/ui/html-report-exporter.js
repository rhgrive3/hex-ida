/*
 * Offline-complete, searchable single-file HTML investigation report exporter.
 *
 * Pure ESM, zero external dependencies, strict CSP, XSS-safe escaping for all
 * dynamic text, 120ms debounced DOM textContent search, and UTF-8 byte-budget
 * truncation that always emits well-formed HTML.
 */

export const DEFAULT_MAX_HTML_BYTES = 16 * 1024 * 1024; // 16 MiB
const MINIMAL_REPORT = '<!DOCTYPE html><html lang="en"><head><title>Truncated</title></head><body>Truncated</body></html>';
export const MIN_HTML_REPORT_BYTES = MINIMAL_REPORT.length;
// G-05: only the exact emitted stylesheet and search script are authorized.
// Tests hash the UTF-8 bytes of both emitted blocks to detect hash drift.
export const HTML_REPORT_CSP = "default-src 'none'; base-uri 'none'; form-action 'none'; "
  + "style-src 'sha256-g+yk5oUXI2YdkMvbfMBSP9nxYgtl6zhwB25RmvQ31F0='; "
  + "script-src 'sha256-xVKR3zYlKPXcb2E56JkxYZ6RjPnXBXJuSZotrmGNJuw=';";

const HTML_ESCAPE_MAP = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
});

const HTML_ESCAPE_RE = /[&<>"']/g;

export function escapeHtml(value) {
  if (value == null) return '';
  return String(value).replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

export function utf8ByteLength(str) {
  const s = String(str ?? '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(s).length;
  }
  return Buffer.byteLength(s, 'utf8');
}

function formatAddress(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw === 'bigint') {
    return raw >= 0n ? `0x${raw.toString(16)}` : String(raw);
  }
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? `0x${raw.toString(16)}` : String(raw);
  }
  const s = String(raw).trim();
  if (!s) return '';
  if (/^0x[0-9a-f]+$/i.test(s)) return `0x${s.slice(2).toLowerCase()}`;
  if (/^\d+$/.test(s)) {
    try {
      return `0x${BigInt(s).toString(16)}`;
    } catch {
      return s;
    }
  }
  return s;
}

function toSafeCount(val, fallback = 0) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

function toEntries(collection) {
  if (!collection) return [];
  if (collection instanceof Map) {
    return Array.from(collection.entries()).map(([k, v]) => [String(k ?? ''), String(v ?? '')]);
  }
  if (Array.isArray(collection)) {
    const out = [];
    for (const item of collection) {
      if (Array.isArray(item) && item.length >= 2) {
        out.push([String(item[0] ?? ''), String(item[1] ?? '')]);
      }
    }
    return out;
  }
  if (typeof collection === 'object') {
    return Object.entries(collection).map(([k, v]) => [String(k ?? ''), String(v ?? '')]);
  }
  return [];
}

function normalizeFunctions(model) {
  const src = Array.isArray(model?.analysisFunctions) && model.analysisFunctions.length > 0
    ? model.analysisFunctions
    : (Array.isArray(model?.functions) ? model.functions : []);
  return src.map((fn) => {
    const address = formatAddress(fn?.address ?? fn?.va ?? '');
    const defaultName = address ? `sub_${address.replace(/^0x/i, '')}` : 'unnamed';
    const sizeVal = fn?.size != null && Number.isFinite(Number(fn.size)) && Number(fn.size) >= 0
      ? Math.trunc(Number(fn.size))
      : null;
    const callerCount = fn?.callerCount != null && Number.isFinite(Number(fn.callerCount)) && Number(fn.callerCount) >= 0
      ? Math.trunc(Number(fn.callerCount))
      : null;
    const calleeCount = fn?.calleeCount != null && Number.isFinite(Number(fn.calleeCount)) && Number(fn.calleeCount) >= 0
      ? Math.trunc(Number(fn.calleeCount))
      : null;
    return {
      address,
      name: String(fn?.name ?? defaultName),
      size: sizeVal,
      callerCount,
      calleeCount,
      isSdk: Boolean(fn?.isSdk),
      isTiny: Boolean(fn?.isTiny),
      sig: fn?.sig ? String(fn.sig) : '',
      comment: fn?.comment ? String(fn.comment) : '',
    };
  });
}

function normalizeClasses(model) {
  const src = Array.isArray(model?.classes) ? model.classes : [];
  return src.map((cls) => ({
    name: String(cls?.name ?? 'UnnamedClass'),
    kind: cls?.kind ? String(cls.kind) : '',
    vendor: cls?.vendor != null ? String(cls.vendor) : '',
    isSdk: Boolean(cls?.isSdk),
    methodCount: cls?.methodCount != null && Number.isFinite(Number(cls.methodCount)) && Number(cls.methodCount) >= 0
      ? Math.trunc(Number(cls.methodCount))
      : null,
    address: formatAddress(cls?.address ?? cls?.va ?? ''),
  }));
}

function normalizeFields(model) {
  const src = Array.isArray(model?.fields) ? model.fields : [];
  return src.map((f) => {
    let offsetStr = '';
    if (typeof f?.offset === 'number' && Number.isFinite(f.offset)) {
      offsetStr = f.offset >= 0 ? `0x${Math.trunc(f.offset).toString(16)}` : String(f.offset);
    } else if (f?.offset != null && f.offset !== '') {
      offsetStr = String(f.offset);
    }
    return {
      className: f?.className ? String(f.className) : '',
      name: String(f?.name ?? 'field'),
      offset: offsetStr,
      type: f?.type ? String(f.type) : '',
    };
  });
}

function normalizeNotes(model) {
  const notes = model?.notes ?? {};
  return {
    names: toEntries(notes.names),
    comments: toEntries(notes.comments),
    types: toEntries(notes.types),
  };
}

function normalizePseudocode(model) {
  return toEntries(model?.pseudocodeByAddr).map(([addr, code]) => ({
    address: formatAddress(addr) || addr,
    code: String(code ?? ''),
  }));
}

const REPORT_CSS = [
  ':root{color-scheme:light dark;--bg:#f8f9fb;--fg:#182026;--mut:#5c6b78;--card:#fff;--line:#dde3ea;--acc:#0f62fe;--code:#f1f4f8;--warn-bg:#fff4d6;--warn-fg:#6b4600}',
  '@media (prefers-color-scheme:dark){:root{--bg:#0f1419;--fg:#e6edf3;--mut:#8b9bb0;--card:#161d24;--line:#283440;--acc:#58a6ff;--code:#1d2630;--warn-bg:#332700;--warn-fg:#ffd27d}}',
  '*{box-sizing:border-box}body{margin:0;font:14px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}',
  'header{padding:20px 24px 12px;border-bottom:1px solid var(--line);background:var(--card)}',
  'h1{margin:0 0 6px;font-size:20px}h2{margin:24px 0 10px;font-size:16px}.meta{margin:0;color:var(--mut);font-size:12px}',
  '.bar{position:sticky;top:0;z-index:10;display:flex;flex-wrap:wrap;gap:10px;align-items:center;padding:10px 24px;background:var(--card);border-bottom:1px solid var(--line)}',
  '.bar input[type="search"]{flex:1 1 260px;min-width:180px;padding:7px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit}',
  '.bar label{font-size:12px;color:var(--mut);display:inline-flex;align-items:center;gap:5px;user-select:none}',
  '#hex-search-status{font-size:12px;color:var(--mut)}',
  'main{max-width:1180px;margin:0 auto;padding:16px 24px 48px}',
  '.kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:12px 0 20px}',
  '.kpi div{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}',
  '.kpi dt{font-size:11px;color:var(--mut);text-transform:uppercase}.kpi dd{margin:4px 0 0;font-size:18px;font-weight:600}',
  '.tbl{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:8px}',
  'table{width:100%;border-collapse:collapse}th,td{padding:7px 10px;text-align:left;vertical-align:top;border-bottom:1px solid var(--line);word-break:break-word}',
  'th{font-size:12px;color:var(--mut);font-weight:600;background:var(--code)}tr:last-child td{border-bottom:0}',
  'code,pre{font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}',
  'pre{margin:8px 0 0;padding:10px;overflow-x:auto;background:var(--code);border-radius:6px}',
  '.tag{display:inline-block;padding:1px 6px;margin-left:4px;font-size:11px;border-radius:4px;background:var(--code);color:var(--mut)}',
  'details.pseudo{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:8px 0}',
  'details.pseudo summary{cursor:pointer;font-weight:600}',
  '.trunc-banner{margin:16px 0;padding:10px 14px;border-radius:8px;background:var(--warn-bg);color:var(--warn-fg);font-size:13px}',
  '[hidden]{display:none!important}',
  '@media print{.bar{display:none}body{background:#fff;color:#000}}',
].join('');

const REPORT_SCRIPT = [
  '(function(){',
  'var input=document.getElementById("hex-search");',
  'var status=document.getElementById("hex-search-status");',
  'var hideSdk=document.getElementById("hex-hide-sdk");',
  'var items=Array.prototype.slice.call(document.querySelectorAll("[data-searchable=\\"1\\"]"));',
  'var timer=null;',
  'function runFilter(){',
  'var q=input?String(input.value||"").trim().toLowerCase():"";',
  'var noSdk=Boolean(hideSdk&&hideSdk.checked);',
  'var visible=0;',
  'for(var i=0;i<items.length;i+=1){',
  'var el=items[i];',
  'var sdkBlocked=noSdk&&el.getAttribute("data-sdk")==="1";',
  'var hay=(el.textContent||"").toLowerCase();',
  'var match=!sdkBlocked&&(!q||hay.indexOf(q)!==-1);',
  'el.hidden=!match;',
  'if(match)visible+=1;',
  '}',
  'if(status)status.textContent=visible+" / "+items.length+" matched";',
  '}',
  'function scheduleFilter(){',
  'if(timer!==null)clearTimeout(timer);',
  'timer=setTimeout(function(){timer=null;runFilter();},120);',
  '}',
  'if(input)input.addEventListener("input",scheduleFilter);',
  'if(hideSdk)hideSdk.addEventListener("change",runFilter);',
  'runFilter();',
  '})();',
].join('');

/**
 * Generates an offline-complete, searchable single-file HTML investigation report.
 *
 * @param {{
 *   fileInfo?: { name?: unknown, format?: unknown, arch?: unknown, bits?: unknown, sha256?: unknown },
 *   binaryName?: unknown,
 *   format?: unknown,
 *   arch?: unknown,
 *   bits?: unknown,
 *   binarySha256?: unknown,
 *   summary?: { functionCount?: unknown, classCount?: unknown, stringCount?: unknown, renameCount?: unknown, commentCount?: unknown, bookmarkCount?: unknown },
 *   [key: string]: unknown,
 * }} [model] - Extended (§3.1) or minimal export-interop model.
 * @param {{ maxBytes?: number, generatedAt?: string|Date, title?: string, [key: string]: unknown }} [options]
 * @throws {RangeError} If a positive budget is smaller than MIN_HTML_REPORT_BYTES.
 * @returns {{ html: string, bytes: number, truncated: boolean, stats: object }}
 */
export function exportHtmlReport(model = {}, options = {}) {
  model = (model && typeof model === 'object') ? model : {};
  options = (options && typeof options === 'object') ? options : {};
  const maxBytes = Number.isSafeInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_HTML_BYTES;
  // #9993: a 1-byte budget cannot contain a complete HTML document.
  // Reject it rather than returning a broken prefix (html-report-exporter.test.mjs).
  if (maxBytes < MIN_HTML_REPORT_BYTES) throw new RangeError('HTML report byte budget is too small');

  const providedTime = options.generatedAt;
  const explicitTime = providedTime instanceof Date
    ? (Number.isFinite(providedTime.getTime()) ? providedTime.toISOString() : null)
    : (providedTime ? String(providedTime) : null);
  const generatedAt = explicitTime ?? new Date().toISOString();

  const fileInfo = {
    name: String(model?.fileInfo?.name || model?.binaryName || 'untitled'),
    format: String(model?.fileInfo?.format || model?.format || ''),
    arch: String(model?.fileInfo?.arch || model?.arch || ''),
    bits: model?.fileInfo?.bits ?? model?.bits ?? null,
    sha256: String(model?.fileInfo?.sha256 || model?.binarySha256 || ''),
  };

  const functions = normalizeFunctions(model);
  const classes = normalizeClasses(model);
  const fields = normalizeFields(model);
  const notes = normalizeNotes(model);
  const pseudocode = normalizePseudocode(model);

  const totalNotes = notes.names.length + notes.comments.length + notes.types.length;
  const summary = {
    functionCount: toSafeCount(model?.summary?.functionCount, functions.length),
    classCount: toSafeCount(model?.summary?.classCount, classes.length),
    stringCount: toSafeCount(model?.summary?.stringCount, 0),
    renameCount: toSafeCount(model?.summary?.renameCount, notes.names.length),
    commentCount: toSafeCount(model?.summary?.commentCount, notes.comments.length),
    bookmarkCount: toSafeCount(model?.summary?.bookmarkCount, 0),
  };

  const titleText = options.title
    ? String(options.title)
    : `${fileInfo.name} — Hex-IDA Investigation Report`;

  const metaParts = [
    fileInfo.format,
    fileInfo.arch,
    fileInfo.bits ? `${fileInfo.bits}-bit` : '',
    fileInfo.sha256 ? `SHA-256: ${fileInfo.sha256}` : '',
    generatedAt,
  ].filter(Boolean);

  const header = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="Content-Security-Policy" content="${HTML_REPORT_CSP}">`,
    `<title>${escapeHtml(titleText)}</title>`,
    `<style>${REPORT_CSS}</style>`,
    '</head>',
    '<body>',
    '<header>',
    `<h1>${escapeHtml(titleText)}</h1>`,
    `<p class="meta">${escapeHtml(metaParts.join(' · '))}</p>`,
    '</header>',
  ].join('\n');
  const controls = [
    '<div class="bar">',
    '<input id="hex-search" type="search" placeholder="Search functions, classes, fields, notes, pseudocode..." aria-label="Search report">',
    '<label><input id="hex-hide-sdk" type="checkbox">Hide SDK</label>',
    '<span id="hex-search-status" aria-live="polite"></span>',
    '</div>',
  ].join('\n');
  const overview = [
    '<main>',
    '<dl class="kpi">',
    `<div><dt>Functions</dt><dd>${escapeHtml(summary.functionCount)}</dd></div>`,
    `<div><dt>Classes</dt><dd>${escapeHtml(summary.classCount)}</dd></div>`,
    `<div><dt>Strings</dt><dd>${escapeHtml(summary.stringCount)}</dd></div>`,
    `<div><dt>Renames</dt><dd>${escapeHtml(summary.renameCount)}</dd></div>`,
    `<div><dt>Comments</dt><dd>${escapeHtml(summary.commentCount)}</dd></div>`,
    `<div><dt>Bookmarks</dt><dd>${escapeHtml(summary.bookmarkCount)}</dd></div>`,
    '</dl>',
  ].join('\n');

  const prefix = [header, controls, overview].join('\n');
  const footer = '</body>\n</html>\n';
  const suffix = `\n</main>\n<script>${REPORT_SCRIPT}</script>\n${footer}`;
  const truncBanner = `\n<div class="trunc-banner" data-role="truncation-notice">Report truncated to fit the ${escapeHtml(maxBytes.toLocaleString())} byte UTF-8 budget. Remaining entries were omitted to keep the HTML well-formed.</div>`;

  const baseBytes = utf8ByteLength(prefix) + utf8ByteLength(suffix);
  const bannerBytes = utf8ByteLength(truncBanner);
  const fullBudget = maxBytes - baseBytes;
  const truncBudget = maxBytes - baseBytes - bannerBytes;
  let contentBudget = fullBudget;

  const stats = {
    totalFunctions: functions.length,
    includedFunctions: 0,
    totalClasses: classes.length,
    includedClasses: 0,
    totalFields: fields.length,
    includedFields: 0,
    totalNotes,
    includedNotes: 0,
    totalPseudocode: pseudocode.length,
    includedPseudocode: 0,
    maxBytes,
  };

  let usedContentBytes = 0;
  let truncated = false;
  const sections = [];

  function appendSection(openHtml, closeHtml, items, renderItem, statKey) {
    if (items.length === 0) return;
    if (truncated) return;
    const wrapperBytes = utf8ByteLength(openHtml) + utf8ByteLength(closeHtml);
    if (usedContentBytes + wrapperBytes > contentBudget) {
      truncated = true;
      return;
    }
    const rows = [];
    const rowSizes = [];
    let sectionBytes = wrapperBytes;
    for (let i = 0; i < items.length; i += 1) {
      const rowHtml = renderItem(items[i]);
      const rowBytes = utf8ByteLength(rowHtml);
      if (usedContentBytes + sectionBytes + rowBytes > contentBudget) {
        truncated = true;
        break;
      }
      rows.push(rowHtml);
      rowSizes.push(rowBytes);
      sectionBytes += rowBytes;
    }
    if (rows.length > 0) {
      sections.push({ openHtml, closeHtml, rows, rowSizes, wrapperBytes, statKey });
      stats[statKey] += rows.length;
      usedContentBytes += sectionBytes;
    }
  }

  // 1. Functions
  appendSection(
    '\n<section id="sec-functions"><h2>Functions</h2><div class="tbl"><table><thead><tr><th>Address</th><th>Name</th><th>Size</th><th>Callers / Callees</th><th>Notes</th></tr></thead><tbody>\n',
    '</tbody></table></div></section>',
    functions,
    (fn) => {
      const badges = [
        fn.isSdk ? '<span class="tag">SDK</span>' : '',
        fn.isTiny ? '<span class="tag">tiny</span>' : '',
      ].filter(Boolean).join('');
      const callStr = (fn.callerCount != null || fn.calleeCount != null)
        ? `${fn.callerCount ?? '-'} / ${fn.calleeCount ?? '-'}`
        : '';
      const noteParts = [fn.sig, fn.comment].filter(Boolean).join(' — ');
      const sdkAttr = fn.isSdk ? ' data-sdk="1"' : '';
      return `<tr data-searchable="1"${sdkAttr}><td><code>${escapeHtml(fn.address)}</code></td><td>${escapeHtml(fn.name)}${badges}</td><td>${fn.size != null ? escapeHtml(fn.size) : ''}</td><td>${escapeHtml(callStr)}</td><td>${escapeHtml(noteParts)}</td></tr>\n`;
    },
    'includedFunctions',
  );

  // 2. Classes
  appendSection(
    '\n<section id="sec-classes"><h2>Classes</h2><div class="tbl"><table><thead><tr><th>Class</th><th>Kind</th><th>Vendor</th><th>Methods</th><th>Address</th></tr></thead><tbody>\n',
    '</tbody></table></div></section>',
    classes,
    (cls) => {
      const sdkBadge = cls.isSdk ? '<span class="tag">SDK</span>' : '';
      const sdkAttr = cls.isSdk ? ' data-sdk="1"' : '';
      return `<tr data-searchable="1"${sdkAttr}><td>${escapeHtml(cls.name)}${sdkBadge}</td><td>${escapeHtml(cls.kind)}</td><td>${escapeHtml(cls.vendor)}</td><td>${cls.methodCount != null ? escapeHtml(cls.methodCount) : ''}</td><td><code>${escapeHtml(cls.address)}</code></td></tr>\n`;
    },
    'includedClasses',
  );

  // 3. Fields
  appendSection(
    '\n<section id="sec-fields"><h2>Fields</h2><div class="tbl"><table><thead><tr><th>Class</th><th>Field</th><th>Offset</th><th>Type</th></tr></thead><tbody>\n',
    '</tbody></table></div></section>',
    fields,
    (f) => `<tr data-searchable="1"><td>${escapeHtml(f.className)}</td><td>${escapeHtml(f.name)}</td><td><code>${escapeHtml(f.offset)}</code></td><td><code>${escapeHtml(f.type)}</code></td></tr>\n`,
    'includedFields',
  );

  // 4. Notes (Renames, Comments, Types)
  const noteRows = [
    ...notes.names.map(([k, v]) => ({ kind: 'Rename', key: formatAddress(k) || k, value: v })),
    ...notes.comments.map(([k, v]) => ({ kind: 'Comment', key: formatAddress(k) || k, value: v })),
    ...notes.types.map(([k, v]) => ({ kind: 'Type', key: formatAddress(k) || k, value: v })),
  ];
  appendSection(
    '\n<section id="sec-notes"><h2>User Notes</h2><div class="tbl"><table><thead><tr><th>Kind</th><th>Address / Key</th><th>Value</th></tr></thead><tbody>\n',
    '</tbody></table></div></section>',
    noteRows,
    (n) => `<tr data-searchable="1"><td><span class="tag">${escapeHtml(n.kind)}</span></td><td><code>${escapeHtml(n.key)}</code></td><td>${escapeHtml(n.value)}</td></tr>\n`,
    'includedNotes',
  );

  // 5. Cached Pseudocode
  appendSection(
    '\n<section id="sec-pseudocode"><h2>Cached Pseudocode</h2>\n',
    '</section>',
    pseudocode,
    (p) => `<details class="pseudo" data-searchable="1"><summary><code>${escapeHtml(p.address)}</code></summary><pre><code>${escapeHtml(p.code)}</code></pre></details>\n`,
    'includedPseudocode',
  );

  if (baseBytes > maxBytes) truncated = true;
  // #9993: freeing room for the banner must not discard an entire table or
  // leave stale included counts (html-report-exporter.test.mjs, tight budget).
  if (truncated && truncBudget >= 0) {
    while (sections.length && usedContentBytes > truncBudget) {
      const section = sections[sections.length - 1];
      section.rows.pop();
      usedContentBytes -= section.rowSizes.pop();
      stats[section.statKey] -= 1;
      if (!section.rows.length) {
        usedContentBytes -= section.wrapperBytes;
        sections.pop();
      }
    }
  }
  const includeBanner = truncated && (baseBytes + usedContentBytes + bannerBytes <= maxBytes);
  const body = sections.map(section => section.openHtml + section.rows.join('') + section.closeHtml).join('');
  // When only the shell fits, show the omission instead of offering to
  // search zero rows. Keep the heading and counts, not a blank report.
  const summaryOnly = truncated && !includeBanner && !sections.length && baseBytes <= maxBytes;
  let html = summaryOnly
    ? `${header}\n${overview}${truncBanner}\n</main>\n${footer}`
    : prefix + body + (includeBanner ? truncBanner : '') + suffix;
  let bytes = utf8ByteLength(html);
  if (bytes > maxBytes) {
    truncated = true;
    for (const section of sections) stats[section.statKey] = 0;
    const minimalTitle = String(options.title || fileInfo.name || 'Hex Report');
    const minimal = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(minimalTitle)}</title></head><body><h1>${escapeHtml(minimalTitle)}</h1><p>Report truncated (${maxBytes}B budget).</p></body></html>`;
    if (utf8ByteLength(minimal) <= maxBytes) {
      html = minimal;
    } else {
      html = MINIMAL_REPORT;
    }
    bytes = utf8ByteLength(html);
  }

  return { html, bytes, truncated, stats };
}
